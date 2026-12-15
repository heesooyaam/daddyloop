import Fastify from 'fastify';
import { registerDaddy } from '../src/server/daddy.js';
import { registerPlanning } from '../src/server/planning.js';
import { daddyFixture } from './daddy-fixture.js';
import { catalogue } from './planning-fixture.js';
import { UpdateMonitor } from '../src/core/updates.js';
import { it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Telegram, TelegramApi, type Update } from '../src/integrations/telegram.js';
import { fixture } from './helpers.js';
function transport(messageOffset = 0) {
  const sent: { method: string; body: Record<string, unknown> }[] = [];
  const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, options) => {
    sent.push({ method: String(url).split('/').at(-1)!, body: JSON.parse(String(options?.body)) });
    return new Response(
      JSON.stringify({ ok: true, result: { message_id: messageOffset + sent.length } }),
      {
        status: 200,
      },
    );
  });
  return { api, sent };
}
function update(id: number, text: string, user = 7): Update {
  return {
    update_id: id,
    message: { text, chat: { id: user, type: 'private' }, from: { id: user } },
  };
}
it('replaces a chat only with a fresh pairing link and supports explicit revocation', async () => {
  const f = await fixture(),
    t = transport(),
    bot = new Telegram(f.engine, t.api, 'test_bot');
  try {
    const first = new URL(bot.pair().url).searchParams.get('start');
    await bot.handle(update(1, '/start ' + first));
    await bot.handle(update(2, '/start ' + first, 99));
    expect(f.store.setting<{ userId: number }>('telegram.pairing')?.userId).toBe(7);
    const second = new URL(bot.pair().url).searchParams.get('start');
    await bot.handle(update(3, '/start ' + second, 99));
    expect(f.store.setting<{ userId: number }>('telegram.pairing')?.userId).toBe(99);
    const count = t.sent.length;
    await bot.handle(update(4, '/tasks'));
    expect(t.sent).toHaveLength(count);
    bot.unpair();
    await bot.handle(update(5, '/tasks', 99));
    expect(t.sent).toHaveLength(count);
  } finally {
    f.store.close();
  }
});
it('resets polling receipts and chat binding when the configured bot changes', async () => {
  const f = await fixture(),
    dir = mkdtempSync(join(tmpdir(), 'daddyloop-telegram-test-')),
    path = join(dir, 'token');
  writeFileSync(path, '123456:abcdefghijklmnopqrstuvwxyz123456', { mode: 0o600 });
  let identity = 12;
  vi.stubGlobal(
    'fetch',
    async (url: string) =>
      new Response(
        JSON.stringify({
          ok: true,
          result: url.endsWith('getMe') ? { id: identity, username: 'test_bot' } : { url: '' },
        }),
      ),
  );
  try {
    await Telegram.create(f.engine, path);
    f.store.setSetting('telegram.offset', 1000);
    const offsetAt = Date.now();
    f.store.setSetting('telegram.offsetAt', offsetAt);
    f.store.setSetting('telegram.pairing', { userId: 7 });
    f.store.db.prepare('INSERT INTO bot_receipts VALUES(?,?)').run(999, new Date().toISOString());
    await Telegram.create(f.engine, path);
    expect(f.store.setting('telegram.offset')).toBe(1000);
    expect(f.store.setting('telegram.offsetAt')).toBe(offsetAt);
    identity = 13;
    await Telegram.create(f.engine, path);
    expect(f.store.setting('telegram.offset')).toBe(0);
    expect(f.store.setting('telegram.offsetAt')).toBeNull();
    expect(f.store.setting('telegram.pairing')).toBeNull();
    expect(f.store.db.prepare('SELECT COUNT(*) AS n FROM bot_receipts').get()?.n).toBe(0);
  } finally {
    vi.unstubAllGlobals();
    f.store.close();
    rmSync(dir, { recursive: true });
  }
});
it.each([false, true])(
  'isolates queue requests across bot changes, legacy rotation before upgrade=%s',
  async (rotatedBeforeUpgrade) => {
    const f = daddyFixture(true);
    const file = join(f.dir, 'token');
    writeFileSync(file, '123456:abcdefghijklmnopqrstuvwxyz123456', { mode: 0o600 });
    let identity = 12121;
    vi.stubGlobal(
      'fetch',
      async (url: string) =>
        new Response(
          JSON.stringify({
            ok: true,
            result: url.endsWith('getMe')
              ? { id: identity, username: 'test_bot' }
              : url.endsWith('getWebhookInfo')
                ? { url: '' }
                : { message_id: 99 },
          }),
        ),
    );
    let bot: Telegram | undefined;
    try {
      const first = f.daddy.create({ workspaceId: f.workspace.id });
      const second = f.daddy.create({ workspaceId: f.workspace.id });
      const connect = async (groupId: string) => {
        bot = await Telegram.create(f.engine, file);
        bot.configure({
          daddy: f.daddy,
          catalogue,
          updates: new UpdateMonitor(f.store, { agents: [] }),
        });
        await bot.handle(update(1, '/start ' + new URL(bot.pair().url).searchParams.get('start')));
        f.store.setSetting('telegram.currentDaddy', groupId);
        return bot;
      };
      const message = update(3, '/task --no-plan -- Queue once per bot');
      message.message!.message_id = 3;
      await (await connect(first.id)).handle(message);
      const original = f.store.tasks(first.id)[0]!;
      f.store.setSetting('task.queue:telegram:bot:12121:7:7:0:3', null);
      f.store.setSetting('task.queue:telegram:7:7:0:3', original.id);
      f.store.saveTask({ ...original, createdByAction: 'telegram:task:7:3' });
      f.store.db
        .prepare(
          `UPDATE settings SET value=json_set(value, '$.options.key', 'telegram:task:7:3')
      WHERE key GLOB 'telegram.delivery:*' AND json_extract(value,'$.options.key')='telegram:bot:12121:7:7:0:3'`,
        )
        .run();
      f.store.setSetting('telegram.currentDaddy', second.id);
      await bot!.handle({ ...message, update_id: 4 });
      expect(f.store.tasks(second.id)).toHaveLength(0);
      await bot!.stop();
      identity++;
      if (rotatedBeforeUpgrade) {
        f.store.setSetting('telegram.botId', identity);
        f.store.setSetting('telegram.pairing', null);
        f.store.db.exec('DELETE FROM bot_receipts; DELETE FROM bot_actions');
      }
      f.store.db.prepare("DELETE FROM settings WHERE key='telegram.legacyTaskBotId'").run();
      await (await connect(second.id)).handle(message);
      expect(f.store.tasks(first.id)).toHaveLength(1);
      expect(f.store.tasks(second.id)).toHaveLength(1);
      expect(f.store.tasks(second.id)[0]!.createdByAction).not.toBe(
        f.store.tasks(first.id)[0]!.createdByAction,
      );
    } finally {
      await bot?.stop();
      vi.unstubAllGlobals();
      await f.close();
    }
  },
);

it('ignores unknown chats and binds a one-use pairing to one private user', async () => {
  const f = await fixture(),
    t = transport(),
    bot = new Telegram(f.engine, t.api, 'test_bot');
  await bot.handle(update(1, '/tasks'));
  expect(t.sent).toHaveLength(0);
  const code = new URL(bot.pair().url).searchParams.get('start');
  await bot.handle(update(2, '/start ' + code));
  expect(bot.status().paired).toBe(true);
  const count = t.sent.length;
  await bot.handle(update(3, '/tasks', 99));
  expect(t.sent).toHaveLength(count);
  await bot.handle(update(4, '/tasks'));
  expect(t.sent.at(-1)?.body.text).toContain('daddy');
  const after = t.sent.length;
  await bot.handle(update(4, '/tasks'));
  expect(t.sent).toHaveLength(after);
  f.store.close();
});
it('serves formatted navigation and preference buttons only to the paired private user', async () => {
  const f = await fixture(),
    t = transport(),
    bot = new Telegram(f.engine, t.api, 'test_bot');
  try {
    await bot.handle(update(1, '/start ' + new URL(bot.pair().url).searchParams.get('start')));
    expect(t.sent.at(-1)?.body.entities).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'bold' })]),
    );
    const click = (id: number, data: string, user = 7): Update => ({
      update_id: id,
      callback_query: {
        id: 'cb' + id,
        data,
        from: { id: user },
        message: { chat: { id: user, type: 'private' } },
      },
    });
    const before = t.sent.length;
    await bot.handle(click(2, 'dad:sessions', 99));
    await bot.handle(click(3, 'notifications:off', 99));
    expect(t.sent).toHaveLength(before);
    expect(f.store.setting('notifications.telegram')).toBeUndefined();
    await bot.handle(click(4, 'tasks:0'));
    expect(t.sent.at(-1)?.body.text).toContain('Unknown action');
    await bot.handle(click(5, 'task:' + f.task.id));
    expect(t.sent.at(-1)?.body.text).toContain('Unknown action');
    await bot.handle(click(6, 'notifications:off'));
    expect(f.store.setting('notifications.telegram')).toEqual({
      enabled: false,
      mode: 'attention',
    });
    await bot.handle(click(7, 'notifications:on'));
    expect(f.store.setting('notifications.telegram')).toEqual({ enabled: true, mode: 'attention' });
    await bot.handle(click(8, 'notifications:mentions-off'));
    await bot.handle(click(9, 'notifications:all'));
    expect(f.store.setting('notifications.telegram')).toEqual({
      enabled: true,
      mode: 'all',
      mentionOwner: false,
    });
    await bot.handle(update(11, '/notifications off'));
    expect(f.store.setting('notifications.telegram')).toEqual({
      enabled: false,
      mode: 'attention',
      mentionOwner: false,
    });
    await bot.handle(update(12, '/notifications all'));
    await bot.handle(click(13, 'notifications:mentions-on'));
    expect(f.store.setting('notifications.telegram')).toEqual({
      enabled: true,
      mode: 'all',
      mentionOwner: true,
    });
  } finally {
    f.store.close();
  }
});
it('switches English/Russian only for the bound user and reads fresh model choices from the CLI catalogue', async () => {
  const { catalogue, profiles } = await import('./planning-fixture.js');
  const { UpdateMonitor } = await import('../src/core/updates.js');
  const f = await fixture(),
    t = transport(),
    bot = new Telegram(f.engine, t.api, 'test_bot');
  const list = vi.fn(catalogue.list),
    updates = new UpdateMonitor(f.store, { agents: [] });
  bot.configure({ catalogue: { ...catalogue, list }, updates });
  try {
    f.engine.setDefaultAgents(profiles);
    await bot.handle(update(1, '/start ' + new URL(bot.pair().url).searchParams.get('start')));
    await bot.handle(update(2, '/language en'));
    expect(t.sent.at(-1)?.body.text).toContain('Language');
    expect(f.store.setting<{ locale: string }>('preferences')?.locale).toBe('en');
    await bot.handle(update(3, '/language ru', 99));
    expect(f.store.setting<{ locale: string }>('preferences')?.locale).toBe('en');
    await bot.handle(update(4, '/models'));
    expect(t.sent.at(-1)?.body.text).toContain(profiles.worker.model);
    expect(list).toHaveBeenCalledWith(false);
    await bot.handle({
      update_id: 5,
      callback_query: {
        id: 'fresh-models',
        data: 'models:refresh',
        from: { id: 7 },
        message: { chat: { id: 7, type: 'private' } },
      },
    });
    expect(list).toHaveBeenCalledWith(true);
    await bot.handle({
      update_id: 6,
      callback_query: {
        id: 'language-ru',
        data: 'language:ru',
        from: { id: 7 },
        message: { chat: { id: 7, type: 'private' } },
      },
    });
    expect(f.store.setting<{ locale: string }>('preferences')?.locale).toBe('ru');
    expect(t.sent.at(-1)?.body.text).toContain('Язык');
  } finally {
    await updates.stop();
    f.store.close();
  }
});
it('sends one CLI update notice per version and respects notification opt-out', async () => {
  const f = await fixture(),
    sent: string[] = [];
  const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, options) => {
    if (String(url).endsWith('/getUpdates'))
      return new Promise((_resolve, reject) =>
        options?.signal?.addEventListener('abort', () => reject(new Error('stopped')), {
          once: true,
        }),
      );
    const body = JSON.parse(String(options?.body));
    if (body.text) sent.push(body.text);
    return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length || 1 } }));
  });
  const bot = new Telegram(f.engine, api, 'fixture_bot');
  await bot.handle(update(1, '/start ' + new URL(bot.pair().url).searchParams.get('start')));
  await bot.handle(update(2, '/language en'));
  const baseline = sent.length;
  bot.start();
  const notice = {
    kind: 'available',
    checkedAt: new Date().toISOString(),
    tool: {
      id: 'codex',
      name: 'Codex CLI',
      supported: true,
      source: 'bundled',
      installed: '1.0.0',
      latest: '1.1.0',
      updateAvailable: true,
      releaseUrl: 'https://example.com/releases',
    },
  };
  try {
    f.store.event('_system', 'runtime.update_available', notice);
    f.store.event('_system', 'runtime.update_available', notice);
    await vi.waitFor(() => expect(sent).toHaveLength(baseline + 1));
    expect(sent.at(-1)).toContain('CLI update available');
    f.store.setSetting('updates.notifications', false);
    f.store.event('_system', 'runtime.update_available', {
      ...notice,
      tool: { ...notice.tool, latest: '1.2.0' },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(sent).toHaveLength(baseline + 1);
  } finally {
    await bot.stop();
    f.store.close();
  }
});

it.each([false, true])(
  'reconciles a pre-receipt task from a legacy Telegram update, in topic=%s',
  async (topic) => {
    const f = daddyFixture(true);
    const transportFixture = transport();
    const api = transportFixture.api;
    const bot = new Telegram(f.engine, api, 'fixture_bot');
    bot.configure({
      daddy: f.daddy,
      catalogue,
      updates: new UpdateMonitor(f.store, { agents: [] }),
    });
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    try {
      f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
      f.store.setSetting('telegram.currentDaddy', group.id);
      const destination = topic ? { chatId: -10042, threadId: 17 } : { chatId: 7 };
      if (topic) {
        f.store.setSetting('telegram.group', { chatId: -10042, title: 'Work', ownerId: 7 });
        f.store.db
          .prepare('INSERT INTO telegram_topics VALUES(?,?,?)')
          .run(
            '7:-10042:' + group.id,
            group.id,
            JSON.stringify({ ...destination, groupId: group.id, ownerId: 7 }),
          );
      }
      await api.send(destination, 'Earlier menu');
      const request = update(37, '/task --no-plan -- Keep this exact job');
      request.message!.chat = { id: destination.chatId, type: topic ? 'supergroup' : 'private' };
      request.message!.message_thread_id = destination.threadId;
      const old = 'telegram:task:' + destination.chatId + ':37';
      const task = await f.daddy.createTask(group.id, {
        requirements: 'Keep this exact job',
        requestId: old,
        validatePlan: false,
      });
      // The old job commit survived a crash before the outbound card and update receipt.
      f.store.db.prepare("DELETE FROM settings WHERE key LIKE 'task.queue:%'").run();
      const jobIds = f.store.jobs(task.id).map((j) => j.id);
      await bot.handle(request);
      await api.delivery!.flush();
      expect(f.store.tasks(group.id)).toHaveLength(1);
      expect(f.store.jobs(task.id).map((j) => j.id)).toEqual(jobIds);
      expect(transportFixture.sent.at(-1)!.body.text).toContain(task.id.slice(0, 8));
    } finally {
      await bot.stop();
      await f.close();
    }
  },
);

it.each([
  { botId: 12121, card: true, selectedOther: true },
  { botId: 12122, card: true, selectedOther: true },
  { botId: 12122, card: false, selectedOther: true },
  { botId: 12122, card: false, selectedOther: false },
])(
  'replays a legacy command for bot $botId when both handled message 3, own card=$card, selected other session=$selectedOther',
  async ({ botId, card, selectedOther }) => {
    const f = daddyFixture(true);
    const started: Telegram[] = [];
    try {
      f.store.setSetting('preferences', { locale: 'en' });
      f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
      const results = [];
      for (const id of [12121, 12122]) {
        const group = f.daddy.create({ workspaceId: f.workspace.id });
        f.store.setSetting('telegram.botId', id);
        const { api, sent } = transport();
        const bot = new Telegram(f.engine, api, 'fixture_bot');
        started.push(bot);
        bot.configure({
          daddy: f.daddy,
          catalogue,
          updates: new UpdateMonitor(f.store, { agents: [] }),
        });
        const task = await f.daddy.createTask(group.id, {
          requirements: 'Queue once for this bot',
          requestId: 'telegram:task:7:3',
          validatePlan: false,
        });
        if (card || id !== botId)
          await api.send(
            7,
            'Task queued',
            [[{ text: 'Task', callback_data: 'dad:task:' + task.id }]],
            {
              key: 'telegram:task:7:3',
            },
          );
        results.push({ id, task, bot, sent });
      }
      const original = results.find((result) => result.id === botId)!;
      const other = results.find((result) => result.id !== botId)!;
      f.store.setSetting('telegram.botId', botId);
      f.store.setSetting('telegram.currentDaddy', (selectedOther ? other : original).task.groupId);
      const replay = update(49, '/task --no-plan -- Queue once for this bot');
      replay.message!.message_id = 3;
      const before = results.map(({ task }) => f.store.jobs(task.id).map((job) => job.id));
      await original.bot.handle(replay);
      expect(
        original.sent.filter(({ method }) => method === 'sendMessage').at(-1)?.body.text,
      ).toContain(card ? original.task.id.slice(0, 8) : 'cannot be linked');
      expect(f.store.tasks()).toHaveLength(2);
      expect(results.map(({ task }) => f.store.jobs(task.id).map((job) => job.id))).toEqual(before);
    } finally {
      for (const bot of started) await bot.stop();
      await f.close();
    }
  },
);

it.each(['unselected', 'selected', 'expired', 'committed'] as const)(
  'replays the original request after attaching its source topic, snapshot=%s',
  async (snapshot) => {
    const f = daddyFixture(true);
    const { api, sent } = transport();
    const bot = new Telegram(f.engine, api, 'fixture_bot');
    bot.configure({
      daddy: f.daddy,
      catalogue,
      updates: new UpdateMonitor(f.store, { agents: [] }),
    });
    try {
      f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
      f.store.setSetting('telegram.group', { chatId: -10042, title: 'Work', ownerId: 7 });
      const original = f.daddy.create({ workspaceId: f.workspace.id });
      if (snapshot !== 'unselected')
        f.store.db
          .prepare('INSERT INTO telegram_topics VALUES(?,?,?)')
          .run(
            '7:-10042:' + original.id,
            original.id,
            JSON.stringify({ chatId: -10042, threadId: 17, groupId: original.id, ownerId: 7 }),
          );
      const attached = f.daddy.create({ workspaceId: f.workspace.id });
      const request = update(37, '/task --no-plan -- Preserve the original session');
      Object.assign(request.message!, {
        chat: { id: -10042, type: 'supergroup' },
        message_thread_id: 20,
        message_id: 37,
      });
      f.store.setSetting('telegram.newSession:7:-10042:20:command', {
        update: request,
        selected: snapshot === 'unselected' ? undefined : original.id,
        bot: 'fixture_bot',
        expiresAt: Date.now() + (snapshot === 'expired' ? -60_000 : 600_000),
        generations: { [original.id]: original.generation },
      });
      const saved =
        snapshot === 'committed'
          ? await f.daddy.createTask(original.id, {
              requirements: 'Preserve the original session',
              requestId: 'telegram:task:-10042:37',
              validatePlan: false,
            })
          : undefined;
      const attach = structuredClone(request);
      attach.update_id = 38;
      attach.message!.message_id = 38;
      attach.message!.text = '/attach ' + attached.id;
      await bot.handle(attach);
      await bot.handle(request);
      if (snapshot === 'expired') {
        expect(f.store.tasks()).toHaveLength(0);
        await bot.handle({ ...request, update_id: 40 });
        expect(f.store.tasks()).toHaveLength(0);
        await bot.handle({
          ...attach,
          update_id: 41,
          message: { ...attach.message!, message_id: 41, text: '/session ' + original.id },
        });
      }
      expect(f.store.tasks()).toHaveLength(1);
      const [task] = f.store.tasks();
      expect(task!.groupId).toBe(snapshot === 'unselected' ? attached.id : original.id);
      expect(f.store.jobs(task!.id)).toHaveLength(1);
      expect(sent.filter(({ method }) => method === 'sendMessage').at(-1)?.body.text).toContain(
        (saved?.id ?? task!.id).slice(0, 8),
      );
    } finally {
      await bot.stop();
      await f.close();
    }
  },
);

it.each(
  [false, true].flatMap((topic) => [' ', '  ', '\n'].map((separator) => ({ topic, separator }))),
)(
  'keeps the mention preference when a Telegram notification command uses $separator in topic=$topic',
  async ({ topic, separator }) => {
    const f = daddyFixture();
    const { api } = transport();
    const bot = new Telegram(f.engine, api, 'fixture_bot');
    bot.configure({
      daddy: f.daddy,
      catalogue,
      updates: new UpdateMonitor(f.store, { agents: [] }),
    });
    try {
      const group = f.daddy.create({ workspaceId: f.workspace.id });
      f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
      f.store.setSetting('telegram.currentDaddy', group.id);
      if (topic) {
        f.store.setSetting('telegram.group', { chatId: -10042, title: 'Work', ownerId: 7 });
        f.store.db
          .prepare('INSERT INTO telegram_topics VALUES(?,?,?)')
          .run(
            '7:-10042:' + group.id,
            group.id,
            JSON.stringify({ chatId: -10042, threadId: 17, groupId: group.id, ownerId: 7 }),
          );
      }
      await bot.handle({
        update_id: 1,
        callback_query: {
          id: 'preferences',
          data: 'notifications:mentions-off',
          from: { id: 7 },
          message: { chat: { id: 7, type: 'private' } },
        },
      });
      const request = update(2, '/notifications@fixture_bot' + separator + 'all');
      if (topic)
        Object.assign(request.message!, {
          chat: { id: -10042, type: 'supergroup' },
          message_thread_id: 17,
        });
      await bot.handle(request);
      expect(f.store.setting('notifications.telegram')).toEqual({
        enabled: true,
        mode: 'all',
        mentionOwner: false,
      });
    } finally {
      await bot.stop();
      await f.close();
    }
  },
);

it.each(
  [true, false].flatMap((telegramFirst) =>
    ['mentions-off', 'off'].map((action) => ({ telegramFirst, action })),
  ),
)(
  'combines the HTTP mode and Telegram $action, Telegram first=$telegramFirst',
  async ({ telegramFirst, action }) => {
    const f = daddyFixture();
    const app = Fastify();
    registerPlanning(app, f.engine, catalogue, 1);
    const { api } = transport();
    const bot = new Telegram(f.engine, api, 'fixture_bot');
    bot.configure({
      daddy: f.daddy,
      catalogue,
      updates: new UpdateMonitor(f.store, { agents: [] }),
    });
    try {
      f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
      f.store.setSetting('notifications.telegram', {
        enabled: true,
        mode: 'attention',
        mentionOwner: false,
      });
      const telegramEdit = () =>
        bot.handle({
          update_id: 1,
          callback_query: {
            id: 'preferences',
            data: 'notifications:' + action,
            from: { id: 7 },
            message: { chat: { id: 7, type: 'private' } },
          },
        });
      if (telegramFirst) await telegramEdit();
      const response = await app.inject({
        method: 'POST',
        url: '/api/notifications',
        payload: { mode: 'all' },
      });
      expect(response.statusCode).toBe(200);
      if (!telegramFirst) await telegramEdit();
      const saved = await app.inject('/api/notifications');
      expect(saved.json().telegram).toEqual({
        enabled: action !== 'off',
        mode: 'all',
        mentionOwner: false,
      });
      const reenabled = await app.inject({
        method: 'POST',
        url: '/api/notifications',
        payload: { enabled: true },
      });
      expect(reenabled.json().telegram).toEqual({
        enabled: true,
        mode: 'all',
        mentionOwner: false,
      });
    } finally {
      await bot.stop();
      await app.close();
      await f.close();
    }
  },
);

it.each([
  { selected: false, alreadyRotated: false },
  { selected: true, alreadyRotated: false },
  { selected: false, alreadyRotated: true },
  { selected: true, alreadyRotated: true },
  { selected: 'same', alreadyRotated: false },
] as const)(
  'scopes a saved session choice to its original bot, selection=$selected, rotated before update=$alreadyRotated',
  async ({ selected, alreadyRotated }) => {
    const f = daddyFixture(true);
    const file = join(f.dir, 'fixture-token');
    writeFileSync(file, '123456:abcdefghijklmnopqrstuvwxyz123456', { mode: 0o600 });
    const newBot = selected === 'same' ? 12121 : 12122;
    vi.stubGlobal(
      'fetch',
      async (url: string) =>
        new Response(
          JSON.stringify({
            ok: true,
            result: url.endsWith('getMe')
              ? { id: newBot, username: 'test_bot' }
              : url.endsWith('getWebhookInfo')
                ? { url: '' }
                : { message_id: 99 },
          }),
        ),
    );
    let bot: Telegram | undefined;
    try {
      const first = f.daddy.create({ workspaceId: f.workspace.id });
      const second = f.daddy.create({ workspaceId: f.workspace.id });
      f.store.setSetting('telegram.botId', 12121);
      f.store.setSetting('telegram.pairing', { userId: 7, chatId: 7 });
      const old = update(3, '/task --no-plan -- Queue where I chose');
      old.message!.message_id = 3;
      f.store.setSetting('telegram.newSession:7:7:0:command', {
        update: old,
        selected: selected ? first.id : undefined,
        expiresAt: Date.now() + 600_000,
        generations: { [first.id]: first.generation, [second.id]: second.generation },
      });
      if (alreadyRotated) {
        f.store.setSetting('telegram.botId', newBot);
        f.store.setSetting('telegram.pairing', null);
      } else {
        f.store.db.prepare('INSERT INTO bot_actions(id,data) VALUES(?,?)').run(
          'legacy-choice',
          JSON.stringify({
            kind: 'choose-session',
            pendingKey: 'telegram.newSession:7:7:0:command',
            ownerId: 7,
            update: old,
            expiresAt: Date.now() + 600_000,
          }),
        );
      }
      bot = await Telegram.create(f.engine, file);
      bot.configure({
        daddy: f.daddy,
        catalogue,
        updates: new UpdateMonitor(f.store, { agents: [] }),
      });
      if (selected === 'same') {
        await bot.handle(old);
        expect(f.store.tasks(first.id).map((task) => task.requirements)).toEqual([
          'Queue where I chose',
        ]);
        expect(f.store.tasks()).toHaveLength(1);
        return;
      }
      await bot.handle(update(1, '/start ' + new URL(bot.pair().url).searchParams.get('start')));
      if (!selected) {
        await bot.handle(update(2, '/session ' + second.id));
        expect(f.store.tasks()).toHaveLength(0);
      }
      const next = update(3, '/task --no-plan -- Independent second bot');
      next.message!.message_id = 3;
      await bot.handle(next);
      if (selected) {
        expect(f.store.tasks()).toHaveLength(0);
        await bot.handle(update(4, '/session ' + second.id));
      }
      expect(f.store.tasks(first.id)).toHaveLength(0);
      expect(f.store.tasks(second.id).map((task) => task.requirements)).toEqual([
        'Independent second bot',
      ]);
    } finally {
      await bot?.stop();
      vi.unstubAllGlobals();
      await f.close();
    }
  },
);

it.each([
  'private',
  'topic',
  'private changed generations',
  'topic changed generations',
  'superseded by queue',
  'superseded by task',
  'superseded before upgrade',
  'superseded after both legacy messages',
  'rename after attach',
  'pause after attach',
])(
  'restores an interrupted invitation or holds its original request after replacement: %s',
  async (scenario) => {
    const f = daddyFixture(true);
    const { api, sent } = transport();
    const bot = new Telegram(f.engine, api, 'fixture_bot');
    bot.configure({
      daddy: f.daddy,
      catalogue,
      updates: new UpdateMonitor(f.store, { agents: [] }),
    });
    try {
      const session = f.daddy.create({ workspaceId: f.workspace.id, title: 'Original session' });
      const attached = f.daddy.create({ workspaceId: f.workspace.id, title: 'Attached session' });
      f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
      const privateChat = scenario.startsWith('private');
      const superseded = scenario.startsWith('superseded');
      if (!privateChat) {
        f.store.setSetting('telegram.group', { chatId: -10042, title: 'Work', ownerId: 7 });
        f.store.db
          .prepare('INSERT INTO telegram_topics VALUES(?,?,?)')
          .run(
            '7:-10042:' + session.id,
            session.id,
            JSON.stringify({ chatId: -10042, threadId: 17, groupId: session.id, ownerId: 7 }),
          );
      }
      const make = (id: number, text: string) => {
        const value = update(id, text);
        value.message!.message_id = id;
        if (!privateChat)
          Object.assign(value.message!, {
            chat: { id: -10042, type: 'supergroup' },
            message_thread_id: 20,
          });
        return value;
      };
      const changing = scenario.endsWith('after attach');
      const request = make(
        37,
        scenario.startsWith('rename')
          ? '/rename From old message'
          : scenario.startsWith('pause')
            ? '/pause'
            : '/task --no-plan -- First request',
      );
      if (superseded || changing) await bot.handle(request);
      else {
        const key = privateChat ? '7:7:0' : '7:-10042:20';
        f.store.setSetting('telegram.newSession:' + key + ':command', {
          update: request,
          invitation: 'interrupted',
          bot: 'fixture_bot',
          expiresAt: Date.now() + 600_000,
          generations: { [session.id]: session.generation, [attached.id]: attached.generation },
        });
        expect(sent).toHaveLength(0);
        if (scenario.endsWith('changed generations')) {
          for (const candidate of [session, attached]) {
            await f.daddy.pause(candidate.id);
            await f.daddy.resume(candidate.id);
          }
        }
        await bot.handle(request);
      }
      const choices = () =>
        sent.filter(
          ({ method, body }) =>
            method === 'sendMessage' && String(body.text).includes('Choose a session'),
        );
      expect(choices()).toHaveLength(1);
      expect(f.store.tasks()).toHaveLength(0);
      if (superseded || changing) {
        if (superseded) {
          if (scenario.endsWith('upgrade'))
            f.store.db
              .prepare("DELETE FROM settings WHERE key GLOB 'telegram.sessionChoice:*'")
              .run();
          await bot.handle(make(38, scenario.endsWith('task') ? '/task Second request' : '/queue'));
          expect(choices()).toHaveLength(2);
          if (scenario.endsWith('legacy messages'))
            f.store.db
              .prepare("DELETE FROM settings WHERE key GLOB 'telegram.sessionChoice:*'")
              .run();
        }
        await bot.handle(make(39, '/attach ' + attached.id));
        await bot.handle({ ...request, update_id: 40 });
        expect(f.store.tasks()).toHaveLength(0);
        expect(f.daddy.group(attached.id).title).toBe(attached.title);
        expect(f.daddy.group(attached.id).daddyState).toBe('active');
        return;
      }
      await bot.handle({ ...request, update_id: 40 });
      expect(choices()).toHaveLength(1);
      const keyboard = choices()[0]!.body.reply_markup as {
        inline_keyboard: { callback_data: string }[][];
      };
      expect(keyboard.inline_keyboard).toHaveLength(2);
      const selectedButton = keyboard.inline_keyboard
        .flat()
        .find((button) => 'text' in button && button.text === session.title);
      await bot.handle({
        update_id: 41,
        callback_query: {
          id: 'choose-after-interrupt',
          from: { id: 7 },
          message: {
            chat: request.message!.chat,
            message_thread_id: request.message!.message_thread_id,
          },
          data: selectedButton!.callback_data,
        },
      });
      expect(f.store.tasks().map(({ groupId, requirements }) => [groupId, requirements])).toEqual([
        [session.id, 'First request'],
      ]);
    } finally {
      await bot.stop();
      await f.close();
    }
  },
);

it.each([
  'task empty',
  'rename empty',
  'pause empty',
  'rename selected',
  'pause selected',
  'rename with newer invitation',
  'pause with newer invitation',
  'session reply',
  'topic task empty',
  'topic rename empty',
  'topic pause empty',
  'topic session reply',
])('replays the original Telegram message after a later selection: %s', async (scenario) => {
  const f = daddyFixture(true);
  const open = () => {
    const { api, sent } = transport();
    const bot = new Telegram(f.engine, api, 'fixture_bot');
    bot.configure({
      daddy: f.daddy,
      catalogue,
      updates: new UpdateMonitor(f.store, { agents: [] }),
    });
    return { bot, sent };
  };
  let { bot, sent } = open();
  const topic = scenario.startsWith('topic ');
  const message = (id: number, text: string) => {
    const value = update(id, text);
    value.message!.message_id = id;
    if (topic)
      Object.assign(value.message!, {
        chat: { id: -10042, type: 'supergroup' },
        message_thread_id: 20,
      });
    return value;
  };
  try {
    f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
    const empty = scenario.endsWith('empty');
    if (topic) f.store.setSetting('telegram.group', { chatId: -10042, ownerId: 7 });
    const selector = scenario.endsWith('session reply');
    const newer = scenario.endsWith('newer invitation');
    const first = empty ? undefined : f.daddy.create({ workspaceId: f.workspace.id, title: 'A' });
    if (topic && first)
      f.store.db
        .prepare('INSERT INTO telegram_topics VALUES(?,?,?)')
        .run(
          '7:-10042:' + first.id,
          first.id,
          JSON.stringify({ chatId: -10042, threadId: 17, groupId: first.id, ownerId: 7 }),
        );
    if (!empty && !selector) await bot.handle(message(10, '/session ' + first!.id));
    const command = scenario.includes('rename')
      ? '/rename New name'
      : scenario.includes('pause')
        ? '/pause'
        : '/task --no-plan -- First';
    let original = message(11, command);
    await bot.handle(original);
    if (empty) expect(sent.at(-1)?.body.text).toBe('Сначала создай сессию daddy.');
    if (selector) {
      original = message(12, '/session ' + first!.id);
      await bot.handle(original);
      expect(f.store.tasks()).toHaveLength(1);
      f.store.setSetting('telegram.currentDaddy', null);
      await bot.handle(message(14, '/task --no-plan -- Second'));
    }
    const target = selector ? first! : f.daddy.create({ workspaceId: f.workspace.id, title: 'B' });
    if (newer) {
      f.store.setSetting('telegram.currentDaddy', null);
      await bot.handle(message(15, '/task --no-plan -- Second'));
    }
    if (!selector && !newer) {
      if (topic) await bot.handle(message(15, '/attach ' + target.id));
      else {
        await bot.handle(message(15, '/session ' + target.id));
        expect(f.store.setting('telegram.currentDaddy')).toBe(target.id);
      }
    }
    const before = f.store.tasks().length;
    await bot.stop();
    ({ bot, sent } = open());
    await bot.handle({ ...original, update_id: 16 });
    expect(f.store.tasks()).toHaveLength(before);
    if (newer) {
      await bot.handle(message(17, '/session ' + target.id));
      expect(f.store.tasks(target.id).map((task) => task.requirements)).toEqual(['Second']);
      expect(f.daddy.group(target.id).title).toBe('B');
      expect(f.daddy.group(target.id).daddyState).toBe('active');
      return;
    }
    if (!selector) {
      expect(f.daddy.group(target.id).title).toBe('B');
      expect(f.daddy.group(target.id).daddyState).toBe('active');
      await bot.handle(message(17, command));
      if (scenario.includes('rename')) expect(f.daddy.group(target.id).title).toBe('New name');
      else if (scenario.includes('pause'))
        expect(f.daddy.group(target.id).daddyState).toBe('paused');
      else expect(f.store.tasks(target.id)).toHaveLength(1);
    }
    if (selector) {
      await bot.handle(message(17, '/session ' + target.id));
      expect(f.store.tasks()).toHaveLength(before + 1);
    }
  } finally {
    await bot.stop();
    await f.close();
  }
});

it.each([false, true])(
  'recovers a standalone session selection on either side of the write, committed=%s',
  async (committed) => {
    const f = daddyFixture(true);
    const open = () => {
      const { api } = transport();
      const bot = new Telegram(f.engine, api, 'fixture_bot');
      bot.configure({
        daddy: f.daddy,
        catalogue,
        updates: new UpdateMonitor(f.store, { agents: [] }),
      });
      return bot;
    };
    let bot = open();
    try {
      f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
      const first = f.daddy.create({ workspaceId: f.workspace.id });
      const second = f.daddy.create({ workspaceId: f.workspace.id });
      f.store.setSetting('telegram.currentDaddy', first.id);
      const selection = update(50, '/session ' + second.id);
      selection.message!.message_id = 50;
      if (committed) await bot.handle(selection);
      else {
        const save = f.store.setSetting.bind(f.store);
        const interrupt = vi.spyOn(f.store, 'setSetting').mockImplementation((key, value) => {
          if (key === 'telegram.currentDaddy' && value === second.id)
            throw new Error('Interrupted selection');
          save(key, value);
        });
        try {
          await bot.handle(selection);
        } finally {
          interrupt.mockRestore();
        }
      }
      expect(f.store.setting('telegram.currentDaddy')).toBe(committed ? second.id : first.id);
      await bot.stop();
      bot = open();
      await bot.handle({ ...selection, update_id: 51 });
      expect(f.store.setting('telegram.currentDaddy')).toBe(second.id);
      await bot.handle(update(52, '/task --no-plan -- Use B'));
      expect(f.store.tasks(second.id).map(({ requirements }) => requirements)).toEqual(['Use B']);
      await bot.handle(update(53, '/session ' + first.id));
      await bot.handle({ ...selection, update_id: 54 });
      expect(f.store.setting('telegram.currentDaddy')).toBe(first.id);
    } finally {
      await bot.stop();
      await f.close();
    }
  },
);

it.each([
  'legacy text',
  'legacy button before upgrade',
  'legacy interrupted b833',
  'legacy interrupted then task button',
  'legacy interrupted then task text',
  'legacy interrupted then task button after prune',
  'legacy interrupted then task text after prune',
  'legacy interrupted then rename button',
  'legacy interrupted then navigation',
  'legacy interrupted then navigation from earlier menu',
  'legacy interrupted then rename button interrupted before reply acknowledged',
  'legacy interrupted then rename button interrupted before reply',
  'legacy interrupted then navigation after web pause from earlier menu pruned action',
  'legacy interrupted then refresh pause button from unused earlier menu pruned action',
  'legacy interrupted then rename button pruned before upgrade',
  'legacy interrupted then rename button delayed response',
  'legacy interrupted then rename button delayed event',
  'legacy interrupted then navigation after web pause from earlier menu',
  'legacy interrupted then navigation after web resume from earlier menu',
  'legacy interrupted then refresh pause button from unused earlier menu same millisecond',
  'legacy interrupted then refresh resume button from unused earlier menu',
  'legacy interrupted then refresh pause button from unused earlier menu',
  'legacy interrupted then navigation after rename from earlier menu',
  'legacy interrupted then rename button with new locale',
  'legacy interrupted then rename button with new title',
  'legacy interrupted then refresh pause from unused earlier menu',
  'legacy interrupted then refresh rename from unused invitation',
  'legacy interrupted then refresh resume',
  'legacy interrupted then refresh pause',
  'legacy interrupted 12157',
  'legacy button after upgrade',
  'legacy invitation after upgrade',
  'interrupted then refresh resume',
  'interrupted then refresh pause',
  'interrupted then explicit same',
  'interrupted text',
  'interrupted then button',
  'sessions button',
  'models back',
])('keeps the later session after replaying a selection: %s', async (scenario) => {
  const f = daddyFixture(true);
  const open = () => {
    const { api, sent } = transport();
    const bot = new Telegram(f.engine, api, 'fixture_bot');
    bot.configure({
      daddy: f.daddy,
      catalogue,
      updates: new UpdateMonitor(f.store, { agents: [] }),
    });
    if (scenario.includes('delayed ') || scenario.includes('button from unused earlier menu'))
      vi.spyOn(api.delivery! as unknown as { clock(): number }, 'clock').mockImplementation(() =>
        Date.now(),
      );
    return { bot, sent, api };
  };
  let { bot, sent, api } = open();
  const message = (id: number, text: string) => {
    const value = update(id, text);
    value.message!.message_id = id;
    return value;
  };
  const button = (id: number, groupId: string): Update => ({
    update_id: id,
    callback_query: {
      id: 'selection-' + id,
      from: { id: 7 },
      data: 'dad:open:' + groupId,
      message: { message_id: id - 1, chat: { id: 7, type: 'private' } },
    },
  });
  try {
    f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
    if (scenario.endsWith('same millisecond')) vi.setSystemTime(new Date());
    const [a, b, c] = ['Session A', 'Session B', 'Session C'].map((title) =>
      f.daddy.create({ workspaceId: f.workspace.id, title }),
    );
    await bot.handle(message(10, '/session ' + a.id));
    const earlyMenu = scenario.includes('earlier menu');
    const interruptedRename = scenario.includes('interrupted before reply');
    const unusedInvitation = scenario.endsWith('unused invitation');
    const resumeButton = scenario.includes('resume button');
    const refreshButton = scenario.includes('button from unused earlier menu');
    const navigationAfterRename = scenario.includes('navigation after rename');
    const delayedRename = scenario.includes('delayed ');
    const webChange = scenario.includes('after web');
    const sameMillisecond = scenario.endsWith('same millisecond');
    const ordinaryAfterEarlierMenu = scenario.includes('unused earlier') || unusedInvitation;
    if (unusedInvitation) {
      f.store.setSetting('telegram.currentDaddy', null);
      await bot.handle(message(11, '/task --no-plan -- Old invitation'));
      f.store.setSetting('telegram.newSession:7:7:0:command', null);
    }
    if (earlyMenu) {
      await bot.handle(message(11, '/sessions'));
      await vi.waitFor(() =>
        expect(
          sent.some(({ body }) => JSON.stringify(body.reply_markup)?.includes('dad:open:' + c.id)),
        ).toBe(true),
      );
    }
    if (ordinaryAfterEarlierMenu || navigationAfterRename)
      await bot.handle(message(46, '/session ' + c.id));
    if (resumeButton) await bot.handle(message(47, '/pause'));
    if (scenario.includes('after web resume')) await f.daddy.pause(c.id);
    let first = message(12, '/session ' + b.id);
    if (scenario === 'sessions button' || scenario === 'models back') {
      await bot.handle(message(11, scenario === 'models back' ? '/models' : '/sessions'));
      if (scenario === 'models back') await bot.handle(message(11 + 20, '/session ' + b.id));
      if (scenario === 'models back') await bot.handle(message(11 + 21, '/models'));
      const keys = sent.filter(({ method }) => method === 'sendMessage').at(-1)?.body
        .reply_markup as {
        inline_keyboard: { text: string; callback_data?: string }[][];
      };
      first = button(12, b.id);
      const shown = keys.inline_keyboard
        .flat()
        .find(({ text, callback_data }) =>
          scenario === 'models back'
            ? text === 'Назад' && callback_data
            : text === b.title && callback_data,
        );
      expect(shown?.callback_data).toBeTruthy();
      first.callback_query!.data = shown!.callback_data;
      await bot.handle(first);
    } else if (scenario.includes('interrupted')) {
      const save = f.store.setSetting.bind(f.store);
      const interrupt = vi.spyOn(f.store, 'setSetting').mockImplementation((key, value) => {
        if (key === 'telegram.currentDaddy' && value === b.id)
          throw new Error('Interrupted selection');
        save(key, value);
      });
      try {
        await bot.handle(first);
      } finally {
        interrupt.mockRestore();
      }
    } else await bot.handle(first);
    const legacy = scenario.startsWith('legacy');
    const stripVersion = () =>
      f.store.db.prepare("DELETE FROM settings WHERE key GLOB 'telegram.selectionVersion:*'").run();
    if (legacy && scenario.endsWith('after upgrade')) {
      f.store.setSetting('telegram.sessionReply:telegram:bot:fixture_bot:7:7:0:12', {
        groupId: b.id,
      });
      stripVersion();
    }
    const legacyInterruption = scenario.startsWith('legacy interrupted');
    const refresh = scenario.includes('refresh');
    const same = scenario.endsWith('explicit same');
    const later = same ? a : c;
    const taskChoice = scenario.includes('then task');
    const renameChoice = scenario.includes('then rename');
    const navigation = scenario.includes('then navigation');
    const explicit = taskChoice || renameChoice || navigation;
    if (legacyInterruption) {
      f.store.setSetting('telegram.sessionReply:telegram:bot:fixture_bot:7:7:0:12', {
        groupId: b.id,
      });
      if (explicit) {
        if (webChange) {
          const app = Fastify();
          registerDaddy(app, f.daddy);
          try {
            const action = scenario.includes('web resume') ? 'resume' : 'pause';
            const response = await app.inject({
              method: 'POST',
              url: '/api/daddy/sessions/' + c.id + '/' + action,
            });
            expect(response.statusCode).toBe(200);
          } finally {
            await app.close();
          }
        }
        if (navigationAfterRename) await bot.handle(message(13, '/rename New C'));
        else f.store.setSetting('telegram.currentDaddy', null);
        const invitedAt = Date.now();
        if (delayedRename) vi.setSystemTime(invitedAt);
        if (!earlyMenu)
          await bot.handle(
            message(
              13,
              navigation
                ? '/sessions'
                : renameChoice
                  ? '/rename Pick C'
                  : '/task --no-plan -- Pick C',
            ),
          );
        if (navigation || scenario.includes('button')) {
          const menuTitle = navigationAfterRename ? 'Session C' : c.title;
          const menu = sent
            .filter(
              ({ method, body }) =>
                method === 'sendMessage' && JSON.stringify(body.reply_markup)?.includes(menuTitle),
            )
            .at(-1)?.body.reply_markup as {
            inline_keyboard: { text: string; callback_data: string }[][];
          };
          const choose = button(14, c.id);
          choose.callback_query!.data = menu.inline_keyboard
            .flat()
            .find(({ text }) => text === menuTitle)!.callback_data;
          if (delayedRename) {
            const event = f.store.event.bind(f.store);
            if (scenario.endsWith('delayed event'))
              vi.spyOn(f.store, 'event').mockImplementation((...args) => {
                if (args[1] === 'daddy.renamed') vi.setSystemTime(invitedAt + 600_002);
                return event(...args);
              });
            const rename = f.daddy.rename.bind(f.daddy);
            vi.spyOn(f.daddy, 'rename').mockImplementationOnce((...args) => {
              const result = rename(...args);
              vi.setSystemTime(invitedAt + 600_002);
              return result;
            });
            vi.setSystemTime(invitedAt + 599_998);
          }
          try {
            if (interruptedRename) {
              vi.spyOn(api, 'send').mockRejectedValueOnce(
                Object.assign(new Error('Interrupted before queuing rename reply'), {
                  code: 'ERR_SQLITE_ERROR',
                }),
              );
              await expect(bot.handle(choose)).rejects.toThrow(
                'Interrupted before queuing rename reply',
              );
              expect(f.daddy.group(c.id).title).toBe('Pick C');
              expect(f.store.setting('telegram.operationResult:14')).toMatchObject({
                chatId: 7,
                ownerId: 7,
              });
              vi.mocked(api.send).mockRestore();
              if (scenario.endsWith('acknowledged')) {
                await bot.handle(choose);
                expect(f.store.setting('telegram.operationResult:14')).toBeUndefined();
              }
            } else await bot.handle(choose);
          } finally {
            if (delayedRename) vi.useRealTimers();
          }
        } else await bot.handle(message(14, '/session ' + c.id));
      } else if (refreshButton) {
        const label = resumeButton ? 'Продолжить' : 'Пауза';
        const board = sent
          .filter(
            ({ method, body }) =>
              method === 'sendMessage' && JSON.stringify(body.reply_markup)?.includes(label),
          )
          .at(-1)?.body.reply_markup as {
          inline_keyboard: { text: string; callback_data: string }[][];
        };
        const resume = button(14, c.id);
        resume.callback_query!.data = board.inline_keyboard
          .flat()
          .find(({ text }) => text.includes(label))!.callback_data;
        // Keep the event in a later millisecond than the previous board.
        if (!sameMillisecond) vi.setSystemTime(Date.now() + 10);
        try {
          await bot.handle(resume);
        } finally {
          vi.useRealTimers();
        }
      } else if (ordinaryAfterEarlierMenu) {
        await bot.handle(message(14, unusedInvitation ? '/rename Pick C' : '/pause'));
      } else if (refresh) {
        if (scenario.endsWith('resume')) await f.daddy.pause(a.id);
        await bot.handle(message(14, scenario.endsWith('resume') ? '/resume' : '/pause'));
      }
      if (
        scenario.endsWith('pruned before upgrade') ||
        scenario.includes('rename button with') ||
        delayedRename
      )
        f.store.db
          .prepare("DELETE FROM bot_actions WHERE json_extract(data,'$.kind')='choose-session'")
          .run();
      if (interruptedRename || scenario.endsWith('pruned action')) {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60000);
        try {
          await bot.handle(message(48, '/pool'));
        } finally {
          clock.mockRestore();
        }
        // b833c28a did not save a choice receipt when pruning bot_actions.
        if (interruptedRename)
          f.store.db
            .prepare("DELETE FROM settings WHERE key GLOB 'telegram.sessionChoiceSelection:*'")
            .run();
      }
      if (scenario.endsWith('new locale')) await bot.handle(message(18, '/language en'));
      if (scenario.endsWith('new title')) f.daddy.rename(c.id, 'Another title');
      stripVersion();
      if (navigation)
        f.store.db
          .prepare("DELETE FROM settings WHERE key GLOB 'telegram.selectionCallback:*'")
          .run();
    } else if (refresh)
      await bot.handle(message(14, scenario.endsWith('resume') ? '/resume' : '/pause'));
    else if (scenario.includes('button') && scenario !== 'sessions button')
      await bot.handle(button(14, c.id));
    else if (scenario.includes('invitation')) {
      f.store.setSetting('telegram.currentDaddy', null);
      await bot.handle(message(13, '/task --no-plan -- Select the target'));
      await bot.handle(message(14, '/session ' + c.id));
    } else await bot.handle(message(14, '/session ' + later.id));
    if (legacy && !legacyInterruption && !scenario.endsWith('after upgrade')) {
      f.store.setSetting('telegram.sessionReply:telegram:bot:fixture_bot:7:7:0:12', {
        groupId: b.id,
      });
      if (scenario === 'legacy text')
        f.store.setSetting('telegram.sessionReply:telegram:bot:fixture_bot:7:7:0:14', {
          groupId: c.id,
        });
      stripVersion();
    }
    expect(f.store.setting('telegram.currentDaddy')).toBe(
      (refresh || (legacyInterruption && !explicit)) && !ordinaryAfterEarlierMenu ? a.id : later.id,
    );
    await bot.stop();
    ({ bot, sent, api } = open());
    if (scenario.endsWith('after prune')) {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60000);
      try {
        await bot.handle(message(48, '/resume'));
        expect(
          f.store.db
            .prepare(
              "SELECT count(*) AS count FROM bot_actions WHERE json_extract(data,'$.kind')='choose-session'",
            )
            .get()?.count,
        ).toBe(0);
      } finally {
        clock.mockRestore();
      }
    }
    await bot.handle({ ...first, update_id: 50 });
    if (webChange) expect(f.store.setting('telegram.currentDaddy')).toBe(c.id);
    // A paused session rejects task input. Resume it without changing the Telegram route.
    if (scenario.includes('after web pause')) await f.daddy.resume(c.id);
    await bot.handle(message(51, '/task --no-plan -- Following'));
    expect(
      f.store
        .tasks((refresh || (legacyInterruption && !explicit) ? b : later).id)
        .map(({ requirements }) => requirements),
    ).toContain('Following');
    if (!refresh && !legacyInterruption) expect(f.store.tasks(b.id)).toHaveLength(0);
    if (first.callback_query) {
      await bot.handle({
        ...first,
        update_id: 52,
        callback_query: { ...first.callback_query, id: 'new-press' },
      });
      await bot.handle(message(53, '/task --no-plan -- New click'));
      expect(f.store.tasks(b.id).map(({ requirements }) => requirements)).toEqual(['New click']);
    }
  } finally {
    await bot.stop();
    await f.close();
  }
});

it.each(
  ['before delivery', 'after delivery', 'before delivery then another choice'].flatMap((cut) =>
    [false, true].flatMap((models) => [false, true].map((expired) => ({ cut, models, expired }))),
  ),
)(
  'recovers the callback result without selecting again, $cut models=$models expired=$expired',
  async ({ cut, models, expired }) => {
    const f = daddyFixture(true);
    const open = (simulateExpiry = false, restarted = false) => {
      const { api, sent } = transport(restarted ? 100 : 0);
      if (simulateExpiry) {
        const call = api.call.bind(api);
        vi.spyOn(api, 'call').mockImplementation(async (method, body, signal) => {
          if (method === 'answerCallbackQuery')
            throw Object.assign(new Error('query is too old'), { telegramStatus: 400 });
          return call(method, body, signal);
        });
      }
      const bot = new Telegram(f.engine, api, 'fixture_bot');
      bot.configure({
        daddy: f.daddy,
        catalogue,
        updates: new UpdateMonitor(f.store, { agents: [] }),
      });
      return { bot, api, sent };
    };
    let { bot, api, sent } = open();
    try {
      f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
      const a = f.daddy.create({ workspaceId: f.workspace.id, title: 'Session A' });
      const b = f.daddy.create({ workspaceId: f.workspace.id, title: 'Session B' });
      if (models) await bot.handle(update(8, '/session ' + b.id));
      await bot.handle(update(9, models ? '/models' : '/sessions'));
      const originalCard = sent.filter(({ method }) => method === 'sendMessage').at(-1)!;
      const keyboard = originalCard.body.reply_markup as {
        inline_keyboard: { text: string; callback_data?: string }[][];
      };
      const token = keyboard.inline_keyboard
        .flat()
        .find(({ text }) => text === (models ? 'Назад' : b.title));
      expect(token?.callback_data).toBeTruthy();
      const originalMessageId = sent.indexOf(originalCard) + 1;
      const click: Update = {
        update_id: 11,
        callback_query: {
          id: 'selection-b',
          data: token!.callback_data,
          from: { id: 7 },
          message: { message_id: originalMessageId, chat: { id: 7, type: 'private' } },
        },
      };
      if (cut.startsWith('before')) {
        const interrupted = vi
          .spyOn(api, 'send')
          .mockRejectedValueOnce(
            Object.assign(new Error('Interrupted before delivery'), { code: 'ERR_SQLITE_ERROR' }),
          );
        await expect(bot.handle(click)).rejects.toThrow('Interrupted before delivery');
        interrupted.mockRestore();
      } else await bot.handle(click);
      expect(f.store.setting('telegram.currentDaddy')).toBe(b.id);
      if (cut.includes('another')) await bot.handle(update(12, '/session ' + a.id));
      await bot.stop();
      ({ bot, api, sent } = open(expired, true));
      await bot.handle(click);
      await bot.handle({ ...click, update_id: 13 });
      const cards = sent
        .filter(({ method }) => method === 'sendMessage')
        .map(({ body }) => body.text);
      if (cut === 'before delivery') {
        expect(cards.filter((card) => String(card).includes(b.title))).toHaveLength(1);
        const sentCard = sent.findIndex(({ method }) => method === 'sendMessage');
        const removed = sent.findIndex(
          ({ method, body }) => method === 'deleteMessage' && body.message_id === originalMessageId,
        );
        expect(removed).toBeGreaterThan(sentCard);
      } else if (cut === 'after delivery') expect(cards).toHaveLength(0);
      else expect(cards.join(' ')).toContain('Действие уже выполнено');
      expect(f.store.setting('telegram.currentDaddy')).toBe(cut.includes('another') ? a.id : b.id);
    } finally {
      await bot.stop();
      await f.close();
    }
  },
);

it.each([false, true])(
  'returns a committed task choice even if the callback expired, expired=%s',
  async (expired) => {
    const f = daddyFixture(true);
    const open = (rejectAck = false) => {
      const { api, sent } = transport();
      if (rejectAck) {
        const call = api.call.bind(api);
        vi.spyOn(api, 'call').mockImplementation(async (method, body, signal) => {
          if (method === 'answerCallbackQuery')
            throw Object.assign(new Error('query is too old'), { telegramStatus: 400 });
          return call(method, body, signal);
        });
      }
      const bot = new Telegram(f.engine, api, 'fixture_bot');
      bot.configure({
        daddy: f.daddy,
        catalogue,
        updates: new UpdateMonitor(f.store, { agents: [] }),
      });
      return { bot, sent };
    };
    let { bot, sent } = open();
    try {
      f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
      const group = f.daddy.create({ workspaceId: f.workspace.id });
      await bot.handle(update(1, '/task --no-plan -- Keep task'));
      const card = sent.filter(({ method }) => method === 'sendMessage').at(-1)!;
      const markup = card.body.reply_markup as { inline_keyboard: { callback_data: string }[][] };
      const callback: Update = {
        update_id: 2,
        callback_query: {
          id: 'expired-choice',
          from: { id: 7 },
          data: markup.inline_keyboard[0][0].callback_data,
          message: { message_id: 1, chat: { id: 7, type: 'private' } },
        },
      };
      await bot.handle(callback);
      const task = f.store.tasks(group.id)[0]!;
      expect(task.requirements).toBe('Keep task');
      await bot.stop();
      ({ bot, sent } = open(expired));
      await bot.handle({ ...callback, update_id: 3 });
      expect(f.store.tasks(group.id).map(({ id }) => id)).toEqual([task.id]);
      expect(sent.filter(({ method }) => method === 'sendMessage').at(-1)?.body.text).toContain(
        task.id.slice(0, 8),
      );
    } finally {
      await bot.stop();
      await f.close();
    }
  },
);
