import { randomUUID } from 'node:crypto';
import { translate, type Locale } from '../src/i18n/index.js';
import { AppError, prRef, type AgentProfile } from '../src/core/types.js';
import Fastify from 'fastify';
import { registerDaddy } from '../src/server/daddy.js';
import { TelegramWorkspace } from '../src/integrations/telegram-workspace.js';
import type { TelegramApi } from '../src/integrations/telegram.js';
import type { TelegramCard } from '../src/integrations/telegram-text.js';
import { expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { daddyFixture } from './daddy-fixture.js';
import { profiles, ticketInput } from './planning-fixture.js';
import type { AgentInput } from '../src/runtime/agent.js';
import { DemoProvider } from '../src/providers/demo.js';

function holdWorker(f: ReturnType<typeof daddyFixture>) {
  const runs: { input: AgentInput; finish: () => void }[] = [];
  f.agentRuntime.run.mockImplementation(async (input) => {
    input.onSession(`test-thread-${runs.length}`);
    await new Promise<void>((finish) => runs.push({ input, finish }));
    return { status: 'completed', summary: 'Done', checkedHead: input.task.revision!.head };
  });
  return runs;
}

it('uses matching free workers, honors an explicit slot and retunes the first free worker', async () => {
  const f = daddyFixture(),
    runs = holdWorker(f);
  const group = f.daddy.create({ workspaceId: f.workspace.id, workerLimit: 2 });
  const tuned = { ...profiles.daddy, effort: 'medium' };
  const alternate = { ...profiles.worker, effort: 'medium' };
  const finish = async (run: (typeof runs)[number]) => {
    run.finish();
    const { taskId, id } = run.input.job;
    await vi.waitFor(() =>
      expect(f.store.jobs(taskId).find((job) => job.id === id)?.status).toBe('completed'),
    );
    f.store.saveTask({ ...f.store.getTask(taskId), state: 'complete' });
  };
  try {
    await f.daddy.configureWorker(group.id, 2, tuned);
    const matched = await f.daddy.createTask(group.id, {
      validatePlan: false,
      requirements: 'Use the tuned worker',
      requestId: 'matching',
      workerRequest: { profile: tuned },
    });
    const pinned = await f.daddy.createTask(group.id, {
      validatePlan: false,
      requirements: 'Wait for worker 2',
      requestId: 'pinned',
      workerRequest: { slot: 2 },
    });
    const ordinary = await f.daddy.createTask(group.id, {
      validatePlan: false,
      requirements: 'Fit anywhere',
      requestId: 'ordinary',
    });
    const retuned = await f.daddy.createTask(group.id, {
      validatePlan: false,
      requirements: 'A new profile',
      requestId: 'retuned',
      workerRequest: { profile: alternate },
    });
    await f.worker.tick();
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    expect(f.daddy.board(group.id).workers.slots).toEqual([
      { number: 1, taskId: ordinary.id },
      { number: 2, taskId: matched.id, profile: tuned },
    ]);
    expect(runs.map(({ input }) => input.job.profile)).toEqual([tuned, profiles.worker]);
    await expect(f.daddy.settings(group.id, { workerLimit: 1 })).rejects.toThrow(
      'A task is waiting for a worker that would be removed',
    );

    await finish(runs[1]!);
    await f.worker.tick();
    await vi.waitFor(() => expect(runs).toHaveLength(3));
    expect(runs[2]!.input.job).toMatchObject({ taskId: retuned.id, profile: alternate });
    expect(f.store.jobs(pinned.id)[0]!.status).toBe('queued');
    expect(f.daddy.board(group.id).workers.slots[0]).toMatchObject({
      number: 1,
      taskId: retuned.id,
      profile: alternate,
    });
    const followup = await f.daddy.createTask(group.id, {
      validatePlan: false,
      requirements: 'Inherit the assigned worker profile',
      requestId: 'inherit',
    });
    await f.engine.chat(followup.id, 'author', 'Follow-up queued before assignment');
    await finish(runs[2]!);
    await f.worker.tick();
    await vi.waitFor(() => expect(runs).toHaveLength(4));
    expect(runs[3]!.input.job.taskId).toBe(followup.id);
    expect(f.store.jobs(followup.id).map((job) => job.profile)).toEqual([alternate, alternate]);
  } finally {
    runs.forEach(({ finish }) => finish());
    await f.close();
  }
});

it('forces only the active author attempt to restart and preserves its queue order and working copy', async () => {
  const f = daddyFixture(),
    runs = holdWorker(f);
  const group = f.daddy.create({ workspaceId: f.workspace.id });
  const next = { engine: 'claude', model: 'sonnet', effort: 'high' };
  try {
    const task = await f.daddy.createTask(group.id, {
      validatePlan: false,
      requirements: 'Continue in the author copy',
      requestId: 'forced',
    });
    await f.worker.tick();
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    const first = runs[0]!.input;
    const file = join(first.cwd, 'uncommitted.txt');
    writeFileSync(file, 'unfinished edit');
    await f.engine.chat(task.id, 'author', 'Follow-up after implementation');

    expect(await f.daddy.configureWorker(group.id, 1, next)).toEqual({
      restarted: false,
      profile: next,
    });
    expect(first.signal.aborted).toBe(false);
    expect(f.store.getTask(task.id).agents?.worker).toEqual(profiles.worker);

    await expect(
      f.daddy.configureWorker(group.id, 1, next, { force: true, expectedTaskId: 'old-task' }),
    ).rejects.toMatchObject({ code: 'stale_worker' });
    expect(first.signal.aborted).toBe(false);
    expect(
      await f.daddy.configureWorker(group.id, 1, next, { force: true, expectedTaskId: task.id }),
    ).toEqual({ restarted: true, profile: next });
    expect(first.signal.aborted).toBe(true);
    expect(f.store.getTask(task.id)).toMatchObject({
      generation: task.generation + 1,
      agents: { worker: next, daddy: profiles.daddy },
    });
    first.onSession('stale-author-thread');
    expect(f.store.getTask(task.id).authorThreadId).toBeUndefined();
    expect(f.store.activeJobs().map((job) => [job.kind, job.profile])).toEqual([
      ['implement', next],
      ['chat', next],
    ]);
    await f.worker.tick();
    expect(runs).toHaveLength(1);

    runs[0]!.finish();
    await vi.waitFor(() =>
      expect(f.store.events(task.id).some((event) => event.type === 'job.cancelled')).toBe(true),
    );
    expect(f.checkouts.commitTicket).not.toHaveBeenCalled();
    await f.worker.tick();
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    const replacement = runs[1]!.input;
    expect(replacement.cwd).toBe(first.cwd);
    expect(readFileSync(file, 'utf8')).toBe('unfinished edit');
    expect(replacement.job).toMatchObject({
      kind: 'implement',
      input: first.job.input,
      profile: next,
    });
    expect(replacement.job.id).not.toBe(first.job.id);
  } finally {
    runs.forEach(({ finish }) => finish());
    await f.close();
  }
});

function confirmWorker(
  f: ReturnType<typeof daddyFixture>,
  groupId: string,
  locale: Locale = 'en',
  inTopic = false,
) {
  const app = Fastify();
  registerDaddy(app, f.daddy);
  const cards: TelegramCard[] = [];
  const api = {
    send: async (_destination: unknown, card: TelegramCard) => {
      cards.push(card);
    },
    call: async () => ({}),
    replaceCard: async (_callback: unknown, action: () => Promise<void>) => action(),
  } as unknown as TelegramApi;
  const workspace = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => locale);
  f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
  f.store.setSetting('telegram.currentDaddy', groupId);
  const chat = inTopic ? { id: -10042, type: 'supergroup' } : { id: 7, type: 'private' };
  const message_thread_id = inTopic ? 17 : undefined;
  if (inTopic) {
    f.store.setSetting('telegram.group', { chatId: chat.id, title: 'Work', ownerId: 7 });
    f.store.db
      .prepare('INSERT INTO telegram_topics VALUES(?,?,?)')
      .run(
        `7:${chat.id}:${groupId}`,
        groupId,
        JSON.stringify({ chatId: chat.id, threadId: message_thread_id, groupId, ownerId: 7 }),
      );
  }
  let updateId = 0;
  const send = (text: string) =>
    workspace.handle({
      update_id: ++updateId,
      message: { from: { id: 7 }, chat, message_thread_id, text },
    });
  const command = (choice: string) => send('/worker 1 ' + choice);
  const prompt = async (choice = 'gpt-6-astra') => {
    await command(choice + ' --force');
    const button = cards.at(-1)!.buttons![0]![0]!;
    if (!('callback_data' in button) || !button.callback_data)
      throw new Error('Missing force confirmation');
    return button.callback_data;
  };
  const confirm = (data: string) =>
    workspace.handle({
      update_id: ++updateId,
      callback_query: {
        id: String(updateId),
        data,
        from: { id: 7 },
        message: { chat, message_thread_id },
      },
    });
  const save = (profile: AgentProfile, baseline: AgentProfile) =>
    app.inject({
      method: 'POST',
      url: '/api/daddy/sessions/' + groupId + '/workers/1',
      payload: { profile, baseline, expectedGeneration: f.daddy.group(groupId).generation },
    });

  return {
    cards,
    send,
    post: (path: string, payload: object) =>
      app.inject({ method: 'POST', url: '/api/daddy/sessions/' + groupId + path, payload }),
    command,
    prompt,
    confirm,
    save,
    read: () => app.inject('/api/daddy/sessions/' + groupId),

    async close() {
      await workspace.stop();
      await app.close();
    },
  };
}

it.each([false, true])(
  'queues direct Telegram tasks for the received generation, topic=%s',
  async (inTopic) => {
    const f = daddyFixture();
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const controls = confirmWorker(f, group.id, 'en', inTopic);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const lock = f.engine.lock('create-task:' + group.id, () => blocked);
      const pause = f.daddy.pause(group.id);
      const resume = f.daddy.resume(group.id);
      const create = vi.spyOn(f.daddy, 'createTask');
      const command = '/task --no-plan --engine claude -- Keep this task and profile';
      const pending = controls.send(command);
      try {
        await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
      } finally {
        release();
        await Promise.all([lock, pause, resume, pending]);
        create.mockRestore();
      }
      expect(f.store.tasks(group.id)).toHaveLength(0);
      expect(controls.cards.at(-1)?.text).toContain('session changed');
      await controls.send(command);
      const [task] = f.store.tasks(group.id);
      expect(task?.requirements).toBe('Keep this task and profile');
      expect(f.store.jobs(task!.id)).toMatchObject([
        { kind: 'implement', profile: { engine: 'claude' } },
      ]);
    } finally {
      release();
      await controls.close();
      await f.close();
    }
  },
);

it.each([
  { field: 'model', choice: 'gpt-6-astra max', late: { ...profiles.worker, model: 'gpt-6-astra' } },
  { field: 'engine', choice: '--engine claude', late: { engine: 'claude' } },
  { field: 'effort', choice: 'gpt-5.6-sol medium', late: { ...profiles.worker, effort: 'medium' } },
])(
  'rejects a web restart after a Telegram change to the shown $field',
  async ({ choice, late }) => {
    const f = daddyFixture();
    const runs = holdWorker(f);
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const controls = confirmWorker(f, group.id);
    try {
      const task = await f.daddy.createTask(group.id, {
        validatePlan: false,
        requirements: 'Restart the profile displayed in the form',
        requestId: 'web-confirm-profile',
      });
      await f.worker.tick();
      await vi.waitFor(() => expect(runs).toHaveLength(1));
      const active = runs[0]!;
      const force = (profile: AgentProfile) =>
        controls.post('/workers/1', {
          profile,
          baseline: profile,
          expectedGeneration: group.generation,
          forceTaskId: task.id,
          expected: {
            groupGeneration: group.generation,
            task: {
              head: task.revision?.head ?? '',
              revision: task.revision,
              generation: task.generation,
            },
          },
        });
      expect((await force(profiles.worker)).json()).toEqual({ restarted: false });
      await controls.command(choice);
      expect((await controls.read()).json().workers.slots[0].profile).toEqual(late);
      expect(active.input.signal.aborted).toBe(false);
      expect((await force(profiles.worker)).statusCode).toBe(409);
      expect(active.input.signal.aborted).toBe(false);
      expect((await force(late)).json()).toEqual({ restarted: true });
      expect(active.input.signal.aborted).toBe(true);
      active.finish();
      await vi.waitFor(async () => {
        await f.worker.tick();
        expect(runs).toHaveLength(2);
      });
      expect(runs[1]!.input.job.profile).toEqual(late);
    } finally {
      runs.forEach(({ finish }) => finish());
      await controls.close();
      await f.close();
    }
  },
);

it.each([
  { client: 'http', inherit: false },
  { client: 'private', inherit: false },
  { client: 'topic', inherit: false },
  { client: 'http', inherit: true },
] as const)(
  'queues the chosen worker for an imported or fresh issue via $client, inherit=$inherit',
  async ({ client, inherit }) => {
    const f = daddyFixture();
    const group = f.daddy.create({ workspaceId: f.workspace.id, workerLimit: 2 });
    const controls = confirmWorker(
      f,
      group.id,
      client === 'topic' ? 'ru' : 'en',
      client === 'topic',
    );
    const runs = holdWorker(f);
    const imported = ticketInput(42);
    const fresh = ticketInput(43);
    const read = vi
      .spyOn(f.daddy.tickets.reader, 'read')
      .mockImplementation(async (url) => (url === imported.ref.url ? imported : fresh));
    const requestId = randomUUID();
    const workerRequest = { slot: 2, ...(inherit ? {} : { profile: { engine: 'claude' } }) };
    const expectedProfile = inherit ? profiles.worker : workerRequest.profile;
    const post = (id: string, url: string) =>
      controls.post('/tasks', {
        requestId: id,
        requirements: url,
        validatePlan: false,
        workerRequest,
      });
    try {
      const existing = await f.engine.createTicket({
        ...imported,
        groupId: group.id,
        repoPath: f.dir,
        scope: f.workspace.scope,
      });
      for (const state of ['paused', 'needs_input'] as const) {
        f.store.saveTask({ ...existing, state });
        if (client === 'http') {
          const response = await post(randomUUID(), imported.ref.url);
          expect(response.statusCode).toBe(409);
          expect(response.json().message).toContain(existing.id.slice(0, 8));
          expect(response.json().message).toContain(state);
        } else {
          await controls.send('/task --no-plan --worker 2 --engine claude -- ' + imported.ref.url);
          expect(controls.cards.at(-1)?.text).toContain(existing.id.slice(0, 8));
          expect(controls.cards.at(-1)?.text).toContain(
            translate(
              client === 'topic' ? 'ru' : 'en',
              state === 'paused' ? 'Paused' : 'Action needed',
            ),
          );
        }
        expect(f.store.activeJobs(existing.id)).toHaveLength(0);
      }
      f.store.saveTask({ ...existing, agents: { ...profiles, worker: { engine: 'claude' } } });
      f.store.enqueue(f.store.getTask(existing.id), 'author', 'chat', 'Discuss the issue');
      await f.worker.tick();
      await vi.waitFor(() => expect(runs).toHaveLength(1));
      runs[0]!.finish();
      await vi.waitFor(() => expect(f.store.activeJobs(existing.id)).toHaveLength(0));
      expect(f.daddy.board(group.id).workers.slots[0]?.taskId).toBe(existing.id);
      const send = async (url: string) => {
        if (client === 'http') expect((await post(requestId, url)).statusCode).toBe(201);
        else await controls.send('/task --no-plan --worker 2 --engine claude -- ' + url);
      };
      const requirements = `GitHub issue: ${imported.ref.url}\nOnly update the offline parser fixture`;
      await send(requirements);
      const queued = f.store.getTask(existing.id);
      expect(queued.workerRequest).toEqual(workerRequest);
      await f.worker.tick();
      await vi.waitFor(() => expect(runs).toHaveLength(2));
      expect(runs[1]!.input.prompt).toContain('Only update the offline parser fixture');
      expect(runs[1]!.input.job.profile).toEqual(expectedProfile);
      expect(f.daddy.board(group.id).workers.slots[1]?.taskId).toBe(existing.id);
      runs[1]!.finish();
      await vi.waitFor(() => expect(f.store.activeJobs(existing.id)).toHaveLength(0));
      f.store.saveTask({ ...f.store.getTask(existing.id), state: 'complete' });
      if (client === 'http') {
        f.store.db
          .prepare('DELETE FROM settings WHERE key=?')
          .run(`task.queue:${group.id}:web:task:${requestId}`);
        const replay = await post(requestId, requirements);
        expect(replay.json()).toEqual({ id: existing.id });
        expect(f.store.tasks(group.id)).toHaveLength(1);
      }
      const created = await post(
        randomUUID(),
        requirements.replace(imported.ref.url, fresh.ref.url),
      );
      expect(created.statusCode).toBe(201);
      expect(f.store.getTask(created.json().id).workerRequest).toEqual(workerRequest);
      await f.worker.tick();
      await vi.waitFor(() => expect(runs).toHaveLength(3));
      expect(runs[2]!.input.prompt).toContain('Only update the offline parser fixture');
      expect(runs[2]!.input.job.profile).toEqual(expectedProfile);
      expect(f.daddy.board(group.id).workers.slots[1]?.taskId).toBe(created.json().id);
    } finally {
      read.mockRestore();
      runs.forEach(({ finish }) => finish());
      await controls.close();
      await f.close();
    }
  },
);

it.each([
  { client: 'http', empty: false, suffix: '/', changed: false },
  { client: 'http', empty: true, suffix: '', changed: true },
  { client: 'http', empty: true, suffix: '/', changed: false },
  { client: 'private', empty: false, suffix: '', changed: false },
  { client: 'private', empty: true, suffix: '/', changed: false },
  { client: 'topic', empty: false, suffix: '', changed: false },
  { client: 'topic', empty: true, suffix: '', changed: false },
])(
  'dispatches an assigned issue via $client, empty=$empty, changed=$changed',
  async ({ client, empty, suffix, changed }) => {
    const f = daddyFixture();
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const controls = confirmWorker(f, group.id, 'en', client === 'topic');
    const runs = holdWorker(f);
    try {
      const source = ticketInput(42);
      const task = await f.engine.createTicket({
        ...source,
        groupId: group.id,
        repoPath: f.dir,
        scope: f.workspace.scope,
        requirements: 'Keep the audited local constraint',
      });
      f.store.enqueue(task, 'author', 'chat', 'Discuss first');
      await f.worker.tick();
      await vi.waitFor(() => expect(runs).toHaveLength(1));
      runs[0]!.finish();
      await vi.waitFor(() => expect(f.store.activeJobs(task.id)).toHaveLength(0));
      await controls.command('--engine claude');
      const current = f.store.getTask(task.id);
      const keepPlan = client === 'http' && empty && !changed;
      if (changed || keepPlan)
        f.store.saveTask({
          ...current,
          planning: {
            result: { text: 'Old plan for A', revision: current.revision!, runId: randomUUID() },
          },
        });
      const requirements = changed
        ? 'GitHub issue: ' + source.ref.url + '\nOnly change B'
        : (client === 'topic' && empty ? 'GitHub issue: ' : '') + source.ref.url + suffix;
      if (client === 'http') {
        expect(
          (
            await controls.post('/tasks', {
              requestId: randomUUID(),
              requirements,
              ...(empty ? { workerRequest: {} } : {}),
            })
          ).statusCode,
        ).toBe(201);
      } else await controls.send('/task ' + (empty ? '--plan -- ' : '') + requirements);
      await f.worker.tick();
      await vi.waitFor(() => expect(runs).toHaveLength(2));
      if (!keepPlan) {
        expect(runs[1]!.input.job.kind).toBe('plan');
        expect(runs[1]!.input.job.profile).toEqual(profiles.daddy);
        expect(runs[1]!.input.prompt).toContain(
          changed ? 'Only change B' : 'Keep the audited local constraint',
        );
        runs[1]!.finish();
        await vi.waitFor(async () => {
          await f.worker.tick();
          expect(runs).toHaveLength(3);
        });
      }
      const implementation = runs[keepPlan ? 1 : 2]!;
      if (keepPlan) expect(implementation.input.prompt).toContain('Old plan for A');
      if (changed) expect(implementation.input.prompt).not.toContain('Old plan for A');
      expect(implementation.input.job.kind).toBe('implement');
      expect(implementation.input.job.profile).toEqual({ engine: 'claude' });
      expect(implementation.input.prompt).toContain(
        changed ? 'Only change B' : 'Keep the audited local constraint',
      );
      expect(f.daddy.board(group.id).workers.slots[0]?.taskId).toBe(task.id);
    } finally {
      runs.forEach(({ finish }) => finish());
      await controls.close();
      await f.close();
    }
  },
);

it('returns a committed web queue result after the selected folder moves', async () => {
  const f = daddyFixture();
  const group = f.daddy.create({ workspaceId: f.workspace.id });
  const controls = confirmWorker(f, group.id);
  const folder = join(f.dir, 'selected');
  mkdirSync(folder);
  vi.spyOn(f.daddy.workspaces, 'inspect').mockImplementation(async (input) => ({
    ...f.workspace,
    repoPath: realpathSync(input.path),
  }));
  const payload = {
    requestId: randomUUID(),
    requirements: 'Queue in selected folder',
    repository: { path: folder },
  };
  try {
    const original = await controls.post('/tasks', payload);
    expect(original.statusCode).toBe(201);
    expect((await controls.post('/tasks', payload)).json()).toEqual(original.json());
    renameSync(folder, folder + '-moved');
    const replay = await controls.post('/tasks', payload);
    expect(replay.statusCode).toBe(201);
    expect(replay.json()).toEqual(original.json());
    const fresh = await controls.post('/tasks', { ...payload, requestId: randomUUID() });
    expect(fresh.statusCode).not.toBe(201);
    expect(f.store.tasks(group.id)).toHaveLength(1);
    expect(f.store.getTask(original.json().id).repoPath).toBe(folder);
  } finally {
    await controls.close();
    await f.close();
  }
});

it('merges an independent web edit at Telegram force confirmation and leaves a conflicting run active', async () => {
  const f = daddyFixture();
  const runs = holdWorker(f);
  const group = f.daddy.create({ workspaceId: f.workspace.id });
  const controls = confirmWorker(f, group.id);
  const { prompt, confirm, save } = controls;
  try {
    const task = await f.daddy.createTask(group.id, {
      validatePlan: false,
      requirements: 'Keep an active author attempt',
      requestId: 'force-merge',
    });
    await f.worker.tick();
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    const active = runs[0]!.input;
    const conflicting = await prompt();
    const newModel = { ...profiles.worker, model: 'parallel-model' };
    expect((await save(newModel, profiles.worker)).statusCode).toBe(200);
    await confirm(conflicting);
    expect(f.daddy.board(group.id).workers.slots[0]?.profile).toEqual(newModel);
    expect(f.store.getTask(task.id).generation).toBe(task.generation);
    expect(active.signal.aborted).toBe(false);
    expect(f.store.jobs(task.id).find(({ id }) => id === active.job.id)?.status).toBe('running');

    const validate = vi.spyOn(f.daddy.catalogue, 'validate').mockImplementation(async (profile) => {
      if (profile.model === 'high-only' && profile.effort && profile.effort !== 'max')
        throw new AppError('effort_unavailable', 'Choose max effort', 422);
    });
    try {
      const incompatible = await prompt('high-only');
      const later = { ...newModel, effort: 'medium' };
      expect((await save(later, newModel)).statusCode).toBe(200);
      await confirm(incompatible);
      expect(f.daddy.board(group.id).workers.slots[0]?.profile).toEqual(later);
      expect(f.store.getTask(task.id).generation).toBe(task.generation);
      expect(active.signal.aborted).toBe(false);
      expect(f.store.jobs(task.id).find(({ id }) => id === active.job.id)?.status).toBe('running');
      expect((await save(newModel, later)).statusCode).toBe(200);
    } finally {
      validate.mockRestore();
    }

    const compatible = await prompt();
    expect((await save({ ...newModel, effort: 'medium' }, newModel)).statusCode).toBe(200);
    expect(active.signal.aborted).toBe(false);
    await confirm(compatible);
    const merged = { ...profiles.daddy, effort: 'medium' };
    expect(f.daddy.board(group.id).workers.slots[0]?.profile).toEqual(merged);
    expect(active.signal.aborted).toBe(true);
    expect(f.store.getTask(task.id).generation).toBe(task.generation + 1);
    expect(
      f.store.activeJobs().find((job) => job.taskId === task.id && job.status === 'queued')
        ?.profile,
    ).toEqual(merged);
    await confirm(compatible);
    expect(f.store.getTask(task.id).generation).toBe(task.generation + 1);
  } finally {
    runs.forEach(({ finish }) => finish());
    await controls.close();
    await f.close();
  }
});

it.each([
  { choice: 'standard', model: 'standard', unsupported: true },
  { choice: 'gpt-5.6-sol default', model: 'gpt-5.6-sol', unsupported: false },
  { choice: 'gpt-6-astra default', model: 'gpt-6-astra', unsupported: false },
])('shows and applies the default effort for $choice', async ({ choice, model, unsupported }) => {
  const f = daddyFixture();
  const runs = holdWorker(f);
  const group = f.daddy.create({ workspaceId: f.workspace.id });
  const controls = confirmWorker(f, group.id);
  const validate = vi.spyOn(f.daddy.catalogue, 'validate').mockImplementation(async (profile) => {
    if (unsupported && profile.model === model && profile.effort)
      throw new AppError('effort_unavailable', 'The model uses its default effort', 422);
  });
  try {
    const task = await f.daddy.createTask(group.id, {
      validatePlan: false,
      requirements: 'Resume without an effort override',
      requestId: 'force-default',
    });
    await f.worker.tick();
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    const active = runs[0]!.input;
    expect(active.job.profile?.effort).toBe(profiles.worker.effort);
    if (choice.endsWith(' default')) {
      const defaultProfile = { engine: 'codex', model };
      await controls.command(choice);
      expect(f.daddy.board(group.id).workers.slots[0]?.profile).toEqual(defaultProfile);
      expect(active.signal.aborted).toBe(false);
      expect(f.store.jobs(task.id).find(({ id }) => id === active.job.id)?.status).toBe('running');
      expect((await controls.save(profiles.worker, defaultProfile)).statusCode).toBe(200);
    }
    const confirmation = await controls.prompt(choice);
    expect(controls.cards.at(-1)?.text).toContain('codex · ' + model + ' · Default');
    expect(
      f.daddy.board(group.id).workers.slots[0]?.profile?.effort ?? profiles.worker.effort,
    ).toBe(profiles.worker.effort);
    expect(active.signal.aborted).toBe(false);
    await controls.confirm(confirmation);
    expect(f.daddy.board(group.id).workers.slots[0]?.profile).toEqual({ engine: 'codex', model });
    expect(active.signal.aborted).toBe(true);
    expect(
      f.store.activeJobs().find((job) => job.taskId === task.id && job.status === 'queued')
        ?.profile,
    ).toEqual({ engine: 'codex', model });
  } finally {
    validate.mockRestore();
    runs.forEach(({ finish }) => finish());
    await controls.close();
    await f.close();
  }
});

it.each(
  ['max', undefined].flatMap((initial) =>
    [false, true].flatMap((force) =>
      [false, true].map((explicit) => ({ initial, force, explicit })),
    ),
  ),
)(
  'worker effort intent: $initial, force=$force, explicit=$explicit',
  async ({ initial, force, explicit }) => {
    const f = daddyFixture();
    const runs = holdWorker(f);
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const controls = confirmWorker(f, group.id);
    const baseline = { ...profiles.worker, effort: initial };
    const later = { ...baseline, effort: 'medium' };
    const model = profiles.daddy.model!;
    const choice = model + (explicit ? ' ' + (initial ?? 'default') : '');
    try {
      expect((await controls.save(baseline, profiles.worker)).statusCode).toBe(200);
      const task = await f.daddy.createTask(group.id, {
        validatePlan: false,
        requirements: 'Preserve explicit choice on the slot',
        requestId: 'worker-effort-intent',
      });
      await f.worker.tick();
      await vi.waitFor(() => expect(runs).toHaveLength(1));
      const active = runs[0]!.input;
      if (force) {
        const confirmation = await controls.prompt(choice);
        expect((await controls.save(later, baseline)).statusCode).toBe(200);
        await controls.confirm(confirmation);
      } else {
        let release!: () => void;
        const blocked = new Promise<void>((resolve) => {
          release = resolve;
        });
        const validation = vi
          .spyOn(f.daddy.catalogue, 'validate')
          .mockImplementationOnce(() => blocked);
        const pending = controls.command(choice);
        try {
          await vi.waitFor(() => expect(validation).toHaveBeenCalledOnce());
          expect((await controls.save(later, baseline)).statusCode).toBe(200);
        } finally {
          release();
          await pending;
          validation.mockRestore();
        }
      }
      const expected = explicit ? later : { ...later, model };
      expect(f.daddy.board(group.id).workers.slots[0]?.profile).toEqual(expected);
      expect(active.signal.aborted).toBe(force && !explicit);
      expect(f.store.getTask(task.id).generation).toBe(
        task.generation + Number(force && !explicit),
      );
      if (explicit) expect(controls.cards.at(-1)?.text).toContain('worker.profile.effort');
      if (force && !explicit)
        expect(
          f.store.activeJobs().find((job) => job.taskId === task.id && job.status === 'queued')
            ?.profile,
        ).toEqual(expected);
    } finally {
      runs.forEach(({ finish }) => finish());
      await controls.close();
      await f.close();
    }
  },
);

it.each(
  [false, true].flatMap((force) =>
    (['model', 'engine', 'effort'] as const).map((field) => ({ force, field })),
  ),
)('worker named selection: $field, force=$force', async ({ force, field }) => {
  const f = daddyFixture();
  const runs = holdWorker(f);
  const group = f.daddy.create({ workspaceId: f.workspace.id });
  const controls = confirmWorker(f, group.id);
  const baseline = profiles.worker;
  const later =
    field === 'model'
      ? { ...baseline, model: profiles.daddy.model }
      : field === 'engine'
        ? { engine: 'claude', model: 'sonnet', effort: 'high' }
        : { ...baseline, effort: 'medium' };
  const choice = baseline.model! + (field === 'engine' ? ' --engine codex' : '');
  try {
    const task = await f.daddy.createTask(group.id, {
      validatePlan: false,
      requirements: 'Keep the explicitly selected model and engine',
      requestId: 'worker-named-selection',
    });
    await f.worker.tick();
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    const active = runs[0]!.input;
    if (force) {
      const confirmation = await controls.prompt(choice);
      expect((await controls.save(later, baseline)).statusCode).toBe(200);
      await controls.confirm(confirmation);
    } else {
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const validation = vi
        .spyOn(f.daddy.catalogue, 'validate')
        .mockImplementationOnce(() => blocked);
      const pending = controls.command(choice);
      try {
        await vi.waitFor(() => expect(validation).toHaveBeenCalledOnce());
        expect((await controls.save(later, baseline)).statusCode).toBe(200);
      } finally {
        release();
        await pending;
        validation.mockRestore();
      }
    }
    expect((await controls.read()).json().workers.slots[0].profile).toEqual(later);
    const restarted = force && field === 'effort';
    expect(active.signal.aborted).toBe(restarted);
    expect(f.store.getTask(task.id).generation).toBe(task.generation + Number(restarted));
    if (field !== 'effort')
      expect(controls.cards.at(-1)?.text).toContain('worker.profile.' + field);
    if (restarted)
      expect(f.store.activeJobs(task.id).find((job) => job.status === 'queued')?.profile).toEqual(
        later,
      );
  } finally {
    runs.forEach(({ finish }) => finish());
    await controls.close();
    await f.close();
  }
});

it.each(
  (['daddy', 'worker', 'architect', 'task'] as const).flatMap((role) => [
    { role, inTopic: false },
    { role, inTopic: true },
  ]),
)(
  'offers default effort and engine configuration in the $role profile menu, topic=$inTopic',
  async ({ role, inTopic }) => {
    const f = daddyFixture();
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const locale = inTopic ? 'ru' : 'en';
    const controls = confirmWorker(f, group.id, locale, inTopic);
    try {
      const task =
        role === 'task'
          ? await f.daddy.createTask(group.id, {
              requirements: 'Choose an explicit task architect',
              requestId: 'architect-default',
            })
          : undefined;
      const menu = () =>
        controls.confirm(task ? 'dad:arch-task:' + task.id : 'dad:models:' + group.id + ':' + role);
      const click = async (name: string) => {
        const button = controls.cards
          .at(-1)
          ?.buttons?.flat()
          .find((button) => button.text === name);
        expect(button, 'missing button ' + name).toBeDefined();
        if (button && 'callback_data' in button && button.callback_data)
          await controls.confirm(button.callback_data);
      };
      const profile = async () => {
        const board = (await controls.read()).json();
        return task
          ? board.tasks.find(({ id }: { id: string }) => id === task.id)?.architectProfile
          : board.group[role === 'architect' ? 'architectProfile' : role];
      };
      const select = async (model: string, effort: string) => {
        await menu();
        await click('codex · ' + model);
        await click(effort);
      };
      await select('gpt-6-astra', 'max');
      expect(await profile()).toEqual(profiles.daddy);
      await select('gpt-5.6-sol', translate(locale, 'Default'));
      expect(await profile()).toEqual({ engine: 'codex', model: 'gpt-5.6-sol' });
      const list = vi.spyOn(f.daddy.catalogue, 'list');
      for (const unavailable of [false, true]) {
        if (unavailable) list.mockRejectedValue(new Error('Offline catalogue'));
        else list.mockResolvedValue([]);
        await menu();
        await click('codex · ' + translate(locale, 'Engine configuration'));
        expect(await profile()).toEqual({ engine: 'codex' });
      }
      if (role === 'task' || role === 'architect') {
        expect(f.daddy.group(group.id).daddy.model).toBeDefined();
        await menu();
        await click(
          translate(
            locale,
            task ? 'Use the session architect profile' : 'Use the shared reviewer profile',
          ),
        );
        expect(await profile()).toBeUndefined();
      }
      list.mockRestore();
    } finally {
      vi.restoreAllMocks();
      await controls.close();
      await f.close();
    }
  },
);

it.each(
  ['http', 'telegram'].flatMap((client) =>
    [false, true].flatMap((occupied) =>
      [false, true].map((converged) => ({ client, occupied, converged })),
    ),
  ),
)(
  'checks the $client bulk profile against shown slot overrides, occupied=$occupied, converged=$converged',
  async ({ client, occupied, converged }) => {
    const f = daddyFixture();
    const runs = occupied ? holdWorker(f) : [];
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const controls = confirmWorker(f, group.id);
    try {
      if (occupied) {
        await f.daddy.createTask(group.id, {
          validatePlan: false,
          requirements: 'Keep the current run active',
          requestId: 'occupied-bulk-profile',
        });
        await f.worker.tick();
        await vi.waitFor(() => expect(runs).toHaveLength(1));
      }
      const baseline = profiles.worker;
      const later = { ...baseline, effort: 'medium' };
      const preview = async (fresh = false) => {
        const board = (await controls.read()).json();
        if (client === 'http')
          return () =>
            controls.post('/settings', {
              profiles: { worker: { engine: 'codex' } },
              autoMerge: true,
              applyWorkers: fresh,
              baseline: {
                profiles: { worker: board.workerDefault },
                workerSlotProfiles:
                  board.group.workerSlots?.flatMap(
                    ({ number, profile }: { number: number; profile?: AgentProfile }) =>
                      profile ? [{ number, profile }] : [],
                  ) ?? [],
              },
            });
        await controls.confirm('dad:models:' + group.id + ':worker');
        const button = controls.cards
          .at(-1)!
          .buttons!.flat()
          .find(({ text }) => text === 'codex · Engine configuration')!;
        if (!('callback_data' in button) || !button.callback_data)
          throw new Error('Missing profile button');
        return () => controls.confirm(button.callback_data!);
      };
      const stale = await preview();
      if (converged)
        await f.daddy.settings(group.id, { profiles: { worker: { engine: 'codex' } } });
      if (client === 'http') await controls.command('gpt-5.6-sol medium');
      else
        expect(
          (await controls.save(later, converged ? { engine: 'codex' } : baseline)).statusCode,
        ).toBe(200);
      const response = await stale();
      if (client === 'http') expect(response).toMatchObject({ statusCode: 409 });
      else expect(controls.cards.at(-1)?.text).toContain('workerSlotProfiles');
      const kept = (await controls.read()).json();
      expect(kept.workers.slots[0].profile).toEqual(later);
      expect(kept.group.autoMerge).toBe(false);
      await (
        await preview(true)
      )();
      const saved = (await controls.read()).json();
      expect(saved.workerDefault).toEqual({ engine: 'codex' });
      expect(saved.workers.slots[0].profile).toBeUndefined();
      for (const { input } of runs) expect(input.signal.aborted).toBe(false);
    } finally {
      runs.forEach(({ finish }) => finish());
      await controls.close();
      await f.close();
    }
  },
);

it.each([false, true])(
  'queues explicit worker engine, named model and inheritance in topic=%s',
  async (inTopic) => {
    const f = daddyFixture();
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const controls = confirmWorker(f, group.id, 'en', inTopic);
    const runs = holdWorker(f);
    try {
      await controls.send('/task --no-plan --engine claude -- Engine only');
      await controls.send('/task --no-plan --model gpt-5.6-sol --effort medium -- Named model');
      await controls.send('/task --no-plan -- Inherited worker');
      const byTitle = Object.fromEntries(
        f.store
          .tasks(group.id)
          .map((task) => [task.requirements, f.store.jobs(task.id)[0]?.profile]),
      );
      expect(byTitle).toEqual({
        'Engine only': { engine: 'claude' },
        'Named model': { ...profiles.worker, effort: 'medium' },
        'Inherited worker': profiles.worker,
      });
      await f.worker.tick();
      await vi.waitFor(() => expect(runs).toHaveLength(1));
      expect(runs[0]!.input.job.profile).toEqual({ engine: 'claude' });
    } finally {
      runs.forEach(({ finish }) => finish());
      await controls.close();
      await f.close();
    }
  },
);

it.each(['http', 'telegram'] as const)(
  'preserves a later queued worker request during %s bulk save, before and after assignment',
  async (client) => {
    const f = daddyFixture();
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const controls = confirmWorker(f, group.id);
    const runs = holdWorker(f);
    const profile = { ...profiles.worker, effort: 'medium' };
    try {
      let callback = '';
      if (client === 'telegram') {
        await controls.confirm('dad:models:' + group.id + ':worker');
        const button = controls.cards
          .at(-1)!
          .buttons!.flat()
          .find((button) => button.text === 'codex · Engine configuration');
        if (!button || !('callback_data' in button) || !button.callback_data)
          throw new Error('Missing choice');
        callback = button.callback_data;
      }
      const bulk = async () => {
        if (client === 'telegram') {
          await controls.confirm(callback);
          expect(controls.cards.at(-1)?.text).toContain('workerTaskProfiles');
        } else {
          const result = await controls.post('/settings', {
            profiles: { worker: { engine: 'codex' } },
            autoMerge: true,
            baseline: { profiles: { worker: profiles.worker }, workerSlotProfiles: [] },
          });
          expect(result.statusCode).toBe(409);
        }
      };
      if (client === 'http')
        await controls.send(
          '/task --no-plan --worker 1 --model gpt-5.6-sol --effort medium -- Preserve request',
        );
      else
        expect(
          (
            await controls.post('/tasks', {
              requirements: 'Preserve request',
              requestId: randomUUID(),
              validatePlan: false,
              workerRequest: { slot: 1, profile },
            })
          ).statusCode,
        ).toBe(201);
      const task = f.store.tasks(group.id)[0]!;
      await bulk();
      expect(f.store.getTask(task.id).workerRequest?.profile).toEqual(profile);
      expect(f.store.jobs(task.id)[0]?.profile).toEqual(profile);
      await f.worker.tick();
      await vi.waitFor(() => expect(runs).toHaveLength(1));
      expect(runs[0]!.input.job.profile).toEqual(profile);
      if (client === 'http') {
        await bulk();
      } else {
        await controls.confirm(callback);
        expect(controls.cards.at(-1)?.text).toMatch(/workerSlotProfiles|workerTaskProfiles/);
      }
      expect((await controls.read()).json().group.autoMerge).toBe(false);
      if (client === 'http') {
        const board = (await controls.read()).json();
        const fresh = await controls.post('/settings', {
          profiles: { worker: { engine: 'codex' } },
          baseline: {
            profiles: { worker: board.workerDefault },
            workerSlotProfiles: [{ number: 1, profile }],
            workerTaskProfiles: { [task.id]: profile },
          },
        });
        expect(fresh.statusCode).toBe(200);
        expect(f.store.getTask(task.id).workerRequest?.profile).toEqual({ engine: 'codex' });
        expect(runs[0]!.input.signal.aborted).toBe(false);
      }
    } finally {
      runs.forEach(({ finish }) => finish());
      await controls.close();
      await f.close();
    }
  },
);

it.each([false, true])(
  'uses the chosen architect engine in the first queued plan, topic=%s',
  async (inTopic) => {
    const f = daddyFixture();
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const controls = confirmWorker(f, group.id, 'en', inTopic);
    try {
      await f.daddy.settings(group.id, { architectProfile: profiles.worker });
      expect(
        (
          await controls.post('/tasks', {
            requirements: 'Web chooses engine',
            requestId: randomUUID(),
            architectProfile: { engine: 'codex' },
          })
        ).statusCode,
      ).toBe(201);
      await controls.send('/task --architect-engine codex -- Telegram chooses engine');
      await controls.send('/task Inherited architect');
      const byTitle = Object.fromEntries(
        f.store
          .tasks(group.id)
          .map((task) => [task.requirements, f.store.jobs(task.id)[0]?.profile]),
      );
      expect(byTitle).toEqual({
        'Web chooses engine': { engine: 'codex' },
        'Telegram chooses engine': { engine: 'codex' },
        'Inherited architect': profiles.worker,
      });
    } finally {
      await controls.close();
      await f.close();
    }
  },
);

it.each([
  { provider: 'gitlab', client: 'telegram' },
  { provider: 'arcanum', client: 'http' },
  { provider: 'github', client: 'http' },
  { provider: 'github', client: 'http-task-action' },
])('keeps review work paused for $provider through $client', async ({ provider, client }) => {
  const f = daddyFixture();
  const group = f.daddy.create({ workspaceId: f.workspace.id });
  const controls = confirmWorker(f, group.id);
  try {
    const task = await f.engine.create({
      groupId: group.id,
      requirements: 'Review after the session resumes',
      repoPath: f.dir,
      ref: {
        kind: 'pull_request',
        provider,
        host: 'fixture.local',
        repo: 'test/repo',
        number: 42,
        url: 'https://fixture.local/pr/42',
      },
    });
    f.store.saveTask({ ...task, round: 15, reviewRoundLimit: 15 });
    await f.engine.review(task.id);
    expect(f.store.getTask(task.id).state).toBe('paused');
    const beforePause = f.daddy.group(group.id).generation;
    await f.daddy.pause(group.id);
    const expected = {
      task: {
        head: task.revision!.head,
        revision: task.revision,
        generation: f.store.getTask(task.id).generation,
      },
      groupGeneration: f.daddy.group(group.id).generation,
      limit: 15,
    };
    const path = '/tasks/' + task.id + '/review-limit';
    expect((await controls.post(path, { limit: 16, expected })).statusCode).toBe(200);
    if (client === 'http-task-action') {
      const legacy = {
        taskId: task.id,
        action: 'resume-review-limit',
        expectedHead: expected.task.head,
        expectedGeneration: expected.task.generation,
        expectedRevision: expected.task.revision,
      };
      const request = {
        ...legacy,
        expectedGroupGeneration: beforePause,
        expectedLimit: 16,
      };
      expect((await controls.post('/task-action', legacy)).statusCode).toBe(409);
      await f.daddy.resume(group.id);
      expect((await controls.post('/task-action', legacy)).statusCode).toBe(409);
      expect((await controls.post('/task-action', request)).statusCode).toBe(409);
      expect(f.store.getTask(task.id).state).toBe('paused');
      const current = { ...request, expectedGroupGeneration: f.daddy.group(group.id).generation };
      expect(
        (
          await controls.post(path, {
            limit: 30,
            expected: { ...expected, groupGeneration: current.expectedGroupGeneration, limit: 16 },
          })
        ).statusCode,
      ).toBe(200);
      expect((await controls.post('/task-action', current)).statusCode).toBe(409);
      expect(
        (
          await controls.post('/task-action', {
            ...current,
            expectedLimit: 30,
            expectedRevision: { ...expected.task.revision, base: 'stale' },
          })
        ).statusCode,
      ).toBe(409);
      expect(f.store.getTask(task.id)).toMatchObject({ state: 'paused', round: 15 });
      expect(f.store.activeJobs(task.id)).toHaveLength(0);
      expect(
        (await controls.post('/task-action', { ...current, expectedLimit: 30 })).statusCode,
      ).toBe(200);
      await f.engine.review(task.id);
      expect(f.store.getTask(task.id)).toMatchObject({ state: 'reviewing', round: 16 });
      expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'review' }]);
      return;
    }
    const prepareResume = async () => {
      if (client === 'http') {
        const snapshot = {
          ...expected,
          groupGeneration: f.daddy.group(group.id).generation,
          limit: f.store.getTask(task.id).reviewRoundLimit!,
        };
        return async () => (await controls.post(path + '/resume', snapshot)).statusCode;
      }
      await controls.confirm('dad:task:' + task.id);
      const button = controls.cards
        .at(-1)
        ?.buttons?.flat()
        .find(({ text }) => text === 'Resume task');
      if (!button || !('callback_data' in button) || !button.callback_data)
        throw new Error('Missing resume button');
      return async () => {
        await controls.confirm(button.callback_data!);
      };
    };
    const assertRejected = async (resume: Awaited<ReturnType<typeof prepareResume>>) => {
      const result = await resume();
      if (client === 'http') expect(result).toBe(409);
      expect(f.store.getTask(task.id)).toMatchObject({ state: 'paused', round: 15 });
      expect(f.store.activeJobs(task.id)).toHaveLength(0);
    };
    await assertRejected(await prepareResume());
    await f.daddy.resume(group.id);
    expect(f.store.getTask(task.id).state).toBe('paused');
    const beforeLimitChange = await prepareResume();
    expect(
      (
        await controls.post(path, {
          limit: 30,
          expected: { ...expected, groupGeneration: f.daddy.group(group.id).generation, limit: 16 },
        })
      ).statusCode,
    ).toBe(200);
    await assertRejected(beforeLimitChange);
    const accepted = await (await prepareResume())();
    if (client === 'http') expect(accepted).toBe(200);
    expect(f.store.getTask(task.id)).toMatchObject({ state: 'queued', round: 15 });
    await f.engine.review(task.id);
    expect(f.store.getTask(task.id)).toMatchObject({ state: 'reviewing', round: 16 });
    expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'review' }]);
  } finally {
    await controls.close();
    await f.close();
  }
});

it('keeps the workspace notification preference and callback receipt in one transaction', async () => {
  const f = daddyFixture();
  const group = f.daddy.create({ workspaceId: f.workspace.id });
  const controls = confirmWorker(f, group.id);
  try {
    await controls.confirm('notifications:mentions-off');
    await controls.confirm('notifications:all');
    expect(f.store.setting('notifications.telegram')).toEqual({
      enabled: true,
      mode: 'all',
      mentionOwner: false,
    });
    expect(f.store.db.prepare('SELECT id FROM bot_receipts ORDER BY id').all()).toEqual([
      { id: 1 },
      { id: 2 },
    ]);
  } finally {
    await controls.close();
    await f.close();
  }
});

it('clears a worker slot model through Telegram and HTTP while retaining its engine', async () => {
  const f = daddyFixture();
  const group = f.daddy.create({ workspaceId: f.workspace.id });
  const controls = confirmWorker(f, group.id);
  const engineProfile = { engine: profiles.worker.engine };
  try {
    await controls.command('--engine codex');
    expect((await controls.read()).json().workers.slots[0].profile).toEqual(engineProfile);
    await controls.command('gpt-5.6-sol max');
    expect((await controls.read()).json().workers.slots[0].profile).toEqual(profiles.worker);
    const baseline = { engine: 'codex', model: profiles.worker.model };
    expect((await controls.save(baseline, profiles.worker)).statusCode).toBe(200);
    expect((await controls.save(profiles.worker, baseline)).statusCode).toBe(200);
    expect((await controls.save(engineProfile, baseline)).statusCode).toBe(409);
    expect((await controls.read()).json().workers.slots[0].profile).toEqual(profiles.worker);
    expect((await controls.save(engineProfile, profiles.worker)).statusCode).toBe(200);
    expect((await controls.read()).json().workers.slots[0].profile).toEqual(engineProfile);
  } finally {
    await controls.close();
    await f.close();
  }
});

it.each(
  (['en', 'ru'] as const).flatMap((locale) =>
    [false, true].flatMap((occupied) =>
      [false, true].map((supported) => ({ locale, occupied, supported })),
    ),
  ),
)(
  'worker save reply: $locale, occupied=$occupied, supports inherited effort=$supported',
  async ({ locale, occupied, supported }) => {
    const f = daddyFixture();
    const runs = holdWorker(f);
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const controls = confirmWorker(f, group.id, locale);
    const target = { engine: 'claude', model: 'next-model' };
    const validate = vi.spyOn(f.daddy.catalogue, 'validate').mockImplementation(async (profile) => {
      if (!supported && profile.model === target.model && profile.effort)
        throw new AppError('effort_unavailable', 'Use the default reasoning effort', 422);
    });
    try {
      const baseline = { engine: 'claude', model: 'old-model', effort: 'high' };
      expect((await controls.save(baseline, profiles.worker)).statusCode).toBe(200);
      if (occupied) {
        await f.daddy.createTask(group.id, {
          validatePlan: false,
          requirements: 'Keep the current author attempt',
          requestId: 'worker-reply',
        });
        await f.worker.tick();
        await vi.waitFor(() => expect(runs).toHaveLength(1));
      }
      await controls.command(target.model + (occupied ? '' : ' --force'));
      const saved = (await controls.read()).json().workers.slots[0].profile;
      expect(saved).toEqual(supported ? { ...target, effort: 'high' } : target);
      const title = translate(locale, 'Worker {number} model saved · {profile}', {
        number: 1,
        profile: [saved.engine, saved.model, saved.effort ?? translate(locale, 'Default')].join(
          ' · ',
        ),
      });
      expect(controls.cards.at(-1)).toBe(title);
      if (occupied) expect(runs[0]!.input.signal.aborted).toBe(false);
    } finally {
      validate.mockRestore();
      runs.forEach(({ finish }) => finish());
      await controls.close();
      await f.close();
    }
  },
);

it('legacy force confirmation requires a fresh preview', async () => {
  const f = daddyFixture();
  const runs = holdWorker(f);
  const group = f.daddy.create({ workspaceId: f.workspace.id });
  const controls = confirmWorker(f, group.id);
  try {
    const task = await f.daddy.createTask(group.id, {
      validatePlan: false,
      requirements: 'Keep the active run until a valid confirmation',
      requestId: 'legacy-force',
    });
    await f.worker.tick();
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    const active = runs[0]!.input;
    const fresh = await controls.prompt();
    const legacyKey = 'legacy_force_001';
    expect(
      f.store.db
        .prepare(
          "INSERT INTO bot_actions(id,data,consumed) SELECT ?,json_remove(data,'$.confirmedProfile'),consumed FROM bot_actions WHERE id=?",
        )
        .run(legacyKey, fresh.slice('dad:force:'.length)).changes,
    ).toBe(1);
    await controls.confirm('dad:force:' + legacyKey);
    expect(f.store.getTask(task.id).generation).toBe(task.generation);
    expect(active.signal.aborted).toBe(false);
    expect(f.store.jobs(task.id).find(({ id }) => id === active.job.id)?.status).toBe('running');
    expect(f.daddy.board(group.id).workers.slots[0]?.profile ?? profiles.worker).toEqual(
      profiles.worker,
    );
    expect(controls.cards.at(-1)?.text).toContain('Open a fresh card');

    await controls.confirm(fresh);
    expect(f.daddy.board(group.id).workers.slots[0]?.profile).toEqual(profiles.daddy);
    expect(active.signal.aborted).toBe(true);
    expect(f.store.getTask(task.id).generation).toBe(task.generation + 1);
    await controls.confirm(fresh);
    expect(f.store.getTask(task.id).generation).toBe(task.generation + 1);
  } finally {
    runs.forEach(({ finish }) => finish());
    await controls.close();
    await f.close();
  }
});

it('keeps a result that is already being saved when the model is switched', async () => {
  const f = daddyFixture();
  const group = f.daddy.create({ workspaceId: f.workspace.id });
  let saveCommit!: (head: string) => void;
  const saved = new Promise<string>((resolve) => {
    saveCommit = resolve;
  });
  vi.mocked(f.checkouts.commitTicket).mockReturnValue(saved);
  try {
    const task = await f.daddy.createTask(group.id, {
      validatePlan: false,
      requirements: 'Save before switching',
      requestId: 'saving',
    });
    await f.worker.tick();
    await vi.waitFor(() => expect(f.checkouts.commitTicket).toHaveBeenCalledOnce());
    expect(await f.daddy.configureWorker(group.id, 1, profiles.daddy, { force: true })).toEqual({
      restarted: false,
      profile: profiles.daddy,
    });
    saveCommit('b'.repeat(40));
    await vi.waitFor(() =>
      expect(f.store.getTask(task.id)).toMatchObject({
        state: 'ready_for_review',
        pendingAuthorHead: 'b'.repeat(40),
        agents: { worker: profiles.daddy },
      }),
    );
    expect(f.store.jobs(task.id)).toHaveLength(1);
  } finally {
    saveCommit('b'.repeat(40));
    await f.close();
  }
});

it('applies the common worker profile to overridden slots, assigned tasks and queued turns', async () => {
  const f = daddyFixture(),
    runs = holdWorker(f);
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id, workerLimit: 2 });
    const override = { engine: 'claude', model: 'sonnet', effort: 'high' };
    await f.daddy.configureWorker(group.id, 1, override);
    const task = await f.daddy.createTask(group.id, {
      validatePlan: false,
      requirements: 'Active job',
      requestId: 'active',
      workerRequest: { slot: 1 },
    });
    await f.worker.tick();
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    const waiting = await f.daddy.createTask(group.id, {
      validatePlan: false,
      requirements: 'Next job',
      requestId: 'waiting',
      workerRequest: { profile: override },
    });
    await f.daddy.settings(group.id, { profiles: { worker: profiles.worker }, applyWorkers: true });
    const board = f.daddy.board(group.id);
    expect(board.workers.slots.every((s) => !s.profile)).toBe(true);
    expect(board.workerDefault).toEqual(profiles.worker);
    expect(runs[0].input.signal.aborted).toBe(false);
    expect(runs[0].input.job.profile).toEqual(override);
    expect(f.store.getTask(task.id).agents?.worker).toEqual(profiles.worker);
    expect(f.store.getTask(waiting.id).workerRequest?.profile).toEqual(profiles.worker);
    expect(f.store.activeJobs(waiting.id)[0].profile).toEqual(profiles.worker);
    runs[0].input.onSession('stale-author-thread');
    expect(f.store.getTask(task.id).authorThreadId).toBeUndefined();
  } finally {
    runs.forEach((r) => r.finish());
    await f.close();
  }
});

it('forces a busy coordinator onto the selected model, preserving its request and rejecting late tools', async () => {
  const f = daddyFixture();
  let finish!: () => void;
  const held = new Promise<void>((r) => {
    finish = r;
  });
  f.runtime.runSession.mockImplementationOnce(async (input) => {
    input.onSession('previous-coordinator');
    await held;
    return { status: 'completed', summary: 'Ignored late result', checkedHead: '' };
  });
  try {
    const group = f.daddy.create({
      workspaceId: f.workspace.id,
      message: 'Continue the original request',
    });
    f.daddy.tick();
    await vi.waitFor(() => expect(f.runtime.runSession).toHaveBeenCalledOnce());
    const active = f.runtime.runSession.mock.calls[0][0];
    const previous = f.store.daddyJobs(group.id)[0];
    f.daddy.chat(group.id, 'Another request');
    const profile = { engine: 'claude', model: 'sonnet', effort: 'high' };
    await expect(
      f.daddy.settings(group.id, { profiles: { daddy: profile } }),
    ).rejects.toMatchObject({ code: 'daddy_busy' });
    await f.daddy.settings(group.id, { profiles: { daddy: profile }, forceDaddy: true });
    expect(active.signal.aborted).toBe(true);
    expect(f.store.getGroup(group.id).daddyThreadId).toBeUndefined();
    expect(f.store.daddyJobs(group.id).filter((j) => j.status === 'queued')).toMatchObject([
      { firstAttemptId: previous.id, input: previous.input, profile },
      { input: 'Another request', profile },
    ]);
    await expect(active.onTool('read_board', {}, 'late')).rejects.toThrow('no longer active');
    finish();
    await vi.waitFor(() => {
      f.daddy.tick();
      expect(f.runtime.runSession).toHaveBeenCalledTimes(2);
    });
    expect(f.runtime.runSession.mock.calls[1][0].profile).toEqual(profile);
    expect(f.store.messages(group.id).some((m) => m.text === 'Ignored late result')).toBe(false);
  } finally {
    finish();
    await f.close();
  }
});

it('restarts an active shared review while retaining its draft and draft publication gate', async () => {
  const f = daddyFixture(),
    runs = holdWorker(f);
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const task = await f.engine.create({
      groupId: group.id,
      requirements: 'Review a PR',
      repoPath: f.dir,
      ref: {
        provider: 'demo',
        host: 'demo',
        repo: 'test/repo',
        number: 12,
        url: 'https://example.test/pull/12',
      },
    });
    await f.engine.review(task.id);
    await f.worker.tick();
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    const previous = f.store.getTask(task.id);
    const profile = { engine: 'claude', model: 'sonnet', effort: 'high' };
    await f.daddy.settings(group.id, { profiles: { daddy: profile }, forceDaddy: true });
    const active = f.store.activeJobs(task.id);
    expect(active).toMatchObject([
      { kind: 'review', status: 'queued', profile, firstAttemptId: runs[0].input.job.id },
    ]);
    expect(f.store.getTask(task.id)).toMatchObject({
      review: { id: previous.review!.id },
      reviewFinished: false,
      generation: previous.generation + 1,
    });
    expect(runs[0].input.signal.aborted).toBe(true);
    runs[0].finish();
    await vi.waitFor(() =>
      expect(f.store.jobs(task.id).find((j) => j.id === runs[0].input.job.id)?.status).toBe(
        'cancelled',
      ),
    );
    await vi.waitFor(async () => {
      await f.worker.tick();
      expect(runs).toHaveLength(2);
    });
    expect(runs[1].input.job.profile).toEqual(profile);
  } finally {
    runs.forEach((r) => r.finish());
    await f.close();
  }
});

it.each(
  ['http', 'private', 'topic'].flatMap((route) =>
    [
      'indented',
      'comment',
      'inline',
      'title',
      'definition',
      'reference',
      'quote',
      'list',
      'bom',
      'heading',
      'emphasis',
      'strikethrough',
      'hr multiline attributes',
      'hr multiline',
      'br attributed',
      'hr attributed',
      'br',
      'hr',
      'br blank',
    ].map((format) => ({ route, format })),
  ),
)(
  'delivers the current issue brief and planning instruction to both roles via $route, $format',
  async ({ route, format }) => {
    const f = daddyFixture(true);
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const controls = confirmWorker(f, group.id, 'en', route === 'topic');
    const issue = ticketInput();
    vi.spyOn(f.tickets.reader, 'read').mockResolvedValue(issue);
    const local = (requirements: string, discussedBrief = false) =>
      f.tickets.local({
        groupId: group.id,
        groupGeneration: group.generation!,
        workspace: group.workspace!,
        source: issue.source.url,
        title: 'Brief',
        requirements,
        createdByAction: randomUUID(),
        discussedBrief,
      });
    try {
      const other = 'GitHub issue: https://github.com/test/repo/issues/73';
      const literal = {
        bom: 'Overview',
        indented: '    ' + other,
        comment: '<!--\n' + other + '\n-->',
        inline: 'Example `example starts\n' + other + '\nexample ends`',
        title: '[Fixture](https://example.org "lead\n' + other + '\ntail")',
        definition: '[ticket]: https://example.org "lead\n' + other + '\ntail"',
        reference:
          '[Fixture][lead\n' +
          other +
          '\ntail]\n\n[lead\n' +
          other +
          '\ntail]: https://example.org',
        quote: '> Example ticket:\n' + other,
        list: '1. Render this example verbatim:\n   ' + other,
        heading: 'Example heading\n' + other + '\n---',
        emphasis: '*Example start\n' + other + '\nexample end*',
        strikethrough: '~~Example start\n' + other + '\nexample end~~',
        'hr multiline attributes': '<hr class="rule"\n title="separator">',
        'hr multiline': '<hr title="first\nsecond">',
        'br attributed': '<br class="rule">',
        'hr attributed': '<hr class="rule">',
        br: '<br>',
        hr: '<hr>',
        'br blank': '<br>',
      }[format]!;
      const example =
        'Render this example verbatim:\n\n' +
        (format.startsWith('br') || format.startsWith('hr')
          ? '<!--\n' + other + '\n-->'
          : literal) +
        '\n\n    step_one()\n    step_two()\n\nPreserve the relative indentation.';
      const before = /^(br|hr)/.test(format) ? literal + '\n' : '';
      const originalExample = example + (before ? '\n\n' + before : '');
      const task = await local('GitHub issue: ' + issue.source.url + '\n' + originalExample);
      const start = async (description: string) => {
        if (format === 'bom' && description !== issue.source.url)
          description = '\uFEFF' + description;
        if (route === 'http') {
          const response = await controls.post('/tasks', {
            requestId: randomUUID(),
            requirements: description,
            validatePlan: true,
          });
          expect(response.statusCode).toBe(201);
        } else await controls.send('/task ' + description);
      };
      const oldInstruction = 'Use file A exclusively';
      const oldPlan = { text: 'Plan for A', revision: task.revision!, runId: 'earlier-plan' };
      const reset = () => {
        f.store.cancelJobs(task.id);
        f.store.saveTask({
          ...f.store.getTask(task.id),
          state: 'discussing',
          planning: { instruction: oldInstruction, result: oldPlan },
        });
      };
      const oldAnswer = 'Use file A exclusively for this task';
      const answerOldBrief = async () => {
        f.store.cancelJobs(task.id);
        f.store.saveTask({
          ...f.store.getTask(task.id),
          requirements: task.requirements,
          planning: { instruction: oldInstruction },
          state: 'needs_input',
          resumeState: 'implementing',
          reason: 'Which file should the plan cover?',
          inputRequest: { role: 'author', generation: task.generation, runId: randomUUID() },
        });
        await f.engine.chat(task.id, 'author', oldAnswer);
        expect(f.store.getTask(task.id).latestClarification?.text).toBe(oldAnswer);
        reset();
      };
      f.agentRuntime.run.mockResolvedValue({
        status: 'needs_input',
        checkedHead: task.revision!.head,
        summary: 'Pause after checking the request',
      });
      for (const [description, saveBrief] of [
        [issue.source.url, false],
        [task.requirements, false],
        ['  ' + task.requirements, false],
        [task.requirements.replace('\n', '\r\n'), false],
        ['Тикет GitHub —\n' + issue.source.url + '/\n' + originalExample, false],
        [task.requirements.replace('\n', '\r\n'), true],
        [
          example +
            '\n' +
            (before ? '\n' + before : '') +
            (format === 'br blank' ? '\n' : '') +
            'GitHub issue: ' +
            issue.source.url,
          false,
        ],
        [
          example +
            '\n' +
            (before ? '\n' + before : '') +
            (format === 'br blank' ? '\n' : '') +
            'GitHub issue: ' +
            issue.source.url,
          true,
        ],
      ] as const) {
        await answerOldBrief();
        if (saveBrief) await local(description, true);
        await start(saveBrief ? issue.source.url : description);
        expect(f.store.getTask(task.id).requirements).toBe(task.requirements);
        expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'implement' }]);
        await f.worker.tick();
        await vi.waitFor(() =>
          expect(f.store.activeJobs(task.id).some((job) => job.status === 'running')).toBe(false),
        );
        const original = f.agentRuntime.run.mock.calls.at(-1)![0];
        expect(f.store.tasks(group.id).map((current) => current.id)).toEqual([task.id]);
        expect(original.task.id).toBe(task.id);
        expect(original.job.kind).toBe('implement');
        expect(original.prompt).toContain('"latestTaskClarification"');
        expect(original.prompt).toContain(oldAnswer);
      }

      for (const [requirement, savedDuringDiscussion] of [
        ['Use file B', false],
        ['Use file C', true],
        [example.replace('    step_one()', 'step_one()'), false],
        [example.replace('    step_one()', 'step_one()'), true],
      ] as const) {
        await answerOldBrief();
        const changed = 'GitHub issue: ' + issue.source.url + '\r' + requirement;
        if (savedDuringDiscussion) await local(changed, true);
        await start(savedDuringDiscussion ? issue.source.url : changed);
        f.agentRuntime.run.mockImplementation(async (input) => ({
          status: input.job.kind === 'plan' ? 'completed' : 'needs_input',
          checkedHead: input.task.revision!.head,
          summary: 'Plan to ' + requirement,
        }));
        const first = f.agentRuntime.run.mock.calls.length;
        for (const role of ['plan', 'implement']) {
          await f.worker.tick();
          await vi.waitFor(() =>
            expect(f.store.activeJobs(task.id).some((job) => job.status === 'running')).toBe(false),
          );
          const input = f.agentRuntime.run.mock.calls.at(-1)![0];
          expect(input.job.kind).toBe(role);
          expect(input.task.requirements).toBe(
            format === 'bom' && !savedDuringDiscussion ? '\uFEFF' + changed : changed,
          );
          expect(input.prompt).toContain(JSON.stringify(requirement).slice(1, -1));
          expect(input.job.input).not.toContain(oldInstruction);
          expect(input.prompt).not.toContain('"latestTaskClarification"');
          expect(f.store.messages(task.id).some((message) => message.text === oldAnswer)).toBe(
            true,
          );
        }
        expect(f.agentRuntime.run.mock.calls).toHaveLength(first + 2);
      }
    } finally {
      await controls.close();
      await f.close();
    }
  },
);

it.each([false, true].flatMap((topic) => [' ', '  '].map((separator) => ({ topic, separator }))))(
  'sets the worker profile from an argument separator $separator in topic=$topic',
  async ({ topic, separator }) => {
    const f = daddyFixture();
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const controls = confirmWorker(f, group.id, 'en', topic);
    try {
      await controls.send('/worker' + separator + '1 gpt-6-astra high');
      expect(f.daddy.board(group.id).workers.slots[0]?.profile).toMatchObject({
        model: 'gpt-6-astra',
        effort: 'high',
      });
    } finally {
      await controls.close();
      await f.close();
    }
  },
);

it.each(
  ['http', 'http-task-action', 'telegram', 'coordinator'].flatMap((route) =>
    (route === 'coordinator'
      ? [
          { when: 'after confirmation', field: 'head' },
          { when: 'owner paused again', field: 'head' },
        ]
      : [
          { when: 'before confirmation', field: 'head' },
          { when: 'before confirmation', field: 'base' },
          { when: 'before confirmation', field: 'start' },
          { when: 'after confirmation', field: 'head' },
          { when: 'after confirmation', field: 'base' },
          { when: 'after confirmation', field: 'start' },
          { when: 'during CI', field: 'base' },
          { when: 'unchanged', field: 'head' },
          { when: 'draft', field: 'head' },
          { when: 'moved draft', field: 'head' },
          { when: 'draft', field: 'gitlab' },
          { when: 'moved draft', field: 'gitlab' },
          { when: 'late CI', field: 'pending' },
          { when: 'late CI', field: 'failing' },
          { when: 'late CI', field: 'failing-gitlab' },
          { when: 'early CI', field: 'failing' },
          { when: 'early CI', field: 'failing-gitlab' },
          ...[
            'passing',
            'pending',
            'head',
            'base/start',
            'target',
            'before target',
            'after start',
            'question before',
            'question during',
            'question before outage',
            'question during outage',
            'question during restart before return',
            'question during restart after return',
            'question during restart before save',
            'question during restart after save',
            'question during restart graceful preparation',
            'question during restart graceful queued',
            'checks changed',
          ].flatMap((change) =>
            ['github', 'gitlab'].map((provider) => ({
              when: 'during CI fix',
              field: change + '-' + provider,
            })),
          ),
          { when: 'late revision', field: 'github-empty' },
          { when: 'late revision', field: 'github-comment' },
          { when: 'late revision', field: 'gitlab' },
          ...(route === 'http' ? [{ when: 'with included fix', field: 'head' }] : []),
        ]
    ).map(({ when, field }) => ({ route, when, field })),
  ),
)(
  'starts only a review round confirmed on that revision via $route, $when ($field)',
  async ({ route, when, field }) => {
    const f = daddyFixture(true);
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const controls = confirmWorker(f, group.id);
    try {
      const task = await f.engine.create({
        groupId: group.id,
        requirements: 'Review the shown revision',
        repoPath: f.dir,
        ref: {
          kind: 'pull_request',
          provider: field.endsWith('gitlab') ? 'gitlab' : 'github',
          host: 'fixture.local',
          repo: 'test/repo',
          number: 42,
          url: 'https://fixture.local/pr/42',
        },
      });
      if (['draft', 'moved draft'].includes(when))
        f.store.setSetting('demo-pr:42', { ...task.pr, draft: true });
      f.store.saveTask({ ...task, round: 15, reviewRoundLimit: 15 });
      await f.engine.review(task.id);
      const path = '/tasks/' + task.id + '/review-limit';
      const snapshot = () => {
        const current = f.store.getTask(task.id);
        return {
          task: {
            head: current.revision!.head,
            revision: current.revision!,
            generation: current.generation,
          },
          groupGeneration: group.generation!,
          limit: current.reviewRoundLimit!,
        };
      };
      expect((await controls.post(path, { limit: 16, expected: snapshot() })).statusCode).toBe(200);
      const prepare = async () => {
        const shown = snapshot();
        if (route === 'coordinator')
          return async () => {
            f.runtime.runSession.mockImplementationOnce(async (input) => {
              await expect(
                input.onTool('resume_task', { taskId: task.id }, 'unversioned'),
              ).rejects.toMatchObject({ code: 'review_limit_held' });
              const result = (await input.onTool('read_task', { taskId: task.id }, 'read')) as {
                task: { reviewLimit: typeof shown };
              };
              expect(result.task.reviewLimit).toEqual(shown);
              if (when === 'owner paused again') {
                expect((await controls.post(path + '/resume', shown)).statusCode).toBe(200);
                await f.engine.action(task.id, 'pause', 'Owner kept this paused');
                await expect(
                  input.onTool(
                    'resume_task',
                    {
                      taskId: task.id,
                      reviewLimit: result.task.reviewLimit,
                    },
                    'old-confirmation',
                  ),
                ).rejects.toMatchObject({ code: 'stale_task' });
                return { status: 'completed', summary: 'Pause retained', checkedHead: '' };
              }
              await input.onTool(
                'resume_task',
                {
                  taskId: task.id,
                  reviewLimit: result.task.reviewLimit,
                },
                'confirmed',
              );
              return { status: 'completed', summary: 'Confirmed', checkedHead: '' };
            });
            f.daddy.chat(group.id, 'Resume one round on the shown revision');
            f.daddy.tick();
            await vi.waitFor(() => {
              if (when === 'owner paused again')
                expect(f.store.daddyJobs(group.id).at(-1)?.status).toBe('completed');
              else expect(f.store.getTask(task.id).state).toBe('queued');
            });
          };
        if (route === 'http') return () => controls.post(path + '/resume', shown);
        if (route === 'http-task-action')
          return () =>
            controls.post('/task-action', {
              taskId: task.id,
              action: 'resume-review-limit',
              expectedHead: shown.task.head,
              expectedRevision: shown.task.revision,
              expectedGeneration: shown.task.generation,
              expectedGroupGeneration: shown.groupGeneration,
              expectedLimit: shown.limit,
            });
        await controls.confirm('dad:task:' + task.id);
        const button = controls.cards
          .at(-1)
          ?.buttons?.flat()
          .find(({ text }) => text === 'Resume task');
        if (!button || !('callback_data' in button) || !button.callback_data)
          throw new Error('Missing resume button');
        return async () => {
          await controls.confirm(button.callback_data!);
        };
      };
      const displayed = snapshot();
      const original = f.store.getTask(task.id).pr!;
      const advanced = { ...original, [field === 'gitlab' ? 'head' : field]: 'c'.repeat(40) };
      if (when === 'unchanged' && route === 'http') {
        const partial = {
          ...displayed,
          task: { head: displayed.task.head, generation: displayed.task.generation },
        };
        expect((await controls.post(path + '/resume', partial)).statusCode).toBe(409);
      }
      const confirm = await prepare();
      if (when === 'with included fix') {
        const saved = displayed.task.revision;
        const job = f.store.enqueue(task, 'author', 'fix', 'Earlier correction');
        f.store.saveJob({ ...job, status: 'completed' });
        f.store.event(
          task.id,
          'author.fixes_saved',
          {
            revision: { ...saved, head: 'e'.repeat(40) },
            head: saved.head,
            branch: original.branch,
            targetBranch: original.targetBranch,
          },
          job.id,
        );
        f.store.event(task.id, 'author.submitted', { head: saved.head, pushed: true });
        f.store.event(task.id, 'revision.changed', { revision: saved });
        f.store.saveTask({ ...f.store.getTask(task.id), pendingAuthorHead: saved.head });
        vi.spyOn(f.engine, 'provider').mockReturnValue(
          Object.assign(new DemoProvider(f.store), { targetAdvanced: async () => true }),
        );
      }
      const movedBefore = ['before confirmation', 'moved draft'].includes(when);
      const ciPark = ['early CI', 'late CI', 'during CI fix'].includes(when);
      const late = ciPark || when === 'late revision';
      const unchanged = when === 'unchanged' || when === 'draft';
      if (movedBefore) f.store.setSetting('demo-pr:42', advanced);
      const response = await confirm();
      if (when === 'owner paused again') {
        expect(f.store.getTask(task.id)).toMatchObject({
          state: 'paused',
          round: 15,
          reason: 'Owner kept this paused',
        });
        expect(f.store.activeJobs(task.id)).toHaveLength(0);
        return;
      }
      if (movedBefore) {
        if (response) expect(response.statusCode).toBe(409);
      } else {
        expect(f.store.getTask(task.id).state).toBe('queued');
        if (when === 'during CI') {
          f.store.setSetting('demo-pr:42', { ...original, checks: 'pending' });
          await f.engine.review(task.id);
          expect(f.store.getTask(task.id)).toMatchObject({
            state: 'awaiting_review_checks',
            round: 15,
          });
          expect(f.store.activeJobs(task.id)).toHaveLength(0);
          f.engine.recoverInterruptedJobs();
        }
        if (!unchanged && !late) f.store.setSetting('demo-pr:42', advanced);
        await f.engine.review(task.id);
      }
      if (!unchanged && !late) {
        expect(f.store.getTask(task.id)).toMatchObject({ state: 'paused', round: 15 });
        expect(f.store.activeJobs(task.id)).toHaveLength(0);
        if (when === 'with included fix') {
          expect(f.store.getTask(task.id).pendingAuthorHead).toBeUndefined();
          expect(
            f.store
              .events(task.id)
              .filter((event) => event.type === 'author.confirmed_fix_included'),
          ).toHaveLength(1);
        }
        await (
          await prepare()
        )();
        await f.engine.review(task.id);
      }
      const jobs = f.store.jobs(task.id).filter((job) => job.kind === 'review');
      expect(jobs).toHaveLength(1);
      expect(f.store.getTask(task.id).review?.revision).toEqual(snapshot().task.revision);
      const prepareWorkspace = vi.spyOn(f.checkouts, 'prepare').mockResolvedValue(f.dir);
      if (late) {
        const current = f.store.getTask(task.id);
        const handle = { ...current.review!, authorId: 'owner' };
        f.store.saveTask({ ...current, review: handle });
        const native = new DemoProvider(f.store);
        const reviewKey = 'demo-review:' + handle.id;
        const initial = await native.getReview(prRef(task), handle);
        const snapshot = {
          ...initial,
          authorId: 'owner',
          body: 'Review in progress.\n\n<!-- ' + handle.marker + ' -->',
        };
        f.store.setSetting(reviewKey, snapshot);
        const ownerComment = { id: '456', body: 'Owner comment' };
        const discard = vi.fn(async () =>
          f.store.setSetting(reviewKey, { ...snapshot, status: 'missing' }),
        );
        const edited = ciPark || field.startsWith('github-');
        if (field === 'github-empty') {
          const get = native.getReview.bind(native);
          vi.spyOn(native, 'getReview').mockImplementation(async (ref, review) => {
            const result = await get(ref, review);
            if (review.id === handle.id && !result.comments.length && result.status === 'draft')
              f.store.setSetting(reviewKey, { ...result, comments: [ownerComment] });
            return result;
          });
        }
        vi.spyOn(f.engine, 'provider').mockReturnValue(
          Object.assign(native, { prepareDiscardSupersededDraft: async () => discard }),
        );
        const changeProvider = () => {
          f.store.setSetting(
            'demo-pr:42',
            ciPark
              ? { ...original, checks: field === 'pending' ? 'pending' : 'failing' }
              : { ...original, head: 'c'.repeat(40) },
          );
          if (ciPark || field === 'github-comment')
            f.store.setSetting(reviewKey, { ...snapshot, comments: [ownerComment] });
        };
        if (when === 'early CI') changeProvider();
        else
          prepareWorkspace.mockImplementationOnce(async () => {
            changeProvider();
            return f.dir;
          });
        await f.worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(task.id).state).toBe(
            ciPark ? 'awaiting_review_checks' : 'needs_input',
          ),
        );
        expect(f.agentRuntime.run).not.toHaveBeenCalled();
        expect(discard).not.toHaveBeenCalled();
        expect(f.store.getTask(task.id).review?.id).toBe(handle.id);
        expect((await native.getReview(prRef(task), handle)).comments).toHaveLength(edited ? 1 : 0);
        if (ciPark) {
          await f.engine.review(task.id);
          if (field !== 'pending') {
            expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix', role: 'author' }]);
            const change = when === 'during CI fix' ? field.slice(0, field.lastIndexOf('-')) : '';
            const previousFailure = field.endsWith('gitlab')
              ? 'Pipeline #91'
              : 'Earlier unit failure';
            const currentFailure = field.endsWith('gitlab')
              ? 'Pipeline #92'
              : 'Current integration failure';
            const staleDetails = [
              { name: previousFailure, status: 'failure', url: 'https://fixture.local/91' },
            ];
            const remote = { ...original, checks: 'failing' };
            const asks = change.startsWith('question');
            const ask = async () => {
              f.runtime.runSession.mockResolvedValueOnce({
                status: 'needs_input',
                question: 'Which goal?',
                summary: 'Which goal?',
                checkedHead: '',
              });
              f.daddy.chat(group.id, 'Discuss another goal');
              await f.daddy.tick();
              await vi.waitFor(() =>
                expect(f.daddy.group(group.id).daddyState).toBe('needs_input'),
              );
            };
            if (change === 'checks changed')
              remote.checkDetails = [
                { name: currentFailure, status: 'failure', url: 'https://fixture.local/92' },
              ];
            if (change === 'passing' || change === 'pending') remote.checks = change;
            if (['head', 'after start'].includes(change)) remote.head = 'e'.repeat(40);
            if (change === 'base/start') {
              remote.base = 'e'.repeat(40);
              remote.start = remote.base;
            }
            if (change.endsWith('target')) remote.targetBranch = 'release';
            const move = () => f.store.setSetting('demo-pr:42', remote);
            vi.spyOn(f.checkouts, 'commitFix').mockResolvedValue(original.head);
            f.agentRuntime.run.mockImplementationOnce(async (input) => {
              if (change === 'after start') move();
              return {
                status: 'completed',
                checkedHead: input.task.revision!.head,
                summary: 'Investigated CI',
              };
            });
            if (change === 'checks changed') {
              const pinned = f.store.getTask(task.id);
              f.store.saveTask({ ...pinned, pr: { ...pinned.pr!, checkDetails: staleDetails } });
              f.store.setSetting('demo-pr:42', {
                ...original,
                checks: 'failing',
                checkDetails: staleDetails,
              });
            }
            const outage = change.endsWith('outage');
            const duringQuestion = change.startsWith('question during');
            const restart = change.includes('restart');
            const restoredDirectory = join(f.dir, 'restored');
            const copyState = async () => {
              mkdirSync(restoredDirectory, { recursive: true });
              await backup(f.store.db, join(restoredDirectory, 'state.sqlite'));
            };
            const admit = f.engine.admitCIFix.bind(f.engine);
            let captured: Promise<void> | undefined;
            if (change.endsWith('save')) {
              const saveJob = f.store.saveJob.bind(f.store);
              vi.spyOn(f.store, 'saveJob').mockImplementation((job) => {
                const cut =
                  !captured &&
                  job.taskId === task.id &&
                  job.kind === 'fix' &&
                  job.status === 'queued' &&
                  f.daddy.group(group.id).daddyState === 'needs_input';
                const capture = () => {
                  mkdirSync(restoredDirectory, { recursive: true });
                  const snapshot = new DatabaseSync(join(f.dir, 'state.sqlite'), {
                    readOnly: true,
                  });
                  try {
                    snapshot.prepare('VACUUM INTO ?').run(join(restoredDirectory, 'state.sqlite'));
                  } finally {
                    snapshot.close();
                  }
                  captured = Promise.resolve();
                };
                if (cut && change.endsWith('before save')) capture();
                saveJob(job);
                if (cut && change.endsWith('after save')) capture();
              });
            }
            if (change.endsWith('before return')) {
              vi.spyOn(f.engine, 'admitCIFix').mockImplementation(async (...args) => {
                const result = await admit(...args);
                if (f.daddy.group(group.id).daddyState === 'needs_input') {
                  captured = copyState();
                  await captured;
                }
                return result;
              });
            }
            if (outage) {
              const getPR = native.getPR.bind(native);
              vi.spyOn(native, 'getPR').mockImplementation(async (ref) => {
                if (f.daddy.group(group.id).daddyState === 'needs_input')
                  throw new AppError('provider_unavailable', 'HTTP 503', 503);
                return getPR(ref);
              });
            }
            let waitingForStop = false;
            if (change.startsWith('question before')) await ask();
            if (change === 'before target') move();
            else if (change && change !== 'after start' && !change.startsWith('question before'))
              prepareWorkspace.mockImplementationOnce(async (_task, _role, signal) => {
                if (duringQuestion) await ask();
                else move();
                if (change.endsWith('graceful preparation')) {
                  waitingForStop = true;
                  await new Promise<void>((resolve) => {
                    if (signal?.aborted) resolve();
                    else signal?.addEventListener('abort', () => resolve(), { once: true });
                  });
                }
                return f.dir;
              });
            await f.worker.tick();
            if (restart) {
              if (change.endsWith('graceful preparation')) {
                await vi.waitFor(() => expect(waitingForStop).toBe(true));
                await f.worker.stop();
                await copyState();
              } else if (change.endsWith('before return') || change.endsWith('save')) {
                await vi.waitFor(() => expect(captured).toBeDefined());
                await captured;
              } else {
                await vi.waitFor(() =>
                  expect(f.store.activeJobs(task.id)).toMatchObject([
                    { kind: 'fix', status: 'queued' },
                  ]),
                );
                await vi.waitFor(() =>
                  expect(f.store.activeJobs(task.id)[0]?.finishedAt).toBeDefined(),
                );
                if (change.endsWith('graceful queued')) await f.worker.stop();
                await copyState();
              }
              const restored = daddyFixture(true, 1, restoredDirectory);
              try {
                restored.engine.recoverInterruptedJobs();
                expect(restored.store.activeJobs(task.id)).toMatchObject([
                  { kind: 'fix', role: 'author', status: 'queued' },
                ]);
                expect(f.agentRuntime.run).not.toHaveBeenCalled();
                vi.spyOn(restored.checkouts, 'prepare').mockResolvedValue(restoredDirectory);
                vi.spyOn(restored.checkouts, 'commitFix').mockResolvedValue(original.head);
                restored.daddy.chat(group.id, 'Continue with the original goal');
                await restored.worker.tick();
                await vi.waitFor(() => expect(restored.agentRuntime.run).toHaveBeenCalledOnce());
                const input = restored.agentRuntime.run.mock.calls[0]![0];
                expect(input.job.role).toBe('author');
                expect(input.task.revision?.head).toBe(original.head);
                expect(restored.store.getTask(task.id).review?.id).toBe(handle.id);
                expect(
                  restored.store.jobs(task.id).filter((entry) => entry.kind === 'fix'),
                ).toHaveLength(1);
              } finally {
                await restored.close();
              }
              return;
            }
            if (asks) {
              await vi.waitFor(() =>
                expect(f.store.activeJobs(task.id)).toMatchObject([
                  { kind: 'fix', status: 'queued' },
                ]),
              );
              expect(f.agentRuntime.run).not.toHaveBeenCalled();
              expect(f.store.getTask(task.id)).toMatchObject({
                state: 'fixing',
                review: { id: handle.id },
              });
              f.daddy.chat(group.id, 'Continue with the original goal');
              await f.worker.tick();
            }
            await vi.waitFor(() => {
              const fix = f.store.jobs(task.id).find((job) => job.kind === 'fix');
              expect(fix?.status).toBe(
                change && change !== 'after start' && !asks && change !== 'checks changed'
                  ? 'cancelled'
                  : 'completed',
              );
            });
            const calls = f.agentRuntime.run.mock.calls.map(([input]) => [
              input.job.role,
              input.task.revision?.head,
            ]);
            expect(calls).toEqual(
              !change || change === 'after start' || asks || change === 'checks changed'
                ? [['author', original.head]]
                : [],
            );
            if (change === 'checks changed') {
              const prompt = f.agentRuntime.run.mock.calls.at(-1)![0].prompt;
              expect(prompt).toContain(currentFailure);
              expect(prompt).toContain('https://fixture.local/92');
              expect(prompt).not.toContain(previousFailure);
            }
            if (
              change &&
              change !== 'pending' &&
              change !== 'passing' &&
              !asks &&
              change !== 'checks changed'
            ) {
              expect(f.store.getTask(task.id)).toMatchObject({
                state: 'needs_input',
                round: 15,
                review: { id: handle.id },
                snapshot: { comments: [ownerComment] },
              });
              expect(
                f.store.events(task.id).filter((event) => event.type === 'author.submitted'),
              ).toHaveLength(0);
              return;
            }
            if (change === 'passing')
              f.store.setSetting('demo-pr:42', { ...original, checks: 'pending' });
            f.agentRuntime.run.mockClear();
          }
          await f.engine.review(task.id);
          await f.engine.review(task.id);
          expect(f.store.getTask(task.id)).toMatchObject({ state: 'awaiting_review_checks' });
          expect(f.store.activeJobs(task.id)).toHaveLength(0);
          expect(f.store.jobs(task.id).filter((job) => job.kind === 'fix')).toHaveLength(
            field === 'pending' ? 0 : 1,
          );
          expect(f.store.getTask(task.id).review?.id).toBe(handle.id);
          expect(discard).not.toHaveBeenCalled();
          f.store.setSetting('demo-pr:42', original);
          await f.engine.review(task.id);
        } else {
          expect(f.store.getTask(task.id).round).toBe(15);
          const changed = { ...original, head: 'c'.repeat(40) };
          f.store.setSetting('demo-pr:42', original);
          await f.engine.review(task.id, true);
          expect(f.store.getTask(task.id)).toMatchObject({ state: 'needs_input', round: 15 });
          expect(f.store.activeJobs(task.id)).toHaveLength(0);
          f.store.setSetting('demo-pr:42', changed);
          f.store.setSetting('demo-review:' + handle.id, { ...snapshot, status: 'missing' });
          await f.engine.action(task.id, 'resume');
          if (field === 'github-comment') {
            expect(f.store.getTask(task.id)).toMatchObject({
              state: 'needs_input',
              round: 15,
              review: { id: handle.id },
            });
            expect(f.store.activeJobs(task.id)).toHaveLength(0);
            f.store.setSetting(reviewKey, {
              ...snapshot,
              status: 'published',
              comments: [ownerComment],
            });
            await f.engine.action(task.id, 'resume');
          }
          expect(f.store.getTask(task.id)).toMatchObject({ state: 'paused', round: 15 });
          await (
            await prepare()
          )();
          await f.engine.review(task.id);
        }
      }
      await f.worker.tick();
      await vi.waitFor(() => expect(f.agentRuntime.run).toHaveBeenCalledOnce());
      const consumed = f.agentRuntime.run.mock.calls[0]![0];
      if (!late) expect(consumed.job.id).toBe(jobs[0]!.id);
      if (field === 'github-comment') expect(consumed.prompt).toContain('Owner comment');
      expect(consumed.task.round).toBe(16);
      expect(consumed.task.revision).toMatchObject({
        head:
          unchanged || ciPark
            ? original.head
            : when === 'late revision'
              ? 'c'.repeat(40)
              : advanced.head,
        base: unchanged || late ? original.base : advanced.base,
        start: unchanged || late ? original.start : advanced.start,
      });
    } finally {
      await controls.close();
      await f.close();
    }
  },
);
