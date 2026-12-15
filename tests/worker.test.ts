import { GitHubQuotaError } from '../src/providers/github-quota.js';
import { it, expect, vi } from 'vitest';
import { fixture } from './helpers.js';
import { Worker } from '../src/runtime/worker.js';
import { Workspaces } from '../src/runtime/workspaces.js';
import { DemoRuntime } from '../src/runtime/demo.js';
import { TicketWorkflow } from '../src/core/ticket-workflow.js';
const healthy = () => ({
  memoryAvailableGiB: 30,
  memoryTotalGiB: 90,
  diskAvailableGiB: 180,
  diskUsedPercent: 77,
  ok: true,
  reasons: [],
});
it('records structured agent events containing quoted command text without interrupting review', async () => {
  const f = await fixture();
  const demo = new DemoRuntime();
  const run = demo.run.bind(demo);
  vi.spyOn(demo, 'run').mockImplementation(async (input) => {
    input.onEvent('runtime.item', {
      type: 'commandExecution',
      command: 'inspect authorization: "test-fixture" then continue',
      output: [{ private: { api_key: 'opaque test value' }, exitCode: 0 }, 'quoted "output"'],
    });
    return run(input);
  });
  const worker = new Worker(f.engine, new Workspaces('/tmp'), demo, demo, healthy, 0);
  try {
    await worker.tick();
    await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('awaiting_publication'));
    const item = f.store
      .events(f.task.id)
      .find(
        (e) => e.type === 'runtime.item' && JSON.stringify(e.data).includes('commandExecution'),
      );
    expect(item?.data).toEqual({
      type: 'commandExecution',
      command: 'inspect authorization: "[REDACTED]" then continue',
      output: [{ private: { api_key: '[REDACTED]' }, exitCode: 0 }, 'quoted "output"'],
    });
  } finally {
    await worker.stop();
    f.store.close();
  }
});
it('recovers an outstanding pre-upgrade human question only when it still explains the task state', async () => {
  const f = await fixture();
  try {
    await f.engine.review(f.task.id);
    const job = f.store.claim()!;
    const result = {
      ...f.result(),
      status: 'needs_input',
      question: 'Which variant?',
      summary: 'A choice is missing.',
    };
    f.store.event(
      f.task.id,
      'runtime.item',
      { type: 'agentMessage', phase: 'final_answer', text: JSON.stringify(result) },
      job.id,
    );
    await f.engine.completeJob(job, { ...result, status: 'needs_input' });
    f.store.saveJob({ ...job, status: 'completed' });
    const task = f.store.getTask(job.taskId);
    delete task.inputRequest;
    f.store.saveTask({ ...task, reason: 'Another reason' });
    f.engine.recoverInterruptedJobs();
    expect(f.store.getTask(task.id).inputRequest).toBeUndefined();
    f.store.saveTask(task);
    f.engine.recoverInterruptedJobs();
    expect(f.store.getTask(task.id).inputRequest).toEqual({
      runId: job.id,
      role: job.role,
      generation: job.generation,
    });
  } finally {
    f.store.close();
  }
});
it('persists each completed draft before publishing it and running the next stage', async () => {
  const f = await fixture();
  const worker = new Worker(
    f.engine,
    new Workspaces('/tmp'),
    new DemoRuntime(),
    new DemoRuntime(),
    healthy,
    0,
  );
  try {
    await worker.tick();
    await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('awaiting_publication'));
    const initial = f.store.getTask(f.task.id);
    expect(initial.snapshot?.comments).toHaveLength(1);
    await f.engine.publish(initial.id);
    await worker.tick();
    await vi.waitFor(() => expect(f.store.getTask(initial.id).state).toBe('queued'));
    await worker.tick();
    await vi.waitFor(() => expect(f.store.getTask(initial.id).state).toBe('awaiting_publication'));
    const final = f.store.getTask(initial.id);
    expect(final.round).toBe(2);
    expect(final.snapshot?.comments).toHaveLength(0);
    expect(final.revision?.head).not.toBe(initial.revision?.head);
    await f.engine.publish(initial.id);
    expect(f.store.getTask(initial.id).state).toBe('complete');
    expect(f.store.messages(initial.id).map((m) => m.role)).toEqual([
      'reviewer',
      'author',
      'reviewer',
    ]);
  } finally {
    await worker.stop();
    f.store.close();
  }
});
it('publishes automatically even when an older task stored a manual policy', async () => {
  const f = await fixture();
  Object.assign(f.task.policy, { publication: 'human', autoPush: false });
  f.store.saveTask(f.task);
  const worker = new Worker(
    f.engine,
    new Workspaces('/tmp'),
    new DemoRuntime(),
    new DemoRuntime(),
    healthy,
    0,
  );
  try {
    for (let round = 0; round < 6 && f.store.getTask(f.task.id).state !== 'complete'; round++) {
      await worker.tick();
      await vi.waitFor(() =>
        expect(f.store.jobs().some((j) => j.status === 'running')).toBe(false),
      );
    }
    expect(f.store.getTask(f.task.id).state).toBe('complete');
  } finally {
    await worker.stop();
    f.store.close();
  }
});

it('sends an older task’s saved corrections and reconciles the new PR head', async () => {
  const f = await fixture();
  const workspaces = new Workspaces('/tmp');
  const runtime = new DemoRuntime();
  const worker = new Worker(f.engine, workspaces, runtime, runtime, healthy, 0);
  const workflow = new TicketWorkflow(f.engine, workspaces);
  worker.autoSubmit = (id) => workflow.pushFixes(id);
  try {
    const task = f.store.getTask(f.task.id);
    const pending = 'f'.repeat(40);
    task.state = 'awaiting_push';
    task.pendingAuthorHead = pending;
    Object.assign(task.policy, { autoPush: false });
    f.store.saveTask(task);
    let current = task.pr!;
    vi.spyOn(f.provider, 'getPR').mockImplementation(async () => current);
    const push = vi.spyOn(workspaces, 'pushSavedFix').mockImplementation(async () => {
      current = { ...current, head: pending };
    });
    await worker.tick();
    await vi.waitFor(() => expect(f.store.getTask(task.id).revision?.head).toBe(pending));
    expect(push).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: task.id }), pending);
  } finally {
    await worker.stop();
    f.store.close();
  }
});
it('holds agent execution when resource thresholds are exceeded', async () => {
  const f = await fixture(),
    runtime = { run: vi.fn() };
  const worker = new Worker(
    f.engine,
    new Workspaces('/tmp'),
    runtime,
    runtime,
    () => ({ ...healthy(), ok: false, reasons: ['Low RAM'] }),
    0,
  );
  try {
    await worker.tick();
    expect(runtime.run).not.toHaveBeenCalled();
    expect(f.store.jobs()[0].status).toBe('queued');
  } finally {
    await worker.stop();
    f.store.close();
  }
});

it.each(['fix', 'pause', 'pending checks', 'agent running'])(
  'stops during admission without treating a PR read as unfinished agent work: %s',
  async (scenario) => {
    const f = await fixture();
    const runtime = new DemoRuntime();
    const run = vi.spyOn(runtime, 'run');
    const { id, ref } = f.task;
    // Hold the admission read itself, without a periodic reconciliation before it.
    const makeWorker = () =>
      new Worker(f.engine, new Workspaces('/tmp'), runtime, runtime, healthy, Infinity);
    let worker = makeWorker();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await f.engine.review(id);
      if (scenario !== 'pending checks') {
        const job = f.store.claim()!;
        await f.engine.broker.call(job, 'add_comment', { key: 'reset', body: 'Check reset' });
        await f.engine.completeJob(job, f.result());
        f.store.saveJob({ ...job, status: 'completed' });
        await f.engine.publish(id);
      }
      const current = f.store.getTask(id);
      const [original] = f.store.activeJobs(id);
      const pr = await f.provider.getPR(ref);
      if (scenario === 'agent running') {
        run.mockImplementationOnce(async ({ signal }) => {
          await new Promise<void>((done) =>
            signal.addEventListener('abort', () => done(), { once: true }),
          );
          throw new Error('Stopped');
        });
      } else {
        vi.spyOn(f.provider, 'getPR').mockImplementationOnce(() => gate.then(() => pr));
      }
      await worker.tick();
      if (scenario === 'agent running') await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
      else expect(f.provider.getPR).toHaveBeenCalledOnce();
      if (scenario === 'pause') await f.engine.action(id, 'pause');
      const stopping = worker.stop();
      release();
      await stopping;
      if (scenario === 'agent running' || scenario === 'pause') {
        expect(f.store.getTask(id).state).toBe(scenario === 'pause' ? 'paused' : 'needs_input');
        expect(f.store.activeJobs(id)).toHaveLength(0);
        expect(run).toHaveBeenCalledTimes(scenario === 'pause' ? 0 : 1);
        return;
      }
      expect(run).not.toHaveBeenCalled();
      expect(f.store.activeJobs(id)).toMatchObject([{ ...original, status: 'queued' }]);
      expect(f.store.getTask(id)).toMatchObject({
        state: current.state,
        generation: current.generation,
        round: current.round,
      });
      if (scenario === 'pending checks')
        f.store.setSetting('demo-pr:1', { ...pr, checks: 'pending' });
      worker = makeWorker();
      f.engine.recoverInterruptedJobs();
      await worker.tick();
      if (scenario === 'pending checks') {
        await vi.waitFor(() => expect(f.store.getTask(id).state).toBe('awaiting_review_checks'));
        expect(run).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(f.store.jobs(id).at(-1)?.status).toBe('completed'));
        expect(run).toHaveBeenCalledTimes(1);
        expect(run.mock.calls[0][0].job.id).toBe(original.id);
      }
    } finally {
      release();
      await worker.stop();
      f.store.close();
    }
  },
);

it('does not overwrite a human pause when workspace preparation finishes late', async () => {
  const f = await fixture();
  const task = f.store.getTask(f.task.id);
  task.ref.provider = 'github';
  f.store.saveTask(task);
  const workspaces = new Workspaces('/tmp');
  let finish!: (value: string) => void;
  const pending = new Promise<string>((resolve) => {
    finish = resolve;
  });
  const prepare = vi.spyOn(workspaces, 'prepare').mockImplementation(async (task) => {
    task.reviewerWorktree = '/tmp/late-worktree';
    return pending;
  });
  const runtime = { run: vi.fn() };
  const worker = new Worker(f.engine, workspaces, runtime, runtime, healthy, 0);
  try {
    await worker.tick();
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
    await f.engine.action(task.id, 'pause');
    const generation = f.store.getTask(task.id).generation;
    finish('/tmp');
    await vi.waitFor(() => expect(f.store.jobs().some((j) => j.status === 'running')).toBe(false));
    expect(f.store.getTask(task.id).state).toBe('paused');
    expect(f.store.getTask(task.id).generation).toBe(generation);
    expect(runtime.run).not.toHaveBeenCalled();
  } finally {
    finish('/tmp');
    await worker.stop();
    f.store.close();
  }
});

it('emits an attention milestone when a native review cannot start', async () => {
  const f = await fixture(),
    runtime = { run: vi.fn() };
  vi.spyOn(f.engine, 'review').mockRejectedValue(new Error('Native account needs reconnection'));
  const worker = new Worker(f.engine, new Workspaces('/tmp'), runtime, runtime, healthy, 0);
  try {
    await worker.tick();
    expect(f.store.getTask(f.task.id).state).toBe('needs_input');
    expect(
      f.store
        .events(f.task.id)
        .some(
          (event) =>
            event.type === 'task.state' &&
            (event.data as { state: string }).state === 'needs_input',
        ),
    ).toBe(true);
    expect(runtime.run).not.toHaveBeenCalled();
  } finally {
    await worker.stop();
    f.store.close();
  }
});

it('finishes the saved result after a throttled verification read without restarting the agent', async () => {
  const f = await fixture(),
    runtime = new DemoRuntime();
  const taskIds = [f.task.id];
  let firstStart: string | undefined;
  const agent = vi.spyOn(runtime, 'run').mockImplementation(async () => {
    firstStart = f.store.jobs(f.task.id)[0]?.startedAt;
    expect(firstStart).toBeDefined();
    expect(f.store.firstTaskStarts(taskIds).get(f.task.id)).toBe(firstStart);
    vi.spyOn(f.provider, 'getPR').mockRejectedValueOnce(new GitHubQuotaError(Date.now() + 60_000));
    return f.result();
  });
  const worker = new Worker(f.engine, new Workspaces('/tmp'), runtime, runtime, healthy, 0);
  try {
    expect(f.store.firstTaskStarts(taskIds).size).toBe(0);
    await worker.tick();
    await vi.waitFor(() =>
      expect(f.store.jobs()[0]).toMatchObject({
        status: 'queued',
        deferredResult: { status: 'completed' },
      }),
    );
    const job = f.store.jobs()[0];
    expect(job.firstStartedAt).toBe(firstStart);
    expect(f.store.firstTaskStarts(taskIds).get(f.task.id)).toBe(firstStart);
    f.store.saveJob({ ...job, notBefore: undefined });
    await worker.tick();
    await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('awaiting_publication'));
    expect(agent).toHaveBeenCalledTimes(1);
    expect(f.store.jobs()[0].startedAt! > firstStart!).toBe(true);
    expect(f.store.firstTaskStarts(taskIds).get(f.task.id)).toBe(firstStart);
    expect(f.store.messages(f.task.id)).toHaveLength(1);
  } finally {
    await worker.stop();
    f.store.close();
  }
});

it.each(['review', 'publication'] as const)(
  'keeps a competing %s transition and its queued job',
  async (step) => {
    const f = await fixture({ state: 'queued' });
    const runtime = new DemoRuntime();
    const worker = new Worker(f.engine, new Workspaces('/tmp'), runtime, runtime, healthy, 60000);
    try {
      if (step === 'review') {
        const start = f.engine.review.bind(f.engine);
        vi.spyOn(f.engine, 'review').mockImplementationOnce(async (id) => {
          await start(id);
          return start(id);
        });
      } else {
        await f.engine.review(f.task.id);
        await f.engine.broker.call(f.job(), 'add_comment', {
          key: 'needed',
          body: 'A real regression',
        });
        await f.run();
        const publish = f.engine.publish.bind(f.engine);
        vi.spyOn(f.engine, 'publish').mockImplementationOnce(async (id) => {
          await publish(id);
          return publish(id);
        });
      }
      vi.spyOn(f.store, 'claim').mockReturnValue(undefined);
      await worker.tick();
      expect(f.store.getTask(f.task.id).state).toBe(step === 'review' ? 'reviewing' : 'fixing');
      expect(f.store.activeJobs(f.task.id)).toMatchObject([
        { kind: step === 'review' ? 'review' : 'fix', status: 'queued' },
      ]);
    } finally {
      await worker.stop();
      f.store.close();
    }
  },
);

it.each([true, false])(
  'only repeats a review when a native tool operation remains unconfirmed (same retry: %s)',
  async (same) => {
    const f = await fixture({ state: 'queued' }),
      runtime = new DemoRuntime();
    const worker = new Worker(f.engine, new Workspaces('/tmp'), runtime, runtime, healthy, 0);
    const run = vi.spyOn(runtime, 'run').mockImplementation(async (input) => {
      const error = new GitHubQuotaError(Date.now() + 30000);
      const call = vi.spyOn(f.engine.broker, 'call');
      call.mockRejectedValueOnce(error);
      await expect(
        input.onTool('add_comment', { key: 'R1', body: 'First finding' }, 'first'),
      ).rejects.toBe(error);
      // This unrelated successful read does not confirm a write.
      await input.onTool('read_review', {}, 'read');
      await input.onTool(
        'add_comment',
        same ? { body: 'First finding', key: 'R1' } : { key: 'R2', body: 'Second finding' },
        'retry',
      );
      return f.result();
    });
    try {
      await worker.tick();
      await vi.waitFor(() => expect(f.store.jobs(f.task.id).at(-1)?.finishedAt).toBeDefined());
      expect(run).toHaveBeenCalledOnce();
      const job = f.store.jobs(f.task.id).at(-1)!;
      expect(job.status).toBe(same ? 'completed' : 'queued');
      if (same) expect(f.store.getTask(f.task.id).state).toBe('awaiting_publication');
      else expect(job.notBefore).toBeDefined();
    } finally {
      await worker.stop();
      f.store.close();
    }
  },
);
