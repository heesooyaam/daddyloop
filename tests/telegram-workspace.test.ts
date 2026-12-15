import { execFileSync } from 'node:child_process';
import Fastify from 'fastify';
import { registerDaddy } from '../src/server/daddy.js';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/core/store.js';
import type { ReviewGroup } from '../src/core/types.js';
import { Engine } from '../src/core/engine.js';
import { Daddy } from '../src/core/daddy.js';
import { WorkspaceRegistry } from '../src/core/workspace-registry.js';
import { TicketWorkflow } from '../src/core/ticket-workflow.js';
import type { CleanupControls } from '../src/ops/cleanup-controls.js';
import { workerSlots } from '../src/core/worker-pool.js';
import { taskCard } from '../src/integrations/telegram-tasks.js';
import { reminderOpen, taskRequestKey } from '../src/integrations/telegram-reminders.js';
import { afterEach, expect, it, vi } from 'vitest';
import { daddyFixture } from './daddy-fixture.js';
import { Telegram, TelegramApi, type Update } from '../src/integrations/telegram.js';
import { TelegramDelivery } from '../src/integrations/telegram-delivery.js';
import { TelegramText } from '../src/integrations/telegram-text.js';
import { TelegramWorkspace } from '../src/integrations/telegram-workspace.js';
import { UpdateMonitor } from '../src/core/updates.js';
import { catalogue, healthy } from './planning-fixture.js';
import { InstructionPresets } from '../src/core/instruction-presets.js';
import { effectiveInstructions } from '../src/core/instructions.js';
// SQLite settings captured after both requests were handled by 3b21299b.
const historicalCreationSettings = JSON.parse(
  readFileSync(new URL('./fixtures/telegram-creation-3b21299b.json', import.meta.url), 'utf8'),
) as {
  topic: boolean;
  scenario: string;
  old: Update;
  secondConfirm: string;
  settings: Record<
    string,
    | string
    | {
        workspace?: 'first' | 'another';
        workspaceId?: 'another';
        expiresAt: number;
        creationExpiresAt?: number;
      }
  >;
}[];
afterEach(() => vi.restoreAllMocks());
it('changes only the selected session role from a private chat or topic and ignores other senders', async () => {
  const f = daddyFixture();
  let topic = 30;
  const api = {
    replaceCard: async (_callback: unknown, action: () => Promise<unknown>) => action(),
    send: vi.fn(async () => ({ message_id: 1 })),
    call: vi.fn(async () => ({ message_thread_id: ++topic })),
  } as unknown as TelegramApi;
  const workspace = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'ru');
  const first = f.daddy.create({ workspaceId: f.workspace.id }),
    second = f.daddy.create({ workspaceId: f.workspace.id });
  f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
  f.store.setSetting('telegram.currentDaddy', first.id);
  let updateId = 700;
  const message = (text: string, user = 7, chat = 7, thread?: number): Update => ({
    update_id: updateId++,
    message: {
      message_id: updateId,
      text,
      from: { id: user },
      chat: { id: chat, type: chat === 7 ? 'private' : 'supergroup' },
      message_thread_id: thread,
    },
  });
  try {
    await workspace.handle(message('/instructions daddy Answer briefly.'));
    await workspace.handle(message('/instructions worker Check edge cases.'));
    await workspace.handle(message('/instructions daddy Changed by another user', 99));
    expect(f.daddy.group(first.id).instructions).toEqual({
      daddy: { prompt: 'Answer briefly.' },
      worker: { prompt: 'Check edge cases.' },
    });
    expect(f.daddy.group(second.id).instructions).toBeUndefined();
    expect(f.store.messages(first.id)).toHaveLength(0);
    f.store.setSetting('telegram.group', { chatId: -10042, title: 'Room', ownerId: 7 });
    const destination = await workspace.ensureTopic(second);
    await workspace.handle(
      message('/instructions worker Keep reports precise.', 7, -10042, destination!.threadId),
    );
    expect(f.daddy.group(second.id).instructions?.worker.prompt).toBe('Keep reports precise.');
    expect(f.daddy.group(first.id).instructions?.worker.prompt).toBe('Check edge cases.');
    await workspace.handle(
      message('/instructions worker --clear', 7, -10042, destination!.threadId),
    );
    expect(f.daddy.group(second.id).instructions?.worker).toEqual({});
    new InstructionPresets(f.store).save({
      name: 'Shared style',
      instructions: {
        daddy: { prompt: 'Preset daddy style' },
        worker: { prompt: 'Preset worker style' },
      },
    });
    await workspace.handle(message('/preset Shared style', 99, -10042, destination!.threadId));
    expect(f.daddy.group(second.id).instructions?.presets).toBeUndefined();
    await workspace.handle(message('/preset Shared style', 7, -10042, destination!.threadId));
    expect(effectiveInstructions(f.daddy.group(second.id).instructions, 'worker')?.prompt).toBe(
      'Preset worker style',
    );
    expect(f.daddy.group(first.id).instructions?.presets).toBeUndefined();
    await workspace.handle(
      message('/instructions worker --clear', 7, -10042, destination!.threadId),
    );
    expect(effectiveInstructions(f.daddy.group(second.id).instructions, 'worker')).toEqual({});
    expect(effectiveInstructions(f.daddy.group(second.id).instructions, 'daddy')?.prompt).toBe(
      'Preset daddy style',
    );
  } finally {
    await workspace.stop();
    await f.close();
  }
});
it('binds a forum selected by the paired owner, creates one topic per session and routes only that owner’s messages to daddy', async () => {
  const f = daddyFixture(),
    sent: { method: string; body: Record<string, any> }[] = [];
  const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, options) => {
    const method = String(url).split('/').at(-1)!,
      body = JSON.parse(String(options?.body));
    if (method === 'getUpdates')
      return new Promise((_resolve, reject) =>
        options?.signal?.addEventListener('abort', () => reject(new Error('stop')), { once: true }),
      );
    sent.push({ method, body });
    const result =
      method === 'getChat'
        ? { type: 'supergroup', is_forum: true, title: 'My workspace' }
        : method === 'getChatMember'
          ? body.user_id === 7
            ? { status: 'creator' }
            : { status: 'administrator', can_manage_topics: true }
          : method === 'createForumTopic'
            ? { message_thread_id: 17 }
            : { message_id: sent.length };
    return new Response(JSON.stringify({ ok: true, result }));
  });
  const bot = new Telegram(f.engine, api, 'fixture_bot'),
    updates = new UpdateMonitor(f.store, { agents: [] });
  bot.configure({ daddy: f.daddy, catalogue, updates });
  f.store.setSetting('telegram.botId', 101);
  let id = 1;
  const message = (text: string, chat = 7, user = 7, thread?: number): Update => ({
    update_id: id++,
    message: {
      message_id: id,
      text,
      chat: { id: chat, type: chat === 7 ? 'private' : 'supergroup' },
      from: { id: user },
      message_thread_id: thread,
    },
  });
  const click = (data: string, chat = 7, user = 7, thread?: number): Update => ({
    update_id: id++,
    callback_query: {
      id: String(id),
      data,
      from: { id: user },
      message: {
        chat: { id: chat, type: chat === 7 ? 'private' : 'supergroup' },
        message_thread_id: thread,
      },
    },
  });
  try {
    await bot.handle(message('/start ' + new URL(bot.pair().url).searchParams.get('start')));
    bot.start();
    f.daddy.start();
    await bot.handle(message('/group'));
    const request = sent.find((item) => item.body.reply_markup?.keyboard)?.body.reply_markup
      .keyboard[0][0].request_chat;
    expect(request).toMatchObject({
      chat_is_forum: true,
      bot_administrator_rights: { can_manage_topics: true },
    });
    await bot.handle({
      update_id: id++,
      message: {
        chat: { id: 7, type: 'private' },
        from: { id: 99 },
        chat_shared: { request_id: request.request_id, chat_id: -10042 },
      },
    });
    expect(f.store.setting('telegram.group')).toBeUndefined();
    await bot.handle({
      update_id: id++,
      message: {
        chat: { id: 7, type: 'private' },
        from: { id: 7 },
        chat_shared: { request_id: request.request_id, chat_id: -10042 },
      },
    });
    await vi.waitFor(() =>
      expect(f.store.setting('telegram.group')).toMatchObject({ chatId: -10042, ownerId: 7 }),
    );
    await bot.handle(message('/new'));
    const pick = sent.at(-1)!.body.reply_markup.inline_keyboard[0][0].callback_data;
    await bot.handle(click(pick));
    const start = sent.at(-1)!.body.reply_markup.inline_keyboard[0][0].callback_data;
    await bot.handle(click(start));
    const group = f.daddy.sessions()[0];
    await vi.waitFor(() =>
      expect(sent.filter((item) => item.method === 'createForumTopic')).toHaveLength(1),
    );
    await bot.handle(click(pick));
    expect(f.daddy.sessions()).toHaveLength(1);
    await bot.handle(message('Not the owner', -10042, 99, 17));
    expect(f.store.messages(group.id)).toHaveLength(0);
    await bot.handle(message('Wrong topic', -10042, 7, 18));
    expect(f.store.messages(group.id)).toHaveLength(0);
    await bot.handle(message('Build the feature', -10042, 7, 17));
    f.daddy.tick();
    await vi.waitFor(() =>
      expect(f.store.messages(group.id).some((message) => message.sender === 'agent')).toBe(true),
    );
    await vi.waitFor(() =>
      expect(
        sent.some(
          (item) => item.body.message_thread_id === 17 && String(item.body.text).includes('Ready.'),
        ),
      ).toBe(true),
    );
    await bot.handle(click(`dad:pool:${group.id}`, -10042, 7, 17));
    const poolButtons = () =>
      (
        sent.filter((item) => item.method === 'sendMessage').at(-1)!.body.reply_markup as {
          inline_keyboard: { text: string; callback_data: string }[][];
        }
      ).inline_keyboard.flat();
    await bot.handle(
      click(poolButtons().find((button) => button.text === '3')!.callback_data, -10042, 7, 17),
    );
    expect(f.daddy.group(group.id).requestedWorkerLimit).toBe(3);
    await bot.handle(
      click(poolButtons().find((button) => button.text === '8')!.callback_data, -10042, 99, 17),
    );
    expect(f.daddy.group(group.id).requestedWorkerLimit).toBe(3);
    expect(sent.filter((item) => item.method === 'createForumTopic')).toHaveLength(1);
    const task = await f.tickets.local({
      workspace: f.workspace,
      groupId: group.id,
      groupGeneration: group.generation,
      title: 'Private worker',
      requirements: 'Work',
      createdByAction: 'fixture',
    });
    const baseline = sent.length;
    f.store.message(task.id, 'author', 'agent', 'Do not forward this raw report');
    await new Promise((resolve) => setImmediate(resolve));
    expect(sent.slice(baseline).some((item) => String(item.body.text).includes('raw report'))).toBe(
      false,
    );
  } finally {
    await f.daddy.stop();
    await bot.stop();
    await updates.stop();
    await f.close();
  }
});
it('does not recreate a topic after a lost response and lets the owner attach the existing topic', async () => {
  const f = daddyFixture();
  f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
  f.store.setSetting('telegram.group', { chatId: -10042, title: 'Work', ownerId: 7 });
  let calls = 0;
  const sent: string[] = [];
  const pinned: number[] = [];
  const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, init) => {
    if (String(url).endsWith('/createForumTopic')) {
      calls++;
      throw new Error('response lost after creation');
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (String(url).endsWith('/sendMessage')) sent.push(body.text);
    if (String(url).endsWith('/pinChatMessage')) pinned.push(body.message_id);
    return Response.json({ ok: true, result: { message_id: sent.length } });
  });
  api.delivery = new TelegramDelivery(f.store, api, 'fixture_bot');
  const workspace = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    await expect(workspace.ensureTopic(group)).rejects.toThrow();
    await expect(workspace.ensureTopic(group)).rejects.toThrow('/attach');
    expect(calls).toBe(1);
    f.store.finishDaddyReply(group.id, 'Reply saved before attaching', 'turn');
    await workspace.handle({
      update_id: 1,
      message: {
        text: '/attach ' + group.id,
        chat: { id: -10042, type: 'supergroup' },
        from: { id: 7 },
        message_thread_id: 51,
      },
    });
    expect(await workspace.ensureTopic(group)).toMatchObject({ threadId: 51, groupId: group.id });
    expect(calls).toBe(1);
    await api.delivery.flush();
    expect(sent[0]).toContain('Server status');
    expect(sent.at(-1)).toContain('Reply saved before attaching');
    expect(pinned).toEqual([1]);
  } finally {
    await workspace.stop();
    await api.delivery.stop();
    await f.close();
  }
});
it('scopes a one-message repository selection to its owner and conversation, then restores defaults', async () => {
  const f = daddyFixture();
  const sent: any[] = [];
  const api = {
    replaceCard: async (_callback: unknown, action: () => Promise<unknown>) => action(),
    send: vi.fn(async (_destination, card) => {
      sent.push(card);
      return { message_id: sent.length };
    }),
    call: vi.fn(async () => ({})),
  } as unknown as TelegramApi;
  const workspace = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'ru');
  f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
  const group = f.daddy.create({ workspaceId: f.workspace.id });
  f.store.setSetting('telegram.currentDaddy', group.id);
  vi.spyOn(f.workspaces, 'selection').mockImplementation(async (workspace, input) => ({
    ...workspace,
    repoPath: input?.path ?? workspace.repoPath,
  }));
  let id = 100;
  const message = (text: string, userId = 7): Update => ({
    update_id: id++,
    message: { message_id: id, chat: { id: 7, type: 'private' }, from: { id: userId }, text },
  });
  const click = (data: string, userId = 7): Update => ({
    update_id: id++,
    callback_query: {
      id: String(id),
      data,
      from: { id: userId },
      message: { chat: { id: 7, type: 'private' } },
    },
  });
  try {
    await workspace.handle(message('/repo /server/another-repository'));
    const use = sent.at(-1).buttons[0][0].callback_data;
    await workspace.handle(click(use, 99));
    expect(f.workspaces.selection).not.toHaveBeenCalled();
    await workspace.handle(click(use));
    expect(sent.at(-1).text).toContain('/server/another-repository');
    const first = message('Ticket one');
    await workspace.handle(first);
    await workspace.handle(first); // Retried update must not consume defaults or duplicate the task.
    await workspace.handle(message('Ticket two'));
    expect(f.store.messages(group.id).map((message) => message.workspace?.repoPath)).toEqual([
      '/server/another-repository',
      f.workspace.repoPath,
    ]);
    expect(f.workspaces.get(f.workspace.id)).toEqual(f.workspace);
  } finally {
    await workspace.stop();
    await f.close();
  }
});
it('shows shared limits and only the paired owner can confirm consuming a reset', async () => {
  const f = daddyFixture(),
    sent: any[] = [];
  const api = {
    replaceCard: async (_callback: unknown, action: () => Promise<unknown>) => action(),
    send: vi.fn(async (_destination, card) => {
      sent.push(card);
      return { message_id: sent.length };
    }),
    call: vi.fn(async () => ({})),
  } as unknown as TelegramApi;
  const view = {
    agents: [
      {
        engine: 'codex',
        name: 'Codex',
        source: 'codex-app-server:account/rateLimits/read' as const,
        available: true,
        stale: false,
        buckets: [
          {
            id: 'codex',
            name: 'Codex',
            windows: [{ remainingPercent: 19, durationMinutes: 10080 }],
          },
        ],
        resets: { availableCount: 3, canUse: true, credits: [] },
      },
    ],
  };
  view.agents.push({ ...view.agents[0]!, engine: 'claude', name: 'Claude' });
  const id = '852c8b38-1a61-438c-a250-88098c430d5d';
  const plan = {
    id,
    availableCount: 3,
    title: 'Full reset',
    expiresAt: '2099-01-01T00:00:00Z',
    status: 'ready' as const,
  };
  const usage = {
    read: vi.fn(async () => view),
    prepare: vi.fn(async () => plan),
    consume: vi.fn(async () => ({
      plan: { ...plan, status: 'done' as const, outcome: 'reset' as const },
      usage: view,
    })),
  };
  const workspace = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'ru', usage);
  f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
  const click = (data: string, userId = 7): Update => ({
    update_id: 1,
    callback_query: {
      id: '1',
      data,
      from: { id: userId },
      message: { chat: { id: 7, type: 'private' } },
    },
  });
  try {
    await workspace.handle(click('dad:limits'));
    expect(sent.at(-1).text).toContain('осталось 19%');
    const selected = sent
      .at(-1)
      .buttons.find((row: { text: string }[]) => row[0].text.includes('Claude'))[0].callback_data;
    await workspace.handle(click(selected));
    expect(usage.prepare).toHaveBeenCalledWith('telegram:7:7:0', 'claude');
    expect(sent.at(-1).text).toContain('Claude');
    expect(usage.consume).not.toHaveBeenCalled();
    const confirm = sent.at(-1).buttons[0][0].callback_data;
    await workspace.handle(click(confirm, 99));
    expect(usage.consume).not.toHaveBeenCalled();
    await workspace.handle(click(confirm));
    expect(usage.consume).toHaveBeenCalledWith(id, 'telegram:7:7:0');
    expect(sent.at(-1).text).toContain('Использован один сброс');
  } finally {
    await workspace.stop();
    await f.close();
  }
});
it('creates a session from a group topic and isolates its wizard from another topic', async () => {
  const f = daddyFixture(),
    sent: { destination: any; card: any }[] = [];
  let thread = 20;
  const api = {
    replaceCard: async (_callback: unknown, action: () => Promise<unknown>) => action(),
    send: vi.fn(async (destination, card) => {
      sent.push({ destination, card });
      return { message_id: sent.length };
    }),
    call: vi.fn(async (method) =>
      method === 'createForumTopic' ? { message_thread_id: thread++ } : {},
    ),
  } as unknown as TelegramApi;
  const workspace = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
  f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
  f.store.setSetting('telegram.group', { chatId: -10042, title: 'Room', ownerId: 7 });
  const root = f.daddy.create({ workspaceId: f.workspace.id }),
    peer = f.daddy.create({ workspaceId: f.workspace.id });
  const a = await workspace.ensureTopic(root),
    b = await workspace.ensureTopic(peer);
  let id = 1000;
  const message = (text: string, tid: number): Update => ({
    update_id: id++,
    message: {
      message_id: id,
      text,
      chat: { id: -10042, type: 'supergroup' },
      from: { id: 7 },
      message_thread_id: tid,
    },
  });
  const click = (data: string, tid: number): Update => ({
    update_id: id++,
    callback_query: {
      id: String(id),
      data,
      from: { id: 7 },
      message: { chat: { id: -10042, type: 'supergroup' }, message_thread_id: tid },
    },
  });
  try {
    await workspace.handle(message('/workspaces', a!.threadId));
    await workspace.handle(message('This is still the original conversation', a!.threadId));
    expect(f.store.messages(root.id).at(-1)?.text).toBe('This is still the original conversation');
    await workspace.handle(message('/new Separate feature', 19));
    await workspace.handle(message('Keep this in the original peer session', b!.threadId));
    expect(f.store.messages(peer.id)[0].text).toBe('Keep this in the original peer session');
    const picker = sent.findLast(({ card }) =>
      card.buttons?.[0][0].callback_data?.startsWith('dad:new:' + f.workspace.id),
    )!;
    await workspace.handle(click(picker.card.buttons[0][0].callback_data, 19));
    await workspace.handle(message('/repo default', 19));
    const use = sent.at(-1)!.card.buttons[0][0].callback_data;
    await workspace.handle(click(use, b!.threadId));
    expect(f.daddy.sessions()).toHaveLength(2);
    await workspace.handle(click(use, 19));
    const created = f.daddy
      .sessions()
      .find((group) => group.id !== root.id && group.id !== peer.id)!;
    expect(created.title).toBe('Separate feature');
    expect(f.store.messages(created.id)[0].text).toBe('Separate feature');
    expect(sent.at(-1)!.destination.threadId).toBe(19);
    expect(sent.at(-1)!.card.buttons[0][0].url).toContain('/22');
    await workspace.handle(message('Old topic still belongs to the old daddy', a!.threadId));
    expect(f.store.messages(root.id).at(-1)?.text).toBe('Old topic still belongs to the old daddy');
  } finally {
    await workspace.stop();
    await f.close();
  }
});

it('registers a named remote workspace from Telegram with owner, topic and cancellation checks', async () => {
  const f = daddyFixture(),
    sent: any[] = [];
  const api = {
    replaceCard: async (_callback: unknown, action: () => Promise<unknown>) => action(),
    send: vi.fn(async (_destination, card) => {
      sent.push(card);
      return { message_id: sent.length };
    }),
    call: vi.fn(async () => ({})),
  } as unknown as TelegramApi;
  const bot = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
  f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
  f.store.setSetting('telegram.group', { chatId: -10042, ownerId: 7, title: 'Tasks' });
  let id = 900;
  const message = (text: string, user = 7, thread?: number): Update => ({
    update_id: id++,
    message: {
      message_id: id,
      text,
      from: { id: user },
      chat: { id: thread ? -10042 : 7, type: thread ? 'supergroup' : 'private' },
      message_thread_id: thread,
    },
  });
  const click = (data: string, user = 7, thread?: number): Update => ({
    update_id: id++,
    callback_query: {
      id: String(id),
      data,
      from: { id: user },
      message: {
        chat: { id: thread ? -10042 : 7, type: thread ? 'supergroup' : 'private' },
        message_thread_id: thread,
      },
    },
  });
  try {
    await bot.handle(click('dad:add-workspace'));
    expect(
      sent
        .at(-1)
        .buttons.flat()
        .some((button: any) => button.callback_data === 'dad:workspace-module:gitlab'),
    ).toBe(true);
    await bot.handle(click('dad:workspace-module:gitlab', 7, 12));
    await bot.handle(message('https://code.example.test/team/sub/app', 99, 12));
    await bot.handle(message('https://code.example.test/team/sub/app', 7, 12));
    expect(sent.at(-1).text).toContain('Workspace name');
    await bot.handle(message('Company', 7, 13));
    expect(f.workspaces.list().some((workspace) => workspace.name === 'Company')).toBe(false);
    await bot.handle(message('Company', 7, 12));
    expect(f.workspaces.list().find((workspace) => workspace.name === 'Company')).toMatchObject({
      provider: 'gitlab',
      repoPath: 'https://code.example.test/team/sub/app.git',
      copyMode: 'session',
    });
    await bot.handle(click('dad:workspace-module:github'));
    await bot.handle(message('/cancel'));
    expect(f.store.setting('telegram.addWorkspace:7:7:0')).toBeNull();
  } finally {
    await bot.stop();
    await f.close();
  }
});

it('mirrors a CLI-created session and live assistant messages to one topic without tool logs or Telegram echoes', async () => {
  const f = daddyFixture();
  const sent: { destination: any; card: any; options?: any }[] = [];
  const api = {
    replaceCard: async (_callback: unknown, action: () => Promise<unknown>) => action(),
    send: vi.fn(async (destination, card, _buttons, options) => {
      sent.push({ destination, card, options });
      return { message_id: sent.length };
    }),
    call: vi.fn(async () => ({ message_thread_id: 31 })),
  } as unknown as TelegramApi;
  const bot = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
  f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
  f.store.setSetting('telegram.group', { chatId: -10042, ownerId: 7, title: 'Tasks' });
  f.store.setSetting('notifications.telegram', { enabled: false, mode: 'attention' });
  const listener = (event: any) => bot.onEvent(event);
  f.store.changes.on('event', listener);
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  f.runtime.runSession.mockImplementation(async (input) => {
    input.onEvent('runtime.item', {
      type: 'commandExecution',
      aggregatedOutput: 'PRIVATE SHELL OUTPUT',
    });
    input.onEvent('runtime.text', { delta: 'RAW PROTOCOL' });
    input.onEvent('tool.completed', { result: 'PRIVATE TOOL RESULT' });
    input.onAssistantMessage?.({ id: 'progress-1', text: 'Checking the code now.' });
    input.onAssistantMessage?.({ id: 'progress-1', text: 'Checking the code now.' });
    await gate;
    return { status: 'completed', summary: 'The fix is ready.', checkedHead: '' };
  });
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id, title: 'Started from CLI' });
    f.daddy.chat(group.id, 'Question from CLI');
    f.daddy.tick();
    await vi.waitFor(() =>
      expect(sent.some((item) => item.card.text?.includes('Checking the code now.'))).toBe(true),
    );
    expect(sent.filter((item) => item.card.text?.includes('Question from CLI'))).toHaveLength(1);
    expect(sent.find((item) => item.card.text?.includes('Question from CLI'))).toMatchObject({
      destination: { chatId: -10042, threadId: 31 },
      card: { text: expect.stringContaining('[user]') },
    });
    expect(f.store.daddyJobs(group.id).some((job) => job.status === 'running')).toBe(true);
    expect(sent.filter((item) => item.card.text?.includes('Checking the code now.'))).toHaveLength(
      1,
    );
    await bot.handle({
      update_id: 1000,
      message: {
        message_id: 1001,
        from: { id: 7 },
        chat: { id: -10042, type: 'supergroup' },
        message_thread_id: 31,
        text: 'Question from the phone',
      },
    });
    await vi.waitFor(() =>
      expect(
        f.store.messages(group.id).some((message) => message.text === 'Question from the phone'),
      ).toBe(true),
    );
    finish();
    await vi.waitFor(() =>
      expect(sent.some((item) => item.card.text?.includes('The fix is ready.'))).toBe(true),
    );
    expect(sent.filter((item) => item.card.text?.includes('Question from the phone'))).toHaveLength(
      0,
    );
    expect(sent.some((item) => /PRIVATE|RAW PROTOCOL/.test(item.card.text ?? ''))).toBe(false);
    f.store.daddyMessage(group.id, 'system', 'PRIVATE ERROR STACK');
    const count = sent.length;
    bot.replay();
    await new Promise((resolve) => setImmediate(resolve));
    expect(sent.slice(count)).toEqual([
      expect.objectContaining({
        card: expect.objectContaining({ text: expect.stringContaining(group.title) }),
        options: expect.objectContaining({
          key: `telegram:daddy-intro:-10042:${group.id}`,
          replace: true,
        }),
      }),
    ]);
    expect(api.call).toHaveBeenCalledTimes(1);
    expect(f.daddy.board(group.id).messages.map((message) => message.text)).toContain(
      'Question from the phone',
    );
  } finally {
    finish();
    f.store.changes.off('event', listener);
    await bot.stop();
    await f.close();
  }
});

it('creates a task-named topic from /new, renames that topic and adds tasks without opening repository modules', async () => {
  const f = daddyFixture();
  const sent: any[] = [],
    native: { method: string; body: any }[] = [];
  const api = {
    replaceCard: async (_callback: unknown, action: () => Promise<unknown>) => action(),
    send: vi.fn(async (_destination, card) => {
      sent.push(card);
      return { message_id: sent.length };
    }),
    call: vi.fn(async (method: string, body: any) => {
      native.push({ method, body });
      return { message_thread_id: 44 };
    }),
  } as unknown as TelegramApi;
  const bot = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
  f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
  f.store.setSetting('telegram.group', { chatId: -10042, ownerId: 7, title: 'Tasks' });
  const listener = (event: any) => bot.onEvent(event);
  f.store.changes.on('event', listener);
  let id = 1100;
  const message = (text: string, user = 7): Update => ({
    update_id: id++,
    message: {
      text,
      message_id: id,
      from: { id: user },
      chat: { id: -10042, type: 'supergroup' },
      message_thread_id: 44,
    },
  });
  const click = (data: string, user = 7): Update => ({
    update_id: id++,
    callback_query: {
      id: String(id),
      data,
      from: { id: user },
      message: { chat: { id: -10042, type: 'supergroup' }, message_thread_id: 44 },
    },
  });
  try {
    await bot.handle(message('/new Fix the search timeout'));
    await bot.handle(click(sent.at(-1).buttons[0][0].callback_data));
    const start = sent.at(-1).buttons[0][0].callback_data;
    await bot.handle(click(start));
    const group = f.daddy.sessions()[0];
    expect(group.title).toBe('Fix the search timeout');
    expect(native.find((call) => call.method === 'createForumTopic')?.body.name).toBe(group.title);
    expect(f.store.messages(group.id)[0].text).toBe('Fix the search timeout');
    await bot.handle(message('/rename Release search'));
    await vi.waitFor(() =>
      expect(
        native.some(
          (call) =>
            call.method === 'editForumTopic' &&
            call.body.name === 'Release search' &&
            call.body.message_thread_id === 44,
        ),
      ).toBe(true),
    );
    expect(f.daddy.group(group.id).generation).toBe(group.generation);
    await bot.handle(message('/rename Wrong owner', 99));
    expect(f.daddy.group(group.id).title).toBe('Release search');
    await bot.handle(click(`dad:add:${group.id}`));
    expect(typeof sent.at(-1) === 'string' ? sent.at(-1) : sent.at(-1).text).toContain(
      'More work for daddy',
    );
    expect(f.daddy.sessions()).toHaveLength(1);
    expect(native.filter((call) => call.method === 'createForumTopic')).toHaveLength(1);
    expect(sent.some((card) => card.text?.includes('Choose an enabled repository service'))).toBe(
      false,
    );
  } finally {
    f.store.changes.off('event', listener);
    await bot.stop();
    await f.close();
  }
});

it('keeps Arc copy modes behind an explained settings screen (issue 19, item 12)', async () => {
  const f = daddyFixture(),
    sent: any[] = [];
  f.store.saveWorkspace({
    ...f.workspace,
    vcs: 'arcadia',
    provider: 'arcadia',
    copyMode: 'session',
  });
  const api = {
    replaceCard: async (_callback: unknown, action: () => Promise<unknown>) => action(),
    send: vi.fn(async (_destination, card) => {
      sent.push(card);
      return { message_id: 1 };
    }),
    call: vi.fn(async () => ({})),
  } as unknown as TelegramApi;
  const bot = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
  f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
  let id = 1200;
  const click = (data: string): Update => ({
    update_id: id++,
    callback_query: {
      id: String(id),
      data,
      from: { id: 7 },
      message: { chat: { id: 7, type: 'private' } },
    },
  });
  try {
    await bot.handle(click('dad:new'));
    await bot.handle(click(sent.at(-1).buttons[0][0].callback_data));
    const buttons = sent.at(-1).buttons.flat();
    expect(buttons.map((button: any) => button.text)).toEqual([
      'Start session',
      'Browse server folders',
      '⚙️ Working copy settings',
    ]);
    await bot.handle(click(buttons[2].callback_data));
    expect(sent.at(-1).text).toContain('an administrator must provide free Arcadia checkouts');
    expect(sent.at(-1).buttons[0][0].text).toContain('recommended');
    expect(f.daddy.sessions()).toHaveLength(0);
  } finally {
    await bot.stop();
    await f.close();
  }
});

it('retries topic creation after retry_after and delivers the saved conversation without another model turn', async () => {
  const f = daddyFixture(),
    sent: any[] = [];
  const calls: string[] = [];
  const api = {
    send: vi.fn(async (_destination, card) => {
      sent.push(card);
      return { message_id: sent.length };
    }),
    call: vi.fn(async (method: string) => {
      calls.push(method);
      if (method === 'createForumTopic' && calls.filter((name) => name === method).length === 1)
        throw Object.assign(new Error('Rate limited'), {
          name: 'AppError',
          code: 'telegram_error',
          retryAfter: 5,
        });
      return { message_thread_id: 61 };
    }),
  } as unknown as TelegramApi;
  const bot = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
  f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
  f.store.setSetting('telegram.group', { chatId: -10042, ownerId: 7 });
  const group = f.daddy.create({
    workspaceId: f.workspace.id,
    message: 'Question saved while Telegram is down',
  });
  try {
    vi.useFakeTimers();
    // Use the real error class so a rejected create request can safely clear its native-write intent.
    const { AppError } = await import('../src/core/types.js');
    api.call = vi.fn(async (method: string) => {
      calls.push(method);
      if (method === 'createForumTopic' && calls.filter((name) => name === method).length === 1)
        throw Object.assign(new AppError('telegram_error', 'Rate limited'), { retryAfter: 5 });
      return { message_thread_id: 61 };
    }) as TelegramApi['call'];
    bot.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.filter((name) => name === 'createForumTopic')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4999);
    expect(calls.filter((name) => name === 'createForumTopic')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1001);
    expect(calls.filter((name) => name === 'createForumTopic')).toHaveLength(2);
    expect(
      sent.some(
        (card) =>
          card.text?.startsWith('👤 [user]') &&
          card.text.includes('Question saved while Telegram is down'),
      ),
    ).toBe(true);
    expect(f.store.setting('telegram.error')).toBeNull();
    expect(f.daddy.group(group.id).title).toBe('Question saved while Telegram is down');
  } finally {
    await bot.stop();
    vi.useRealTimers();
    await f.close();
  }
});

it.each(['private', 'topic'])(
  'sends a fresh owner mention for a real decision in %s and deduplicates replay',
  async (where) => {
    const f = daddyFixture();
    const sent: { destination: any; card: any; options: any }[] = [];
    const api = {
      send: vi.fn(async (destination, card, _unused, options) => {
        const prefix = options?.mention?.text;
        sent.push({
          destination,
          card: prefix ? new TelegramText().append(prefix).append(card) : card,
          options,
        });
        return { message_id: sent.length };
      }),
      call: vi.fn(async (method) =>
        method === 'getChat' ? { id: 7, first_name: 'Owner' } : { message_thread_id: 31 },
      ),
    } as unknown as TelegramApi;
    const bot = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
    f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7, username: 'fixture_bot' });
    if (where === 'topic')
      f.store.setSetting('telegram.group', { chatId: -10042, title: 'Work', ownerId: 7 });
    const listener = (event: any) => bot.onEvent(event);
    f.store.changes.on('event', listener);
    const mentions = () =>
      sent.filter((item) => item.card.entities?.some((e: any) => e.url === 'tg://user?id=7'));
    try {
      const group = f.daddy.create({ workspaceId: f.workspace.id });
      f.runtime.runSession.mockImplementationOnce(async (input) => {
        input.onAssistantMessage?.({ id: 'p', text: 'Checking.' });
        return {
          status: 'needs_input',
          summary: 'Choose a branch?',
          question: 'Choose a branch?',
          checkedHead: '',
        };
      });
      f.daddy.chat(group.id, 'Check the branch');
      f.daddy.tick();
      await vi.waitFor(() => expect(mentions()).toHaveLength(1));
      const first = mentions()[0];
      expect(first.destination).toMatchObject(
        where === 'topic' ? { chatId: -10042, threadId: 31 } : { chatId: 7 },
      );
      expect(first.card.text).toContain('Choose a branch?');
      expect(first.card.text).toContain('Owner');
      expect(first.options.key).toMatch(/^dialog:/);
      expect(
        sent.find((entry) => entry.card.text?.includes('Checking.'))?.card.entities,
      ).not.toContainEqual(expect.objectContaining({ url: 'tg://user?id=7' }));

      const task = await f.daddy.createTask(group.id, {
        requirements: 'Build the layout',
        requestId: 'ask-worker',
      });
      f.agentRuntime.run.mockImplementationOnce(async (input) => ({
        status: 'needs_input',
        summary: 'Blocked',
        question: 'Which layout?',
        checkedHead: input.task.revision!.head,
      }));
      await f.worker.tick();
      await vi.waitFor(() => expect(mentions()).toHaveLength(2));
      const second = mentions()[1];
      expect(second.card.text).toContain('Which layout?');
      expect(second.card.buttons[0][0].callback_data).toBe('dad:task:' + task.id);
      bot.replay();
      await new Promise((resolve) => setImmediate(resolve));
      expect(mentions()).toHaveLength(2);

      const setting = f.store.getTask(task.id);
      f.store.saveTask({ ...setting, inputRequest: undefined, reason: 'Server restarted' });
      f.store.event(task.id, 'task.state', { state: 'needs_input' });
      const source = 'https://github.com/test/repo/pull/7';
      f.store.saveTask({
        ...setting,
        ref: { provider: 'github', host: 'github.com', repo: 'test/repo', number: 7, url: source },
        review: { id: 'old-draft', marker: 'test', revision: setting.revision! },
        inputRequest: undefined,
        reason:
          'Inspect the old review draft: it contains changes that daddy cannot safely replace.',
      });
      f.store.db
        .prepare('INSERT INTO operations VALUES(?,?,?,?,NULL)')
        .run('test:run:edit_comment:call', task.id, 'pending', 'unknown');
      bot.replay();
      await new Promise((resolve) => setImmediate(resolve));
      expect(mentions()).toHaveLength(2);
      f.store.db.prepare("DELETE FROM operations WHERE id='test:run:edit_comment:call'").run();
      bot.replay();
      await vi.waitFor(() => expect(mentions()).toHaveLength(3));
      expect(mentions()[2].card.buttons[0]).toContainEqual({ text: 'PR', url: source });
      f.store.setSetting('notifications.telegram', { enabled: false, mode: 'all' });
      f.store.finishDaddyReply(group.id, 'Muted request', 'another-run', true);
      await bot.stop();
      expect(mentions()).toHaveLength(3);
    } finally {
      f.store.changes.off('event', listener);
      await bot.stop();
      await f.close();
    }
  },
);

it('routes a disputed review to daddy and mentions the owner only for the concrete escalated question', async () => {
  const f = daddyFixture(true);
  const send = vi.fn(async (_to: unknown, _card: any, _unused: unknown, _options: any) => ({
    message_id: 30,
  }));
  const api = { send, call: vi.fn() } as unknown as TelegramApi;
  const newBot = () => new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'ru');
  let bot = newBot();
  const mentions = () =>
    send.mock.calls.filter(([, card]) =>
      card.entities?.some((e: { url?: string }) => e.url === 'tg://user?id=7'),
    );
  try {
    f.store.setSetting('telegram.pairing', { userId: 7, chatId: 7, ownerLabel: 'Owner' });
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const task = await f.engine.create({
      ref: {
        provider: 'demo',
        host: 'demo.local',
        repo: 'test/repo',
        number: 163,
        url: 'https://demo.local/pull/163',
      },
      repoPath: f.dir,
      groupId: group.id,
      requirements: 'Preserve the order of replies',
    });
    f.store.saveTask({
      ...task,
      state: 'fixing',
      reviewFinished: true,
      review: { id: 'published', marker: 'order', revision: task.revision! },
      snapshot: {
        status: 'published',
        revision: task.revision!,
        body: 'Check ordering',
        url: task.ref.url,
        comments: [{ id: 'ordering', body: 'Restore the original order', url: task.ref.url }],
      },
    });
    const job = f.store.enqueue(task, 'author', 'fix', 'Recheck order');
    await f.engine.completeJob(job, {
      status: 'completed',
      summary: 'Two legacy histories have the same stored timestamps.',
      checkedHead: task.revision!.head,
      disputedCommentIds: ['ordering'],
    });
    f.store.saveJob({ ...job, status: 'completed' });
    const blocked = f.store.getTask(task.id);
    expect(blocked.inputRequest?.reviewDispute).toBe('daddy');
    expect(f.daddy.board(group.id).tasks[0].statusLabel).toBe('Waiting for daddy’s decision');
    expect(taskCard('ru', { task: blocked }).text).toContain('Ждёт решения daddy');
    // A database from the released version only stored the author run and the reason.
    f.store.saveTask({
      ...blocked,
      inputRequest: { runId: job.id, role: 'author', generation: task.generation },
    });
    const disk = new Store(join(f.dir, 'state.sqlite'));
    try {
      expect(disk.getTask(task.id).inputRequest?.reviewDispute).toBe('daddy');
    } finally {
      disk.close();
    }
    const oldPing = `telegram:question:7:${task.id}:${job.id}`;
    f.store.db
      .prepare('INSERT INTO notifications VALUES(?,?,?)')
      .run(oldPing, 'sent', new Date(0).toISOString());
    bot.replay();
    bot.remindOwners();
    await bot.stop();
    expect(mentions()).toHaveLength(0);

    f.daddy.start();
    f.store.event(task.id, 'job.completed', { kind: 'fix' });
    const question = 'Which item should appear first when the original order was lost?';
    f.runtime.runSession.mockResolvedValueOnce({
      status: 'needs_input',
      question,
      summary: 'Both items can be restored.',
      checkedHead: '',
    });
    await vi.waitFor(() =>
      expect(f.store.daddyJobs(group.id).filter((j) => j.disputeRunId === job.id)).toHaveLength(1),
    );
    await f.daddy.tick();
    await vi.waitFor(() =>
      expect(f.store.getTask(task.id).inputRequest?.reviewDispute).toBe('owner'),
    );
    expect(f.store.getGroup(group.id).daddyState).toBe('active');
    expect(f.store.messages(group.id).at(-1)?.needsReply).toBeFalsy();
    expect(f.daddy.board(group.id).tasks[0]).toMatchObject({
      reason: question,
      statusLabel: 'Waiting for your answer',
    });
    bot = newBot();
    bot.replay();
    bot.remindOwners();
    await vi.waitFor(() => expect(mentions()).toHaveLength(1));
    const [, card, , options] = mentions()[0];
    expect(card.text).toContain(question);
    expect(card.text).toContain('daddy · DADDY-');
    expect(options.notificationId).not.toBe(oldPing);
    const escalated = f.store.getTask(task.id);
    const request = taskRequestKey(f.store, escalated)!;
    expect(request).toMatch(/^dispute:/);
    expect(options.notificationId).toBe(`telegram:question:7:${task.id}:${request}`);
    const ownerQuestion = { groupId: group.id, taskId: task.id, request };
    expect(reminderOpen(f.store, ownerQuestion)).toBe(true);
    f.store.saveTask({
      ...escalated,
      revision: { ...escalated.revision!, head: 'f'.repeat(40) },
    });
    expect(reminderOpen(f.store, ownerQuestion)).toBe(false);
    f.store.saveTask(escalated);

    f.store.db
      .prepare('UPDATE notifications SET at=? WHERE id=?')
      .run(new Date(0).toISOString(), options.notificationId);
    bot.remindOwners();
    await vi.waitFor(() => expect(mentions()).toHaveLength(2));
    await f.engine.chat(task.id, 'author', 'Deliver the saved menu first.');
    expect(f.store.getTask(task.id).state).toBe('fixing');
    bot.replay();
    bot.remindOwners();
    await bot.stop();
    expect(mentions()).toHaveLength(2);
  } finally {
    await bot.stop();
    await f.close();
  }
});

it('repeats only an open owner question after 30 minutes, once across replays and restarts', async () => {
  const f = daddyFixture();
  const sent: any[] = [];
  const api = {
    send: vi.fn(async (_to, card, _unused, options) => {
      sent.push({ card, options });
      return { message_id: sent.length };
    }),
    call: vi.fn(),
  } as unknown as TelegramApi;
  let bot = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
  f.store.setSetting('telegram.pairing', { userId: 7, chatId: 7, ownerLabel: 'Owner' });
  const group = f.daddy.create({ workspaceId: f.workspace.id });
  const t = await f.daddy.createTask(group.id, { requirements: 'Layout', requestId: 'test' });
  f.store.saveTask({
    ...t,
    state: 'needs_input',
    reason: 'Which layout?',
    inputRequest: { role: 'author', runId: 'run', generation: t.generation },
  });
  const pings = () =>
    sent.filter((x) => x.card.entities?.some((e: any) => e.url === 'tg://user?id=7'));
  try {
    bot.replay();
    await vi.waitFor(() => expect(pings()).toHaveLength(1));
    const id = pings()[0].options.notificationId;
    const age = (minutes: number, key = id) =>
      f.store.db
        .prepare('UPDATE notifications SET at=? WHERE id=?')
        .run(new Date(Date.now() - minutes * 60000).toISOString(), key);
    age(29);
    bot.remindOwners();
    await bot.stop();
    expect(pings()).toHaveLength(1);
    bot = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
    age(95);
    bot.remindOwners();
    bot.remindOwners();
    await vi.waitFor(() => expect(pings()).toHaveLength(2));
    const reminder = pings()[1];
    expect(reminder.options.replace).toBe(false);
    expect(reminder.card.text).toContain('Which layout?');
    bot.replay();
    bot.remindOwners();
    await bot.stop();
    expect(pings()).toHaveLength(2);
    bot = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
    age(31, reminder.options.notificationId);
    f.store.setSetting('notifications.telegram', { enabled: false, mode: 'all' });
    bot.remindOwners();
    f.store.setSetting('notifications.telegram', { enabled: true, mode: 'attention' });
    f.store.saveTask({ ...t, state: 'fixing' });
    bot.remindOwners();
    await bot.stop();
    expect(pings()).toHaveLength(2);
  } finally {
    await bot.stop();
    await f.close();
  }
});

it('acknowledges an explicit reply to the matching task ping while its answer is being processed', async () => {
  const f = daddyFixture();
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const task = await f.daddy.createTask(group.id, { requirements: 'Task', requestId: 'asked' });
    f.store.saveTask({
      ...task,
      state: 'needs_input',
      inputRequest: { runId: 'question', role: 'author', generation: task.generation },
    });
    f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
    const q = {
      groupId: group.id,
      taskId: task.id,
      request: taskRequestKey(f.store, f.store.getTask(task.id))!,
    };
    f.store.setSetting('telegram.delivery:test', {
      destination: { chatId: -1001 },
      options: { key: 'telegram:question:7:' + task.id + ':' + q.request },
      messages: [{ id: 42 }],
    });
    f.store.daddyMessage(group.id, 'user', 'Another reply', undefined, undefined, {
      origin: { channel: 'telegram', chatId: 7, replyTo: { messageId: 42 } },
    });
    expect(reminderOpen(f.store, q)).toBe(true);
    f.store.daddyMessage(group.id, 'user', 'Use main', undefined, undefined, {
      origin: { channel: 'telegram', chatId: -1001, replyTo: { messageId: 42 } },
    });
    expect(reminderOpen(f.store, q)).toBe(false);
  } finally {
    await f.close();
  }
});

it('stops reminders for a coordinator question after an owner answer', async () => {
  const f = daddyFixture();
  const sent: any[] = [];
  const api = {
    send: vi.fn(async (_to, card, _unused, options) => {
      sent.push({ card, options });
      return { message_id: sent.length };
    }),
  } as unknown as TelegramApi;
  const bot = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
  try {
    f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7, ownerLabel: 'Owner' });
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    f.store.saveGroup({ ...group, daddyState: 'needs_input' });
    f.store.finishDaddyReply(group.id, 'Which branch?', 'test-turn', true);
    bot.replay();
    await vi.waitFor(() => expect(sent.length).toBe(1));
    f.store.db
      .prepare('UPDATE notifications SET at=? WHERE id=?')
      .run('2000-01-01T00:00:00.000Z', sent[0].options.notificationId);
    bot.remindOwners();
    await vi.waitFor(() => expect(sent.length).toBe(2));
    f.store.db
      .prepare('UPDATE notifications SET at=? WHERE id=?')
      .run('2000-01-02T00:00:00.000Z', sent[1].options.notificationId);
    f.daddy.chat(group.id, 'Use main.');
    bot.remindOwners();
    await bot.stop();
    expect(sent.length).toBe(2);
  } finally {
    await bot.stop();
    await f.close();
  }
});

it('offers an immediate model switch from the daddy effort picker', async () => {
  const f = daddyFixture();
  const sent: any[] = [];
  const api = {
    replaceCard: async (_callback: unknown, action: () => Promise<unknown>) => action(),
    send: vi.fn(async (_to, card) => {
      sent.push(card);
      return { message_id: sent.length };
    }),
    call: vi.fn(async () => ({})),
  } as unknown as TelegramApi;
  const bot = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
  f.store.setSetting('telegram.pairing', { userId: 7, chatId: 7 });
  const group = f.daddy.create({ workspaceId: f.workspace.id });
  f.store.setSetting('telegram.currentDaddy', group.id);
  let n = 1;
  const press = (data: string) =>
    bot.handle({
      update_id: n++,
      callback_query: {
        id: String(n),
        data,
        from: { id: 7 },
        message: { chat: { id: 7, type: 'private' } },
      },
    });
  try {
    await press('dad:models:' + group.id + ':daddy');
    const choice = sent
      .at(-1)
      .buttons.flat()
      .find((b: any) => b.text.includes('gpt-5.6-sol'));
    await press(choice.callback_data);
    const force = sent
      .at(-1)
      .buttons.flat()
      .find((b: any) => b.callback_data?.endsWith(':force'));
    const settings = vi.spyOn(f.daddy, 'settings');
    await press(force.callback_data);
    expect(settings).toHaveBeenCalledWith(
      group.id,
      expect.objectContaining({
        profiles: { daddy: expect.objectContaining({ model: 'gpt-5.6-sol' }) },
        forceDaddy: true,
      }),
      expect.any(Function),
    );
  } finally {
    await bot.stop();
    await f.close();
  }
});

it('binds the current turn to the quoted Telegram parent even after an unrelated update', async () => {
  const f = daddyFixture();
  const api = {
    send: vi.fn(async () => ({ message_id: 1 })),
    call: vi.fn(async () => ({})),
  } as unknown as TelegramApi;
  const bot = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'ru');
  const group = f.daddy.create({ workspaceId: f.workspace.id });
  f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
  f.store.setSetting('telegram.currentDaddy', group.id);
  const chat = { id: 7, type: 'private' };
  const message = {
    message_id: 365,
    from: { id: 7 },
    chat,
    text: 'а на что это влияет?',
    reply_to_message: {
      message_id: 359,
      chat,
      from: { id: 12, username: 'fixture_bot', is_bot: true },
      text: 'Воркер · DADDY-ccf7e32c · PR #39. Какой контракт сохранить?',
    },
    quote: { text: 'Какой контракт сохранить?', position: 38, is_manual: true },
  };
  try {
    f.store.daddyMessage(group.id, 'agent', 'Newer result about PR #64');
    await bot.handle({ update_id: 365, message });
    await bot.handle({ update_id: 365, message });
    await bot.handle({
      update_id: 366,
      message: { message_id: 366, chat, from: { id: 7 }, text: 'и отдельный вопрос' },
    });
    const jobs = f.store.daddyJobs(group.id);
    expect(jobs.filter((j) => j.trigger === 'user')).toHaveLength(2);
    expect(jobs[0].replyTo).toMatchObject({
      messageId: 359,
      text: message.reply_to_message.text,
      quote: message.quote.text,
    });
    expect(jobs[1].replyTo).toBeUndefined();
    const saved = f.store.messages(group.id).find((m) => m.text === message.text);
    expect(saved?.origin).toMatchObject({ messageId: 365, replyTo: jobs[0].replyTo });
    f.daddy.tick();
    await vi.waitFor(() => expect(f.runtime.runSession).toHaveBeenCalledOnce());
    const context = JSON.parse(f.runtime.runSession.mock.calls[0][0].prompt);
    expect(context.currentInstruction).toBe(message.text);
    expect(context.replyTo).toMatchObject({
      messageId: 359,
      text: expect.stringContaining('PR #39'),
      quote: message.quote.text,
    });
  } finally {
    await bot.stop();
    await f.close();
  }
});

it.each(['topic', 'legacy denied pin', 'private'])(
  'keeps each public reply in order across throttling and restart in %s',
  async (where) => {
    const f = daddyFixture();
    const isTopic = where !== 'private';
    const chatId = isTopic ? -10042 : 7;
    const requests: { method: string; body: Record<string, any>; id?: number }[] = [];
    let nextId = 100;
    let clock = 1000;
    let rateLimited = false;
    let canPin = false;
    const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, options) => {
      const method = String(url).split('/').at(-1)!;
      const body = JSON.parse(String(options?.body ?? '{}'));
      const call = { method, body, id: undefined as number | undefined };
      requests.push(call);
      if (method === 'createForumTopic')
        return Response.json({ ok: true, result: { message_thread_id: 31 } });
      if (method === 'pinChatMessage' && !canPin)
        return Response.json({
          ok: false,
          error_code: 403,
          description: 'Not enough rights to pin a message',
        });
      if (method !== 'sendMessage') return Response.json({ ok: true, result: true });
      if (body.text.startsWith('B'.repeat(50)) && !rateLimited) {
        rateLimited = true;
        return Response.json({
          ok: false,
          error_code: 429,
          description: 'Too many requests',
          parameters: { retry_after: 10 },
        });
      }
      call.id = ++nextId;
      return Response.json({ ok: true, result: { message_id: call.id } });
    });
    const connect = () => {
      api.delivery = new TelegramDelivery(f.store, api, 'fixture_bot', () => clock);
      return new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
    };
    f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
    f.store.setSetting('notifications.telegram', { enabled: true, mode: 'all' });
    if (isTopic) f.store.setSetting('telegram.group', { chatId, title: 'Work', ownerId: 7 });
    let bot = connect();
    const listener = (event: any) => bot.onEvent(event);
    f.store.changes.on('event', listener);
    const menu = (id: number) =>
      bot.handle({
        update_id: id,
        message: {
          message_id: id,
          text: '/status',
          from: { id: 7 },
          chat: { id: chatId, type: isTopic ? 'supergroup' : 'private' },
          ...(isTopic ? { message_thread_id: 31 } : {}),
        },
      });
    try {
      const group = f.daddy.create({ workspaceId: f.workspace.id, title: 'Work' });
      f.store.setSetting('telegram.currentDaddy', group.id);
      if (isTopic) {
        await menu(9);
        await api.delivery!.flush(30);
        expect(requests.filter(({ method }) => method === 'pinChatMessage')).toHaveLength(1);
      }
      const run = 'first-turn';
      f.store.daddyMessage(group.id, 'agent', 'Inspecting the queue', run, undefined, {
        phase: 'progress',
      });
      f.store.daddyMessage(
        group.id,
        'agent',
        'Long reply ' + 'A'.repeat(4096) + 'B'.repeat(4500),
        run,
        undefined,
        {
          phase: 'progress',
        },
      );
      f.store.finishDaddyReply(group.id, 'First answer', run);
      const same = f.store.daddyMessage(
        group.id,
        'agent',
        'Second answer',
        'second-turn',
        undefined,
        { phase: 'progress' },
      );
      await menu(10);
      expect(f.store.finishDaddyReply(group.id, 'Second answer', 'second-turn').id).toBe(same.id);
      await vi.waitFor(() => expect(rateLimited).toBe(true));
      const before = requests.length;
      await bot.stop();
      await api.delivery!.stop();
      if (where === 'legacy denied pin')
        f.store.db.exec(`UPDATE settings
          SET value=json_set(json_remove(value,'$.pinPermissionDenied'),'$.status','cancelled')
          WHERE key GLOB 'telegram.delivery:*' AND json_extract(value,'$.options.operation')='pin'`);
      bot = connect();
      await api.delivery!.flush();
      expect(requests).toHaveLength(before);
      canPin = true;
      clock += 10000;
      await api.delivery!.flush(30);
      bot.replay();
      await menu(11);
      await api.delivery!.flush(30);

      const messages = requests.filter((call) => call.id !== undefined);
      const position = (value: string) =>
        messages.findIndex(({ body }) => body.text.includes(value));
      const order = ['Inspecting the queue', 'Long reply', 'First answer', 'Second answer'].map(
        position,
      );
      expect(order.every((index) => index >= 0)).toBe(true);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      for (const value of ['Inspecting the queue', 'Long reply', 'First answer', 'Second answer'])
        expect(messages.filter(({ body }) => body.text.includes(value))).toHaveLength(1);
      expect(messages[order.at(-1)! + 1].body.reply_markup.inline_keyboard.length).toBeGreaterThan(
        0,
      );
      if (isTopic) {
        expect(messages[0].body.text).toContain('No work in progress');
        expect(
          requests
            .filter(({ method }) => method === 'pinChatMessage')
            .map(({ body }) => body.message_id),
        ).toEqual([messages[0].id, messages[0].id]);
        expect(messages.filter(({ body }) => body.text.includes('permission to pin'))).toHaveLength(
          1,
        );
        expect(requests.some(({ method }) => method.startsWith('unpin'))).toBe(false);
      } else {
        expect(requests.some(({ method }) => method === 'pinChatMessage')).toBe(false);
      }
    } finally {
      f.store.changes.off('event', listener);
      await bot.stop();
      await api.delivery!.stop();
      await f.close();
    }
  },
);

it.each(['sendMessage', 'getChat'] as const)(
  'persists owner messages while %s is in flight and keeps menu order',
  async (heldMethod) => {
    const f = daddyFixture();
    const pair = { chatId: 7, userId: 7 };
    const room = { chatId: -10042, ownerId: 7 };
    f.store.setSetting('telegram.pairing', pair);
    f.store.setSetting('telegram.group', room);
    f.store.setSetting('notifications.telegram', { enabled: true, mode: 'all' });
    const a = f.daddy.create({ workspaceId: f.workspace.id, title: 'First session' });
    const b = f.daddy.create({ workspaceId: f.workspace.id, title: 'Second session' });
    f.store.saveGroup({ ...a, daddyState: 'needs_input' });
    for (const [group, threadId] of [
      [a, 17],
      [b, 18],
    ] as const)
      f.store.db
        .prepare('INSERT INTO telegram_topics VALUES(?,?,?)')
        .run(
          `7:-10042:${group.id}`,
          group.id,
          JSON.stringify({ ...room, threadId, groupId: group.id, title: group.title }),
        );
    const delivered: Record<string, any>[] = [];
    let markCalled!: () => void;
    let releaseRequest!: () => void;
    const called = new Promise<void>((resolve) => {
      markCalled = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseRequest = resolve;
    });
    let nextId = 50;
    const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, init) => {
      const method = String(url).split('/').at(-1);
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (
        method === heldMethod &&
        (method === 'getChat' || body.text.includes('Decision question'))
      ) {
        markCalled();
        await release;
      }
      if (method === 'getChat')
        return Response.json({ ok: true, result: { id: 7, first_name: 'Owner' } });
      if (method === 'sendMessage') delivered.push(body);
      return Response.json({ ok: true, result: { message_id: ++nextId } });
    });
    api.delivery = new TelegramDelivery(f.store, api, 'fixture_bot');
    const workspace = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
    const listener = (event: Parameters<typeof workspace.onEvent>[0]) => workspace.onEvent(event);
    f.store.changes.on('event', listener);
    let update = 1;
    const input = (threadId: number, text: string): Update => ({
      update_id: ++update,
      message: {
        message_id: update,
        from: { id: 7 },
        chat: { id: room.chatId, type: 'supergroup' },
        message_thread_id: threadId,
        text,
      },
    });
    try {
      f.store.finishDaddyReply(a.id, 'Decision question', 'test-run', heldMethod === 'getChat');
      await called;
      const target = heldMethod === 'sendMessage' ? b : a;
      const incoming = workspace.handle(
        input(target === b ? 18 : 17, 'Owner text saved during network wait'),
      );
      await vi.waitFor(() =>
        expect(
          f.store
            .messages(target.id)
            .some(
              (message) =>
                message.sender === 'user' &&
                message.text === 'Owner text saved during network wait',
            ),
        ).toBe(true),
      );
      await incoming;
      const menu = workspace.handle(input(17, '/status'));
      releaseRequest();
      await menu;
      await api.delivery.flush();
      const reply = delivered.findIndex((body) => body.text.includes('Decision question'));
      const status = delivered.findIndex((body) =>
        body.reply_markup?.inline_keyboard
          ?.flat()
          .some(
            (button: { callback_data?: string }) => button.callback_data === `dad:open:${a.id}`,
          ),
      );
      expect(reply).toBeGreaterThanOrEqual(0);
      expect(status).toBeGreaterThan(reply);
      expect(
        delivered
          .flatMap((body) => body.entities ?? [])
          .some((entity) => entity.url === 'tg://user?id=7'),
      ).toBe(false);
    } finally {
      releaseRequest();
      f.store.changes.off('event', listener);
      await workspace.stop();
      await api.delivery.stop();
      await f.close();
    }
  },
);

it.each([true, false])(
  'cleans the group-picker callback only after its direct send succeeds (%s)',
  async (accepted) => {
    const f = daddyFixture();
    f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
    const requests: { method: string; body: Record<string, unknown> }[] = [];
    const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, init) => {
      const method = String(url).split('/').at(-1)!;
      const body = JSON.parse(String(init?.body ?? '{}'));
      requests.push({ method, body });
      if (method === 'sendMessage' && body.reply_markup?.keyboard && !accepted)
        return Response.json({ ok: false, error_code: 400, description: 'Picker refused' });
      return Response.json({ ok: true, result: { message_id: 98 } });
    });
    api.delivery = new TelegramDelivery(f.store, api, 'fixture_bot');
    const workspace = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
    try {
      await workspace.handle({
        update_id: 1,
        callback_query: {
          id: 'group-picker',
          data: 'dad:group',
          from: { id: 7 },
          message: { message_id: 77, chat: { id: 7, type: 'private' } },
        },
      });
      const picker = requests.findIndex(
        ({ body }) => 'keyboard' in ((body.reply_markup as object | undefined) ?? {}),
      );
      expect(picker).toBeGreaterThanOrEqual(0);
      expect(requests.filter(({ method }) => method === 'deleteMessage')).toEqual(
        accepted ? [{ method: 'deleteMessage', body: { chat_id: 7, message_id: 77 } }] : [],
      );
      if (accepted) expect(requests.at(-1)?.method).toBe('deleteMessage');
    } finally {
      await workspace.stop();
      await api.delivery.stop();
      await f.close();
    }
  },
);

it.each(['/status', '/start', '/start daddy', '/language en', 'home callback'] as const)(
  'stages %s and a task durably before acknowledging a held getUpdates batch',
  async (command) => {
    const f = daddyFixture(true);
    const chatId = -10042;
    f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
    f.store.setSetting('telegram.group', { chatId, ownerId: 7 });
    const a = f.daddy.create({ workspaceId: f.workspace.id, title: 'First session' });
    const b = f.daddy.create({ workspaceId: f.workspace.id, title: 'Second session' });
    for (const [group, threadId] of [
      [a, 17],
      [b, 18],
    ] as const)
      f.store.db.prepare('INSERT INTO telegram_topics VALUES(?,?,?)').run(
        `7:${chatId}:${group.id}`,
        group.id,
        JSON.stringify({
          chatId,
          threadId,
          groupId: group.id,
          ownerId: 7,
          title: group.title,
        }),
      );
    const input = (id: number, threadId: number, text: string): Update => ({
      update_id: id,
      message: {
        message_id: id,
        from: { id: 7 },
        chat: { id: chatId, type: 'supergroup' },
        message_thread_id: threadId,
        text,
      },
    });
    const menu: Update =
      command === 'home callback'
        ? {
            update_id: 91,
            callback_query: {
              id: 'menu',
              data: 'dad:home',
              from: { id: 7 },
              message: {
                message_id: 91,
                chat: { id: chatId, type: 'supergroup' },
                message_thread_id: 17,
              },
            },
          }
        : input(91, 17, command);
    const batch = [
      menu,
      input(93, 18, '/task Persist this task'),
      input(94, 17, 'Persist this owner text'),
    ];
    const delivered: Record<string, any>[] = [];
    const deleted: number[] = [];
    const readOnly = ['/status', '/start', 'home callback'].includes(command);
    const menuKey =
      command === 'home callback'
        ? 'telegram:menu:7:callback:menu:0'
        : readOnly
          ? 'telegram:menu:7:message:91:0'
          : 'update:91:0';
    let nextId = 50;
    let batchSent = false;
    let observeNextPoll!: (offset: number) => void;
    const nextPoll = new Promise<number>((resolve) => {
      observeNextPoll = resolve;
    });
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, init) => {
      const method = String(url).split('/').at(-1);
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (method === 'getUpdates') {
        if (!batchSent) {
          batchSent = true;
          await started;
          return Response.json({
            ok: true,
            result: batch,
          });
        }
        observeNextPoll(body.offset);
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), {
            once: true,
          });
        });
      }
      if (method === 'deleteMessage') deleted.push(body.message_id);
      if (method === 'sendMessage') {
        if (body.text.includes('Held reply')) {
          markStarted();
          await wait;
        }
        delivered.push(body);
      }
      return Response.json({ ok: true, result: { message_id: ++nextId } });
    });
    const bot = new Telegram(f.engine, api, 'fixture_bot');
    bot.configure({
      daddy: f.daddy,
      catalogue,
      updates: new UpdateMonitor(f.store, { agents: [] }),
    });
    try {
      f.store.finishDaddyReply(a.id, 'Held reply', 'wait');
      bot.start();
      // The second poll is the acknowledgement. Inspect durability at that boundary
      // while the unrelated send is still held, independently of runner speed.
      expect(await nextPoll).toBe(95);
      expect(f.store.tasks(b.id)).toEqual([
        expect.objectContaining({ title: 'Persist this task' }),
      ]);
      expect(f.store.messages(a.id)).toContainEqual(
        expect.objectContaining({ sender: 'user', text: 'Persist this owner text' }),
      );
      expect(f.store.setting('telegram.offset')).toBe(95);
      expect(delivered.some((body) => body.text.includes('Held reply'))).toBe(false);
      const replies = () =>
        f.store.db
          .prepare(
            `SELECT json_extract(value,'$.content.text') AS text,
          json_extract(value,'$.status') AS status, json_extract(value,'$.options.requestedMenu') AS menu
         FROM settings WHERE key GLOB 'telegram.delivery:*' AND json_extract(value,'$.options.key') IN (?,?)
         ORDER BY rowid`,
          )
          .all(menuKey, `telegram:bot:fixture_bot:7:${chatId}:18:93`);
      await vi.waitFor(() => {
        const rows = replies();
        expect(rows).toHaveLength(2);
        expect(rows[0]).toMatchObject({
          status: readOnly ? 'sent' : 'queued',
          menu: readOnly ? 1 : null,
        });
        expect(rows[1].status).toBe('queued');
      });
      const replyRows = replies();
      // The held agent reply and ordered confirmation survive the snapshot.
      // A read-only menu acknowledged before it is already delivered.
      const database = join(f.dir, 'restart.sqlite');
      f.store.db.prepare('VACUUM INTO ?').run(database);
      const recovered = new Store(database);
      const sent: { method: string; body: any }[] = [];
      const restoredApi = new TelegramApi(
        '123456:abcdefghijklmnopqrstuvwxyz123456',
        async (url, init) => {
          sent.push({
            method: String(url).split('/').at(-1)!,
            body: JSON.parse(String(init?.body ?? '{}')),
          });
          return Response.json({ ok: true, result: { message_id: ++nextId } });
        },
      );
      const restored = new Telegram(
        new Engine(recovered, () => {
          throw new Error('Offline');
        }),
        restoredApi,
        'fixture_bot',
      );
      try {
        for (const update of batch) await restored.handle(update);
        await restoredApi.delivery!.flush(30);
        const messages = sent
          .filter(({ method }) => method === 'sendMessage')
          .map(({ body }) => body.text);
        const held = messages.findIndex((body) => body.includes('Held reply'));
        expect(held).toBeGreaterThanOrEqual(0);
        expect(messages.slice(held + 1)).toEqual(
          replyRows.filter(({ status }) => status !== 'sent').map(({ text }) => text),
        );
        expect(recovered.tasks(b.id)).toHaveLength(1);
        expect(recovered.messages(a.id).filter(({ sender }) => sender === 'user')).toHaveLength(1);
        expect(deleted).toEqual(command === 'home callback' ? [91] : []);
        expect(sent.filter(({ method }) => method === 'deleteMessage')).toEqual([]);
      } finally {
        await restoredApi.delivery!.stop();
        recovered.close();
      }
    } finally {
      release();
      // Unblock the simulated initial poll if setup failed before the reply started.
      markStarted();
      await bot.stop();
      await f.close();
    }
  },
);

it.each(
  ['/status', '/queue', '/workers', '/task Check receipts', '/pool', '/models'].flatMap((command) =>
    (['same topic', 'moved', 'private'] as const).map((route) => [command, route] as const),
  ),
)('validates a queued %s card when it retries on %s', async (command, route) => {
  const f = daddyFixture();
  const chatId = -10042;
  const group = f.daddy.create({ workspaceId: f.workspace.id, title: 'Bound session' });
  f.store.setSetting('telegram.currentDaddy', group.id);
  f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
  f.store.setSetting('telegram.group', { chatId, ownerId: 7 });
  const bind = (threadId: number) =>
    f.store.db
      .prepare('INSERT OR REPLACE INTO telegram_topics VALUES(?,?,?)')
      .run(
        `7:${chatId}:${group.id}`,
        group.id,
        JSON.stringify({ chatId, threadId, ownerId: 7, groupId: group.id }),
      );
  bind(17);
  let clock = Date.now();
  const cards: Record<string, any>[] = [];
  const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, init) => {
    if (!String(url).endsWith('/sendMessage')) return Response.json({ ok: true, result: true });
    cards.push(JSON.parse(String(init?.body ?? '{}')));
    return cards.length === 1
      ? Response.json({
          ok: false,
          error_code: 429,
          description: 'Flood wait',
          parameters: { retry_after: 10 },
        })
      : Response.json({ ok: true, result: { message_id: 42 } });
  });
  api.delivery = new TelegramDelivery(f.store, api, 'fixture_bot', () => clock);
  const workspace = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
  const personal = route === 'private';
  try {
    await workspace.handle({
      update_id: 51,
      message: {
        message_id: 51,
        text: command,
        from: { id: 7 },
        chat: { id: personal ? 7 : chatId, type: personal ? 'private' : 'supergroup' },
        message_thread_id: personal ? undefined : 17,
      },
    });
    expect(cards).toHaveLength(1);
    if (route !== 'same topic') bind(18);
    await api.delivery.flush();
    expect(cards).toHaveLength(1);
    clock += 10000;
    await api.delivery.flush();
    expect(cards).toHaveLength(route === 'moved' ? 1 : 2);
    if (route !== 'moved') expect(cards[1]).toEqual(cards[0]);
    expect(cards[0].chat_id).toBe(personal ? 7 : chatId);
    expect(cards[0].message_thread_id).toBe(personal ? undefined : 17);
    expect(api.delivery.status().pending).toBe(0);
  } finally {
    await workspace.stop();
    await api.delivery.stop();
    await f.close();
  }
});

it.each(['/group', 'dad:group', '/status'] as const)(
  'saves the next message in a getUpdates batch before the slow %s transport returns',
  async (action) => {
    const f = daddyFixture(true);
    const group = f.daddy.create({ workspaceId: f.workspace.id, title: 'Session' });
    const topic = action === '/status';
    const chatId = topic ? -10042 : 7;
    const chat = { id: chatId, type: topic ? 'supergroup' : 'private' };
    const from = { id: 7 };
    f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
    f.store.setSetting('telegram.currentDaddy', group.id);
    f.store.setSetting('notifications.telegram', { enabled: true, mode: 'all' });
    if (topic) {
      f.store.setSetting('telegram.group', { chatId, ownerId: 7 });
      f.store.db.prepare('INSERT INTO telegram_topics VALUES(?,?,?)').run(
        `7:${chatId}:${group.id}`,
        group.id,
        JSON.stringify({
          chatId,
          threadId: 17,
          groupId: group.id,
          ownerId: 7,
          title: group.title,
        }),
      );
      f.store.saveGroup({ ...group, daddyState: 'needs_input' });
      f.store.finishDaddyReply(group.id, 'Question for the owner', 'question', true);
    }
    const incoming = (id: number, text: string): Update => ({
      update_id: id,
      message: { message_id: id, chat, from, ...(topic ? { message_thread_id: 17 } : {}), text },
    });
    const first: Update =
      action === 'dad:group'
        ? {
            update_id: 71,
            callback_query: { id: 'picker', data: action, from, message: { message_id: 70, chat } },
          }
        : incoming(71, action);
    const delivered: { method: string; body: any }[] = [];
    let markWaiting!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      markWaiting = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let batchSent = false;
    let nextMessage = 100;
    const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, init) => {
      const method = String(url).split('/').at(-1)!;
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (method === 'getUpdates') {
        if (!batchSent) {
          batchSent = true;
          if (topic) await waiting;
          return Response.json({
            ok: true,
            result: [first, incoming(72, 'Answer saved while Telegram waits')],
          });
        }
        return new Promise<Response>((_resolve, reject) => {
          if (init?.signal?.aborted) reject(init.signal.reason);
          else
            init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), {
              once: true,
            });
        });
      }
      if (
        (topic && method === 'getChat') ||
        (method === 'sendMessage' && body.reply_markup?.keyboard)
      ) {
        markWaiting();
        await held;
      }
      delivered.push({ method, body });
      return Response.json({
        ok: true,
        result:
          method === 'getChat' ? { id: 7, first_name: 'Owner' } : { message_id: ++nextMessage },
      });
    });
    const bot = new Telegram(f.engine, api, 'fixture_bot');
    bot.configure({
      daddy: f.daddy,
      catalogue,
      updates: new UpdateMonitor(f.store, { agents: [] }),
    });
    try {
      bot.start();
      await waiting;
      await vi.waitFor(() => {
        expect(f.store.setting('telegram.offset')).toBe(73);
        expect(f.store.messages(group.id)).toContainEqual(
          expect.objectContaining({
            sender: 'user',
            text: 'Answer saved while Telegram waits',
          }),
        );
      });
      expect(
        delivered.some(({ method, body }) => method === 'getChat' || body.reply_markup?.keyboard),
      ).toBe(false);
      const path = join(f.dir, 'before-telegram-reply.sqlite');
      f.store.db.prepare('VACUUM INTO ?').run(path);
      const recovered = new Store(path);
      try {
        expect(recovered.messages(group.id)).toContainEqual(
          expect.objectContaining({
            sender: 'user',
            text: 'Answer saved while Telegram waits',
          }),
        );
      } finally {
        recovered.close();
      }
      release();
      await vi.waitFor(() => {
        if (topic) {
          const reply = delivered.findIndex(({ body }) =>
            body.text?.includes('Question for the owner'),
          );
          const status = delivered.findIndex(({ body }) =>
            body.reply_markup?.inline_keyboard
              ?.flat()
              .some(
                (button: { callback_data?: string }) =>
                  button.callback_data === `dad:open:${group.id}`,
              ),
          );
          expect(reply).toBeGreaterThanOrEqual(0);
          expect(status).toBeGreaterThan(reply);
        } else {
          expect(delivered.filter(({ body }) => body.reply_markup?.keyboard)).toHaveLength(1);
          expect(delivered.filter(({ method }) => method === 'deleteMessage')).toHaveLength(
            action === 'dad:group' ? 1 : 0,
          );
        }
      });
    } finally {
      release();
      markWaiting();
      await bot.stop();
      await f.close();
    }
  },
);

it.each(['/language ru', 'language:ru', '/notifications off', 'notifications:off'] as const)(
  'replays %s without replaying its applied change after an acknowledgement failure',
  async (action) => {
    const f = daddyFixture(true);
    f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
    const sent: { method: string; body: any }[] = [];
    const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, init) => {
      const method = String(url).split('/').at(-1)!;
      sent.push({ method, body: JSON.parse(String(init?.body ?? '{}')) });
      return method === 'sendMessage' &&
        sent.filter((item) => item.method === 'sendMessage').length === 1
        ? Response.json({
            ok: false,
            error_code: 429,
            description: 'Flood wait',
            parameters: { retry_after: 10 },
          })
        : Response.json({ ok: true, result: { message_id: 81 } });
    });
    let bot = new Telegram(f.engine, api, 'fixture_bot');
    bot.configure({
      daddy: f.daddy,
      catalogue,
      updates: new UpdateMonitor(f.store, { agents: [] }),
    });
    const chat = { id: 7, type: 'private' };
    const from = { id: 7 };
    const update: Update = !action.startsWith('/')
      ? {
          update_id: 80,
          callback_query: {
            id: 'language',
            data: action,
            from,
            message: { message_id: 79, chat },
          },
        }
      : { update_id: 80, message: { message_id: 80, chat, from, text: action } };
    const notifications = action.includes('notifications');
    const ownerSetting = notifications ? 'notifications.telegram' : 'preferences';
    const first = notifications
      ? { enabled: false, mode: 'attention' }
      : { locale: 'ru', version: 1 };
    const newer = notifications ? { enabled: true, mode: 'all' } : { locale: 'en', version: 2 };
    try {
      const acknowledge = vi.spyOn(api, 'acknowledgeUpdate').mockImplementationOnce(() => {
        throw new Error('ack interrupted');
      });
      await expect(bot.handle(update)).rejects.toThrow('ack interrupted');
      expect(f.store.setting(ownerSetting)).toEqual(first);
      expect(f.store.db.prepare('SELECT 1 FROM bot_receipts WHERE id=80').get()).toBeTruthy();
      if (notifications) f.store.setSetting(ownerSetting, newer);
      else
        await bot.handle({
          update_id: 81,
          message: { message_id: 81, chat, from, text: '/language en' },
        });
      acknowledge.mockRestore();
      await bot.stop();
      bot = new Telegram(f.engine, api, 'fixture_bot');
      bot.configure({
        daddy: f.daddy,
        catalogue,
        updates: new UpdateMonitor(f.store, { agents: [] }),
      });
      await bot.handle(update);
      expect(f.store.setting(ownerSetting)).toEqual(newer);
      expect(f.store.db.prepare('SELECT 1 FROM bot_receipts WHERE id=80').get()).toBeTruthy();
      if (!notifications)
        expect(
          f.store.db
            .prepare("SELECT count(*) AS n FROM events WHERE type='preferences.changed'")
            .get()?.n,
        ).toBe(2);
      const answers = f.store.db
        .prepare(
          "SELECT json_extract(value,'$.options.key') AS key,json_extract(value,'$.content.text') AS text FROM settings WHERE key GLOB 'telegram.delivery:*' ORDER BY rowid",
        )
        .all();
      expect(answers.map(({ key }) => key)).toEqual(
        notifications ? ['update:80:0'] : ['update:80:0', 'update:81:0'],
      );
      expect(answers[0].text).toBe(sent.find(({ method }) => method === 'sendMessage')?.body.text);
      await api.delivery!.stop();
      f.store.setSetting('telegram.deliveryLimit:fixture_bot:local', 0);
      const recovered = new Store(join(f.dir, 'state.sqlite'));
      try {
        const delivery = new TelegramDelivery(
          recovered,
          api,
          'fixture_bot:local',
          () => Date.now() + 10000,
        );
        const before = sent.length;
        await delivery.flush();
        expect(
          sent
            .slice(before)
            .filter(({ method }) => method === 'sendMessage')
            .map(({ body }) => body.text),
        ).toEqual(answers.map(({ text }) => text));
        await delivery.stop();
      } finally {
        recovered.close();
      }
    } finally {
      await bot.stop();
      await f.close();
    }
  },
);

it.each([
  ['command', 'rights', '/status'],
  ['callback', 'rights', '/language ru'],
  ['callback', 'confirmation', '/status'],
] as const)(
  'accepts chat_shared from a %s picker while %s waits, before %s',
  async (entry, pause, command) => {
    const f = daddyFixture(true);
    const group = f.daddy.create({ workspaceId: f.workspace.id, title: 'Session' });
    f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
    f.store.setSetting('telegram.currentDaddy', group.id);
    f.store.setSetting('telegram.botId', 123);
    const chat = { id: 7, type: 'private' },
      from = { id: 7 };
    let requestId!: number;
    let releaseBatch!: () => void, markWaiting!: () => void, release!: () => void;
    const batch = new Promise<void>((resolve) => {
      releaseBatch = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      markWaiting = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let batchSent = false,
      native = 100;
    const completed: string[] = [];
    const cards: { text: string; remove: boolean; id: number }[] = [];
    const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, init) => {
      const method = String(url).split('/').at(-1)!;
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (method === 'getUpdates') {
        if (!batchSent) {
          batchSent = true;
          await batch;
          return Response.json({
            ok: true,
            result: [
              {
                update_id: 2,
                message: {
                  message_id: 2,
                  chat,
                  from,
                  chat_shared: { request_id: requestId, chat_id: -10042 },
                },
              },
              {
                update_id: 3,
                message: { message_id: 3, chat, from, text: command },
              },
              {
                update_id: 4,
                message: { message_id: 4, chat, from, text: 'Text while linking a group' },
              },
            ],
          });
        }
        return new Promise<Response>((_resolve, reject) => {
          if (init?.signal?.aborted) reject(init.signal.reason);
          else
            init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), {
              once: true,
            });
        });
      }
      const member = method === 'getChatMember' && body.user_id === 7;
      const confirmation = method === 'sendMessage' && body.reply_markup?.remove_keyboard === true;
      if ((pause === 'rights' && member) || (pause === 'confirmation' && confirmation)) {
        markWaiting();
        await held;
      }
      if (member) completed.push('rights');
      if (confirmation) completed.push('confirmation');
      if (
        method === 'sendMessage' &&
        body.chat_id === 7 &&
        body.reply_markup?.inline_keyboard?.length
      )
        completed.push('home');
      if (method === 'sendMessage' && body.reply_markup?.keyboard)
        requestId = body.reply_markup.keyboard[0][0].request_chat.request_id;
      const result =
        method === 'getChatMember'
          ? { status: 'administrator', can_manage_topics: true }
          : method === 'getChat'
            ? { type: 'supergroup', is_forum: true, title: 'Work' }
            : method === 'createForumTopic'
              ? { message_thread_id: 17 }
              : { message_id: ++native };
      if (method === 'sendMessage' && body.chat_id === 7 && !body.reply_markup?.keyboard)
        cards.push({ text: body.text, remove: confirmation, id: native });
      return Response.json({ ok: true, result });
    });
    const bot = new Telegram(f.engine, api, 'fixture_bot');
    bot.configure({
      daddy: f.daddy,
      catalogue,
      updates: new UpdateMonitor(f.store, { agents: [] }),
    });
    try {
      bot.start();
      await bot.handle(
        entry === 'callback'
          ? {
              update_id: 1,
              callback_query: {
                id: 'group',
                data: 'dad:group',
                from,
                message: { chat, message_id: 40 },
              },
            }
          : { update_id: 1, message: { chat, from, message_id: 1, text: '/group' } },
      );
      await vi.waitFor(() => expect(requestId).toBeDefined());
      releaseBatch();
      await waiting;
      await vi.waitFor(() => expect(f.store.setting('telegram.offset')).toBe(5));
      const menuKey = command === '/status' ? 'telegram:menu:7:message:3:0' : 'update:3:0';
      const queuedReply = (store: Store) =>
        store.db
          .prepare(
            `SELECT json_extract(value,'$.content.text') AS text
      FROM settings WHERE key GLOB 'telegram.delivery:*' AND json_extract(value,'$.options.key')=?`,
          )
          .get(menuKey)?.text;
      const commandText = queuedReply(f.store);
      expect(commandText).toBeTruthy();
      expect(cards.map(({ text }) => text)).not.toContain(commandText);
      if (command === '/language ru')
        expect(f.store.setting('preferences')).toMatchObject({ locale: 'ru' });
      const path = join(f.dir, 'during-group-selection.sqlite');
      f.store.db.prepare('VACUUM INTO ?').run(path);
      const recovered = new Store(path);
      try {
        expect(recovered.messages(group.id)).toContainEqual(
          expect.objectContaining({
            sender: 'user',
            text: 'Text while linking a group',
          }),
        );
        const work = recovered.setting<{ result?: { room?: { chatId: number } } }>(
          'telegram.pendingGroupSelection',
        );
        if (pause === 'rights') expect(work).toMatchObject({ requestId, chatId: -10042 });
        const sends: { text: string; remove?: boolean }[] = [];
        let memberChecks = 0;
        const restoredApi = new TelegramApi(
          '123456:abcdefghijklmnopqrstuvwxyz123456',
          async (url, init) => {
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
            if (method === 'sendMessage' && body.chat_id === 7)
              sends.push({ text: body.text, remove: body.reply_markup?.remove_keyboard });
            if (method === 'getChatMember') memberChecks++;
            const result =
              method === 'getChatMember'
                ? { status: 'administrator', can_manage_topics: true }
                : method === 'getChat'
                  ? { type: 'supergroup', is_forum: true, title: 'Work' }
                  : method === 'createForumTopic'
                    ? { message_thread_id: 17 }
                    : { message_id: ++native };
            return Response.json({ ok: true, result });
          },
        );
        const restoredEngine = new Engine(recovered, () => {
          throw new Error('Offline');
        });
        const restoredDaddy = new Daddy(
          restoredEngine,
          new WorkspaceRegistry(recovered, [f.dir]),
          new TicketWorkflow(restoredEngine, f.checkouts),
          f.worker,
          f.runtime,
          healthy,
          catalogue,
          f.context,
        );
        const restored = new Telegram(restoredEngine, restoredApi, 'fixture_bot');
        restored.configure({
          daddy: restoredDaddy,
          catalogue,
          updates: new UpdateMonitor(recovered, { agents: [] }),
        });
        try {
          restored.start();
          await vi.waitFor(() => expect(sends).toHaveLength(3));
          expect(sends[0].text).toContain('Work');
          expect(sends[0].remove).toBe(true);
          expect(sends[1].text).toContain('daddyloop');
          expect(sends[2].text).toBe(commandText);
          expect(memberChecks).toBe(pause === 'rights' ? 2 : 0);
        } finally {
          await restored.stop();
        }
      } finally {
        recovered.close();
      }
      release();
      await vi.waitFor(() => expect(cards.map(({ text }) => text)).toContain(commandText));
      expect(completed.slice(0, 3)).toEqual(['rights', 'confirmation', 'home']);
      expect(cards).toHaveLength(3);
      expect(cards[0].remove).toBe(true);
      expect(cards[2].text).toBe(commandText);
      expect(cards.map(({ id }) => id)).toEqual(cards.map(({ id }) => id).sort((a, b) => a - b));
      expect(f.store.setting('telegram.group')).toMatchObject({ chatId: -10042, ownerId: 7 });
    } finally {
      releaseBatch();
      markWaiting();
      release();
      await bot.stop();
      await f.close();
    }
  },
);

it.each(
  ['/group', 'dad:group'].flatMap((action) =>
    ['en', 'ru'].flatMap((locale) =>
      ['expired', 'replaced'].map((condition) => [action, locale, condition] as const),
    ),
  ),
)(
  'delivers only a usable %s picker in %s after its request was %s',
  async (action, locale, condition) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = daddyFixture();
    f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
    f.store.setSetting('preferences', { locale, version: 1 });
    f.store.setSetting('telegram.botId', 123);
    const delivered: any[] = [];
    let limited = false;
    const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, init) => {
      const method = String(url).split('/').at(-1)!;
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (method === 'sendMessage' && body.reply_markup?.keyboard) {
        if (!limited) {
          limited = true;
          return Response.json({
            ok: false,
            error_code: 429,
            description: 'Flood wait',
            parameters: { retry_after: 700 },
          });
        }
        delivered.push(body);
      }
      return Response.json({
        ok: true,
        result:
          method === 'getChatMember'
            ? { status: 'administrator', can_manage_topics: true }
            : method === 'getChat'
              ? { type: 'supergroup', is_forum: true, title: 'Work' }
              : { message_id: 55 },
      });
    });
    const bot = new Telegram(f.engine, api, 'fixture_bot');
    bot.configure({
      daddy: f.daddy,
      catalogue,
      updates: new UpdateMonitor(f.store, { agents: [] }),
    });
    const chat = { id: 7, type: 'private' },
      from = { id: 7 };
    const picker = (id: number): Update =>
      action === '/group'
        ? { update_id: id, message: { message_id: id, chat, from, text: action } }
        : {
            update_id: id,
            callback_query: {
              id: `picker-${id}`,
              data: action,
              from,
              message: { chat, message_id: id },
            },
          };
    const time = Date.now();
    const current = () =>
      f.store.setting<{ id: number; expiresAt: string }>('telegram.workspaceRequest')!;
    try {
      await bot.handle(picker(11));
      const original = current().id;
      if (condition === 'replaced') {
        vi.setSystemTime(time + 300000);
        await bot.handle(picker(12));
        expect(current().id).not.toBe(original);
      }
      vi.setSystemTime(time + 699999);
      await api.delivery!.flush();
      expect(delivered).toHaveLength(0);
      vi.setSystemTime(time + 700000);
      await api.delivery!.flush();
      expect(delivered).toHaveLength(1);
      const id = delivered[0].reply_markup.keyboard[0][0].request_chat.request_id;
      expect(id).toBe(current().id);
      expect(Date.parse(current().expiresAt) - Date.now()).toBe(600000);
      await bot.handle({
        update_id: 13,
        message: {
          message_id: 13,
          chat,
          from,
          chat_shared: { request_id: id, chat_id: -10042 },
        },
      });
      expect(f.store.setting('telegram.group')).toMatchObject({ chatId: -10042, ownerId: 7 });
    } finally {
      await bot.stop();
      await f.close();
      vi.useRealTimers();
    }
  },
);

it.each([
  '/pause',
  '/resume',
  '/rename Older title',
  '/worker 1 older max',
  '/pool 2',
  'pool button',
  '/instructions worker Older instruction',
  'session merge',
  'task merge',
  'updates:off',
  '/cleanup off',
  'cleanup:off',
  'reset session architect',
  'reset task architect',
  'open session',
])(
  'keeps the later owner choice when %s is replayed after an acknowledgement failure',
  async (action) => {
    const f = daddyFixture(true);
    const group = f.daddy.create({ workspaceId: f.workspace.id, title: 'Session' });
    f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
    f.store.setSetting('telegram.currentDaddy', group.id);
    const task = ['task merge', 'reset task architect'].includes(action)
      ? await f.daddy.createTask(group.id, { requirements: 'A task', requestId: 'task' })
      : undefined;
    const reader = () => f.daddy.group(group.id);
    const newerProfile = { engine: 'codex', model: 'newer-architect', effort: 'max' } as const;
    const olderProfile = { ...newerProfile, model: 'older-architect' };
    let cleanupEnabled = true;
    const cleanupStatus = () => ({ enabled: cleanupEnabled, intervalMinutes: 15, diskPercent: 80 });
    const cleanupUpdates = new Set<string>();
    const cleanup = {
      status: cleanupStatus,
      hasTelegramUpdate: (id: string) => cleanupUpdates.has(id),
      async update(patch: { enabled: boolean }, id: string) {
        cleanupEnabled = patch.enabled;
        cleanupUpdates.add(id);
        return cleanupStatus();
      },
    } as unknown as CleanupControls;
    const laterSession =
      action === 'open session'
        ? f.daddy.create({ workspaceId: f.workspace.id, title: 'Later session' }).id
        : undefined;
    const additional = action.includes('cleanup')
      ? {
          read: () => cleanupEnabled,
          first: false,
          later: true,
          edit: () => {
            cleanupEnabled = true;
          },
        }
      : action === 'reset session architect'
        ? {
            read: () => reader().architectProfile?.model,
            first: undefined,
            later: newerProfile.model,
            edit: () => f.daddy.settings(group.id, { architectProfile: newerProfile }),
          }
        : action === 'reset task architect'
          ? {
              read: () => f.store.getTask(task!.id).architectProfile?.model,
              first: undefined,
              later: newerProfile.model,
              edit: () => f.daddy.taskArchitect(group.id, task!.id, newerProfile),
            }
          : action === 'open session'
            ? {
                read: () => f.store.setting('telegram.currentDaddy'),
                first: group.id,
                later: laterSession,
                edit: () => f.store.setSetting('telegram.currentDaddy', laterSession),
              }
            : undefined;
    const change =
      additional ??
      (action === '/pause'
        ? {
            read: () => reader().daddyState,
            first: 'paused',
            later: 'active',
            edit: () => f.daddy.resume(group.id),
          }
        : action === '/resume'
          ? {
              read: () => reader().daddyState,
              first: 'active',
              later: 'paused',
              edit: () => f.daddy.pause(group.id),
            }
          : action.startsWith('/rename')
            ? {
                read: () => reader().title,
                first: 'Older title',
                later: 'Newer title',
                edit: () => f.daddy.rename(group.id, 'Newer title'),
              }
            : action.startsWith('/worker')
              ? {
                  read: () => workerSlots(f.store, reader())[0].profile?.model,
                  first: 'older',
                  later: 'newer',
                  edit: () =>
                    f.daddy.configureWorker(group.id, 1, {
                      engine: 'codex',
                      model: 'newer',
                      effort: 'max',
                    }),
                }
              : action === '/pool 2' || action === 'pool button'
                ? {
                    read: () => reader().requestedWorkerLimit,
                    first: 2,
                    later: 3,
                    edit: () => f.daddy.settings(group.id, { workerLimit: 3 }),
                  }
                : action.startsWith('/instructions')
                  ? {
                      read: () => reader().instructions?.worker?.prompt,
                      first: 'Older instruction',
                      later: 'Newer instruction',
                      edit: () =>
                        f.daddy.settings(group.id, {
                          instructions: { daddy: {}, worker: { prompt: 'Newer instruction' } },
                        }),
                    }
                  : action === 'session merge'
                    ? {
                        read: () => f.store.setting('autoMerge.session:' + group.id),
                        first: true,
                        later: false,
                        edit: () => f.daddy.settings(group.id, { autoMerge: false }),
                      }
                    : action === 'task merge'
                      ? {
                          read: () => f.store.setting('autoMerge.mode:' + task!.id),
                          first: 'on',
                          later: 'off',
                          edit: () => f.daddy.taskAutoMerge(group.id, task!.id, 'off'),
                        }
                      : {
                          read: () => f.store.setting('updates.notifications'),
                          first: false,
                          later: true,
                          edit: () => f.store.setSetting('updates.notifications', true),
                        });
    const data =
      action === 'pool button'
        ? `dad:pool:${group.id}:2`
        : action === 'session merge'
          ? `dad:sm:${group.id}:on`
          : action === 'task merge'
            ? `dad:tm:${task!.id}:on`
            : action === 'reset session architect'
              ? `dad:arch-reset:g:${group.id}`
              : action === 'reset task architect'
                ? `dad:arch-reset:t:${task!.id}`
                : action === 'open session'
                  ? `dad:open:${group.id}`
                  : action;
    const chat = { id: 7, type: 'private' },
      from = { id: 7 };
    const update: Update = action.startsWith('/')
      ? { update_id: 80, message: { message_id: 80, chat, from, text: action } }
      : {
          update_id: 80,
          callback_query: { id: 'change', data, from, message: { chat, message_id: 79 } },
        };
    const calls: { method: string; body: any }[] = [];
    let setupCard = false;
    const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, init) => {
      const method = String(url).split('/').at(-1)!;
      if (!setupCard) calls.push({ method, body: JSON.parse(String(init?.body ?? '{}')) });
      if (
        !setupCard &&
        method === 'sendMessage' &&
        calls.filter((item) => item.method === method).length === 1
      )
        return Response.json({
          ok: false,
          error_code: 429,
          description: 'Flood wait',
          parameters: { retry_after: 10 },
        });
      return Response.json({ ok: true, result: { message_id: 91 } });
    });
    const recreate = () => {
      const bot = new Telegram(f.engine, api, 'fixture_bot');
      bot.configure({
        daddy: f.daddy,
        catalogue,
        cleanup,
        updates: new UpdateMonitor(f.store, { agents: [] }),
      });
      return bot;
    };
    let bot = recreate();
    const menus: Record<string, string> = {
      'pool button': `dad:pool:${group.id}`,
      'session merge': `dad:settings:${group.id}`,
      'task merge': `dad:task:${task?.id}`,
      'reset session architect': `dad:models:${group.id}:architect`,
      'reset task architect': `dad:arch-task:${task?.id}`,
    };
    const freshButton = async (menuUpdate: number) => {
      if (!menus[action]) return data;
      setupCard = true;
      await bot.handle({
        update_id: menuUpdate,
        callback_query: {
          id: 'menu-' + menuUpdate,
          data: menus[action],
          from,
          message: { chat, message_id: menuUpdate - 1 },
        },
      });
      await api.delivery!.flush();
      setupCard = false;
      const row = f.store.db
        .prepare("SELECT id FROM bot_actions WHERE consumed=0 AND json_extract(data, '$.data')=?")
        .get(data);
      expect(row).toBeTruthy();
      return 'dad:a:' + row!.id;
    };
    try {
      if (action === '/resume') await f.daddy.pause(group.id);
      if (action === 'reset session architect')
        await f.daddy.settings(group.id, { architectProfile: olderProfile });
      if (action === 'reset task architect')
        await f.daddy.taskArchitect(group.id, task!.id, olderProfile);
      if (action === 'open session') f.store.setSetting('telegram.currentDaddy', laterSession);
      if (menus[action]) update.callback_query!.data = await freshButton(78);
      const acknowledge = vi.spyOn(api, 'acknowledgeUpdate').mockImplementationOnce(() => {
        throw new Error('ack interrupted');
      });
      await expect(bot.handle(update)).rejects.toThrow('ack interrupted');
      expect(change.read()).toEqual(change.first);
      expect(f.store.db.prepare('SELECT 1 FROM bot_receipts WHERE id=80').get() !== undefined).toBe(
        !['updates:off', 'open session'].includes(action),
      );
      await change.edit();
      expect(change.read()).toEqual(change.later);
      acknowledge.mockRestore();
      await bot.stop();
      bot = recreate();
      await bot.handle(update);
      expect(change.read()).toEqual(change.later);
      expect(f.store.db.prepare('SELECT 1 FROM bot_receipts WHERE id=80').get()).toBeTruthy();
      await api.delivery!.stop();
      const recovered = new Store(join(f.dir, 'state.sqlite'));
      try {
        const delivery = new TelegramDelivery(
          recovered,
          api,
          'fixture_bot:local',
          () => Date.now() + 11000,
        );
        await delivery.flush();
        const messages = calls.filter(({ method }) => method === 'sendMessage');
        expect(messages).toHaveLength(2);
        expect(messages[1].body).toEqual(messages[0].body);
        await delivery.stop();
      } finally {
        recovered.close();
      }
      if (additional) {
        await bot.stop();
        bot = recreate();
        await bot.handle({ ...update, update_id: 81 });
        if (!action.includes('cleanup')) {
          expect(change.read()).toEqual(change.later);
          const fresh = await freshButton(82);
          await bot.handle({
            update_id: 83,
            callback_query: {
              id: 'new-change',
              data: fresh,
              from,
              message: { chat, message_id: 82 },
            },
          });
        }
        expect(change.read()).toEqual(change.first);
      }
    } finally {
      await bot.stop();
      await f.close();
    }
  },
);

it.each([false, true])(
  'confirms the successful chat_shared once, with an earlier denial = %s',
  async (deniedFirst) => {
    const f = daddyFixture();
    f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
    f.store.setSetting('telegram.botId', 123);
    const requestId = 42;
    f.store.setSetting('telegram.workspaceRequest', {
      id: requestId,
      userId: 7,
      expiresAt: new Date(Date.now() + 600000).toISOString(),
    });
    const outgoing: any[] = [];
    let calls = 0;
    const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, init) => {
      const method = String(url).split('/').at(-1);
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (method === 'sendMessage') outgoing.push(body);
      if (method === 'getChat') calls++;
      const result =
        method === 'getChat'
          ? { type: 'supergroup', is_forum: body.chat_id === -10042, title: 'Work' }
          : method === 'getChatMember'
            ? { status: 'administrator', can_manage_topics: true }
            : { message_id: outgoing.length };
      return Response.json({ ok: true, result });
    });
    const bot = new Telegram(f.engine, api, 'fixture_bot');
    bot.configure({
      daddy: f.daddy,
      catalogue,
      updates: new UpdateMonitor(f.store, { agents: [] }),
    });
    const select = (id: number, chatId: number): Update => ({
      update_id: id,
      message: {
        message_id: id,
        chat: { id: 7, type: 'private' },
        from: { id: 7 },
        chat_shared: { request_id: requestId, chat_id: chatId },
      },
    });
    try {
      if (deniedFirst) {
        await bot.handle(select(1, -10043));
        expect(outgoing).toHaveLength(1);
        expect(outgoing[0].text).toContain('⚠️');
        expect(f.store.setting('telegram.group')).toBeUndefined();
        await bot.handle(select(1, -10043));
      }
      await bot.handle(select(2, -10042));
      await bot.handle(select(2, -10042));
      await api.delivery!.flush();
      expect(f.store.setting('telegram.group')).toMatchObject({ chatId: -10042 });
      expect(calls).toBe(deniedFirst ? 2 : 1);
      expect(outgoing).toHaveLength(deniedFirst ? 3 : 2);
      expect(outgoing.at(-2)).toMatchObject({
        text: expect.stringContaining('Work'),
        reply_markup: { remove_keyboard: true },
      });
      expect(outgoing.at(-1).reply_markup.inline_keyboard.length).toBeGreaterThan(0);
    } finally {
      await bot.stop();
      await f.close();
    }
  },
);

it.each([
  ...[
    '/instructions worker Original saved prompt',
    '/pool 2',
    '/rename Original title',
    '/worker 1 example max',
  ].flatMap((command) => [
    [command, 'before outbox', false] as const,
    [command, 'before outbox', true] as const,
  ]),
  ['/pool 2', 'cancelled outbox', false],
  ['/pool 2', 'cancelled outbox', true],
] as const)(
  'keeps the original topic for %s after %s (moved = %s)',
  async (command, phase, moved) => {
    const f = daddyFixture(true);
    const chatId = -10042;
    f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
    f.store.setSetting('telegram.group', { chatId, title: 'Work', ownerId: 7 });
    const original = f.daddy.create({ workspaceId: f.workspace.id, title: 'Original session' });
    const replacement = f.daddy.create({
      workspaceId: f.workspace.id,
      title: 'Replacement session',
    });
    await f.daddy.settings(original.id, {
      instructions: { daddy: { prompt: 'Stored coordinator instructions' }, worker: {} },
    });
    const bind = (groupId: string, threadId: number) =>
      f.store.db
        .prepare('INSERT OR REPLACE INTO telegram_topics VALUES(?,?,?)')
        .run(
          `7:${chatId}:${groupId}`,
          groupId,
          JSON.stringify({ chatId, threadId, ownerId: 7, groupId }),
        );
    bind(original.id, 17);
    bind(replacement.id, 19);
    const update: Update = {
      update_id: 65,
      message: {
        message_id: 65,
        text: command,
        message_thread_id: 17,
        chat: { id: chatId, type: 'supergroup' },
        from: { id: 7 },
      },
    };
    const calls: any[] = [];
    const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, init) => {
      if (!String(url).endsWith('/sendMessage')) return Response.json({ ok: true, result: true });
      calls.push(JSON.parse(String(init?.body ?? '{}')));
      if (phase === 'cancelled outbox' && calls.length === 1) {
        return Response.json({
          ok: false,
          error_code: 429,
          description: 'Flood wait',
          parameters: { retry_after: 10 },
        });
      }
      return Response.json({ ok: true, result: { message_id: 91 } });
    });
    const recreate = () => {
      const bot = new Telegram(f.engine, api, 'fixture_bot');
      bot.configure({
        daddy: f.daddy,
        catalogue,
        updates: new UpdateMonitor(f.store, { agents: [] }),
      });
      return bot;
    };
    const baseline = f.daddy.group(replacement.id);
    if (phase === 'cancelled outbox') vi.useFakeTimers({ toFake: ['Date'] });
    let bot = recreate();
    try {
      const acknowledge =
        phase === 'cancelled outbox'
          ? vi.spyOn(api, 'acknowledgeUpdate').mockImplementationOnce(() => {
              throw new Error('receipt interrupted');
            })
          : undefined;
      if (!acknowledge)
        f.store.db.exec(
          "CREATE TRIGGER interrupt_outbox BEFORE INSERT ON settings WHEN NEW.key GLOB 'telegram.delivery:*' BEGIN SELECT RAISE(ABORT,'outbox interrupted'); END",
        );
      await expect(bot.handle(update)).rejects.toThrow(/interrupted/);
      expect(f.store.db.prepare('SELECT 1 FROM bot_receipts WHERE id=65').get()).toBeTruthy();
      if (command.startsWith('/instructions'))
        expect(f.daddy.group(original.id).instructions?.worker.prompt).toBe(
          'Original saved prompt',
        );
      else if (command.startsWith('/pool'))
        expect(f.daddy.group(original.id).requestedWorkerLimit).toBe(2);
      else if (command.startsWith('/rename'))
        expect(f.daddy.group(original.id).title).toBe('Original title');
      else
        expect(workerSlots(f.store, f.daddy.group(original.id))[0].profile?.model).toBe('example');
      if (acknowledge) acknowledge.mockRestore();
      else f.store.db.exec('DROP TRIGGER interrupt_outbox');
      if (moved) {
        bind(original.id, 18);
        bind(replacement.id, 17);
      }
      if (phase === 'cancelled outbox') {
        vi.setSystemTime(Date.now() + 11000);
        if (moved) {
          await api.delivery!.flush();
          expect(
            f.store.db
              .prepare(
                "SELECT json_extract(value,'$.status') AS status FROM settings WHERE key GLOB 'telegram.delivery:*'",
              )
              .get()?.status,
          ).toBe('cancelled');
        }
      }
      const before = calls.length;
      await bot.stop();
      bot = recreate();
      await bot.handle(update);
      await bot.handle(update);
      await api.delivery!.flush();
      expect(f.daddy.group(replacement.id)).toEqual(baseline);
      expect(calls.slice(before)).toHaveLength(moved ? 0 : 1);
      if (!moved) {
        expect(calls.at(-1).message_thread_id).toBe(17);
        expect(calls.at(-1).text).toContain(
          command.startsWith('/instructions')
            ? 'Original saved prompt'
            : command.startsWith('/rename')
              ? 'Original title'
              : command.startsWith('/worker')
                ? 'example'
                : 'Original session',
        );
      }
    } finally {
      await bot.stop();
      await f.close();
      vi.useRealTimers();
    }
  },
);

it('delivers the review budget stop once without an owner tag, including on replay', async () => {
  const f = daddyFixture(true);
  const send = vi.fn(async (_to: any, _card: any, _unused: unknown, _options: any) => ({
    message_id: 30,
  }));
  const api = {
    send,
    call: vi.fn(async () => ({ message_thread_id: 31 })),
  } as unknown as TelegramApi;
  const bot = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'ru');
  const mentions = () =>
    send.mock.calls.filter(([, card]) =>
      card.entities?.some((e: { url?: string }) => e.url === 'tg://user?id=7'),
    );
  const notices = () =>
    send.mock.calls.filter(([, card]) => card.text?.includes('Достигнут лимит раундов ревью'));
  try {
    f.store.setSetting('telegram.pairing', { userId: 7, chatId: 7, ownerLabel: 'Owner' });
    f.store.setSetting('telegram.group', { chatId: -10042, title: 'Work', ownerId: 7 });
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const task = await f.engine.create({
      ref: {
        provider: 'demo',
        host: 'demo.local',
        repo: 'test/repo',
        number: 161,
        url: 'https://demo.local/pull/161',
      },
      requirements: 'Check recovery',
      repoPath: f.dir,
      groupId: group.id,
    });
    f.store.saveTask({ ...task, round: 15, reviewRoundLimit: 15 });
    await f.engine.review(task.id);
    // A session pause or a manual task pause is never an owner request.
    await f.daddy.pause(group.id);
    bot.replay();
    await bot.stop();
    expect(mentions()).toHaveLength(0);
    await f.daddy.resume(group.id);
    const restored = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'ru');
    try {
      restored.replay();
      restored.remindOwners();
      await vi.waitFor(() => expect(notices()).toHaveLength(1));
      expect(mentions()).toHaveLength(0);
      const [destination, card, , opts] = notices()[0];
      expect(destination).toMatchObject({ chatId: -10042, threadId: 31 });
      expect(card.text).toContain('Достигнут лимит раундов ревью');
      expect(card.text).toContain('16');
      expect(card.text).toContain('15');
      expect(card.text).not.toContain('Нужен твой ответ');
      expect(card.buttons.flat().some((b: { url?: string }) => b.url === task.ref.url)).toBe(true);
      f.store.db
        .prepare('UPDATE notifications SET at=? WHERE id=?')
        .run(new Date(0).toISOString(), opts.notificationId);
      restored.replay();
      restored.remindOwners();
    } finally {
      await restored.stop();
    }
    expect(mentions()).toHaveLength(0);
    expect(notices()).toHaveLength(1);
  } finally {
    await bot.stop();
    await f.close();
  }
});

it.each(
  [false, true].flatMap((topic) =>
    ['group', 'message', 'card'].flatMap((cut) =>
      [false, true].flatMap((legacy) => [
        { topic, cut, legacy, later: '', expired: false },
        ...(legacy && cut === 'group'
          ? [
              'workspace view before group',
              'workspace view before click',
              'workspace view after upgrade',
              'workspace view after registration cancel command',
              'workspace view after registration error cancel command then repo',
              'workspace view after registration error agent reply cancel command',
              'workspace view after registration error agent reply cancel button',
              'workspace view after registration error cancel command',
              'workspace view after registration error and reply cancel command',
              'workspace view after registration error and reply cancel button',
              'workspace view after registration error cancel button',
              'workspace view after registration replace same deadline',
              'workspace view after registration cancel button',
            ].map((later) => ({ topic, cut, legacy, later, expired: false }))
          : []),
        ...(legacy && !topic && cut === 'message'
          ? [{ topic, cut, legacy, later: 'same creation time', expired: false }]
          : []),
        ...(legacy && cut === 'card'
          ? [
              { topic, cut, legacy, later: 'after deadline', expired: false },
              { topic, cut, legacy, later: 'after deadline', expired: true },
            ]
          : []),
        ...(legacy && topic && cut !== 'group'
          ? [{ topic, cut, legacy, later: '', expired: true }]
          : []),
        ...(legacy && !topic && cut === 'group'
          ? [
              'invitation',
              'session command',
              'menu',
              'menu then new',
              'session command then new',
            ].map((later) => ({
              topic,
              cut,
              legacy,
              later,
              expired: false,
            }))
          : []),
      ]),
    ),
  ),
)(
  'recovers one created session and its first coordinator turn, cut=$cut topic=$topic legacy=$legacy later=$later expired=$expired',
  async ({ topic, cut, legacy, later, expired }) => {
    const f = daddyFixture(true);
    const restoredDir = join(f.dir, 'restored');
    const capture = () => {
      mkdirSync(restoredDir, { recursive: true });
      const snapshot = new DatabaseSync(join(f.dir, 'state.sqlite'), { readOnly: true });
      try {
        snapshot.prepare('VACUUM INTO ?').run(join(restoredDir, 'state.sqlite'));
      } finally {
        snapshot.close();
      }
    };
    const chat = topic ? { id: -10042, type: 'supergroup' } : { id: 7, type: 'private' };
    const message = (id: number, text: string): Update => ({
      update_id: id,
      message: {
        from: { id: 7 },
        chat,
        message_id: id,
        message_thread_id: topic ? 19 : undefined,
        text,
      },
    });
    const click = (id: number, data: string): Update => ({
      update_id: id,
      callback_query: {
        id: 'click-' + id,
        from: { id: 7 },
        data,
        message: { chat, message_id: id - 1, message_thread_id: topic ? 19 : undefined },
      },
    });
    let beforeUpgrade = true;
    let registrationReturn = false;
    let repoPreview = false;
    const open = (fixture: ReturnType<typeof daddyFixture>) => {
      const sent: { text?: string; buttons?: { callback_data?: string; url?: string }[][] }[] = [];
      const api = {
        send: vi.fn(async (_destination, card) => {
          sent.push(card);
          return { message_id: sent.length };
        }),
        call: vi.fn(async () => ({ message_thread_id: 44 })),
        replaceCard: async (_callback: unknown, action: () => Promise<unknown>) => action(),
      } as unknown as TelegramApi;
      if (later.startsWith('workspace view')) {
        api.delivery = new TelegramDelivery(
          fixture.store,
          {
            call: async () => ({ message_id: 50 }) as never,
          },
          'fixture_bot',
        );
        vi.mocked(api.send).mockImplementation(async (destination, card, _buttons, options) => {
          if (typeof destination !== 'number' && typeof card !== 'string')
            await api.delivery!.send(destination, card, {
              ...(!beforeUpgrade && options),
              requestedMenu:
                repoPreview ||
                (!registrationReturn &&
                  !card.buttons
                    ?.flat()
                    .some(({ callback_data }) => /^dad:repo:.*:use$/.test(callback_data ?? ''))),
            });
          sent.push(typeof card === 'string' ? { text: card } : card);
          return { message_id: sent.length };
        });
      }
      return {
        workspace: new TelegramWorkspace(fixture.daddy, api, 'fixture_bot', () => 'en'),
        sent,
        api,
      };
    };
    const { workspace, sent, api } = open(f);
    const sameCreationTime = later === 'same creation time';
    const replaceDuringRegistration = later.endsWith('replace same deadline');
    if (sameCreationTime || replaceDuringRegistration) vi.setSystemTime(new Date());
    let replacement: Update | undefined;
    try {
      f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
      if (topic)
        f.store.setSetting('telegram.group', { chatId: -10042, ownerId: 7, title: 'Topic' });
      const old = !topic
        ? f.daddy.create({ workspaceId: f.workspace.id, title: 'Old session' })
        : undefined;
      if (old) f.store.setSetting('telegram.currentDaddy', old.id);
      await workspace.handle(message(10, '/new Separate feature'));
      await workspace.handle(click(11, sent.at(-1)!.buttons![0][0].callback_data!));
      const start = click(12, sent.at(-1)!.buttons![0][0].callback_data!);
      const stopAtCut = () => {
        capture();
        throw Object.assign(new Error('Interrupted creation'), { code: 'ERR_SQLITE_ERROR' });
      };
      if (legacy) {
        const pending = 'telegram.newSession:7:' + chat.id + ':' + (topic ? 19 : 0);
        const choice =
          'telegram.repo:' + /^dad:repo:([^:]+):use$/.exec(start.callback_query!.data!)![1];
        f.store.setSetting(pending, { ...f.store.setting<object>(pending), id: undefined });
        f.store.setSetting(choice, {
          ...f.store.setting<object>(choice),
          creationId: undefined,
          creationBot: undefined,
        });
        if (later === 'workspace view before group' || later === 'workspace view before click')
          await workspace.handle(message(13, '/workspaces'));
        if (later.includes('registration')) {
          await workspace.handle(message(13, '/workspaces'));
          await workspace.handle(click(14, 'dad:add-workspace'));
          await workspace.handle(click(15, 'dad:workspace-module:github'));
          if (later.includes('registration error'))
            await workspace.handle(message(16, 'relative-path'));
          if (later.includes('and reply'))
            await api.delivery!.send(
              { chatId: chat.id, threadId: topic ? 19 : undefined },
              { text: 'Agent update', entities: [] },
            );
          if (later.includes('agent reply'))
            await api.delivery?.send(
              { chatId: chat.id, threadId: topic ? 19 : undefined },
              { text: 'Agent update', entities: [] },
            );
          if (replaceDuringRegistration) {
            registrationReturn = true;
            await workspace.handle(message(17, '/new New goal'));
            registrationReturn = false;
            await workspace.handle(click(18, sent.at(-1)!.buttons![0][0].callback_data!));
            replacement = click(19, sent.at(-1)!.buttons![0][0].callback_data!);
            f.store.setSetting(pending, { ...f.store.setting<object>(pending), id: undefined });
            const replacementKey =
              'telegram.repo:' +
              /^dad:repo:([^:]+):use$/.exec(replacement.callback_query!.data!)![1];
            f.store.setSetting(replacementKey, {
              ...f.store.setting<object>(replacementKey),
              creationId: undefined,
              creationBot: undefined,
            });
          } else if (later.includes('cancel command')) {
            registrationReturn = true;
            await workspace.handle(message(16, '/cancel'));
            registrationReturn = false;
          } else await workspace.handle(click(16, 'dad:workspaces'));
        }
        // The old writer committed the group, cleared the wizard, and wrote the first message separately.
        const group =
          later === 'workspace view before click' ||
          later === 'workspace view after upgrade' ||
          (later.includes('registration') && !later.endsWith('then repo'))
            ? undefined
            : f.daddy.create({
                workspaceId: f.workspace.id,
                requirements: 'Separate feature',
              });
        if (group && cut !== 'group') {
          f.store.setSetting(pending, null);
          if (!topic) {
            f.store.setSetting('telegram.currentDaddy', group.id);
            f.store.setSetting(
              'telegram.selectionCallback:' +
                JSON.stringify(['fixture_bot', 7, chat.id, null, 11, start.callback_query!.id]),
              true,
            );
            f.store.setSetting('telegram.selectionVersion:fixture_bot:7', 1);
          }
        }
        if (group && cut === 'card')
          f.daddy.chat(group.id, 'Separate feature', undefined, undefined, {
            channel: 'telegram',
            chatId: chat.id,
            threadId: topic ? 19 : undefined,
          });
        if (later.endsWith('then repo')) {
          vi.setSystemTime(Date.now() + 20);
          repoPreview = true;
          try {
            await workspace.handle(message(20, '/repo'));
          } finally {
            repoPreview = false;
            vi.useRealTimers();
          }
        }
        capture();
      } else {
        if (cut === 'group') {
          const create = f.daddy.create.bind(f.daddy);
          vi.spyOn(f.daddy, 'create').mockImplementationOnce((...args) => {
            create(...args);
            return stopAtCut();
          });
        } else if (cut === 'message')
          vi.spyOn(f.store, 'daddyMessage').mockImplementationOnce(stopAtCut);
        else vi.spyOn(api, 'send').mockImplementationOnce(stopAtCut);
        await expect(workspace.handle(start)).rejects.toThrow('Interrupted creation');
      }
      if (sameCreationTime || replaceDuringRegistration) vi.useRealTimers();
      beforeUpgrade = false;
      const restored = daddyFixture(true, 1, restoredDir);
      const reopened = open(restored);
      try {
        if (replacement) {
          await reopened.workspace.handle({ ...start, update_id: 30 });
          expect(restored.daddy.sessions().filter(({ id }) => id !== old?.id)).toHaveLength(0);
          await reopened.workspace.handle({ ...replacement, update_id: 31 });
          const newSessions = restored.daddy.sessions().filter(({ id }) => id !== old?.id);
          expect(newSessions).toMatchObject([{ requirements: 'New goal' }]);
          expect(restored.store.messages(newSessions[0].id)).toMatchObject([{ text: 'New goal' }]);
          expect(restored.store.daddyJobs(newSessions[0].id)).toHaveLength(1);
          return;
        }
        const previous = restored.daddy.sessions().find(({ id }) => id !== old?.id);
        let laterGroup: ReviewGroup | undefined;
        if (later === 'workspace view after upgrade')
          await reopened.workspace.handle(message(20, '/workspaces'));
        if (
          later &&
          later !== 'after deadline' &&
          !sameCreationTime &&
          !later.startsWith('workspace view')
        ) {
          laterGroup = restored.daddy.create({
            workspaceId: f.workspace.id,
            title: 'Later session',
          });
          if (later === 'invitation') {
            restored.store.setSetting('telegram.currentDaddy', null);
            await reopened.workspace.handle(message(20, '/task --no-plan -- Pick C'));
          }
          if (later.startsWith('menu')) {
            await reopened.workspace.handle(message(21, '/sessions'));
            const navigate = reopened.sent
              .at(-1)!
              .buttons!.flat()
              .find(({ callback_data }) => callback_data === 'dad:open:' + laterGroup!.id);
            await reopened.workspace.handle(click(22, navigate!.callback_data!));
          } else await reopened.workspace.handle(message(21, '/session ' + laterGroup.id));
          if (later.endsWith('then new'))
            await reopened.workspace.handle(message(23, '/new Still pending'));
        }
        if (expired || (cut === 'card' && !legacy)) {
          const call = vi.mocked(reopened.api.call).getMockImplementation()!;
          vi.spyOn(reopened.api, 'call').mockImplementation(async (method, body, signal) => {
            if (method === 'answerCallbackQuery')
              throw Object.assign(new Error('query is too old'), { telegramStatus: 400 });
            return call(method, body, signal);
          });
        }
        if (later === 'after deadline') vi.setSystemTime(new Date(Date.now() + 11 * 60000));
        try {
          await reopened.workspace.handle({ ...start, update_id: 30 });
          await reopened.workspace.handle({ ...start, update_id: 31 });
        } finally {
          if (later === 'after deadline') vi.useRealTimers();
        }
        if (later.endsWith('then new'))
          expect(restored.store.setting('telegram.newSession:7:7:0')).toMatchObject({
            text: 'Still pending',
          });
        const unprovenConfirmation = legacy && topic && cut === 'card';
        if (cut === 'card')
          expect(reopened.sent.map(({ text }) => text).join('\n')).toContain(
            unprovenConfirmation ? 'expired' : 'Separate feature',
          );
        if (topic && !unprovenConfirmation)
          expect(reopened.sent.flatMap(({ buttons }) => buttons?.flat() ?? [])).toContainEqual(
            expect.objectContaining({ url: 'https://t.me/c/42/44' }),
          );

        const sessions = restored.daddy
          .sessions()
          .filter(({ id }) => id !== old?.id && id !== laterGroup?.id);
        expect(sessions).toHaveLength(1);
        const [created] = sessions;
        expect(created.requirements).toBe('Separate feature');
        if (previous) expect(created.id).toBe(previous.id);
        if (sameCreationTime) {
          expect(created.createdAt).toBe(old!.createdAt);
          expect(restored.store.messages(old!.id)).toHaveLength(0);
          expect(restored.store.daddyJobs(old!.id)).toHaveLength(0);
        }
        expect(
          restored.store.messages(created.id).map(({ text, origin }) => [text, origin]),
        ).toEqual([
          [
            'Separate feature',
            { channel: 'telegram', chatId: chat.id, ...(topic && { threadId: 19 }) },
          ],
        ]);
        expect(restored.store.daddyJobs(created.id)).toMatchObject([{ input: 'Separate feature' }]);
        await restored.daddy.tick();
        await vi.waitFor(() => expect(restored.runtime.runSession).toHaveBeenCalledOnce());
        expect(restored.runtime.runSession.mock.calls[0]![0].prompt).toContain('Separate feature');
        if (!topic) {
          await reopened.workspace.handle(message(24, '/task --no-plan -- Following'));
          expect(
            restored.store
              .tasks(laterGroup?.id ?? created.id)
              .map(({ requirements }) => requirements),
          ).toContain('Following');
        }
      } finally {
        await reopened.workspace.stop();
        await reopened.api.delivery?.stop();
        await restored.close();
      }
    } finally {
      if (sameCreationTime || replaceDuringRegistration) vi.useRealTimers();
      await workspace.stop();
      await api.delivery?.stop();
      await f.close();
    }
  },
);

it.each(
  [false, true].flatMap((topic) =>
    [
      'same time',
      'newer time',
      'older message replay',
      'workspaces callback',
      'new button',
      'plain text',
      'legacy workspaces replay',
      'legacy workspaces first press',
      'legacy new button',
      'legacy plain text',
      'legacy expired workspaces replay',
      'legacy new button before split goal',
      'legacy plain text before split goal',
      'legacy completed plain text',
      'legacy completed plain text dd52',
      'legacy completed plain text dd52 before result',
      'legacy completed plain text dd52 before message',
      'legacy completed plain text dd52 before message after wait',
      'legacy completed plain text dd52 before message after cleanup',
      'legacy completed plain text dd52 before message after cleanup callback first',
      'legacy completed plain text dd52 before result after cleanup',
      'legacy completed plain text dd52 before result after cleanup callback first',
      'legacy completed plain text dd52 before result after wait',
      'legacy completed plain text dd52 URL slash scope before result',
      'legacy two plain goals burst offset first replay',
      'legacy two plain goals burst offset button first replay',
      'legacy two plain goals burst offset button fresh text',
      'legacy two plain goals burst offset fresh text',
      'legacy two plain goals burst delayed new response fresh text',
      'legacy two plain goals burst first replay',
      'legacy two plain goals burst notification first replay',
      'legacy two plain goals burst notification fresh text',
      'legacy completed plain text dd52 URL scope before result',
      'legacy completed plain text dd52 URL scope',
      'legacy two plain goals dd52 both choices last replay',
      'legacy two plain goals burst fresh text',
      'legacy completed plain text dd52 URL',
      'legacy completed plain text dd52 URL with dot git',
      'legacy two plain goals last replay',
      'legacy two plain goals fresh text',
      'legacy two plain goals dd52 earlier replay',
      'legacy two plain goals after one new',
      'legacy two plain goals with new button',
      'fresh workspace picker near expiry',
    ].map((scenario) => ({ topic, scenario })),
  ),
)(
  'keeps the repository button bound to its own new session request, $scenario topic=$topic',
  async ({ topic, scenario }) => {
    const f = daddyFixture(true);
    const sent: { text?: string; buttons?: { callback_data?: string }[][] }[] = [];
    const api = {
      send: vi.fn(async (_destination, card) => {
        sent.push(card);
        return { message_id: sent.length };
      }),
      call: vi.fn(async () => ({ message_thread_id: 44 })),
      replaceCard: async (_callback: unknown, action: () => Promise<unknown>) => action(),
    } as unknown as TelegramApi;
    const delivery = new TelegramDelivery(
      f.store,
      {
        call: async () => ({ message_id: 50 }) as never,
      },
      'fixture_bot',
    );
    api.delivery = delivery;
    if (scenario.startsWith('legacy completed plain text')) {
      vi.mocked(api.send).mockImplementation(async (destination, card, _buttons, options) => {
        if (
          typeof destination !== 'number' &&
          typeof card !== 'string' &&
          (options?.notificationId?.startsWith('telegram:daddy-intro:') ||
            card.buttons
              ?.flat()
              .some(
                ({ callback_data, url }) =>
                  /^dad:repo:.*:use$/.test(callback_data ?? '') ||
                  !!url?.startsWith('https://t.me/c/'),
              )) &&
          (!scenario.includes('before ') ||
            card.buttons
              ?.flat()
              .some(({ callback_data }) => /^dad:repo:.*:use$/.test(callback_data ?? '')))
        )
          await delivery.send(destination, card, options);
        sent.push(typeof card === 'string' ? {} : card);
        return { message_id: sent.length };
      });
    }
    let workspace = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
    const chat = topic ? { id: -10042, type: 'supergroup' } : { id: 7, type: 'private' };
    const meta = { chat, message_thread_id: topic ? 19 : undefined };
    const msg = (id: number, text: string): Update => ({
      update_id: id,
      message: { ...meta, from: { id: 7 }, message_id: id, text },
    });
    const cb = (id: number, data: string): Update => ({
      update_id: id,
      callback_query: {
        message: { ...meta, message_id: id - 1 },
        from: { id: 7 },
        id: String(id),
        data,
      },
    });
    const buttonFor = (prefix: string) =>
      sent
        .at(-1)
        ?.buttons?.flat()
        .find(({ callback_data }) => callback_data?.startsWith(prefix))?.callback_data;
    const started = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(started);
    try {
      f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
      if (topic)
        f.store.setSetting('telegram.group', { chatId: -10042, ownerId: 7, title: 'Topic' });
      const second = {
        ...f.workspace,
        id: randomUUID(),
        name: 'Another workspace',
        repo: 'test/another',
      };
      f.store.saveWorkspace(second);
      if (scenario === 'fresh workspace picker near expiry') {
        const firstView = msg(9, '/workspaces');
        await workspace.handle(firstView);
        const firstPick = buttonFor('dad:new:' + f.workspace.id)!;
        clock.mockReturnValue(started + 599_000);
        await workspace.handle({ ...firstView, update_id: 10 });
        expect(buttonFor('dad:new:' + f.workspace.id)).toBe(firstPick);
        await workspace.handle(msg(11, '/workspaces'));
        const freshPick = buttonFor('dad:new:' + second.id)!;
        clock.mockReturnValue(started + 601_000);
        const offered = sent.length;
        await workspace.handle(cb(12, firstPick));
        expect(
          sent.slice(offered).flatMap(({ buttons }) => buttons?.flat() ?? []),
        ).not.toContainEqual(
          expect.objectContaining({ callback_data: expect.stringMatching(/^dad:repo:.*:use$/) }),
        );
        await workspace.handle(cb(13, freshPick));
        await workspace.handle(cb(14, buttonFor('dad:repo:')!));
        expect(f.daddy.sessions()).toMatchObject([{ workspaceId: second.id }]);
        return;
      }

      if (scenario.startsWith('legacy two plain goals')) {
        const route = 'telegram.newSession:7:' + chat.id + ':' + (topic ? 19 : 0);
        const offset = scenario.includes('burst offset');
        const delayedOpening = scenario.includes('delayed new response');
        const burst = scenario.includes('burst');
        const first = msg(offset ? 13 : 10, 'Separate feature');
        const legacyNoId = scenario.includes('dd52');
        const viaBurstButton = scenario.includes('offset button');
        if (viaBurstButton) await workspace.handle(cb(9, 'dad:new'));
        else await workspace.handle(msg(burst ? (delayedOpening ? 9 : 8) : 1, '/new'));
        const opening = sent.at(-1)!;
        const openingId = f.store.setting<{ id: string }>(route)!.id;
        await workspace.handle(first);
        const picker = sent.at(-1)!;
        const oldRequest = f.store.setting<{ id: string }>(route)!.id;
        const legacyPicker = (card: typeof picker, request: string) => ({
          ...card,
          buttons: card.buttons!.map((row) =>
            row.map((button) => ({
              ...button,
              callback_data: button.callback_data?.replace(
                /^(dad:new:[a-f0-9-]{36}):.*/,
                legacyNoId ? '$1' : '$1:' + request,
              ),
            })),
          ),
        });
        // The Bot API's message IDs interleave incoming texts and outgoing cards.
        let outgoing = burst ? (delayedOpening ? 19 : 9) : 11;
        const historicalDelivery = new TelegramDelivery(
          f.store,
          {
            call: async () => ({ message_id: outgoing }) as never,
          },
          'fixture_bot',
        );
        try {
          if (burst) {
            if (viaBurstButton) {
              outgoing = 8;
              await historicalDelivery.send(
                { chatId: chat.id, threadId: meta.message_thread_id },
                {
                  text: 'Sessions',
                  entities: [],
                  buttons: [[{ text: 'New task', callback_data: 'dad:new' }]],
                },
              );
              outgoing = 9;
            }
            await historicalDelivery.send(
              { chatId: chat.id, threadId: meta.message_thread_id },
              legacyPicker(opening, openingId) as never,
              viaBurstButton ? {} : { key: 'session-creation-picker:' + openingId },
            );
            if (offset) {
              for (outgoing = 10; outgoing <= 12; outgoing++)
                await historicalDelivery.send(
                  { chatId: chat.id, threadId: meta.message_thread_id },
                  { text: 'Notification', entities: [] },
                );
            }
            outgoing = 20;
          }
          await historicalDelivery.send(
            { chatId: chat.id, threadId: meta.message_thread_id },
            legacyPicker(picker, oldRequest) as never,
          );
          if (scenario.includes('both choices'))
            await workspace.handle(cb(11, buttonFor('dad:new:' + f.workspace.id)!));
          const viaButton = scenario.endsWith('new button');
          if (viaButton) await workspace.handle(cb(12, 'dad:new'));
          const goalMessageId = burst ? (offset ? 14 : 11) : viaButton ? 14 : 12;
          const latest = msg(goalMessageId, 'New goal');
          await workspace.handle(latest);
          const pending = f.store.setting<Record<string, unknown>>(route)!;
          if (scenario.includes('notification') || offset) {
            outgoing = 21;
            await historicalDelivery.send(
              { chatId: chat.id, threadId: meta.message_thread_id },
              { text: 'Agent update', entities: [] },
            );
          }
          outgoing = burst
            ? scenario.includes('notification') || offset
              ? 22
              : 21
            : goalMessageId + 1;
          await historicalDelivery.send(
            { chatId: chat.id, threadId: meta.message_thread_id },
            legacyPicker(sent.at(-1)!, String(pending.id)) as never,
          );
          await workspace.handle(cb(16, buttonFor('dad:new:' + second.id)!));
          const confirm = buttonFor('dad:repo:')!;
          f.store.setSetting(route, {
            ...f.store.setting<object>(route),
            ...(legacyNoId && { id: undefined }),
            messageId: undefined,
            bot: undefined,
          });
          f.store.db
            .prepare(
              "DELETE FROM settings WHERE key GLOB 'telegram.newSessionInput:*:10' OR key GLOB ?",
            )
            .run('telegram.newSessionInput:*:' + goalMessageId);
          if (offset)
            f.store.db
              .prepare("DELETE FROM settings WHERE key GLOB 'telegram.newSessionInput:*:13'")
              .run();
          if (legacyNoId) {
            const key = 'telegram.repo:' + /^dad:repo:([^:]+):use$/.exec(confirm)![1];
            f.store.setSetting(key, {
              ...f.store.setting<object>(key),
              creationId: undefined,
              creationBot: undefined,
            });
          }
          let goal = 'New goal';
          if (scenario.endsWith('fresh text')) {
            goal = 'Updated goal';
            await workspace.handle(
              burst
                ? {
                    ...msg(17, goal),
                    message: { ...msg(17, goal).message!, message_id: offset ? 15 : 12 },
                  }
                : msg(17, goal),
            );
            const picker = buttonFor('dad:new:' + second.id)!;
            await workspace.handle(cb(18, confirm));
            expect(f.daddy.sessions()).toHaveLength(0);
            await workspace.handle(cb(19, picker));
            await workspace.handle(cb(20, buttonFor('dad:repo:')!));
          } else {
            await workspace.handle({
              ...(scenario.endsWith('last replay') ? latest : first),
              update_id: 17,
            });
            await workspace.handle(cb(18, confirm));
          }
          const [created] = f.daddy.sessions();
          expect(f.daddy.sessions()).toMatchObject([
            { requirements: goal, workspaceId: second.id },
          ]);
          expect(f.store.messages(created.id)).toMatchObject([{ text: goal }]);
          expect(f.store.daddyJobs(created.id)).toHaveLength(1);
          if (burst) {
            await f.daddy.tick();
            await vi.waitFor(() => expect(f.runtime.runSession).toHaveBeenCalledOnce());
            expect(f.runtime.runSession.mock.calls[0]![0].prompt).toContain(goal);
          }
        } finally {
          await historicalDelivery.stop();
        }
        return;
      }

      let secondConfirm: string;
      const snapshot = historicalCreationSettings.find(
        (entry) => entry.scenario === scenario && entry.topic === topic,
      );
      if (snapshot) {
        for (const [key, value] of Object.entries(snapshot.settings)) {
          const deadline = (offset: number) => new Date(started + offset).toISOString();
          f.store.setSetting(
            key,
            typeof value === 'string'
              ? value
              : {
                  ...value,
                  ...(value.workspace && {
                    workspace: value.workspace === 'first' ? f.workspace : second,
                  }),
                  ...(value.workspaceId && { workspaceId: second.id }),
                  expiresAt: deadline(value.expiresAt),
                  ...(value.creationExpiresAt !== undefined && {
                    creationExpiresAt: deadline(value.creationExpiresAt),
                  }),
                },
          );
        }
        await workspace.handle({ ...snapshot.old, update_id: 14 });
        secondConfirm = snapshot.secondConfirm;
      } else {
        let old: Update = msg(10, '/new Separate feature');
        const legacy = scenario.startsWith('legacy');
        const workspaces = scenario.includes('workspaces');
        const firstPress = scenario.endsWith('first press');
        if (scenario.includes('new button')) old = cb(10, 'dad:new');
        if (workspaces) {
          await workspace.handle(msg(9, '/workspaces'));
          old = cb(11, buttonFor('dad:new:' + f.workspace.id)!);
        } else if (scenario.includes('plain text')) {
          await workspace.handle(msg(9, '/new'));
          old = msg(10, 'Separate feature');
        }
        if (!firstPress) await workspace.handle(old);
        if (!workspaces) await workspace.handle(cb(11, buttonFor('dad:new:' + f.workspace.id)!));
        const firstConfirm = buttonFor('dad:repo:')!;
        if (legacy) {
          // Only /new messages had an input receipt on 3b21299b.
          f.store.db
            .prepare(
              "DELETE FROM settings WHERE key GLOB 'telegram.creationWorkspace:*' OR key GLOB 'telegram.newSessionInput:*'",
            )
            .run();
          if (workspaces) old.callback_query!.data = 'dad:new:' + f.workspace.id;
        }
        if (scenario.includes('expired')) {
          clock.mockReturnValue(started + 10 * 60000 + 1);
          await workspace.stop();
          workspace = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
          const offered = sent.length;
          await workspace.handle({ ...old, update_id: 14 });
          const confirmation = sent
            .slice(offered)
            .flatMap(({ buttons }) => buttons?.flat() ?? [])
            .find(({ callback_data }) => /^dad:repo:.*:use$/.test(callback_data ?? ''));
          if (confirmation?.callback_data)
            await workspace.handle(cb(15, confirmation.callback_data));
          expect(f.daddy.sessions()).toHaveLength(0);
          return;
        }
        if (scenario !== 'same time') clock.mockReturnValue(started + 1);
        if (scenario.startsWith('legacy completed plain text')) {
          const original = topic
            ? f.daddy.create({ workspaceId: second.id, title: 'Original' })
            : undefined;
          if (original) await workspace.handle(msg(12, '/attach ' + original.id));
          let confirmation = firstConfirm;
          if (scenario.includes(' URL')) {
            const suffix = scenario.endsWith('dot git') ? '.git' : '';
            const path = 'https://github.com/test/another' + suffix;
            await workspace.handle(
              msg(
                13,
                '/repo ' +
                  (scenario.includes('scope')
                    ? JSON.stringify({ path, scope: scenario.includes('slash') ? 'src/' : 'src' })
                    : path),
              ),
            );

            confirmation = buttonFor('dad:repo:')!;
          }
          const choiceKey = 'telegram.repo:' + /^dad:repo:([^:]+):use$/.exec(confirmation)![1];
          const choice = f.store.setting<object>(choiceKey);
          const accepted = cb(14, confirmation);
          accepted.callback_query!.message!.message_id = 50;
          await workspace.handle(accepted);
          const created = f.daddy.sessions().find(({ id }) => id !== original?.id)!;
          expect(f.store.messages(created.id).map(({ text }) => text)).toEqual([
            'Separate feature',
          ]);
          if (scenario.includes('scope')) expect(created.workspace?.scope).toBe('src');
          if (scenario.includes('before ')) {
            if (!topic) {
              const callback = accepted.callback_query!;
              f.store.setSetting(
                'telegram.selectionCallback:' +
                  JSON.stringify([
                    'fixture_bot',
                    7,
                    chat.id,
                    null,
                    callback.message!.message_id,
                    callback.id,
                  ]),
                true,
              );
            }
            if (scenario.includes('before message')) {
              f.store.db.prepare('DELETE FROM messages WHERE task_id=?').run(created.id);
              f.store.db.prepare('DELETE FROM daddy_jobs WHERE group_id=?').run(created.id);
            }
          }
          if (scenario.includes('dd52'))
            f.store.db
              .prepare("DELETE FROM settings WHERE key GLOB 'telegram.sessionCreate:*'")
              .run();
          if (scenario.includes('before '))
            f.store.setSetting(choiceKey, {
              ...choice,
              creationId: undefined,
              creationBot: undefined,
            });
          if (scenario.includes('after cleanup'))
            f.store.db.prepare('DELETE FROM settings WHERE key=?').run(choiceKey);
          const unrelated = f.daddy.create({ workspaceId: second.id, title: 'Unrelated' });
          const readHistories = vi.spyOn(f.store, 'messages');
          await workspace.stop();
          workspace = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
          if (scenario.includes('after ')) vi.setSystemTime(started + 11 * 60000);
          const retryConfirmation = () => workspace.handle({ ...accepted, update_id: 16 });
          if (scenario.endsWith('callback first')) await retryConfirmation();
          await workspace.handle({ ...old, update_id: 15 });
          if (scenario.includes('before message')) {
            if (original) {
              expect(f.store.messages(original.id)).toHaveLength(0);
              expect(f.store.daddyJobs(original.id)).toHaveLength(0);
            }
            if (!scenario.endsWith('callback first')) await retryConfirmation();
            if (topic && scenario.includes('after ')) {
              expect(f.store.messages(original!.id)).toHaveLength(0);
              expect(f.store.daddyJobs(original!.id)).toHaveLength(0);
              expect(f.store.messages(created.id)).toHaveLength(0);
              expect(f.store.daddyJobs(created.id)).toHaveLength(0);
              expect(sent.at(-1)?.text).toContain('expired');
              await f.daddy.tick();
              expect(f.runtime.runSession).not.toHaveBeenCalled();
              vi.useRealTimers();
              return;
            }
          }
          if (
            scenario.includes('after ') &&
            !scenario.endsWith('callback first') &&
            !scenario.includes('before message')
          )
            await retryConfirmation();
          expect(f.store.messages(created.id).map(({ text }) => text)).toEqual([
            'Separate feature',
          ]);
          expect(f.store.daddyJobs(created.id)).toHaveLength(1);
          if (scenario.includes('after ')) {
            const unprovenConfirmation = topic;
            expect(sent.at(-1)?.text).toContain(
              unprovenConfirmation ? 'expired' : 'Separate feature',
            );
            if (unprovenConfirmation)
              expect(
                f.store.db
                  .prepare("SELECT key FROM settings WHERE key GLOB 'telegram.sessionCreate:*'")
                  .all(),
              ).toHaveLength(0);
          }
          if (original) expect(f.store.messages(original.id)).toHaveLength(0);
          if (scenario.includes('after ')) vi.useRealTimers();
          await f.daddy.tick();
          await vi.waitFor(() => expect(f.runtime.runSession).toHaveBeenCalledOnce());
          expect(f.runtime.runSession.mock.calls[0]![0].prompt).toContain('Separate feature');
          readHistories.mockClear();
          await workspace.handle(msg(51, 'Separate feature'));
          expect(readHistories).not.toHaveBeenCalledWith(unrelated.id);
          if (original) expect(readHistories).not.toHaveBeenCalledWith(created.id);
          expect(f.store.messages(original?.id ?? created.id).at(-1)?.text).toBe(
            'Separate feature',
          );
          return;
        }
        await workspace.handle(msg(12, '/new New goal'));
        await workspace.handle(cb(13, buttonFor('dad:new:' + second.id)!));
        secondConfirm = buttonFor('dad:repo:')!;
        if (legacy) {
          await workspace.stop();
          workspace = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
          await workspace.handle({ ...old, update_id: 14 });
        } else if (
          ['older message replay', 'workspaces callback', 'new button', 'plain text'].includes(
            scenario,
          )
        )
          await workspace.handle({ ...old, update_id: 14 });
        else await workspace.handle(cb(14, firstConfirm));
      }
      expect(f.daddy.sessions()).toHaveLength(0);
      await workspace.handle(cb(15, secondConfirm));
      const sessions = f.daddy.sessions();
      expect(sessions).toMatchObject([{ title: 'New goal', workspaceId: second.id }]);
      expect(
        f.store.messages(sessions[0].id).map(({ text, origin }) => ({ text, origin })),
      ).toEqual([
        {
          text: 'New goal',
          origin: { channel: 'telegram', chatId: chat.id, ...(topic && { threadId: 19 }) },
        },
      ]);
      expect(f.store.daddyJobs(sessions[0].id)).toMatchObject([{ input: 'New goal' }]);
      await f.daddy.tick();
      await vi.waitFor(() => expect(f.runtime.runSession).toHaveBeenCalledOnce());
      expect(f.runtime.runSession.mock.calls[0]![0].prompt).toContain('New goal');
    } finally {
      if (scenario.startsWith('legacy completed plain text') && scenario.includes('after '))
        vi.useRealTimers();
      clock.mockRestore();
      await workspace.stop();
      await delivery.stop();
      await f.close();
    }
  },
);

it.each(
  [false, true].flatMap((topic) =>
    [false, true].flatMap((firstMessage) => [
      { topic, firstMessage, cleanup: false, sameTopic: false, oldCleanup: false, extra: '' },
      ...(firstMessage
        ? []
        : [
            'same deadline',
            'web',
            'unused modern scope',
            ...(topic ? [] : ['legacy private selection switched']),
          ].map((extra) => ({
            topic,
            firstMessage,
            cleanup: false,
            sameTopic: false,
            oldCleanup: false,
            extra,
          }))),
      ...(topic && firstMessage
        ? [{ topic, firstMessage, cleanup: false, sameTopic: true, oldCleanup: false, extra: '' }]
        : []),
      ...(topic
        ? [
            { topic, firstMessage, cleanup: true, sameTopic: false, oldCleanup: false, extra: '' },
            { topic, firstMessage, cleanup: true, sameTopic: false, oldCleanup: true, extra: '' },
            {
              topic,
              firstMessage,
              cleanup: true,
              sameTopic: false,
              oldCleanup: true,
              extra: 'same goal both active',
            },
            ...(!firstMessage
              ? [
                  'same goal both active URL',
                  'same goal both active URL with dot git',
                  'same goal both active URL with scope',
                  'same goal both active local slash',
                  'same goal both active local nested',
                  'same goal both active local nested explicit',
                  'same goal both active local with different scopes',
                  'same goal both active URL with slash scope',
                  'same goal both active URL after registration command',
                  'same goal both active URL after registration button',
                  'different foreign repository',
                  'same goal both active URL with different scopes',
                  'same goal both active URL with list same millisecond',
                  'same goal both active URL with list later millisecond',
                  'replaced foreign URL',
                  'cancelled foreign URL',
                ].map((extra) => ({
                  topic,
                  firstMessage,
                  cleanup: true,
                  sameTopic: false,
                  oldCleanup: true,
                  extra,
                }))
              : []),
          ]
        : []),
    ]),
  ),
)(
  'keeps an abandoned legacy wizard from recovering a session in another request, topic=$topic first message=$firstMessage cleanup=$cleanup same topic=$sameTopic old cleanup=$oldCleanup extra=$extra',
  async ({ topic, firstMessage, cleanup, sameTopic, oldCleanup, extra }) => {
    const f = daddyFixture(true);
    const sent: { buttons?: { callback_data?: string }[][] }[] = [];
    const api = {
      send: vi.fn(async (_destination, card) => {
        sent.push(card);
        return { message_id: sent.length };
      }),
      call: vi.fn(async () => ({ message_thread_id: 44 })),
      replaceCard: async (_callback: unknown, action: () => Promise<unknown>) => action(),
    } as unknown as TelegramApi;
    const delivery = new TelegramDelivery(
      f.store,
      {
        call: async () => ({ message_id: 50 }) as never,
      },
      'fixture_bot',
      () => Date.now(),
    );
    api.delivery = delivery;
    let readOnlyWorkspaceView = false;
    let registrationCancellation = false;
    if (sameTopic || oldCleanup || extra) {
      vi.mocked(api.send).mockImplementation(async (destination, card) => {
        if (
          (typeof destination !== 'number' &&
            typeof card !== 'string' &&
            card.buttons
              ?.flat()
              .some(({ callback_data }) =>
                /^dad:(?:new(?::|$)|repo:.*:use$|workspaces$)/.test(callback_data ?? ''),
              )) ||
          (typeof card !== 'string' && card.text.startsWith('⚠️'))
        )
          await delivery.send(destination as { chatId: number; threadId?: number }, card as never, {
            requestedMenu:
              readOnlyWorkspaceView ||
              (!registrationCancellation &&
                (extra.endsWith('button') ||
                  (!oldCleanup &&
                    (typeof card === 'string' ? undefined : card.buttons)
                      ?.flat()
                      .some(({ callback_data }) => callback_data === 'dad:new')))),
          });
        sent.push(typeof card === 'string' ? {} : card);
        return { message_id: sent.length };
      });
    }
    const open = () => new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
    let workspace = open();
    const chat = topic ? { id: -10042, type: 'supergroup' } : { id: 7, type: 'private' };
    const msg = (id: number, thread: number, text: string): Update => ({
      update_id: id,
      message: {
        chat,
        from: { id: 7 },
        message_id: id,
        message_thread_id: topic ? thread : undefined,
        text,
      },
    });
    const cb = (id: number, thread: number, data: string): Update => ({
      update_id: id,
      callback_query: {
        message: { chat, message_thread_id: topic ? thread : undefined },
        from: { id: 7 },
        id: String(id),
        data,
      },
    });
    async function legacyWizard(thread: number, id: number, goal: string, remote?: string) {
      await workspace.handle(msg(id, thread, '/new ' + goal));
      await workspace.handle(cb(id + 1, thread, sent.at(-1)!.buttons![0][0].callback_data!));
      if (remote)
        await workspace.handle(
          msg(
            id + 2,
            thread,
            '/repo ' +
              (extra.includes('scope') || extra.includes('nested explicit')
                ? JSON.stringify({
                    path: remote,
                    scope: extra.includes('different scopes') && thread === 20 ? 'docs' : 'src',
                  })
                : remote),
          ),
        );
      const data = sent.at(-1)!.buttons![0][0].callback_data!;
      const choice = 'telegram.repo:' + /^dad:repo:([^:]+):use$/.exec(data)![1];
      f.store.setSetting(choice, {
        ...f.store.setting<object>(choice),
        creationId: undefined,
        creationBot: undefined,
      });
      if (extra) {
        const route = 'telegram.newSession:7:' + chat.id + ':' + (topic ? thread : 0);
        f.store.setSetting(route, { ...f.store.setting<object>(route), id: undefined });
      }
      return data;
    }
    try {
      f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
      if (topic)
        f.store.setSetting('telegram.group', { chatId: chat.id, ownerId: 7, title: 'Topic' });
      const started = Date.now();
      if (extra === 'legacy private selection switched') {
        const original = await legacyWizard(19, 10, 'Separate feature');
        const key = 'telegram.repo:' + /^dad:repo:([^:]+):use$/.exec(original)![1];
        const accepted = cb(12, 19, original);
        accepted.callback_query!.message!.message_id = 50;
        const separate = f.daddy.create({
          workspaceId: f.workspace.id,
          requirements: 'Separate feature',
        });
        f.store.setSetting('telegram.newSession:7:7:0', null);
        f.store.setSetting('telegram.currentDaddy', separate.id);
        f.store.setSetting(
          'telegram.selectionCallback:' +
            JSON.stringify(['fixture_bot', 7, 7, null, 50, accepted.callback_query!.id]),
          true,
        );
        const other = f.daddy.create({
          workspaceId: f.workspace.id,
          requirements: 'Other feature',
        });
        await workspace.handle(msg(13, 19, '/session ' + other.id));
        f.store.db.prepare('DELETE FROM settings WHERE key=?').run(key);
        await workspace.handle({ ...accepted, update_id: 14 });
        expect(f.store.messages(other.id)).toHaveLength(0);
        expect(f.store.daddyJobs(other.id)).toHaveLength(0);
        expect(f.store.messages(separate.id)).toHaveLength(0);
        expect(f.store.setting('telegram.currentDaddy')).toBe(other.id);
        expect(
          f.store.db
            .prepare(
              "SELECT count(*) AS count FROM settings WHERE key GLOB 'telegram.sessionCreate:*'",
            )
            .get()?.count,
        ).toBe(0);
        await f.daddy.tick();
        expect(f.runtime.runSession).not.toHaveBeenCalled();
        await workspace.handle(msg(15, 19, '/task --no-plan -- Following'));
        expect(f.store.tasks(other.id).map(({ requirements }) => requirements)).toContain(
          'Following',
        );
        return;
      }
      if (extra === 'unused modern scope') {
        await workspace.handle(msg(10, 19, '/new Separate feature'));
        await workspace.handle(cb(11, 19, sent.at(-1)!.buttons![0][0].callback_data!));
        const repo = (id: number, scope: string) =>
          workspace.handle(
            msg(id, 19, '/repo ' + JSON.stringify({ path: 'https://github.com/test/same', scope })),
          );
        await repo(12, 'docs');
        const docs = sent.at(-1)!.buttons![0][0].callback_data!;
        await repo(13, 'src');
        await workspace.handle(cb(14, 19, sent.at(-1)!.buttons![0][0].callback_data!));
        const [created] = f.daddy.sessions();
        expect(created.workspace?.scope).toBe('src');
        const docsId = /^dad:repo:([^:]+):use$/.exec(docs)![1];
        f.store.db.prepare('DELETE FROM settings WHERE key=?').run('telegram.repo:' + docsId);
        const unused = cb(15, 19, docs);
        unused.callback_query!.message!.message_id = 50;
        await workspace.handle(unused);
        expect(f.daddy.sessions().map(({ id }) => id)).toEqual([created.id]);
        expect(f.store.messages(created.id)).toHaveLength(1);
        expect(f.store.daddyJobs(created.id)).toHaveLength(1);
        expect(
          f.store.db
            .prepare(
              "SELECT 1 FROM settings WHERE key GLOB 'telegram.sessionCreate:*' AND key LIKE ?",
            )
            .get('%' + docsId + '%'),
        ).toBeUndefined();
        return;
      }
      if (
        extra.startsWith('same goal both active') ||
        extra === 'cancelled foreign URL' ||
        extra === 'replaced foreign URL' ||
        extra === 'different foreign repository'
      ) {
        const localPath = extra.includes(' local ') ? join(f.dir, 'local-git') : undefined;
        if (localPath) {
          mkdirSync(join(localPath, 'src'), { recursive: true });
          mkdirSync(join(localPath, 'docs'), { recursive: true });
          execFileSync('git', ['init', '--quiet', localPath]);
          execFileSync('git', [
            '-C',
            localPath,
            'remote',
            'add',
            'origin',
            'https://github.com/test/local',
          ]);
        }
        const remote = localPath
          ? extra.endsWith('nested')
            ? localPath + '/src/'
            : localPath + '/'
          : extra.includes('URL') || extra === 'different foreign repository'
            ? 'https://github.com/test/same' +
              (extra.endsWith('dot git') ||
              extra.includes('after registration') ||
              extra.startsWith('cancelled') ||
              extra.includes('with list') ||
              extra.startsWith('replaced')
                ? '.git'
                : '')
            : undefined;
        const cancelled = extra.startsWith('cancelled') || extra.startsWith('replaced');
        const differentScopes = extra.includes('different scopes');
        const differentRepository = extra === 'different foreign repository';
        vi.setSystemTime(started);
        await legacyWizard(
          20,
          10,
          cancelled ? 'Other' : 'Independent',
          differentRepository ? 'https://github.com/test/other.git' : remote,
        );
        if (extra.includes('after registration')) {
          readOnlyWorkspaceView = true;
          await workspace.handle(msg(13, 20, '/workspaces'));
          readOnlyWorkspaceView = false;
          await workspace.handle(cb(14, 20, 'dad:add-workspace'));
          await workspace.handle(cb(15, 20, 'dad:workspace-module:github'));
          await workspace.handle(msg(16, 20, 'relative-path'));
          registrationCancellation = extra.endsWith('command');
          if (registrationCancellation) await workspace.handle(msg(17, 20, '/cancel'));
          else await workspace.handle(cb(17, 20, 'dad:workspaces'));
          registrationCancellation = false;
        }
        if (cancelled)
          await workspace.handle(
            msg(13, 20, extra.startsWith('replaced') ? '/new Replacement' : '/sessions'),
          );
        vi.setSystemTime(started + 60_000);
        const local = await legacyWizard(19, 15, 'Independent', remote);
        vi.setSystemTime(started + 120_000);
        const selected = remote
          ? await f.daddy.workspaces.selection(f.workspace, {
              path: remote,
              scope:
                extra.includes('scope') || extra.includes('nested explicit') ? 'src' : undefined,
            })
          : undefined;
        const group = f.daddy.create({
          workspaceId: f.workspace.id,
          workspace: selected,
          requirements: 'Independent',
        });
        f.store.setSetting('telegram.newSession:7:-10042:20', null);
        if (extra.includes('with list')) {
          if (extra.includes('later millisecond')) vi.setSystemTime(started + 120_001);
          await workspace.handle(msg(21, 20, '/sessions'));
        }
        if (firstMessage)
          f.daddy.chat(group.id, 'Independent', undefined, undefined, {
            channel: 'telegram',
            chatId: chat.id,
            threadId: 20,
          });
        vi.setSystemTime(started + (extra.includes('slash') ? 120_001 : 600_001));
        if (!differentScopes && !differentRepository && !extra.includes('slash') && !localPath)
          f.store.db
            .prepare(
              "DELETE FROM settings WHERE key GLOB 'telegram.repo:*' AND json_extract(value,'$.destination.threadId')=20",
            )
            .run();
        await workspace.handle(cb(18, 19, local));
        if (cancelled || differentScopes || differentRepository) {
          expect(f.daddy.sessions().map(({ id }) => id)).toEqual([group.id]);
          expect(f.store.messages(group.id)).toMatchObject([
            { text: 'Independent', origin: { channel: 'telegram', chatId: chat.id, threadId: 19 } },
          ]);
          expect(f.store.daddyJobs(group.id)).toHaveLength(1);
          return;
        }
        expect(f.store.messages(group.id).map(({ origin }) => origin?.threadId)).toEqual(
          firstMessage ? [20] : [],
        );
        expect(f.store.daddyJobs(group.id)).toHaveLength(firstMessage ? 1 : 0);
        const [created] = f.daddy.sessions().filter(({ id }) => id !== group.id);
        expect(f.daddy.sessions()).toHaveLength(2);
        expect(f.store.messages(created.id)).toMatchObject([
          { text: 'Independent', origin: { channel: 'telegram', chatId: chat.id, threadId: 19 } },
        ]);
        expect(f.store.daddyJobs(created.id)).toHaveLength(1);
        if (localPath) {
          await f.daddy.tick();
          await vi.waitFor(() => expect(f.runtime.runSession).toHaveBeenCalledOnce());
          expect(f.runtime.runSession.mock.calls[0]![0].prompt).toContain('Independent');
        }
        return;
      }
      if (cleanup) vi.setSystemTime(started + 60_000);
      if (extra) vi.setSystemTime(started);
      const first = await legacyWizard(19, 10, extra === 'web' ? '' : 'Separate feature');
      if (extra === 'web') {
        const app = Fastify();
        registerDaddy(app, f.daddy);
        try {
          const response = await app.inject({
            method: 'POST',
            url: '/api/daddy/sessions',
            payload: { workspaceId: f.workspace.id, title: 'Independent web' },
          });
          expect(response.statusCode).toBe(201);
          const id = (response.json().group ?? response.json()).id;
          expect(f.daddy.sessions().map((group) => group.id)).toEqual([id]);
          await workspace.handle(cb(14, 19, first));
          expect(f.daddy.sessions().map((group) => group.id)).toEqual([id]);
          expect(f.store.messages(id)).toHaveLength(0);
          expect(f.store.daddyJobs(id)).toHaveLength(0);
          expect(
            f.store.db
              .prepare(
                "SELECT count(*) AS count FROM settings WHERE key GLOB 'telegram.sessionCreate:*'",
              )
              .get()?.count,
          ).toBe(0);
        } finally {
          await app.close();
        }
        return;
      }
      if (extra === 'same deadline') {
        const second = await legacyWizard(19, 13, 'Independent');
        await workspace.handle(cb(15, 19, first));
        expect(f.daddy.sessions()).toHaveLength(0);
        await workspace.handle(cb(16, 19, second));
        expect(f.daddy.sessions()).toMatchObject([{ requirements: 'Independent' }]);
        return;
      }
      await workspace.handle(msg(12, 19, oldCleanup ? '/start daddy' : '/sessions'));
      if (cleanup) vi.setSystemTime(started);
      const laterTopic = sameTopic ? 19 : 20;
      const later = await legacyWizard(laterTopic, 13, 'Independent');
      if (cleanup) vi.setSystemTime(started + 120_000);
      if (!topic || sameTopic) {
        // The independent request can have closed its own wizard before the old card is pressed.
        f.store.setSetting('telegram.repo:' + /^dad:repo:([^:]+):use$/.exec(later)![1], null);
      }
      const group = f.daddy.create({ workspaceId: f.workspace.id, requirements: 'Independent' });
      f.store.setSetting(
        topic ? 'telegram.newSession:7:-10042:' + laterTopic : 'telegram.newSession:7:7:0',
        null,
      );
      if (firstMessage)
        f.daddy.chat(group.id, 'Independent', undefined, undefined, {
          channel: 'telegram',
          chatId: chat.id,
          threadId: topic ? laterTopic : undefined,
        });
      await workspace.stop();
      workspace = open();
      if (cleanup) {
        vi.setSystemTime(started + 10 * 60000 + 1);
        if (oldCleanup)
          f.store.db
            .prepare('DELETE FROM settings WHERE key=?')
            .run('telegram.repo:' + /^dad:repo:([^:]+):use$/.exec(later)![1]);
        await workspace.handle(msg(15, 21, '/workspaces'));
        await workspace.handle(cb(16, 21, sent.at(-1)!.buttons![0][0].callback_data!));
      }
      await workspace.handle(cb(17, 19, first));
      expect(f.daddy.sessions().map(({ id }) => id)).toEqual([group.id]);
      expect(f.store.messages(group.id).map(({ origin }) => origin?.threadId)).toEqual(
        firstMessage ? [topic ? laterTopic : undefined] : [],
      );
      expect(f.store.daddyJobs(group.id)).toHaveLength(firstMessage ? 1 : 0);
      expect(
        f.store.db
          .prepare(
            "SELECT count(*) AS count FROM settings WHERE key GLOB 'telegram.sessionCreate:*'",
          )
          .get()?.count,
      ).toBe(0);
    } finally {
      if (cleanup || extra) vi.useRealTimers();
      await workspace.stop();
      await delivery.stop();
      await f.close();
    }
  },
);

it.each(
  [false, true].flatMap((topic) =>
    [false, true].flatMap((chooseWorkspace) =>
      [false, true].map((expired) => ({ topic, chooseWorkspace, expired })),
    ),
  ),
)(
  'redelivers a committed creation step, workspace=$chooseWorkspace topic=$topic expired=$expired',
  async ({ topic, chooseWorkspace, expired }) => {
    const f = daddyFixture(true);
    const sent: { buttons?: { callback_data?: string }[][] }[] = [];
    const api = {
      send: vi.fn(async (_destination, card) => {
        sent.push(card);
        return { message_id: sent.length };
      }),
      call: vi.fn(async () => ({ message_thread_id: 44 })),
      replaceCard: async (_callback: unknown, action: () => Promise<unknown>) => action(),
    } as unknown as TelegramApi;
    const open = () => new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
    let workspace = open();
    const chat = topic ? { id: -10042, type: 'supergroup' } : { id: 7, type: 'private' };
    const meta = { chat, message_thread_id: topic ? 19 : undefined };
    const click = (id: number, data: string): Update => ({
      update_id: id,
      callback_query: {
        id: 'step-' + id,
        message: { ...meta, message_id: id - 1 },
        from: { id: 7 },
        data,
      },
    });
    try {
      f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
      if (topic)
        f.store.setSetting('telegram.group', { chatId: chat.id, ownerId: 7, title: 'Topic' });
      await workspace.handle({
        update_id: 10,
        message: { ...meta, from: { id: 7 }, message_id: 10, text: '/workspaces' },
      });
      const step = click(
        11,
        chooseWorkspace ? sent.at(-1)!.buttons![0][0].callback_data! : 'dad:new',
      );
      vi.mocked(api.send).mockRejectedValueOnce(
        Object.assign(new Error('Interrupted delivery'), { code: 'ERR_SQLITE_ERROR' }),
      );
      await expect(workspace.handle(step)).rejects.toThrow('Interrupted delivery');
      await workspace.stop();
      workspace = open();
      if (expired)
        vi.mocked(api.call).mockImplementation(async (method) => {
          if (method === 'answerCallbackQuery')
            throw Object.assign(new Error('query is too old'), { telegramStatus: 400 });
          return { message_thread_id: 44 } as never;
        });
      await workspace.handle({ ...step, update_id: 12 });
      expect(sent.at(-1)!.buttons![0][0].callback_data).toMatch(
        chooseWorkspace ? /^dad:repo:.*:use$/ : /^dad:new:/,
      );
      expect(f.daddy.sessions()).toHaveLength(0);
      const card = sent.at(-1);
      if (expired) {
        await workspace.handle(click(13, card!.buttons![0][0].callback_data!));
        expect(f.daddy.sessions()).toHaveLength(0);
        expect(sent.at(-1)?.buttons).toBeUndefined();
      } else {
        if (!chooseWorkspace)
          await workspace.handle(click(13, card!.buttons![0][0].callback_data!));
        await workspace.handle(click(14, sent.at(-1)!.buttons![0][0].callback_data!));
        expect(f.daddy.sessions()).toMatchObject([{ workspaceId: f.workspace.id }]);
      }
    } finally {
      await workspace.stop();
      await f.close();
    }
  },
);

it.each(
  (['private', 'topic'] as const).flatMap((where) =>
    (['none', 'before', 'after'] as const).map((answer) => ({ where, answer })),
  ),
)(
  'mentions a new question on an acknowledged final ($where, answer=$answer)',
  async ({ where, answer }) => {
    const f = daddyFixture(true);
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    f.store.saveGroup({ ...group, daddyState: 'needs_input' });
    f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7, ownerLabel: 'Owner' });
    f.store.setSetting('notifications.telegram', { enabled: true, mode: 'all' });
    if (where === 'topic') {
      f.store.setSetting('telegram.group', { chatId: -10042, ownerId: 7 });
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
    }
    const calls: { method: string; body: Record<string, any>; id: number }[] = [];
    let messageId = 100;
    const api = new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, init) => {
      const method = String(url).split('/').at(-1)!;
      const body = JSON.parse(String(init?.body));
      const id = method === 'sendMessage' ? ++messageId : body.message_id;
      calls.push({ method, body, id });
      return Response.json({
        ok: true,
        result: method === 'sendMessage' ? { message_id: id } : true,
      });
    });
    let bot = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
    api.delivery = new TelegramDelivery(f.store, api, 'fixture_bot:local');
    const notify = async () => {
      bot.onEvent(f.store.events(group.id).at(-1)!);
      await bot['pending'];
      await api.delivery!.flush();
    };
    try {
      const final = f.store.finishDaddyReply(group.id, 'Which branch?', 'turn');
      await notify();
      const original = calls.find(
        ({ method, body }) => method === 'sendMessage' && body.text.endsWith('Which branch?'),
      );
      expect(original).toBeDefined();
      if (answer === 'before') f.store.daddyMessage(group.id, 'user', 'Earlier input');
      const question = f.store.finishDaddyReply(group.id, 'Which branch?', 'turn', true);
      expect(question.id).toBe(final.id);
      if (answer === 'after') f.store.daddyMessage(group.id, 'user', 'Here is the answer');
      else await notify();

      await bot.stop();
      await api.delivery.stop();
      api.delivery = new TelegramDelivery(f.store, api, 'fixture_bot:local');
      bot = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
      bot.replay();
      await bot['pending'];
      await api.delivery.flush();
      expect(
        calls.filter(
          ({ method, body }) => method === 'sendMessage' && body.text.endsWith('Which branch?'),
        ),
      ).toEqual([original]);
      const mentions = calls.filter(
        ({ method, body }) =>
          method === 'sendMessage' &&
          body.entities?.some(({ url }: { url?: string }) => url === 'tg://user?id=7'),
      );
      expect(mentions).toHaveLength(answer === 'after' ? 0 : 1);
      if (answer !== 'after')
        expect(mentions[0].body.reply_parameters?.message_id).toBe(original!.id);
    } finally {
      await bot.stop();
      await api.delivery.stop();
      await f.close();
    }
  },
);
