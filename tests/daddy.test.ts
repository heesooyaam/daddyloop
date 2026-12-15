import { CodexQuota, quotaExhausted } from '../src/core/agent-quota.js';
import { AppError } from '../src/core/types.js';
import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { daddyFixture } from './daddy-fixture.js';
import type { SessionInput, AgentInput } from '../src/runtime/agent.js';
import { profiles, ticketInput } from './planning-fixture.js';
import { taskCard } from '../src/integrations/telegram-tasks.js';
afterEach(() => vi.restoreAllMocks());

it.each(['resume', 'pause'] as const)(
  'preserves a coordinator action across quota exhaustion and a restart (%s)',
  async (scenario) => {
    const f = daddyFixture(true);
    let reopened: ReturnType<typeof daddyFixture> | undefined;
    let closed = false;
    const ordinary = vi.fn(async () => ({
      engine: 'codex',
      name: 'Codex',
      source: 'fixture',
      available: true,
      stale: false,
      ordinaryUsageAllowed: true,
      retrievedAt: new Date().toISOString(),
      buckets: [],
      resets: { availableCount: null, canUse: false, credits: [] },
    }));
    try {
      f.engine.codexQuota = new CodexQuota(f.store, { read: ordinary });
      const group = f.daddy.create({ workspaceId: f.workspace.id, message: 'Inspect the queue' });
      const runAction = (input: SessionInput) =>
        input.onTool(
          'create_task',
          {
            title: 'Queue report',
            requirements: 'Report the queue state',
            reportOnly: true,
          },
          'queue-report',
        );
      f.runtime.runSession.mockImplementationOnce(async (input) => {
        await runAction(input);
        throw new AppError(quotaExhausted, 'Codex quota exhausted');
      });
      f.daddy.tick();
      await vi.waitFor(() => expect(f.store.daddyJobs(group.id)[0]?.status).toBe('failed'));
      const [failed] = f.store.daddyJobs(group.id);
      const [created] = f.store.tasks(group.id);
      expect(f.store.getGroup(group.id).daddyState).toBe('needs_input');
      // Stop after the side effect, with its operation confirmation undelivered.
      f.store.db
        .prepare("UPDATE operations SET status='pending', result=NULL WHERE id=?")
        .run(created.createdByAction!);
      if (scenario === 'pause') await f.daddy.pause(group.id);
      await f.close(true);
      closed = true;
      reopened = daddyFixture(true, 1, f.dir);
      const recovered = reopened;
      recovered.engine.codexQuota = new CodexQuota(recovered.store, { read: ordinary });
      recovered.runtime.runSession.mockImplementationOnce(async (input) => {
        expect(await runAction(input)).toMatchObject({ taskId: created.id });
        return { status: 'needs_input', question: 'Which queue?', summary: '', checkedHead: '' };
      });
      recovered.daddy.tick();
      expect(recovered.runtime.runSession).not.toHaveBeenCalled();
      await Promise.resolve();
      recovered.daddy.tick();
      if (scenario === 'resume') {
        await vi.waitFor(() =>
          expect(recovered.store.daddyJobs(group.id)).toMatchObject([
            { id: failed.id, status: 'failed' },
            { firstAttemptId: failed.id, status: 'completed' },
          ]),
        );
        expect(ordinary).toHaveBeenCalledExactlyOnceWith(true);
      }
      recovered.daddy.tick();
      recovered.daddy.tick();
      expect(recovered.store.tasks(group.id).map(({ id }) => id)).toEqual([created.id]);
      expect(recovered.store.getGroup(group.id).daddyState).toBe(
        scenario === 'pause' ? 'paused' : 'needs_input',
      );
      expect(recovered.runtime.runSession).toHaveBeenCalledTimes(scenario === 'pause' ? 0 : 1);
    } finally {
      await reopened?.close();
      if (!closed) await f.close();
    }
  },
);

it.each([
  ['same', 'confirmed'],
  ['new', 'confirmed'],
  ['new', 'pending'],
] as const)(
  'deduplicates create_task and dispatch with %s call IDs (%s operation)',
  async (ids, confirmation) => {
    const f = daddyFixture(true);
    let current = f;
    let allowed = false;
    const quota = (fixture: typeof f) =>
      new CodexQuota(fixture.store, {
        read: async () => ({
          engine: 'codex',
          name: 'Codex',
          source: 'fixture',
          available: true,
          stale: false,
          ordinaryUsageAllowed: allowed,
          retrievedAt: new Date().toISOString(),
          buckets: [],
          resets: { availableCount: null, canUse: false, credits: [] },
        }),
      });
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const tasks: string[] = [];
    const run = async (input: SessionInput, suffix: string) => {
      const task = (await input.onTool(
        'create_task',
        {
          title: 'Queue report',
          requirements: 'Report the queue state',
          reportOnly: true,
        },
        'create' + suffix,
      )) as { taskId: string };
      await input.onTool('dispatch', { taskId: task.taskId }, 'dispatch' + suffix);
      tasks.push(task.taskId);
    };
    const finish = async (id: string) => {
      await vi.waitFor(async () => {
        await current.worker.tick();
        expect(current.store.getTask(id).state).toBe('complete');
      });
      expect(current.store.jobs(id).map((job) => job.kind)).toEqual(['implement', 'review']);
    };
    try {
      f.engine.codexQuota = quota(f);
      f.runtime.runSession.mockImplementationOnce(async (input) => {
        await run(input, '');
        throw new AppError(quotaExhausted, 'Codex quota exhausted');
      });
      f.daddy.chat(group.id, 'Report once', 'first-request');
      f.daddy.tick();
      await vi.waitFor(() => expect(f.store.daddyJobs(group.id)[0]?.status).toBe('failed'));
      const first = tasks[0];
      if (confirmation === 'pending')
        f.store.db
          .prepare("UPDATE operations SET status='pending', result=NULL WHERE task_id=?")
          .run(group.id);
      await f.close(true);
      current = daddyFixture(true, 1, f.dir);
      await finish(first);
      allowed = true;
      current.engine.codexQuota = quota(current);
      current.runtime.runSession.mockImplementation(async (input) => {
        await run(input, ids === 'new' ? '-resumed' : '');
        return { status: 'completed', checkedHead: '', summary: 'Done' };
      });
      await vi.waitFor(() => {
        current.daddy.tick();
        expect(tasks).toEqual([first, first]);
      });
      expect(current.store.tasks(group.id).map((task) => task.id)).toEqual([first]);
      expect(current.store.jobs(first).map((job) => job.kind)).toEqual(['implement', 'review']);
      current.daddy.chat(group.id, 'Report once', 'second-request');
      await vi.waitFor(() => {
        current.daddy.tick();
        expect(tasks).toHaveLength(3);
      });
      expect(tasks[2]).not.toBe(first);
      await finish(tasks[2]);
      expect(current.agentRuntime.run).toHaveBeenCalledTimes(4);
    } finally {
      await current.close();
    }
  },
);

it.each([
  ['same', 'confirmed'],
  ['same', 'pending'],
  ['new', 'confirmed'],
  ['new', 'pending'],
  ['new', 'changed goal'],
  ['new', 'ambiguous'],
] as const)(
  'deduplicates create_session with %s call IDs (%s operation)',
  async (ids, confirmation) => {
    const f = daddyFixture(true);
    let current = f;
    const ordinary = {
      read: async () => ({
        engine: 'codex',
        name: 'Codex',
        source: 'fixture',
        available: true,
        stale: false,
        ordinaryUsageAllowed: true,
        retrievedAt: new Date().toISOString(),
        buckets: [],
        resets: { availableCount: null, canUse: false, credits: [] },
      }),
    };
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const results: string[] = [];
    const delivered: string[] = [];
    const instruction = (input: SessionInput) =>
      (JSON.parse(input.prompt.slice(input.prompt.indexOf('{'))) as { currentInstruction?: string })
        .currentInstruction;
    const create = async (input: SessionInput, callId: string, goal = 'Check the queue') => {
      const reply = (await input.onTool('create_session', { title: 'Queue', goal }, callId)) as {
        sessionId: string;
      };
      results.push(reply.sessionId);
    };
    try {
      f.engine.codexQuota = new CodexQuota(f.store, ordinary);
      f.runtime.runSession.mockImplementation(async (input) => {
        if (instruction(input) === 'Check the queue') delivered.push('Check the queue');
        else if (instruction(input) === 'Create a separate session') {
          await create(input, 'original');
          if (confirmation === 'ambiguous') await create(input, 'second-original');
          throw new AppError(quotaExhausted, 'Codex quota exhausted');
        }
        return { status: 'completed', checkedHead: '', summary: 'Done' };
      });
      f.daddy.chat(group.id, 'Create a separate session', 'first-request');
      f.daddy.tick();
      await vi.waitFor(() => expect(f.store.daddyJobs(group.id)[0]?.status).toBe('failed'));
      const [first] = results;
      if (confirmation === 'pending')
        f.store.db
          .prepare("UPDATE operations SET status='pending', result=NULL WHERE task_id=?")
          .run(group.id);
      await f.close(true);
      current = daddyFixture(true, 1, f.dir);
      current.engine.codexQuota = new CodexQuota(current.store, ordinary);
      const resumed = vi.fn();
      current.runtime.runSession.mockImplementation(async (input) => {
        const goal = instruction(input);
        if (goal === 'Check the queue' || goal === 'Check another queue') delivered.push(goal);
        else if (goal === 'Create a separate session') {
          if (confirmation === 'ambiguous')
            await expect(create(input, 'resumed')).rejects.toMatchObject({
              code: 'ambiguous_write',
            });
          else {
            await create(input, ids === 'new' ? 'resumed' : 'original');
            if (confirmation === 'changed goal')
              await create(input, 'changed', 'Check another queue');
          }
          resumed();
        }
        return { status: 'completed', checkedHead: '', summary: 'Done' };
      });
      const extra = confirmation === 'changed goal' || confirmation === 'ambiguous';
      await vi.waitFor(() => {
        current.daddy.tick();
        expect(resumed).toHaveBeenCalledTimes(1);
        expect(delivered).toHaveLength(extra ? 2 : 1);
      });
      if (extra) {
        expect(
          current.daddy.sessions().filter((session) => session.parentGroupId === group.id),
        ).toHaveLength(2);
        expect(results).toHaveLength(confirmation === 'ambiguous' ? 2 : 3);
        expect(delivered.sort()).toEqual(
          confirmation === 'ambiguous'
            ? ['Check the queue', 'Check the queue']
            : ['Check another queue', 'Check the queue'],
        );
        return;
      }
      expect(results).toEqual([first, first]);
      expect(
        current.daddy
          .sessions()
          .filter((session) => session.parentGroupId === group.id)
          .map((session) => session.id),
      ).toEqual([first]);
      current.daddy.chat(group.id, 'Create a separate session', 'second-request');
      await vi.waitFor(() => {
        current.daddy.tick();
        expect(results).toHaveLength(3);
        expect(delivered).toHaveLength(2);
      });
      expect(results[2]).not.toBe(first);
    } finally {
      await current.close();
    }
  },
);

it.each([
  ['before', 'completed'],
  ['after', 'completed'],
  ['before', 'question'],
  ['before', 'exception'],
  ['before', 'settings'],
  ['before', 'session pause'],
  ['before', 'session pause with dispute'],
  ['after', 'question'],
] as const)(
  'delivers a new session request received %s Codex quota becomes available (%s)',
  async (timing, outcome) => {
    const f = daddyFixture(true);
    let active = f;
    let allowed = false;
    const usage = vi.fn(async () => ({
      engine: 'codex',
      name: 'Codex',
      source: 'fixture',
      available: true,
      stale: false,
      ordinaryUsageAllowed: allowed,
      retrievedAt: new Date().toISOString(),
      buckets: [],
      resets: { availableCount: null, canUse: false, credits: [] },
    }));
    const group = f.daddy.create({ workspaceId: f.workspace.id, message: 'Task A' });
    const workspace = { ...f.workspace, scope: 'report' };
    const origin = {
      channel: 'telegram' as const,
      chatId: 1,
      replyTo: { messageId: 2, text: 'Quoted ticket' },
    };
    const send = () => active.daddy.chat(group.id, 'Task B', 'receipt-b', workspace, origin);
    try {
      f.engine.codexQuota = new CodexQuota(f.store, { read: usage });
      f.runtime.runSession.mockRejectedValueOnce(
        new AppError(quotaExhausted, 'Codex quota exhausted'),
      );
      let released: ReturnType<typeof f.store.daddyJobs>[number] | undefined;
      f.context.release.mockImplementationOnce(async () => {
        released = f.store.daddyJobs(group.id)[0];
      });
      f.daddy.tick();
      await vi.waitFor(() => expect(f.context.release).toHaveBeenCalledTimes(1));
      if (timing === 'after')
        expect(released).toMatchObject({ status: 'failed', errorCode: quotaExhausted });
      if (timing === 'before') {
        send();
        expect(f.store.daddyJobs(group.id).filter((job) => job.status === 'queued')).toHaveLength(
          1,
        );
        f.daddy.tick();
        expect(f.runtime.runSession).toHaveBeenCalledTimes(1);
      }
      if (outcome === 'settings') {
        const profile = f.store.getGroup(group.id).daddy;
        await f.daddy.settings(group.id, {
          profiles: { daddy: { ...profile, effort: 'medium' } },
          forceDaddy: true,
        });
      }
      const paused = outcome.startsWith('session pause');
      const dispute =
        outcome === 'session pause with dispute'
          ? await f.daddy.createTask(group.id, {
              requestId: 'original-dispute',
              requirements: 'Resolve a different review',
            })
          : undefined;
      if (dispute) {
        f.store.saveTask({
          ...dispute,
          state: 'needs_input',
          reason: 'Disputed review',
          inputRequest: {
            role: 'author',
            runId: 'original-dispute',
            generation: dispute.generation,
            reviewDispute: 'daddy',
          },
        });
      }
      const pauseKey = 'test:session-pause';
      const resumeKey = 'test:session-resume';
      const beforePause = f.store.getGroup(group.id);
      const failedReceipt = () => {
        throw new Error('Receipt write failed');
      };
      if (paused) {
        await expect(
          f.daddy.pause(group.id, beforePause.generation, failedReceipt, pauseKey),
        ).rejects.toThrow('Receipt write failed');
        expect(f.store.getGroup(group.id)).toEqual(beforePause);
        expect(f.store.effectResult(pauseKey)).toBeUndefined();
      }
      const pauseReceipt = vi.fn(() => active.store.setSetting('test:pause-receipt', true));
      const pausedBoard = paused
        ? await f.daddy.pause(group.id, beforePause.generation, pauseReceipt, pauseKey)
        : undefined;
      let resumedBoard: typeof pausedBoard;
      const replayPause = () =>
        active.daddy.pause(group.id, beforePause.generation, pauseReceipt, pauseKey);
      const resumeReceipt = vi.fn(() => active.store.setSetting('test:resume-receipt', true));
      const replayResume = () =>
        active.daddy.resume(group.id, pausedBoard?.group.generation, resumeReceipt, resumeKey);
      await f.close(true);
      active = daddyFixture(true, 1, f.dir);
      active.engine.codexQuota = new CodexQuota(active.store, { read: usage });
      if (paused) {
        expect(pausedBoard?.group.daddyState).toBe('paused');
        expect(active.store.setting('test:pause-receipt')).toBe(true);
        expect(await replayPause()).toEqual(pausedBoard);
        expect(pauseReceipt).toHaveBeenCalledOnce();
        active.daddy.tick();
        expect(active.runtime.runSession).not.toHaveBeenCalled();
        const beforeResume = active.store.getGroup(group.id);
        await expect(
          active.daddy.resume(group.id, beforePause.generation, failedReceipt),
        ).rejects.toMatchObject({ code: 'stale_session' });
        await expect(
          active.daddy.resume(group.id, beforeResume.generation, failedReceipt, resumeKey),
        ).rejects.toThrow('Receipt write failed');
        expect(active.store.getGroup(group.id)).toEqual(beforeResume);
        expect(active.store.effectResult(resumeKey)).toBeUndefined();
        resumedBoard = await replayResume();
        expect(resumedBoard?.group.daddyState).toBe('needs_input');
        expect(active.store.setting('test:resume-receipt')).toBe(true);
        expect(active.store.getGroup(group.id).daddyState).toBe('needs_input');
        expect(active.store.getGroup(group.id).quotaResumeRunId).toBe(released?.id);
        active.daddy.tick();
        expect(active.runtime.runSession).not.toHaveBeenCalled();
        expect(await replayResume()).toEqual(resumedBoard);
        expect(resumeReceipt).toHaveBeenCalledOnce();
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.now() + 61_000);
      }
      allowed = true;
      const seen: unknown[] = [];
      active.runtime.runSession.mockImplementation(async ({ prompt }) => {
        const { currentInstruction, workspace, replyTo } = JSON.parse(
          prompt.slice(prompt.indexOf('{')),
        );
        seen.push({ currentInstruction, workspace, replyTo });
        if (currentInstruction === 'Task A' && outcome === 'question')
          return { status: 'needs_input', question: 'Which queue?', summary: '', checkedHead: '' };
        if (currentInstruction === 'Task A' && outcome === 'exception')
          throw new Error('Coordinator unavailable');
        return { status: 'completed', summary: 'Ready', checkedHead: '' };
      });
      const pass = async () => {
        active.daddy.tick();
        await Promise.resolve();
      };
      await vi.waitFor(async () => {
        await pass();
        expect(seen[0]).toMatchObject({ currentInstruction: 'Task A' });
      });
      if (timing === 'after')
        await vi.waitFor(() =>
          expect(
            active.store.daddyJobs(group.id).some((job) => job.firstAttemptId && job.finishedAt),
          ).toBe(true),
        );
      send();
      send();
      await vi.waitFor(async () => {
        await pass();
        expect(seen[1]).toMatchObject({
          currentInstruction: 'Task B',
          workspace: { scope: 'report' },
          replyTo: origin.replyTo,
        });
      });
      await pass();
      if (dispute) {
        await vi.waitFor(async () => {
          await pass();
          expect(seen[2]).toMatchObject({
            currentInstruction: expect.stringContaining(dispute.id),
          });
        });
        expect(active.store.daddyJobs(group.id).filter((job) => job.disputeRunId)).toHaveLength(1);
      }
      expect(seen).toHaveLength(dispute ? 3 : 2);
      if (paused) {
        expect(await replayPause()).toEqual(pausedBoard);
        expect(await replayResume()).toEqual(resumedBoard);
        expect(active.store.getGroup(group.id).daddyState).toBe('active');
      }
      if (outcome === 'question')
        expect(active.store.messages(group.id)).toContainEqual(
          expect.objectContaining({
            text: expect.stringContaining('Which queue?'),
            needsReply: true,
          }),
        );
      expect(active.store.daddyJobs(group.id).filter((job) => job.input === 'Task B')).toHaveLength(
        1,
      );
    } finally {
      try {
        await active.close();
      } finally {
        vi.useRealTimers();
      }
    }
  },
);

it.each(['same', 'new'] as const)(
  'deduplicates confirmed worker instructions with a %s call ID after quota recovery',
  async (callId) => {
    const f = daddyFixture();
    try {
      const group = f.daddy.create({ workspaceId: f.workspace.id });
      const task = await f.daddy.createTask(group.id, {
        requirements: 'A report',
        requestId: 'report',
      });
      f.store.saveTask({ ...task, state: 'awaiting_push' });
      f.engine.codexQuota = new CodexQuota(f.store, {
        read: async () => ({
          engine: 'codex',
          name: 'Codex',
          source: 'fixture',
          available: true,
          stale: false,
          retrievedAt: new Date().toISOString(),
          ordinaryUsageAllowed: true,
          buckets: [],
          resets: { availableCount: null, canUse: false, credits: [] },
        }),
      });
      const instruct = (input: SessionInput, instruction: string, id: string) =>
        input.onTool('message_worker', { taskId: task.id, instruction }, id);
      f.runtime.runSession
        .mockImplementationOnce(async (input) => {
          await instruct(input, 'Address A', 'first');
          throw new AppError(quotaExhausted, 'Codex quota exhausted');
        })
        .mockImplementationOnce(async (input) => {
          await instruct(input, 'Address A', callId === 'same' ? 'first' : 'different');
          await instruct(input, 'Address B', 'new-instruction');
          return { status: 'completed', summary: 'Ready', checkedHead: '' };
        })
        .mockImplementationOnce(async (input) => {
          await instruct(input, 'Address A', 'first');
          return { status: 'completed', summary: 'Ready', checkedHead: '' };
        });
      f.daddy.chat(group.id, 'Address A', 'first-request');
      await vi.waitFor(() => {
        f.daddy.tick();
        expect(
          f.store.getTask(task.id).deferredWorkerInstructions?.map(({ text }) => text),
        ).toEqual(['Address A', 'Address B']);
      });
      f.daddy.chat(group.id, 'Address A', 'new-request');
      await vi.waitFor(() => {
        f.daddy.tick();
        expect(
          f.store.getTask(task.id).deferredWorkerInstructions?.map(({ text }) => text),
        ).toEqual(['Address A', 'Address B', 'Address A']);
      });
    } finally {
      await f.close();
    }
  },
);

it('imports the declared sub-issue and keeps unrelated links as references', async () => {
  const f = daddyFixture();
  const group = f.daddy.create({ workspaceId: f.workspace.id });
  try {
    const child = ticketInput(57);
    vi.spyOn(f.tickets.reader, 'read').mockResolvedValue({ ref: child.ref, source: child.source });
    const task = await f.daddy.createTask(group.id, {
      requirements: `Child task\nТикет GitHub — ${child.source.url}\nSee https://github.com/test/repo/issues/51 for background`,
      requestId: 'subissue-57',
    });
    expect(task.source).toMatchObject({ kind: 'github_issue', url: child.source.url });
    expect(task.state).toBe('implementing');
    expect(
      (
        await f.daddy.createTask(group.id, {
          requirements: child.source.url,
          requestId: 'same-issue',
        })
      ).id,
    ).toBe(task.id);
    const local = await f.daddy.createTask(group.id, {
      requirements: `Look at ${child.source.url} as an example`,
      requestId: 'reference',
    });
    expect(local.source?.kind).toBe('local');
  } finally {
    await f.close();
  }
});
it('lets the scheduler publish PR work and wakes daddy when that automatic step needs a decision', async () => {
  const f = daddyFixture();
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const task = await f.engine.create({
      ref: {
        provider: 'demo',
        host: 'demo.local',
        repo: 'test/repo',
        number: 45,
        url: 'https://demo.local/pull/45',
      },
      repoPath: f.dir,
      groupId: group.id,
      requirements: 'Fix the published findings.',
    });
    f.worker.autoSubmit = vi.fn(async () => {});
    f.daddy.start();
    for (const [state, kind] of [
      ['awaiting_publication', 'review'],
      ['awaiting_push', 'fix'],
    ] as const) {
      f.store.saveTask({ ...task, state, pendingAuthorHead: task.revision!.head });
      f.store.event(task.id, 'job.completed', { kind });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(f.store.daddyJobs(group.id)).toHaveLength(0);
    }
    f.store.saveTask({
      ...task,
      state: 'needs_input',
      reason: 'The saved commit belongs to a different target.',
    });
    f.store.event(task.id, 'task.state', { state: 'needs_input', previousState: 'awaiting_push' });
    await vi.waitFor(() =>
      expect(f.store.daddyJobs(group.id)).toMatchObject([
        { trigger: 'worker', waitingTaskId: task.id },
      ]),
    );
  } finally {
    await f.close();
  }
});

it('keeps simultaneous review disputes separate and ignores a late question about a resolved dispute', async () => {
  const f = daddyFixture();
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    for (const id of ['first', 'second']) {
      const t = await f.daddy.createTask(group.id, { requirements: id, requestId: id });
      f.store.saveTask({
        ...t,
        state: 'needs_input',
        reason: 'Disputed review',
        inputRequest: {
          role: 'author',
          runId: id,
          generation: t.generation,
          reviewDispute: 'daddy',
        },
      });
    }
    f.daddy.start();
    f.daddy.chat(group.id, 'How is work going?');
    const queued = f.store.daddyJobs(group.id);
    expect(
      queued
        .filter((j) => j.disputeRunId)
        .map((j) => j.disputeRunId)
        .sort(),
    ).toEqual(['first', 'second']);
    expect(queued.filter((j) => j.trigger === 'user')).toHaveLength(1);
    let finishDispute!: () => void;
    const gate = new Promise<void>((resolve) => {
      finishDispute = resolve;
    });
    f.runtime.runSession.mockImplementationOnce(async () => {
      await gate;
      return {
        status: 'needs_input',
        summary: 'Original dispute',
        question: 'Which original order?',
        checkedHead: '',
      };
    });
    await f.daddy.tick();
    await vi.waitFor(() => expect(f.runtime.runSession).toHaveBeenCalledTimes(1));
    const run = f.store.daddyJobs(group.id).find((j) => j.status === 'running')!;
    const task = f.store.getTask(run.waitingTaskId!);
    f.store.saveTask({
      ...task,
      state: 'fixing',
      reason: 'Continuing with the accepted requirements',
      inputRequest: undefined,
    });
    finishDispute();
    await vi.waitFor(() =>
      expect(f.store.daddyJobs(group.id).find((j) => j.id === run.id)?.status).toBe('completed'),
    );
    expect(f.store.getTask(task.id)).toMatchObject({ state: 'fixing' });
    expect(f.store.getGroup(group.id).daddyState).toBe('active');
    expect(f.store.messages(group.id).at(-1)?.needsReply).toBeFalsy();
    expect(
      f.store.daddyJobs(group.id).find((j) => j.waitingTaskId && j.waitingTaskId !== task.id)
        ?.status,
    ).toBe('queued');
  } finally {
    await f.close();
  }
});

it('keeps other tasks active while a worker question awaits a reply', async () => {
  const f = daddyFixture();
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const first = await f.daddy.createTask(group.id, {
      requirements: 'First task',
      requestId: 'first',
    });
    const other = await f.daddy.createTask(group.id, {
      requirements: 'Other task',
      requestId: 'other',
    });
    f.daddy.start();
    const question = 'Which layout should the first task use?';
    f.runtime.runSession.mockResolvedValueOnce({
      status: 'needs_input',
      summary: question,
      question,
      checkedHead: '',
    });
    f.store.saveTask({ ...first, state: 'needs_input', reason: question });
    f.store.event(first.id, 'job.completed', {});
    await vi.waitFor(() =>
      expect(f.store.daddyJobs(group.id).at(-1)?.waitingTaskId).toBe(first.id),
    );
    await f.daddy.tick();
    await vi.waitFor(() => expect(f.store.daddyJobs(group.id).at(-1)?.status).toBe('completed'));
    expect(f.store.getGroup(group.id).daddyState).toBe('active');
    expect(f.store.getTask(first.id).state).toBe('needs_input');
    expect(f.store.messages(group.id).at(-1)?.text).toBe(question);
    f.store.saveTask({ ...other, state: 'complete' });
    f.store.event(other.id, 'task.state', { state: 'complete' });
    await vi.waitFor(() =>
      expect(f.store.daddyJobs(group.id).at(-1)).toMatchObject({
        status: 'queued',
        input: expect.stringContaining(other.id),
      }),
    );
    await f.daddy.tick();
    await vi.waitFor(() => expect(f.store.daddyJobs(group.id).at(-1)?.status).toBe('completed'));
    f.daddy.chat(group.id, 'Set the goal for the whole session');
    f.runtime.runSession.mockResolvedValueOnce({
      status: 'needs_input',
      summary: 'Which goal?',
      checkedHead: '',
    });
    await f.daddy.tick();
    await vi.waitFor(() => expect(f.store.getGroup(group.id).daddyState).toBe('needs_input'));
  } finally {
    await f.close();
  }
});

it('reviews a report without code changes before daddy dispatches follow-up work', async () => {
  const f = daddyFixture();
  const subIssue = ticketInput(56);
  const report = `Created and linked [sub-issue](${subIssue.source.url}).`;
  const verified = 'Verified that the sub-issue is linked and covers the requested work.';
  const submit = vi.fn(async () => {});
  f.worker.autoSubmit = submit;
  vi.spyOn(f.tickets.reader, 'read').mockResolvedValue({
    ref: subIssue.ref,
    source: subIssue.source,
  });
  vi.mocked(f.checkouts.commitTicket).mockImplementationOnce(async (task) => task.revision!.head);
  f.agentRuntime.run
    .mockImplementationOnce(async (input) => ({
      status: 'completed',
      summary: report,
      checkedHead: input.task.revision!.head,
    }))
    .mockImplementationOnce(async (input) => {
      expect(input.job).toMatchObject({
        kind: 'review',
        role: 'reviewer',
        profile: profiles.daddy,
      });
      expect(input.task.reviewerThreadId).toBeUndefined();
      expect(input.tools).toEqual([]);
      expect(input.prompt).toContain(report);
      input.onSession('report-review');
      return { status: 'completed', summary: verified, checkedHead: input.task.revision!.head };
    });
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    group.reviewerThreadId = 'existing-native-review';
    f.store.saveGroup(group);
    f.daddy.start();
    const task = await f.daddy.createTask(group.id, {
      requirements: 'Create a sub-issue and report its URL',
      validatePlan: false,
      requestId: 'report-without-code',
    });
    await f.worker.tick();
    await vi.waitFor(() =>
      expect(f.store.jobs(task.id).map((job) => [job.role, job.status])).toEqual([
        ['author', 'completed'],
        ['reviewer', 'queued'],
      ]),
    );
    expect(f.store.getTask(task.id)).toMatchObject({ state: 'reviewing', summary: report });
    expect(f.store.daddyJobs(group.id)).toHaveLength(0);
    expect(f.daddy.board(group.id).workers.occupied).toBe(1);

    f.runtime.runSession.mockImplementation(async (input) => {
      const outcome = await input.onTool('read_task', { taskId: task.id }, 'read');
      expect(outcome).toMatchObject({
        task: { state: 'complete' },
        messages: [
          { role: 'author', text: report },
          { role: 'reviewer', text: verified },
        ],
      });
      const item = (await input.onTool(
        'import_ticket',
        { source: subIssue.source.url },
        'import',
      )) as { taskId: string };
      await input.onTool('dispatch', { taskId: item.taskId }, 'dispatch');
      return { status: 'completed', summary: 'Queued the verified sub-issue.', checkedHead: '' };
    });
    await f.worker.tick();
    await vi.waitFor(() => expect(f.store.getTask(task.id).state).toBe('complete'));
    expect(f.store.getTask(task.id)).toMatchObject({ reviewFinished: true, summary: report });
    expect(f.store.getTask(task.id).pendingAuthorHead).toBeUndefined();
    expect(taskCard('en', { task: f.store.getTask(task.id) }).entities).toContainEqual(
      expect.objectContaining({ type: 'text_link', url: subIssue.source.url }),
    );
    expect(f.store.getGroup(group.id).reviewerThreadId).toBe('existing-native-review');
    await vi.waitFor(() => expect(f.daddy.board(group.id).workers.occupied).toBe(0));
    expect(submit).not.toHaveBeenCalled();

    f.daddy.tick();
    await vi.waitFor(() => expect(f.store.daddyJobs(group.id)[0]?.status).toBe('completed'));
    const child = f.store.tasks(group.id).find((item) => item.source?.url === subIssue.source.url);
    expect(f.store.jobs(child!.id)).toMatchObject([{ kind: 'implement', status: 'queued' }]);
    const reopened = await f.engine.action(task.id, 'reopen');
    expect(reopened).toMatchObject({ state: 'discussing', revision: task.revision });
  } finally {
    await f.close();
  }
});

it.each([
  { status: 'incomplete', revision: 'a' },
  { status: 'completed', revision: 'f' },
] as const)(
  'keeps an unverified report open when review returns $status for $revision',
  async ({ status, revision }) => {
    const f = daddyFixture();
    vi.mocked(f.checkouts.commitTicket).mockImplementationOnce(async (task) => task.revision!.head);
    try {
      const group = f.daddy.create({ workspaceId: f.workspace.id });
      const task = await f.daddy.createTask(group.id, {
        requirements: 'Verify an external result',
        validatePlan: false,
        requestId: 'unverified-report',
      });
      await f.worker.tick();
      await vi.waitFor(() => expect(f.store.jobs(task.id)[0]?.status).toBe('completed'));
      f.agentRuntime.run.mockResolvedValueOnce({
        status,
        summary: 'Report review',
        checkedHead: revision.repeat(40),
      });
      await f.worker.tick();
      await vi.waitFor(() =>
        expect(f.store.getTask(task.id)).toMatchObject({
          state: 'needs_input',
          reviewFinished: false,
          resumeState: 'reviewing',
        }),
      );
      await vi.waitFor(() => expect(f.store.busy(task.id)).toBe(false));
      await f.engine.action(task.id, 'resume');
      expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'review', status: 'queued' }]);
    } finally {
      await f.close();
    }
  },
);

it('keeps previously saved code changes on the PR path when the next run adds no commit', async () => {
  const f = daddyFixture();
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const task = await f.daddy.createTask(group.id, {
      validatePlan: false,
      requirements: 'Check and preserve the saved changes',
      requestId: 'preserved-commit',
    });
    const savedHead = 'b'.repeat(40);
    f.store.saveTask({
      ...task,
      revision: { ...task.revision!, head: savedHead },
      pendingAuthorHead: savedHead,
    });
    await f.worker.tick();
    await vi.waitFor(() =>
      expect(f.store.getTask(task.id)).toMatchObject({
        state: 'ready_for_review',
        pendingAuthorHead: savedHead,
        revision: { head: savedHead, base: task.revision!.base },
      }),
    );
    expect(f.store.getTask(task.id).workerReport).toBeUndefined();
  } finally {
    await f.close();
  }
});

it('creates one daddy conversation idempotently and lets him split and dispatch work without contacting workers', async () => {
  const f = daddyFixture();
  let created: string[] = [];
  f.runtime.runSession.mockImplementation(async (input) => {
    input.onSession('one-daddy');
    expect(input.tools?.some((tool) => tool.name === 'create_task')).toBe(true);
    expect(input.tools?.some((tool) => tool.name === 'read_review')).toBe(false);
    for (let i = 0; i < 3; i++) {
      const task = (await input.onTool(
        'create_task',
        { title: `Part ${i}`, requirements: `Research independent part ${i}`, reportOnly: true },
        `create-${i}`,
      )) as { taskId: string };
      created.push(task.taskId);
      const again = (await input.onTool(
        'create_task',
        { title: `Part ${i}`, requirements: `Research independent part ${i}`, reportOnly: true },
        `create-${i}`,
      )) as { taskId: string };
      expect(again.taskId).toBe(task.taskId);
      await input.onTool('dispatch', { taskId: task.taskId }, `dispatch-${i}`);
    }
    return {
      status: 'completed',
      summary: 'I assigned the three independent tasks.',
      checkedHead: '',
    };
  });
  try {
    const requestId = randomUUID(),
      group = f.daddy.create({
        workspaceId: f.workspace.id,
        message: 'Build three independent features.',
        requestId,
      });
    expect(
      f.daddy.create({
        workspaceId: f.workspace.id,
        message: 'Build three independent features.',
        requestId,
      }).id,
    ).toBe(group.id);
    expect(() =>
      f.daddy.create({ workspaceId: f.workspace.id, message: 'Different request', requestId }),
    ).toThrow('different arguments');
    expect(f.store.messages(group.id)).toHaveLength(1);
    f.daddy.tick();
    await vi.waitFor(() => expect(f.store.daddyJobs(group.id)[0].status).toBe('completed'));
    expect(created).toHaveLength(3);
    expect(f.store.tasks()).toHaveLength(3);
    expect(f.store.jobs()).toHaveLength(3);
    expect(f.store.jobs().every((job) => job.kind === 'implement' && job.role === 'author')).toBe(
      true,
    );
    expect(f.store.getGroup(group.id).daddyThreadId).toBe('one-daddy');
    expect(f.store.messages(group.id).at(-1)?.text).toContain('assigned');
    expect(f.store.jobs().every((job) => job.profile?.model === profiles.worker.model)).toBe(true);
  } finally {
    await f.close();
  }
});
it('preserves host concurrency when freeing a slot and raises it for explicit pool growth', async () => {
  const f = daddyFixture();
  let finish!: () => void;
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  f.agentRuntime.run.mockImplementation(async (input) => {
    await held;
    return { status: 'completed', summary: 'Done', checkedHead: input.task.revision!.head };
  });
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id, workerLimit: 3 });
    await f.daddy.settings(group.id, { workerLimit: 3 });
    const tasks = [];
    for (const title of ['Finished', 'First queued', 'Second queued']) {
      tasks.push(
        await f.tickets.local({
          workspace: f.workspace,
          groupId: group.id,
          groupGeneration: group.generation,
          title,
          requirements: 'Independent change',
          createdByAction: title,
        }),
      );
    }
    const [completed, first, second] = tasks;
    completed.state = 'complete';
    f.store.saveTask(completed);
    const saved = f.store.getGroup(group.id);
    saved.workerSlots = [{ number: 3, taskId: completed.id }];
    saved.workerTasks = [completed.id];
    f.store.saveGroup(saved);
    f.store.setSetting('worker.maxAgents', 1);
    await f.engine.implement(first.id);
    await f.engine.implement(second.id);

    await f.worker.tick();
    expect(f.daddy.board(group.id).workers).toMatchObject({
      limit: 3,
      target: 3,
      hostLimit: 1,
      active: 1,
    });
    expect(f.store.getGroup(group.id).workerTasks).toEqual([first.id]);
    expect(f.store.activeJobs(second.id)).toMatchObject([{ status: 'queued' }]);

    await f.daddy.settings(group.id, { workerLimit: 3 });
    await f.worker.tick();
    expect(f.daddy.board(group.id).workers).toMatchObject({ hostLimit: 1, active: 1 });
    expect(f.store.activeJobs(second.id)).toMatchObject([{ status: 'queued' }]);

    const requested = await f.daddy.settings(group.id, { workerLimit: 4 });
    expect(requested.workers).toMatchObject({ limit: 3, target: 4, hostLimit: 1 });
    await f.worker.tick();
    expect(f.daddy.board(group.id).workers).toMatchObject({
      limit: 4,
      target: 4,
      hostLimit: 4,
      active: 2,
    });
    expect(f.store.activeJobs(second.id)).toMatchObject([{ status: 'running' }]);
  } finally {
    finish();
    await f.close();
  }
});
it('drains whole tasks through review and fixes before retiring worker slots', async () => {
  const f = daddyFixture(),
    pending: { input: AgentInput; done: () => void }[] = [];
  f.agentRuntime.run.mockImplementation(async (input) => {
    await new Promise<void>((done) => pending.push({ input, done }));
    return { status: 'completed', summary: 'Done', checkedHead: input.task.revision!.head };
  });
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id, workerLimit: 3 });
    for (let i = 0; i < 4; i++) {
      const task = await f.tickets.local({
        workspace: f.workspace,
        groupId: group.id,
        groupGeneration: group.generation,
        title: `Task ${i}`,
        requirements: 'Independent change',
        createdByAction: `fixture-${i}`,
      });
      await f.engine.implement(task.id);
    }
    await f.worker.tick();
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    const [a, b, c] = pending.map(({ input }) => input.task.id);
    f.store.setSetting('worker.maxAgents', 1);
    const requested = await f.daddy.settings(group.id, { workerLimit: 1 });
    expect(requested.workers).toMatchObject({
      limit: 3,
      target: 1,
      pending: true,
      active: 3,
      occupied: 3,
      hostLimit: 1,
    });
    expect(pending.every(({ input }) => !input.signal.aborted)).toBe(true);
    pending.splice(0).forEach((run) => run.done());
    await vi.waitFor(() => expect(f.daddy.board(group.id).workers.active).toBe(0));
    await f.worker.tick();
    expect(pending).toHaveLength(0);
    const completedC = f.store.getTask(c);
    completedC.state = 'complete';
    f.store.saveTask(completedC);
    await f.worker.tick();
    expect(f.daddy.board(group.id).workers).toMatchObject({
      limit: 2,
      occupied: 2,
      retiring: 1,
      hostLimit: 1,
      slots: [
        { number: 1, taskId: a },
        { number: 2, taskId: b },
      ],
    });
    const fixing = f.store.getTask(a);
    fixing.state = 'fixing';
    f.store.saveTask(fixing);
    f.store.enqueue(fixing, 'author', 'chat', 'Apply the published review feedback');
    await f.worker.tick();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    expect(pending[0].input.task.id).toBe(a);
    pending.shift()!.done();
    await vi.waitFor(() => expect(f.daddy.board(group.id).workers.active).toBe(0));
    for (const state of ['paused', 'needs_input', 'awaiting_checks'] as const) {
      const current = f.store.getTask(a);
      current.state = state;
      f.store.saveTask(current);
      await f.worker.tick();
      expect(pending).toHaveLength(0);
      expect(f.daddy.board(group.id).workers.occupied).toBe(2);
    }
    const completedA = f.store.getTask(a);
    completedA.state = 'complete';
    f.store.saveTask(completedA);
    await f.worker.tick();
    expect(f.daddy.board(group.id).workers).toMatchObject({
      limit: 1,
      target: 1,
      pending: false,
      occupied: 1,
      slots: [{ number: 1 }, { number: 2, taskId: b }],
    });
    expect(pending).toHaveLength(0);
    const completedB = f.store.getTask(b);
    completedB.state = 'complete';
    f.store.saveTask(completedB);
    await f.worker.tick();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    expect([a, b, c]).not.toContain(pending[0].input.task.id);
  } finally {
    pending.forEach((run) => run.done());
    await f.close();
  }
});
it('applies growth asynchronously and lets the latest pool request supersede a pending resize', async () => {
  const f = daddyFixture();
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    expect((await f.daddy.settings(group.id, { workerLimit: 3 })).workers).toMatchObject({
      limit: 1,
      target: 3,
      hostLimit: 1,
      pending: true,
    });
    await f.daddy.settings(group.id, { workerLimit: 2 });
    expect(f.daddy.board(group.id).workers.limit).toBe(1);
    await f.worker.tick();
    expect(f.daddy.board(group.id).workers).toMatchObject({
      limit: 2,
      target: 2,
      hostLimit: 2,
      pending: false,
    });
    await f.daddy.settings(group.id, { workerLimit: 1 });
    await f.daddy.settings(group.id, { workerLimit: 2 });
    await f.worker.tick();
    expect(f.daddy.board(group.id).workers.limit).toBe(2);
  } finally {
    await f.close();
  }
});
it('keeps the shared daddy thread exclusive with native review and fences tools after pause', async () => {
  const f = daddyFixture();
  let current!: SessionInput, done!: () => void;
  f.runtime.runSession.mockImplementation(async (input) => {
    current = input;
    input.onSession('one-daddy');
    await new Promise<void>((resolve) => {
      done = resolve;
      input.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    return { status: 'completed', summary: 'Done', checkedHead: '' };
  });
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id, message: 'Discuss the work' });
    f.daddy.tick();
    await vi.waitFor(() => expect(current).toBeDefined());
    expect(f.worker.reserveGroup(group.id)).toBe(false);
    await f.daddy.pause(group.id);
    await expect(
      current.onTool('create_task', { title: 'Late', requirements: 'Must not be created' }, 'late'),
    ).rejects.toThrow('no longer active');
    await vi.waitFor(() => expect(f.store.daddyJobs(group.id)[0].status).toBe('cancelled'));
    expect(f.store.tasks()).toHaveLength(0);
    expect(f.store.getGroup(group.id).daddyState).toBe('paused');
    expect(f.worker.reserveGroup(group.id)).toBe(true);
    f.worker.releaseGroup(group.id);
  } finally {
    done?.();
    await f.close();
  }
});
it('enforces same-session task scope and acyclic prerequisites before dispatch', async () => {
  const f = daddyFixture();
  let current!: SessionInput, done!: () => void;
  f.runtime.runSession.mockImplementation(async (input) => {
    current = input;
    await new Promise<void>((resolve) => {
      done = resolve;
      input.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    return { status: 'completed', summary: 'Done', checkedHead: '' };
  });
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id, message: 'Plan' }),
      other = f.daddy.create({ workspaceId: f.workspace.id });
    const foreign = await f.tickets.local({
      workspace: f.workspace,
      groupId: other.id,
      groupGeneration: other.generation,
      title: 'Foreign',
      requirements: 'Foreign',
      createdByAction: 'foreign',
    });
    f.daddy.tick();
    await vi.waitFor(() => expect(current).toBeDefined());
    await expect(current.onTool('read_task', { taskId: foreign.id }, 'read')).rejects.toThrow(
      'another daddy',
    );
    const a = (await current.onTool(
      'create_task',
      { title: 'A', requirements: 'A', reportOnly: true },
      'a',
    )) as {
      taskId: string;
    };
    expect(f.store.getTask(a.taskId).groupId).toBe(group.id);
    const b = (await current.onTool(
      'create_task',
      { title: 'B', requirements: 'B', reportOnly: true, dependsOn: [a.taskId] },
      'b',
    )) as { taskId: string };
    await expect(
      current.onTool('set_dependencies', { taskId: a.taskId, dependsOn: [b.taskId] }, 'cycle'),
    ).rejects.toThrow('cycle');
    await expect(current.onTool('dispatch', { taskId: b.taskId }, 'early')).rejects.toThrow(
      'prerequisite',
    );
    expect(f.store.jobs()).toHaveLength(0);
    await expect(
      current.onTool('add_comment', { body: 'Cross-mode mutation' }, 'review'),
    ).rejects.toThrow('unavailable');
  } finally {
    done?.();
    await f.close();
  }
});
it('allows worker defaults to change while daddy works, but preserves his active model', async () => {
  const f = daddyFixture();
  let started = false,
    done!: () => void;
  f.runtime.runSession.mockImplementation(async (input) => {
    started = true;
    await new Promise<void>((resolve) => {
      done = resolve;
      input.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    return { status: 'completed', summary: 'Done', checkedHead: '' };
  });
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id, message: 'Work' });
    f.daddy.tick();
    await vi.waitFor(() => expect(started).toBe(true));
    await f.daddy.settings(group.id, {
      profiles: { ...profiles, worker: { ...profiles.worker, effort: 'medium' } },
    });
    expect(f.store.getGroup(group.id).generation).toBe(group.generation);
    await expect(
      f.daddy.settings(group.id, { profiles: { ...profiles, daddy: profiles.worker } }),
    ).rejects.toMatchObject({ code: 'daddy_busy' });
    expect(f.store.getGroup(group.id).daddy).toEqual(profiles.daddy);
  } finally {
    done?.();
    await f.close();
  }
});
it('creates a separate session through a scoped tool without duplicating it on a retry', async () => {
  const f = daddyFixture();
  try {
    const parent = f.daddy.create({
        workspaceId: f.workspace.id,
        message: 'Create a separate session for the API work',
      }),
      job = f.store.daddyJobs(parent.id)[0];
    const result = (await f.daddy.call(
      job,
      'create_session',
      { title: 'API work', goal: 'Design the new endpoint' },
      'create-session',
      new AbortController().signal,
    )) as { sessionId: string };
    const again = (await f.daddy.call(
      job,
      'create_session',
      { title: 'API work', goal: 'Design the new endpoint' },
      'create-session',
      new AbortController().signal,
    )) as { sessionId: string };
    expect(again.sessionId).toBe(result.sessionId);
    expect(f.daddy.sessions()).toHaveLength(2);
    const child = f.daddy.group(result.sessionId);
    expect(child.parentGroupId).toBe(parent.id);
    expect(child.daddy).toEqual(parent.daddy);
    expect(f.store.messages(child.id)[0].text).toBe('Design the new endpoint');
    expect(f.store.tasks()).toHaveLength(0);
    await expect(
      f.daddy.call(
        { ...job, trigger: 'worker' },
        'create_session',
        { title: 'Unasked', goal: 'Unasked' },
        'forbidden',
        new AbortController().signal,
      ),
    ).rejects.toThrow('user request');
  } finally {
    await f.close();
  }
});
it('refreshes coordination tools while preserving saved history and the native review thread', async () => {
  const f = daddyFixture();
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    group.daddyThreadId = 'previous-coordination';
    group.reviewerThreadId = 'private-native-review';
    f.store.saveGroup(group);
    f.store.daddyMessage(group.id, 'user', 'An earlier requirement');
    f.daddy.chat(group.id, 'Continue with the upgraded tools');
    f.runtime.runSession.mockImplementation(async (input) => {
      expect(input.threadId).toBeUndefined();
      expect(input.tools!.some((tool) => tool.name === 'create_session')).toBe(true);
      const history = (await input.onTool(
        'read_conversation',
        { offset: 0, limit: 30 },
        'read',
      )) as { messages: { text: string }[] };
      expect(history.messages.some((message) => message.text === 'An earlier requirement')).toBe(
        true,
      );
      input.onSession('new-coordination');
      return { status: 'completed', summary: 'Ready', checkedHead: '' };
    });
    f.daddy.tick();
    await vi.waitFor(() => expect(f.store.daddyJobs(group.id)[0].status).toBe('completed'));
    expect(f.daddy.group(group.id).reviewerThreadId).toBe('private-native-review');
    expect(f.store.setting(`daddy.previousThread:${group.id}:previous-coordination`)).toBeTruthy();
  } finally {
    await f.close();
  }
});

it('shares intermediate assistant text with all clients, deduplicates the final answer and rejects late text after cancellation', async () => {
  const f = daddyFixture();
  let input!: SessionInput, finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  f.runtime.runSession.mockImplementation(async (value) => {
    input = value;
    value.onAssistantMessage?.({ id: 'first', text: 'User-facing progress' });
    await gate;
    return { status: 'completed', summary: 'User-facing progress', checkedHead: '' };
  });
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    f.daddy.chat(group.id, 'From terminal one');
    f.daddy.tick();
    await vi.waitFor(() =>
      expect(f.daddy.board(group.id).messages.at(-1)?.text).toBe('User-facing progress'),
    );
    finish();
    await vi.waitFor(() => expect(f.store.daddyJobs(group.id)[0].status).toBe('completed'));
    expect(f.store.messages(group.id).filter((message) => message.sender === 'agent')).toHaveLength(
      1,
    );
    await f.daddy.pause(group.id);
    input.onAssistantMessage?.({ id: 'late', text: 'Stale reply' });
    expect(f.store.messages(group.id).some((message) => message.text === 'Stale reply')).toBe(
      false,
    );
  } finally {
    finish();
    await f.close();
  }
});
