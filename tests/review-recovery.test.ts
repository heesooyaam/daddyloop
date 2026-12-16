import Fastify from 'fastify';
import { registerDaddy } from '../src/server/daddy.js';
import { expect, it, vi } from 'vitest';
import { join, resolve } from 'node:path';
import { daddyFixture } from './daddy-fixture.js';
import { DemoProvider } from '../src/providers/demo.js';
import { taskSession } from '../src/runtime/agent.js';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/core/engine.js';
import { activityStatus } from '../src/core/task-activity.js';
import { taskCard } from '../src/integrations/telegram-tasks.js';
import { taskRequestKey } from '../src/integrations/telegram-reminders.js';
import { AppError, prRef, type AgentResult, type Job } from '../src/core/types.js';
import { repeatedReviewFindings } from '../src/core/review-recovery.js';
import { buildContext } from '../src/runtime/context.js';
import { CodexRuntime } from '../src/modules/agents/codex/runtime.js';
import { CodexQuota, quotaWaitReason } from '../src/core/agent-quota.js';
import { Worker } from '../src/runtime/worker.js';
import { healthy } from './planning-fixture.js';
import { GitHubQuotaError } from '../src/providers/github-quota.js';

async function scenario(native?: {
  provider: 'gitlab' | 'arcadia' | 'github';
  draft?: boolean;
  authorId: string;
  legacy: boolean;
}) {
  let remote: DemoProvider;
  const f = daddyFixture(true, 1, undefined, () => remote);
  remote = new DemoProvider(f.store);
  if (native) {
    const createReview = remote.createReview.bind(remote);
    vi.spyOn(remote, 'createReview').mockImplementation(async (...args) => ({
      ...(await createReview(...args)),
      authorId: native.authorId,
    }));
    const getReview = remote.getReview.bind(remote);
    vi.spyOn(remote, 'getReview').mockImplementation(async (...args) => {
      const loaded = await getReview(...args);
      return native.legacy ? loaded : { ...loaded, authorId: native.authorId };
    });
  }
  const ref = {
    provider: native?.provider ?? 'fixture',
    host: 'fixture.local',
    repo: 'test/repo',
    number: 147,
    url: 'https://fixture.local/test/repo/pull/147',
  };
  if (native?.provider === 'github')
    f.store.setSetting(`demo-pr:${ref.number}`, {
      ...(await remote.getPR(ref)),
      draft: native.draft,
    });
  const group = f.daddy.create({ workspaceId: f.workspace.id });
  const task = await f.engine.create({
    ref,
    repoPath: f.dir,
    groupId: group.id,
    requirements: 'Deliver the original text through src/queue.ts to the reviewer.',
  });
  const peer = {
    ...task,
    id: 'other-task',
    title: 'Related task',
    requirements: 'The consumer in src/queue.ts expects the original text.',
  };
  f.store.saveTask(peer);
  const architect = { engine: 'codex', model: 'architect-test' };
  await f.daddy.taskArchitect(group.id, task.id, architect);
  const prepared = vi.spyOn(f.checkouts, 'prepare').mockImplementation(async (t, role) => {
    if (role === 'reviewer') t.reviewerWorktree = f.dir;
    else t.authorWorktree = f.dir;
    return f.dir;
  });
  const claimed = () => f.store.claim((j) => j.taskId === task.id)!;
  const finish = (job: Job) =>
    f.store.saveJob({ ...job, status: 'completed', finishedAt: new Date().toISOString() });
  const current = () => f.store.getTask(task.id);
  const review = async (key: string | string[] | undefined, text = '', waitForCI = false) => {
    await f.engine.review(task.id);
    const t = current(),
      job = claimed();
    await f.engine.broker.call(job, 'set_summary', {
      body: 'Published evidence on the pinned revision. ' + text,
    });
    for (const finding of key === undefined ? [] : Array.isArray(key) ? key : [key])
      await f.engine.broker.call(job, 'add_comment', {
        key: finding,
        body: text,
        path: 'src/queue.ts',
        line: 10 + t.round,
      });
    await f.engine.completeJob(job, {
      status: 'completed',
      checkedHead: t.revision!.head,
      summary: text || 'Verified with the regression test',
      verifiedCommentIds: key ? [] : t.feedback?.comments.map((c) => c.id),
    });
    finish(job);
    if (waitForCI) f.store.setSetting(`demo-pr:${ref.number}`, { ...t.pr, checks: 'missing' });
    await f.engine.publish(task.id);
  };
  const fix = async (text: string) => {
    const t = current(),
      job = claimed();
    expect(job.kind).toBe('fix');
    const feedback = await remote.getReview(prRef(t), t.review!);
    expect(await f.engine.admitReviewWork(job, feedback, t.pr!)).toBe(true);
    await f.engine.completeJob(
      job,
      { status: 'completed', checkedHead: t.revision!.head, summary: text },
      async () => {
        await remote.advance(prRef(t));
        return (await remote.getPR(prRef(t))).head;
      },
    );
    finish(job);
  };
  const reachArchitect = async () => {
    await review('deliver', 'First counterexample');
    await fix('First correction tested the write');
    await review('deliver', 'Changed wording on a different source line');
    await fix('Second correction tested the read');
    await review('deliver', 'The final consumer still lost the text');
  };
  return {
    f,
    group,
    task,
    peer,
    architect,
    prepared,
    remote,
    claimed,
    finish,
    current,
    review,
    fix,
    reachArchitect,
  };
}

it('sets the architect of a native code task only from its current card', async () => {
  const { f, group, task, current, architect } = await scenario();
  const app = Fastify();
  registerDaddy(app, f.daddy);
  const profile = { engine: 'codex', model: 'next-architect' };
  const expected = (shown: ReturnType<typeof current>) => ({
    task: { generation: shown.generation, head: shown.revision!.head, revision: shown.revision },
    groupGeneration: group.generation,
    architectProfile: shown.architectProfile ?? null,
  });
  const save = (shown: ReturnType<typeof current>, next: typeof profile | null) =>
    app.inject({
      method: 'POST',
      url: `/api/daddy/sessions/${group.id}/tasks/${task.id}/architect`,
      payload: { profile: next, expected: expected(shown) },
    });
  try {
    const old = current();
    f.store.saveTask({ ...old, revision: { ...old.revision!, head: 'c'.repeat(40) } });
    const stale = await save(old, profile);
    expect(stale.statusCode).toBe(409);
    expect(current().architectProfile).toEqual(architect);
    expect((await save(current(), profile)).statusCode).toBe(200);
    expect(current().architectProfile).toEqual(profile);
    f.store.saveTask({ ...current(), reportOnly: true });
    expect((await save(current(), null)).statusCode).toBe(409);
    expect(current().architectProfile).toEqual(profile);
  } finally {
    await app.close();
    await f.close();
  }
});

it('replans two confirmed corrections with the task architect and returns the plan to the same worker before independent review', async () => {
  const { f, group, task, peer, architect, prepared, current, review, fix, reachArchitect } =
    await scenario();
  try {
    await reachArchitect();
    const original = current();
    expect(original.reviewRecovery?.attempts).toHaveLength(2);
    const [queued] = f.store.activeJobs(task.id);
    expect(queued).toMatchObject({ kind: 'plan', role: 'author', profile: architect });
    expect(activityStatus({ task: original, job: queued })).toBe('Waiting for the task architect');
    expect(taskCard('ru', { task: original, job: queued }).text).toContain(
      'Ждёт архитектора задачи',
    );
    // Keep the existing worker lease while the architect is reading the pinned source.
    const g = f.store.getGroup(group.id);
    g.workerSlots = [{ number: 1, taskId: task.id }];
    f.store.saveGroup(g);
    const summary =
      'Compare both consumers, preserve the input before branching, and test the received text.';
    f.agentRuntime.run.mockImplementationOnce(async (input) => {
      expect(prepared).toHaveBeenCalledWith(
        expect.objectContaining({ id: task.id }),
        'reviewer',
        expect.any(AbortSignal),
      );
      expect(input.tools).toEqual([]);
      expect(taskSession(input)).toMatchObject({
        readOnly: true,
        execution: 'sandbox',
        workspaceRoot: f.dir,
        profile: architect,
      });
      expect(input.prompt).toContain('First correction tested the write');
      expect(input.prompt).toContain('Second correction tested the read');
      expect(input.prompt).toContain('The final consumer still lost the text');
      expect(input.prompt).toContain(peer.requirements);
      for (const step of original.reviewRecovery!.attempts)
        expect(input.prompt).toContain(step.after);
      return { status: 'completed', summary, checkedHead: input.task.revision!.head };
    });
    await f.worker.tick();
    await vi.waitFor(() => expect(current().reviewRecovery?.plan).toBe(summary));
    expect(f.store.getGroup(group.id).workerSlots?.[0].taskId).toBe(task.id);
    expect(f.store.activeJobs(task.id)).toMatchObject([
      { kind: 'fix', profile: original.agents?.worker ?? f.engine.defaultAgents().worker },
    ]);
    expect(f.store.daddyJobs(group.id)).toHaveLength(0);
    const duplicate = {
      status: 'completed' as const,
      summary: 'Late duplicate',
      checkedHead: original.revision!.head,
    };
    await f.engine.completeJob(queued, duplicate);
    expect(f.store.activeJobs(task.id)).toHaveLength(1);
    await fix('The two end-to-end test cases pass.');
    expect(current().state).toBe('queued');
    await review(undefined);
    expect(current().state).toBe('complete');
  } finally {
    await f.close();
  }
});

const recoveryStages = [
  { stage: 'plan', quotaFailure: false, legacy: true, change: 'none' },
  { stage: 'plan', quotaFailure: true, legacy: true, change: 'none' },
  { stage: 'fix', quotaFailure: false, legacy: true, change: 'none' },
  { stage: 'fix', quotaFailure: true, legacy: true, change: 'none' },
  { stage: 'fix', quotaFailure: true, legacy: true, change: 'summary' },
  { stage: 'fix', quotaFailure: true, legacy: false, change: 'none' },
  { stage: 'plan', quotaFailure: true, legacy: false, change: 'summary' },
  { stage: 'plan', quotaFailure: true, legacy: true, change: 'owner' },
  { stage: 'plan', quotaFailure: false, legacy: true, change: 'during plan' },
] as const;

const githubQuotaStages = (['plan', 'chat'] as const).flatMap((stage) =>
  [
    { draft: true, quotaFailure: false, change: 'none' },
    ...[false, true].flatMap((draft) =>
      ['none', 'head'].map((change) => ({ draft, quotaFailure: true, change })),
    ),
    { draft: true, quotaFailure: true, change: 'head after queue' },
    ...(stage === 'plan' ? [{ draft: true, quotaFailure: true, change: 'summary' }] : []),
  ].map((condition) => ({ provider: 'github' as const, stage, legacy: false, ...condition })),
);

it.each([
  ...(['gitlab', 'arcadia'] as const).flatMap((provider) =>
    recoveryStages.map((stage) => ({ provider, draft: undefined, ...stage })),
  ),
  ...githubQuotaStages,
])(
  'preserves native architecture work across restart ($provider $stage quota=$quotaFailure legacy=$legacy change=$change draft=$draft)',
  async ({ provider, stage, quotaFailure, legacy, change, draft }) => {
    const staleBeforeRun = ['summary', 'owner', 'head'].includes(change);
    const authorId = provider === 'gitlab' ? '12' : 'tester';
    const { f, group, remote, task, peer, claimed, finish, current, reachArchitect, review } =
      await scenario({
        provider,
        draft,
        authorId,
        legacy,
      });
    let closed = false;
    let restarted: ReturnType<typeof daddyFixture> | undefined;
    try {
      f.store.saveTask({ ...peer, state: 'paused' });
      const instruction = 'Check the implementation';
      if (stage === 'chat') {
        await review(undefined, 'Reviewed', true);
        expect(current().state).toBe('awaiting_checks');
        f.runtime.runSession.mockImplementationOnce(async ({ onTool }) => {
          await onTool('message_worker', { taskId: task.id, instruction }, 'inspect');
          return { status: 'completed', checkedHead: '', summary: 'Sent' };
        });
        f.daddy.chat(group.id, instruction, 'inspect-chat');
        await vi.waitFor(() => {
          f.daddy.tick();
          expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'chat', input: instruction }]);
        });
      } else {
        await reachArchitect();
      }
      const plan = 'Exercise the final queue consumer on the pinned revision.';
      if (stage === 'fix') {
        const job = claimed();
        expect(job.kind).toBe('plan');
        await f.engine.completeJob(job, {
          status: 'completed',
          checkedHead: current().revision!.head,
          summary: plan,
        });
        finish(job);
        expect(current().reviewRecovery?.plan).toBe(plan);
      }
      const [assigned] = f.store.activeJobs(task.id);
      expect(assigned.kind).toBe(stage);
      expect(current().feedback?.authorId).toBe(legacy ? undefined : authorId);
      if (quotaFailure) {
        if (provider === 'github') {
          const denied = new CodexRuntime({
            executable: process.execPath,
            args: [resolve('tests/fixtures/fake-codex.mjs'), 'usage-limit'],
            timeoutMs: 5000,
          });
          f.agentRuntime.run.mockImplementationOnce((input) => denied.run({ ...input, tools: [] }));
        } else {
          f.agentRuntime.run.mockRejectedValueOnce(
            new AppError(
              'incomplete_turn',
              'Codex turn failed: {"codexErrorInfo":"usageLimitExceeded"}',
            ),
          );
        }
        await f.worker.tick();
        await vi.waitFor(() =>
          expect(f.store.job(assigned.id)).toMatchObject({
            status: 'failed',
            errorCode: provider === 'github' ? 'agent_quota_exhausted' : 'incomplete_turn',
          }),
        );
        expect(f.agentRuntime.run).toHaveBeenCalledTimes(1);
        expect(current()).toMatchObject({ state: 'needs_input', reason: quotaWaitReason });
      }
      if (change === 'summary') {
        const t = current();
        await remote.updateSummary(prRef(t), t.review!, 'Edited on the same revision');
      }
      const pinned = current();
      if (change === 'head') await remote.advance(prRef(pinned));
      await f.close(true);
      closed = true;

      let providerOnRestart: DemoProvider;
      restarted = daddyFixture(true, 1, f.dir, () => providerOnRestart);
      providerOnRestart = new DemoProvider(restarted.store);
      const getReview = providerOnRestart.getReview.bind(providerOnRestart);
      vi.spyOn(providerOnRestart, 'getReview').mockImplementation(async (...args) => ({
        ...(await getReview(...args)),
        authorId: change === 'owner' ? 'different owner' : authorId,
      }));
      const quota = new CodexQuota(restarted.store, {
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
      });
      restarted.engine.codexQuota = quota;
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 61_000);
      vi.spyOn(restarted.checkouts, 'prepare').mockResolvedValue(f.dir);
      const commit = vi.spyOn(restarted.checkouts, 'commitFix').mockResolvedValue('f'.repeat(40));
      restarted.engine.recoverInterruptedJobs();
      const observe = vi.fn(async () => ({
        status: 'completed' as const,
        checkedHead: pinned.revision!.head,
        summary: plan,
      }));
      const independentReview = vi.fn();
      restarted.agentRuntime.run.mockImplementation(async (input) => {
        if (change === 'during plan' && input.job.kind === 'review') {
          independentReview(input.task.revision?.head);
          return {
            status: 'needs_input',
            checkedHead: pinned.revision!.head,
            question: 'Does the new summary cover the same queue?',
            summary: 'The finding still needs verification',
          };
        }
        expect(input.job.kind).toBe(stage);
        expect(input.job.input).toBe(assigned.input);
        if (stage === 'fix') expect(input.prompt).toContain(plan);
        if (change === 'during plan')
          await providerOnRestart.updateSummary(
            prRef(pinned),
            pinned.review!,
            'Edited during planning',
          );
        return observe();
      });
      const instance = restarted;
      if (change === 'head after queue') {
        const stoppedAt = instance.store.job(assigned.id)!.finishedAt!;
        await vi.waitFor(() => expect(quota.waiting(assigned.profile, stoppedAt)).toBe(false));
        await instance.engine.recoverQuotaJob(task.id);
        expect(instance.store.activeJobs(task.id)).toMatchObject([
          { kind: stage, firstAttemptId: assigned.id, status: 'queued' },
        ]);
        await providerOnRestart.advance(prRef(pinned));
        for (let poll = 0; poll < 2; poll++) {
          vi.setSystemTime(Date.now() + 65_000);
          await instance.worker.tick();
          await instance.worker.waitForGroup(group.id);
        }
        expect(instance.agentRuntime.run).not.toHaveBeenCalled();
        expect(commit).not.toHaveBeenCalled();
        expect(instance.store.job(assigned.id)?.status).toBe('failed');
        expect(
          instance.store.events(task.id).filter((event) => event.type === 'job.quota_resumed'),
        ).toHaveLength(1);
        return;
      }
      if (!quotaFailure) await instance.worker.tick();
      await vi.waitFor(async () => {
        if (quotaFailure) await instance.worker.tick();
        if (staleBeforeRun) {
          expect(instance.store.getTask(task.id).state).toBe('needs_input');
          if (provider === 'github')
            expect(instance.store.getTask(task.id).reason).toContain('changed while waiting');
        } else {
          expect(
            instance.store
              .jobs(task.id)
              .some(
                (job) =>
                  job.kind === stage &&
                  job.status === 'completed' &&
                  (job.id === assigned.id || job.firstAttemptId === assigned.id),
              ),
          ).toBe(true);
        }
      });
      expect(observe).toHaveBeenCalledTimes(staleBeforeRun ? 0 : 1);
      expect(commit).toHaveBeenCalledTimes(stage === 'fix' && !staleBeforeRun ? 1 : 0);
      if (change === 'during plan') {
        expect(instance.store.getTask(task.id).state).toBe('queued');
        await instance.worker.tick();
        await vi.waitFor(() => {
          expect(independentReview).toHaveBeenCalledExactlyOnceWith(pinned.revision!.head);
          expect(instance.store.busy(task.id)).toBe(false);
        });
        expect(instance.store.getTask(task.id)).toMatchObject({
          state: 'needs_input',
          reason: 'Does the new summary cover the same queue?',
        });
        expect(
          instance.store.events(task.id).some((event) => event.type === 'review.architect_planned'),
        ).toBe(false);
      } else if (!staleBeforeRun && stage === 'chat') {
        expect(
          instance.store.messages(task.id).filter((message) => message.text === plan),
        ).toHaveLength(1);
      } else if (!staleBeforeRun) {
        const result = instance.store.getTask(task.id);
        expect(result.reviewRecovery?.runId).toBe(pinned.reviewRecovery?.runId);
        expect(result.reviewRecovery?.plan).toBe(plan);
        if (stage === 'plan')
          expect(instance.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix' }]);
        else expect(result.state).toBe('awaiting_push');
      }
      if (provider === 'github' && quotaFailure) {
        const resumed = () =>
          instance.store.events(task.id).filter((event) => event.type === 'job.quota_resumed');
        expect(resumed()).toHaveLength(staleBeforeRun ? 0 : 1);
        expect(instance.store.job(assigned.id)?.status).toBe('failed');
        if (staleBeforeRun || stage === 'chat') {
          vi.setSystemTime(Date.now() + 65_000);
          await instance.worker.tick();
          await instance.worker.waitForGroup(group.id);
          expect(resumed()).toHaveLength(staleBeforeRun ? 0 : 1);
          expect(observe).toHaveBeenCalledTimes(staleBeforeRun ? 0 : 1);
        }
      }
    } finally {
      vi.useRealTimers();
      if (restarted) await restarted.close();
      else if (!closed) await f.close();
    }
  },
);

it('preserves the architecture gate across restart, pause, a stale result and a cross-task ownership decision', async () => {
  const { f, group, task, current, claimed, finish, reachArchitect } = await scenario();
  try {
    await reachArchitect();
    const first = claimed();
    const db = new Store(join(f.dir, 'state.sqlite'));
    try {
      new Engine(db, () => new DemoProvider(db)).recoverInterruptedJobs();
    } finally {
      db.close();
    }
    expect(f.store.activeJobs(task.id)).toMatchObject([{ id: first.id, status: 'queued' }]);
    const old = claimed();
    await f.daddy.pause(group.id);
    await f.engine.completeJob(old, {
      status: 'completed',
      summary: 'Stale plan',
      checkedHead: current().revision!.head,
    });
    expect(current().reviewRecovery?.plan).toBeUndefined();
    await f.daddy.resume(group.id);
    const active = claimed();
    expect(active.kind).toBe('plan');
    const question = 'Which task owns the shared consumer, this one or other-task?';
    await f.engine.completeJob(active, {
      status: 'needs_input',
      summary: 'Needs coordination between tasks',
      question,
      checkedHead: current().revision!.head,
    });
    finish(active);
    expect(f.engine.coordinationBlocker(current())?.question).toBe(question);
    expect(taskRequestKey(f.store, current())).toBeUndefined();
    expect(current().inputRequest?.reviewDispute).toBe('daddy');
    await f.engine.chat(
      task.id,
      'author',
      'This task owns src/queue.ts. The sibling consumes it.',
      'coordination-action',
    );
    const next = claimed();
    expect(next).toMatchObject({ kind: 'plan', input: expect.stringContaining('This task owns') });
    const done: AgentResult = {
      status: 'completed',
      summary: 'New test through the shared consumer',
      checkedHead: current().revision!.head,
    };
    await f.engine.completeJob(active, done);
    expect(current().reviewRecovery?.plan).toBeUndefined();
    await f.engine.completeJob(next, done);
    finish(next);
    expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix' }]);
  } finally {
    await f.close();
  }
});

it.each(['current provider', 'GitLab upgrade', 'Arcanum upgrade'] as const)(
  'preserves failed examples across a plan handoff and shows the previous strategy only for the matching publication (%s)',
  async (format) => {
    const native =
      format === 'current provider'
        ? undefined
        : format === 'GitLab upgrade'
          ? { provider: 'gitlab' as const, authorId: '12', legacy: true }
          : { provider: 'arcadia' as const, authorId: 'tester', legacy: true };
    const { f, task, claimed, finish, current, reachArchitect, review, fix } =
      await scenario(native);
    try {
      await reachArchitect();
      const planner = claimed();
      const earlier = current();
      const summary = 'Rely on the last write to src/queue.ts.';
      await f.engine.completeJob(planner, {
        status: 'completed',
        summary,
        checkedHead: earlier.revision!.head,
      });
      finish(planner);
      const [worker] = f.store.activeJobs(task.id);
      const firstHandoff = buildContext(f.store, current(), worker);
      expect(firstHandoff).toContain('First counterexample');
      expect(firstHandoff).toContain('Changed wording on a different source line');
      const changed = current();
      changed.review!.id = 'a different publication';
      expect(buildContext(f.store, changed, worker)).not.toContain('First counterexample');
      if (native) native.legacy = false;
      await fix('Tested the latest write');
      await review('deliver', 'The retry still lost the earlier write');
      await fix('Tested retries');
      await review('deliver', 'The next delivery lost a concurrent write');
      const [next] = f.store.activeJobs(task.id);
      expect(next.kind).toBe('plan');
      const retry = buildContext(f.store, current(), next);
      expect(retry).toContain(summary);
      expect(retry).toContain('The retry still lost the earlier write');
      expect(retry).toContain('The next delivery lost a concurrent write');
      const other = current();
      other.reviewRecovery!.criteria = ['other'];
      expect(buildContext(f.store, other, next)).not.toContain(summary);
      f.store.db
        .prepare(
          "UPDATE events SET data=json_set(data,'$.fingerprint','edited') WHERE task_id=? AND type='review.architect_planned'",
        )
        .run(task.id);
      expect(buildContext(f.store, current(), next)).not.toContain(summary);
    } finally {
      await f.close();
    }
  },
);

it('ignores a repeated read, unrelated criteria and a revision without both confirmed fix edges', async () => {
  const { f, task, current, review, fix } = await scenario();
  try {
    await review('one', 'First');
    await fix('A');
    await review('one', 'Second');
    const t = current();
    expect(repeatedReviewFindings(f.store, t, t.snapshot!)).toBeUndefined();
    await fix('B');
    await review('other', 'Unrelated reported failure');
    expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix' }]);
    const now = current(),
      one = { ...now.snapshot!, comments: t.snapshot!.comments };
    expect(repeatedReviewFindings(f.store, now, one)?.criteria).toEqual(['one']);
    f.store.db
      .prepare(
        "DELETE FROM events WHERE id=(SELECT max(id) FROM events WHERE task_id=? AND type='author.fixes_saved')",
      )
      .run(task.id);
    expect(repeatedReviewFindings(f.store, now, one)).toBeUndefined();
  } finally {
    await f.close();
  }
});

it.each([
  'between',
  'latest',
  'only one fix',
  'unconfirmed',
  'other branch',
  'external head',
  'unknown assignment',
  'between after quota',
  'latest after quota',
  'only one fix after quota',
  'unconfirmed after quota',
])('follows confirmed CI repairs without counting them as review fixes (%s)', async (name) => {
  const { f, task, group, remote, claimed, finish, current, review, fix } = await scenario();
  const quota = name.endsWith(' after quota');
  const sequence = name.replace(/ after quota$/, '');
  let allowed = false;
  if (quota) {
    vi.useFakeTimers({ toFake: ['Date'] });
    f.engine.codexQuota = new CodexQuota(f.store, {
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
  }
  const ci = async (sha: string) => {
    const pr = await remote.getPR(prRef(current()));
    f.store.setSetting('demo-pr:147', { ...pr, checks: 'failing' });
    await f.engine.review(task.id);
    expect(current().ciRepairRevision?.head).toBe(pr.head);
    const result = {
      status: 'completed' as const,
      checkedHead: pr.head,
      summary: 'Repair the failing checks',
    };
    let job: Job;
    if (quota) {
      const queued = f.store.activeJobs(task.id)[0]!;
      const calls = f.agentRuntime.run.mock.calls.length;
      allowed = false;
      f.agentRuntime.run.mockRejectedValueOnce(
        new AppError(
          'incomplete_turn',
          'Codex turn failed: {"codexErrorInfo":"usageLimitExceeded"}',
        ),
      );
      await f.worker.tick();
      await f.worker.waitForGroup(group.id);
      expect(f.store.job(queued.id)?.status).toBe('failed');
      expect(f.store.getTask(task.id).state).toBe('needs_input');
      vi.spyOn(f.checkouts, 'commitFix').mockResolvedValueOnce(sha);
      f.agentRuntime.run.mockResolvedValueOnce(result);
      allowed = true;
      vi.setSystemTime(Date.now() + 61_000);
      await vi.waitFor(async () => {
        await f.worker.tick();
        await f.worker.waitForGroup(group.id);
        expect(current().state).toBe('awaiting_push');
      });
      job = f.store.jobs(task.id).at(-1)!;
      expect(job).toMatchObject({ kind: 'fix', firstAttemptId: queued.id, status: 'completed' });
      expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls + 2);
    } else {
      job = claimed();
      await f.engine.completeJob(job, result, async () => sha);
      finish(job);
    }
    await f.engine.submitSavedFix(task.id, async (_, head) => {
      f.store.setSetting('demo-pr:147', { ...pr, head, checks: 'passing' });
    });
    expect(current().revision?.head).toBe(sha);
    return job.id;
  };
  try {
    await review('one', 'First failure');
    await fix('First correction');
    const first = current().revision!.head;
    if (sequence !== 'latest') {
      const job = await ci('1'.repeat(40));
      if (sequence === 'unknown assignment')
        f.store.db.prepare("DELETE FROM events WHERE run_id=? AND type='job.queued'").run(job);
      if (sequence === 'unconfirmed')
        f.store.db
          .prepare("DELETE FROM events WHERE task_id=? AND type='author.submitted'")
          .run(task.id);
      if (sequence === 'other branch')
        f.store.db
          .prepare(
            "UPDATE events SET data=json_set(data,'$.branch','another') WHERE run_id=? AND type='author.fixes_saved'",
          )
          .run(job);
      if (sequence === 'external head') {
        const revision = current().revision!;
        f.store.event(task.id, 'revision.changed', {
          revision: { ...revision, head: 'f'.repeat(40) },
        });
        f.store.event(task.id, 'revision.changed', { revision });
      }
      await ci('2'.repeat(40));
    }
    if (sequence !== 'only one fix') {
      await review('one', 'Second failure');
      await fix('Second correction');
    }
    const second = current().revision!.head;
    if (sequence === 'latest') await ci('3'.repeat(40));
    await review('one', 'Still failing');
    const expected = sequence === 'between' || sequence === 'latest';
    if (quota) {
      const observed = vi.fn();
      f.agentRuntime.run.mockImplementationOnce(async ({ job, task: delivered }) => {
        observed(
          job.kind,
          delivered.reviewRecovery?.attempts.map((attempt) => attempt.after),
        );
        return {
          status: 'needs_input',
          question: 'Which queue owns the correction?',
          summary: 'Inspect the original attempts',
          checkedHead: delivered.revision!.head,
        };
      });
      await f.worker.tick();
      await f.worker.waitForGroup(group.id);
      expect(observed.mock.calls).toEqual([
        expected ? ['plan', [first, second]] : ['fix', undefined],
      ]);
      expect(current().reason).toBe('Which queue owns the correction?');
      return;
    }
    expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: expected ? 'plan' : 'fix' }]);
    if (expected) {
      const state = current();
      expect(state.reviewRecovery?.attempts.map((a) => a.after)).toEqual([first, second]);
      expect(repeatedReviewFindings(f.store, state, state.snapshot!)).toBeUndefined();
      const reopened = new Store(join(f.dir, 'state.sqlite'));
      try {
        new Engine(reopened, () => new DemoProvider(reopened)).recoverInterruptedJobs();
        expect(reopened.activeJobs(task.id)).toMatchObject([
          { kind: 'plan', id: state.reviewRecovery!.runId },
        ]);
      } finally {
        reopened.close();
      }
    }
  } finally {
    vi.useRealTimers();
    await f.close();
  }
});

it('lets daddy settle only an architect ownership question and routes its answer back to the task architect', async () => {
  const { f, group, task, claimed, finish, current, reachArchitect } = await scenario();
  try {
    await reachArchitect();
    f.daddy.start();
    const plan = claimed();
    const decision = 'Which task owns the queue change shared with other-task?';
    await f.engine.completeJob(plan, {
      status: 'needs_input',
      question: decision,
      summary: 'Both plans change the same delivery rule.',
      checkedHead: current().revision!.head,
    });
    finish(plan);
    f.store.event(task.id, 'job.completed', { kind: 'plan' }, plan.id);
    await vi.waitFor(() =>
      expect(f.store.daddyJobs(group.id).filter((j) => j.disputeRunId === plan.id)).toHaveLength(1),
    );
    f.runtime.runSession.mockImplementationOnce(async (input) => {
      const report = (await input.onTool('read_task', { taskId: task.id }, 'inspect')) as {
        task: { blocker: { question: string } };
      };
      expect(report.task.blocker.question).toBe(decision);
      await input.onTool(
        'message_worker',
        {
          taskId: task.id,
          instruction: 'This task owns delivery. Keep the other task on its consumer.',
        },
        'coordinate',
      );
      return {
        status: 'completed',
        summary: 'Assigned the shared delivery change.',
        checkedHead: '',
      };
    });
    await f.daddy.tick();
    await vi.waitFor(() =>
      expect(f.store.activeJobs(task.id)).toMatchObject([
        { kind: 'plan', input: expect.stringContaining('owns delivery') },
      ]),
    );
    const final = claimed();
    await f.engine.completeJob(final, {
      status: 'completed',
      summary: 'Fix the first lost handoff and exercise both consumers.',
      checkedHead: current().revision!.head,
    });
    finish(final);
    f.store.event(task.id, 'job.completed', { kind: 'plan' }, final.id);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.store.daddyJobs(group.id).filter((j) => j.trigger === 'worker')).toHaveLength(1);
    expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix' }]);
  } finally {
    await f.close();
  }
});

it.each([
  'queued',
  'running',
  'diverged',
  'retargeted',
  'new head',
  'edited feedback',
  'late push',
])(
  'keeps published corrections with the architect across a GitHub base change (%s)',
  async (change) => {
    const { f, task, remote, current, reachArchitect } = await scenario();
    try {
      await reachArchitect();
      const original = current();
      const pinned = original.revision!;
      const review = original.review!;
      const next = 'c'.repeat(40);
      const advanced = vi.fn(
        async (_ref: unknown, from: string, to: string) =>
          change !== 'diverged' && from === pinned.base && to === next,
      );
      vi.spyOn(f.engine, 'provider').mockReturnValue(
        Object.assign(remote, { targetAdvanced: advanced }),
      );
      const pr = { ...original.pr!, draft: false };
      f.store.saveTask({ ...original, ref: { ...prRef(original), provider: 'github' }, pr });
      const move = () =>
        f.store.setSetting('demo-pr:147', {
          ...pr,
          base: next,
          start: next,
          ...(change === 'retargeted' && { targetBranch: 'release' }),
          ...(change === 'new head' && { head: 'd'.repeat(40) }),
        });
      if (change === 'running') f.store.setSetting('demo-pr:147', pr);
      else move();
      if (change === 'queued') {
        await f.engine.reconcile(task.id);
        expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'plan' }]);
      }
      const summary = 'Trace the original published finding through the consumer.';
      f.agentRuntime.run.mockImplementationOnce(async (input) => {
        expect(input.job.kind).toBe('plan');
        expect(input.task.revision).toEqual(pinned);
        if (change === 'running') move();
        if (change === 'late push') {
          const read = remote.getReview.bind(remote);
          vi.spyOn(remote, 'getReview').mockImplementationOnce(async (ref, handle) => {
            const snapshot = await read(ref, handle);
            await remote.advance(ref);
            return snapshot;
          });
        }
        if (change === 'edited feedback') {
          const edited = await remote.getReview(prRef(original), review);
          edited.comments[0].body = 'Updated after the architect started';
          f.store.setSetting('demo-review:' + review.id, edited);
        }
        return { status: 'completed', checkedHead: pinned.head, summary };
      });
      await f.worker.tick();
      await f.worker.waitForGroup(original.groupId!);
      const jobs = f.store.activeJobs(task.id);
      if (change !== 'queued' && change !== 'running') {
        expect(f.agentRuntime.run).toHaveBeenCalledTimes(
          ['edited feedback', 'late push'].includes(change) ? 1 : 0,
        );
        expect(current().reviewRecovery?.plan).toBeUndefined();
        expect(jobs.some((job) => job.kind === 'fix')).toBe(false);
        return;
      }
      expect(advanced).toHaveBeenCalledWith(prRef(current()), pinned.base, next);
      expect(jobs).toMatchObject([{ kind: 'fix', generation: original.generation }]);
      expect(current()).toMatchObject({
        round: original.round,
        revision: pinned,
        feedback: original.feedback,
        reviewRecovery: { plan: summary, reviewId: review.id, revision: pinned },
      });
      await f.engine.reconcile(task.id);
      expect(f.store.activeJobs(task.id)).toMatchObject([{ id: jobs[0].id }]);
    } finally {
      await f.close();
    }
  },
);

it.each([
  'unstarted',
  'already ran',
  'edited',
  'stale revision',
  'expired at entry',
  'expired during review read',
  'expired during ancestry read',
  'failed receipt',
  'moved before confirmation',
  'moved after confirmation read',
  'moved after enqueue and reopen',
  'moved during feedback read',
  'moved base after enqueue',
  'moved while admission read was unavailable',
])(
  'resumes a cancelled architect at the review limit only with current approval and intact evidence (%s)',
  async (change) => {
    const { f, task, remote, current, reachArchitect, group, peer } = await scenario();
    try {
      await f.engine.action(peer.id, 'pause');
      await reachArchitect();
      const original = current();
      const [job] = f.store.activeJobs(task.id);
      const pr = { ...original.pr!, draft: false };
      const base = 'c'.repeat(40);
      const targetAdvanced = vi.fn(async () => false);
      vi.spyOn(f.engine, 'provider').mockReturnValue(Object.assign(remote, { targetAdvanced }));
      f.store.saveGroup({ ...f.store.getGroup(group.id), daddyState: 'active' });
      f.store.saveTask({
        ...original,
        ref: { ...prRef(original), provider: 'github' },
        pr,
        reviewRoundLimit: original.round,
      });
      if (change === 'already ran') f.store.event(task.id, 'runtime.execution', {}, job.id);
      f.store.setSetting('demo-pr:147', { ...pr, base, start: base });
      // Reproduce the old cancellation at claim, before running a model.
      await f.worker.tick();
      await f.worker.waitForGroup(group.id);
      await f.engine.review(task.id);
      const held = current();
      expect(held.state).toBe('paused');
      expect(held.review).toBeUndefined();
      expect(f.agentRuntime.run).not.toHaveBeenCalled();
      targetAdvanced.mockResolvedValue(true);
      if (change === 'edited') {
        const review = await remote.getReview(prRef(original), original.review!);
        review.comments[0].body = 'Changed by the owner';
        f.store.setSetting('demo-review:' + original.review!.id, review);
      }
      const limit = held.round + 1;
      f.store.saveTask({ ...held, reviewRoundLimit: limit });
      const before = current();
      const expected = {
        groupGeneration: f.store.getGroup(group.id).generation,
        limit,
        task: {
          head: pr.head,
          revision: change === 'stale revision' ? original.revision : held.revision,
          generation: held.generation,
        },
      };
      let expired = change === 'expired at entry';
      const moved =
        change === 'moved base after enqueue'
          ? { ...held.pr!, base: 'd'.repeat(40), start: 'd'.repeat(40) }
          : { ...held.pr!, head: 'e'.repeat(40), checks: 'passing' };
      const advance = () => f.store.setSetting('demo-pr:147', moved);
      const readPR = remote.getPR.bind(remote);
      const getPR = vi.spyOn(remote, 'getPR');
      const readReview = remote.getReview.bind(remote);
      const getReview = vi.spyOn(remote, 'getReview');
      if (change === 'moved before confirmation') advance();
      if (change === 'moved after confirmation read')
        getPR.mockImplementationOnce(async (ref) => {
          const snapshot = await readPR(ref);
          advance();
          return snapshot;
        });
      if (change === 'expired during review read') {
        getReview.mockImplementationOnce(async (ref, handle) => {
          const snapshot = await readReview(ref, handle);
          expired = true;
          return snapshot;
        });
      }
      if (change === 'expired during ancestry read') {
        targetAdvanced.mockImplementationOnce(async () => {
          expired = true;
          return true;
        });
      }
      const check = () => {
        if (expired) throw new Error('Approval expired');
      };
      const receipt = task.id + ':resume-receipt';
      const onCommit = vi.fn(() => {
        f.store.setSetting(receipt, true);
        if (change === 'failed receipt') throw new Error('Receipt write failed');
      });
      if (change.startsWith('moved')) {
        const app = Fastify();
        registerDaddy(app, f.daddy);
        try {
          const response = await app.inject({
            method: 'POST',
            url: `/api/daddy/sessions/${group.id}/tasks/${task.id}/review-limit/resume`,
            payload: expected,
          });
          expect(response.statusCode).toBe(change === 'moved before confirmation' ? 409 : 200);
        } finally {
          await app.close();
        }
        if (change === 'moved after enqueue and reopen' || change === 'moved base after enqueue')
          advance();
        if (change === 'moved during feedback read')
          getReview.mockImplementationOnce(async (ref, handle) => {
            const snapshot = await readReview(ref, handle);
            advance();
            return snapshot;
          });
        if (change === 'moved while admission read was unavailable')
          getReview.mockImplementationOnce(async (ref, handle) => {
            const snapshot = await readReview(ref, handle);
            getPR.mockRejectedValueOnce(new GitHubQuotaError(Date.now() + 60_000));
            return snapshot;
          });
        const reopened =
          change === 'moved after enqueue and reopen'
            ? new Store(join(f.dir, 'state.sqlite'))
            : undefined;
        const provider = reopened
          ? Object.assign(new DemoProvider(reopened), { targetAdvanced })
          : remote;
        const createReview = vi.spyOn(provider, 'createReview');
        const worker = reopened
          ? new Worker(
              new Engine(reopened, () => provider),
              f.checkouts,
              f.agentRuntime,
              f.agentRuntime,
              healthy,
              30000,
              1,
            )
          : f.worker;
        try {
          if (change === 'moved while admission read was unavailable') {
            await worker.tick();
            await worker.waitForGroup(group.id);
            expect(f.agentRuntime.run).not.toHaveBeenCalled();
            expect(createReview).not.toHaveBeenCalled();
            const [retry] = f.store.activeJobs(task.id);
            expect(retry).toMatchObject({ kind: 'plan', status: 'queued' });
            expect(current().reviewLimitResume?.revision).toEqual(held.revision);
            advance();
            f.store.saveJob({ ...retry, notBefore: new Date(0).toISOString() });
          }
          for (let attempt = 0; attempt < 2; attempt++) {
            await worker.tick();
            await worker.waitForGroup(group.id);
          }
          expect.soft(createReview.mock.calls.map(([, revision]) => revision.head)).toEqual([]);
          expect
            .soft(f.agentRuntime.run.mock.calls.map(([input]) => input.task.revision?.head))
            .toEqual([]);
          expect(current()).toMatchObject({
            state: 'paused',
            round: original.round,
            revision: { head: moved.head, base: moved.base },
            feedback: original.feedback,
          });
          expect(current().reviewLimitResume).toBeUndefined();
          expect(f.store.activeJobs(task.id)).toHaveLength(0);
        } finally {
          if (reopened) {
            await worker.stop();
            reopened.close();
          }
        }
        return;
      }
      const resume = f.daddy.resumeAfterReviewLimit(group.id, task.id, expected, check, onCommit);
      if (
        change.startsWith('expired') ||
        change === 'stale revision' ||
        change === 'failed receipt'
      ) {
        await expect(resume).rejects.toThrow(
          change === 'stale revision'
            ? 'The task changed'
            : change === 'failed receipt'
              ? 'Receipt write failed'
              : 'Approval expired',
        );
        expect(current()).toEqual(before);
        expect(f.store.activeJobs(task.id)).toHaveLength(0);
        expect(f.store.setting(receipt)).toBeUndefined();
        expect(onCommit).toHaveBeenCalledTimes(change === 'failed receipt' ? 1 : 0);
        if (change === 'stale revision' || change === 'expired at entry') {
          expect(getPR).not.toHaveBeenCalled();
          expect(getReview).not.toHaveBeenCalled();
        }
        return;
      }
      await resume;
      expect(onCommit).toHaveBeenCalledOnce();
      expect(f.store.setting(receipt)).toBe(true);
      if (change !== 'unstarted') {
        expect(f.store.activeJobs(task.id)).toHaveLength(0);
        expect(current().state).toBe('queued');
        return;
      }
      const [replacement] = f.store.activeJobs(task.id);
      expect(replacement).toMatchObject({ kind: 'plan', generation: held.generation });
      expect(replacement.id).not.toBe(job.id);
      expect(current()).toMatchObject({
        round: original.round,
        review: original.review,
        revision: original.revision,
        reviewLimitResume: { revision: held.revision, previousRound: held.round },
        reviewRecovery: { runId: replacement.id, criteria: original.reviewRecovery!.criteria },
      });
      await f.worker.tick();
      await f.worker.waitForGroup(group.id);
      expect(f.agentRuntime.run).toHaveBeenCalledOnce();
      expect(f.agentRuntime.run.mock.calls[0][0].job.id).toBe(replacement.id);
      expect(f.agentRuntime.run.mock.calls[0][0].task.revision).toEqual(original.revision);
      expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix' }]);
      expect(current().reviewLimitResume).toBeUndefined();
    } finally {
      await f.close();
    }
  },
);

it('rejects a plan after a native edit and never treats a stale or incomplete result as a ready fix', async () => {
  const { f, task, remote, claimed, current, reachArchitect } = await scenario();
  try {
    await reachArchitect();
    const job = claimed(),
      t = current();
    await f.engine.completeJob(job, {
      status: 'completed',
      summary: 'Wrong revision',
      checkedHead: 'wrong',
    });
    expect(current()).toMatchObject({ state: 'needs_input' });
    expect(current().reviewRecovery?.plan).toBeUndefined();
    f.store.saveJob({ ...job, status: 'completed' });
    await f.engine.action(task.id, 'resume');
    const retry = claimed();
    const native = await remote.getReview(prRef(t), t.review!);
    native.comments[0].body = 'Externally edited finding';
    f.store.setSetting('demo-review:' + t.review!.id, native);
    await f.engine.completeJob(retry, {
      status: 'completed',
      summary: 'Outdated plan',
      checkedHead: t.revision!.head,
    });
    expect(current().state).toBe('queued');
    expect(current().reviewRecovery).toBeUndefined();
    expect(
      f.store.jobs(task.id).filter((j) => j.kind === 'fix' && j.status === 'queued'),
    ).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it('hands off one plan per publication when two sets of recurring criteria alternate on consecutive heads', async () => {
  const { f, task, current, claimed, finish, review, fix } = await scenario();
  async function accept(criteria: string[]) {
    const planner = claimed();
    expect(planner.kind).toBe('plan');
    expect(current().reviewRecovery!.criteria).toEqual(criteria);
    await f.engine.completeJob(planner, {
      status: 'completed',
      checkedHead: current().revision!.head,
      summary: 'Implement the plan for ' + criteria.join(', '),
    });
    finish(planner);
  }
  try {
    await review('delivery', 'First');
    await fix('First change');
    await review(['delivery', 'ordering'], 'Two findings');
    await fix('Second change');
    await review(['delivery', 'ordering'], 'Third revision');
    await accept(['delivery']);
    const [worker] = f.store.activeJobs(task.id);
    const handoff = buildContext(f.store, current(), worker);
    expect(handoff).toContain('Implement the plan for delivery');
    expect(handoff).toContain('"ordering":2');
    expect(handoff).not.toContain('"delivery":3');
    await fix('Apply first architecture plan');
    await review(['delivery', 'ordering'], 'Fourth revision');
    const [queued] = f.store.activeJobs(task.id);
    const prompt = buildContext(f.store, current(), queued);
    // Ordering triggered this plan. Delivery also failed, despite the preceding plan.
    expect(prompt).toContain('Implement the plan for delivery');
    expect(prompt).toContain('alsoRecurring');
    expect(prompt).not.toContain('Recurring criteria in the last');
    await accept(['ordering']);
    await f.daddy.pause(current().groupId!);
    await f.daddy.resume(current().groupId!);
    f.engine.recoverInterruptedJobs();
    await fix('Apply the second plan to all published feedback');
    await review(undefined);
    expect(current().state).toBe('complete');
    const plans = f.store.events(task.id).filter((e) => e.type === 'review.architect_requested');
    expect(plans).toHaveLength(2);
    expect(new Set(plans.map((e) => (e.data as { reviewId: string }).reviewId)).size).toBe(2);
  } finally {
    await f.close();
  }
});

it.each(['matching evidence', 'changed publication', 'later instruction'])(
  'restores a legacy plan only with matching proof: %s',
  async (variant) => {
    const { f, group, task, current, claimed, finish, reachArchitect, fix } = await scenario();
    try {
      await reachArchitect();
      const earlier = claimed();
      const summary = 'Use the already verified plan at this consumer';
      await f.engine.completeJob(earlier, {
        status: 'completed',
        checkedHead: current().revision!.head,
        summary,
      });
      finish(earlier);
      const old = current();
      const issued = f.store.events(task.id).find((e) => e.type === 'review.architect_requested')!;
      f.store.db
        .prepare(
          "UPDATE events SET data=json_remove(data,'$.fingerprint') WHERE task_id=? AND type='review.architect_planned'",
        )
        .run(task.id);
      f.store.cancelJobs(task.id);
      const loop = f.store.enqueue(
        old,
        'author',
        'plan',
        'Repeated automatic diagnosis from previous version',
      );
      old.reviewRecovery = { ...old.reviewRecovery!, runId: loop.id, plan: undefined };
      f.store.saveTask(old);
      f.store.event(old.id, 'review.architect_requested', issued.data, loop.id);
      await f.daddy.pause(group.id);
      await f.daddy.resume(group.id);
      const restored = claimed();
      expect(restored.kind).toBe('plan');
      if (variant === 'changed publication')
        f.store.db
          .prepare(
            "UPDATE events SET data=json_set(data,'$.snapshot.body','different') WHERE task_id=? AND type='review.published' AND json_extract(data,'$.reviewId')=?",
          )
          .run(task.id, old.review!.id);
      if (variant === 'later instruction')
        f.store.message(task.id, 'author', 'user', 'Follow the new user decision.');
      if (variant !== 'matching evidence') {
        expect(await f.engine.admitReviewWork(restored, current().snapshot!, current().pr!)).toBe(
          true,
        );
        expect(current().reviewRecovery?.plan).toBeUndefined();
        return;
      }
      expect(await f.engine.admitReviewWork(restored, current().snapshot!, current().pr!)).toBe(
        false,
      );
      expect(current().reviewRecovery?.plan).toBe(summary);
      expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix' }]);
      f.engine.recoverInterruptedJobs();
      expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix' }]);
      await fix('Implement the saved plan');
      expect(current().state).toBe('queued');
    } finally {
      await f.close();
    }
  },
);

it.each([true, false])(
  'the durable request journal protects a lost handoff, with completed receipt %s',
  async (accepted) => {
    const { f, group, task, peer, current, claimed, finish, reachArchitect } = await scenario();
    try {
      await reachArchitect();
      const planner = claimed();
      if (accepted) {
        await f.engine.completeJob(planner, {
          status: 'completed',
          checkedHead: current().revision!.head,
          summary: 'Confirmed handoff',
        });
        finish(planner);
      }
      // An old or incomplete task record has lost its mutable recovery pointer but retained its journal.
      f.store.cancelJobs(task.id);
      const inconsistent = current();
      delete inconsistent.reviewRecovery;
      f.store.saveTask(inconsistent);
      const author = f.store.enqueue(
        inconsistent,
        'author',
        'fix',
        'Continue the published review',
      );
      expect(await f.engine.admitReviewWork(author, inconsistent.snapshot!, inconsistent.pr!)).toBe(
        false,
      );
      expect(
        f.store.events(task.id).filter((e) => e.type === 'review.architect_requested'),
      ).toHaveLength(1);
      if (accepted) {
        expect(current().reviewRecovery?.plan).toBe('Confirmed handoff');
        expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix' }]);
      } else {
        expect(current().state).toBe('paused');
        expect(f.store.activeJobs(task.id)).toHaveLength(0);
        expect(taskRequestKey(f.store, current())).toMatch(/^architecture-stop:/);
        expect(f.store.getGroup(group.id).daddyState).toBe('active');
        expect(f.store.getTask(peer.id).state).not.toBe('paused');
      }
    } finally {
      await f.close();
    }
  },
);
