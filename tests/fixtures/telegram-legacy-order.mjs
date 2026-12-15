// Offline reproduction: node --import tsx tests/fixtures/telegram-legacy-order.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const release = '4a9d338a1d6f9a533e54063cdd10e5c195374f21';
const menuWriter = '6462dafb21a884abf1cb8ba2a4327dd59a4fed47';
const root = new URL('../../', import.meta.url);
const git = (...args) => execFileSync('git', args, { cwd: fileURLToPath(root), encoding: 'utf8' });
const suffix = '?telegram-released=';
const replayRevision = process.env.DADDYLOOP_LEGACY_REPLAY_HEAD;
const recoveryWriters = [
  'bed65a75f1a129dd18177b92b9bcb7ff7845bc20',
  '01869811d5014e44fcc26fd6407af7e7a83cf07c',
];
const clockWriter = 'd4929577f4b949c411ca215221ee13423953661f';
const preFinalized = 'b49a43260276b48e31e1798b3253cd3b98232f30';
const revisions = [
  ...new Set([
    release,
    menuWriter,
    clockWriter,
    preFinalized,
    ...recoveryWriters,
    ...(replayRevision ? [replayRevision] : []),
  ]),
];
const sources = new Map(
  revisions.map((revision) => [
    revision,
    new Set(git('ls-tree', '-r', '--name-only', revision, 'src').trim().split('\n')),
  ]),
);
const pinned = (path, revision = release) => new URL(path, root).href + suffix + revision;
const hook = registerHooks({
  resolve(specifier, context, next) {
    const revision = context.parentURL?.split(suffix)[1];
    if (revision && specifier.startsWith('.')) {
      const url = new URL(specifier, context.parentURL);
      const path = url.href.slice(root.href.length);
      const source = [path, path.replace(/\.js$/, '.ts'), path.replace(/\.js$/, '.tsx')].find(
        (candidate) => sources.get(revision)?.has(candidate),
      );
      if (source) return { url: pinned(source, revision), shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    const [filename, revision] = url.split(suffix);
    if (!sources.has(revision)) return next(url, context);
    const path = filename.slice(root.href.length);
    const source = git('show', revision + ':' + path);
    return {
      format: 'module',
      shortCircuit: true,
      source: stripTypeScriptTypes(source, { mode: 'transform', sourceUrl: url }),
    };
  },
});
const { Store } = await import(pinned('src/core/store.ts'));
const { Telegram, TelegramApi } = await import(pinned('src/integrations/telegram.ts'));
const { Engine } = await import(pinned('src/core/engine.ts'));
const { InstructionPresets } = await import(pinned('src/core/instruction-presets.ts'));
const { setLocale } = await import(pinned('src/core/preferences.ts'));
const { Daddy } = await import(pinned('src/core/daddy.ts'));
const { AppError } = await import(pinned('src/core/types.ts'));
const group = '1b951e45-19d6-4890-93f7-7e5d90962624';
const secondGroup = 'a6c192a2-19d6-4890-93f7-7e5d90962624';
const taskId = '9f8677ba-776e-4a81-ba88-364099269ea4';
const sessionActions = {
  pool: ['/pool 2', 'daddy.settings'],
  'pool button': ['dad:pool:' + group + ':2', 'daddy.settings'],
  pause: ['/pause', 'daddy.paused'],
  'pause button': ['dad:pause:' + group, 'daddy.paused'],
  resume: ['/resume', 'daddy.resumed'],
  'resume button': ['dad:resume:' + group, 'daddy.resumed'],
  instructions: ['/instructions worker Recovered instructions', 'daddy.settings'],
  preset: ['/preset Legacy preset', 'daddy.settings'],
  'session merge': ['dad:sm:' + group + ':on', 'daddy.settings'],
  'task merge': ['dad:tm:' + taskId + ':on', 'automerge.setting'],
};
const views = {
  pool: ['/pool', (daddy) => daddy.settings(group, { workerLimit: 2 })],
  instructions: [
    '/instructions',
    (daddy) =>
      daddy.settings(group, {
        instructions: { daddy: {}, worker: { prompt: 'Recovered instructions' } },
      }),
  ],
  'session merge': ['dad:settings:' + group, (daddy) => daddy.settings(group, { autoMerge: true })],
  'task merge': ['dad:task:' + taskId, (daddy) => daddy.taskAutoMerge(group, taskId, 'on')],
  pause: [
    'dad:open:' + group,
    async (daddy) => {
      await daddy.resume(group);
      await daddy.pause(group);
    },
  ],
  resume: [
    'dad:open:' + group,
    async (daddy) => {
      await daddy.pause(group);
      await daddy.resume(group);
    },
  ],
  language: ['language:show', (_daddy, store) => setLocale(store, 'ru')],
};
const at = 1_750_000_000_000;
const NativeDate = Date;
let clock = at;

function snapshot(path) {
  // Open a fresh connection after the released writer has closed its WAL.
  const old = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = old
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all();
    return Object.fromEntries(
      tables.map(({ name }) => [
        name,
        old
          .prepare('SELECT rowid AS slot,* FROM "' + name + '" ORDER BY rowid')
          .all()
          .map((row) => {
            if (name !== 'settings' || !row.key.startsWith('telegram.delivery:')) return row;
            const delivery = JSON.parse(row.value);
            // This is all the normalization: the release generates a random
            // record ID and, for a keyless menu, a random hashed storage key.
            delivery.id = '<random delivery UUID>';
            if (!delivery.options.key) row.key = 'telegram.delivery:<random menu hash>';
            return { ...row, value: delivery };
          }),
      ]),
    );
  } finally {
    old.close();
  }
}

async function run(path, menuFirst, gap = 0, scenario = 'status', options = {}) {
  const {
    privateChat = false,
    extraSession = false,
    browse,
    web = false,
    anchored = false,
    attempted = false,
    languageAlreadySelected = false,
    recordedState = false,
    oldCard = false,
    extraConfirmation = false,
    competitor,
    finish,
    nextTurn,
    promote,
    extraMenu = false,
    menuBetweenTurns = false,
    poolSize = 2,
    crossCommand,
    delayedConfirmation = false,
    splitRoute = false,
    resetState,
    changedInstructions = false,
    renamedView,
    beforeFirstReply,
    repeatedWebChange = true,
    middleMenu,
  } = options;
  const mixedSettings = scenario === 'mixed settings';
  const kind = mixedSettings
    ? 'instructions'
    : scenario.replace(/^(?:two|mixed) (rename|worker)$/, '$1');
  clock = at;
  const writer =
    options.writer === menuWriter
      ? await import(pinned('src/integrations/telegram.ts', menuWriter))
      : { Telegram, TelegramApi };
  const writerStore =
    options.writer === menuWriter
      ? (await import(pinned('src/core/store.ts', menuWriter))).Store
      : Store;
  const store = new writerStore(path);
  const sent = [];
  try {
    const topic = { chatId: -10042, threadId: 17, ownerId: 7, groupId: group, title: 'Session' };
    store.saveGroup({ id: group, title: topic.title, orchestrated: true });
    store.setSetting('telegram.pairing', {
      chatId: 7,
      userId: 7,
      ownerLabel: options.ownerLabel ?? 'Owner',
    });
    if (!privateChat)
      store.setSetting('telegram.group', { chatId: topic.chatId, ownerId: topic.ownerId });
    if (privateChat) store.setSetting('telegram.currentDaddy', group);
    if (extraSession)
      store.saveGroup({
        id: secondGroup,
        title: 'Idle',
        orchestrated: true,
      });
    store.setSetting('notifications.telegram', { enabled: true, mode: 'all' });
    store.db
      .prepare('INSERT INTO telegram_topics VALUES(?,?,?)')
      .run('7:-10042:' + group, group, JSON.stringify(topic));
    if (competitor)
      store.db
        .prepare('INSERT INTO telegram_topics VALUES(?,?,?)')
        .run(
          '7:-10042:' + secondGroup,
          secondGroup,
          JSON.stringify({ ...topic, threadId: 18, groupId: secondGroup }),
        );
    let nextMessageId = 100;
    let delayCallbackAck = 0;
    const api = new writer.TelegramApi(
      '123456:abcdefghijklmnopqrstuvwxyz123456',
      async (url, init) => {
        const method = new URL(url).pathname.split('/').at(-1);
        const body = JSON.parse(init.body);
        if (method === 'answerCallbackQuery') {
          clock += delayCallbackAck;
          delayCallbackAck = 0;
        }
        if (['answerCallbackQuery', 'editForumTopic'].includes(method))
          return Response.json({ ok: true, result: true });
        assert.ok(['sendMessage', 'editMessageText'].includes(method));
        sent.push({ chat: body.chat_id, text: body.text });
        const limited =
          (body.text === 'Other chat triggers 429' &&
            (!options.drain || sent.filter(({ text }) => text === body.text).length === 1)) ||
          (attempted && sent.length === 2) ||
          (scenario === 'third' && body.text.endsWith('Reply C')) ||
          (scenario.endsWith('delayed') && sent.length === 1);
        if (limited)
          return Response.json({
            ok: false,
            error_code: 429,
            description: 'Flood wait',
            parameters: { retry_after: 10 },
          });
        return Response.json({
          ok: true,
          result: { message_id: options.drain ? ++nextMessageId : 101 },
        });
      },
    );
    const bot = new writer.Telegram({ store }, api, 'offline_fixture');
    // The task path writes through the released Engine without starting workers
    // or asking a repository provider to describe a working copy.
    const needsEngine =
      !!options.history ||
      !!crossCommand ||
      !!beforeFirstReply ||
      !!renamedView ||
      ['task', 'worker'].includes(kind) ||
      kind in sessionActions;
    const WriterEngine =
      options.writer === menuWriter
        ? (await import(pinned('src/core/engine.ts', menuWriter))).Engine
        : Engine;
    const WriterDaddy =
      options.writer === menuWriter
        ? (await import(pinned('src/core/daddy.ts', menuWriter))).Daddy
        : Daddy;
    const engine = needsEngine
      ? new WriterEngine(store, () => {
          throw new Error('Offline fixture');
        })
      : { store };
    if (needsEngine)
      store.saveGroup({
        ...store.getGroup(group),
        generation: 1,
        daddyState: (browse ? browse === 'pause' : kind.startsWith('resume')) ? 'paused' : 'active',
        workspace: { name: 'Fixture', provider: 'github' },
        workerLimit: 1,
        daddy: engine.defaultAgents().daddy,
        ...(browse === 'pool' && { requestedWorkerLimit: 2 }),
      });
    const createTask = (_groupId, input) =>
      engine.createTicket({
        id: taskId,
        groupId: group,
        groupGeneration: 1,
        createdByAction: input.requestId,
        repoPath: directory,
        repository: { baseHead: 'a'.repeat(40) },
        startImplementation: input.startImplementation ?? true,
        ref: {
          kind: 'ticket',
          provider: 'github',
          host: 'github.com',
          repo: 'fixture/offline',
          number: 0,
        },
        source: {
          kind: 'local',
          title: input.requirements,
          body: input.requirements,
          url: 'https://github.com/fixture/offline',
        },
      });
    const daddy = Object.assign(Object.create(WriterDaddy.prototype), {
      engine,
      group: (id = group) => store.getGroup(id),
      createTask,
      catalogue: { validate: async () => {} },
      workspaces: { modules: () => [], list: () => [] },
      running: new Map(),
      maintenance: new Map(),
      ...(!needsEngine && { board: (id = group) => ({ group: store.getGroup(id) }) }),
    });
    if (kind === 'preset')
      new InstructionPresets(store).save({
        name: 'Legacy preset',
        instructions: { daddy: {}, worker: { prompt: 'Recovered preset' } },
      });
    if (kind === 'task merge')
      createTask(group, { requestId: 'fixture-task', requirements: 'Task to merge' });
    if (browse === 'instructions') {
      store.saveGroup({
        ...store.getGroup(group),
        instructions: { daddy: {}, worker: { prompt: 'Recovered instructions' } },
      });
    }
    if (browse === 'session merge') store.setSetting('autoMerge.session:' + group, true);
    if (browse === 'task merge') store.setSetting('autoMerge.mode:' + taskId, 'on');
    if (browse === 'language' || languageAlreadySelected)
      store.setSetting('preferences', { locale: 'ru', version: 0 });
    if (competitor && needsEngine)
      store.saveGroup({ ...store.getGroup(group), id: secondGroup, title: 'Idle' });
    if (recordedState) {
      clock -= 1;
      if (kind === 'pool') await daddy.settings(group, { workerLimit: 1 });
      if (kind === 'session merge') await daddy.settings(group, { autoMerge: false });
      if (kind === 'task merge') daddy.taskAutoMerge(group, taskId, 'off');
      if (kind === 'language') setLocale(store, 'en');
      clock += 1;
    }
    if (splitRoute || scenario.startsWith('mixed '))
      store.setSetting('telegram.currentDaddy', group);
    bot.configure({
      daddy,
      usage: {
        read: async () => ({ agents: [] }),
        prepare: async () => ({ id: group, title: 'Fixture account', availableCount: 1 }),
      },
    });
    const notify = async (event) => {
      bot.workspace.onEvent(event);
      await bot.workspace.pending;
    };
    const reply = async (
      id,
      text,
      phase,
      runId = 'turn',
      needsReply = false,
      defer = false,
      session = group,
    ) => {
      store.db.prepare('INSERT INTO messages VALUES(?,?,?)').run(
        id,
        session,
        JSON.stringify({
          id,
          taskId: session,
          text,
          phase,
          sender: 'agent',
          runId: runId ?? undefined,
          ...(needsReply && { needsReply }),
          at: new Date().toISOString(),
        }),
      );
      const event = store.event(session, 'daddy.message', { messageId: id }, runId ?? undefined);
      if (!defer) await notify(event);
      return event;
    };
    const beforeNextSend = (callback) => {
      const send = api.send.bind(api);
      api.send = async (...args) => {
        api.send = send;
        await callback();
        return send(...args);
      };
    };
    let nextUpdate = 17;
    let lastRepositoryButton;
    const menu = async (
      privateChat = false,
      action = kind,
      thread = topic.threadId,
      receiptTiming,
    ) => {
      if (action === 'limitsUnavailable') bot.configure({ daddy });
      if (action === 'arcadiaPicker')
        daddy.workspaces.get = (id) => ({
          id,
          name: 'Fixture Arcadia',
          repoPath: '/fixture',
          vcs: 'arcadia',
          copyMode: 'session',
        });
      if (action === 'repoPicker') {
        daddy.workspaces.selection = async (workspace) => workspace;
        const board = daddy.board.bind(daddy);
        daddy.board = (...args) => ({
          ...board(...args),
          workspace: { name: 'Fixture', repoPath: '/fixture' },
        });
      }
      const chat = privateChat
        ? { id: 7, type: 'private' }
        : { id: topic.chatId, type: 'supergroup' };
      const from = { id: 7, first_name: 'Owner' };
      const update_id = nextUpdate++;
      const message = {
        message_id: update_id - 2,
        chat,
        message_thread_id: privateChat ? undefined : thread,
      };
      const commands = {
        continue: 'Please continue',
        rename: '/rename Recovered title',
        help: '/help',
        helpTask: '/help task',
        helpUnknown: '/help nonexistent-command',
        sessions: '/sessions',
        presets: '/presets',
        repoDefault: '/repo default',
        modules: '/modules',
        workspaces: '/workspaces',
        new: '/new',
        groupHelp: '/group',
        renameHelp: '/rename',
        taskHelp: '/task',
        limits: '/limits',
        limitsUnavailable: '/limits',
        repoUse:
          'dad:repo:' +
          (store.db
            .prepare(
              "SELECT key FROM settings WHERE key GLOB 'telegram.repo:*' AND value!='null' ORDER BY rowid LIMIT 1",
            )
            .get()
            ?.key.slice('telegram.repo:'.length) ?? '') +
          ':use',
        resetPreview: 'dad:limits:prepare',
        repoPicker: '/repo',
        arcadiaPicker: 'dad:new:' + secondGroup,
        languageView: 'language:show',
        languageEn: 'language:en',
        languageRu: 'language:ru',
        sessionMergeOff: 'dad:sm:' + group + ':off',
        taskMergeOff: 'dad:tm:' + taskId + ':off',
        taskMergeInherit: 'dad:tm:' + taskId + ':inherit',
        workerHelp: '/worker',
        cleanupHelp: '/cleanup',
        updatesHelp: '/updates',
        notifications: privateChat ? '/notifications' : 'notifications:show',
        worker: '/worker 1 example max',
        forcedWorker: '/worker 1 example max --force',
        taskDetails: '/task DADDY-' + taskId.slice(0, 8),
        task: '/task Legacy task',
        'text language': '/language ru',
        pool: '/pool ' + poolSize,
        queueList: '/queue',
        workerList: '/workers',
        instructionList: '/instructions',
        board: 'dad:open:' + group,
        settings: 'dad:settings:' + group,
        instructionsClear: '/instructions worker --clear',
      };
      let command =
        action === 'browse'
          ? views[browse ?? kind][0]
          : (commands[action] ??
            (action.startsWith('continue-') ? commands.continue : undefined) ??
            sessionActions[action]?.[0] ??
            '/status');
      if (action === 'repoCopies') {
        command = store.db
          .prepare(
            `SELECT b.value->>'callback_data' AS callback FROM settings s,
          json_each(s.value,'$.content.buttons') r,json_each(r.value) b
          WHERE s.key GLOB 'telegram.delivery:*' AND b.value->>'callback_data' GLOB 'dad:repo:*:copies'
          ORDER BY s.rowid DESC LIMIT 1`,
          )
          .get()?.callback;
        assert.ok(command);
      }
      if (action === 'repoUse') lastRepositoryButton = command;
      if (action === 'repoRepeat') {
        assert.ok(lastRepositoryButton);
        command = lastRepositoryButton;
      }
      const data =
        action === 'photo'
          ? undefined
          : action === kind && (scenario === 'language' || scenario === 'two languages')
            ? 'language:ru'
            : !action.startsWith('continue') && !command.startsWith('/')
              ? command
              : undefined;
      const reaction = api.delivery.enqueueReaction;
      if (action === 'continue-late')
        api.delivery.enqueueReaction = function (...args) {
          const result = reaction.apply(this, args);
          clock++;
          return result;
        };
      if (action === 'continue-unacknowledged')
        store.db.exec(`CREATE TEMP TRIGGER interrupt_receipt BEFORE INSERT ON bot_receipts
          WHEN NEW.id=${update_id}
          BEGIN SELECT RAISE(ABORT, 'Interrupted writing Telegram receipt'); END`);
      const prepare = store.db.prepare;
      if (receiptTiming === 'late' || receiptTiming === 'interrupted') {
        store.db.prepare = function (sql) {
          if (/INSERT.*INTO bot_receipts/i.test(sql)) {
            if (receiptTiming === 'interrupted')
              throw new Error('Interrupted writing Telegram receipt');
            clock++;
          }
          return prepare.call(this, sql);
        };
      }
      const handling = bot.handle(
        data
          ? {
              update_id,
              callback_query: { id: 'button-' + update_id, data, from, message },
            }
          : {
              update_id,
              message: {
                ...message,
                from,
                ...(action === 'photo' ? { photo: [{ file_id: 'photo' }] } : { text: command }),
              },
            },
      );
      try {
        if (action === 'continue-unacknowledged' || receiptTiming === 'interrupted') {
          await assert.rejects(handling, /Interrupted writing Telegram receipt/);
          return;
        }
        await handling;
      } finally {
        if (receiptTiming) store.db.prepare = prepare;
        if (action === 'continue-late') api.delivery.enqueueReaction = reaction;
        if (action === 'continue-unacknowledged') store.db.exec('DROP TRIGGER interrupt_receipt');
      }
      // Same persisted cursor write as the released getUpdates loop.
      store.transaction(() => {
        store.setSetting('telegram.offset', nextUpdate);
        store.setSetting('telegram.offsetAt', Date.now());
      });
    };
    if (options.prepare) await options.prepare(daddy, store, createTask);
    if (renamedView) daddy.rename(group, 'Old name');
    if (beforeFirstReply) {
      // Pause between applying the command and enqueueing the confirmation.
      const send = api.send.bind(api);
      if (beforeFirstReply === 'after A') {
        await reply('A', 'Reply A', 'progress');
        clock++;
        await api.send(7, 'Other chat triggers 429', undefined, { key: 'flood' });
        await menu(privateChat);
      } else {
        api.send = async (...args) => {
          api.send = send;
          clock++;
          await reply('A', 'Reply A', 'progress');
          clock++;
          await send(7, 'Other chat triggers 429', undefined, { key: 'flood' });
          return send(...args);
        };
        await menu(privateChat);
      }
    } else {
      await reply('A', 'Reply A', 'progress');
      clock += 1;
    }
    if (scenario === 'third') {
      await reply('B', 'Reply B', 'progress');
      await reply('C', 'Reply C', 'final');
      await menu();
      assert.equal(sent.length, 3);
    } else if (scenario.startsWith('duplicate')) {
      if (scenario.endsWith('acknowledged'))
        await api.send(7, 'Other chat triggers 429', undefined, { key: 'flood' });
      await reply('B', 'Reply A', 'progress');
      if (!scenario.includes('tail')) await reply('C', 'Reply C', 'final');
      assert.equal(sent.length, scenario.endsWith('acknowledged') ? 2 : 1);
    } else {
      if (!attempted && !beforeFirstReply)
        await api.send(7, 'Other chat triggers 429', undefined, { key: 'flood' });
      const mixedRoutes = scenario.startsWith('mixed ') && !mixedSettings;
      const twoCards = mixedRoutes || mixedSettings || scenario.startsWith('two ');
      if (options.history) {
        await options.history({
          daddy,
          store,
          createTask,
          beforeNextSend,
          delayCallback: (ms) => {
            delayCallbackAck = ms;
          },
          afterNextTopic: (callback) => {
            const ensure = bot.workspace.ensureTopic.bind(bot.workspace);
            bot.workspace.ensureTopic = async (...args) => {
              bot.workspace.ensureTopic = ensure;
              const topic = await ensure(...args);
              callback();
              return topic;
            };
          },
          reply,
          menu: (action, inPrivate = privateChat, receiptTiming) =>
            menu(inPrivate, action, topic.threadId, receiptTiming),
          notify,
          promote: async (defer = false, needsReply = true) => {
            const message = store.finishDaddyReply(group, 'Reply C', 'next', needsReply);
            assert.equal(message.id, 'C');
            const event = store.events(group).at(-1);
            if (!defer) await notify(event);
            return event;
          },
          ownerReply: async (throughChat = false) => {
            if (throughChat) {
              daddy.resources = () => ({ ok: true });
              daddy.chat(group, 'Web reply');
            } else store.daddyMessage(group, 'user', 'Web reply');
            await notify(store.events(group).findLast(({ type }) => type === 'daddy.message'));
          },
          drain: () => api.delivery.flush(),
          claimChat: (kind = 'chat') => store.claim((job) => job.kind === kind),
          tick: (delta) => {
            clock += delta;
          },
          taskChat: (role) => engine.chat(taskId, role, 'Continue'),
          taskQuestion: async (question = 'Which fixture?', enqueue = true, runId) => {
            const job = runId
              ? store.jobs(taskId).find(({ id }) => id === runId)
              : store.jobs(taskId).at(-1);
            assert.ok(job);
            if (job.status === 'running')
              store.saveJob({ ...job, status: 'completed', finishedAt: new Date().toISOString() });
            await engine.completeJob(job, {
              status: 'needs_input',
              summary: question,
              question,
              checkedHead: store.getTask(taskId).revision.head,
            });
            const event = store.events(taskId).findLast(({ type }) => type === 'task.state');
            assert.equal(event.data.state, 'needs_input');
            if (enqueue) await notify(event);
            return event;
          },
          implementTask: () => engine.implement(taskId),
          pauseTask: () => engine.action(taskId, 'pause'),
          resumeTask: () => engine.action(taskId, 'resume'),
          advance: () => {
            clock++;
          },
        });
      } else if (middleMenu) {
        await reply('B', 'Reply B', 'final');
        if (middleMenu === 'before C') await menu(privateChat);
        await reply('C', 'Reply C', 'progress', 'next');
        if (middleMenu === 'after C') await menu(privateChat);
        await reply('D', 'Reply D', 'final', 'next');
      } else if (renamedView) {
        if (!menuFirst) await reply('B', 'Reply B', 'final');
        daddy.rename(group, 'Recovered title');
        await menu(privateChat, renamedView);
        if (menuFirst) await reply('B', 'Reply B', 'final');
      } else if (resetState) {
        await views[kind][1](daddy, store);
        await menu(privateChat, 'browse');
        clock += gap;
        if (kind === 'pool') await daddy.settings(group, { workerLimit: 1 });
        if (kind === 'pause') await daddy.resume(group);
        if (kind === 'resume') await daddy.pause(group);
        if (kind === 'session merge') await daddy.settings(group, { autoMerge: false });
        if (kind === 'task merge') daddy.taskAutoMerge(group, taskId, 'off');
        if (kind === 'language') setLocale(store, 'en');
        clock++;
        await reply('B', 'Reply B', 'final');
        await menu(privateChat);
      } else if (changedInstructions) {
        await menu(privateChat, 'browse');
        await views.instructions[1](daddy, store);
        clock++;
        if (menuFirst) await menu(privateChat, 'browse');
        await reply('B', 'Reply B', 'final');
        if (!menuFirst) await menu(privateChat, 'browse');
        await views.instructions[1](daddy, store);
      } else if (beforeFirstReply) {
        await menu(privateChat, 'task');
        await reply('B', 'Reply B', 'final');
        if (repeatedWebChange) {
          if (kind === 'rename') daddy.rename(group, 'Recovered title');
          else
            await daddy.configureWorker(group, 1, {
              engine: 'codex',
              model: 'example',
              effort: 'max',
            });
        }
        await menu(privateChat, crossCommand);
      } else if (nextTurn) {
        if (nextTurn !== 'last') await reply('C', 'Reply C', 'progress', 'next');
        if (menuBetweenTurns) await menu(privateChat);
        await reply('B', 'Reply B', promote ? 'progress' : 'final');
        if (promote) {
          assert.equal(store.finishDaddyReply(group, 'Reply B', 'turn').id, 'B');
          await notify(store.events(group).at(-1));
        }
        clock += gap;
        if (nextTurn === 'last') await reply('C', 'Reply C', 'progress', 'next');
        if (nextTurn === 'overlap') await reply('D', 'Reply D', 'final', 'next');
        if (extraMenu && !menuBetweenTurns) await menu(privateChat);
      } else if (crossCommand) {
        const web = async () => {
          if (kind === 'rename') daddy.rename(group, 'Recovered title');
          if (kind === 'worker')
            await daddy.configureWorker(group, 1, {
              engine: 'codex',
              model: 'example',
              effort: 'max',
            });
          if (kind === 'preset') await daddy.settings(group, {});
          if (kind === 'text language') setLocale(store, 'ru');
          if (kind === 'pool') await daddy.settings(group, { workerLimit: 2 });
        };
        if (delayedConfirmation) {
          // Advance the clock after the handler writes its event, at Bot API enqueue.
          const send = api.send.bind(api);
          api.send = (...args) => {
            api.send = send;
            clock++;
            return send(...args);
          };
          await menu(privateChat);
          await menu(privateChat || splitRoute, crossCommand);
          await reply('B', 'Reply B', 'final');
          await web();
        } else {
          await web();
          await menu(privateChat || splitRoute, crossCommand);
          await reply('B', 'Reply B', 'final');
          await menu(privateChat);
        }
      } else if (finish) {
        const runId = finish === 'next run' ? 'next' : 'turn';
        await reply('B', 'Reply B', 'progress', runId);
        clock++;
        await menu(privateChat);
        clock++;
        const result = store.finishDaddyReply(
          group,
          finish === 'new reply' ? 'Reply C' : 'Reply B',
          runId,
        );
        assert.equal(result.id === 'B', finish !== 'new reply');
        await notify(store.events(group).at(-1));
      } else if (extraConfirmation === 'straddling') {
        daddy.rename(group, 'Recovered title');
        await reply('B', 'Reply B', 'final');
        await menu(privateChat);
      } else if (extraConfirmation) {
        if (!menuFirst) await reply('B', 'Reply B', 'final');
        await menu(privateChat);
        if (kind === 'rename') daddy.rename(group, 'Recovered title');
        if (kind === 'worker')
          await daddy.configureWorker(group, 1, {
            engine: 'codex',
            model: 'example',
            effort: 'max',
          });
        if (kind === 'preset')
          await daddy.settings(group, { instructions: store.getGroup(group).instructions });
        if (kind === 'text language') setLocale(store, 'ru');
        if (menuFirst) await reply('B', 'Reply B', 'final');
      } else if (competitor) {
        if (competitor === 'first') await menu(false, kind, 18);
        await menu(true);
        await reply('B', 'Reply B', 'final');
        await menu();
        if (competitor === 'last') await menu(false, kind, 18);
      } else if (oldCard) {
        await menu(privateChat, 'browse');
        clock += gap;
        await reply('B', 'Reply B', 'final');
        await menu(privateChat);
      } else if (browse) {
        if (menuFirst) await menu(privateChat, 'browse');
        if (anchored) await menu(privateChat, 'rename');
        await reply('B', 'Reply B', 'final');
        if (!menuFirst) await menu(privateChat, 'browse');
        if (web) await views[browse][1](daddy, store);
      } else {
        if (menuFirst || twoCards) {
          await menu(
            privateChat || (mixedRoutes && menuFirst),
            mixedSettings && !menuFirst ? 'pool' : kind,
          );
          clock += gap;
        }
        await reply('B', 'Reply B', 'final');
        if (twoCards || !menuFirst) {
          clock += gap;
          if (anchored) await menu(privateChat, 'rename');
          await menu(
            privateChat || (mixedRoutes && !menuFirst),
            mixedSettings && menuFirst ? 'pool' : kind,
          );
        }
      }
      if (attempted) assert.equal(sent.length, 2);
      else if (!options.drain)
        assert.deepEqual(sent, [
          { chat: privateChat ? 7 : topic.chatId, text: '👨‍💻 [daddy]\n\nReply A' },
          { chat: 7, text: 'Other chat triggers 429' },
        ]);
    }
    await bot.stop();
  } finally {
    store.close();
  }
  return snapshot(path);
}

function sentLabel(body) {
  const buttons = body.reply_markup?.inline_keyboard?.flat() ?? [];
  const has = (callback) => buttons.some(({ callback_data }) => callback_data === callback);
  const selected = (callback) =>
    buttons.some(({ text, callback_data }) => callback_data === callback && text.startsWith('✓ '));
  const reply = /Reply ([ABCD])$/.exec(body.text)?.[1];
  if (reply) return reply;
  if (body.text.endsWith('Web reply')) return 'owner';
  if (body.text.endsWith('Which fixture?')) return 'question';
  if (/Working copy settings|Настройки рабочих копий/.test(body.text.split('\n', 1)[0]))
    return 'repo copies';
  if (/This selection expired|Срок выбора истёк/.test(body.text)) return 'expired repo';
  if (body.text.includes('Legacy task')) return '/task';
  if (/^(Session renamed|Сессия переименована):/.test(body.text)) return '/rename';
  if (body.text.includes('example')) return '/worker';
  if (body.text === 'Язык изменён.') return '/language';
  if (has('language:ru')) return selected('language:ru') ? 'language:ru' : 'language:en';
  if (selected('dad:pool:' + group + ':2')) return 'pool';
  for (const size of [1, 3, 4, 6, 8])
    if (selected('dad:pool:' + group + ':' + size)) return 'pool:' + size;
  const poolTarget = body.text.match(/(?:^|\n)(?:Pool|Пул): [1-8] → ([1-8])\./)?.[1];
  if (poolTarget) return 'pool:' + poolTarget;
  if (has('dad:resume:' + group)) return 'pause';
  if (has('dad:pause:' + group)) return 'resume';
  if (!buttons.length && /^(Instructions for this session|Инструкции этой сессии)/.test(body.text))
    return body.text.includes('Recovered instructions') ? 'instructions' : 'instructions:old';
  if (body.text.includes('Recovered preset')) return 'preset';
  if (has('dad:sm:' + group + ':off')) return 'session merge';
  if (has('dad:sm:' + group + ':on')) return 'session merge:off';
  if (selected('dad:tm:' + taskId + ':on')) return 'task merge';
  if (has('dad:tm:' + taskId + ':on')) return 'task merge:old';
  return '/status';
}

async function replay(
  path,
  acknowledgedReply,
  includePrivate = false,
  captureTitle = false,
  inspect,
) {
  const reader = inspect?.reader ?? replayRevision;
  const { Store: CurrentStore } = await import(
    reader ? pinned('src/core/store.ts', reader) : '../../src/core/store.ts'
  );
  const { TelegramDelivery } = await import(
    reader
      ? pinned('src/integrations/telegram-delivery.ts', reader)
      : '../../src/integrations/telegram-delivery.ts'
  );
  const actions = [];
  const makeDelivery = (store) =>
    new TelegramDelivery(
      store,
      {
        async call(method, body) {
          inspect?.beforeCall?.(method, body);
          if (
            method === 'sendMessage' &&
            (body.chat_id === -10042 ||
              (includePrivate && body.chat_id === 7 && body.text !== 'Other chat triggers 429'))
          )
            actions.push(
              (body.chat_id === 7 ? 'private ' : body.message_thread_id === 18 ? '18 ' : '') +
                (captureTitle && body.text.split('\n').includes('Recovered title')
                  ? 'title card'
                  : sentLabel(body)),
            );
          const id = inspect?.nextMessageId?.() ?? 102 + actions.length;
          inspect?.onCall?.(method, body, id);
          return { message_id: id };
        },
      },
      'offline_fixture:local',
      () => clock,
    );
  if (inspect?.reopen) {
    for (let i = 0; i < 2; i++) {
      const current = new CurrentStore(path);
      await makeDelivery(current).stop();
      current.close();
    }
  }
  const store = new CurrentStore(path);
  const delivery = makeDelivery(store);
  let workspace;
  inspect?.initialize?.(store);
  if (inspect?.replay) {
    const { TelegramWorkspace } = await import(
      reader
        ? pinned('src/integrations/telegram-workspace.ts', reader)
        : '../../src/integrations/telegram-workspace.ts'
    );
    workspace = new TelegramWorkspace(
      {
        engine: { store },
        group: (id) => store.getGroup(id),
        sessions: () => store.groups(),
        board: (id) => ({ group: store.getGroup(id), tasks: [] }),
      },
      {
        delivery,
        call: async () => ({ first_name: 'Owner' }),
        send: (destination, content, _format, options) =>
          delivery.send(
            typeof destination === 'number' ? { chatId: destination } : destination,
            content,
            options,
          ),
      },
      'offline_fixture',
      () => 'en',
    );
  }
  const replayHistory = async () => {
    if (inspect?.startup) {
      delivery.start();
      workspace?.start();
    } else if (!inspect?.skipHistory) workspace?.replay();
    await workspace?.pending;
  };
  try {
    if (inspect?.startup) {
      clock += 10_001;
      await replayHistory();
      await delivery.flush();
      if (inspect.advanceAfterStart) {
        assert.deepEqual(actions, []);
        clock += inspect.advanceAfterStart;
        await delivery.flush();
      }
    } else if (inspect?.afterDeadline) clock += 10_001;
    else {
      await replayHistory();
      await delivery.flush();
      assert.deepEqual(actions, []);
      clock += 10_000;
    }
    if (!inspect?.startup) await delivery.flush();
    if (!inspect?.startup && inspect?.afterDeadline) {
      await replayHistory();
      await delivery.flush();
    }
    await inspect?.afterDrain?.(store, workspace, delivery);
    if (inspect?.reminder) {
      clock += 31 * 60_000;
      const start = performance.now();
      const nextTurn = new Promise((resolve) =>
        setImmediate(() => resolve(performance.now() - start)),
      );
      workspace.remindOwners();
      const elapsed = performance.now() - start;
      inspect?.onReminderScan?.(elapsed);
      if (inspect?.onReminderTurn) inspect.onReminderTurn(await nextTurn);
      await workspace.pending;
      await delivery.flush();
    }
    if (acknowledgedReply) {
      const receipt = store.db
        .prepare(
          `SELECT value FROM settings WHERE key GLOB 'telegram.delivery:*'
        AND json_extract(value,'$.options.key')=?`,
        )
        .get('dialog:' + acknowledgedReply);
      assert.equal(JSON.parse(receipt.value).messages[0].id, 101);
    }
    return actions;
  } finally {
    await workspace?.stop();
    await delivery.stop();
    store.close();
  }
}

const directory = mkdtempSync(join(tmpdir(), 'telegram-release-order-'));
try {
  globalThis.Date = class extends NativeDate {
    constructor(...args) {
      super(...(args.length ? args : [clock]));
    }
    static now() {
      return clock;
    }
  };
  // Rebuild using the released writers, then assert the observable delivery after restart.
  for (const privateChat of [false, true]) {
    const history = async (name, setup, expected, prepare) => {
      const path = join(directory, name + '-' + (privateChat ? 'dm' : 'topic') + '.sqlite');
      const state = await run(path, false, 0, 'recorded history', {
        privateChat,
        history: setup,
        prepare,
      });
      assert.deepEqual(
        await replay(path, 'A', true),
        expected.map((value) => (privateChat ? 'private ' + value : value)),
        name,
      );
      return state;
    };
    for (const menuFirst of [true, false]) {
      const expected = menuFirst ? ['/status', 'B'] : ['B', '/status'];
      await history(
        'visible-import-' + menuFirst,
        async ({ reply, menu, createTask }) => {
          if (!menuFirst) await reply('B', 'Reply B', 'final');
          await createTask(group, {
            requirements: 'Visible imported task',
            requestId: 'web-import',
          });
          await menu('queueList');
          if (menuFirst) await reply('B', 'Reply B', 'final');
        },
        expected,
      );
      await history(
        'visible-worker-' + menuFirst,
        async ({ reply, menu, daddy, advance }) => {
          await daddy.configureWorker(group, 1, {
            engine: 'codex',
            model: 'first-selection',
            effort: 'medium',
          });
          advance();
          if (!menuFirst) await reply('B', 'Reply B', 'final');
          await daddy.configureWorker(group, 1, {
            engine: 'codex',
            model: 'next-selection',
            effort: 'max',
          });
          await menu('workerList');
          if (menuFirst) await reply('B', 'Reply B', 'final');
        },
        expected,
      );
      await history(
        'visible-language-' + menuFirst,
        async ({ reply, menu, store, advance }) => {
          setLocale(store, 'en');
          advance();
          if (!menuFirst) await reply('B', 'Reply B', 'final');
          setLocale(store, 'ru');
          await menu('status');
          if (menuFirst) await reply('B', 'Reply B', 'final');
        },
        expected,
      );
      await history(
        'instruction-anchor-' + menuFirst,
        async ({ reply, menu, daddy, advance }) => {
          await daddy.settings(group, {
            instructions: { daddy: {}, worker: { prompt: 'Earlier value' } },
          });
          await menu('task');
          await menu('instructionList');
          advance();
          if (!menuFirst) await reply('B', 'Reply B', 'final');
          await menu('instructions');
          if (menuFirst) await reply('B', 'Reply B', 'final');
        },
        [
          '/task',
          'instructions:old',
          ...(menuFirst ? ['instructions', 'B'] : ['B', 'instructions']),
        ],
      );
      await history(
        'prior-web-rename-' + menuFirst,
        async ({ reply, menu, advance }) => {
          await menu('status');
          advance();
          if (!menuFirst) await reply('B', 'Reply B', 'final');
          await menu('rename');
          if (menuFirst) await reply('B', 'Reply B', 'final');
        },
        ['/status', ...(menuFirst ? ['/rename', 'B'] : ['B', '/rename'])],
        (daddy) => {
          daddy.rename(group, 'Recovered title');
          daddy.rename(group, 'Session');
        },
      );
    }
    for (const [menuKind, title] of [
      ['workerList', 'Workers'],
      ['queueList', 'Task queue'],
    ]) {
      const pair = [];
      for (const menuFirst of [true, false])
        pair.push(
          await history(
            'heading-' + menuKind + '-' + menuFirst,
            async ({ reply, menu, daddy, store, advance }) => {
              setLocale(store, 'en');
              daddy.rename(group, 'Session');
              advance();
              if (!menuFirst) await reply('B', 'Reply B', 'final');
              await menu(menuKind);
              if (menuFirst) await reply('B', 'Reply B', 'final');
              daddy.rename(group, title);
            },
            ['/status', 'B'],
          ),
        );
      assert.deepEqual(pair[0], pair[1]);
    }
    for (const [name, runId, question] of [
      ['owner question', 'next', true],
      ['standalone', null, false],
    ]) {
      await history(
        name,
        async ({ reply, menu }) => {
          await reply('B', 'Reply B', 'final');
          await reply('C', 'Reply C', 'final', runId, question);
          await menu('status');
        },
        ['B', 'C', '/status'],
      );
    }
  }
  // The same old writer and the same consumer are used on both revisions.
  const selected = process.env.DADDYLOOP_LEGACY_ORDER_CASE;
  const matches = (id, name) => !selected || selected === id || selected === id + ' ' + name;
  if (matches('4922667302', 'settled-turn-history')) {
    const failures = [];
    let checked = 0;
    for (const privateChat of [false, true])
      for (const aStatus of ['queued', 'superseded'])
        for (const bStatus of ['queued', 'superseded'])
          for (const restart of ['normal', 'after migration', 'after first send', 'after 429']) {
            const name = ['settled-turn-history', privateChat, aStatus, bStatus, restart].join('-');
            const path = join(directory, name);
            const finals = [];
            const state = await run(path, false, 0, 'recorded history', {
              privateChat,
              drain: true,
              async history({ store, notify, tick, drain }) {
                for (const [label, status] of [
                  ['B', aStatus],
                  ['C', bStatus],
                ]) {
                  const runId = 'settled-' + label;
                  const message = store.daddyMessage(
                    group,
                    'agent',
                    'Reply ' + label,
                    runId,
                    undefined,
                    { phase: 'progress' },
                  );
                  await notify(store.events(group).at(-1));
                  tick(1);
                  const final = store.finishDaddyReply(group, 'Confirmed ' + label, runId);
                  finals.push(final.id);
                  await notify(store.events(group).at(-1));
                  // Recreate the two durable notification states observed in
                  // the installation, with confirmed final deliveries.
                  store.db
                    .prepare('UPDATE notifications SET status=? WHERE id LIKE ?')
                    .run(status, '%:' + message.id + ':progress');
                }
                tick(10_001);
                await drain();
                if (restart === 'after 429')
                  store.setSetting('telegram.deliveryLimit:offline_fixture:local', clock + 20_000);
              },
            });
            const receipts = finals.map((id) => {
              const row = state.settings.find(({ value }) =>
                value?.options?.notificationId?.endsWith(id + ':final'),
              );
              assert.equal(row.value.status, 'sent', name);
              return row.value.messages;
            });
            const actual = [];
            const record = (method, body, id) => {
              if (method === 'sendMessage' && /(Reply|Confirmed) [BC]$/.test(body.text))
                actual.push({ body, id });
            };
            const verify = (store) => {
              finals.forEach((id, index) => {
                const row = store.db
                  .prepare(
                    "SELECT value FROM settings WHERE key GLOB 'telegram.delivery:*' AND json_extract(value,'$.options.key')=?",
                  )
                  .get('dialog:' + id);
                assert.deepEqual(JSON.parse(row.value).messages, receipts[index], name);
              });
            };
            let interrupted = false;
            let nextMessageId = 103;
            const attempt = async (afterFirst = false) =>
              replay(path, undefined, true, false, {
                startup: true,
                replay: true,
                nextMessageId: () => nextMessageId++,
                reopen: restart === 'after migration',
                advanceAfterStart: !afterFirst && restart === 'after 429' ? 10_000 : undefined,
                beforeCall(method, body) {
                  if (
                    !afterFirst &&
                    restart === 'after first send' &&
                    actual.length === 1 &&
                    method === 'sendMessage' &&
                    /Reply [BC]$/.test(body.text)
                  ) {
                    interrupted = true;
                    throw new Error('Interrupted after the first confirmed reply');
                  }
                },
                onCall: record,
                afterDrain: verify,
              });
            await attempt();
            if (restart === 'after first send') assert.ok(interrupted, name);
            await attempt(true);
            await attempt(true);
            checked++;
            const received = actual
              .sort((a, b) => a.id - b.id)
              .map(({ body }) => {
                assert.equal(body.chat_id, privateChat ? 7 : -10042, name);
                if (!privateChat) assert.equal(body.message_thread_id, 17, name);
                return body.text.split('\n').at(-1);
              });
            if (received.join(', ') !== 'Reply B, Reply C') failures.push({ name, received });
          }
    console.log(`settled-turn-history: ${failures.length} failed / ${checked}`);
    assert.deepEqual(failures, []);
  }
  if (matches('4896523931', 'setting-receipt-boundaries')) {
    const failures = [];
    const ties = new Map();
    let checked = 0;
    const cases = [
      ...['taskDetails', 'workerHelp'].flatMap((view) =>
        ['immediate', 'late', 'interrupted'].flatMap((receipt) =>
          [false, true].map((otherRoute) => ({ view, receipt, otherRoute })),
        ),
      ),
      { view: 'taskDetails', receipt: 'late', second: 'workerHelp' },
      { view: 'taskDetails', receipt: 'late', normalClock: true },
      ...['late', 'interrupted'].map((receipt) => ({ view: 'taskDetails', receipt, gap: 0 })),
      { view: 'photo' },
      { view: 'continue-late' },
      { view: 'continue-unacknowledged' },
      { repeated: true, gap: 0 },
      { repeated: true, gap: 0, indistinguishable: true },
      { repeated: true, gap: 1 },
      { repeated: true, gap: 1, help: true },
      ...['help', 'queueList', 'taskDetails'].flatMap((view) =>
        [0, 1].flatMap((gap) =>
          [false, true].map((otherRoute) => ({ writer: menuWriter, view, gap, otherRoute })),
        ),
      ),
    ];
    for (const privateChat of [false, true])
      for (const bFirst of [true, false])
        for (const [index, entry] of cases.entries()) {
          if (privateChat && entry.otherRoute) continue;
          const path = join(
            directory,
            'setting-receipt-boundaries-' + [privateChat, bFirst, index].join('-'),
          );
          const read = () =>
            replay(path, 'A', true, false, {
              reopen: true,
              onCall(method, body, id) {
                if (method === 'sendMessage' && body.text.endsWith('Reply B')) assert.ok(id > 101);
              },
            });
          const recorded = await run(path, false, 0, 'recorded history', {
            privateChat,
            splitRoute: true,
            writer: entry.writer,
            prepare: (_daddy, _store, createTask) =>
              createTask(group, {
                requirements: 'Existing task',
                requestId: 'earlier-task',
                startImplementation: false,
              }),
            async history({
              daddy,
              reply,
              menu,
              tick,
              beforeNextSend,
              delayCallback,
              store,
              notify,
            }) {
              daddy.resources = () => ({ ok: true });
              const b = async () => {
                store.finishDaddyReply(group, 'Reply B', 'turn');
                await notify(store.events(group).at(-1));
              };
              await reply('C', 'Reply C', 'final', null);
              if (entry.repeated) {
                tick(5);
                await menu('session merge');
                const rollback = entry.indistinguishable ? 0 : 1;
                if (bFirst) {
                  tick(-rollback);
                  await b();
                  tick(rollback);
                }
                tick(entry.gap);
                await menu('settings');
                if (entry.help) await menu('help');
                if (!bFirst) {
                  tick(-rollback - entry.gap);
                  await b();
                }
                return;
              }
              if (bFirst) {
                tick(entry.normalClock ? 1 : 3);
                await b();
                tick(entry.normalClock ? 1 : -3);
              }
              delayCallback(1);
              beforeNextSend(() => tick(1));
              await menu('session merge');
              if (!entry.writer) await menu('help');
              if (!bFirst && !entry.writer) {
                tick(1);
                await b();
                tick(-1);
              }
              tick(entry.gap ?? (/^(taskDetails|workerHelp)$/.test(entry.view) ? 2 : 0));
              await menu(entry.view, entry.otherRoute ? !privateChat : privateChat, entry.receipt);
              if (!bFirst && entry.writer) {
                tick(2);
                await b();
              }
              if (entry.second) {
                tick(2);
                await menu(entry.second, privateChat, 'late');
              }
            },
          });
          const deliveries = await read();
          if (entry.indistinguishable) {
            const messageId = recorded.messages.find(
              ({ data }) => JSON.parse(data).text === 'Reply B',
            ).id;
            const history = JSON.stringify({ recorded, deliveries }).replaceAll(
              messageId,
              '<random reply UUID>',
            );
            if (bFirst) ties.set(privateChat, history);
            else assert.equal(history, ties.get(privateChat));
            continue;
          }
          const route = (priv) =>
            deliveries
              .filter((label) => label.startsWith('private ') === priv)
              .map((label) => label.replace(/^private /, ''));
          const view =
            entry.view === 'taskDetails'
              ? 'task merge:old'
              : ['workerHelp', 'help', 'queueList'].includes(entry.view)
                ? '/status'
                : null;
          let expected;
          if (entry.repeated)
            expected = [
              'C',
              'session merge',
              ...(bFirst ? ['B'] : []),
              'session merge',
              ...(entry.help ? ['/status'] : []),
              ...(!bFirst ? ['B'] : []),
            ];
          else if (entry.writer)
            expected = [
              'C',
              ...(bFirst ? ['B'] : []),
              'session merge',
              ...(entry.otherRoute ? [] : [view]),
              ...(!bFirst ? ['B'] : []),
            ];
          else
            expected = [
              'C',
              ...(bFirst ? ['B'] : []),
              'session merge',
              '/status',
              ...(!bFirst ? ['B'] : []),
              ...(view && !entry.otherRoute ? [view] : []),
              ...(entry.second ? ['/status'] : []),
            ];
          checked++;
          try {
            assert.deepEqual(
              [route(privateChat), route(!privateChat)],
              [expected, entry.otherRoute && view ? [view] : []],
            );
          } catch (error) {
            failures.push({
              privateChat,
              bFirst,
              entry,
              actual: error.actual,
              expected: error.expected,
            });
          }
        }
    console.log(`setting-receipt-boundaries: ${failures.length} failed / ${checked}`);
    assert.deepEqual(failures, []);
  }
  for (const privateChat of [false, true]) {
    const pathFor = (name) => join(directory, name + '-' + privateChat + '.sqlite');
    const check = async (id, name, setup, expected, prepare) => {
      if (!matches(id, name)) return;
      const path = pathFor(name);
      const state = await run(path, false, 0, 'recorded history', {
        privateChat,
        history: setup,
        prepare,
      });
      assert.deepEqual(
        await replay(path, 'A', true),
        expected.map((value) => (privateChat ? 'private ' : '') + value),
        id + ' ' + name,
      );
      return state;
    };
    const occupy = async (_daddy, store, createTask) => {
      await createTask(group, {
        requirements: 'Occupied slot',
        requestId: 'occupied',
        startImplementation: false,
      });
      const task = store.getTask(taskId);
      store.saveTask({
        ...task,
        agents: { ...task.agents, worker: { engine: 'codex', model: 'active', effort: 'low' } },
      });
      store.saveGroup({ ...store.getGroup(group), workerSlots: [{ number: 1, taskId }] });
    };
    const profile = { engine: 'codex', model: 'example', effort: 'max' };
    const final = (reply) => reply('B', 'Reply B', 'final');
    const matching = '4790216511';
    if (matches(matching, 'delayed confirmation')) {
      const states = [];
      for (const earlyCommand of [false, true]) {
        const path = pathFor('delayed-worker-' + earlyCommand);
        states.push(
          await run(path, false, 0, 'recorded history', {
            privateChat,
            prepare: occupy,
            history: async ({ daddy, beforeNextSend, reply, menu }) => {
              const configure = () => daddy.configureWorker(group, 1, profile, { force: true });
              const nextReply = () => reply('C', 'Reply C', 'final', 'next');
              if (earlyCommand) {
                beforeNextSend(nextReply);
                await menu('forcedWorker');
                await final(reply);
                await configure();
              } else {
                await configure();
                await nextReply();
                await final(reply);
                await menu('forcedWorker');
              }
            },
          }),
        );
      }
      assert.equal(Object.keys(states[0]).length, 18);
      for (const table of Object.keys(states[0]))
        assert.deepEqual(states[0][table], states[1][table], table);
      assert.equal(
        states[0].settings.find(({ value }) => value?.options?.key?.startsWith('telegram:worker:'))
          .value.attempts,
        0,
      );
      for (const earlyCommand of [false, true]) {
        clock = at + 1;
        assert.deepEqual(
          await replay(pathFor('delayed-worker-' + earlyCommand), 'A', true),
          ['C', '/worker', 'B'].map((value) => (privateChat ? 'private ' : '') + value),
          matching + ' delayed confirmation',
        );
      }
    }
    for (const menuFirst of [false, true]) {
      for (const command of ['rename', 'worker']) {
        await check(
          matching,
          'status-before-' + command + '-' + menuFirst,
          async ({ daddy, advance, menu, reply }) => {
            if (command === 'rename') {
              daddy.rename(group, 'Recovered title');
              daddy.rename(group, 'Session');
            } else {
              await daddy.configureWorker(group, 1, profile);
              await daddy.configureWorker(group, 1, { ...profile, model: 'previous' });
            }
            advance();
            await menu('status');
            advance();
            if (!menuFirst) await final(reply);
            await menu(command);
            if (menuFirst) await final(reply);
          },
          ['/status', ...(menuFirst ? ['/' + command, 'B'] : ['B', '/' + command])],
        );
      }
      for (const command of ['rename', 'worker', 'task']) {
        await check(
          '4790219542',
          'instruction-after-' + command + '-' + menuFirst,
          async ({ daddy, advance, menu, reply }) => {
            await daddy.settings(group, {
              instructions: { daddy: {}, worker: { prompt: 'Earlier value' } },
            });
            await menu(command);
            await menu('instructionList');
            advance();
            if (!menuFirst) await final(reply);
            await menu('instructions');
            if (menuFirst) await final(reply);
          },
          [
            '/' + command,
            'instructions:old',
            ...(menuFirst ? ['instructions', 'B'] : ['B', 'instructions']),
          ],
        );
      }
      for (const runId of ['next', null]) {
        await check(
          '4790221943',
          'question-and-turn-' + runId + '-' + menuFirst,
          async ({ reply, menu }) => {
            await final(reply);
            await reply('C', 'Reply C', 'final', runId, true);
            if (menuFirst) await menu('status');
            await reply('D', 'Reply D', 'final', 'next');
            if (!menuFirst) await menu('status');
          },
          ['B', 'C', ...(menuFirst ? ['/status', 'D'] : ['D', '/status'])],
        );
      }
      for (const card of [
        'queueList',
        'taskDetails',
        'workerList',
        'status',
        'instructionList',
        'board',
      ]) {
        for (const occupied of card === 'workerList' ? [false, true] : [false]) {
          await check(
            '4790225049',
            'visible-' + card + '-' + occupied + '-' + menuFirst,
            async ({ daddy, store, createTask, advance, reply, menu }) => {
              if (card === 'workerList')
                await daddy.configureWorker(group, 1, { ...profile, model: 'previous' });
              else setLocale(store, 'en');
              advance();
              if (!menuFirst) await final(reply);
              if (card === 'queueList' || card === 'taskDetails')
                await createTask(group, { requirements: 'Visible task', requestId: 'web-import' });
              else if (card === 'workerList')
                await daddy.configureWorker(group, 1, { ...profile, model: 'next-selection' });
              else setLocale(store, 'ru');
              await menu(card);
              if (menuFirst) await final(reply);
            },
            (menuFirst ? [card, 'B'] : ['B', card]).map(
              (value) =>
                ({
                  queueList: '/status',
                  taskDetails: 'task merge:old',
                  workerList: '/status',
                  status: '/status',
                  instructionList: 'instructions:old',
                  board: 'resume',
                })[value] ?? value,
            ),
            occupied ? occupy : undefined,
          );
        }
      }
    }
  }
  for (const privateChat of [false, true]) {
    const check = async (id, name, history, expected, prepare) => {
      if (!matches(id, name)) return;
      const path = join(directory, name + '-' + privateChat);
      await run(path, false, 0, 'recorded history', {
        privateChat,
        history,
        prepare,
        splitRoute: true,
      });
      assert.deepEqual(
        await replay(path, 'A', true),
        expected.map((value) => (privateChat ? 'private ' + value : value)),
        id + ' ' + name,
      );
    };
    const b = (reply) => reply('B', 'Reply B', 'final');
    for (const commandFirst of [false, true]) {
      for (const [view, otherChat] of [
        ['help', false],
        ['notifications', false],
        ['status', false],
        ['status', true],
      ]) {
        if (otherChat && privateChat) continue;
        await check(
          '4790988790',
          'previous-' + view + '-' + otherChat + '-' + commandFirst,
          async ({ daddy, menu, reply, advance }) => {
            daddy.rename(group, 'Recovered title');
            daddy.rename(group, 'Session');
            advance();
            await menu(view, otherChat || privateChat);
            advance();
            if (!commandFirst) await b(reply);
            await menu('rename');
            if (commandFirst) await b(reply);
          },
          [
            otherChat ? 'private /status' : '/status',
            ...(commandFirst ? ['/rename', 'B'] : ['B', '/rename']),
          ],
        );
      }
      if (!privateChat) {
        for (const command of ['task', 'rename', 'worker']) {
          await check(
            '4790991649',
            'cross-chat-' + command + '-' + commandFirst,
            async ({ daddy, menu, reply, advance }) => {
              await daddy.settings(group, {
                instructions: { daddy: {}, worker: { prompt: 'Earlier value' } },
              });
              await menu(command, true);
              await menu('instructionList');
              advance();
              if (!commandFirst) await b(reply);
              await menu('instructions');
              if (commandFirst) await b(reply);
            },
            [
              'private /' + command,
              'instructions:old',
              ...(commandFirst ? ['instructions', 'B'] : ['B', 'instructions']),
            ],
          );
        }
      }
      for (const view of ['queueList', 'status', 'board', 'taskDetails']) {
        await check(
          '4790997795',
          'task-pause-' + view + '-' + commandFirst,
          async ({ pauseTask, menu, reply }) => {
            if (!commandFirst) await b(reply);
            await pauseTask();
            await menu(view);
            if (commandFirst) await b(reply);
          },
          (commandFirst ? [view, 'B'] : ['B', view]).map(
            (value) =>
              ({
                queueList: '/status',
                status: '/status',
                board: 'resume',
                taskDetails: 'task merge:old',
              })[value] ?? value,
          ),
          (_daddy, _store, createTask) =>
            createTask(group, {
              requirements: 'Existing task',
              requestId: 'earlier-task',
              startImplementation: false,
            }),
        );
      }
      for (const [from, to, title] of [
        ['en', 'ru', 'Instructions for this session'],
        ['ru', 'en', 'Инструкции этой сессии'],
      ]) {
        for (const view of ['status', 'board', 'help', 'notifications', 'taskDetails']) {
          await check(
            '4790997795',
            'locale-' + view + '-' + from + '-' + commandFirst,
            async ({ store, menu, reply }) => {
              if (!commandFirst) await b(reply);
              setLocale(store, to);
              await menu(view);
              if (commandFirst) await b(reply);
            },
            (commandFirst ? [view, 'B'] : ['B', view]).map(
              (value) =>
                ({
                  status: '/status',
                  board: 'resume',
                  help: '/status',
                  notifications: '/status',
                  taskDetails: 'task merge:old',
                })[value] ?? value,
            ),
            async (daddy, store, createTask) => {
              setLocale(store, from);
              daddy.rename(group, title);
              if (view === 'taskDetails')
                await createTask(group, {
                  requirements: 'Existing task',
                  requestId: 'earlier-task',
                  startImplementation: false,
                });
            },
          );
        }
      }
    }
    for (const view of ['status', 'rename']) {
      await check(
        '4790994481',
        'promoted-' + view,
        async ({ reply, menu, promote }) => {
          await reply('C', 'Reply C', 'progress', 'next');
          await b(reply);
          await promote();
          await menu(view);
        },
        ['C', 'B', '/' + view],
      );
      await check(
        '4790994481',
        'owner-' + view,
        async ({ reply, menu, ownerReply }) => {
          await b(reply);
          await ownerReply();
          await menu(view);
        },
        ['B', 'owner', '/' + view],
      );
    }
  }
  for (const privateChat of [false, true]) {
    const runCase = async (name, history, prepare) => {
      const path = join(directory, name + '-' + privateChat);
      const state = await run(path, false, 0, 'recorded history', {
        privateChat,
        history,
        prepare,
        splitRoute: true,
      });
      return { path, state };
    };
    const expectReplay = async (path, id, name, expected) => {
      assert.deepEqual(
        await replay(path, 'A', true),
        expected.map((value) => (privateChat ? 'private ' + value : value)),
        id + ' ' + name,
      );
    };
    const check = async (id, name, history, expected, prepare) => {
      if (!matches(id, name)) return;
      const { path } = await runCase(name, history, prepare);
      await expectReplay(path, id, name, expected);
    };
    const ambiguous = async (id, label, history, expected, prepare) => {
      if (!matches(id, label)) return;
      const pair = [];
      for (const menuFirst of [true, false])
        pair.push(
          await runCase(label + '-' + menuFirst, (fixture) => history(fixture, menuFirst), prepare),
        );
      assert.equal(Object.keys(pair[0].state).length, 18);
      assert.deepEqual(pair[0].state, pair[1].state);
      for (const { path, state } of pair) {
        const menu = state.settings.find(({ value }) =>
          value?.content?.buttons
            ?.flat()
            .some(({ callback_data }) => callback_data === 'dad:open:' + group),
        );
        assert.equal(menu?.value.attempts, 0);
        clock = at + 1;
        await expectReplay(path, id, label, expected);
      }
    };
    const b = (reply) => reply('B', 'Reply B', 'final');
    const prepTask = (requirements) => async (_daddy, _store, createTask) =>
      createTask(group, { requirements, requestId: 'earlier-task', startImplementation: false });

    await ambiguous(
      '4791654053',
      'first-seen-final',
      async ({ reply, menu, notify, promote }, menuFirst) => {
        const original = await reply('C', 'Reply C', 'progress', 'next', false, true);
        const bEvent = await reply('B', 'Reply B', 'final', 'turn', false, true);
        const promotion = await promote(true);
        await notify(original);
        if (menuFirst) await menu('status');
        await notify(bEvent);
        if (!menuFirst) await menu('status');
        await notify(promotion);
      },
      ['C', '/status', 'B'],
    );
    await ambiguous(
      '4791668332',
      'task-title-is-not-state',
      async ({ menu, reply, pauseTask }, menuFirst) => {
        if (menuFirst) await menu('status');
        await b(reply);
        if (!menuFirst) await menu('status');
        await pauseTask();
      },
      ['/status', 'B'],
      async (daddy, store, createTask) => {
        setLocale(store, 'en');
        daddy.rename(group, 'Task queue');
        await prepTask('Patch · Paused · parser')(daddy, store, createTask);
      },
    );
    for (const commandFirst of [false, true]) {
      for (const prior of ['helpTask', 'helpUnknown', 'sessions', 'presets', 'help']) {
        await check(
          '4791656363',
          'confirm-after-' + prior + '-' + commandFirst,
          async ({ menu, daddy, reply, advance }) => {
            daddy.rename(group, 'Recovered title');
            daddy.rename(group, 'Session');
            advance();
            await menu(prior);
            advance();
            if (!commandFirst) await b(reply);
            await menu('rename');
            if (commandFirst) await b(reply);
          },
          ['/status', ...(commandFirst ? ['/rename', 'B'] : ['B', '/rename'])],
        );
      }
      for (const bridge of ['owner', 'agent', 'task']) {
        await check(
          '4791658418',
          'instruction-bridge-' + bridge + '-' + commandFirst,
          async ({ daddy, menu, reply, ownerReply, advance }) => {
            await daddy.settings(group, {
              instructions: { daddy: {}, worker: { prompt: 'Earlier value' } },
            });
            if (bridge === 'owner') await ownerReply();
            if (bridge === 'agent') await reply('C', 'Reply C', 'final', null);
            if (bridge === 'task') await menu('task');
            await menu('instructionList');
            advance();
            if (!commandFirst) await b(reply);
            await menu('instructions');
            if (commandFirst) await b(reply);
          },
          [
            { owner: 'owner', agent: 'C', task: '/task' }[bridge],
            'instructions:old',
            ...(commandFirst ? ['instructions', 'B'] : ['B', 'instructions']),
          ],
        );
      }
      for (const view of ['queueList', 'status', 'board', 'taskDetails']) {
        await check(
          '4791668332',
          'resume-' + view + '-' + commandFirst,
          async ({ pauseTask, resumeTask, advance, menu, reply }) => {
            await pauseTask();
            advance();
            if (!commandFirst) await b(reply);
            await resumeTask();
            await menu(view);
            if (commandFirst) await b(reply);
          },
          (commandFirst ? [view, 'B'] : ['B', view]).map(
            (value) =>
              ({
                queueList: '/status',
                status: '/status',
                board: 'resume',
                taskDetails: 'task merge:old',
              })[value] ?? value,
          ),
          prepTask('Existing task'),
        );
      }
      for (const [from, to] of [
        ['en', 'ru'],
        ['ru', 'en'],
      ]) {
        for (const view of ['helpTask', 'sessions', 'presets']) {
          await check(
            '4791668332',
            'locale-' + view + '-' + from + '-' + commandFirst,
            async ({ store, advance, menu, reply }) => {
              setLocale(store, from);
              advance();
              if (!commandFirst) await b(reply);
              setLocale(store, to);
              await menu(view);
              if (commandFirst) await b(reply);
            },
            commandFirst ? ['/status', 'B'] : ['B', '/status'],
          );
        }
      }
    }
  }
  for (const privateChat of [false, true]) {
    const runCase = async (name, history, expected, prepare) => {
      const path = join(directory, 'round-18-' + name + '-' + privateChat);
      const state = await run(path, false, 0, 'recorded history', {
        privateChat,
        history,
        prepare,
        splitRoute: true,
      });
      return { path, state, expected };
    };
    const checkReplay = async (id, name, { path, expected }) => {
      assert.deepEqual(
        await replay(path, 'A', true),
        expected.map((value) => (privateChat ? 'private ' + value : value)),
        id + ' ' + name,
      );
    };
    const check = async (id, name, history, expected, prepare) => {
      if (matches(id, name))
        await checkReplay(id, name, await runCase(name, history, expected, prepare));
    };
    const b = (reply) => reply('B', 'Reply B', 'final');
    const prepTask = (startImplementation) => (_daddy, _store, createTask) =>
      createTask(group, {
        requirements: 'Existing task',
        requestId: 'earlier-task',
        startImplementation,
      });

    for (const repeat of [true, false]) {
      const name = 'question-final-' + (repeat ? 'repeated' : 'once');
      if (!matches('4792197512', name)) continue;
      const pair = [];
      for (const menuFirst of [true, false]) {
        pair.push(
          await runCase(
            name + '-' + menuFirst,
            async ({ reply, menu, promote }) => {
              await reply('C', 'Reply C', 'progress', 'next');
              await promote();
              if (menuFirst) await menu('status');
              await b(reply);
              if (!menuFirst) await menu('status');
              if (repeat) await promote();
            },
            ['C', '/status', 'B'],
          ),
        );
      }
      assert.equal(Object.keys(pair[0].state).length, 18);
      assert.deepEqual(pair[0].state, pair[1].state);
      for (const example of pair) {
        const menu = example.state.settings.find(({ value }) =>
          value?.content?.buttons
            ?.flat()
            .some(({ callback_data }) => callback_data === 'dad:open:' + group),
        );
        assert.equal(menu?.value.attempts, 0);
        assert.ok(example.state.notifications.some(({ id }) => id.endsWith(':C:progress')));
        clock = at + 1;
        await checkReplay('4792197512', name, example);
      }
    }

    for (const menuFirst of [false, true]) {
      for (const prior of ['repoDefault', 'modules', 'helpTask']) {
        await check(
          '4792216913',
          'confirm-after-' + prior + '-' + menuFirst,
          async ({ menu, daddy, reply, advance }) => {
            daddy.rename(group, 'Recovered title');
            daddy.rename(group, 'Session');
            advance();
            await menu(prior);
            advance();
            if (!menuFirst) await b(reply);
            await menu('rename');
            if (menuFirst) await b(reply);
          },
          ['/status', ...(menuFirst ? ['/rename', 'B'] : ['B', '/rename'])],
        );
      }
      await check(
        '4792218571',
        'instruction-bridge-question-' + menuFirst,
        async ({ daddy, menu, reply, taskQuestion, advance }) => {
          await daddy.settings(group, {
            instructions: { daddy: {}, worker: { prompt: 'Earlier value' } },
          });
          await taskQuestion();
          await menu('instructionList');
          advance();
          if (!menuFirst) await b(reply);
          await menu('instructions');
          if (menuFirst) await b(reply);
        },
        [
          'question',
          'instructions:old',
          ...(menuFirst ? ['instructions', 'B'] : ['B', 'instructions']),
        ],
        prepTask(true),
      );
      for (const view of ['queueList', 'status', 'board', 'taskDetails']) {
        const label =
          view === 'board' ? 'resume' : view === 'taskDetails' ? 'task merge:old' : '/status';
        await check(
          '4792221081',
          'implement-' + view + '-' + menuFirst,
          async ({ implementTask, menu, reply }) => {
            if (!menuFirst) await b(reply);
            await implementTask();
            await menu(view);
            if (menuFirst) await b(reply);
          },
          menuFirst ? [label, 'B'] : ['B', label],
          prepTask(false),
        );
      }
      for (const view of ['repoDefault', 'modules']) {
        for (const [from, to] of [
          ['en', 'ru'],
          ['ru', 'en'],
        ]) {
          await check(
            '4792221081',
            'locale-' + view + '-' + from + '-' + menuFirst,
            async ({ store, advance, menu, reply }) => {
              setLocale(store, from);
              advance();
              if (!menuFirst) await b(reply);
              setLocale(store, to);
              await menu(view);
              if (menuFirst) await b(reply);
            },
            menuFirst ? ['/status', 'B'] : ['B', '/status'],
          );
        }
      }
    }
  }
  for (const privateChat of [false, true]) {
    const runCase = async (id, name, history, expected, prepare, inspect) => {
      if (!matches(id, name)) return;
      const path = join(directory, 'round-19-' + name + '-' + privateChat);
      await run(path, false, 0, 'recorded history', {
        privateChat,
        history,
        prepare,
        splitRoute: true,
      });
      const deliveries = await replay(path, 'A', true, false, inspect);
      if (expected)
        assert.deepEqual(
          deliveries,
          expected.map((value) => (privateChat ? 'private ' + value : value)),
          id + ' ' + name,
        );
    };
    const prepare = (startImplementation) => (_daddy, _store, createTask) =>
      createTask(group, {
        requirements: 'Existing task',
        requestId: 'earlier-task',
        startImplementation,
      });
    const b = (reply) => reply('B', 'Reply B', 'final');

    await runCase(
      '4792900818',
      'ordinary-final-before-question',
      async ({ reply, menu, promote }) => {
        await reply('C', 'Reply C', 'progress', 'next');
        await promote(false, false);
        await b(reply);
        await promote();
        await menu('status');
      },
      ['C', 'B', '/status'],
    );

    for (const afterDeadline of [false, true]) {
      for (const answered of [false, true]) {
        const name = 'question-mention-' + afterDeadline + '-' + answered;
        if (!matches('4792917719', name)) continue;
        const calls = [];
        await runCase(
          '4792917719',
          name,
          async ({ reply, promote, ownerReply, store, advance }) => {
            await reply('C', 'Reply C', 'progress', 'next');
            await promote(false, false);
            await promote();
            store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
            if (answered) {
              advance();
              await ownerReply();
            }
          },
          undefined,
          undefined,
          { afterDeadline, replay: true, onCall: (method, body) => calls.push({ method, body }) },
        );
        assert.equal(
          calls.filter(
            ({ method, body }) => method === 'sendMessage' && body.text.endsWith('Reply C'),
          ).length,
          1,
          name,
        );
        const mentions = calls.filter(
          ({ method, body }) =>
            method === 'sendMessage' && body.entities?.some(({ url }) => url === 'tg://user?id=7'),
        );
        assert.equal(mentions.length, answered ? 0 : 1, '4792917719 ' + name);
      }
    }

    for (const menuFirst of [true, false]) {
      await runCase(
        '4792830896',
        'instruction-bridge-second-question-' + menuFirst,
        async ({ taskQuestion, taskChat, daddy, menu, reply, advance }) => {
          await taskQuestion('Which version?', false);
          await daddy.settings(group, {
            instructions: { daddy: {}, worker: { prompt: 'Earlier value' } },
          });
          await taskChat('author');
          await taskQuestion();
          await menu('instructionList');
          advance();
          if (!menuFirst) await b(reply);
          await menu('instructions');
          if (menuFirst) await b(reply);
        },
        [
          'question',
          'instructions:old',
          ...(menuFirst ? ['instructions', 'B'] : ['B', 'instructions']),
        ],
        prepare(true),
      );
      for (const prior of privateChat
        ? ['workspaces', 'new', 'modules']
        : ['workspaces', 'new', 'groupHelp', 'modules']) {
        await runCase(
          '4792833218',
          'rename-after-' + prior + '-' + menuFirst,
          async ({ daddy, menu, advance, reply }) => {
            daddy.rename(group, 'Recovered title');
            daddy.rename(group, 'Session');
            advance();
            await menu(prior);
            advance();
            if (!menuFirst) await b(reply);
            await menu('rename');
            if (menuFirst) await b(reply);
          },
          ['/status', ...(menuFirst ? ['/rename', 'B'] : ['B', '/rename'])],
        );
      }
      for (const role of ['author', 'reviewer']) {
        for (const view of ['queueList', 'status', 'board', 'taskDetails']) {
          const label =
            view === 'board' ? 'resume' : view === 'taskDetails' ? 'task merge:old' : '/status';
          await runCase(
            '4792842782',
            'chat-' + role + '-' + view + '-' + menuFirst,
            async ({ taskChat, menu, reply }) => {
              if (!menuFirst) await b(reply);
              await taskChat(role);
              await menu(view);
              if (menuFirst) await b(reply);
            },
            menuFirst ? [label, 'B'] : ['B', label],
            prepare(false),
          );
        }
      }
      for (const view of ['workspaces', 'new']) {
        for (const [from, to] of [
          ['en', 'ru'],
          ['ru', 'en'],
        ]) {
          await runCase(
            '4792842782',
            'locale-' + view + '-' + from + '-' + menuFirst,
            async ({ store, advance, menu, reply }) => {
              setLocale(store, from);
              advance();
              if (!menuFirst) await b(reply);
              setLocale(store, to);
              await menu(view);
              if (menuFirst) await b(reply);
            },
            menuFirst ? ['/status', 'B'] : ['B', '/status'],
          );
        }
      }
    }
  }
  for (const privateChat of [false, true]) {
    const runCase = async (id, name, history, expected, prepare, inspect, ownerLabel) => {
      if (!matches(id, name)) return;
      const path = join(directory, 'round-20-' + name + '-' + privateChat);
      const legacy = await run(path, false, 0, 'recorded history', {
        privateChat,
        history,
        prepare,
        splitRoute: true,
        ownerLabel,
      });
      inspect?.beforeMigration?.(legacy);
      const deliveries = await replay(path, 'A', true, false, inspect);
      if (expected)
        assert.deepEqual(
          inspect?.routeOnly
            ? deliveries.filter((label) => label.startsWith('private ') === privateChat)
            : deliveries,
          expected.map((value) => (privateChat ? 'private ' + value : value)),
          id + ' ' + name,
        );
    };
    const prepare = (startImplementation) => (_daddy, _store, createTask) =>
      createTask(group, {
        requirements: 'Existing task',
        requestId: 'earlier-task',
        startImplementation,
      });
    const b = (reply) => reply('B', 'Reply B', 'final');
    for (const menuFirst of [false, true]) {
      for (const rollback of [true, false]) {
        await runCase(
          '4793365737',
          'legacy-row-clock-' + rollback + '-' + menuFirst,
          async ({ menu, reply, tick }) => {
            if (menuFirst) await menu('status');
            else await reply('B', 'Reply B', 'final', null);
            if (rollback) tick(-1);
            if (menuFirst) await reply('B', 'Reply B', 'final', null);
            else await menu('status');
            if (rollback) tick(1);
          },
          menuFirst ? ['/status', 'B'] : ['B', '/status'],
        );
        await runCase(
          '4793366996',
          'question-clock-' + rollback + '-' + menuFirst,
          async ({ taskQuestion, taskChat, daddy, menu, reply, tick, advance }) => {
            await taskQuestion('Which version?', false);
            await daddy.settings(group, {
              instructions: { daddy: {}, worker: { prompt: 'Earlier value' } },
            });
            advance();
            await taskChat('author');
            if (rollback) tick(-1);
            await taskQuestion();
            await menu('instructionList');
            tick(2);
            if (!menuFirst) await b(reply);
            await menu('instructions');
            if (menuFirst) await b(reply);
          },
          [
            'question',
            'instructions:old',
            ...(menuFirst ? ['instructions', 'B'] : ['B', 'instructions']),
          ],
          prepare(true),
        );
      }
      for (const rollback of [false, true]) {
        const name = 'mixed-turn-row-clock-' + rollback + '-' + menuFirst;
        const calls = [];
        await runCase(
          '4793997056',
          name,
          async ({ reply, tick }) => {
            const c = () => reply('C', 'Reply C', 'final', null);
            if (menuFirst) await c();
            else await b(reply);
            if (rollback) tick(-1);
            if (menuFirst) await b(reply);
            else await c();
            if (rollback) tick(1);
          },
          menuFirst ? ['C', 'B'] : ['B', 'C'],
          undefined,
          {
            reopen: true,
            beforeMigration({ events, notifications }) {
              const expected = menuFirst ? ['C', 'B'] : ['B', 'C'];
              assert.deepEqual(
                events
                  .filter(({ data }) => ['B', 'C'].includes(JSON.parse(data).messageId))
                  .map(({ data }) => JSON.parse(data).messageId),
                expected,
              );
              assert.deepEqual(
                notifications.flatMap(({ id }) => id.match(/:([BC]):final$/)?.slice(1) ?? []),
                expected,
              );
            },
            onCall: (method, body, id) => calls.push({ method, body, id }),
          },
        );
        if (matches('4793997056', name)) {
          const replies = calls.filter(
            ({ method, body }) => method === 'sendMessage' && /Reply [BC]$/.test(body.text),
          );
          assert.equal(replies.length, 2);
          assert.ok(replies[0].id < replies[1].id);
        }
      }
      if (privateChat)
        await runCase(
          '4794472623',
          'two-sessions-' + menuFirst,
          async ({ store, reply, tick }) => {
            store.saveGroup({ ...store.getGroup(group), id: secondGroup, title: 'Other session' });
            const c = () => reply('C', 'Reply C', 'final', null, false, false, secondGroup);
            if (menuFirst) await c();
            else await b(reply);
            tick(-1);
            if (menuFirst) await b(reply);
            else await c();
            tick(1);
          },
          menuFirst ? ['C', 'B'] : ['B', 'C'],
          undefined,
          { reopen: true },
        );
      await runCase(
        '4794472853',
        'rename-between-' + menuFirst,
        async ({ reply, menu, tick }) => {
          await reply('C', 'Reply C', 'final', null);
          if (menuFirst) await menu('rename');
          tick(-1);
          await b(reply);
          tick(1);
          if (!menuFirst) await menu('rename');
        },
        menuFirst ? ['C', '/rename', 'B'] : ['C', 'B', '/rename'],
      );
      for (const command of privateChat
        ? ['rename', 'worker', 'otherRename']
        : ['rename', 'worker']) {
        await runCase(
          '4795059072',
          'command-clock-' + command + '-' + menuFirst,
          async ({ store, reply, menu, tick }) => {
            await reply('C', 'Reply C', 'final', null);
            const send = async () => {
              if (command === 'otherRename') {
                store.saveGroup({
                  ...store.getGroup(group),
                  id: secondGroup,
                  title: 'Other session',
                });
                store.setSetting('telegram.currentDaddy', secondGroup);
              }
              await menu(command === 'worker' ? 'worker' : 'rename');
              if (command === 'otherRename') store.setSetting('telegram.currentDaddy', group);
            };
            if (menuFirst) await send();
            else await b(reply);
            tick(-1);
            if (menuFirst) await b(reply);
            else await send();
            tick(1);
          },
          [
            'C',
            ...(menuFirst
              ? [command === 'worker' ? '/worker' : '/rename', 'B']
              : ['B', command === 'worker' ? '/worker' : '/rename']),
          ],
        );
      }
      for (const [command, label] of [
        ['text language', '/language'],
        ['pool', 'pool'],
        ['instructions', 'instructions'],
        ['pause', 'pause'],
      ]) {
        for (const rollback of [true, false])
          await runCase(
            '4795443859',
            'command-setting-clock-' + command + '-' + menuFirst + '-' + rollback,
            async ({ reply, menu, tick }) => {
              await reply('C', 'Reply C', 'final', null);
              if (menuFirst) await menu(command);
              else await b(reply);
              tick(rollback ? -1 : 1);
              if (menuFirst) await b(reply);
              else await menu(command);
              tick(1);
            },
            ['C', ...(menuFirst ? [label, 'B'] : ['B', label])],
          );
      }
      for (const [command, label] of [
        ['worker', '/worker'],
        ['task', '/task'],
      ])
        await runCase(
          '4795445601',
          'delayed-command-' + command + '-' + menuFirst,
          async ({ reply, menu, tick, beforeNextSend }) => {
            await reply('C', 'Reply C', 'final', null);
            if (!menuFirst)
              beforeNextSend(async () => {
                tick(2);
                await b(reply);
                tick(2);
              });
            await menu(command);
            if (menuFirst) {
              tick(2);
              await b(reply);
            }
          },
          ['C', ...(menuFirst ? [label, 'B'] : ['B', label])],
        );
      for (const [command, label] of [
        ['worker', '/worker'],
        ['task', '/task'],
        ['rename', '/rename'],
      ])
        for (const delay of [1, 0])
          await runCase(
            '4795766442',
            'delayed-command-clock-' + command + '-' + menuFirst + '-' + delay,
            async ({ reply, menu, tick, beforeNextSend }) => {
              await reply('C', 'Reply C', 'final', null);
              tick(3);
              if (!menuFirst) {
                await b(reply);
                tick(-3);
              }
              if (delay) beforeNextSend(() => tick(delay));
              await menu(command);
              if (menuFirst) {
                tick(-2);
                await b(reply);
                tick(3);
              } else tick(3);
            },
            ['C', ...(menuFirst ? [label, 'B'] : ['B', label])],
          );
      for (const [command, label] of [
        ['worker', '/worker'],
        ['task', '/task'],
        ['rename', '/rename'],
      ])
        await runCase(
          '4796282298',
          'command-before-notice-' + command + '-' + menuFirst,
          async ({ reply, menu, tick, beforeNextSend, notify }) => {
            await reply('C', 'Reply C', 'final', null);
            tick(2);
            const event = await reply('B', 'Reply B', 'final', 'turn', false, true);
            if (!menuFirst) await notify(event);
            tick(2);
            beforeNextSend(() => tick(1));
            await menu(command);
            if (menuFirst) {
              tick(2);
              await notify(event);
            }
          },
          ['C', ...(menuFirst ? [label, 'B'] : ['B', label])],
        );
      for (const [command, label] of [
        ['worker', '/worker'],
        ['task', '/task'],
        ['rename', '/rename'],
      ])
        await runCase(
          '4796566790',
          'rollback-before-notice-' + command + '-' + menuFirst,
          async ({ reply, menu, tick, beforeNextSend, notify }) => {
            await reply('C', 'Reply C', 'final', null);
            tick(6);
            const event = await reply('B', 'Reply B', 'final', 'turn', false, true);
            tick(-4);
            beforeNextSend(async () => {
              tick(1);
              if (!menuFirst) await notify(event);
              tick(1);
            });
            await menu(command);
            if (menuFirst) {
              tick(1);
              await notify(event);
            }
          },
          ['C', ...(menuFirst ? [label, 'B'] : ['B', label])],
        );
      for (const [command, label] of [
        ['worker', '/worker'],
        ['task', '/task'],
        ['rename', '/rename'],
      ])
        await runCase(
          '4796852383',
          'wake-before-confirmation-' + command + '-' + menuFirst,
          async ({ reply, menu, tick, beforeNextSend, notify }) => {
            await reply('C', 'Reply C', 'final', null);
            tick(6);
            const event = await reply('B', 'Reply B', 'final', 'turn', false, true);
            if (!menuFirst) {
              tick(1);
              await notify(event);
              tick(-4);
            } else tick(-3);
            beforeNextSend(() => tick(1));
            await menu(command);
            if (menuFirst) {
              tick(1);
              await notify(event);
            }
          },
          ['C', ...(menuFirst ? [label, 'B'] : ['B', label])],
          undefined,
          { reopen: true },
        );
      for (const [command, label] of [
        ['pool button', 'pool'],
        ['pause button', 'pause'],
        ['languageRu', 'language:ru'],
        ['session merge', 'session merge'],
        ['task merge', 'task merge'],
        ['instructions', 'instructions'],
      ])
        for (const delay of [1, 0])
          await runCase(
            '4796854686',
            'setting-ack-delay-' + command + '-' + menuFirst + '-' + delay,
            async ({ daddy, store, reply, menu, tick, beforeNextSend, delayCallback }) => {
              if (command === 'languageRu') setLocale(store, 'en');
              await reply('C', 'Reply C', 'final', null);
              tick(3);
              if (!menuFirst) {
                await b(reply);
                tick(-3);
              }
              if (command === 'instructions') {
                const settings = daddy.settings.bind(daddy);
                daddy.settings = (...args) => {
                  daddy.settings = settings;
                  tick(delay);
                  return settings(...args);
                };
              } else delayCallback(delay);
              beforeNextSend(() => tick(1));
              await menu(command);
              if (menuFirst) {
                tick(-2);
                await b(reply);
              }
              tick(3);
            },
            ['C', ...(menuFirst ? [label, 'B'] : ['B', label])],
            command === 'task merge' ? prepare(false) : undefined,
            { reopen: true },
          );
      for (const [command, label] of [
        ['worker', '/worker'],
        ['task', '/task'],
        ['rename', '/rename'],
      ])
        for (const delay of [1, 0])
          await runCase(
            '4895024595',
            'confirmation-followed-by-reaction-' + command + '-' + menuFirst + '-' + delay,
            async ({ reply, menu, tick, beforeNextSend, notify, daddy }) => {
              daddy.resources = () => ({ ok: true });
              await reply('C', 'Reply C', 'final', null);
              tick(6);
              const event = await reply('B', 'Reply B', 'final', 'turn', false, true);
              if (!menuFirst) {
                tick(1);
                await notify(event);
                tick(-4);
              } else tick(-3);
              beforeNextSend(() => tick(1));
              await menu(command);
              if (menuFirst) {
                tick(1);
                await notify(event);
              }
              tick(delay);
              await menu('continue');
            },
            ['C', ...(menuFirst ? [label, 'B'] : ['B', label])],
            undefined,
            {
              reopen: true,
              beforeMigration: (legacy) =>
                assert.ok(
                  legacy.settings.some(({ value }) => value?.options?.operation === 'reaction'),
                ),
            },
          );
      for (const [command, label] of [
        ['pool button', 'pool'],
        ['pause button', 'pause'],
        ['languageRu', 'language:ru'],
        ['session merge', 'session merge'],
        ['task merge', 'task merge'],
        ['instructions', 'instructions'],
      ])
        for (const [finding, followups, shift] of [
          ['4895024874', ['help'], 4],
          ['4895024874', ['help'], 0],
          ...(command === 'pause button'
            ? ['photo']
            : ['continue-late', 'continue-unacknowledged', 'photo']
          ).flatMap((action) => [
            ['4896102330', ['help', action], 0],
            ...(action === 'continue-unacknowledged' ? [] : [['4896102330', [action, 'help'], 0]]),
          ]),
          ...(command === 'pause button'
            ? []
            : [
                ['4895558984', ['help', 'continue'], 0],
                ['4895558984', ['continue', 'help'], 0],
                ['4895558984', ['help', 'continue'], 1],
                ...(command === 'pool button'
                  ? [['4895558984', ['help', 'continue', 'continue'], 0]]
                  : []),
              ]),
        ])
          await runCase(
            finding,
            [
              'setting-followed-by-help',
              command,
              menuFirst,
              ...(finding === '4895024874' ? [] : followups),
              shift,
            ].join('-'),
            async ({ daddy, store, reply, menu, tick, beforeNextSend, delayCallback }) => {
              if (command === 'languageRu') setLocale(store, 'en');
              await reply('C', 'Reply C', 'final', null);
              tick(3);
              if (!menuFirst) {
                await b(reply);
                tick(-3);
              }
              if (command === 'instructions') {
                const settings = daddy.settings.bind(daddy);
                daddy.settings = (...args) => {
                  daddy.settings = settings;
                  tick(1);
                  return settings(...args);
                };
              } else delayCallback(1);
              beforeNextSend(() => tick(1));
              await menu(command);
              daddy.resources = () => ({ ok: true });
              for (const action of followups) {
                if (action === 'continue' || finding === '4895024874') tick(shift);
                const receiptsBefore = store.db
                  .prepare('SELECT count(*) AS total FROM bot_receipts')
                  .get().total;
                await menu(action);
                if (action === 'continue-unacknowledged')
                  assert.equal(
                    store.db.prepare('SELECT count(*) AS total FROM bot_receipts').get().total,
                    receiptsBefore,
                  );
                if (action === 'continue-late') {
                  const receipt = store.db
                    .prepare('SELECT at FROM bot_receipts ORDER BY id DESC LIMIT 1')
                    .get();
                  const reaction = store.db
                    .prepare(
                      `SELECT json_extract(value,'$.createdAt') AS at
                    FROM settings WHERE key GLOB 'telegram.delivery:*'
                    AND json_extract(value,'$.options.operation')='reaction' ORDER BY rowid DESC LIMIT 1`,
                    )
                    .get();
                  assert.equal(Date.parse(receipt.at) - reaction.at, 1);
                }
              }
              if (finding === '4895558984') {
                const reactions = store.db
                  .prepare(
                    `SELECT count(*) AS total FROM settings
                  WHERE key GLOB 'telegram.delivery:*'
                  AND json_extract(value,'$.options.operation')='reaction'`,
                  )
                  .get().total;
                assert.equal(reactions, followups.filter((action) => action === 'continue').length);
                const receipts = store.db.prepare('SELECT at FROM bot_receipts ORDER BY id').all();
                assert.equal(receipts.length, followups.length + 1);
                if (shift === 0)
                  assert.equal(new Set(receipts.slice(1).map(({ at }) => at)).size, 1);
              }
              if (menuFirst) {
                tick(finding === '4895024874' ? -1 : 1);
                await b(reply);
              }
            },
            ['C', ...(menuFirst ? [label, '/status', 'B'] : ['B', label, '/status'])],
            command === 'task merge' ? prepare(false) : undefined,
            { reopen: true },
          );
      for (const [change, view, label] of [
        ['session merge', 'settings', 'session merge'],
        ['languageRu', 'languageView', 'language:ru'],
        ['task merge', 'taskDetails', 'task merge'],
      ])
        for (const help of ['same-tick', 'next-tick', 'other-route', 'none'])
          await runCase(
            '4896345443',
            ['setting-view-after-change', view, menuFirst, help].join('-'),
            async ({ store, reply, menu, tick }) => {
              if (change === 'languageRu') setLocale(store, 'en');
              await reply('C', 'Reply C', 'final', null);
              tick(5);
              await menu(change);
              if (!menuFirst) {
                tick(-1);
                await b(reply);
                tick(1);
              }
              tick(1);
              await menu(view);
              if (help === 'next-tick') tick(1);
              if (help !== 'none')
                await menu('help', help === 'other-route' ? !privateChat : privateChat);
              if (menuFirst) {
                tick(help === 'next-tick' ? -3 : -2);
                await b(reply);
              }
            },
            [
              'C',
              label,
              ...(menuFirst ? [label] : ['B', label]),
              ...(['same-tick', 'next-tick'].includes(help) ? ['/status'] : []),
              ...(menuFirst ? ['B'] : []),
            ],
            view === 'taskDetails' ? prepare(false) : undefined,
            { reopen: true, routeOnly: help === 'other-route' },
          );
      for (const [view, label] of [
        ['settings', 'session merge'],
        ['languageView', 'language:ru'],
        ['taskDetails', 'task merge'],
      ])
        for (const [inputAt, count] of [
          [6, 1],
          [2, 1],
          [3, 1],
          [2, 2],
        ])
          await runCase(
            '4895025140',
            'owner-setting-order-' + view + '-' + menuFirst + '-' + inputAt + '-' + count,
            async ({ daddy, store, reply, menu, ownerReply, tick }) => {
              await reply('C', 'Reply C', 'final', null);
              tick(5);
              if (!menuFirst) await b(reply);
              tick(inputAt - 6);
              for (let i = 0; i < count; i++) await ownerReply(true);
              if (view === 'settings') await daddy.settings(group, { autoMerge: true });
              if (view === 'languageView') setLocale(store, 'ru');
              if (view === 'taskDetails') daddy.taskAutoMerge(group, taskId, 'on');
              if (menuFirst) {
                tick(6 - inputAt);
                await b(reply);
                tick(1);
              } else tick(Math.max(0, 3 - inputAt));
              await menu(view);
            },
            [
              'C',
              ...(menuFirst
                ? [...Array(count).fill('owner'), 'B']
                : ['B', ...Array(count).fill('owner')]),
              label,
            ],
            view === 'taskDetails' ? prepare(false) : undefined,
            { reopen: true },
          );
      for (const [view, label] of [
        ['settings', 'session merge'],
        ['languageView', 'language:ru'],
        ['taskDetails', 'task merge'],
      ])
        await runCase(
          '4796856475',
          'setting-view-clock-' + view + '-' + menuFirst,
          async ({ daddy, store, reply, menu, tick }) => {
            await reply('C', 'Reply C', 'final', null);
            tick(5);
            if (!menuFirst) {
              await b(reply);
              tick(-4);
            }
            if (view === 'settings') await daddy.settings(group, { autoMerge: true });
            if (view === 'languageView') setLocale(store, 'ru');
            if (view === 'taskDetails') daddy.taskAutoMerge(group, taskId, 'on');
            tick(menuFirst ? 2 : 1);
            await menu(view);
            if (menuFirst) {
              tick(-3);
              await b(reply);
            }
            tick(3);
          },
          ['C', ...(menuFirst ? [label, 'B'] : ['B', label])],
          view === 'taskDetails' ? prepare(false) : undefined,
          { reopen: true },
        );
      for (const [mode, command, label] of [
        ['increase', 'pool', 'pool'],
        ['decrease', 'pool', 'pool'],
        ['pause', 'pause', 'pause'],
        ['pause button', 'pause button', 'pause'],
        ['resume', 'resume', 'resume'],
        ['resume button', 'resume button', 'resume'],
        ['instructions', 'instructions', 'instructions'],
        ['clear', 'instructionsClear', 'instructions:old'],
      ])
        for (const delay of [1, 0])
          await runCase(
            '4796568232',
            'delayed-setting-' + mode + '-' + menuFirst + '-' + delay,
            async ({ daddy, reply, menu, tick, beforeNextSend }) => {
              tick(-2);
              if (mode === 'decrease') await daddy.settings(group, { workerLimit: 4 });
              if (mode.startsWith('resume')) await daddy.pause(group);
              if (mode === 'clear')
                await daddy.settings(group, {
                  instructions: { daddy: {}, worker: { prompt: 'Old input' } },
                });
              tick(2);
              await reply('C', 'Reply C', 'final', null);
              tick(3);
              if (!menuFirst) {
                await b(reply);
                tick(-3);
              }
              if (delay) beforeNextSend(() => tick(delay));
              await menu(command);
              if (menuFirst) {
                tick(-2);
                await b(reply);
              }
              tick(3);
            },
            ['C', ...(menuFirst ? [label, 'B'] : ['B', label])],
          );
      for (const [view, label] of [
        ['settings', 'session merge'],
        ['languageView', 'language:ru'],
        ['taskDetails', 'task merge'],
      ])
        await runCase(
          '4796569630',
          'web-setting-view-' + view + '-' + menuFirst,
          async ({ daddy, store, reply, menu, tick }) => {
            await reply('C', 'Reply C', 'final', null);
            tick(5);
            if (view === 'settings') await daddy.settings(group, { autoMerge: true });
            if (view === 'languageView') setLocale(store, 'ru');
            if (view === 'taskDetails') daddy.taskAutoMerge(group, taskId, 'on');
            if (menuFirst) {
              tick(-4);
              await menu(view);
              tick(1);
              await b(reply);
            } else {
              tick(-3);
              await b(reply);
              tick(7);
              await menu(view);
            }
          },
          ['C', ...(menuFirst ? [label, 'B'] : ['B', label])],
          view === 'taskDetails' ? prepare(false) : undefined,
        );
      for (const [command, label] of [
        ['languageRu', 'language:ru'],
        ['languageEn', 'language:en'],
        ['session merge', 'session merge'],
        ['sessionMergeOff', 'session merge:off'],
        ['task merge', 'task merge'],
        ['taskMergeOff', 'task merge:old'],
        ['taskMergeInherit', 'task merge:old'],
      ])
        for (const delay of [1, 0])
          await runCase(
            '4796284147',
            'delayed-setting-button-' + command + '-' + menuFirst + '-' + delay,
            async ({ daddy, store, reply, menu, tick, beforeNextSend }) => {
              if (command.startsWith('language'))
                setLocale(store, command === 'languageRu' ? 'en' : 'ru');
              if (command === 'sessionMergeOff') await daddy.settings(group, { autoMerge: true });
              if (['taskMergeOff', 'taskMergeInherit'].includes(command))
                daddy.taskAutoMerge(group, taskId, 'on');
              await reply('C', 'Reply C', 'final', null);
              tick(3);
              if (!menuFirst) {
                await b(reply);
                tick(-3);
              }
              if (delay) beforeNextSend(() => tick(delay));
              await menu(command);
              if (menuFirst) {
                tick(-2);
                await b(reply);
              }
              tick(3);
            },
            ['C', ...(menuFirst ? [label, 'B'] : ['B', label])],
            command.toLowerCase().startsWith('task') ? prepare(false) : undefined,
          );
      for (const [command, label] of [
        ['languageRu', 'language:ru'],
        ['languageEn', 'language:en'],
        ['session merge', 'session merge'],
        ['sessionMergeOff', 'session merge:off'],
        ['task merge', 'task merge'],
        ['taskMergeOff', 'task merge:old'],
      ])
        for (const rollback of [true, false])
          await runCase(
            '4795768617',
            'setting-button-clock-' + command + '-' + menuFirst + '-' + rollback,
            async ({ daddy, store, reply, menu, tick }) => {
              if (command.startsWith('language'))
                setLocale(store, command === 'languageRu' ? 'en' : 'ru');
              if (command === 'sessionMergeOff') await daddy.settings(group, { autoMerge: true });
              if (command === 'taskMergeOff') daddy.taskAutoMerge(group, taskId, 'on');
              await reply('C', 'Reply C', 'final', null);
              tick(3);
              if (menuFirst) await menu(command);
              else await b(reply);
              tick(rollback ? -3 : 1);
              if (menuFirst) await b(reply);
              else await menu(command);
              tick(3);
            },
            ['C', ...(menuFirst ? [label, 'B'] : ['B', label])],
            command.toLowerCase().startsWith('task') ? prepare(false) : undefined,
          );
      await runCase(
        '4795771791',
        'rename-after-copies-' + menuFirst,
        async ({ daddy, menu, advance, reply }) => {
          await menu('arcadiaPicker');
          daddy.rename(group, 'Recovered title');
          daddy.rename(group, 'Session');
          advance();
          await menu('repoCopies');
          advance();
          if (!menuFirst) await b(reply);
          await menu('rename');
          if (menuFirst) await b(reply);
        },
        ['/status', 'repo copies', ...(menuFirst ? ['/rename', 'B'] : ['B', '/rename'])],
      );
      for (const [from, to] of [
        ['en', 'ru'],
        ['ru', 'en'],
      ])
        await runCase(
          '4795771791',
          'locale-copies-' + from + '-' + menuFirst,
          async ({ store, menu, advance, reply }) => {
            setLocale(store, from);
            await menu('arcadiaPicker');
            advance();
            if (!menuFirst) await b(reply);
            setLocale(store, to);
            await menu('repoCopies');
            if (menuFirst) await b(reply);
          },
          ['/status', ...(menuFirst ? ['repo copies', 'B'] : ['B', 'repo copies'])],
        );
      const repo = async (menu) => {
        await menu('repoPicker');
        await menu('repoUse');
      };
      await runCase(
        '4795448431',
        'rename-after-stale-repo-' + menuFirst,
        async ({ daddy, menu, advance, reply }) => {
          await repo(menu);
          daddy.rename(group, 'Recovered title');
          daddy.rename(group, 'Session');
          advance();
          await menu('repoRepeat');
          advance();
          if (!menuFirst) await b(reply);
          await menu('rename');
          if (menuFirst) await b(reply);
        },
        [
          '/status',
          '/status',
          'expired repo',
          ...(menuFirst ? ['/rename', 'B'] : ['B', '/rename']),
        ],
      );
      for (const [from, to] of [
        ['en', 'ru'],
        ['ru', 'en'],
      ])
        await runCase(
          '4795448431',
          'locale-stale-repo-' + from + '-' + menuFirst,
          async ({ store, menu, reply, advance }) => {
            setLocale(store, from);
            await repo(menu);
            advance();
            if (!menuFirst) await b(reply);
            setLocale(store, to);
            await menu('repoRepeat');
            if (menuFirst) await b(reply);
          },
          ['/status', '/status', ...(menuFirst ? ['expired repo', 'B'] : ['B', 'expired repo'])],
        );
      for (const rollbackAfterTransition of [false, true]) {
        await runCase(
          '4793998063',
          'notice-clock-' + rollbackAfterTransition + '-' + menuFirst,
          async ({ taskQuestion, taskChat, daddy, menu, notify, reply, tick, advance }) => {
            await taskQuestion('Which version?', false);
            await daddy.settings(group, {
              instructions: { daddy: {}, worker: { prompt: 'Earlier value' } },
            });
            advance();
            await taskChat('author');
            if (!rollbackAfterTransition) tick(-1);
            const event = await taskQuestion('Which fixture?', false);
            if (rollbackAfterTransition) tick(-1);
            await notify(event);
            await menu('instructionList');
            tick(2);
            if (!menuFirst) await b(reply);
            await menu('instructions');
            if (menuFirst) await b(reply);
          },
          [
            'question',
            'instructions:old',
            ...(menuFirst ? ['instructions', 'B'] : ['B', 'instructions']),
          ],
          prepare(true),
        );
      }
      for (const rollbackAfterTransition of [false, true]) {
        await runCase(
          '4794473834',
          'notice-overlap-' + rollbackAfterTransition + '-' + menuFirst,
          async ({
            taskQuestion,
            taskChat,
            claimChat,
            daddy,
            menu,
            notify,
            reply,
            tick,
            advance,
          }) => {
            const first = claimChat('implement');
            assert.ok(first);
            await taskChat('author');
            await taskQuestion('Which version?', false, first.id);
            await daddy.settings(group, {
              instructions: { daddy: {}, worker: { prompt: 'Earlier value' } },
            });
            advance();
            if (!rollbackAfterTransition) tick(-1);
            const event = await taskQuestion('Which fixture?', false);
            if (rollbackAfterTransition) tick(-1);
            await notify(event);
            await menu('instructionList');
            tick(2);
            if (!menuFirst) await b(reply);
            await menu('instructions');
            if (menuFirst) await b(reply);
          },
          [
            'question',
            'instructions:old',
            ...(menuFirst ? ['instructions', 'B'] : ['B', 'instructions']),
          ],
          prepare(true),
        );
      }
      for (const view of ['queueList', 'status', 'board', 'taskDetails']) {
        const label =
          view === 'board' ? 'resume' : view === 'taskDetails' ? 'task merge:old' : '/status';
        for (const phase of [
          'implement',
          'second question',
          'multiline question',
          'shared first paragraph',
        ]) {
          if (phase !== 'implement' && !['queueList', 'taskDetails'].includes(view)) continue;
          await runCase(
            phase === 'shared first paragraph'
              ? '4795060241'
              : phase === 'multiline question'
                ? '4794473580'
                : '4793997803',
            'task-' + phase + '-' + view + '-' + menuFirst,
            async ({ taskQuestion, taskChat, implementTask, claimChat, menu, reply }) => {
              if (phase !== 'implement') {
                await taskChat('author');
                await taskQuestion(
                  phase === 'shared first paragraph' ? 'Which fixture?' : 'Which version?',
                  false,
                );
                await taskChat('author');
              }
              if (!menuFirst) await b(reply);
              if (phase === 'implement') {
                await implementTask();
                claimChat('implement');
              } else
                await taskQuestion(
                  phase !== 'second question'
                    ? 'Which fixture?\n\nKeep the archive.'
                    : 'Which fixture?',
                  false,
                );
              await menu(view);
              if (menuFirst) await b(reply);
            },
            menuFirst
              ? [phase === 'second question' && view === 'queueList' ? 'question' : label, 'B']
              : ['B', phase === 'second question' && view === 'queueList' ? 'question' : label],
            prepare(false),
          );
        }
      }
      for (const view of ['queueList', 'taskDetails'])
        await runCase(
          '4795449597',
          'task-multiline-title-' + view + '-' + menuFirst,
          async ({ store, taskChat, taskQuestion, menu, reply }) => {
            store.saveTask({ ...store.getTask(taskId), title: 'Existing task\nSecond line' });
            await taskChat('author');
            await taskQuestion('Which fixture?', false);
            await taskChat('author');
            if (!menuFirst) await b(reply);
            await taskQuestion('Which fixture?\n\nKeep the archive.', false);
            await menu(view);
            if (menuFirst) await b(reply);
          },
          menuFirst
            ? [view === 'queueList' ? '/status' : 'task merge:old', 'B']
            : ['B', view === 'queueList' ? '/status' : 'task merge:old'],
          prepare(false),
        );
      for (const prior of privateChat
        ? [
            'renameHelp',
            'workerHelp',
            'workspaces',
            'taskHelp',
            'limits',
            'resetPreview',
            'repoPicker',
            'repoUse',
            'limitsUnavailable',
          ]
        : [
            'renameHelp',
            'workerHelp',
            'cleanupHelp',
            'updatesHelp',
            'groupHelp',
            'taskHelp',
            'limits',
            'resetPreview',
            'repoPicker',
            'repoUse',
            'limitsUnavailable',
          ]) {
        await runCase(
          ['repoUse', 'limitsUnavailable'].includes(prior)
            ? '4795059841'
            : ['resetPreview', 'repoPicker'].includes(prior)
              ? '4794473352'
              : ['taskHelp', 'limits'].includes(prior)
                ? '4793997548'
                : '4793366359',
          'rename-after-' + prior + '-' + menuFirst,
          async ({ daddy, menu, advance, reply }) => {
            if (prior === 'repoUse') await menu('repoPicker');
            daddy.rename(group, 'Recovered title');
            daddy.rename(group, 'Session');
            advance();
            await menu(prior);
            advance();
            if (!menuFirst) await b(reply);
            await menu('rename');
            if (menuFirst) await b(reply);
          },
          [
            ...(prior === 'repoUse' ? ['/status'] : []),
            '/status',
            ...(menuFirst ? ['/rename', 'B'] : ['B', '/rename']),
          ],
        );
        for (const [from, to] of [
          ['en', 'ru'],
          ['ru', 'en'],
        ])
          await runCase(
            ['repoUse', 'limitsUnavailable'].includes(prior)
              ? '4795059841'
              : ['resetPreview', 'repoPicker'].includes(prior)
                ? '4794473352'
                : ['taskHelp', 'limits'].includes(prior)
                  ? '4793997548'
                  : '4793366359',
            'locale-prompt-' + prior + '-' + from + '-' + menuFirst,
            async ({ store, advance, menu, reply }) => {
              if (prior === 'repoUse') await menu('repoPicker');
              setLocale(store, from);
              advance();
              if (!menuFirst) await b(reply);
              setLocale(store, to);
              await menu(prior);
              if (menuFirst) await b(reply);
            },
            [
              ...(prior === 'repoUse' ? ['/status'] : []),
              ...(menuFirst ? ['/status', 'B'] : ['B', '/status']),
            ],
          );
      }
      for (const phase of ['queued', 'running', 'question']) {
        for (const view of ['queueList', 'status', 'board', 'taskDetails']) {
          const label =
            view === 'board' ? 'resume' : view === 'taskDetails' ? 'task merge:old' : '/status';
          await runCase(
            '4793366677',
            'task-' + phase + '-' + view + '-' + menuFirst,
            async ({ taskChat, claimChat, taskQuestion, menu, reply }) => {
              if (!menuFirst) await b(reply);
              await taskChat('author');
              if (phase !== 'queued') claimChat();
              if (phase === 'question') await taskQuestion('Which input?', false);
              await menu(view);
              if (menuFirst) await b(reply);
            },
            menuFirst ? [label, 'B'] : ['B', label],
            prepare(false),
          );
        }
      }
    }
    for (const ownerLabel of ['👨‍💻 [daddy]', 'Owner']) {
      for (const answered of [true, false]) {
        const name =
          'mention-label-' + (ownerLabel === 'Owner' ? 'normal' : 'matching') + '-' + answered;
        if (!matches('4793367580', name)) continue;
        const calls = [];
        await runCase(
          '4793367580',
          name,
          async ({ reply, store, promote, ownerReply, advance }) => {
            await reply('C', 'Reply C', 'progress', 'next');
            if (!answered) await promote(false, false);
            await promote();
            store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
            if (answered) {
              advance();
              await ownerReply();
            }
          },
          undefined,
          undefined,
          {
            afterDeadline: true,
            replay: true,
            onCall: (method, body) => calls.push({ method, body }),
          },
          ownerLabel,
        );
        assert.equal(
          calls.filter(
            ({ method, body }) => method === 'sendMessage' && body.text.endsWith('Reply C'),
          ).length,
          1,
          name,
        );
        assert.equal(
          calls.filter(
            ({ method, body }) =>
              method === 'sendMessage' &&
              body.entities?.some(({ url }) => url === 'tg://user?id=7'),
          ).length,
          answered ? 0 : 1,
          '4793367580 ' + name,
        );
      }
    }
  }
  for (const privateChat of [false, true]) {
    for (const inputBeforeQuestion of [false, true]) {
      const label = 'acknowledged-final-' + inputBeforeQuestion;
      if (!matches('4793375045', label)) continue;
      const path = join(directory, 'round-20-' + label + '-' + privateChat);
      const state = await run(path, false, 0, 'recorded history', {
        privateChat,
        drain: true,
        history: async ({ store, reply, promote, ownerReply, tick, drain }) => {
          await reply('C', 'Reply C', 'progress', 'next');
          await promote(false, false);
          tick(10_001);
          await drain();
          if (inputBeforeQuestion) await ownerReply();
          tick(1);
          await promote();
          store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
        },
      });
      const plain = state.settings.find(({ value }) => value?.options?.key === 'turn:next').value;
      assert.equal(plain.status, 'sent', label);
      const id = plain.messages[0].id;
      const calls = [];
      await replay(path, 'A', true, false, {
        afterDeadline: true,
        replay: true,
        onCall: (method, body) => calls.push({ method, body }),
      });
      assert.equal(
        calls.filter(
          ({ method, body }) => method === 'sendMessage' && body.text.endsWith('Reply C'),
        ).length,
        0,
        label,
      );
      const mentions = calls.filter(
        ({ method, body }) =>
          method === 'sendMessage' && body.entities?.some(({ url }) => url === 'tg://user?id=7'),
      );
      assert.equal(mentions.length, 1, '4793375045 ' + label);
      assert.equal(mentions[0].body.reply_parameters?.message_id, id, label);
    }
  }
  for (const privateChat of [false, true]) {
    const mentions = (calls) =>
      calls.filter(
        ({ method, body }) =>
          method === 'sendMessage' && body.entities?.some(({ url }) => url === 'tg://user?id=7'),
      );
    for (const [finishes, input] of [0, 1, 2].flatMap((n) =>
      ['none', 'before', 'after'].map((input) => [n, input]),
    )) {
      const name = 'pending-final-' + finishes + '-' + input;
      const finding = finishes === 1 ? '4793998341' : '4794474016';
      if (!matches(finding, name)) continue;
      const path = join(directory, name + '-' + privateChat);
      await run(path, false, 0, 'recorded history', {
        privateChat,
        history: async ({ store, reply, promote, ownerReply, tick }) => {
          await reply('C', 'Reply C', 'progress', 'next');
          for (let i = 0; i < finishes; i++) await promote(false, false);
          if (input === 'before') await ownerReply();
          tick(1);
          await promote();
          if (input === 'after') {
            tick(1);
            await ownerReply();
          }
          store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
        },
      });
      const calls = [];
      await replay(path, 'A', true, false, {
        afterDeadline: true,
        replay: true,
        onCall: (method, body) => calls.push({ method, body }),
      });
      assert.equal(
        calls.filter(
          ({ method, body }) => method === 'sendMessage' && body.text.endsWith('Reply C'),
        ).length,
        1,
        name,
      );
      assert.equal(mentions(calls).length, input === 'after' ? 0 : 1, '4793998341 ' + name);
    }
    for (const mode of ['repeat', 'overwrite']) {
      const rollbackValues = mode === 'repeat' ? [false, true] : [false];
      for (const rollback of rollbackValues) {
        const name = 'question-boundary-' + mode + '-' + rollback;
        if (!matches('4795060590', name)) continue;
        const path = join(directory, name + '-' + privateChat);
        await run(path, false, 0, 'recorded history', {
          privateChat,
          async history({ store, reply, promote, ownerReply, tick }) {
            await reply('C', 'Reply C', 'progress', 'next');
            if (mode === 'overwrite') await ownerReply();
            tick(1);
            await promote();
            if (mode === 'repeat') {
              tick(1);
              await ownerReply();
              tick(rollback ? -2 : 1);
              await promote();
              if (rollback) tick(2);
            } else {
              tick(1);
              await reply('D', 'Reply D', 'progress', 'next');
            }
            store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
          },
        });
        const calls = [];
        await replay(path, 'A', true, false, {
          afterDeadline: true,
          replay: true,
          onCall: (method, body) => calls.push({ method, body }),
        });
        const replyCalls = calls.filter(
          ({ method, body }) => method === 'sendMessage' && body.text.endsWith('Reply C'),
        );
        assert.equal(replyCalls.length, 1, name);
        assert.equal(
          mentions(replyCalls).length,
          mode === 'overwrite' ? 1 : 0,
          '4795060590 ' + name,
        );
      }
    }
    for (const before of [true, false])
      for (const overwrite of [false, true]) {
        const name = 'question-tied-' + before + '-' + overwrite;
        if (!matches('4795458764', name)) continue;
        const path = join(directory, name + '-' + privateChat);
        const old = await run(path, false, 0, 'recorded history', {
          privateChat,
          async history({ store, reply, promote, ownerReply }) {
            await reply('C', 'Reply C', 'progress', 'next');
            await promote(false, false);
            await promote(false, false);
            if (before) await ownerReply();
            await promote();
            if (!before) await ownerReply();
            if (overwrite) await reply('D', 'Reply D', 'progress', 'next');
            store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
          },
        });
        const c = old.settings.find(({ value }) => value?.options?.key?.endsWith(':C:final'));
        const owner = old.settings.find(({ value }) => value?.content?.text.endsWith('Web reply'));
        assert.equal(c.value.createdAt, owner.value.createdAt, name);
        assert.equal(owner.slot < c.slot, before, name);
        const calls = [];
        await replay(path, 'A', true, false, {
          reopen: true,
          afterDeadline: true,
          replay: true,
          reminder: true,
          onCall: (method, body) => calls.push({ method, body }),
        });
        const cCalls = calls.filter(
          ({ method, body }) => method === 'sendMessage' && body.text.endsWith('Reply C'),
        );
        assert.equal(cCalls.length, before ? 2 : 1, '4795458764 ' + name);
        assert.equal(mentions(cCalls).length, before ? 2 : 0, name);
        assert.equal(
          cCalls.filter(({ body }) => /Reminder:|Напоминание/.test(body.text)).length,
          Number(before),
          name,
        );
      }
    for (const [scenario, before] of [
      ['interrupted', false],
      ['interrupted', true],
      ['rollback-owner', true],
      ['rollback-final', true],
    ]) {
      const name = 'question-interruption-' + scenario + '-' + before;
      if (!matches('4795792534', name)) continue;
      const path = join(directory, name + '-' + privateChat);
      const old = await run(path, false, 0, 'recorded history', {
        privateChat,
        async history({ store, reply, promote, ownerReply, beforeNextSend, tick }) {
          if (scenario !== 'interrupted') tick(2);
          await reply('C', 'Reply C', 'progress', 'next');
          if (scenario === 'interrupted') {
            if (before) await ownerReply();
            beforeNextSend(() => {
              throw new Error('Interrupted after notification reservation');
            });
            await promote();
            if (!before) await ownerReply();
          } else {
            tick(-2);
            await promote(false, false);
            await promote(false, false);
            tick(1);
            if (scenario === 'rollback-owner') await ownerReply();
            else await reply('D', 'Reply D', 'final', null);
            tick(-1);
          }
          await promote();
          store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
        },
      });
      const c = old.settings.find(({ value }) => value?.options?.key?.endsWith(':C:final'));
      assert.ok(
        c?.value.content.entities.some(({ url }) => url === 'tg://user?id=7'),
        name,
      );
      if (scenario === 'interrupted') {
        const input = old.settings.find(({ value }) => value?.content?.text.endsWith('Web reply'));
        assert.ok(input.slot < c.slot, name);
        const notice = old.notifications.find(({ id }) => id === c.value.options.notificationId);
        const inputNotice = old.notifications.find(
          ({ id }) => id === input.value.options.notificationId,
        );
        assert.equal(inputNotice.slot < notice.slot, before, name);
      }
      const calls = [];
      await replay(path, 'A', true, false, {
        reopen: true,
        afterDeadline: true,
        replay: true,
        reminder: true,
        onCall: (method, body) => calls.push({ method, body }),
      });
      const cCalls = calls.filter(
        ({ method, body }) => method === 'sendMessage' && body.text.endsWith('Reply C'),
      );
      assert.equal(cCalls.length, before ? 2 : 1, '4795792534 ' + name);
      assert.equal(mentions(cCalls).length, before ? 2 : 0, name);
      assert.equal(
        cCalls.filter(({ body }) => /Reminder:|Напоминание/.test(body.text)).length,
        Number(before),
        name,
      );
    }
    for (const mode of ['direct', 'repeated', 'promoted', 'new question'])
      for (const before of [false, true]) {
        const name = 'question-intervening-final-' + mode + '-' + before;
        if (!matches('4796288639', name)) continue;
        const path = join(directory, name + '-' + privateChat);
        const old = await run(path, false, 0, 'recorded history', {
          privateChat,
          async history({ store, reply, promote, notify, beforeNextSend, tick }) {
            if (before) tick(2);
            await reply('C', 'Reply C', 'progress', 'next');
            if (before) {
              tick(-2);
              await promote(false, false);
              await promote(false, false);
              tick(1);
            } else {
              beforeNextSend(() => {
                throw new Error('Interrupted after question reservation');
              });
              await promote();
            }
            if (mode === 'direct' || mode === 'new question')
              await reply('D', 'Reply D', 'final', null, mode === 'new question');
            else {
              await reply('D', 'Reply D', mode === 'promoted' ? 'progress' : 'final', 'separate');
              store.finishDaddyReply(group, 'Reply D', 'separate');
              await notify(store.events(group).at(-1));
            }
            if (before) tick(-1);
            await promote();
            store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
          },
        });
        const c = old.settings.find(({ value }) => value?.options?.key?.endsWith(':C:final'));
        const d = old.settings.find(({ value }) =>
          value?.options?.notificationId?.endsWith(':D:final'),
        );
        assert.ok(d.slot < c.slot, name);
        if (!before) {
          const cNotice = old.notifications.find(({ id }) => id === c.value.options.notificationId);
          const dNotice = old.notifications.find(({ id }) => id === d.value.options.notificationId);
          assert.ok(cNotice.slot < dNotice.slot, name);
        }
        const calls = [];
        await replay(path, 'A', true, false, {
          reopen: true,
          afterDeadline: true,
          replay: true,
          reminder: true,
          onCall: (method, body) => calls.push({ method, body }),
        });
        const cCalls = calls.filter(
          ({ method, body }) => method === 'sendMessage' && body.text.endsWith('Reply C'),
        );
        assert.equal(cCalls.length, before ? 2 : 1, '4796288639 ' + name);
        assert.equal(mentions(cCalls).length, before ? 2 : 0, name);
        const reminders = calls.filter(
          ({ method, body }) => method === 'sendMessage' && /Reminder:|Напоминание/.test(body.text),
        );
        assert.deepEqual(
          reminders.map(({ body }) => body.text.split('\n').at(-1)),
          before ? ['Reply C'] : mode === 'new question' ? ['Reply D'] : [],
          name,
        );
      }
    for (const newQuestion of [false, true])
      for (const before of [false, true]) {
        const name = 'question-delayed-retry-' + newQuestion + '-' + before;
        if (!matches('4796572634', name)) continue;
        const path = join(directory, name + '-' + privateChat);
        const old = await run(path, false, 0, 'recorded history', {
          privateChat,
          async history({ store, reply, promote, beforeNextSend, tick }) {
            await reply('C', 'Reply C', 'progress', 'next');
            const d = () => reply('D', 'Reply D', 'final', null, newQuestion);
            if (before) {
              await d();
              tick(1);
            }
            beforeNextSend(() => {
              throw new Error('Interrupted after notification reservation');
            });
            await promote();
            if (!before) {
              tick(1);
              await d();
            }
            tick(before ? 2 : 1);
            await promote();
            store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
          },
        });
        const c = old.settings.find(({ value }) => value?.options?.key?.endsWith(':C:final'));
        const cNotice = old.notifications.find(({ id }) => id === c.value.options.notificationId);
        const dNotice = old.notifications.find(({ id }) => id.endsWith(':D:final'));
        assert.equal(Date.parse(cNotice.at) + 2, c.value.createdAt, name);
        assert.equal(dNotice.slot < cNotice.slot, before, name);
        const calls = [];
        await replay(path, 'A', true, false, {
          reopen: true,
          afterDeadline: true,
          replay: true,
          reminder: true,
          onCall: (method, body) => calls.push({ method, body }),
        });
        const cCalls = calls.filter(
          ({ method, body }) => method === 'sendMessage' && body.text.endsWith('Reply C'),
        );
        assert.equal(cCalls.length, before ? 2 : 1, '4796572634 ' + name);
        assert.equal(mentions(cCalls).length, before ? 2 : 0, name);
        const reminders = calls.filter(
          ({ method, body }) => method === 'sendMessage' && /Reminder:|Напоминание/.test(body.text),
        );
        assert.deepEqual(
          reminders.map(({ body }) => body.text.split('\n').at(-1)),
          before ? ['Reply C'] : newQuestion ? ['Reply D'] : [],
          name,
        );
      }
    for (const mode of ['queued', 'sent', 'clock'])
      for (const nextQuestion of [false, true]) {
        const name = 'question-delivery-boundary-' + mode + '-' + nextQuestion;
        if (!matches('4796864095', name)) continue;
        const path = join(directory, name + '-' + privateChat);
        const old = await run(path, false, 0, 'recorded history', {
          privateChat,
          drain: mode === 'sent',
          async history({ store, reply, promote, beforeNextSend, afterNextTopic, tick, drain }) {
            await reply('C', 'Reply C', 'progress', 'next');
            if (mode !== 'clock') {
              beforeNextSend(() => {
                throw new Error('Interrupted after notification reservation');
              });
              await promote();
            }
            tick(1);
            await reply('D', 'Reply D', 'final', null, nextQuestion);
            if (mode === 'clock') {
              tick(3);
              afterNextTopic(() => tick(-2));
              beforeNextSend(() => tick(2));
            } else tick(1);
            await promote();
            store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
            if (mode === 'sent') {
              tick(10001);
              await drain();
            }
          },
        });
        const c = old.settings.find(({ value }) => value?.options?.key?.endsWith(':C:final'));
        const cNotice = old.notifications.find(({ id }) => id === c.value.options.notificationId);
        assert.equal(cNotice.status, mode === 'sent' ? 'sent' : 'queued', name);
        const calls = [];
        await replay(path, 'A', true, false, {
          reopen: true,
          afterDeadline: true,
          replay: true,
          reminder: true,
          onCall: (method, body) => calls.push({ method, body }),
        });
        const cCalls = calls.filter(
          ({ method, body }) => method === 'sendMessage' && body.text.endsWith('Reply C'),
        );
        assert.equal(
          cCalls.length,
          mode === 'sent' ? 0 : mode === 'clock' ? 2 : 1,
          '4796864095 ' + name,
        );
        assert.equal(mentions(cCalls).length, mode === 'clock' ? 2 : 0, name);
        const reminders = calls.filter(
          ({ method, body }) => method === 'sendMessage' && /Reminder:|Напоминание/.test(body.text),
        );
        assert.deepEqual(
          reminders.map(({ body }) => body.text.split('\n').at(-1)),
          mode === 'clock' ? ['Reply C'] : nextQuestion ? ['Reply D'] : [],
          name,
        );
      }
    const observeProgress = async (stage, store, notify, event) => {
      if (stage === 'journal') return;
      if (stage === 'pending')
        store.db.exec(`CREATE TEMP TRIGGER interrupt_progress BEFORE INSERT ON settings
          WHEN json_extract(NEW.value,'$.options.key') GLOB 'turn:*'
          BEGIN SELECT RAISE(ABORT, 'Interrupted writing Telegram progress'); END`);
      try {
        await notify(event);
      } finally {
        if (stage === 'pending') store.db.exec('DROP TRIGGER interrupt_progress');
      }
    };
    const coordinatorFor = (daddy, runSession, resources, prepare = async () => ({})) =>
      new Daddy(
        daddy.engine,
        daddy.workspaces,
        {},
        { reserveGroup: () => true, releaseGroup() {} },
        { runSession },
        resources,
        daddy.catalogue,
        { prepare, release: async () => {} },
      );
    const runTurn = async (coordinator, groupId = group) => {
      coordinator.tick();
      const run = coordinator.running.get(groupId);
      assert.ok(run);
      await run.done;
    };
    for (const [progress, interrupted] of ['pending', 'queued', 'journal'].flatMap((stage) => [
      [stage, false],
      [stage, true],
    ]))
      for (const input of [
        'between',
        'earlier',
        'later',
        'other-final',
        'other-progress',
        'direct-other',
        'direct-same',
        'direct-alone',
        'direct-later',
      ]) {
        const direct = input.startsWith('direct-');
        if (direct && progress !== 'journal') continue;
        if (interrupted && input === 'other-progress') continue;
        const name = [
          'question-progress-reservation',
          progress,
          input,
          ...(interrupted ? ['before-finished'] : []),
        ].join('-');
        if (!matches(direct ? '4896353892' : interrupted ? '4896103449' : '4895548626', name))
          continue;
        const path = join(directory, name + '-' + privateChat);
        const otherRun = input.startsWith('other-');
        const open =
          (direct && input !== 'direct-later') ||
          input === 'other-progress' ||
          input === 'earlier' ||
          input === 'between';
        let messageId;
        const old = await run(path, false, 0, 'recorded history', {
          privateChat,
          async history({ daddy, store, createTask, notify, ownerReply, tick }) {
            if (direct && input !== 'direct-alone') {
              const priorGroup = input === 'direct-other' ? secondGroup : group;
              if (priorGroup !== group)
                store.saveGroup({
                  ...store.getGroup(group),
                  id: priorGroup,
                  title: 'Other session',
                });
              const prior = coordinatorFor(
                daddy,
                async () => ({ status: 'completed', summary: 'Prior turn' }),
                () => ({ ok: true }),
              );
              prior.chat(priorGroup, 'Start prior');
              await runTurn(prior, priorGroup);
              assert.equal(store.events(priorGroup).at(-1)?.type, 'daddy.finished');
              tick(1);
            }
            const finishTurn = async (coordinator) => {
              if (!interrupted) {
                await runTurn(coordinator);
                assert.equal(store.events(group).at(-1)?.type, 'daddy.finished');
                return;
              }
              store.db.exec(`CREATE TEMP TRIGGER interrupt_finished BEFORE INSERT ON events
                WHEN NEW.type IN ('daddy.finished','daddy.internal_error')
                BEGIN SELECT RAISE(ABORT, 'Interrupted writing daddy.finished'); END`);
              try {
                await assert.rejects(runTurn(coordinator), /Interrupted writing daddy.finished/);
              } finally {
                store.db.exec('DROP TRIGGER interrupt_finished');
              }
              if (direct) messageId = store.events(group).at(-1)?.data.messageId;
              assert.equal(
                store
                  .daddyJobs(group)
                  .find(({ id }) => id === store.messageById(group, messageId)?.runId)?.status,
                'completed',
              );
              assert.equal(store.events(group).at(-1)?.type, 'daddy.message');
            };
            if (otherRun) {
              let resourcesOk = true;
              let attempts = 0;
              let sessions = 0;
              const coordinator = coordinatorFor(
                daddy,
                async ({ onAssistantMessage, signal }) => {
                  if (++sessions === 1) {
                    onAssistantMessage({ id: 'preview', text: 'Reply D' });
                    const event = store.events(group).at(-1);
                    messageId = event.data.messageId;
                    await observeProgress(progress, store, notify, event);
                    resourcesOk = false;
                    coordinator.tick();
                    resourcesOk = true;
                    throw signal.reason;
                  }
                  return sessions === 2
                    ? { status: 'needs_input', summary: 'Reply C', question: 'Reply C' }
                    : { status: 'completed', summary: 'Reply D' };
                },
                () => ({ ok: resourcesOk, reasons: ['Fixture resource pressure'] }),
                async () => {
                  if (++attempts === 2)
                    throw new AppError('workspace_capacity', 'Fixture capacity');
                  return {};
                },
              );
              coordinator.chat(group, 'Start D');
              await runTurn(coordinator);
              assert.equal(store.daddyJobs(group).at(-1).status, 'queued');
              tick(1);
              await runTurn(coordinator);
              assert.equal(store.daddyJobs(group).at(-1).status, 'queued');
              assert.match(store.daddyJobs(group).at(-1).error, /Fixture capacity/);
              createTask(group, { requestId: 'failed-task', requirements: 'Fixture task' });
              store.changes.on('event', coordinator.onEvent);
              daddy.engine.failJob(store.jobs(taskId).at(-1), new Error('Fixture task failed'));
              await new Promise((resolve) => setImmediate(resolve));
              tick(1500);
              await runTurn(coordinator);
              const question = store
                .events(group)
                .findLast(
                  ({ type, data }) =>
                    type === 'daddy.message' &&
                    store.messageById(group, data.messageId)?.needsReply,
                );
              assert.ok(question);
              await notify(question);
              if (input === 'other-final') {
                tick(31000);
                await finishTurn(coordinator);
                assert.equal(store.messageById(group, messageId)?.phase, 'final');
              }
              return;
            }
            const coordinator = coordinatorFor(
              daddy,
              async ({ onAssistantMessage }) => {
                tick(1);
                if (direct)
                  return { status: 'needs_input', summary: 'Reply C', question: 'Reply C' };
                if (input === 'earlier') await ownerReply(true);
                tick(1);
                onAssistantMessage({ id: 'preview', text: 'Reply C' });
                const event = store.events(group).at(-1);
                messageId = event.data.messageId;
                await observeProgress(progress, store, notify, event);
                tick(1);
                if (input === 'between') await ownerReply(true);
                tick(1);
                return { status: 'needs_input', summary: 'Reply C', question: 'Reply C' };
              },
              () => ({ ok: true }),
            );
            coordinator.chat(group, 'Start C');
            await finishTurn(coordinator);
            if (direct && !interrupted)
              messageId = store.events(group).findLast(({ type }) => type === 'daddy.message')
                ?.data.messageId;
            assert.equal(store.messageById(group, messageId)?.needsReply, true);
            if (input === 'later' || input === 'direct-later') {
              tick(1);
              await ownerReply(true);
              store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
            }
          },
        });
        const notice = old.notifications.find(({ id }) =>
          id.endsWith(':' + messageId + ':progress'),
        );
        assert.equal(notice?.status, progress === 'journal' ? undefined : progress, name);
        const calls = [];
        await replay(path, 'A', true, false, {
          reopen: true,
          afterDeadline: true,
          replay: true,
          reminder: true,
          onCall: (method, body) => calls.push({ method, body }),
        });
        const pings = mentions(calls);
        assert.equal(
          pings.filter(({ body }) => /Reminder:|Напоминание/.test(body.text)).length,
          open ? 1 : 0,
          name + ' reminder',
        );
        assert.equal(pings.length, open ? 2 : 0, name + ' mentions');
        for (const letter of otherRun ? ['C', 'D'] : ['C'])
          assert.ok(
            calls.some(
              ({ method, body }) =>
                method === 'sendMessage' && body.text.endsWith('Reply ' + letter),
            ),
            name + ' reply ' + letter,
          );
      }
    for (const stage of ['journal', 'pending', 'queued'])
      for (const ownerFirst of [true, false]) {
        const name = 'question-before-telegram-' + stage + '-' + ownerFirst;
        if (!matches('4895042115', name)) continue;
        const path = join(directory, name + '-' + privateChat);
        await run(path, false, 0, 'recorded history', {
          privateChat,
          async history({ store, reply, promote, ownerReply, beforeNextSend, tick }) {
            await reply('C', 'Reply C', 'progress', 'next');
            tick(1);
            if (ownerFirst) await ownerReply();
            tick(1);
            if (stage === 'pending')
              beforeNextSend(() => {
                throw new Error('Interrupted after notifying');
              });
            await promote(stage === 'journal');
            if (!ownerFirst) {
              tick(1);
              await ownerReply();
            }
            store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
          },
        });
        const calls = [];
        await replay(path, 'A', true, false, {
          reopen: true,
          afterDeadline: true,
          replay: true,
          reminder: true,
          onCall: (method, body) => calls.push({ method, body }),
        });
        const reminders = mentions(calls).filter(({ body }) =>
          /Reminder:|Напоминание/.test(body.text),
        );
        const initialMentions = mentions(calls).filter((call) => !reminders.includes(call));
        assert.equal(initialMentions.length, ownerFirst ? 1 : 0, name + ' initial mention');
        assert.deepEqual(
          reminders.map(({ body }) => body.text.split('\n').at(-1)),
          ownerFirst ? ['Reply C'] : [],
          name + ' reminder',
        );
        assert.ok(
          calls.some(
            ({ method, body }) => method === 'sendMessage' && body.text.endsWith('Reply C'),
          ),
          name,
        );
      }
    for (const stage of ['progress', 'journal', 'pending', 'queued']) {
      const name = 'question-before-run-completion-' + stage;
      if (!matches('4895090991', name)) continue;
      const path = join(directory, name + '-' + privateChat);
      await run(path, false, 0, 'recorded history', {
        privateChat,
        async history({ store, reply, notify, beforeNextSend, tick }) {
          await reply('D', 'Reply D', 'progress', 'older-run');
          tick(1);
          await reply('C', 'Reply C', 'final', null, true);
          store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
          if (stage === 'progress') return;
          tick(1);
          store.finishDaddyReply(group, 'Reply D', 'older-run');
          const finalized = store.events(group).at(-1);
          store.event(
            group,
            'daddy.finished',
            { status: 'completed', trigger: 'user' },
            'older-run',
          );
          if (stage === 'journal') return;
          if (stage === 'pending')
            beforeNextSend(() => {
              throw new Error('Interrupted after notifying');
            });
          await notify(finalized);
        },
      });
      const calls = [];
      await replay(path, 'A', true, false, {
        reopen: true,
        afterDeadline: true,
        replay: true,
        reminder: true,
        onCall: (method, body) => calls.push({ method, body }),
      });
      assert.equal(
        mentions(calls).filter(({ body }) => body.text.endsWith('Reply C')).length,
        stage === 'progress' ? 2 : 0,
        name,
      );
      for (const reply of ['C', 'D'])
        assert.ok(
          calls.some(
            ({ method, body }) => method === 'sendMessage' && body.text.endsWith('Reply ' + reply),
          ),
          name,
        );
    }
    for (const sent of [false, true])
      for (const input of ['between', 'earlier', 'later']) {
        const name = 'question-owner-input-' + sent + '-' + input;
        if (!matches('4796866284', name)) continue;
        const path = join(directory, name + '-' + privateChat);
        const old = await run(path, false, 0, 'recorded history', {
          privateChat,
          drain: sent,
          async history({ store, reply, promote, ownerReply, tick, drain }) {
            if (input === 'earlier') {
              await ownerReply();
              tick(1);
            }
            await reply('C', 'Reply C', 'progress', 'next');
            tick(1);
            if (input === 'between') {
              await ownerReply();
              tick(1);
            }
            await promote();
            if (input === 'later') {
              tick(1);
              await ownerReply();
            }
            store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
            if (sent) {
              tick(10001);
              await drain();
            }
          },
        });
        const calls = [];
        await replay(path, 'A', true, false, {
          reopen: true,
          afterDeadline: true,
          replay: true,
          reminder: true,
          onCall: (method, body) => calls.push({ method, body }),
        });
        const reminders = calls.filter(
          ({ method, body }) => method === 'sendMessage' && /Reminder:|Напоминание/.test(body.text),
        );
        assert.deepEqual(
          reminders.map(({ body }) => body.text.split('\n').at(-1)),
          input === 'later' ? [] : ['Reply C'],
          '4796866284 ' + name,
        );
        const pings = mentions(calls).filter(
          ({ body }) => !/Reminder:|Напоминание/.test(body.text),
        );
        const publicReplies = calls.filter(
          ({ method, body }) =>
            method === 'sendMessage' &&
            body.text.endsWith('Reply C') &&
            !/Reminder:|Напоминание/.test(body.text),
        );
        assert.equal(publicReplies.length, sent ? 0 : 1, name);
        if (sent && input === 'between') {
          const receipt = old.settings.find(({ value }) =>
            value?.options?.notificationId?.endsWith(':C:final'),
          );
          assert.equal(
            pings[0]?.body.reply_parameters?.message_id,
            receipt.value.messages[0].id,
            name,
          );
        }
        // The old delivery can already have acknowledged the mention if the
        // owner's earlier input preceded even the original progress.
        assert.equal(
          pings.length,
          input === 'later' || (sent && input === 'earlier') ? 0 : 1,
          name,
        );
      }
    for (const closes of [true, false]) {
      const name = 'pre-finalized-' + closes;
      if (!matches('4794474255', name)) continue;
      const path = join(directory, name + '-' + privateChat);
      await run(path, false, 0, 'recorded history', { privateChat, history: async () => {} });
      await replay(path, 'A', true, false, {
        reader: preFinalized,
        replay: true,
        async afterDrain(store, workspace, delivery) {
          store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
          const notify = async () => {
            workspace.onEvent(store.events(group).at(-1));
            await workspace.pending;
            await delivery.flush();
          };
          store.daddyMessage(group, 'agent', 'Working', 'work', undefined, { phase: 'progress' });
          await notify();
          if (!closes) {
            store.finishDaddyReply(group, 'Working', 'work');
            await notify();
          }
          clock++;
          store.daddyMessage(group, 'agent', 'Question?', 'q', undefined, { phase: 'progress' });
          store.finishDaddyReply(group, 'Question?', 'q', true);
          clock++;
          store.finishDaddyReply(group, 'Working', 'work');
          await notify();
        },
      });
      const calls = [];
      await replay(path, 'A', true, false, {
        afterDeadline: true,
        replay: true,
        reminder: true,
        onCall: (method, body) => calls.push({ method, body }),
      });
      assert.equal(mentions(calls).length, closes ? 0 : 2, '4794474255 ' + name);
    }
    for (const previous of ['question', 'final']) {
      const name = 'legacy-reminder-' + previous;
      if (!matches('4794474016', name)) continue;
      const path = join(directory, name + '-' + privateChat);
      await run(path, false, 0, 'recorded history', {
        privateChat,
        async history({ store, reply, promote, tick }) {
          await reply('C', 'Reply C', 'progress', 'next');
          tick(1);
          await reply('B', 'First?', 'final', 'first', previous === 'question');
          tick(1);
          await promote();
          store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
        },
      });
      await replay(path, 'A', true, false, { afterDeadline: true, replay: true });
      const calls = [];
      await replay(path, 'A', true, false, {
        afterDeadline: true,
        replay: true,
        reminder: true,
        onCall: (method, body) => calls.push({ method, body }),
      });
      const reminders = mentions(calls).filter(({ body }) =>
        /Reminder:|Напоминание/.test(body.text),
      );
      assert.equal(reminders.length, 1, '4794474016 ' + name);
      assert.match(reminders[0].body.text, /Reply C$/);
    }
    for (const previous of ['question', 'final', 'direct']) {
      const name = 'remind-most-recent-' + previous;
      if (!matches('4793998841', name)) continue;
      const path = join(directory, name + '-' + privateChat);
      await run(path, false, 0, 'recorded history', { privateChat, history: async () => {} });
      const calls = [];
      await replay(path, 'A', true, false, {
        replay: true,
        initialize(store) {
          store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
          if (previous !== 'direct')
            store.daddyMessage(group, 'agent', 'Second?', 'second', undefined, {
              phase: 'progress',
            });
          store.finishDaddyReply(group, 'First?', 'first', previous !== 'final');
          store.finishDaddyReply(group, 'Second?', 'second', true);
        },
      });
      await replay(path, 'A', true, false, {
        afterDeadline: true,
        replay: true,
        reminder: true,
        onCall: (method, body) => calls.push({ method, body }),
      });
      const reminders = mentions(calls).filter(({ body }) =>
        /Reminder:|Напоминание/.test(body.text),
      );
      assert.equal(reminders.length, 1, '4793998841 ' + name);
      assert.match(reminders[0].body.text, /Second\?$/, name);
    }
    for (const after of ['nothing', 'duplicate', 'owner']) {
      const name = 'question-after-' + after;
      if (!matches('4793998627', name)) continue;
      const path = join(directory, name + '-' + privateChat);
      await run(path, false, 0, 'recorded history', { privateChat, history: async () => {} });
      const calls = [];
      await replay(path, 'A', true, false, {
        replay: true,
        async afterDrain(store, workspace, delivery) {
          const notify = async (event = store.events(group).at(-1)) => {
            workspace.onEvent(event);
            await workspace.pending;
            await delivery.flush();
          };
          store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
          const older = store.finishDaddyReply(group, 'Old final', 'old');
          await notify();
          store.daddyMessage(group, 'agent', 'New question?', 'new', undefined, {
            phase: 'progress',
          });
          await notify();
          store.finishDaddyReply(group, 'New question?', 'new', true);
          const questionEvent = store.events(group).at(-1);
          if (after === 'duplicate')
            assert.equal(store.finishDaddyReply(group, 'Old final', 'old').id, older.id);
          else if (after === 'owner') store.daddyMessage(group, 'user', 'Already answered');
          await notify(questionEvent);
        },
        onCall: (method, body, id) => calls.push({ method, body, id }),
      });
      const sentMentions = mentions(calls);
      assert.equal(sentMentions.length, after === 'owner' ? 0 : 1, '4793998627 ' + name);
      if (after !== 'owner') {
        const original = calls.find(
          ({ method, body }) => method === 'sendMessage' && body.text.endsWith('New question?'),
        );
        assert.equal(sentMentions[0].body.reply_parameters?.message_id, original.id);
      }
    }
  }
  for (const after of [false, true]) {
    const name = 'open-reminder-scan-' + after;
    if (!matches('4795061104', name)) continue;
    const path = join(directory, name);
    await run(path, false, 0, 'recorded history', { privateChat: true, history: async () => {} });
    const calls = [];
    await replay(path, 'A', true, false, {
      replay: true,
      skipHistory: true,
      afterDeadline: true,
      reminder: true,
      async afterDrain(store, workspace, delivery) {
        store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
        const fill = () =>
          store.transaction(() => {
            for (let i = 0; i < 1500; i++)
              store.daddyMessage(group, 'agent', 'Working ' + i, 'work', undefined, {
                phase: 'progress',
              });
          });
        if (!after) fill();
        store.finishDaddyReply(group, 'Which option?', 'question', true);
        workspace.onEvent(store.events(group, 0, 5000).at(-1));
        await workspace.pending;
        await delivery.flush();
        if (after) fill();
      },
      onReminderTurn(ms) {
        assert.ok(ms < 350, '4795061104 ' + name + ' blocked for ' + ms.toFixed(0) + ' ms');
      },
      onCall(method, body) {
        if (method === 'sendMessage' && /Reminder:|Напоминание/.test(body.text)) calls.push(body);
      },
    });
    assert.equal(calls.length, 1, name);
    assert.match(calls[0].text, /Which option\?$/);
  }
  let untiedStartup;
  for (const [size, tied] of [
    [1600, false],
    [800, true],
    [1600, true],
  ]) {
    const name = 'question-startup-' + size + '-' + tied;
    if (!matches('4796290817', name)) continue;
    const path = join(directory, name);
    await run(path, false, 0, 'recorded history', {
      privateChat: true,
      async history({ store, reply, notify, tick }) {
        const lastEvent = store.db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM events');
        for (let i = 0; i < 10; i++) {
          const runId = 'question-run-' + i;
          const text = 'Question ' + i;
          await reply('perf-' + i, text, 'progress', runId);
          for (const needsReply of [false, false, true]) {
            if (!tied) tick(1);
            const after = lastEvent.get().id;
            store.finishDaddyReply(group, text, runId, needsReply);
            await notify(store.events(group, after, 1)[0]);
          }
        }
        for (let i = 0; i < size; i++) {
          const after = lastEvent.get().id;
          store.daddyMessage(group, 'user', 'Owner reply ' + i);
          await notify(store.events(group, after, 1)[0]);
        }
      },
    });
    const { Store: CurrentStore } = await import(
      replayRevision ? pinned('src/core/store.ts', replayRevision) : '../../src/core/store.ts'
    );
    const { TelegramDelivery } = await import(
      replayRevision
        ? pinned('src/integrations/telegram-delivery.ts', replayRevision)
        : '../../src/integrations/telegram-delivery.ts'
    );
    const store = new CurrentStore(path);
    try {
      const start = performance.now();
      const delivery = new TelegramDelivery(
        store,
        {
          call: async () => assert.fail('Expected restore before sending'),
        },
        'offline_fixture:local',
        () => clock,
      );
      const elapsed = performance.now() - start;
      console.log(name + ' ' + elapsed.toFixed(0) + ' ms');
      if (!tied) untiedStartup = elapsed;
      // The control includes opening the same sized queue and SQLite writes
      // on this host. Only the matching event timestamps add migration work.
      const limit = Math.max(2500, 2 * (untiedStartup ?? 0) + 500);
      if (tied)
        assert.ok(elapsed < limit, '4796290817 ' + name + ' took ' + elapsed.toFixed(0) + ' ms');
      assert.ok(store.messageById(group, 'perf-9').questionStartedEvent, name);
      await delivery.stop();
    } finally {
      store.close();
    }
  }
  for (const size of [2000, 130000]) {
    const name = 'backlog-' + size;
    if (!matches('4795061553', name)) continue;
    const path = join(directory, name);
    await run(path, false, 0, 'recorded history', {
      history: async ({ reply }) => reply('B', 'Reply B', 'final'),
    });
    const { Store: CurrentStore } = await import(
      replayRevision ? pinned('src/core/store.ts', replayRevision) : '../../src/core/store.ts'
    );
    const { TelegramDelivery } = await import(
      replayRevision
        ? pinned('src/integrations/telegram-delivery.ts', replayRevision)
        : '../../src/integrations/telegram-delivery.ts'
    );
    const store = new CurrentStore(path);
    try {
      const { value } = store.db
        .prepare("SELECT value FROM settings WHERE json_extract(value,'$.options.key')='flood'")
        .get();
      store.db
        .prepare(
          `WITH RECURSIVE rows(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM rows WHERE i<?)
        INSERT INTO settings(key,value) SELECT 'telegram.delivery:backlog-'||i,
          json_set(?,'$.id','backlog-'||i,'$.options.key','backlog-'||i) FROM rows`,
        )
        .run(size, value);
      const delivery = new TelegramDelivery(
        store,
        {
          call: async () => assert.fail('Restoration must finish before sending'),
        },
        'offline_fixture:local',
        () => clock,
      );
      const notice = store.db
        .prepare("SELECT value FROM settings WHERE json_extract(value,'$.options.key')='dialog:B'")
        .get();
      assert.equal(JSON.parse(notice.value).content.text.endsWith('Reply B'), true, name);
      await delivery.stop();
    } finally {
      store.close();
    }
  }
  if (matches('4794474462', 'answered-reminder-scan')) {
    const path = join(directory, 'answered-reminder-scan');
    await run(path, false, 0, 'recorded history', { privateChat: true, history: async () => {} });
    let count = 0;
    for (const size of [1500, 3000]) {
      const calls = [];
      await replay(path, 'A', true, false, {
        afterDeadline: true,
        replay: true,
        skipHistory: true,
        reminder: true,
        initialize(store) {
          store.saveGroup({ ...store.getGroup(group), daddyState: 'needs_input' });
          store.transaction(() => {
            for (; count < size; count++) {
              store.finishDaddyReply(group, 'Question ' + count, 'question-' + count, true);
              store.daddyMessage(group, 'user', 'Answer ' + count);
            }
          });
        },
        onReminderScan(ms) {
          assert.ok(
            ms < 350,
            '4794474462 remindOwners blocked for ' + ms.toFixed(0) + ' ms at ' + size,
          );
        },
        onCall(method, body) {
          if (method === 'sendMessage' && /Reminder:|Напоминание/.test(body.text)) calls.push(body);
        },
      });
      assert.deepEqual(calls, []);
    }
  }
  if (
    !selected ||
    ['4792844946', '4792844946 drained', '4792851190', '4793366022'].includes(selected)
  ) {
    const { TelegramDelivery: Reader } = await import(
      replayRevision
        ? pinned('src/integrations/telegram-delivery.ts', replayRevision)
        : '../../src/integrations/telegram-delivery.ts'
    );
    const { Store: CurrentStore } = await import(
      replayRevision ? pinned('src/core/store.ts', replayRevision) : '../../src/core/store.ts'
    );
    for (const revision of [clockWriter, ...recoveryWriters]) {
      const { TelegramDelivery: Writer } = await import(
        pinned('src/integrations/telegram-delivery.ts', revision)
      );
      const { Store: WriterStore } = await import(pinned('src/core/store.ts', revision));
      for (const route of [{ chatId: 7 }, { chatId: -10042, threadId: 17 }]) {
        for (const mode of ['after deadline', 'drained', 'edit waited', 'clock rollback']) {
          if (mode === 'edit waited' && revision !== recoveryWriters[0]) continue;
          if (selected === '4793366022' && !['edit waited', 'drained'].includes(mode)) continue;
          if (revision === clockWriter && mode !== 'clock rollback') continue;
          if (selected === '4792844946 drained' && mode !== 'drained') continue;
          if (selected === '4792851190' && mode !== 'clock rollback') continue;
          if (selected?.startsWith('4792844946') && mode === 'clock rollback') continue;
          for (const menuFirst of ['drained', 'edit waited'].includes(mode)
            ? [false]
            : [false, true]) {
            clock = at;
            const name = [revision.slice(0, 8), route.chatId, mode, menuFirst].join('-');
            const old = new WriterStore(join(directory, 'old-' + name));
            const snapshotPath = join(directory, 'upgraded-' + name);
            old.setSetting('telegram.pairing', { userId: 7, chatId: 7 });
            if (route.threadId || mode === 'edit waited')
              old.setSetting('telegram.group', { chatId: -10042, ownerId: 7 });
            let hang;
            let flood = true;
            const card = (text) => ({ text, entities: [] });
            const menu = (writer, text) =>
              writer.send(route, card(text), { key: text, requestedMenu: true });
            const oldDelivery = new Writer(
              old,
              {
                async call(method, body, signal) {
                  if (body.text === '/help' && flood) {
                    flood = false;
                    throw Object.assign(new Error('Flood wait'), {
                      retryAfter: 10,
                      telegramStatus: 429,
                    });
                  }
                  if (hang && (mode !== 'edit waited' || method === 'editMessageText'))
                    await new Promise((_, reject) =>
                      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
                    );
                  return { message_id: body.text === 'old status' ? 101 : 102 };
                },
              },
              'upgrade-fixture',
              () => clock,
            );
            let restored, next;
            let releaseEdit;
            let inFlight;
            try {
              const edit = ['drained', 'edit waited'].includes(mode);
              if (edit)
                await oldDelivery.send(route, card('old status'), { key: 'status', replace: true });
              if (mode === 'edit waited')
                await oldDelivery.send(
                  route.threadId ? { chatId: 7 } : { chatId: -10042 },
                  card('/help'),
                  { key: 'other-rate-limit', requestedMenu: true },
                );
              else await menu(oldDelivery, '/help');
              await oldDelivery.flush();
              const deadline = at + 10_000;
              if (edit) {
                if (mode === 'drained') {
                  clock = deadline + 1;
                  await oldDelivery.flush();
                } else clock = deadline - 1;
                hang = true;
                oldDelivery.start();
                inFlight = oldDelivery.send(route, card('new status'), {
                  key: 'status',
                  replace: true,
                });
              } else {
                if (mode === 'clock rollback') clock = deadline - 20;
                else {
                  clock = deadline + 1;
                  hang = true;
                  oldDelivery.start();
                  await new Promise(setImmediate);
                }
                if (menuFirst) await menu(oldDelivery, '/queue');
                if (mode === 'clock rollback' && menuFirst) clock--;
                inFlight = oldDelivery.send(route, card('B'), { key: 'B' });
                if (mode === 'clock rollback' && !menuFirst) clock--;
                if (!menuFirst) await menu(oldDelivery, '/queue');
              }
              await new Promise(setImmediate);
              if (mode === 'edit waited') {
                clock = deadline + 1;
                void oldDelivery.flush();
                await new Promise(setImmediate);
              }
              const stored = old.db
                .prepare(
                  `SELECT value FROM settings WHERE key GLOB 'telegram.delivery:*'
                 AND json_extract(value,'$.status') IN ('queued','sending') ORDER BY rowid`,
                )
                .all()
                .map(({ value }) => JSON.parse(value));
              if (edit) {
                assert.equal(stored.length, 1, name);
                assert.equal(stored[0].messages[0].id, 101, name);
              } else {
                assert.deepEqual(
                  stored.map(({ content }) => content.text),
                  menuFirst ? ['/help', '/queue', 'B'] : ['/help', 'B', '/queue'],
                  name,
                );
                assert.ok(
                  stored.every(({ messages }) => messages.length === 0),
                  name,
                );
              }
              old.db.prepare('VACUUM INTO ?').run(snapshotPath);
              await oldDelivery.stop();
              await inFlight;
              restored = new CurrentStore(snapshotPath);
              const calls = [];
              const holdEdit = new Promise((resolve) => {
                releaseEdit = resolve;
              });
              let nativeId = 101;
              next = new Reader(
                restored,
                {
                  async call(method, body) {
                    if (method === 'editMessageText') {
                      assert.equal(body.message_id, 101);
                      await holdEdit;
                      return true;
                    }
                    calls.push([body.text, ++nativeId]);
                    return { message_id: nativeId };
                  },
                },
                'upgrade-fixture',
                () => clock,
              );
              clock = Math.max(clock, deadline);
              if (edit) {
                next.start();
                await new Promise(setImmediate);
                await menu(next, '/queue');
                await new Promise(setImmediate);
                assert.deepEqual(
                  calls,
                  mode === 'edit waited' ? [] : [['/queue', 102]],
                  '4793366022 ' + name,
                );
                releaseEdit();
                await next.flush();
                assert.deepEqual(calls, [['/queue', 102]], name);
              } else {
                await next.flush();
                const order = menuFirst ? ['/help', '/queue', 'B'] : ['/help', 'B', '/queue'];
                assert.deepEqual(
                  calls,
                  order.map((text, index) => [text, 102 + index]),
                  (mode === 'clock rollback' ? '4792851190 ' : '4792844946 ') + name,
                );
              }
            } finally {
              releaseEdit?.();
              await next?.stop();
              restored?.close();
              await oldDelivery.stop();
              await inFlight;
              old.close();
            }
          }
        }
      }
    }
  }
  if (
    !selected ||
    /^479(3997277|4473091|5059445|5447059|5770037|6286205|6571240|6858334)/.test(selected) ||
    /^4895047647/.test(selected)
  ) {
    const { TelegramDelivery: Writer } = await import(
      pinned('src/integrations/telegram-delivery.ts', recoveryWriters[0])
    );
    const { Store: WriterStore } = await import(pinned('src/core/store.ts', recoveryWriters[0]));
    const { Telegram: ReaderBot, TelegramApi: ReaderApi } = await import(
      replayRevision
        ? pinned('src/integrations/telegram.ts', replayRevision)
        : '../../src/integrations/telegram.ts'
    );
    const { Store: ReaderStore } = await import(
      replayRevision ? pinned('src/core/store.ts', replayRevision) : '../../src/core/store.ts'
    );
    for (const route of [{ chatId: 7 }, { chatId: -10042, threadId: 17 }]) {
      for (const [
        waited,
        boundary,
        unconfirmed,
        edited,
        preconfirmed,
        editBefore,
        splitEdit,
        peerState,
        beforeFirstEdit,
      ] of [
        [false, false],
        [false, true],
        [true, false],
        [false, true, true],
        [false, false, true],
        [false, true, true, true],
        [false, false, true, true],
        [false, true, false, true],
        [false, false, false, true],
        [false, true, false, true, true, false],
        [false, false, false, true, true, false],
        [false, true, false, true, true, true],
        [false, true, false, true, true, false, true],
        [false, true, false, true, true, true, true],
        [false, true, false, true, true, true, true, 'sent'],
        [false, true, false, true, true, false, true, '503'],
        [false, true, false, true, true, false, true, 'sent', true],
        [false, true, false, true, true, false, true, '503', true],
      ]) {
        const name =
          'tail-' +
          waited +
          '-' +
          route.chatId +
          (boundary ? '-boundary' : '') +
          (unconfirmed ? '-first-part' : '') +
          (edited ? '-edited' : '') +
          (preconfirmed ? '-previously-sent' : '') +
          (editBefore ? '-waited-edit' : '') +
          (splitEdit ? '-split-edit' : '') +
          (peerState ? '-' + peerState : '') +
          (beforeFirstEdit ? '-before-first-edit' : '');
        if (
          !matches(
            beforeFirstEdit
              ? '4895047647'
              : peerState
                ? '4796858334'
                : splitEdit
                  ? '4796571240'
                  : preconfirmed
                    ? '4796286205'
                    : edited
                      ? unconfirmed
                        ? '4795447059'
                        : '4795770037'
                      : unconfirmed
                        ? '4795059445'
                        : boundary
                          ? '4794473091'
                          : '4793997277',
            name,
          )
        )
          continue;
        clock = at;
        const deadline = at + 10_000;
        const old = new WriterStore(join(directory, 'old-' + name));
        const upgraded = join(directory, 'new-' + name);
        old.setSetting('telegram.pairing', { userId: 7, chatId: 7 });
        old.setSetting('telegram.group', { chatId: -10042, ownerId: 7 });
        let finishFirst;
        const firstReceipt = new Promise((resolve) => {
          finishFirst = resolve;
        });
        let flood = true;
        let unrelatedFailed = false;
        const peer = route.threadId ? { chatId: 7 } : { chatId: -10042 };
        const writer = new Writer(
          old,
          {
            async call(method, body, signal) {
              if (method === 'editMessageText') {
                assert.equal(body.message_id, 101);
                if (splitEdit && editBefore) await firstReceipt;
                return true;
              }
              if (body.text === 'wake peer') return { message_id: 60 };
              if (body.text === 'unrelated menu') {
                if (!unrelatedFailed) {
                  unrelatedFailed = true;
                  throw Object.assign(new Error('HTTP 503'), { telegramStatus: 503 });
                }
                await new Promise((_, reject) =>
                  signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
                );
              }
              if (body.text === '/help') {
                if (flood) {
                  flood = false;
                  throw Object.assign(new Error('Flood wait'), {
                    retryAfter: 10,
                    telegramStatus: 429,
                  });
                }
                return { message_id: 50 };
              }
              if (body.text.length > 1000) {
                if (unconfirmed)
                  await new Promise((_, reject) =>
                    signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
                  );
                if (waited) await firstReceipt;
                return { message_id: 101 };
              }
              await new Promise((_, reject) =>
                signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
              );
            },
          },
          'tail_fixture:local',
          () => clock,
        );
        const card = (text) => ({ text, entities: [] });
        const startReply = () => writer.send(route, card('A'.repeat(4100)), { key: 'reply' });
        let inFlight;
        const change = () =>
          writer.send(route, card('A'.repeat(4101)), { key: 'reply', replace: true });
        try {
          if (preconfirmed)
            await writer.send(route, card('A'.repeat(splitEdit ? 3799 : 3800)), { key: 'reply' });
          if (peerState === '503') {
            clock = deadline - 1000;
            await writer.send({ chatId: -10042, threadId: 18 }, card('unrelated menu'), {
              key: 'unrelated',
              requestedMenu: true,
            });
            await new Promise(setImmediate);
            clock = at;
          }
          if (splitEdit && editBefore) {
            inFlight = change();
            await new Promise(setImmediate);
          }
          if (waited) {
            inFlight = startReply();
            await new Promise(setImmediate);
          }
          await writer.send(peer, card('/help'), {
            key: 'other-rate-limit',
            requestedMenu: true,
          });
          await new Promise(setImmediate);
          assert.equal(old.setting('telegram.deliveryLimit:tail_fixture:local'), deadline, name);
          finishFirst();
          await new Promise(setImmediate);
          clock = deadline + Number(!boundary);
          if (peerState) {
            if (editBefore) await inFlight;
            await writer.send(peer, card('wake peer'), { key: 'wake-peer', requestedMenu: true });
            await new Promise(setImmediate);
            const peerReceipt = old.db
              .prepare(
                "SELECT value FROM settings WHERE json_extract(value,'$.options.key')='other-rate-limit'",
              )
              .get();
            assert.equal(JSON.parse(peerReceipt.value).status, 'sent', name);
            if (beforeFirstEdit) {
              const setSetting = old.setSetting.bind(old);
              old.setSetting = (key, value) => {
                setSetting(key, value);
                if (value?.options?.key !== 'reply' || value.status !== 'queued') return;
                old.setSetting = setSetting;
                assert.equal(value.messages[0].id, 101);
                assert.equal(value.nextAttemptAt, deadline);
                old.db.prepare('VACUUM INTO ?').run(upgraded);
              };
            }
            if (!editBefore) inFlight = change();
          } else if (splitEdit && editBefore) {
            await inFlight;
          } else if (preconfirmed) {
            if (editBefore) {
              clock = deadline - 1;
              await change();
              clock = deadline;
              void writer.flush();
            } else {
              await writer.flush();
              inFlight = change();
            }
          } else {
            if (!waited) {
              await writer.flush();
              inFlight = startReply();
            } else void writer.flush();
            await new Promise(setImmediate);
            if (edited) await change();
          }
          await new Promise(setImmediate);
          const { value } = old.db
            .prepare("SELECT value FROM settings WHERE json_extract(value,'$.options.key')='reply'")
            .get();
          const reply = JSON.parse(value);
          assert.equal(
            reply.status,
            (edited && !preconfirmed) || (splitEdit && editBefore) ? 'queued' : 'sending',
          );
          assert.equal(reply.messages[0]?.id, unconfirmed ? undefined : 101);
          assert.equal(reply.revision, edited ? 2 : 1);
          assert.equal(reply.attempts, 0);
          assert.equal(
            reply.nextAttemptAt,
            splitEdit && editBefore
              ? deadline
              : editBefore
                ? deadline - 1
                : waited
                  ? deadline
                  : deadline + Number(!boundary),
          );
          if (!beforeFirstEdit) old.db.prepare('VACUUM INTO ?').run(upgraded);
        } finally {
          finishFirst();
          await writer.stop();
          await inFlight;
          old.close();
        }
        if (peerState) {
          const { TelegramDelivery: ReaderDelivery } = await import(
            replayRevision
              ? pinned('src/integrations/telegram-delivery.ts', replayRevision)
              : '../../src/integrations/telegram-delivery.ts'
          );
          const reopened = new ReaderStore(upgraded);
          try {
            const delivery = new ReaderDelivery(
              reopened,
              {
                call: async () => assert.fail('Queue must restore before sending'),
              },
              'tail_fixture:local',
              () => clock,
            );
            await delivery.stop();
          } finally {
            reopened.close();
          }
        }
        const restored = new ReaderStore(upgraded);
        let releaseTail;
        const holdTail = new Promise((resolve) => {
          releaseTail = resolve;
        });
        let id = 101;
        const calls = [];
        let replyLength = 0;
        restored.saveGroup({ id: group, title: 'Session', orchestrated: true, worker: {} });
        restored.setSetting('telegram.currentDaddy', group);
        if (route.threadId)
          restored.db
            .prepare('INSERT INTO telegram_topics VALUES(?,?,?)')
            .run(
              '7:-10042:' + group,
              group,
              JSON.stringify({ ...route, ownerId: 7, groupId: group, title: 'Session' }),
            );
        const api = new ReaderApi('123456:abcdefghijklmnopqrstuvwxyz123456', async (url, init) => {
          const body = JSON.parse(String(init.body));
          if (String(url).endsWith('/editMessageText') && beforeFirstEdit) {
            assert.equal(body.message_id, 101);
            assert.equal(body.text.length, 3800);
            return Response.json({ ok: true, result: true });
          }
          assert.ok(String(url).endsWith('/sendMessage'));
          if (['/help', 'wake peer', 'unrelated menu'].includes(body.text))
            return Response.json({ ok: true, result: { message_id: 50 } });
          const menu = /^(Task queue|Очередь задач)\n/.test(body.text);
          if (!menu) {
            replyLength += body.text.length;
            assert.match(body.text, /^A+$/);
            if (!unconfirmed) assert.ok(body.text.length < 1000);
            await holdTail;
          }
          calls.push([menu ? '/queue' : 'tail', ++id]);
          return Response.json({ ok: true, result: { message_id: id } });
        });
        const engine = { store: restored };
        const bot = new ReaderBot(engine, api, 'tail_fixture');
        bot.configure({
          daddy: {
            engine,
            group: (id) => restored.getGroup(id),
            sessions: () => restored.groups(),
          },
        });
        const reader = api.delivery;
        try {
          reader.start();
          await new Promise(setImmediate);
          await bot.handle({
            update_id: 17,
            message: {
              message_id: 17,
              text: '/queue',
              from: { id: 7 },
              chat: { id: route.chatId, type: route.threadId ? 'supergroup' : 'private' },
              message_thread_id: route.threadId,
            },
          });
          await new Promise(setImmediate);
          assert.deepEqual(
            calls,
            waited || editBefore ? [] : [['/queue', 102]],
            (beforeFirstEdit ? '4895047647 ' : '4793997277 ') + name,
          );
          releaseTail();
          await reader.flush();
          assert.deepEqual(
            calls,
            waited || editBefore
              ? [
                  ['tail', 102],
                  ['/queue', 103],
                ]
              : [['/queue', 102], ['tail', 103], ...(unconfirmed ? [['tail', 104]] : [])],
            name,
          );
          if (edited) assert.equal(replyLength, unconfirmed ? 4101 : 301, name);
          const row = restored.db
            .prepare("SELECT value FROM settings WHERE json_extract(value,'$.options.key')='reply'")
            .get();
          assert.equal(JSON.parse(row.value).messages[0].id, unconfirmed ? 103 : 101);
        } finally {
          releaseTail();
          await bot.stop();
          restored.close();
        }
      }
    }
  }
  const menuFirst = join(directory, 'menu-then-b.sqlite');
  const replyFirst = join(directory, 'b-then-menu.sqlite');
  const menuThenB = await run(menuFirst, true);
  const bThenMenu = await run(replyFirst, false);
  assert.deepEqual(menuThenB, bThenMenu);
  const persistedMenus = menuThenB.settings.filter(({ key }) =>
    key.startsWith('telegram.delivery:<random menu hash>'),
  );
  assert.equal(persistedMenus.length, 1);
  const menu = persistedMenus[0];
  const turn = menuThenB.settings.find(({ value }) => value.options?.key === 'turn:turn');
  const notice = menuThenB.notifications.find(({ id }) => id.endsWith(':B:final'));
  assert.equal(menu.value.attempts, 0);
  assert.equal(menu.value.createdAt, NativeDate.parse(notice.at));
  assert.equal(turn.value.options.notificationId, notice.id);
  assert.equal(turn.value.createdAt, at);
  assert.ok(turn.slot < menu.slot);
  assert.deepEqual(await replay(menuFirst), ['/status', 'B']);
  clock = at + 1;
  assert.deepEqual(await replay(replyFirst), ['/status', 'B']);
  const earlierMenu = join(directory, 'earlier-menu.sqlite');
  await run(earlierMenu, true, 1);
  assert.deepEqual(await replay(earlierMenu), ['/status', 'B']);
  const laterMenu = join(directory, 'later-menu.sqlite');
  await run(laterMenu, false, 1);
  assert.deepEqual(await replay(laterMenu), ['B', '/status']);
  const wanted = process.env.DADDYLOOP_LEGACY_ORDER_CASE;
  if (!wanted) {
    const languageFirst = join(directory, 'language-then-b.sqlite');
    const bFirst = join(directory, 'b-then-language.sqlite');
    const languageThenB = await run(languageFirst, true, 0, 'language');
    const bThenLanguage = await run(bFirst, false, 0, 'language');
    assert.deepEqual(
      languageThenB.events.map(({ type }) => type),
      ['daddy.message', 'preferences.changed', 'daddy.message'],
    );
    assert.deepEqual(
      bThenLanguage.events.map(({ type }) => type),
      ['daddy.message', 'daddy.message', 'preferences.changed'],
    );
    assert.deepEqual(await replay(languageFirst), ['language:ru', 'B']);
    clock = at + 1;
    assert.deepEqual(await replay(bFirst), ['language:ru', 'B']);
    const twoMenus = join(directory, 'two-languages.sqlite');
    await run(twoMenus, true, 0, 'two languages', { anchored: true });
    assert.deepEqual(await replay(twoMenus), ['language:ru', 'B', '/rename', 'language:ru']);
  }
  for (const [scenario, label] of [
    ['text language', '/language'],
    ['task', '/task'],
    ['rename', '/rename'],
    ['worker', '/worker'],
  ]) {
    if (
      process.env.DADDYLOOP_LEGACY_ORDER_CASE &&
      process.env.DADDYLOOP_LEGACY_ORDER_CASE !== scenario
    )
      continue;
    for (const menuFirst of [true, false]) {
      const path = join(directory, scenario + '-' + menuFirst + '.sqlite');
      const legacy = await run(path, menuFirst, 0, scenario);
      const event = {
        task: 'ticket.imported',
        'text language': 'preferences.changed',
        rename: 'daddy.renamed',
        worker: 'daddy.worker_configured',
      }[scenario];
      const eventSlot = legacy.events.findIndex(({ type }) => type === event);
      const replySlot = legacy.events.findLastIndex(({ type }) => type === 'daddy.message');
      assert.ok(eventSlot >= 0 && replySlot >= 0);
      assert.equal(eventSlot < replySlot, menuFirst);
      assert.deepEqual(
        await replay(path),
        menuFirst ? [label, 'B'] : ['B', label],
        `${label}, ${menuFirst ? 'command first' : 'reply first'}: respect the released event order`,
      );
    }
  }
  for (const [command, event] of [
    ['rename', 'daddy.renamed'],
    ['worker', 'daddy.worker_configured'],
  ]) {
    if (
      process.env.DADDYLOOP_LEGACY_ORDER_CASE &&
      process.env.DADDYLOOP_LEGACY_ORDER_CASE !== command
    )
      continue;
    const path = join(directory, 'two-' + command + '.sqlite');
    const legacy = await run(path, true, 0, 'two ' + command);
    assert.deepEqual(
      legacy.events.map(({ type }) => type),
      ['daddy.message', event, 'daddy.message', event],
    );
    assert.deepEqual(
      await replay(path),
      ['/' + command, 'B', '/' + command],
      command + ': two identical confirmations must surround the reply',
    );
  }
  for (const [command, event] of [
    ['rename', 'daddy.renamed'],
    ['worker', 'daddy.worker_configured'],
  ]) {
    if (
      process.env.DADDYLOOP_LEGACY_ORDER_CASE &&
      process.env.DADDYLOOP_LEGACY_ORDER_CASE !== 'mixed ' + command
    )
      continue;
    for (const extraSession of [false, true]) {
      for (const privateFirst of [true, false]) {
        const path = join(
          directory,
          'mixed-' + command + '-' + privateFirst + '-' + extraSession + '.sqlite',
        );
        const legacy = await run(path, privateFirst, 0, 'mixed ' + command, { extraSession });
        assert.deepEqual(
          legacy.events.map(({ type }) => type),
          ['daddy.message', event, 'daddy.message', event],
        );
        const label = '/' + command;
        assert.deepEqual(
          await replay(path, undefined, true),
          privateFirst ? ['private ' + label, 'B', label] : [label, 'B', 'private ' + label],
          command + ': confirmations in different chats must surround the reply',
        );
      }
    }
  }
  for (const [scenario, [, event]] of Object.entries(sessionActions)) {
    if (
      process.env.DADDYLOOP_LEGACY_ORDER_CASE &&
      process.env.DADDYLOOP_LEGACY_ORDER_CASE !== scenario
    )
      continue;
    for (const menuFirst of [true, false]) {
      const path = join(directory, scenario + '-' + menuFirst + '.sqlite');
      const anchored = scenario !== 'preset' && !menuFirst;
      const legacy = await run(path, menuFirst, 0, scenario, { anchored });
      const eventSlot = legacy.events.findIndex(({ type }) => type === event);
      const replySlot = legacy.events.findLastIndex(({ type }) => type === 'daddy.message');
      assert.ok(eventSlot >= 0 && replySlot >= 0, scenario + ': command did not record its effect');
      assert.equal(eventSlot < replySlot, menuFirst);
      const label = scenario.replace(/ button$/, '');
      const cards = legacy.settings.filter(
        ({ value }) => value.options && !value.options.key && value.destination.chatId === -10042,
      );
      assert.equal(cards.length, anchored ? 2 : 1);
      assert.equal(cards[0].value.attempts, 0);
      assert.deepEqual(
        await replay(path),
        menuFirst ? [label, 'B'] : anchored ? ['B', '/rename', label] : ['B', label],
        scenario,
      );
    }
  }
  if (
    !process.env.DADDYLOOP_LEGACY_ORDER_CASE ||
    process.env.DADDYLOOP_LEGACY_ORDER_CASE === 'mixed settings'
  ) {
    for (const instructionsFirst of [true, false]) {
      const path = join(directory, 'mixed-settings-' + instructionsFirst + '.sqlite');
      const legacy = await run(path, instructionsFirst, 0, 'mixed settings', { anchored: true });
      assert.deepEqual(
        legacy.events.map(({ type }) => type),
        ['daddy.message', 'daddy.settings', 'daddy.message', 'daddy.renamed', 'daddy.settings'],
      );
      assert.deepEqual(
        await replay(path),
        instructionsFirst
          ? ['instructions', 'B', '/rename', 'pool']
          : ['pool', 'B', '/rename', 'instructions'],
      );
    }
  }
  if (!wanted || wanted === 'private sessions') {
    for (const extraSession of [false, true]) {
      for (const scenario of ['rename', 'worker', 'task', ...Object.keys(sessionActions)]) {
        for (const menuFirst of [true, false]) {
          const path = join(
            directory,
            'private-' + scenario + '-' + extraSession + '-' + menuFirst,
          );
          const anchored = !menuFirst && scenario in sessionActions && scenario !== 'preset';
          await run(path, menuFirst, 0, scenario, { privateChat: true, extraSession, anchored });
          const label =
            'private ' +
            (['rename', 'worker', 'task'].includes(scenario)
              ? '/' + scenario
              : scenario.replace(/ button$/, ''));
          assert.deepEqual(
            await replay(path, undefined, true),
            menuFirst
              ? [label, 'private B']
              : anchored
                ? ['private B', 'private /rename', label]
                : ['private B', label],
            scenario + ' extra session=' + extraSession,
          );
        }
      }
    }
  }
  if (!wanted || wanted === 'browse pool') {
    for (const browse of Object.keys(views)) {
      const scenario = browse === 'language' ? 'status' : browse;
      const label = browse === 'language' ? 'language:ru' : browse;
      const path = (name) => join(directory, browse + '-' + name + '.sqlite');
      const view = { browse, web: true };
      await run(path('anchored'), true, 0, scenario, { ...view, anchored: true });
      assert.deepEqual(await replay(path('anchored')), [label, '/rename', 'B']);
      if (['pause', 'resume', 'task merge'].includes(browse)) continue;
      const viewFirst = await run(path('view-first'), true, 0, scenario, view);
      const replyFirst = await run(path('view-last'), false, 0, scenario, view);
      assert.deepEqual(viewFirst, replyFirst);
      assert.equal(Object.keys(viewFirst).length, 18);
      for (const name of ['view-first', 'view-last']) {
        clock = at + 1;
        assert.deepEqual(await replay(path(name)), [label, 'B']);
      }
      if (browse === 'pool') {
        const change = await run(path('real-change'), false, 0, 'pool');
        assert.deepEqual(change, replyFirst);
        assert.deepEqual(await replay(path('real-change')), ['pool', 'B']);
        await run(path('attempted'), true, 0, 'pool', { ...view, attempted: true });
        assert.deepEqual(await replay(path('attempted')), ['pool', 'B']);
      }
      if (browse === 'language') {
        const change = await run(path('real-change'), false, 0, 'language', {
          languageAlreadySelected: true,
        });
        assert.deepEqual(change, replyFirst);
        assert.deepEqual(await replay(path('real-change')), ['language:ru', 'B']);
      }
    }
  }
  if (!wanted || wanted === 'recorded state') {
    const cases = [
      ['pool', 'pool', 'pool:1'],
      ['session merge', 'session merge', 'session merge:off'],
      ['task merge', 'task merge', 'task merge:old'],
      ['language', 'language:ru', 'language:en'],
    ];
    for (const [scenario, label, old] of cases) {
      for (const privateChat of [false, true]) {
        for (const extraSession of [false, true]) {
          const route = privateChat ? 'private ' : '';
          for (const menuFirst of [false, true]) {
            const path = join(
              directory,
              'state-' + [scenario, privateChat, extraSession, menuFirst].join('-'),
            );
            await run(path, menuFirst, 0, scenario, {
              privateChat,
              extraSession,
              recordedState: true,
            });
            assert.deepEqual(
              await replay(path, 'A', true),
              (menuFirst ? [label, 'B'] : ['B', label]).map((x) => route + x),
              scenario,
            );
          }
          const path = join(
            directory,
            'view-transition-' + [scenario, privateChat, extraSession].join('-'),
          );
          await run(path, false, 0, scenario, {
            privateChat,
            extraSession,
            recordedState: true,
            oldCard: true,
          });
          assert.deepEqual(
            await replay(path, 'A', true),
            [old, 'B', label].map((x) => route + x),
            scenario,
          );
        }
      }
    }
    for (const [scenario, old] of [
      ['pause', 'resume'],
      ['resume', 'pause'],
      ['instructions', 'instructions:old'],
    ]) {
      const path = join(directory, 'view-transition-' + scenario);
      await run(path, false, 0, scenario, { oldCard: true });
      assert.deepEqual(await replay(path, 'A'), [old, 'B', scenario]);
    }
  }
  if (!wanted || wanted === 'multiple confirmations') {
    for (const [scenario, label] of [
      ['rename', '/rename'],
      ['worker', '/worker'],
      ['preset', 'preset'],
      ['text language', '/language'],
    ]) {
      for (const menuFirst of [false, true]) {
        const path = join(directory, 'confirmations-' + scenario + menuFirst);
        await run(path, menuFirst, 0, scenario, { extraConfirmation: true });
        assert.deepEqual(
          await replay(path, 'A'),
          menuFirst ? [label, 'B'] : ['B', label],
          scenario,
        );
      }
    }
    const ambiguous = join(directory, 'confirmations-straddling');
    await run(ambiguous, false, 0, 'rename', { extraConfirmation: 'straddling' });
    assert.deepEqual(await replay(ambiguous, 'A'), ['/rename', 'B']);
    for (const kind of ['rename', 'worker']) {
      const label = '/' + kind;
      for (const competitor of ['first', 'last']) {
        const path = join(directory, 'competing-' + kind + competitor);
        await run(path, false, 0, 'mixed ' + kind, { extraSession: true, competitor });
        const primary = ['private ' + label, 'B', label];
        assert.deepEqual(
          await replay(path, 'A', true),
          competitor === 'first' ? ['18 ' + label, ...primary] : [...primary, '18 ' + label],
        );
      }
    }
  }
  if (!wanted || wanted === 'promotion') {
    for (const privateChat of [false, true]) {
      for (const [scenario, label] of [
        ['status', '/status'],
        ['rename', '/rename'],
        ['pool', 'pool'],
      ]) {
        for (const finish of ['same reply', 'new reply', 'next run']) {
          const path = join(directory, 'promotion-' + [privateChat, scenario, finish].join('-'));
          await run(path, false, 0, scenario, { privateChat, finish });
          const expected = finish === 'new reply' ? ['B', label, 'C'] : ['B', label];
          assert.deepEqual(
            await replay(path, 'A', true),
            expected.map((x) => (privateChat ? 'private ' + x : x)),
            finish,
          );
        }
      }
    }
  }
  if (!wanted || wanted === 'earlier observations') {
    for (const privateChat of [false, true]) {
      const route = privateChat ? 'private ' : '';
      for (const [scenario, old, current] of [
        ['pool', 'pool:1', 'pool'],
        ['pause', 'resume', 'pause'],
        ['resume', 'pause', 'resume'],
        ['instructions', 'instructions:old', 'instructions'],
        ['session merge', 'session merge:off', 'session merge'],
        ['task merge', 'task merge:old', 'task merge'],
      ]) {
        for (const gap of [0, 1]) {
          const path = join(directory, 'earlier-' + [scenario, gap, privateChat].join('-'));
          await run(path, false, gap, scenario, { privateChat, oldCard: true });
          assert.deepEqual(
            await replay(path, 'A', true),
            [old, 'B', current].map((x) => route + x),
            scenario,
          );
        }
      }
      for (let poolSize = 1; poolSize <= 8; poolSize++) {
        const path = join(directory, 'pool-size-' + [poolSize, privateChat].join('-'));
        await run(path, false, 0, 'pool', { poolSize, privateChat, recordedState: true });
        const card = poolSize === 2 ? 'pool' : 'pool:' + poolSize;
        const expected = poolSize === 1 ? [card, 'B'] : ['B', card];
        assert.deepEqual(
          await replay(path, 'A', true),
          expected.map((x) => route + x),
          card,
        );
      }
    }
  }
  if (!wanted || wanted === 'mixed confirmations') {
    for (const privateChat of [false, true]) {
      const route = privateChat ? 'private ' : '';
      for (const [scenario, crossCommand, label, crossLabel] of [
        ['rename', 'worker', '/rename', '/worker'],
        ['worker', 'rename', '/worker', '/rename'],
        ['rename', 'task', '/rename', '/task'],
        ['worker', 'task', '/worker', '/task'],
        ['preset', 'task', 'preset', '/task'],
        ['text language', 'task', '/language', '/task'],
      ]) {
        const path = join(
          directory,
          'mixed-confirmation-' + [scenario, crossCommand, privateChat].join('-'),
        );
        await run(path, false, 0, scenario, { crossCommand, privateChat });
        assert.deepEqual(
          await replay(path, 'A', true),
          [crossLabel, 'B', label].map((x) => route + x),
        );
        if (crossCommand === 'task' && ['/rename', '/worker'].includes(label)) {
          await run(path + '-delayed', false, 0, scenario, {
            crossCommand,
            privateChat,
            delayedConfirmation: true,
          });
          assert.deepEqual(
            await replay(path + '-delayed', 'A', true),
            [label, crossLabel, 'B'].map((x) => route + x),
          );
        }
      }
    }
  }
  if (!wanted || wanted === 'mixed confirmations') {
    const mixedRoutes = join(directory, 'mixed-confirmation-private-topic');
    await run(mixedRoutes, false, 0, 'rename', { crossCommand: 'worker', splitRoute: true });
    assert.deepEqual(await replay(mixedRoutes, 'A', true), ['private /worker', 'B', '/rename']);
    for (const privateChat of [false, true]) {
      const path = join(directory, 'state-return-' + privateChat);
      await run(path, false, 0, 'pool', {
        crossCommand: 'task',
        poolSize: 1,
        recordedState: true,
        privateChat,
      });
      assert.deepEqual(
        await replay(path, 'A', true),
        ['/task', 'B', 'pool:1'].map((x) => (privateChat ? 'private ' + x : x)),
      );
    }
  }
  if (!wanted || wanted === 'across runs') {
    for (const privateChat of [false, true]) {
      const overlapping = join(directory, 'across-turns-overlap-' + privateChat);
      await run(overlapping, false, 0, 'status', { nextTurn: 'overlap', privateChat });
      assert.deepEqual(
        await replay(overlapping, 'A', true),
        ['C', 'B', 'D'].map((x) => (privateChat ? 'private ' + x : x)),
      );
      const reversed = join(directory, 'across-turns-reversed-' + privateChat);
      const between = reversed + '-between';
      const reversedOptions = { nextTurn: 'first', privateChat, extraMenu: true };
      const afterBoth = await run(reversed, false, 0, 'status', reversedOptions);
      const betweenReplies = await run(between, false, 0, 'status', {
        ...reversedOptions,
        menuBetweenTurns: true,
      });
      // C's own row proves that C precedes the menu and B. The overwritten
      // turn row leaves the relative order of B and this menu ambiguous.
      assert.deepEqual(afterBoth, betweenReplies);
      for (const path of [reversed, between]) {
        clock = at + 1;
        assert.deepEqual(
          await replay(path, 'A', true),
          ['C', '/status', 'B'].map((x) => (privateChat ? 'private ' + x : x)),
        );
      }
      for (const promote of [false, true]) {
        for (const gap of [0, 1]) {
          for (const scenario of ['no menu', 'rename', 'status']) {
            const path = join(
              directory,
              'across-turns-' + [privateChat, promote, gap, scenario].join('-'),
            );
            await run(path, false, gap, scenario, {
              nextTurn: 'last',
              promote,
              privateChat,
              extraMenu: scenario !== 'no menu',
            });
            const expected = scenario === 'no menu' ? ['B', 'C'] : ['B', 'C', '/' + scenario];
            assert.deepEqual(
              await replay(path, 'A', true),
              expected.map((x) => (privateChat ? 'private ' + x : x)),
              scenario,
            );
          }
        }
      }
    }
  }
  if (!wanted || wanted === 'tick boundaries') {
    for (const privateChat of [false, true]) {
      const route = privateChat ? 'private ' : '';
      for (const [scenario, label] of [
        ['pool', 'pool'],
        ['pause', 'pause'],
        ['resume', 'resume'],
        ['language', 'language:ru'],
        ['session merge', 'session merge'],
        ['task merge', 'task merge'],
      ]) {
        for (const gap of [0, 1]) {
          const path = join(directory, 'reset-' + [scenario, gap, privateChat].join('-'));
          await run(path, false, gap, scenario, { privateChat, resetState: true });
          assert.deepEqual(
            await replay(path, 'A', true),
            [label, 'B', label].map((x) => route + x),
            scenario,
          );
        }
      }
    }
  }
  if (!wanted || wanted === 'tick boundaries' || wanted === 'instruction carry') {
    for (const privateChat of [false, true]) {
      const route = privateChat ? 'private ' : '';
      const before = join(directory, 'instructions-before-' + privateChat);
      const after = join(directory, 'instructions-after-' + privateChat);
      const left = await run(before, true, 0, 'instructions', {
        privateChat,
        changedInstructions: true,
      });
      const right = await run(after, false, 0, 'instructions', {
        privateChat,
        changedInstructions: true,
      });
      assert.equal(Object.keys(left).length, 18);
      assert.deepEqual(left, right);
      for (const path of [before, after]) {
        clock = at + 2;
        assert.deepEqual(
          await replay(path, 'A', true),
          ['instructions:old', 'instructions', 'B'].map((x) => route + x),
        );
      }
    }
  }
  if (!wanted || wanted === 'title ordering') {
    for (const privateChat of [false, true]) {
      for (const renamedView of ['status', 'board', 'settings', 'browse']) {
        for (const menuFirst of [false, true]) {
          const path = join(directory, 'title-' + [privateChat, renamedView, menuFirst].join('-'));
          await run(path, menuFirst, 0, 'pool', { privateChat, renamedView });
          assert.deepEqual(
            await replay(path, 'A', true, true),
            (menuFirst ? ['title card', 'B'] : ['B', 'title card']).map((x) =>
              privateChat ? 'private ' + x : x,
            ),
          );
        }
      }
    }
  }
  if (!wanted || wanted === 'delayed past A') {
    for (const privateChat of [false, true]) {
      for (const [scenario, crossCommand] of [
        ['rename', 'worker'],
        ['worker', 'rename'],
      ]) {
        for (const beforeFirstReply of ['before A', 'after A']) {
          for (const repeatedWebChange of [true, false]) {
            const path = join(
              directory,
              'delayed-past-A-' +
                [privateChat, scenario, beforeFirstReply, repeatedWebChange].join('-'),
            );
            await run(path, false, 0, scenario, {
              privateChat,
              crossCommand,
              beforeFirstReply,
              repeatedWebChange,
            });
            assert.deepEqual(
              await replay(path, 'A', true),
              ['/' + scenario, '/task', 'B', '/' + crossCommand].map((x) =>
                privateChat ? 'private ' + x : x,
              ),
            );
          }
        }
      }
    }
  }
  if (!wanted || wanted === 'overwritten reply with menu') {
    for (const privateChat of [false, true]) {
      for (const scenario of ['status', 'rename']) {
        for (const middleMenu of ['after C', 'before C']) {
          const path = join(
            directory,
            'middle-menu-' + [privateChat, scenario, middleMenu].join('-'),
          );
          await run(path, false, 0, scenario, { privateChat, middleMenu });
          const expected =
            middleMenu === 'after C'
              ? ['B', 'C', '/' + scenario, 'D']
              : ['/' + scenario, 'B', 'C', 'D'];
          // Before C, an untracked status could have preceded B. A rename
          // event after B establishes B's position independently of C.
          if (middleMenu === 'before C' && scenario === 'rename')
            expected.splice(0, 2, 'B', '/rename');
          assert.deepEqual(
            await replay(path, 'A', true),
            expected.map((x) => (privateChat ? 'private ' + x : x)),
          );
        }
      }
    }
  }
  const third = join(directory, 'c-then-menu.sqlite');
  await run(third, false, 0, 'third');
  assert.deepEqual(await replay(third), ['C', '/status']);
  const duplicateAcknowledged = join(directory, 'duplicate-acknowledged.sqlite');
  await run(duplicateAcknowledged, false, 0, 'duplicate acknowledged');
  assert.deepEqual(await replay(duplicateAcknowledged, 'A'), ['A', 'C']);
  const duplicateDelayed = join(directory, 'duplicate-delayed.sqlite');
  await run(duplicateDelayed, false, 0, 'duplicate delayed');
  assert.deepEqual(await replay(duplicateDelayed), ['A', 'A', 'C']);
  const tailAcknowledged = join(directory, 'duplicate-tail-acknowledged.sqlite');
  await run(tailAcknowledged, false, 0, 'duplicate tail acknowledged');
  assert.deepEqual(await replay(tailAcknowledged, 'A'), ['A']);
  const tailDelayed = join(directory, 'duplicate-tail-delayed.sqlite');
  await run(tailDelayed, false, 0, 'duplicate tail delayed');
  assert.deepEqual(await replay(tailDelayed), ['A', 'A']);
  console.log(
    JSON.stringify(
      {
        release,
        histories: [
          'A acknowledged → other chat 429 → /status → B',
          'A acknowledged → other chat 429 → B → /status',
        ],
        legacyRows: {
          turn: { slot: turn.slot, createdAt: turn.value.createdAt, proposed: notice.id },
          menu: { slot: menu.slot, createdAt: menu.value.createdAt, attempts: menu.value.attempts },
          notificationB: { slot: notice.slot, at: notice.at },
        },
        tiedReplay: ['/status', 'B'],
        distinctReplay: [
          ['/status', 'B'],
          ['B', '/status'],
        ],
        normalizedSnapshotSha256: createHash('sha256')
          .update(JSON.stringify(menuThenB))
          .digest('hex'),
        tablesCompared: Object.keys(menuThenB),
        languageReplay: [
          ['language:ru', 'B'],
          ['language:ru', 'B'],
        ],
        attemptedThirdReplay: ['C', '/status'],
        repeatedLanguageReplay: ['language:ru', 'B', '/rename', 'language:ru'],
        textLanguageReplay: [
          ['/language', 'B'],
          ['B', '/language'],
        ],
        taskReplay: [
          ['/task', 'B'],
          ['B', '/task'],
        ],
        renameReplay: [
          ['/rename', 'B'],
          ['B', '/rename'],
        ],
        workerReplay: [
          ['/worker', 'B'],
          ['B', '/worker'],
        ],
        duplicateReplay: [
          ['A', 'C'],
          ['A', 'A', 'C'],
        ],
      },
      null,
      2,
    ),
  );
} finally {
  globalThis.Date = NativeDate;
  hook.deregister();
  rmSync(directory, { recursive: true, force: true });
}
