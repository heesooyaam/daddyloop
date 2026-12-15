import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { UpdateMonitor } from '../src/core/updates.js';
import { Telegram, TelegramApi, type Update } from '../src/integrations/telegram.js';
import { daddyFixture } from './daddy-fixture.js';
import { catalogue } from './planning-fixture.js';

// Rows captured from the file DB written by Telegram.handle on main 4845c4eb.
// For topic collisions, creation in 20 stops after create() commits and before
// clearing the wizard. For expired buttons, only the second choice was accepted.
const snapshot = readFileSync(
  new URL('./fixtures/telegram-main-creation-4845c4eb.json', import.meta.url),
  'utf8',
);
const tables = {
  settings: ['key', 'value'],
  review_groups: ['id', 'data'],
  messages: ['id', 'task_id', 'data'],
  daddy_jobs: ['id', 'group_id', 'status', 'data'],
  bot_receipts: ['id', 'at'],
  workspaces: ['id', 'data'],
} as const;
type Capture = {
  replay: Update;
  previouslyAccepted?: Update;
  originalId: string;
  time: number;
  rows: Record<keyof typeof tables, Record<string, string | number | null>[]>;
};

type Scenario = {
  name: string;
  scope?: string;
  accepted?: boolean;
  alias?: string;
  continueOriginal?: boolean;
  retained?: boolean;
  neighborFirst?: boolean;
  cleared?: boolean;
  distinctWorkspace?: boolean;
  completedOnMain?: boolean;
  sameGoal?: boolean;
  refuseOriginal?: boolean;
  beforeFirst?: boolean;
  callbackExpired?: boolean;
  repositoryExpired?: boolean;
};

it.each<Scenario>([
  { name: 'real in both topics', scope: 'src' },
  { name: 'alias in both topics', scope: 'src' },
  { name: 'alias then real', scope: '' },
  { name: 'real then alias', scope: '' },
  { name: 'alias after legacy cleanup', scope: 'src' },
  { name: 'private without cleanup' },
  { name: 'private after cleanup' },
  { name: 'topic without cleanup' },
  { name: 'topic after cleanup' },
  { name: 'equivalent confirmations after cleanup', accepted: false },
  { name: 'equivalent confirmations after cleanup', accepted: true },
  { name: 'alias competing before cleanup', scope: 'src', alias: 'unchanged' },
  { name: 'alias competing before cleanup', scope: 'src', alias: 'removed' },
  { name: 'alias competing before cleanup', scope: 'src', alias: 'retargeted' },
  { name: 'alias competing after cleanup', scope: 'src', alias: 'removed' },
  { name: 'alias competing after cleanup', scope: 'src', alias: 'retargeted' },
  { name: 'different goal in 19', scope: 'src', continueOriginal: true },
  { name: 'different goal in 20', scope: 'src', continueOriginal: true },
  { name: 'different goal and scope', scope: '', continueOriginal: true },
  ...['different goal in 19', 'different goal in 20'].flatMap((name) =>
    [false, true].flatMap((neighborFirst) =>
      [false, true].map((cleared) => ({
        name,
        scope: 'src',
        continueOriginal: true,
        neighborFirst,
        cleared,
      })),
    ),
  ),
  ...[false, true].flatMap((neighborFirst) =>
    [false, true].map((cleared) => ({
      name: 'different goal in 19',
      scope: 'src',
      continueOriginal: true,
      distinctWorkspace: true,
      neighborFirst,
      cleared,
    })),
  ),
  ...[false, true].map((cleared) => ({
    name: 'different goal in 19',
    scope: 'src',
    continueOriginal: true,
    distinctWorkspace: true,
    neighborFirst: true,
    completedOnMain: true,
    cleared,
  })),
  ...['retargeted', 'retargeted within root', 'unchanged'].map((alias) => ({
    name: 'different goal in 19',
    alias,
    sameGoal: true,
    refuseOriginal: alias !== 'unchanged',
    scope: alias === 'unchanged' ? 'src' : undefined,
  })),
  { name: 'different goal in 19', alias: 'retargeted', refuseOriginal: true },
  { name: 'different goal in 19', alias: 'retargeted within root', refuseOriginal: true },
  ...['same path first pressed', 'same path second pressed'].flatMap((name) =>
    [false, true].map((callbackExpired) => ({
      name,
      retained: true,
      beforeFirst: true,
      callbackExpired,
    })),
  ),
  { name: 'same path second pressed', retained: true, beforeFirst: true, repositoryExpired: true },
  { name: 'same path second pressed', retained: true, beforeFirst: true, accepted: true },
  { name: 'same path second pressed', retained: true },
  { name: 'same path first pressed', retained: true },
  { name: 'same path second pressed after cleanup', retained: false },
  { name: 'alias first pressed', retained: true },
  { name: 'alias first pressed after cleanup', retained: false },
])(
  'restores Telegram creation from main only for its own confirmation ($name, accepted $accepted, alias $alias, neighbor first $neighborFirst, cleared $cleared, distinct workspace $distinctWorkspace, before first message $beforeFirst, old callback $callbackExpired, repository expired $repositoryExpired, completed on main $completedOnMain, same goal $sameGoal)',
  async ({
    name,
    scope,
    accepted,
    alias,
    continueOriginal,
    retained,
    neighborFirst,
    cleared,
    distinctWorkspace,
    completedOnMain,
    sameGoal,
    refuseOriginal,
    beforeFirst,
    callbackExpired,
    repositoryExpired,
  }) => {
    const f = daddyFixture(true);
    // The released workspace registry persisted canonical roots even when TMPDIR was a symlink.
    const directory = realpathSync(f.dir);
    const local = join(directory, 'local');
    mkdirSync(join(local, 'src'), { recursive: true });
    symlinkSync(local, join(f.dir, 'alias'));
    execFileSync('git', ['init', '--quiet', local]);
    execFileSync('git', ['-C', local, 'remote', 'add', 'origin', 'https://github.com/test/local']);
    const { rows, replay, previouslyAccepted, originalId, time } = (
      JSON.parse(snapshot.replaceAll('<fixture-directory>', directory)) as Record<string, Capture>
    )[name]!;
    const originalTopic = previouslyAccepted?.callback_query?.message?.message_thread_id ?? 20;
    const otherTopic = replay.callback_query!.message!.message_thread_id!;
    const alternate = join(directory, 'alternate');
    // The recorded code entity includes the newline before the repository path.
    // Its UTF-16 length must follow the temporary directory used for this replay.
    for (const row of rows.settings) {
      if (!String(row.key).startsWith('telegram.delivery:')) continue;
      const delivery = JSON.parse(String(row.value));
      const { entities } = delivery.content;
      let text: string = delivery.content.text;
      for (const entity of entities) {
        const start = text.indexOf(directory);
        if (entity.type !== 'code' || start < entity.offset || start > entity.offset + 1) continue;
        let end = text.indexOf('\n', start);
        expect(end).toBeGreaterThan(start);
        if (distinctWorkspace) {
          const root = delivery.destination.threadId === otherTopic ? alternate : local;
          const path = join(root, 'src');
          text = text.slice(0, start) + path + text.slice(end);
          end = start + path.length;
        }
        entity.length = end - entity.offset;
      }
      delivery.content.text = text;
      row.value = JSON.stringify(delivery);
    }
    if (alias && alias !== 'unchanged') unlinkSync(join(f.dir, 'alias'));
    if (alias === 'retargeted' || distinctWorkspace) {
      mkdirSync(join(alternate, 'src'), { recursive: true });
      execFileSync('git', ['init', '--quiet', alternate]);
      execFileSync('git', [
        '-C',
        alternate,
        'remote',
        'add',
        'origin',
        'https://github.com/test/alternate',
      ]);
      if (alias === 'retargeted') symlinkSync(alternate, join(f.dir, 'alias'));
    }
    if (alias === 'retargeted within root') {
      mkdirSync(join(local, 'sub/src'), { recursive: true });
      symlinkSync(join(local, 'sub'), join(f.dir, 'alias'));
    }
    const originalRow = rows.review_groups.find(({ id }) => id === originalId)!;
    const group = JSON.parse(String(originalRow.data));
    const localWorkspace = { ...group.workspace, id: group.workspaceId };
    const altWorkspace = {
      ...localWorkspace,
      id: 'alternate',
      repoPath: alternate,
      repo: 'test/alternate',
    };
    if (distinctWorkspace) {
      // Model two registered workspace defaults. main writes the base workspace
      // ID to both the pending choice and the group, with no /repo override.
      originalRow.data = JSON.stringify({ ...group, workspace: localWorkspace });
      rows.workspaces = [localWorkspace, altWorkspace].map((workspace) => ({
        id: workspace.id,
        data: JSON.stringify(workspace),
      }));
    }
    for (const row of rows.settings) {
      if (cleared && row.key === 'telegram.newSession:7:-10042:' + originalTopic) {
        row.value = 'null';
      }
      if (
        (distinctWorkspace || sameGoal) &&
        row.key === 'telegram.newSession:7:-10042:' + otherTopic
      ) {
        const pending = JSON.parse(String(row.value));
        row.value = JSON.stringify({
          ...pending,
          text: group.requirements,
          workspaceId: distinctWorkspace ? altWorkspace.id : pending.workspaceId,
        });
      }
      if (!distinctWorkspace || !String(row.key).startsWith('telegram.repo:')) continue;
      const choice = JSON.parse(String(row.value));
      if (!choice) continue;
      const workspace = choice.destination.threadId === otherTopic ? altWorkspace : localWorkspace;
      row.value = JSON.stringify({ ...choice, workspace, input: undefined });
    }
    if (beforeFirst) {
      // main clears the wizard before chat() and clears the accepted button only after delivery.
      rows.messages = [];
      rows.daddy_jobs = [];
      const repoKey = (update: Update) =>
        'telegram.repo:' + update.callback_query!.data!.split(':')[2];
      const unpressed = rows.settings.find(({ key }) => key === repoKey(replay))!;
      const pressed = rows.settings.find(({ key }) => key === repoKey(previouslyAccepted!))!;
      const descriptor = JSON.parse(String(unpressed.value));
      const firstOffer = Date.parse('2026-01-01T12:01:00Z');
      const earlier =
        replay.callback_query!.message!.message_id! <
        previouslyAccepted!.callback_query!.message!.message_id!;
      const offers = [
        { update: replay, row: unpressed, offeredAt: firstOffer + (earlier ? 0 : 60000) },
        {
          update: previouslyAccepted!,
          row: pressed,
          offeredAt: firstOffer + (earlier ? 60000 : 0),
        },
      ];
      for (const { update, row, offeredAt } of offers) {
        row.value = JSON.stringify({
          ...descriptor,
          expiresAt: new Date(offeredAt + 600000).toISOString(),
        });
        for (const deliveryRow of rows.settings) {
          if (!String(deliveryRow.key).startsWith('telegram.delivery:')) continue;
          const delivery = JSON.parse(String(deliveryRow.value));
          if (
            !delivery.content.buttons
              ?.flat()
              .some(
                (button: { callback_data?: string }) =>
                  button.callback_data === update.callback_query!.data,
              )
          )
            continue;
          delivery.createdAt = offeredAt;
          delivery.sentAt = offeredAt;
          deliveryRow.value = JSON.stringify(delivery);
        }
      }
      originalRow.data = JSON.stringify({
        ...group,
        createdAt: new Date(firstOffer + 60000).toISOString(),
      });
    }
    const sent: { text: string; reply_markup?: { inline_keyboard: { url?: string }[][] } }[] = [];
    let messageId = 500;
    const fetchApi: typeof fetch = async (url, options) => {
      const method = String(url).split('/').at(-1);
      const body = JSON.parse(String(options?.body));
      let result: unknown = true;
      if (method === 'answerCallbackQuery' && callbackExpired)
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: 'Bad Request: query is too old',
          }),
          { status: 400 },
        );
      if (method === 'sendMessage') {
        sent.push(body);
        result = { message_id: ++messageId };
      } else if (method === 'createForumTopic') result = { message_thread_id: 45 };
      return new Response(JSON.stringify({ ok: true, result }));
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(
      beforeFirst
        ? new Date(repositoryExpired ? '2026-01-01T12:12:31Z' : '2026-01-01T12:10:31Z')
        : time,
    );
    const bot = new Telegram(
      f.engine,
      new TelegramApi('123456:offline_fixture_abcdefghijklmnopqrstuvwxyz', fetchApi),
      'fixture_bot',
    );
    try {
      f.store.transaction(() => {
        for (const [table, columns] of Object.entries(tables)) {
          const insert = f.store.db.prepare(
            `INSERT OR REPLACE INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
          );
          for (const row of rows[table as keyof typeof tables]) {
            insert.run(...columns.map((column) => row[column] ?? null));
          }
        }
      });
      bot.configure({
        daddy: f.daddy,
        catalogue,
        updates: new UpdateMonitor(f.store, { agents: [] }),
      });
      const update = accepted || refuseOriginal ? previouslyAccepted! : replay;
      const choiceId = update.callback_query!.data!.split(':')[2];
      if (scope === undefined && !refuseOriginal) {
        expect(!!f.store.setting('telegram.repo:' + choiceId)).toBe(
          retained ?? name.endsWith('without cleanup'),
        );
      }
      let completedId: string | undefined;
      if (completedOnMain) {
        // main writes the first turn and clears only the action that was used.
        const neighbor = f.daddy.create({
          workspaceId: altWorkspace.id,
          workspace: altWorkspace,
          requirements: group.requirements,
        });
        completedId = neighbor.id;
        f.store.setSetting('telegram.newSession:7:-10042:' + otherTopic, null);
        f.daddy.chat(neighbor.id, group.requirements, undefined, undefined, {
          channel: 'telegram',
          chatId: -10042,
          threadId: otherTopic,
        });
        f.store.setSetting('telegram.repo:' + choiceId, null);
      } else if (neighborFirst) await bot.handle(update);
      if (continueOriginal) {
        await bot.handle(previouslyAccepted!);
        if (!neighborFirst) expect(f.daddy.sessions().map(({ id }) => id)).toEqual([originalId]);
        expect(f.store.messages(originalId)).toMatchObject([
          {
            text: 'Independent',
            origin: {
              threadId: previouslyAccepted!.callback_query!.message!.message_thread_id,
            },
          },
        ]);
        expect(f.store.daddyJobs(originalId)).toHaveLength(1);
      }
      if (!neighborFirst) await bot.handle(update);
      const sessions = f.daddy.sessions();
      const goal = continueOriginal && !distinctWorkspace ? 'Other goal' : 'Independent';
      let expectedRun = originalId;
      if (scope !== undefined) {
        expect(f.store.messages(originalId)).toHaveLength(continueOriginal ? 1 : 0);
        expect(f.store.daddyJobs(originalId)).toHaveLength(continueOriginal ? 1 : 0);
        expect(sessions).toHaveLength(2);
        const created = sessions.find(({ id }) => id !== originalId)!;
        expect(created.workspace).toMatchObject({
          repoPath: distinctWorkspace ? alternate : local,
          scope,
        });
        expect(f.store.messages(created.id)).toMatchObject([
          {
            text: goal,
            origin: {
              channel: 'telegram',
              chatId: -10042,
              threadId: update.callback_query!.message!.message_thread_id,
            },
          },
        ]);
        expect(f.store.daddyJobs(created.id)).toHaveLength(1);
        if (completedId) expect(created.id).toBe(completedId);
        expectedRun = created.id;
      } else {
        expect(sent.at(-1)?.text).toContain('expired');
        expect(
          sent
            .at(-1)
            ?.reply_markup?.inline_keyboard.flat()
            .some(({ url }) => url),
        ).toBeFalsy();
        expect(sessions.map(({ id }) => id)).toEqual([originalId]);
        expect(f.store.messages(originalId)).toHaveLength(beforeFirst || refuseOriginal ? 0 : 1);
        expect(f.store.daddyJobs(originalId)).toHaveLength(beforeFirst || refuseOriginal ? 0 : 1);
        expect(
          f.store.db
            .prepare(
              "SELECT key FROM settings WHERE key GLOB 'telegram.sessionCreate:*' AND key LIKE ?",
            )
            .get('%' + choiceId + '%'),
        ).toBeUndefined();
      }
      if (beforeFirst || refuseOriginal) {
        f.daddy.tick();
        expect(f.context.prepare).not.toHaveBeenCalled();
        expect(f.runtime.runSession).not.toHaveBeenCalled();
        return;
      }
      vi.useRealTimers();
      await vi.waitFor(() => {
        f.daddy.tick();
        expect(f.runtime.runSession).toHaveBeenCalledTimes(continueOriginal ? 2 : 1);
      });
      if (scope !== undefined && !completedOnMain) {
        expect(f.context.prepare).toHaveBeenCalledWith(
          expect.objectContaining({ id: expectedRun }),
          expect.anything(),
          expect.objectContaining({ repoPath: distinctWorkspace ? alternate : local, scope }),
        );
      }
      if (continueOriginal) {
        expect(f.context.prepare).toHaveBeenCalledWith(
          expect.objectContaining({ id: originalId }),
          expect.anything(),
          expect.objectContaining({ repoPath: local, scope: group.workspace.scope }),
        );
      }
      const coordinatorTurns = f.runtime.runSession.mock.calls.map(([call]) => call);
      expect(coordinatorTurns).toEqual(
        continueOriginal
          ? expect.arrayContaining([
              expect.objectContaining({
                owner: expect.objectContaining({ groupId: originalId }),
                prompt: expect.stringContaining('Independent'),
              }),
              expect.objectContaining({
                owner: expect.objectContaining({ groupId: expectedRun }),
                prompt: expect.stringContaining(goal),
              }),
            ])
          : [
              expect.objectContaining({
                owner: expect.objectContaining({ groupId: expectedRun }),
                prompt: expect.stringContaining(goal),
              }),
            ],
      );
    } finally {
      vi.useRealTimers();
      await bot.stop();
      await f.close();
    }
  },
);

// Vary the main write checkpoints independently of the earlier completed
// wizards. Reuse main's captured picker/confirmation format, including the
// remaining browse action and the null value for the consumed action.
const sequentialCreations = [
  ...[0, 1, 2].flatMap((completed) =>
    [false, true].flatMap((sameGoal) =>
      [0, 60_000].flatMap((elapsed) =>
        ['created', 'cleared', 'first turn'].map((checkpoint) => ({
          completed,
          sameGoal,
          elapsed,
          checkpoint,
          privateNeighbor: completed === 2,
          cleanup: false,
          renamed: false,
        })),
      ),
    ),
  ),
  ...['created', 'cleared'].map((checkpoint) => ({
    completed: 1,
    sameGoal: true,
    elapsed: 60_000,
    checkpoint,
    privateNeighbor: false,
    cleanup: true,
    renamed: false,
  })),
  {
    completed: 1,
    sameGoal: false,
    elapsed: 0,
    checkpoint: 'cleared',
    privateNeighbor: false,
    cleanup: false,
    renamed: true,
  },
];

it.each(sequentialCreations)(
  'restores the original main session after $checkpoint with $completed completed neighbors (same goal $sameGoal, elapsed $elapsed, cleanup $cleanup, renamed $renamed)',
  async ({ completed, sameGoal, elapsed, checkpoint, privateNeighbor, cleanup, renamed }) => {
    const f = daddyFixture(true);
    const directory = realpathSync(f.dir);
    const local = join(directory, 'local');
    mkdirSync(join(local, 'src'), { recursive: true });
    execFileSync('git', ['init', '--quiet', local]);
    execFileSync('git', ['-C', local, 'remote', 'add', 'origin', 'https://github.com/test/local']);
    const captures = JSON.parse(snapshot.replaceAll('<fixture-directory>', directory)) as Record<
      string,
      Capture
    >;
    const { rows, previouslyAccepted, time } = captures['different goal in 19']!;
    const start = time - elapsed;
    const capturedGroup = JSON.parse(String(rows.review_groups[0]!.data));
    const workspace = {
      ...capturedGroup.workspace,
      id: capturedGroup.workspaceId,
      repoPath: local,
      scope: 'src',
    };
    const topic = { chatId: -10042, threadId: 20 };
    const pair = JSON.parse(
      String(rows.settings.find(({ key }) => key === 'telegram.pairing')!.value),
    );
    let messageId = 100;
    let threadId = 50;
    const sent: { text: string }[] = [];
    const fetchApi: typeof fetch = async (url, options) => {
      const method = String(url).split('/').at(-1);
      const body = JSON.parse(String(options?.body));
      let result: unknown = true;
      if (method === 'sendMessage') {
        sent.push(body);
        result = { message_id: ++messageId };
      } else if (method === 'createForumTopic') result = { message_thread_id: ++threadId };
      return new Response(JSON.stringify({ ok: true, result }));
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    const bot = new Telegram(
      f.engine,
      new TelegramApi('123456:offline_fixture_abcdefghijklmnopqrstuvwxyz', fetchApi),
      'fixture_bot',
    );
    try {
      for (const key of ['telegram.pairing', 'telegram.group']) {
        const row = rows.settings.find((row) => row.key === key)!;
        f.store.setSetting(key, JSON.parse(String(row.value)));
      }
      f.store.setSetting('preferences', { locale: 'en' });
      f.store.saveWorkspace(workspace);
      const example = rows.settings
        .filter(({ key }) => String(key).startsWith('telegram.delivery:'))
        .map(({ value }) => JSON.parse(String(value)))
        .find(({ content }) => content.buttons?.[0]?.[0]?.text === 'Start session');
      const offer = (destination: typeof topic | { chatId: number }, goal: string, id: string) => {
        const wizard = `telegram.newSession:7:${destination.chatId}:${'threadId' in destination ? destination.threadId : 0}`;
        const deadline = new Date(Date.now() + 600_000).toISOString();
        f.store.setSetting(wizard, { text: goal, expiresAt: deadline, workspaceId: workspace.id });
        const choice = {
          ownerId: 7,
          destination,
          workspace,
          creationExpiresAt: deadline,
          expiresAt: deadline,
        };
        f.store.setSetting('telegram.repo:' + id, choice);
        f.store.setSetting('telegram.repo:' + id + '-browse', choice);
        const cardMessageId = ++messageId;
        f.store.setSetting('telegram.delivery:' + id, {
          ...example,
          id,
          destination,
          createdAt: Date.now(),
          sentAt: Date.now(),
          messages: [{ id: cardMessageId, fingerprint: '' }],
          content: {
            text: '📁 Repository for this request\n\nLocal\n' + local,
            entities: [
              {
                type: 'code',
                offset: '📁 Repository for this request\n\nLocal\n'.length,
                length: local.length,
              },
            ],
            buttons: [
              [{ text: 'Start session', callback_data: 'dad:repo:' + id + ':use' }],
              [
                {
                  text: 'Browse server folders',
                  callback_data: 'dad:repo:' + id + '-browse:browse',
                },
              ],
            ],
          },
        });
        return { wizard, cardMessageId };
      };
      const chat = (groupId: string, goal: string, destination: Parameters<typeof offer>[0]) =>
        f.daddy.chat(groupId, goal, undefined, undefined, { channel: 'telegram', ...destination });
      const expected = [];
      for (let index = 0; index < completed; index++) {
        const destination =
          privateNeighbor && index === 1
            ? { chatId: pair.chatId as number }
            : { chatId: topic.chatId, threadId: 19 - index };
        const goal = sameGoal ? 'Independent' : 'Other goal ' + index;
        const id = 'neighbor-' + index;
        const { wizard } = offer(destination, goal, id);
        const group = f.daddy.create({ workspaceId: workspace.id, workspace, requirements: goal });
        f.store.setSetting(wizard, null);
        chat(group.id, goal, destination);
        const linked = {
          chatId: topic.chatId,
          ownerId: 7,
          threadId: ++threadId,
          groupId: group.id,
        };
        f.store.db
          .prepare('INSERT INTO telegram_topics VALUES(?,?,?)')
          .run(id, group.id, JSON.stringify(linked));
        const intro = `telegram:daddy-intro:${destination.chatId}:${group.id}`;
        const deliveryId = 'result-' + id;
        f.store.setSetting('telegram.delivery:' + deliveryId, {
          ...example,
          id: deliveryId,
          destination,
          createdAt: Date.now(),
          sentAt: Date.now(),
          messages: [{ id: ++messageId, fingerprint: '' }],
          options: 'threadId' in destination ? {} : { key: intro, notificationId: intro },
          content:
            'threadId' in destination
              ? {
                  text: 'New session created: ' + group.title,
                  entities: [],
                  buttons: [
                    [{ text: 'Open session topic', url: 'https://t.me/c/42/' + linked.threadId }],
                  ],
                }
              : { text: group.title, entities: [] },
        });
        f.store.setSetting('telegram.repo:' + id, null);
        if (renamed) f.daddy.rename(group.id, 'Renamed after confirmation');
        expected.push({ id: group.id, goal, destination });
      }
      vi.setSystemTime(time);
      const goal = 'Independent';
      const { wizard, cardMessageId } = offer(topic, goal, 'interrupted');
      const original = f.daddy.create({ workspaceId: workspace.id, workspace, requirements: goal });
      expected.push({ id: original.id, goal, destination: topic });
      if (checkpoint !== 'created') f.store.setSetting(wizard, null);
      if (checkpoint === 'first turn') chat(original.id, goal, topic);
      if (cleanup) {
        // Only the neighbor has reached the repository cleanup boundary.
        vi.setSystemTime(start + 600_000);
        f.store.db
          .prepare(
            "DELETE FROM settings WHERE key LIKE 'telegram.repo:%' AND (value='null' OR json_extract(value,'$.expiresAt')<=?)",
          )
          .run(new Date().toISOString());
      }
      bot.configure({
        daddy: f.daddy,
        catalogue,
        updates: new UpdateMonitor(f.store, { agents: [] }),
      });
      const pressed = previouslyAccepted!.callback_query!;
      for (const attempt of [0, 1]) {
        await bot.handle({
          ...previouslyAccepted!,
          update_id: 1000 + attempt,
          callback_query: {
            ...pressed,
            id: 'repeat-' + attempt,
            data: 'dad:repo:interrupted:use',
            message: { ...pressed.message!, message_id: cardMessageId },
          },
        });
      }
      if (checkpoint !== 'first turn')
        expect(sent.some(({ text }) => text === 'New session created: Independent')).toBe(true);
      expect(
        f.daddy
          .sessions()
          .map(({ id }) => id)
          .sort(),
      ).toEqual(expected.map(({ id }) => id).sort());
      for (const { id, goal, destination } of expected) {
        expect(f.store.messages(id)).toMatchObject([
          { text: goal, origin: { channel: 'telegram', ...destination } },
        ]);
        expect(f.store.daddyJobs(id)).toHaveLength(1);
      }
      vi.useRealTimers();
      await vi.waitFor(() => {
        f.daddy.tick();
        expect(f.runtime.runSession).toHaveBeenCalledTimes(expected.length);
      });
      expect(f.context.prepare).toHaveBeenCalledTimes(expected.length);
      for (const { id, goal } of expected) {
        expect(f.context.prepare).toHaveBeenCalledWith(
          expect.objectContaining({ id }),
          expect.anything(),
          expect.objectContaining({ repoPath: local, scope: 'src' }),
        );
        expect(f.runtime.runSession).toHaveBeenCalledWith(
          expect.objectContaining({
            owner: expect.objectContaining({ groupId: id }),
            prompt: expect.stringContaining(goal),
          }),
        );
      }
    } finally {
      vi.useRealTimers();
      await bot.stop();
      await f.close();
    }
  },
);
