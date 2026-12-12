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

it.each([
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
  { name: 'same path second pressed', retained: true },
  { name: 'same path first pressed', retained: true },
  { name: 'same path second pressed after cleanup', retained: false },
  { name: 'alias first pressed', retained: true },
  { name: 'alias first pressed after cleanup', retained: false },
])(
  'restores Telegram creation from main only for its own confirmation ($name, accepted $accepted, alias $alias)',
  async ({ name, scope, accepted, alias, continueOriginal, retained }) => {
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
    // The recorded code entity includes the newline before the repository path.
    // Its UTF-16 length must follow the temporary directory used for this replay.
    for (const row of rows.settings) {
      if (!String(row.key).startsWith('telegram.delivery:')) continue;
      const delivery = JSON.parse(String(row.value));
      const { text, entities } = delivery.content;
      for (const entity of entities) {
        const start = text.indexOf(directory);
        if (entity.type !== 'code' || start < entity.offset || start > entity.offset + 1) continue;
        const end = text.indexOf('\n', start);
        expect(end).toBeGreaterThan(start);
        entity.length = end - entity.offset;
      }
      row.value = JSON.stringify(delivery);
    }
    if (alias === 'removed' || alias === 'retargeted') unlinkSync(join(f.dir, 'alias'));
    if (alias === 'retargeted') {
      const alternate = join(f.dir, 'alternate');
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
      symlinkSync(alternate, join(f.dir, 'alias'));
    }
    const sent: { text: string; reply_markup?: { inline_keyboard: { url?: string }[][] } }[] = [];
    let messageId = 500;
    const fetchApi: typeof fetch = async (url, options) => {
      const method = String(url).split('/').at(-1);
      const body = JSON.parse(String(options?.body));
      let result: unknown = true;
      if (method === 'sendMessage') {
        sent.push(body);
        result = { message_id: ++messageId };
      } else if (method === 'createForumTopic') result = { message_thread_id: 45 };
      return new Response(JSON.stringify({ ok: true, result }));
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(time);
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
      const update = accepted ? previouslyAccepted! : replay;
      const choiceId = update.callback_query!.data!.split(':')[2];
      if (scope === undefined) {
        expect(!!f.store.setting('telegram.repo:' + choiceId)).toBe(
          retained ?? name.endsWith('without cleanup'),
        );
      }
      if (continueOriginal) {
        await bot.handle(previouslyAccepted!);
        expect(f.daddy.sessions().map(({ id }) => id)).toEqual([originalId]);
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
      await bot.handle(update);
      const sessions = f.daddy.sessions();
      const goal = continueOriginal ? 'Other goal' : 'Independent';
      let expectedRun = originalId;
      if (scope !== undefined) {
        expect(f.store.messages(originalId)).toHaveLength(continueOriginal ? 1 : 0);
        expect(f.store.daddyJobs(originalId)).toHaveLength(continueOriginal ? 1 : 0);
        expect(sessions).toHaveLength(2);
        const created = sessions.find(({ id }) => id !== originalId)!;
        expect(created.workspace).toMatchObject({ repoPath: realpathSync(local), scope });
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
        expect(f.store.messages(originalId)).toHaveLength(1);
        expect(f.store.daddyJobs(originalId)).toHaveLength(1);
        expect(
          f.store.db
            .prepare(
              "SELECT key FROM settings WHERE key GLOB 'telegram.sessionCreate:*' AND key LIKE ?",
            )
            .get('%' + choiceId + '%'),
        ).toBeUndefined();
      }
      vi.useRealTimers();
      await vi.waitFor(() => {
        f.daddy.tick();
        expect(f.runtime.runSession).toHaveBeenCalledTimes(continueOriginal ? 2 : 1);
      });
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
