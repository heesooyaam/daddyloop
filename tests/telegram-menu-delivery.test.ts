import { expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { daddyFixture } from './daddy-fixture.js';
import { catalogue } from './planning-fixture.js';
import { Store } from '../src/core/store.js';
import { UpdateMonitor } from '../src/core/updates.js';
import { setLocale } from '../src/core/preferences.js';
import { Telegram, TelegramApi, type Update } from '../src/integrations/telegram.js';
import { TelegramDelivery } from '../src/integrations/telegram-delivery.js';
import { TelegramText } from '../src/integrations/telegram-text.js';

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, promise };
}
const text = (v: string) => new TelegramText().add(v);

it.each(
  (['topic', 'private'] as const).flatMap((kind) =>
    [false, true].flatMap((afterFlood) =>
      [false, true].map((selected) => ({ kind, afterFlood, selected })),
    ),
  ),
)(
  'delivers /queue and status during an in-flight reply ($kind, drained 429=$afterFlood)',
  async ({ kind, afterFlood, selected }) => {
    const f = daddyFixture(true),
      started = gate(),
      release = gate(),
      confirmed: string[] = [];
    let sequence = 100;
    let rateLimited = false;
    let blockedEditId: number | undefined;
    if (afterFlood) vi.useFakeTimers({ toFake: ['Date'] });
    const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, options) => {
      const body = JSON.parse(String(options?.body));
      const method = String(url).split('/').at(-1)!;
      if (method === 'sendMessage' && body.text === 'Trigger 429' && !rateLimited) {
        rateLimited = true;
        return Response.json({
          ok: false,
          error_code: 429,
          description: 'Flood wait',
          parameters: { retry_after: 10 },
        });
      }
      if (method === 'sendMessage' || method === 'editMessageText') {
        if (body.text === 'Agent A') {
          if (method === 'editMessageText') blockedEditId = body.message_id;
          started.open();
          await release.promise;
        }
        confirmed.push(body.text);
      }
      return Response.json({
        ok: true,
        result: method === 'sendMessage' ? { message_id: ++sequence } : true,
      });
    });
    const bot = new Telegram(f.engine, api, 'fixture_bot');
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const dest = kind === 'topic' ? { chatId: -10042, threadId: 17 } : { chatId: 7 };
    const chat = { id: dest.chatId, type: kind === 'topic' ? 'supergroup' : 'private' };
    const msg = (id: number, value: string): Update => ({
      update_id: id,
      message: {
        message_id: id,
        chat,
        from: { id: 7 },
        message_thread_id: dest.threadId,
        text: value,
      },
    });
    const cb: Update = {
      update_id: 3,
      callback_query: {
        id: 'c3',
        data: 'dad:status:' + group.id,
        from: { id: 7 },
        message: { message_id: 44, chat, message_thread_id: dest.threadId },
      },
    };
    const outgoingMenus = () =>
      f.store.db
        .prepare(
          "SELECT value FROM settings WHERE key GLOB 'telegram.delivery:*' AND json_extract(value,'$.options.requestedMenu')=1",
        )
        .all()
        .map(({ value }) => JSON.parse(String(value)));
    setLocale(f.store, 'en');
    bot.configure({
      catalogue,
      updates: new UpdateMonitor(f.store, { agents: [] }),
      daddy: f.daddy,
    });
    f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
    f.store.setSetting('telegram.group', { chatId: -10042, ownerId: 7 });
    if (selected) f.store.setSetting('telegram.currentDaddy', group.id);
    if (selected)
      f.store.db.prepare('INSERT INTO telegram_topics VALUES(?,?,?)').run(
        '7:-10042:' + group.id,
        group.id,
        JSON.stringify({
          chatId: -10042,
          threadId: 17,
          ownerId: 7,
          groupId: group.id,
          title: group.title,
        }),
      );
    const before = f.store.jobs().length + f.store.daddyJobs().length;
    const options = { key: 'first', groupId: group.id, replace: afterFlood };
    let first: Promise<unknown> | undefined;
    try {
      if (afterFlood) {
        await api.delivery!.send(dest, text('Old status'), options);
        await api.delivery!.send(dest, text('Trigger 429'), { key: 'flood' });
        vi.setSystemTime(Date.now() + 20_000);
        await api.delivery!.flush();
        expect(api.delivery!.status().pending).toBe(0);
        confirmed.length = 0;
        await api.delivery!.stop();
        api.delivery = new TelegramDelivery(f.store, api, 'fixture_bot:local');
      }
      first = api.delivery!.send(dest, text('Agent A'), options);
      await started.promise;
      if (afterFlood) expect(blockedEditId).toBe(101);
      await api.delivery!.send(dest, text('Agent B'), { key: 'second', groupId: group.id });
      const command = msg(2, kind === 'topic' ? '/QUEUE@fixture_bot' : '/queue');
      const response = bot.handle(command);
      const expectedMenus = selected ? 2 : 1;
      await vi.waitFor(() => expect(confirmed).toHaveLength(1));
      await response;
      if (selected) await bot.handle(cb);
      await vi.waitFor(() =>
        expect(outgoingMenus().map((x) => x.status)).toEqual(Array(expectedMenus).fill('sent')),
      );
      expect(confirmed).toHaveLength(expectedMenus);
      expect(confirmed[0]).toContain(selected ? 'Task queue' : 'Choose a session');
      expect(
        outgoingMenus().every(
          (x) => x.firstAttemptAt >= x.createdAt && x.sentAt >= x.firstAttemptAt,
        ),
      ).toBe(true);
      expect(f.store.jobs().length + f.store.daddyJobs().length).toBe(before);
      // An accepted menu survives a lost incoming receipt. The same native input has one delivery.
      f.store.db.prepare('DELETE FROM bot_receipts WHERE id IN (2,3)').run();
      await bot.handle(command);
      if (selected) await bot.handle(cb);
      expect(outgoingMenus()).toHaveLength(expectedMenus);
      await bot.handle(msg(4, '/queue@other_bot'));
      expect(confirmed).toHaveLength(expectedMenus);
      release.open();
      await first;
      await api.delivery!.flush();
      expect(confirmed.filter((t) => t === 'Agent A' || t === 'Agent B')).toEqual([
        'Agent A',
        'Agent B',
      ]);
    } finally {
      release.open();
      await first;
      await bot.stop();
      await f.close();
      vi.useRealTimers();
    }
  },
);

it('shares a Telegram flood wait across both sends and resumes a partially confirmed reply after restart', async () => {
  const f = daddyFixture(true),
    sent: string[] = [],
    ack: string[] = [],
    started = gate(),
    release = gate();
  const target = { chatId: 7 };
  let clock = 1000,
    failMenu = true,
    id = 0;
  f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
  const api = {
    call: async (_method: string, body: { text: string }) => {
      sent.push(body.text);
      if (sent.length === 1) {
        started.open();
        await release.promise;
      }
      if (body.text === 'Queue' && failMenu) {
        failMenu = false;
        throw Object.assign(new Error('Flood wait'), { telegramStatus: 429, retryAfter: 10 });
      }
      ack.push(body.text);
      return { message_id: ++id };
    },
  } as unknown as TelegramApi;
  const old = new TelegramDelivery(f.store, api, 'fixture', () => clock);
  let opened: Store | undefined, restored: TelegramDelivery | undefined;
  const first = old.send(target, text('A'.repeat(4500)), { key: 'a' });
  try {
    await started.promise;
    await old.send(target, text('Queue'), { key: 'menu', requestedMenu: true });
    await vi.waitFor(() => expect(f.store.setting('telegram.deliveryLimit:fixture')).toBe(11000));
    release.open();
    await first;
    await old.stop();
    expect(sent).toHaveLength(2);
    expect(ack).toHaveLength(1);
    opened = new Store(join(f.dir, 'state.sqlite'));
    restored = new TelegramDelivery(opened, api, 'fixture', () => clock);
    await restored.send(target, text('Agent B'), { key: 'b' });
    await restored.flush();
    clock = 10999;
    await restored.flush();
    expect(sent).toHaveLength(2);
    clock = 11000;
    await restored.flush();
    expect(ack.filter((v) => v === 'Queue')).toEqual(['Queue']);
    expect(ack.filter((v) => v !== 'Queue').join('')).toBe('A'.repeat(4500) + 'Agent B');
    expect(restored.status().pending).toBe(0);
  } finally {
    release.open();
    await first;
    await old.stop();
    await restored?.stop();
    opened?.close();
    await f.close();
  }
});

it('keeps a menu durable during a flood wait from agent delivery and suppresses it after a topic moves', async () => {
  const f = daddyFixture(true);
  const group = f.daddy.create({ workspaceId: f.workspace.id });
  f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
  f.store.setSetting('telegram.group', { chatId: -10042, ownerId: 7 });
  const target = { chatId: -10042, threadId: 17 },
    tk = '7:-10042:' + group.id;
  const bind = (threadId: number) =>
    f.store.db
      .prepare('INSERT OR REPLACE INTO telegram_topics VALUES(?,?,?)')
      .run(tk, group.id, JSON.stringify({ ...target, threadId, ownerId: 7, groupId: group.id }));
  bind(17);
  let now = 1000;
  const call = vi.fn(async () => ({ message_id: 1 }));
  call.mockRejectedValueOnce(
    Object.assign(new Error('Flood wait'), { retryAfter: 30, telegramStatus: 429 }),
  );
  const api = { call } as unknown as TelegramApi;
  const old = new TelegramDelivery(f.store, api, 'fixture', () => now);
  let next: TelegramDelivery | undefined;
  try {
    await old.send(target, text('agent'), { key: 'agent' });
    await old.send(target, text('Queue'), {
      key: 'menu',
      requestedMenu: true,
      menuTopicGroupId: group.id,
    });
    await old.flush();
    expect(call).toHaveBeenCalledTimes(1);
    await old.stop();
    bind(18);
    now = 31000;
    next = new TelegramDelivery(f.store, api, 'fixture', () => now);
    await next.flush();
    expect(call).toHaveBeenCalledTimes(2);
    const status = f.store.db
      .prepare(
        "SELECT json_extract(value,'$.status') AS state FROM settings WHERE key GLOB 'telegram.delivery:*' AND json_extract(value,'$.options.key')='menu'",
      )
      .get();
    expect(status?.state).toBe('cancelled');
  } finally {
    await old.stop();
    await next?.stop();
    await f.close();
  }
});

it('keeps the longest global flood wait and aborts both in-flight dispatches on stop', async () => {
  const f = daddyFixture(),
    a = gate(),
    b = gate(),
    calls: string[] = [];
  let time = 100,
    shutdown = false,
    aborted = 0;
  const call = async (_method: string, body: { text: string }, signal: AbortSignal) => {
    calls.push(body.text);
    if (shutdown)
      return new Promise((_resolve, reject) =>
        signal.addEventListener(
          'abort',
          () => {
            aborted++;
            reject(new Error('Stopped'));
          },
          { once: true },
        ),
      );
    if (body.text === 'long') {
      await a.promise;
      throw Object.assign(new Error('wait 30'), { retryAfter: 30 });
    }
    await b.promise;
    throw Object.assign(new Error('wait 5'), { retryAfter: 5 });
  };
  f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
  f.store.setSetting('telegram.group', { chatId: -10042, ownerId: 7 });
  const q = new TelegramDelivery(
    f.store,
    { call } as unknown as TelegramApi,
    'fixture',
    () => time,
  );
  try {
    const old = q.send({ chatId: 7 }, text('long'), { key: 'long' });
    await q.send({ chatId: -10042, threadId: 17 }, text('short'), {
      key: 'short',
      requestedMenu: true,
    });
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    a.open();
    await old;
    time = 200;
    b.open();
    await q.flush();
    expect(f.store.setting('telegram.deliveryLimit:fixture')).toBe(30100);
    time = 30099;
    await q.flush();
    expect(calls).toHaveLength(2);
    time = 30100;
    shutdown = true;
    const pending = q.flush();
    await vi.waitFor(() => expect(calls).toHaveLength(4));
    await q.stop();
    await pending;
    expect(aborted).toBe(2);
    expect(q.status().pending).toBe(2);
  } finally {
    a.open();
    b.open();
    await q.stop();
    await f.close();
  }
});

it.each([false, true])(
  'restores a queued legacy invitation alongside a blocked agent send, topic=%s',
  async (topic) => {
    const f = daddyFixture(true);
    const started = gate(),
      release = gate(),
      sent: string[] = [];
    const destination = topic ? { chatId: -10042, threadId: 20 } : { chatId: 7 };
    let block = false;
    const api = {
      call: async (_method: string, body: { text: string }) => {
        if (body.text === 'Agent A') {
          started.open();
          if (block) await release.promise;
        }
        sent.push(body.text);
        return { message_id: sent.length };
      },
    } as unknown as TelegramApi;
    const seed = new TelegramDelivery(f.store, api, 'fixture');
    let restored: TelegramDelivery | undefined, opened: Store | undefined;
    try {
      f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
      if (topic) f.store.setSetting('telegram.group', { chatId: -10042, ownerId: 7 });
      await seed.stop();
      await seed.send(destination, text('Agent A'), { key: 'agent-a' });
      await seed.send(
        destination,
        {
          ...text('Choose a session'),
          buttons: [[{ text: 'A', callback_data: 'dad:choose:fixture' }]],
        },
        { key: 'session-choice:fixture' },
      );
      block = true;
      opened = new Store(join(f.dir, 'state.sqlite'));
      restored = new TelegramDelivery(opened, api, 'fixture');
      const pending = restored.flush();
      await started.promise;
      await vi.waitFor(() => expect(sent).toEqual(['Choose a session']));
      release.open();
      await pending;
      await restored.flush();
      expect(sent).toEqual(['Choose a session', 'Agent A']);
    } finally {
      release.open();
      await restored?.stop();
      opened?.close();
      await f.close();
    }
  },
);

it('keeps the first status ahead of requested menus in a new topic', async () => {
  const f = daddyFixture();
  const started = gate();
  const release = gate();
  const sent: { chat: number; thread?: number; text: string }[] = [];
  let firstStarted = false;
  let nextId = 100;
  f.daddy.create({ workspaceId: f.workspace.id, title: 'New session' });
  f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
  f.store.setSetting('telegram.group', { chatId: -10042, ownerId: 7 });
  setLocale(f.store, 'en');
  const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, init) => {
    const method = String(url).split('/').at(-1)!;
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (method === 'getUpdates')
      return new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) reject(init.signal.reason);
        else
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), {
            once: true,
          });
      });
    if (method === 'createForumTopic')
      return Response.json({ ok: true, result: { message_thread_id: 17 } });
    if (method === 'sendMessage') {
      if (body.message_thread_id === 17 && !firstStarted) {
        firstStarted = true;
        started.open();
        await release.promise;
      }
      sent.push({ chat: body.chat_id, thread: body.message_thread_id, text: body.text });
    }
    return Response.json({ ok: true, result: { message_id: ++nextId } });
  });
  const bot = new Telegram(f.engine, api, 'fixture_bot');
  bot.configure({ daddy: f.daddy, catalogue, updates: new UpdateMonitor(f.store, { agents: [] }) });
  const topicMessages = () => sent.filter(({ thread }) => thread === 17);
  try {
    bot.start();
    await started.promise;
    await bot.handle({
      update_id: 11,
      message: {
        message_id: 11,
        text: '/queue',
        from: { id: 7 },
        chat: { id: -10042, type: 'supergroup' },
        message_thread_id: 17,
      },
    });
    await api.delivery!.send({ chatId: 7 }, text('Independent private menu'), {
      requestedMenu: true,
      key: 'private-menu',
    });
    await vi.waitFor(() =>
      expect(sent).toContainEqual({
        chat: 7,
        thread: undefined,
        text: 'Independent private menu',
      }),
    );
    expect(topicMessages()).toEqual([]);
    release.open();
    await vi.waitFor(() =>
      expect(topicMessages().some(({ text }) => text.includes('Task queue'))).toBe(true),
    );
    expect(topicMessages()[0]?.text).toContain('No work in progress');
  } finally {
    release.open();
    started.open();
    await bot.stop();
    await f.close();
  }
});

it.each(
  (['topic', 'private'] as const).flatMap((route) =>
    [false, true].flatMap((restart) =>
      [false, true].flatMap((menuFirst) =>
        (
          [
            'same time',
            'both rejected',
            'before deadline',
            'at deadline',
            'during retry',
            'clock rollback',
          ] as const
        ).map((timing) => ({ route, restart, menuFirst, timing })),
      ),
    ),
  ),
)(
  'keeps native /queue and reply order after a shared 429 ($route, restart=$restart, menuFirst=$menuFirst, $timing)',
  async ({ route, restart, menuFirst, timing }) => {
    const f = daddyFixture(true);
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const target = route === 'topic' ? { chatId: -10042, threadId: 17 } : { chatId: 7 };
    f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
    if (route === 'topic') f.store.setSetting('telegram.group', { chatId: -10042, ownerId: 7 });
    f.store.setSetting('telegram.currentDaddy', group.id);
    f.store.setSetting('notifications.telegram', { enabled: true, mode: 'all' });
    setLocale(f.store, 'en');
    f.store.db.prepare('INSERT INTO telegram_topics VALUES(?,?,?)').run(
      '7:-10042:' + group.id,
      group.id,
      JSON.stringify({
        chatId: -10042,
        threadId: 17,
        ownerId: 7,
        groupId: group.id,
        title: group.title,
      }),
    );

    const confirmed: [string, number][] = [];
    let messageId = 101;
    let attempts = 0;
    let rejectBoth = false;
    let holdRetry = false;
    const rejected = gate();
    const beforeRetry = gate();
    const floodWait = () =>
      Response.json({
        ok: false,
        error_code: 429,
        description: 'Flood wait',
        parameters: { retry_after: 10 },
      });
    const transport = async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).endsWith('/sendMessage')) return Response.json({ ok: true, result: true });
      const body = JSON.parse(String(init?.body));
      expect(body.chat_id).toBe(target.chatId);
      expect(body.message_thread_id).toBe(target.threadId);
      attempts++;
      if (rejectBoth) {
        await rejected.promise;
        return floodWait();
      }
      if (body.text.startsWith('daddy commands') && attempts === 1) return floodWait();
      // Give either lane a chance to claim its entry before observing
      // the message IDs, even when enqueueing B already starts a send.
      if (holdRetry && init?.signal) {
        await Promise.race([
          beforeRetry.promise,
          new Promise<void>((_, reject) => {
            init.signal!.addEventListener('abort', () => reject(init.signal!.reason), {
              once: true,
            });
          }),
        ]);
      }
      const label = body.text.endsWith('Reply B')
        ? 'B'
        : body.text.startsWith('Task queue')
          ? '/queue'
          : '/help';
      confirmed.push([label, ++messageId]);
      return Response.json({ ok: true, result: { message_id: messageId } });
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    const open = () => {
      const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', transport);
      const bot = new Telegram(f.engine, api, 'fixture_bot');
      bot.configure({
        catalogue,
        daddy: f.daddy,
        updates: new UpdateMonitor(f.store, { agents: [] }),
      });
      return { bot, api };
    };
    const command = (update_id: number, text: string): Update => ({
      update_id,
      message: {
        message_id: update_id,
        from: { id: 7 },
        text,
        chat: { id: target.chatId, type: route === 'topic' ? 'supergroup' : 'private' },
        message_thread_id: target.threadId,
      },
    });
    const { bot, api } = open();
    let reopened: Store | undefined;
    let restored: TelegramDelivery | undefined;
    const reopen = async () => {
      await api.delivery!.stop();
      reopened = new Store(join(f.dir, 'state.sqlite'));
      restored = new TelegramDelivery(reopened, api, 'fixture_bot:local');
      api.delivery = restored;
    };
    try {
      if (route === 'topic') {
        await bot['workspace']!.ensureTopic(group);
        await api.delivery!.flush();
        confirmed.length = 0;
        attempts = 0;
        messageId = 101;
      }
      const both = timing === 'both rejected';
      let deadline = Date.now() + 10_000;
      holdRetry = true;
      if (!both) {
        await bot.handle(command(1, '/help'));
        await api.delivery!.flush();
        expect(attempts).toBe(1);
      }
      api.delivery!.start();
      const reply = async () => {
        if (timing === 'before deadline' || timing === 'at deadline')
          vi.setSystemTime(deadline - Number(timing === 'before deadline'));
        f.store.finishDaddyReply(group.id, 'Reply B', 'turn');
        bot['onEvent'](f.store.events(group.id).at(-1)!);
        await bot['workspace']!['pending'];
      };
      rejectBoth = both;
      if (timing === 'during retry') {
        if (restart) {
          await reopen();
          restored!.start();
        }
        vi.setSystemTime(deadline + 1);
        void api.delivery!.flush();
        await vi.waitFor(() => expect(attempts).toBe(2));
      }
      if (restart && timing === 'at deadline' && !menuFirst) {
        await reopen();
        restored!.start();
      }
      if (timing === 'clock rollback') vi.setSystemTime(deadline - 20);
      if (!menuFirst) await reply();
      if (timing === 'clock rollback' && !menuFirst) vi.setSystemTime(deadline - 21);
      await bot.handle(command(2, '/queue'));
      if (timing === 'clock rollback' && menuFirst) vi.setSystemTime(deadline - 21);
      if (restart && timing === 'at deadline' && menuFirst) {
        await reopen();
        restored!.start();
      }
      if (menuFirst) await reply();
      if (both) {
        await vi.waitFor(() => expect(attempts).toBe(2));
        rejected.open();
        await api.delivery!.flush();
        rejectBoth = false;
        deadline = f.store.setting<number>('telegram.deliveryLimit:fixture_bot:local')!;
      }
      const rows = f.store.db
        .prepare(
          "SELECT value FROM settings WHERE key GLOB 'telegram.delivery:*' AND json_extract(value,'$.status') IN ('queued','sending') ORDER BY rowid",
        )
        .all()
        .map(({ value }) => JSON.parse(String(value)));
      const expected = menuFirst ? ['/queue', 'B'] : ['B', '/queue'];
      if (!both) expected.unshift('/help');
      expect(
        rows.map(({ content }) =>
          content.text.endsWith('Reply B')
            ? 'B'
            : content.text.startsWith('Task queue')
              ? '/queue'
              : '/help',
        ),
      ).toEqual(expected);
      if (timing === 'same time' || both)
        expect(new Set(rows.map(({ createdAt }) => createdAt)).size).toBe(1);
      expect(
        rows.find(({ content }) => content.text.startsWith('Task queue')).options.requestedMenu,
      ).toBe(true);
      expect(rows.every(({ messages }) => messages.length === 0)).toBe(true);
      if (both) expect(rows.map(({ attempts }) => attempts)).toEqual([1, 1]);

      if (restart && !restored) await reopen();
      const delivery = api.delivery!;
      if (timing !== 'at deadline' && timing !== 'during retry') {
        vi.setSystemTime(deadline - 1);
        await delivery.flush();
        expect(confirmed).toEqual([]);
      }
      if (timing !== 'during retry') vi.setSystemTime(deadline);
      beforeRetry.open();
      await delivery.flush();
      await vi.waitFor(() => expect(delivery.status().pending).toBe(0));
      expect(confirmed).toEqual(expected.map((label, index) => [label, 102 + index]));
    } finally {
      rejected.open();
      beforeRetry.open();
      await bot.stop();
      reopened?.close();
      await f.close();
      vi.useRealTimers();
    }
  },
);
