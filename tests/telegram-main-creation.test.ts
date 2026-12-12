import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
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
])(
  'restores Telegram creation from main only for its own confirmation ($name, accepted $accepted)',
  async ({ name, scope, accepted }) => {
    const f = daddyFixture(true);
    const local = join(f.dir, 'local');
    mkdirSync(join(local, 'src'), { recursive: true });
    symlinkSync(local, join(f.dir, 'alias'));
    execFileSync('git', ['init', '--quiet', local]);
    execFileSync('git', ['-C', local, 'remote', 'add', 'origin', 'https://github.com/test/local']);
    const { rows, replay, previouslyAccepted, originalId, time } = (
      JSON.parse(snapshot.replaceAll('<fixture-directory>', f.dir)) as Record<string, Capture>
    )[name]!;
    // The recorded code entity includes the newline before the repository path.
    // Its UTF-16 length must follow the temporary directory used for this replay.
    for (const row of rows.settings) {
      if (!String(row.key).startsWith('telegram.delivery:')) continue;
      const delivery = JSON.parse(String(row.value));
      const { text, entities } = delivery.content;
      for (const entity of entities) {
        const start = text.indexOf(f.dir);
        if (entity.type !== 'code' || start < entity.offset || start > entity.offset + 1) continue;
        const end = text.indexOf('\n', start);
        expect(end).toBeGreaterThan(start);
        entity.length = end - entity.offset;
      }
      row.value = JSON.stringify(delivery);
    }
    const sent: string[] = [];
    let messageId = 500;
    const fetchApi: typeof fetch = async (url, options) => {
      const method = String(url).split('/').at(-1);
      const body = JSON.parse(String(options?.body));
      let result: unknown = true;
      if (method === 'sendMessage') {
        sent.push(body.text);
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
          name.endsWith('without cleanup'),
        );
      }
      await bot.handle(update);
      const sessions = f.daddy.sessions();
      let expectedRun = originalId;
      if (scope !== undefined) {
        expect(f.store.messages(originalId)).toHaveLength(0);
        expect(f.store.daddyJobs(originalId)).toHaveLength(0);
        expect(sessions).toHaveLength(2);
        const created = sessions.find(({ id }) => id !== originalId)!;
        expect(created.workspace).toMatchObject({ repoPath: realpathSync(local), scope });
        expect(f.store.messages(created.id)).toMatchObject([
          {
            text: 'Independent',
            origin: { channel: 'telegram', chatId: -10042, threadId: 19 },
          },
        ]);
        expect(f.store.daddyJobs(created.id)).toHaveLength(1);
        expectedRun = created.id;
      } else {
        expect(sent.at(-1)).toContain('expired');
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
      await f.daddy.tick();
      await vi.waitFor(() => expect(f.runtime.runSession).toHaveBeenCalledOnce());
      expect(f.runtime.runSession.mock.calls[0]![0]).toMatchObject({
        owner: { groupId: expectedRun },
        prompt: expect.stringContaining('Independent'),
      });
    } finally {
      vi.useRealTimers();
      await bot.stop();
      await f.close();
    }
  },
);
