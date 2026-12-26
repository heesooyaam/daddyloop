import Fastify from 'fastify';
import { registerDaddy } from '../src/server/daddy.js';
import { afterEach, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { git } from '../src/runtime/git.js';
import { join, resolve } from 'node:path';
import type { SessionInput } from '../src/runtime/agent.js';
import { redact } from '../src/core/security.js';
import { daddyFixture } from './daddy-fixture.js';
import { draftFingerprint } from '../src/core/broker.js';
import { DemoProvider } from '../src/providers/demo.js';
import { codexInputLimit, taskSession } from '../src/runtime/agent.js';
import { ProviderHttp } from '../src/providers/http.js';
import { GitHubRetryError } from '../src/providers/github-quota.js';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/core/engine.js';
import { Daddy } from '../src/core/daddy.js';
import { activityStatus } from '../src/core/task-activity.js';
import { taskCard } from '../src/integrations/telegram-tasks.js';
import { taskRequestKey } from '../src/integrations/telegram-reminders.js';
import {
  AppError,
  prRef,
  type AgentResult,
  type Job,
  type PullRequest,
  type Task,
} from '../src/core/types.js';
import {
  recoveryEvidence,
  repeatedReviewFindings,
  reviewTarget,
} from '../src/core/review-recovery.js';
import { buildContext } from '../src/runtime/context.js';
import { CodexRuntime } from '../src/modules/agents/codex/runtime.js';
import { CodexQuota, quotaWaitReason } from '../src/core/agent-quota.js';
import { Worker } from '../src/runtime/worker.js';
import { catalogue, healthy } from './planning-fixture.js';
import { GitHubQuotaError } from '../src/providers/github-quota.js';

afterEach(() => vi.restoreAllMocks());

function withCurrentArcDiff(provider: DemoProvider) {
  const getPR = provider.getPR.bind(provider);
  vi.spyOn(provider, 'getPR').mockImplementation(async (ref) => {
    const current = await getPR(ref);
    return { ...current, diffHead: current.head, revisionId: current.head };
  });
}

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
  if (native?.provider === 'arcadia') withCurrentArcDiff(remote);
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
  vi.spyOn(f.checkouts, 'assertReviewerReady').mockResolvedValue();
  const prepared = vi.spyOn(f.checkouts, 'prepare').mockImplementation(async (t, role) => {
    if (role === 'reviewer') t.reviewerWorktree = f.dir;
    else t.authorWorktree = f.dir;
    return f.dir;
  });
  const claimed = () => f.store.claim((j) => j.taskId === task.id)!;
  const finish = (job: Job) =>
    f.store.saveJob({ ...job, status: 'completed', finishedAt: new Date().toISOString() });
  const current = () => f.store.getTask(task.id);
  const review = async (
    key: string | string[] | undefined,
    text = '',
    waitForCI = false,
    status: 'completed' | 'incomplete' = 'completed',
  ) => {
    await f.engine.review(task.id);
    const t = current(),
      job = claimed();
    const evidence = await f.engine.refreshFindingEvidence(t, job);
    f.store.saveTask(t);
    f.store.saveJob(job);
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
      status,
      checkedHead: t.revision!.head,
      summary: text || 'Verified with the regression test',
      verifiedCommentIds: key
        ? []
        : evidence.flatMap((snapshot) => snapshot.comments.map((c) => c.id)),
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

const previousFixHint = 'Previous confirmed review fix';

async function workerPrompt(f: ReturnType<typeof daddyFixture>, groupId: string) {
  const calls = f.agentRuntime.run.mock.calls.length;
  f.agentRuntime.run.mockImplementationOnce(async ({ task }) => ({
    status: 'needs_input',
    checkedHead: task.revision!.head,
    summary: 'Worker reached',
    question: 'Which queue owns the correction?',
  }));
  await vi.waitFor(async () => {
    await f.worker.tick();
    await f.worker.waitForGroup(groupId);
    expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls + 1);
  });
  const input = f.agentRuntime.run.mock.calls[calls][0];
  expect(input.job.kind).toBe('fix');
  return taskSession(input).prompt;
}

it.each(['complete', 'first', 'second', 'both', 'different key', 'third'] as const)(
  'delivers the previous fix after partial findings are published (%s)',
  async (partial) => {
    const { f, task, group, current, review, fix } = await scenario({
      provider: 'github',
      authorId: 'owner',
      legacy: false,
    });
    try {
      let from = current().revision!.head;
      await review(
        'deliver',
        'Earlier published example',
        false,
        partial === 'first' || partial === 'both' ? 'incomplete' : 'completed',
      );
      const oldId = current().feedback!.comments[0].id;
      await fix('First correction');
      if (partial === 'third') {
        from = current().revision!.head;
        await review('deliver', 'Second published example');
        await fix('Second correction');
      }
      const to = current().revision!.head;
      await review(
        partial === 'different key' ? 'ordering' : 'deliver',
        'Current published example',
        false,
        ['second', 'both', 'different key', 'third'].includes(partial) ? 'incomplete' : 'completed',
      );
      expect(current().feedback?.status).toBe('published');
      const publication = f.store
        .events(task.id)
        .findLast((event) =>
          ['review.published', 'review.findings_published'].includes(event.type),
        );
      expect(publication?.type).toBe(
        ['second', 'both', 'different key', 'third'].includes(partial)
          ? 'review.findings_published'
          : 'review.published',
      );
      const prompt = await workerPrompt(f, group.id);
      expect(prompt).toContain('Current published example');
      expect(prompt).not.toContain('Earlier published example');
      expect(prompt).not.toContain(JSON.stringify(oldId));
      const pair = JSON.stringify({ criteria: ['deliver'], from, to });
      expect(prompt.split(previousFixHint)).toHaveLength(partial === 'different key' ? 1 : 2);
      if (partial !== 'different key') expect(prompt).toContain(pair);
      expect(
        f.store.events(task.id).filter((e) => e.type === 'review.architect_requested'),
      ).toHaveLength(0);
    } finally {
      await f.close();
    }
  },
);

it.each<{
  point: string;
  provider?: 'github' | 'gitlab' | 'arcadia';
  quota?: number;
  handoff?:
    | 'session after quota'
    | 'task before quota'
    | 'task after quota'
    | 'session then task'
    | 'task then worker'
    | 'task twice then session';
  question?: 'before' | 'after' | 'twice';
  pauseQuestion?: boolean;
  pause?: 'before' | 'waiting' | 'both' | 'none';
  pauseAgain?: boolean;
  reviewer?: 'before' | 'paused' | 'resumed';
  worker?: 'queued' | 'running';
  waitingProfile?: 'task' | 'slot' | 'twice';
  differentKey?: boolean;
  missing?:
    | 'confirmation'
    | 'fingerprint'
    | 'assignment'
    | 'quota link'
    | 'question link'
    | 'pause link'
    | 'profile link';
}>([
  { point: 'ordinary' },
  { point: 'PR delivery' },
  { point: 'PR delivery', missing: 'confirmation' },
  { point: 'PR delivery', reviewer: 'before' },
  { point: 'PR delivery', reviewer: 'paused' },
  { point: 'PR delivery', reviewer: 'resumed', differentKey: true },
  { point: 'review delivery' },
  { point: 'review delivery', reviewer: 'resumed' },
  { point: 'review delivery', reviewer: 'paused', missing: 'fingerprint' },
  { point: 'review delivery', missing: 'fingerprint' },
  { point: 'review delivery', pauseAgain: true },
  { point: 'saved' },
  { point: 'CI queued' },
  { point: 'CI queued', provider: 'gitlab' },
  { point: 'CI queued', provider: 'arcadia' },
  { point: 'CI queued', missing: 'assignment' },
  { point: 'CI queued', reviewer: 'paused' },
  { point: 'CI delivery', reviewer: 'resumed' },
  { point: 'CI queued', worker: 'queued' },
  { point: 'CI queued', worker: 'running' },
  { point: 'CI queued', worker: 'running', missing: 'assignment' },
  { point: 'CI queued', worker: 'running', quota: 1, pause: 'before' },
  { point: 'CI queued', quota: 1, pause: 'before' },
  { point: 'CI queued', quota: 2, pause: 'before' },
  { point: 'CI queued', quota: 2, pause: 'waiting' },
  { point: 'CI queued', quota: 2, pause: 'both' },
  { point: 'CI queued', quota: 2, pause: 'both', missing: 'quota link' },
  { point: 'CI queued', quota: 1, pause: 'none' },
  { point: 'CI delivery' },
  { point: 'CI saved' },
  ...(['github', 'gitlab', 'arcadia'] as const).flatMap((provider) =>
    (['CI direct', 'CI delivery', 'CI saved'] as const).flatMap((point) =>
      (
        [
          { quota: 1, handoff: 'session after quota' },
          { quota: 1, handoff: 'task before quota' },
          { quota: 1, handoff: 'task after quota' },
          { question: 'before' },
          { quota: 1, question: 'before' },
          { quota: 1, question: 'after' },
        ] as const
      ).map((handoff) => ({ point, provider, ...handoff })),
    ),
  ),
  { point: 'CI saved', quota: 1, handoff: 'session then task', provider: 'arcadia' },
  { point: 'CI delivery', quota: 1, handoff: 'task then worker' },
  { point: 'CI direct', quota: 2, handoff: 'task after quota' },
  { point: 'CI saved', quota: 1, handoff: 'task twice then session', provider: 'arcadia' },
  { point: 'CI direct', quota: 1, handoff: 'task after quota', missing: 'quota link' },
  { point: 'CI delivery', quota: 1, handoff: 'task after quota', missing: 'pause link' },
  { point: 'CI direct', question: 'before', pauseQuestion: true },
  { point: 'CI saved', quota: 1, handoff: 'task after quota', question: 'after' },
  { point: 'CI direct', quota: 1, question: 'twice', provider: 'gitlab' },
  { point: 'CI direct', question: 'before', missing: 'question link' },
  { point: 'CI direct', question: 'before', missing: 'assignment' },
  { point: 'CI direct', question: 'before', missing: 'confirmation' },
  { point: 'CI direct', question: 'before', differentKey: true },
  ...(['github', 'gitlab', 'arcadia'] as const).flatMap((provider) =>
    (['CI direct', 'CI delivery', 'CI saved'] as const).flatMap((point) => [
      { point, provider, question: 'before', waitingProfile: 'task' } as const,
      { point, provider, quota: 1, handoff: 'task after quota', waitingProfile: 'task' } as const,
    ]),
  ),
  { point: 'CI direct', question: 'before', waitingProfile: 'slot' },
  { point: 'CI direct', quota: 1, handoff: 'task after quota', waitingProfile: 'slot' },
  { point: 'CI delivery', question: 'before', pauseQuestion: true, waitingProfile: 'twice' },
  { point: 'CI saved', quota: 1, handoff: 'task twice then session', waitingProfile: 'twice' },
  { point: 'CI direct', question: 'before', waitingProfile: 'task', differentKey: true },
  {
    point: 'CI direct',
    quota: 1,
    handoff: 'task after quota',
    waitingProfile: 'task',
    differentKey: true,
  },
  { point: 'CI direct', question: 'before', waitingProfile: 'task', missing: 'profile link' },
  {
    point: 'CI direct',
    quota: 1,
    handoff: 'task after quota',
    waitingProfile: 'task',
    missing: 'profile link',
  },
])('delivers the previous fix after a session resume (%j)', async (variant) => {
  const {
    point,
    missing,
    quota = 0,
    worker: workerChange,
    reviewer: reviewerChange,
    handoff,
    question,
    pause = 'none',
  } = variant;
  const { f, task, group, peer, current, remote, review, fix } = await scenario({
    provider: variant.provider ?? 'github',
    draft: quota ? false : undefined,
    authorId: 'owner',
    legacy: false,
  });
  vi.useFakeTimers({ toFake: ['Date'] });
  if (quota)
    f.engine.codexQuota = new CodexQuota(f.store, {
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
  try {
    f.store.saveTask({ ...peer, state: 'paused' });
    const from = current().revision!.head;
    await review('deliver', 'Earlier published example');
    let to = 'e'.repeat(40);
    const ci = point.startsWith('CI');
    if (ci) {
      await fix('First correction');
      to = current().revision!.head;
      f.store.setSetting('demo-pr:147', { ...current().pr, checks: 'failing' });
      await f.engine.review(task.id);
      expect(current().ciRepairRevision?.head).toBe(to);
    }
    const head = ci ? '5'.repeat(40) : to;
    const original = f.store.activeJobs(task.id)[0];
    const commit = vi.spyOn(f.checkouts, 'commitFix').mockResolvedValue(head);
    const changeReviewer = async () => {
      const { daddy } = f.store.getGroup(group.id);
      await f.daddy.settings(group.id, {
        profiles: { daddy: { ...daddy, effort: daddy.effort === 'medium' ? 'high' : 'medium' } },
        forceDaddy: true,
      });
    };
    const resume = async () => {
      if (reviewerChange === 'before') await changeReviewer();
      await f.daddy.pause(group.id);
      if (reviewerChange === 'paused') await changeReviewer();
      const reopened = new Store(join(f.dir, 'state.sqlite'));
      try {
        new Engine(reopened, () => new DemoProvider(reopened)).recoverInterruptedJobs();
      } finally {
        reopened.close();
      }
      await f.daddy.resume(group.id);
      if (reviewerChange === 'resumed') await changeReviewer();
    };
    const tick = async () => {
      await f.worker.tick();
      await f.worker.waitForGroup(group.id);
    };
    let coordinatorCall = 0;
    const coordinate = async (
      ...actions: ('pause_task' | 'resume_task' | 'message_worker' | 'set_worker_model')[]
    ) => {
      f.daddy.chat(group.id, 'Continue the CI repair');
      const coordinator = f.store.daddyJobs(group.id).at(-1)!;
      for (const action of actions) {
        await f.daddy.call(
          coordinator,
          action,
          {
            taskId: task.id,
            ...(action === 'pause_task' && { reason: 'Pause this repair' }),
            ...(action === 'message_worker' && { instruction: 'Use queue A' }),
            ...(action === 'set_worker_model' && {
              profile: {
                engine: 'codex',
                model: 'gpt-5.6-sol',
                effort: current().agents?.worker.effort === 'medium' ? 'max' : 'medium',
              },
            }),
          },
          action + '-' + ++coordinatorCall,
          new AbortController().signal,
        );
        if (action === 'pause_task') {
          expect(current().state).toBe('paused');
          if (handoff === 'task twice then session') {
            const reopened = new Store(join(f.dir, 'state.sqlite'));
            try {
              new Engine(reopened, () => new DemoProvider(reopened)).recoverInterruptedJobs();
            } finally {
              reopened.close();
            }
          }
        }
      }
    };
    const changeWaitingProfile = async () => {
      if (variant.waitingProfile === 'slot') {
        await f.daddy.configureWorker(group.id, 1, {
          engine: 'codex',
          model: 'gpt-5.6-sol',
          effort: 'medium',
        });
      } else if (variant.waitingProfile) {
        const generation = current().generation;
        await coordinate('set_worker_model');
        expect(current().generation).toBe(generation + 1);
      }
    };
    const pauseTask = async () => {
      await coordinate('pause_task');
      await changeWaitingProfile();
      if (variant.waitingProfile === 'twice') await changeWaitingProfile();
      await coordinate('resume_task');
    };
    const askAndAnswer = async () => {
      f.agentRuntime.run.mockResolvedValueOnce({
        status: 'needs_input',
        checkedHead: to,
        question: 'Which queue owns the correction?',
        summary: 'Waiting for an answer',
      });
      await tick();
      expect(current()).toMatchObject({
        state: 'needs_input',
        reason: 'Which queue owns the correction?',
      });
      await changeWaitingProfile();
      if (variant.pauseQuestion) await resume();
      if (variant.waitingProfile === 'twice') await changeWaitingProfile();
      await coordinate('message_worker');
      expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix', input: 'Use queue A' }]);
      expect(commit).not.toHaveBeenCalled();
    };
    const changeWorker = async (force: boolean) => {
      const profile = { engine: 'codex', model: 'gpt-5.6-sol', effort: 'medium' } as const;
      expect(
        await f.daddy.configureWorker(group.id, 1, profile, {
          force,
          expectedTaskId: force ? task.id : undefined,
        }),
      ).toMatchObject({ restarted: force });
    };
    const replaceRunningWorker = async () => {
      f.agentRuntime.run.mockImplementationOnce(async ({ task: input }) => {
        await changeWorker(true);
        return { status: 'completed', checkedHead: input.revision!.head, summary: 'Cancelled' };
      });
      await tick();
      expect(commit).not.toHaveBeenCalled();
    };
    if (workerChange === 'queued') await changeWorker(false);
    if (workerChange === 'running') await replaceRunningWorker();
    if (point === 'CI queued' && (quota ? ['before', 'both'].includes(pause) : !workerChange)) {
      await resume();
    }
    if (question === 'before' || question === 'twice') await askAndAnswer();
    for (let failure = 0; failure < quota; failure++) {
      f.agentRuntime.run.mockRejectedValueOnce(
        new AppError(
          'incomplete_turn',
          'Codex turn failed: {"codexErrorInfo":"usageLimitExceeded"}',
        ),
      );
      await vi.waitFor(async () => {
        await tick();
        expect(f.agentRuntime.run).toHaveBeenCalledTimes(
          failure +
            1 +
            Number(workerChange === 'running') +
            Number(question === 'before' || question === 'twice'),
        );
        expect(current().state, current().reason).toBe('needs_input');
      });
      if (failure === 0 && ['waiting', 'both'].includes(pause)) await resume();
      if (handoff === 'task before quota') await coordinate('pause_task', 'resume_task');
      vi.setSystemTime(Date.now() + 65_000);
    }
    if (quota && (handoff || question)) {
      await vi.waitFor(async () => {
        await f.engine.recoverQuotaJob(task.id);
        expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix', status: 'queued' }]);
      });
      if (handoff === 'session then task') await resume();
      if (handoff && handoff !== 'session after quota' && handoff !== 'task before quota') {
        await pauseTask();
        if (handoff === 'task twice then session') {
          await pauseTask();
          await resume();
        }
      } else if (handoff === 'session after quota') await resume();
      if (handoff === 'task then worker') await replaceRunningWorker();
      if (question === 'after' || question === 'twice') await askAndAnswer();
    }
    const unavailable = () =>
      new GitHubRetryError(
        'github_read_unavailable',
        'Read failed (HTTP 503)',
        Date.now() + 60_000,
        false,
        503,
      );
    f.agentRuntime.run.mockImplementationOnce(async (input) => {
      expect(taskSession(input).prompt).not.toContain(previousFixHint);
      if (point === 'PR delivery' || point === 'CI delivery')
        vi.spyOn(remote, 'getPR').mockRejectedValueOnce(unavailable());
      if (point === 'review delivery')
        vi.spyOn(remote, 'getReview').mockRejectedValueOnce(unavailable());
      return {
        status: 'completed',
        checkedHead: input.task.revision!.head,
        summary: 'Save the correction',
      };
    });
    if (quota && !handoff && !question)
      await vi.waitFor(async () => {
        await tick();
        expect(current().state, current().reason).toBe('awaiting_push');
      });
    else await tick();
    if (point.endsWith('delivery')) {
      expect(commit).not.toHaveBeenCalled();
      const delivery = f.agentRuntime.run.mock.lastCall![0].job.id;
      expect(f.store.job(delivery)).toMatchObject({
        status: 'queued',
        deferredResult: { status: 'completed' },
      });
      await resume();
      if (variant.pauseAgain) await resume();
      vi.setSystemTime(Date.now() + 65_000);
      await tick();
    }
    expect(current().state, current().reason).toBe('awaiting_push');
    expect(commit).toHaveBeenCalledTimes(1);
    expect(f.agentRuntime.run).toHaveBeenCalledTimes(
      1 +
        quota +
        Number(workerChange === 'running' || handoff === 'task then worker') +
        (question === 'twice' ? 2 : Number(Boolean(question))),
    );
    const submit = vi.fn(async (_: Task, sha: string) => {
      f.store.setSetting('demo-pr:147', { ...current().pr, head: sha, checks: 'passing' });
    });
    if (point.endsWith('saved')) {
      vi.spyOn(remote, 'getPR').mockRejectedValueOnce(unavailable());
      await expect(f.engine.submitSavedFix(task.id, submit)).rejects.toMatchObject({
        code: 'github_read_unavailable',
      });
      expect(submit).not.toHaveBeenCalled();
      await resume();
    }
    await f.engine.submitSavedFix(task.id, submit);
    await f.engine.submitSavedFix(task.id, submit);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(current().revision?.head).toBe(head);
    const saves = f.store
      .events(task.id)
      .filter(
        (event) =>
          event.type === 'author.fixes_saved' && (event.data as { head: string }).head === head,
      );
    expect(saves).toHaveLength(1);
    const [save] = saves;
    expect(
      f.store
        .events(task.id)
        .filter(
          (event) =>
            event.type === 'author.fix_confirmed' &&
            (event.data as { receiptId: number }).receiptId === save.id,
        ),
    ).toHaveLength(1);
    await review(variant.differentKey ? 'ordering' : 'deliver', 'Current published example');
    // Drop one receipt at a time after the real workflow reaches the next fix.
    if (missing === 'confirmation')
      f.store.db
        .prepare(
          "DELETE FROM events WHERE task_id=? AND type='author.fix_confirmed' AND json_extract(data,'$.receiptId')=?",
        )
        .run(task.id, save.id);
    else if (missing === 'assignment')
      f.store.db
        .prepare("DELETE FROM events WHERE task_id=? AND run_id=? AND type='job.queued'")
        .run(task.id, original.id);
    else if (missing === 'fingerprint')
      f.store.db
        .prepare("UPDATE events SET data=json_set(data,'$.feedbackFingerprint','other') WHERE id=?")
        .run(save.id);
    else if (missing === 'quota link')
      f.store.db
        .prepare("DELETE FROM events WHERE task_id=? AND type='job.quota_resumed'")
        .run(task.id);
    else if (missing === 'question link')
      f.store.db
        .prepare(
          "UPDATE events SET data=json_set(data,'$.inputRunId','other') WHERE task_id=? AND type='task.state' AND json_extract(data,'$.inputRunId')=?",
        )
        .run(task.id, original.id);
    else if (missing === 'pause link')
      f.store.db
        .prepare(
          "DELETE FROM events WHERE task_id=? AND type='task.state' AND json_extract(data,'$.state')='fixing' AND json_extract(data,'$.previousState')='paused'",
        )
        .run(task.id);
    else if (missing === 'profile link')
      f.store.db
        .prepare("DELETE FROM events WHERE task_id=? AND type='agents.updated'")
        .run(task.id);
    const prompt = await workerPrompt(f, group.id);
    expect(prompt).toContain('Current published example');
    expect(prompt).not.toContain('Earlier published example');
    const expected = !missing && !variant.differentKey;
    expect(prompt.split(previousFixHint)).toHaveLength(expected ? 2 : 1);
    if (expected) expect(prompt).toContain(JSON.stringify({ criteria: ['deliver'], from, to }));
  } finally {
    vi.useRealTimers();
    await f.close();
  }
});

it.each(['first fix', 'repeated', 'different key', 'unconfirmed'] as const)(
  'gives the worker the previous confirmed diff for the repeated criterion (%s)',
  async (variant) => {
    const { f, task, group, current, review, fix } = await scenario();
    try {
      const before = current().revision!.head;
      await review('deliver', 'Earlier published counterexample');
      const oldId = current().feedback!.comments[0].id;
      if (variant !== 'first fix') {
        await fix('Earlier worker explanation');
        await review(
          variant === 'different key' ? 'ordering' : 'deliver',
          'Current counterexample',
        );
      }
      const after = current().revision!.head;
      if (variant === 'unconfirmed')
        f.store.db
          .prepare("DELETE FROM events WHERE task_id=? AND type='author.fix_confirmed'")
          .run(task.id);

      const [queued] = f.store.activeJobs(task.id);
      expect(queued.kind).toBe('fix');
      f.agentRuntime.run.mockImplementationOnce(async ({ task: delivered }) => ({
        status: 'needs_input',
        question: 'Which consumer should receive the correction?',
        summary: 'Worker reached',
        checkedHead: delivered.revision!.head,
      }));
      await f.worker.tick();
      await f.worker.waitForGroup(group.id);
      expect(f.agentRuntime.run).toHaveBeenCalledTimes(1);
      const { prompt, job, task: delivered } = f.agentRuntime.run.mock.calls[0][0];
      expect(job.kind).toBe('fix');
      expect(prompt).toContain(
        variant === 'first fix' ? 'Earlier published counterexample' : 'Current counterexample',
      );
      expect(buildContext(f.store, delivered, job)).toBe(prompt);
      if (variant === 'repeated') {
        expect(prompt).toContain(previousFixHint);
        expect(prompt).toContain(
          JSON.stringify({ criteria: ['deliver'], from: before, to: after }),
        );
        expect(prompt).not.toContain('Earlier published counterexample');
        expect(prompt).not.toContain(JSON.stringify(oldId));
        expect(prompt).not.toContain('Earlier worker explanation');
        expect(prompt).toContain(
          'Continue with the current published feedback if local history is unavailable.',
        );
        const reopened = new Store(join(f.dir, 'state.sqlite'));
        try {
          expect(buildContext(reopened, reopened.getTask(task.id), job)).toBe(prompt);
        } finally {
          reopened.close();
        }
        for (const otherJob of [
          { ...job, taskId: 'other-task' },
          { ...job, generation: job.generation - 1 },
        ])
          expect(buildContext(f.store, delivered, otherJob)).not.toContain(previousFixHint);
        for (const other of [
          { ...delivered, pr: { ...delivered.pr!, targetBranch: 'other-target' } },
          { ...delivered, ciRepairRevision: delivered.revision },
          { ...delivered, fixingMergeConflict: true },
        ])
          expect(buildContext(f.store, other, job)).not.toContain(previousFixHint);
        const room = codexInputLimit - prompt.length - 2;
        const exact = buildContext(f.store, delivered, job, ['x'.repeat(room)]);
        expect(exact).toContain(previousFixHint);
        expect(exact.length).toBe(codexInputLimit);
        const instruction = 'x'.repeat(room + 1);
        const tight = buildContext(f.store, delivered, job, [instruction]);
        expect(tight).not.toContain(previousFixHint);
        expect(tight).toContain('Current counterexample');
        expect(tight.endsWith(instruction)).toBe(true);
        expect(tight.length).toBeLessThanOrEqual(codexInputLimit);
      } else expect(prompt).not.toContain(previousFixHint);
      expect(current().reason).toBe('Which consumer should receive the correction?');
      expect(
        f.store.events(task.id).filter((event) => event.type === 'review.architect_requested'),
      ).toHaveLength(0);
    } finally {
      await f.close();
    }
  },
);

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
      expect(input.prompt).not.toContain(previousFixHint);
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
    const [worker] = f.store.activeJobs(task.id);
    const handoff = buildContext(f.store, current(), worker);
    expect(handoff).toContain(summary);
    expect(handoff).toContain('"repeatedReviewCriteria"');
    expect(handoff).not.toContain(previousFixHint);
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

const quotaAdmissionCases = [
  { stage: 'plan', target: 'same', pause: 'session' },
  { stage: 'plan', target: 'before', pause: 'session' },
  { stage: 'plan', target: 'before', pause: 'task' },
  { stage: 'plan', target: 'after', pause: 'session' },
  { stage: 'plan', target: 'edited', pause: 'session' },
  { stage: 'fix', target: 'before', pause: 'session' },
  { stage: 'fix', target: 'after', pause: 'session' },
] as const;

it.each(quotaAdmissionCases)(
  'replays the admitted quota step ($stage, target=$target, pause=$pause)',
  async ({ stage, target, pause }) => {
    const { f, group, remote, task, peer, current, reachArchitect, review } = await scenario({
      provider: 'github',
      draft: true,
      authorId: 'owner',
      legacy: false,
    });
    let restarted: ReturnType<typeof daddyFixture> | undefined;
    let closed = false;
    const settings = (prompt: string) => ({
      instructions: { daddy: { prompt }, worker: { prompt } },
    });
    try {
      f.store.saveTask({ ...peer, state: 'paused' });
      await f.daddy.settings(group.id, settings('Instructions for this step'));
      if (stage === 'plan') await reachArchitect();
      else await review('deliver', 'The final consumer still lost the text');

      const ref = prRef(current());
      const pin = current().revision!;
      const advanced = 'e'.repeat(40);
      const ancestry = async (_ref: unknown, from: string, to: string) =>
        from === pin.base && to === advanced;
      Object.assign(remote, { targetAdvanced: ancestry });
      const advance = async () =>
        f.store.setSetting('demo-pr:147', {
          ...(await remote.getPR(ref)),
          base: advanced,
          start: advanced,
        });
      if (target === 'before' || target === 'edited') await advance();
      await f.daddy.pause(group.id);
      await f.daddy.settings(group.id, settings('Instructions for later jobs'));
      await f.daddy.resume(group.id);
      const [assigned] = f.store.activeJobs(task.id);
      expect(assigned.kind).toBe(stage);

      const regressionGuidance =
        stage === 'plan' ? 'find every reachable source' : 'extend that table to other sources';
      const denied = new CodexRuntime({
        executable: process.execPath,
        args: [resolve('tests/fixtures/fake-codex.mjs'), 'usage-limit'],
        timeoutMs: 5000,
      });
      f.agentRuntime.run.mockImplementationOnce((input) => {
        const { instructions } = taskSession(input);
        expect(instructions).toContain('Instructions for this step');
        expect(instructions).toContain(regressionGuidance);
        return denied.run({ ...input, tools: [] });
      });
      await f.worker.tick();
      await f.worker.waitForGroup(group.id);
      expect(f.store.job(assigned.id)).toMatchObject({
        status: 'failed',
        errorCode: 'agent_quota_exhausted',
      });
      if (target === 'after') await advance();
      if (target === 'edited') await remote.updateSummary(ref, current().review!, 'Owner edit');
      if (pause === 'task') await f.engine.action(task.id, 'pause');
      await f.close(true);
      closed = true;

      let provider: DemoProvider;
      const next = (restarted = daddyFixture(true, 1, f.dir, () => provider));
      provider = Object.assign(new DemoProvider(next.store), { targetAdvanced: ancestry });
      const getReview = provider.getReview.bind(provider);
      vi.spyOn(provider, 'getReview').mockImplementation(async (...args) => ({
        ...(await getReview(...args)),
        authorId: 'owner',
      }));
      next.engine.codexQuota = new CodexQuota(next.store, {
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
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 65_000);
      next.engine.recoverInterruptedJobs();
      if (pause === 'task') await next.engine.action(task.id, 'resume');
      vi.spyOn(next.checkouts, 'prepare').mockResolvedValue(f.dir);
      const saved = 'f'.repeat(40);
      const commit = vi.spyOn(next.checkouts, 'commitFix').mockResolvedValue(saved);
      const received = vi.fn();
      next.agentRuntime.run.mockImplementationOnce(async (input) => {
        received(input.job.kind, input.job.input, taskSession(input).instructions);
        return {
          status: 'completed',
          checkedHead: pin.head,
          summary: 'Exercise the final consumer',
        };
      });
      const expectStale = target === 'after' || target === 'edited';
      await vi.waitFor(async () => {
        await next.worker.tick();
        await next.worker.waitForGroup(group.id);
        const live = next.store.getTask(task.id);
        if (expectStale) expect(live.reason).toContain('changed while waiting');
        else
          expect(
            next.store
              .jobs(task.id)
              .some(
                (j) =>
                  j.firstAttemptId === (assigned.firstAttemptId ?? assigned.id) &&
                  j.status === 'completed',
              ),
            live.reason,
          ).toBe(true);
      });
      expect(next.store.job(assigned.id)?.status).toBe('failed');
      expect(next.store.events(task.id).filter((e) => e.type === 'job.quota_resumed')).toHaveLength(
        expectStale ? 0 : 1,
      );
      expect(received).toHaveBeenCalledTimes(expectStale ? 0 : 1);
      if (expectStale) {
        expect(commit).not.toHaveBeenCalled();
      } else {
        expect(received).toHaveBeenCalledWith(
          stage,
          assigned.input,
          expect.stringContaining(
            pause === 'task' ? 'Instructions for later jobs' : 'Instructions for this step',
          ),
        );
        expect(received.mock.lastCall?.[2]).toContain(regressionGuidance);
        if (stage === 'plan') {
          expect(next.store.getTask(task.id).reviewRecovery?.plan).toBe(
            'Exercise the final consumer',
          );
          expect(next.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix' }]);
        } else {
          expect(commit).toHaveBeenCalledOnce();
          const push = vi.fn(async (_task: Task, head: string) => {
            next.store.setSetting('demo-pr:147', { ...(await provider.getPR(ref)), head });
          });
          await next.engine.submitSavedFix(task.id, push);
          await next.engine.submitSavedFix(task.id, push);
          expect(push).toHaveBeenCalledOnce();
          const reviewHead = vi.fn();
          next.agentRuntime.run.mockImplementationOnce(async (input) => {
            reviewHead(input.job.kind, input.task.revision?.head);
            return {
              status: 'completed',
              checkedHead: saved,
              summary: 'Independent check',
              verifiedCommentIds: input.task.feedback?.comments.map((comment) => comment.id),
            };
          });
          await next.worker.tick();
          await next.worker.waitForGroup(group.id);
          expect(reviewHead).toHaveBeenCalledExactlyOnceWith('review', saved);
        }
      }
    } finally {
      vi.useRealTimers();
      if (restarted) await restarted.close();
      else if (!closed) await f.close();
    }
  },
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
      const keepInstructions = provider === 'github' && draft && quotaFailure && change === 'none';
      const initialInstructions = 'Instructions for the interrupted turn';
      const setInstructions = (prompt: string) =>
        f.daddy.settings(group.id, { instructions: { daddy: { prompt }, worker: { prompt } } });
      if (keepInstructions) await setInstructions(initialInstructions);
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
      if (keepInstructions) {
        await f.daddy.pause(group.id);
        await setInstructions('Instructions for future turns');
        await f.daddy.resume(group.id);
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
          f.agentRuntime.run.mockImplementationOnce((input) => {
            if (keepInstructions)
              expect(taskSession(input).instructions).toContain(initialInstructions);
            return denied.run({ ...input, tools: [] });
          });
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
      if (provider === 'arcadia') withCurrentArcDiff(providerOnRestart);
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
        if (keepInstructions) {
          expect(taskSession(input).instructions).toContain(initialInstructions);
          expect(taskSession(input).instructions).not.toContain('Instructions for future turns');
        }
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
                  (job.id === assigned.id ||
                    job.firstAttemptId === (assigned.firstAttemptId ?? assigned.id)),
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
      const instructions = 'x'.repeat(codexInputLimit - firstHandoff.length + 100);
      const tightHandoff = buildContext(f.store, current(), worker, [instructions]);
      expect(tightHandoff.length).toBeLessThanOrEqual(codexInputLimit);
      expect(tightHandoff.endsWith(instructions)).toBe(true);
      expect(tightHandoff).not.toContain('"repeatedReviewCriteria"');
      expect(tightHandoff).toContain(summary);
      expect(tightHandoff).toContain(JSON.stringify(earlier.feedback!.comments[0].body));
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
      // Older writers could commit the acceptance receipt before completing the job.
      for (const status of ['cancelled', 'failed'] as const) {
        f.store.saveJob({ ...planner, status });
        expect(buildContext(f.store, current(), next)).toContain(summary);
      }
      const other = current();
      other.reviewRecovery!.criteria = ['other'];
      expect(buildContext(f.store, other, next)).not.toContain(summary);
      const changeReceipt = f.store.db.prepare(
        "UPDATE events SET data=json_set(data,'$.reviewId',?,'$.fingerprint',?) WHERE task_id=? AND run_id=? AND type='review.architect_planned'",
      );
      const { reviewId, fingerprint } = earlier.reviewRecovery!;
      changeReceipt.run('a different publication', fingerprint, task.id, planner.id);
      expect(buildContext(f.store, current(), next)).not.toContain(summary);
      changeReceipt.run(reviewId, 'edited', task.id, planner.id);
      expect(buildContext(f.store, current(), next)).not.toContain(summary);
      f.store.db
        .prepare(
          "DELETE FROM events WHERE task_id=? AND run_id=? AND type='review.architect_planned'",
        )
        .run(task.id, planner.id);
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

it.each(['first', 'second', 'unconfirmed', 'moved target'] as const)(
  'keeps the worker commit in the architect history when another push includes it (%s)',
  async (position) => {
    const { f, task, remote, claimed, finish, current, review, fix } = await scenario({
      provider: 'github',
      authorId: 'owner',
      legacy: false,
    });
    const saved = 'c'.repeat(40);
    const included = 'd'.repeat(40);
    const ref = prRef(task);
    const additionalPush = async () => {
      const job = claimed();
      const before = current();
      const feedback = await remote.getReview(ref, before.review!);
      expect(await f.engine.admitReviewWork(job, feedback, before.pr!)).toBe(true);
      await f.engine.completeJob(
        job,
        { status: 'completed', checkedHead: before.revision!.head, summary: 'Worker fix' },
        async () => saved,
      );
      finish(job);
      await f.engine.submitSavedFix(task.id, async (_, head) => {
        f.store.setSetting('demo-pr:147', { ...before.pr, head, checks: 'pending' });
      });
      await f.engine.review(task.id);
      expect(current()).toMatchObject({
        state: 'awaiting_review_checks',
        revision: { head: saved },
      });
      Object.assign(remote, {
        targetAdvanced: async (_ref: unknown, from: string, to: string) =>
          from === saved && to === included,
      });
      f.store.setSetting('demo-pr:147', { ...before.pr, head: included });
      await f.engine.reconcile(task.id);
      expect(f.store.events(task.id).some((e) => e.type === 'author.confirmed_fix_included')).toBe(
        true,
      );
      if (position === 'unconfirmed')
        f.store.db
          .prepare("DELETE FROM events WHERE task_id=? AND type='author.confirmed_fix_included'")
          .run(task.id);
      if (position === 'moved target')
        f.store.event(task.id, 'revision.changed', {
          revision: current().revision,
          target: 'elsewhere',
        });
    };
    try {
      const firstBase = current().revision!.head;
      await review('deliver', 'First failure');
      if (position === 'first') await additionalPush();
      else await fix('First correction');
      const secondBase = current().revision!.head;
      await review('deliver', 'Second failure');
      expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix' }]);
      if (position === 'first') {
        const prompt = buildContext(f.store, current(), f.store.activeJobs(task.id)[0]);
        expect(prompt).toContain(previousFixHint);
        expect(prompt).toContain(
          JSON.stringify({ criteria: ['deliver'], from: firstBase, to: saved }),
        );
      }
      if (position === 'first') await fix('Second correction');
      else await additionalPush();
      await review('deliver', 'Still failing');
      if (position === 'unconfirmed' || position === 'moved target') {
        expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix' }]);
        expect(buildContext(f.store, current(), f.store.activeJobs(task.id)[0])).not.toContain(
          previousFixHint,
        );
        return;
      }
      expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'plan' }]);
      const pinned = current();
      const evidence = recoveryEvidence(f.store, pinned, pinned.reviewRecovery!);
      expect(evidence.fixes.map((attempt) => attempt.to)).toEqual(
        position === 'first' ? [saved, pinned.revision!.head] : [secondBase, saved],
      );
      expect(evidence.current.revision.head).toBe(pinned.revision!.head);
      expect(evidence.fixes[1].from).toBe(secondBase);
    } finally {
      await f.close();
    }
  },
);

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
    const before = current().revision!.head;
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
    const checkHint = (prompt: string) => {
      if (['latest', 'between', 'only one fix'].includes(sequence)) {
        expect(prompt).toContain(previousFixHint);
        expect(prompt).toContain(JSON.stringify({ criteria: ['one'], from: before, to: first }));
      } else expect(prompt).not.toContain(previousFixHint);
    };
    if (sequence !== 'only one fix') {
      await review('one', 'Second failure');
      checkHint(buildContext(f.store, current(), f.store.activeJobs(task.id)[0]));
      await fix('Second correction');
    }
    const second = current().revision!.head;
    if (sequence === 'latest') await ci('3'.repeat(40));
    await review('one', 'Still failing');
    if (sequence === 'only one fix')
      checkHint(buildContext(f.store, current(), f.store.activeJobs(task.id)[0]));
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
          const read = DemoProvider.prototype.getReview;
          const spy = vi.spyOn(DemoProvider.prototype, 'getReview');
          spy.mockImplementationOnce(async function (this: DemoProvider, ref, handle) {
            spy.mockRestore();
            const snapshot = await read.call(this, ref, handle);
            await this.advance(ref);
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
      f.store.saveTask({ ...current(), ref: { ...prRef(current()), provider: 'github' } });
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
        if (
          change === 'moved during feedback read' ||
          change === 'moved while admission read was unavailable'
        ) {
          const broker = f.engine.broker;
          const readFeedback = broker.readCurrentReview.bind(broker);
          vi.spyOn(broker, 'readCurrentReview').mockImplementationOnce(async (...args) => {
            const snapshot = await readFeedback(...args);
            if (change === 'moved during feedback read') advance();
            else getPR.mockRejectedValueOnce(new GitHubQuotaError(Date.now() + 60_000));
            return snapshot;
          });
        }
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
    const incomplete = claimed();
    await f.engine.completeJob(incomplete, {
      status: 'incomplete',
      summary: 'A tentative strategy',
      checkedHead: t.revision!.head,
    });
    expect(current().state).toBe('needs_input');
    expect(f.store.events(task.id).some((e) => e.type === 'review.architect_planned')).toBe(false);
    f.store.saveJob({ ...incomplete, status: 'completed' });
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

const questionRecoveryCases = ['author', 'reviewer'].flatMap((role) => {
  const prefix =
    'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read';
  const base = `${prefix} ${role} chat interrupted after proof twice ordinary resume with intervening question coordinator retry`;
  return [
    ...[
      'unchanged',
      'before',
      'during',
      'after',
      'twice during',
      'during without evidence',
      'saved stale request during',
      'saved stale request during without evidence',
      'legacy idle',
      'legacy during',
      'legacy twice during',
      'legacy during without evidence',
    ].map((order) => `${base} task pause question profile ${order} without verification`),
    ...['one', 'two'].flatMap((count) =>
      ['single', 'multiline', 'quoted single', 'quoted multiline'].map(
        (layout) =>
          `${base} legacy restart${count === 'two' ? ' twice' : ''} redacted codex rollback ${layout} without verification`,
      ),
    ),
    ...[
      'profile before',
      'legacy profile after',
      'legacy profile between',
      'current first',
      'first cut after save',
      'first cut after state',
      'first cut before save',
      'recovered between',
      'legacy profile after without event',
    ].map(
      (order) =>
        `${base} legacy restart twice redacted codex rollback history ${order} without verification`,
    ),
    ...['one', 'two'].flatMap((count) =>
      ['single', 'multiline', 'quoted single', 'quoted multiline'].map(
        (layout) =>
          `${base} legacy restart${count === 'two' ? ' twice' : ''} redacted codex rollback ${layout} main question without verification`,
      ),
    ),
    ...[
      ['none', 'one'],
      ['completed chat', 'one'],
      ['cancelled chat', 'one'],
      ['completed chat', 'two'],
      ['cancelled chat', 'two'],
      ['task pause before', 'one'],
      ['session pause before', 'one'],
      ['task pause after', 'one'],
      ['session pause after', 'one'],
      ['profile without restart', 'zero'],
      ['profile with restart', 'one'],
      ['profile then task pause', 'one'],
    ].map(
      ([order, count]) =>
        `${base} legacy restart${count === 'two' ? ' twice' : ''} redacted codex rollback single main question continuity ${order} without verification`,
    ),
    ...['current question', 'main question'].flatMap((source) =>
      [
        'no chats unmodified',
        'no chats profile before',
        'no chats profile after',
        'same chat profile before',
        'other chat profile after',
        'same chat profile after',
        'mixed chats profile before',
        'mixed chats profile after',
        'mixed chats profile after replaced question',
      ].map(
        (order) =>
          `${base} legacy restart redacted codex rollback single ${source} question owner ${order} without verification`,
      ),
    ),
    ...['before save', 'after save', 'after state'].map(
      (cut) =>
        `${base} legacy restart twice redacted codex rollback single cut ${cut} without verification`,
    ),
  ];
});

it.each([
  'confirmed merge',
  'legacy merge',
  'mixed repair',
  'merges only',
  'another PR',
  'another target',
  'external commit',
  'unconfirmed merge',
  'review count only',
  'conflict at third publication',
  'queued legacy conflict',
  'queued legacy conflict with stale feedback',
  'queued legacy conflict with count only',
  'saved legacy merge with lost push response',
  'saved legacy merge paused before push',
  'conflict with base advancing at publication',
  'third review already queued as legacy conflict',
  'queued legacy conflict reprepared on a newer base',
  'legacy pure merge after a no-op fix',
  'paused legacy merge confirmed before upgrade',
  'legacy confirmation with undocumented generation change',
  'accepted conflict plan with edited feedback',
  'accepted conflict plan edited during preparation',
  'queued legacy checkpoint conflict',
  'queued legacy conflict reprepared before upgrade',
  'legacy confirmation paused after push',
  'legacy confirmation with session pause',
  'legacy confirmation during resume',
  'legacy timeout confirmed during resume',
  'legacy timeout confirmed after resume',
  'legacy timeout with session pause confirmed during resume',
  'legacy timeout with session pause confirmed after resume',
  'legacy timeout with session pause and unrelated reason',
  'legacy recheck restored from session pause',
  'modern recheck restored from session pause',
  'markerless partial review already saved before upgrade',
  'edited partial finding with target advance clearing conflict',
  'edited partial finding with target advance retaining conflict',
  'edited partial finding with target advance retaining conflict from checkpoint',
  'edited partial finding before preparation clearing conflict',
  'edited partial finding before preparation retaining conflict',
  'legacy queued partial recheck after publication',
  'legacy queued partial recheck with advanced base',
  'legacy queued partial recheck with unrelated base',
  'legacy queued partial recheck with unrelated base and edited finding',
  'modern queued partial recheck with unrelated base and edited finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct remembered ID',
  'modern queued partial recheck with unrelated base and legacy publication with direct native URL and copied marker',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary without snapshot missing B row confirming earlier ID with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary without snapshot lost publish event at first admission confirming earlier ID with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary with withdrawn draft beside B missing removal completion with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary through saved wrong admission lost publish event missing creation row with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary through saved wrong admission lost publish event missing publish events with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary through saved wrong admission old selectionVerified with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with unique markerless legacy admission native summary without snapshot missing A start with verification',
  'modern queued partial recheck with unrelated base and legacy publication with unique markerless legacy admission native summary without snapshot missing A completion with verification',
  'modern queued partial recheck with unrelated base and legacy publication with unique markerless legacy admission native summary without snapshot missing A events with verification',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary without snapshot missing A events with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read author chat interrupted after proof once ordinary resume without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read author chat interrupted after proof twice ordinary resume without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read reviewer chat interrupted after proof once ordinary resume without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read reviewer chat interrupted after proof twice ordinary resume without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read reviewer chat interrupted after proof twice task pause explicit retry without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read reviewer chat interrupted after proof twice session pause explicit retry without verification',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps native removed extra draft with changed visible text',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps two missing findings native removed extra draft with changed visible text',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary without snapshot lost publish event at first admission foreign same SHA confirming earlier ID with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary without snapshot lost publish event at first admission ambiguous identity stale publication with send events with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary without snapshot lost publish event at first admission ambiguous identity stale publication without send events with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary without snapshot lost publish event at first admission refused before adding A confirming earlier ID with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary without snapshot lost publish event at first admission refused after adding A confirming earlier ID with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary without snapshot lost publish event at first admission with refused unrelated draft confirming earlier ID with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary without snapshot lost publish event at first admission with refused unrelated draft without refusal event confirming earlier ID with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary without snapshot lost publish event at first admission foreign different SHA confirming earlier ID with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary through saved wrong admission lost publish event foreign same SHA with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary through saved wrong admission lost publish event foreign different SHA with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary through saved wrong admission lost publish event missing publish row with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary through saved wrong admission lost publish event missing publish row and events with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary through saved wrong admission lost publish event missing publish row and events after refused A with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary without snapshot missing B row and native B disappears with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary with withdrawn draft beside B missing both removal events without snapshot missing B row and native B disappears with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary without snapshot missing B row and native B disappears changed summary with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct remembered ID unrelated review 503',
  'modern queued partial recheck with unrelated base and legacy publication with direct remembered ID after admission unrelated review 503',
  'modern queued partial recheck with unrelated base and legacy publication with direct remembered ID conflicting cached URL confirming earlier ID with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct remembered ID conflicting cached URL legacy publicationEvidence confirming earlier ID with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with proven current snapshot and unrelated original summary confirming earlier ID with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with proven current snapshot and unrelated changed summary confirming earlier ID with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct native URL unrelated review 503',
  'modern queued partial recheck with unrelated base and legacy publication with direct native URL after admission unrelated review 503',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary with withdrawn draft beside B missing both removal events with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary with withdrawn draft beside B missing both removal events deferred with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary with withdrawn draft beside B missing both removal events rejected with another finding',
  ...questionRecoveryCases,
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read author chat interrupted after proof twice ordinary resume with intervening question without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read author chat interrupted after proof twice ordinary resume with intervening question coordinator retry without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read author chat interrupted after proof twice ordinary resume with intervening question coordinator retry task pause without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read author chat interrupted after proof twice ordinary resume with intervening question coordinator retry session pause without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read author chat interrupted after proof twice ordinary resume with intervening question coordinator retry legacy restart without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read author chat interrupted after proof twice ordinary resume with intervening question coordinator retry legacy restart twice without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read author chat interrupted after proof twice ordinary resume with intervening question coordinator retry legacy restart redacted without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read author chat interrupted after proof twice ordinary resume with intervening question coordinator retry redacted without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read reviewer chat interrupted after proof twice ordinary resume with intervening question coordinator retry task pause without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read reviewer chat interrupted after proof twice ordinary resume with intervening question coordinator retry legacy restart twice redacted without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read author chat interrupted after proof twice ordinary resume with intervening question legacy restart without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read author chat interrupted after proof twice ordinary resume with intervening question task pause without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read author chat interrupted after proof twice ordinary resume with intervening question session pause without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read reviewer chat interrupted after proof twice ordinary resume with intervening question legacy restart without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read reviewer chat interrupted after proof twice ordinary resume with intervening question task pause without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read reviewer chat interrupted after proof twice ordinary resume with intervening question session pause without verification',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps native removed extra draft with two changed visible texts',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps native removed extra draft missing edit result with two changed visible texts',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps native removed extra draft missing edit result with ambiguous edition with two changed visible texts',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps native removed extra draft matching old editions with two changed visible texts',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps native removed extra draft with ambiguous edition with two changed visible texts',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps two missing findings native removed extra draft with two changed visible texts',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps two missing findings native removed extra draft missing edit result with two changed visible texts',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps two missing findings native removed extra draft missing edit result with ambiguous edition with two changed visible texts',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps two missing findings native removed extra draft matching old editions with two changed visible texts',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps two missing findings native removed extra draft with ambiguous edition with two changed visible texts',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker at size 18 lost publish event at first admission with one visible findings',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker at size 18 lost publish event at first admission missing one add with edit with one visible findings',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker at size 18 lost publish event at first admission missing two add with edits with one visible findings',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker at size 18 lost publish event at first admission with two visible findings',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary through saved wrong admission lost publish event with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker wrong handle after 503 repeated backwards time lost publish event retry event missing',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker wrong handle after 503 repeated backwards time lost publish event retry event present',
  'modern queued partial recheck with unrelated base and legacy publication with unique markerless legacy admission native summary without snapshot with verification',
  'modern queued partial recheck with unrelated base and legacy publication with unique markerless legacy first 503 equal time then reclaimed before restart with verification',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary with withdrawn draft beside B with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary without snapshot missing B operation events with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary without snapshot B disappears during read with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker after admission start claim restart',
  'modern queued partial recheck with unrelated base and legacy publication with direct remembered ID after admission start claim restart',
  'modern queued partial recheck with unrelated base and legacy publication with direct native URL after admission start claim restart',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read author chat interrupted after proof twice without verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read reviewer chat interrupted after proof twice without verification',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps native removed extra draft',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps native removed extra draft before publish baseline restart',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps native removed extra draft after lost publish response restart',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps two missing findings native removed extra draft',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps two missing findings native removed extra draft with mismatched fingerprint',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary without snapshot confirming earlier ID with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with original summary without snapshot with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with unique markerless legacy admission with verification',
  'modern queued partial recheck with unrelated base and legacy publication with unique markerless legacy first 503 equal time with verification',
  'modern queued partial recheck with unrelated base and legacy publication with unique markerless legacy first 503 distinct time with verification',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read reviewer chat interrupted after proof',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read reviewer chat interrupted after proof without verification',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps two missing findings',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps two missing findings with mismatched fingerprint',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker wrong handle after 503 repeated backwards time retry event present',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker wrong handle after 503 repeated backwards time retry event missing',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker before claim restart',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker after claim restart',
  'modern queued partial recheck with unrelated base and legacy publication with direct remembered ID before claim restart',
  'modern queued partial recheck with unrelated base and legacy publication with direct remembered ID after claim restart',
  'modern queued partial recheck with unrelated base and legacy publication with direct native URL before claim restart',
  'modern queued partial recheck with unrelated base and legacy publication with direct native URL after claim restart',
  'legacy queued partial recheck with unrelated base and legacy publication with direct marker with withdrawn draft in cache',
  'legacy queued partial recheck with unrelated base and legacy publication with direct marker with withdrawn draft outside cache',
  'legacy queued partial recheck with unrelated base and legacy publication with direct marker before early CI task pause queued reviewer',
  'legacy queued partial recheck with unrelated base and legacy publication with direct native URL before early CI task pause queued reviewer',
  'legacy queued partial recheck with unrelated base and legacy publication with direct remembered ID before early CI task pause queued reviewer',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with withdrawn draft in cache',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with withdrawn draft outside cache',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker before early CI task pause queued reviewer',
  'modern queued partial recheck with unrelated base and legacy publication with direct native URL before early CI task pause queued reviewer',
  'modern queued partial recheck with unrelated base and legacy publication with direct remembered ID before early CI task pause queued reviewer',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker missing only creation',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary through saved wrong admission with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary through first admission with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker wrong handle after 503 repeated equal time retry event present',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker wrong handle after 503 repeated equal time retry event missing',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker wrong handle after 503 repeated distinct time retry event present',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker wrong handle after 503 repeated distinct time retry event missing',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read profile inside task pause',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read profile before task pause',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read legacy profile after proof',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read author chat interrupted after proof',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint running reviewer task pause',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint running reviewer session pause',
  'modern queued partial recheck with unrelated base and legacy publication at size 11 with overlapping edition crossed writes and responses missing edit start',
  'modern queued partial recheck with unrelated base and legacy publication at size 100 with overlapping edition crossed writes and responses missing edit start',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition crossed writes and responses missing edit start',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 12 overlaps',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition 13 overlaps with mismatched fingerprint',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary confirming earlier ID with another finding',
  'legacy queued partial recheck with unrelated base and legacy publication with direct marker wrong handle after 503',
  'legacy queued partial recheck with unrelated base and legacy publication with direct marker with copied summary with another finding',
  'legacy queued partial recheck with unrelated base and legacy publication with direct marker with original summary with another finding',
  'legacy queued partial recheck with unrelated base and legacy publication with direct marker missing publication and creation',
  'legacy queued partial recheck with unrelated base and legacy publication with direct marker wrong handle after 503 missing retry event',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with copied summary with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker with original summary with another finding',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker missing publication and creation',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker wrong handle after 503 missing retry event',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker during feedback read 503',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker after early 503 session pause',
  'modern queued partial recheck with unrelated base and legacy publication with direct native URL during feedback read 503',
  'modern queued partial recheck with unrelated base and legacy publication with direct native URL after early 503 session pause',
  'modern queued partial recheck with unrelated base and legacy publication with direct remembered ID during feedback read 503',
  'modern queued partial recheck with unrelated base and legacy publication with direct remembered ID after early 503 session pause',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read task pause after proof',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read profile change after proof',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read session pauses after proof',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint restart before admission',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint restart after admission',
  'modern queued partial recheck with unrelated base and legacy publication at size 11 with overlapping edition crossed writes and responses',
  'modern queued partial recheck with unrelated base and legacy publication at size 100 with overlapping edition crossed writes and responses',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition crossed writes and responses',
  'edited partial finding with unchanged base after local merge and child with second transfer at newer checkpoint preserved files before creation ordinary after recheck old active copy collision untracked from checkpoint',
  'edited partial finding with unchanged base after local merge and child with second transfer at newer checkpoint preserved files before creation ordinary after recheck old active copy collision ignored from checkpoint',
  'legacy queued partial recheck with unrelated base and legacy publication with direct marker before early CI repeated poll queued reviewer',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker before early CI repeated poll queued reviewer',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker after early 503',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker missing publication after early 503',
  'legacy queued partial recheck with unrelated base and legacy publication with direct native URL before early CI repeated poll queued reviewer',
  'modern queued partial recheck with unrelated base and legacy publication with direct native URL before early CI repeated poll queued reviewer',
  'modern queued partial recheck with unrelated base and legacy publication with direct native URL after early 503',
  'modern queued partial recheck with unrelated base and legacy publication with direct native URL missing publication after early 503',
  'legacy queued partial recheck with unrelated base and legacy publication with direct remembered ID before early CI repeated poll queued reviewer',
  'modern queued partial recheck with unrelated base and legacy publication with direct remembered ID before early CI repeated poll queued reviewer',
  'modern queued partial recheck with unrelated base and legacy publication with direct remembered ID after early 503',
  'modern queued partial recheck with unrelated base and legacy publication with direct remembered ID missing publication after early 503',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker after admitted 503',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read pause after proof',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pause before proof',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker missing publication',
  'modern queued partial recheck with unrelated base and legacy publication at size 11 with overlapping edition mixed ordering',
  'modern queued partial recheck with unrelated base and legacy publication at size 100 with overlapping edition mixed ordering',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition mixed ordering',
  'modern queued partial recheck with unrelated base and legacy publication at size 11 with overlapping edition matching write ordering',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition matching response ordering',
  'edited partial finding with unchanged base after local merge and child with second transfer at newer checkpoint preserved files before creation ordinary after recheck old active copy dirty from checkpoint',
  'edited partial finding with unchanged base after local merge and child with second transfer at newer checkpoint preserved files before creation ordinary after recheck old active copy from checkpoint',
  'legacy queued partial recheck with unrelated base and legacy publication with direct marker before early CI twice queued reviewer',
  'legacy queued partial recheck with unrelated base and legacy publication with direct native URL before early CI twice queued reviewer',
  'legacy queued partial recheck with unrelated base and legacy publication with direct remembered ID before early CI twice queued reviewer',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker before early CI twice queued reviewer',
  'modern queued partial recheck with unrelated base and legacy publication with direct native URL before early CI twice queued reviewer',
  'modern queued partial recheck with unrelated base and legacy publication with direct remembered ID before early CI twice queued reviewer',
  'legacy queued partial recheck with unrelated base and legacy publication with direct marker before early CI',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker before early CI',
  'modern queued partial recheck with unrelated base and legacy publication with direct native URL before early CI',
  'modern queued partial recheck with unrelated base and legacy publication with direct marker before early CI queued reviewer',
  'modern queued partial recheck with unrelated base and legacy publication with exact fresh fingerprint',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint',
  'modern queued partial recheck with unrelated base and legacy publication at size 11 with overlapping edition delayed response',
  'modern queued partial recheck with unrelated base and legacy publication at size 11 with overlapping edition missing completion',
  'modern queued partial recheck with unrelated base and legacy publication at size 11 with overlapping edition later missing completion',
  'modern queued partial recheck with unrelated base and legacy publication at size 100 with overlapping edition delayed response',
  'modern queued partial recheck with unrelated base and legacy publication at size 100 with overlapping edition missing completion',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition delayed response',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition missing completion',
  'modern queued partial recheck with unrelated base and legacy publication with exact cached fingerprint pending CI during read',
  'modern queued partial recheck with unrelated base and legacy publication with fresh summary and recorded operations',
  'modern queued partial recheck with unrelated base and legacy publication with direct remembered ID missing publication',
  'modern queued partial recheck with unrelated base and legacy publication with direct native URL missing publication',
  'modern queued partial recheck with unrelated base and legacy publication with wrong handle after 503',
  'modern queued partial recheck with unrelated base and legacy publication at size 11 with overlapping edition',
  'modern queued partial recheck with unrelated base and legacy publication at size 100 with overlapping edition',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with overlapping edition',
  'edited partial finding with unchanged base after local merge and child with second transfer at newer checkpoint preserved files before creation ordinary after recheck from checkpoint',
  'edited partial finding with unchanged base after local merge and child with second transfer at newer checkpoint preserved files after creation ordinary after recheck from checkpoint',
  'edited partial finding with unchanged base after local merge and child with second transfer at newer checkpoint preserved files before creation from checkpoint',
  'edited partial finding with unchanged base after local merge and child with second transfer at newer checkpoint preserved files after creation from checkpoint',
  'legacy checkpoint carried with profile change during author chat after repeated provider read with pause after 503 from checkpoint',
  'legacy checkpoint carried with profile change during reviewer chat after repeated provider read with pause after 503 from checkpoint',
  'legacy checkpoint carried with profile change during author chat after repeated provider read with pause before 503 from checkpoint',
  'legacy checkpoint carried with profile change during reviewer chat after repeated provider read with pause before 503 with generation receipt from checkpoint',
  'legacy checkpoint carried with profile change during author chat after repeated provider read with pause after 503 without replaces from checkpoint',
  'edited partial finding with unchanged base after local merge and child with second transfer at newer checkpoint before move from checkpoint',
  'edited partial finding with unchanged base after local merge and child with second transfer at newer checkpoint after move from checkpoint',
  'edited partial finding with unchanged base after local merge and child with second transfer at newer checkpoint after creation from checkpoint',
  'modern queued partial recheck with unrelated base and legacy publication with unique markerless full review',
  'modern queued partial recheck with unrelated base and legacy publication with unique markerless partial review',
  'legacy queued partial recheck with unrelated base and legacy publication with wrong handle after CI',
  'modern queued partial recheck with unrelated base and legacy publication with wrong handle after CI',
  'modern queued partial recheck with unrelated base and legacy publication with only draft after CI',
  'modern queued partial recheck with unrelated base and legacy publication with only draft after CI and original summary',
  'modern queued partial recheck with unrelated base and legacy publication with only draft after CI with stored snapshot',
  'modern queued partial recheck with unrelated base and legacy publication at size 11 with restored edition',
  'modern queued partial recheck with unrelated base and legacy publication at size 101 with restored edition',
  'legacy checkpoint carried with profile change during author chat after repeated provider read from checkpoint',
  'legacy checkpoint carried with profile change during reviewer chat after repeated provider read from checkpoint',
  'legacy checkpoint carried with profile change during author chat after repeated provider read with generation receipt from checkpoint',
  'legacy checkpoint carried with profile change during author chat after repeated provider read without replaces from checkpoint',
  'edited partial finding with unchanged base after local merge and child with second transfer from checkpoint',
  'edited partial finding with unchanged base after local merge and child before second transfer from checkpoint',
  'modern queued partial recheck with unrelated base and legacy publication with ambiguous identity',
  'modern queued partial recheck with unrelated base and legacy publication with ambiguous identity with stored snapshot',
  'modern queued partial recheck with unrelated base and legacy publication with ambiguous identity with saved marker',
  'modern queued partial recheck with unrelated base and legacy publication with stale draft during CI',
  'modern queued partial recheck with unrelated base and legacy publication with stale text during CI',
  'modern queued partial recheck with unrelated base and legacy publication with fresh text after CI',
  'modern queued partial recheck with unrelated base and legacy publication at size 11',
  'modern queued partial recheck with unrelated base and legacy publication at size 100',
  'modern queued partial recheck with unrelated base and legacy publication at size 101',
  'modern queued partial recheck with unrelated base and legacy publication at size 11 with mismatched fingerprint',
  'legacy checkpoint carried with profile change before fix from checkpoint',
  'legacy checkpoint carried with profile change during fix from checkpoint',
  'legacy checkpoint carried with profile change during author chat from checkpoint',
  'legacy checkpoint carried with profile change during reviewer chat from checkpoint',
  'legacy checkpoint carried with profile change during fix without replaces from checkpoint',
  'legacy checkpoint carried with profile change during author chat without replaces from checkpoint',
  'legacy checkpoint carried with profile change during author chat with generation receipt from checkpoint',
  'edited partial finding with unchanged base after local merge and child from checkpoint',
  'edited partial finding with unchanged base after local merge and child after creating replacement from checkpoint',
  'edited partial finding with unchanged base after local merge and child after archiving from checkpoint',
  'edited partial finding with unchanged base after local merge and child auto merge disabled from checkpoint',
  'edited partial finding with unchanged base after local merge and child with wrong parent from checkpoint',
  'legacy queued partial recheck with unrelated base and legacy publication with removed draft without completion',
  'modern queued partial recheck with unrelated base and legacy publication with removed draft without completion',
  'modern queued partial recheck with unrelated base and legacy publication with removed draft with completion',
  'legacy queued partial recheck with unrelated base and legacy publication with restored text',
  'modern queued partial recheck with unrelated base and legacy publication with restored text',
  'modern queued partial recheck with unrelated base and legacy publication with restored text and edited receipt',
  'legacy queued partial recheck with unrelated base and legacy publication with null removal',
  'modern queued partial recheck with unrelated base and legacy publication with null removal',
  'legacy queued partial recheck with unrelated base and legacy publication with missing completion',
  'modern queued partial recheck with unrelated base and legacy publication with missing completion',
  'modern queued partial recheck with unrelated base and legacy publication with removal receipt',
  'legacy checkpoint carried after repeated provider read from checkpoint',
  'legacy checkpoint carried after repeated provider read without the original queue from checkpoint',
  'legacy checkpoint carried with session pause before stale failure after repeated provider read from checkpoint',
  'legacy checkpoint carried with session pause after stale failure after timeout missing link and original queue from checkpoint',
  'legacy checkpoint carried retaining conflict after local merge and child from checkpoint',
  'legacy checkpoint carried retaining conflict after local merge and child with preparation record from checkpoint',
  'legacy checkpoint carried retaining conflict with missing base after local merge and child from checkpoint',
  'legacy checkpoint carried retaining conflict after local merge from checkpoint',
  'legacy queued partial recheck with unrelated base and deleted finding before legacy reconcile',
  'modern queued partial recheck with unrelated base and deleted finding before legacy reconcile',
  'modern queued partial recheck with unrelated base and deleted finding before legacy reconcile with verification',
  'modern queued partial recheck with unrelated base and deleted finding before legacy reconcile without handle',
  'modern queued partial recheck with unrelated base and deleted finding before legacy reconcile with another finding',
  'legacy checkpoint carried clearing conflict with checkpoint merge before restart from checkpoint',
  'legacy checkpoint carried clearing conflict with checkpoint merge without restart from checkpoint',
  'legacy checkpoint carried clearing conflict after local merge and child from checkpoint',
  'legacy checkpoint carried clearing conflict without any pins from checkpoint',
  'legacy checkpoint carried clearing conflict without any pins after local merge and child from checkpoint',
  'legacy checkpoint carried with session pause after stale failure after timeout from checkpoint',
  'legacy checkpoint carried with session pause after stale failure after timeout missing link from checkpoint',
  'legacy queued partial recheck with unrelated base and deleted finding before reconcile',
  'modern queued partial recheck with unrelated base and deleted finding before reconcile',
  'legacy queued partial recheck with unrelated base and deleted finding after reconcile',
  'modern queued partial recheck with unrelated base and deleted finding after reconcile',
  'modern queued partial recheck with unrelated base and advancing before final read',
  'modern queued partial recheck with unrelated base and advancing during final read',
  'modern queued partial recheck with unrelated base and changed head during final read',
  'modern queued partial recheck with unrelated base and changed target during final read',
  'legacy checkpoint carried with session pause before stale failure after timeout from checkpoint',
  'legacy checkpoint carried with task pause before stale failure after timeout from checkpoint',
  'legacy checkpoint carried with session pause before stale failure after timeout missing link from checkpoint',
  'legacy checkpoint carried with task pause before stale failure after timeout missing link from checkpoint',
  'legacy checkpoint carried with session pause before stale failure after timeout between pauses from checkpoint',
  'legacy checkpoint carried clearing conflict with missing base after local merge and child from checkpoint',
  'edited partial finding with unchanged base interrupted after local merge from checkpoint',
  'edited partial finding with unchanged base interrupted during open merge from checkpoint',
  'legacy queued partial recheck with unrelated base and edited finding after legacy reconcile',
  'modern queued partial recheck with unrelated base and edited finding after legacy reconcile',
  'legacy queued partial recheck with unrelated base and unavailable review',
  'modern queued partial recheck with unrelated base and unavailable review',
  'modern queued partial recheck with unrelated base and available review',
  'modern queued partial recheck with unrelated base and pending CI during admission',
  'modern queued partial recheck with unrelated base and pending CI before admission',
  'legacy checkpoint carried with session pause before stale failure from checkpoint',
  'legacy checkpoint carried with task pause before stale failure from checkpoint',
  'legacy checkpoint carried with missing task pause before stale failure from checkpoint',
  'legacy checkpoint carried clearing conflict with missing base from checkpoint',
  'legacy checkpoint carried clearing conflict with missing base after local merge from checkpoint',
  'edited partial finding with unchanged base and old recheck open merge from checkpoint',
  'edited partial finding with unchanged base and old recheck auto merge disabled from checkpoint',
  'edited partial finding with unchanged base after local merge from checkpoint',
  'edited partial finding with unchanged base after local merge and auto merge disabled from checkpoint',
  'legacy queued partial recheck with unrelated base and edited finding after reconcile',
  'modern queued partial recheck with unrelated base and edited finding after reconcile',
  'legacy checkpoint carried with session pause after stale failure from checkpoint',
  'edited partial finding with unchanged base and auto merge kept on from checkpoint',
  'edited partial finding with unchanged base and auto merge disabled from checkpoint',
  'legacy checkpoint carried clearing conflict from checkpoint',
  'legacy checkpoint carried clearing conflict after local merge from checkpoint',
  'legacy checkpoint carried clearing conflict with broken history after local merge from checkpoint',
  'legacy checkpoint carried clearing conflict with foreign parent from checkpoint',
  'modern queued partial recheck with unrelated base',
  'legacy queued partial recheck after target branch changes',
  'modern queued partial recheck after target branch changes',
  'legacy checkpoint carried before target advance retaining conflict from checkpoint',
  'legacy checkpoint carried before target advance clearing conflict from checkpoint',
  'legacy checkpoint carried before target advance with foreign parent from checkpoint',
  'legacy checkpoint carried before target advance with broken history from checkpoint',
  'legacy checkpoint carried before target advance with local commit from checkpoint',
  'edited partial finding with unchanged base and auto merge disabled',
  'edited partial finding with unchanged base and auto merge kept on',
  'legacy queued partial recheck with queued user message',
  'legacy queued partial recheck with externally moved head',
  'modern queued partial recheck with advanced base',
  'legacy queued partial recheck with frozen instructions',
  'modern queued partial recheck with frozen instructions',
  'edited partial finding with target advance clearing conflict without recorded obsolete merge',
  'edited partial finding with target advance retaining conflict without recorded obsolete merge',
  'edited partial finding with target advance clearing conflict after local merge commit',
  'edited partial finding with target advance retaining conflict after local merge commit',
  'edited partial finding with target advance retaining conflict before a second advance',
  'edited partial finding with target advance clearing conflict with premerge edits',
  'edited partial finding with target advance retaining conflict with premerge edits',
  'legacy third full review without summary marker',
  'third full publication without summary marker',
  'third full publication without summary marker edited before saving',
  'legacy timeout with unrelated reason',
  'accepted conflict recheck after target advance',
  'legacy recheck with failed CI on a replaced head',
  'partial finding edited before preparation',
  'partial summary marker removed before finding edit during preparation',
  'draft while reading final review',
  'head changes while reading final review',
  'queued legacy conflict reprepared after session pause',
  'queued modern conflict reprepared after session pause',
  'feedback recheck publishes partial findings',
  'new head with failed CI after feedback recheck',
  'partial review unchanged before conflict fix',
  'partial review edited during preparation',
  'draft before preparing accepted conflict',
  'draft during preparing accepted conflict',
  'auto-merge disabled before preparing accepted conflict',
  'auto-merge disabled during preparing accepted conflict',
  'target moves before the conflict plan starts',
  ...['before', 'during'].flatMap((when) =>
    ['', ' after restart'].map((restart) => `new conflict ${when} the architect runs${restart}`),
  ),
  ...[
    'new conflict before the architect runs',
    'new conflict during the architect runs',
    'conflict at third publication',
    'conflict with base advancing at publication',
  ].flatMap((order) =>
    ['before', 'after'].map((boundary) => `${order} / restart ${boundary} plan commit`),
  ),
  'new conflict during the architect runs / restart with deferred plan',
  ...[
    'new conflict during the architect runs',
    'conflict at third publication',
    'conflict with base advancing at publication',
  ].map((order) => `${order} / restart after queued fix base advances`),
  'conflict at third publication / restart with deferred plan and queued fix base advance',
  'conflict with base advancing at publication / restart after queued fix base advances with edited review',
  ...[
    'read 503',
    'ancestry 503',
    'worker stop',
    'session pause',
    'unknown mergeability',
    'task pause',
    'started task pause',
  ].map((event) => `conflict at third publication / queued fix base advances after ${event}`),
  'conflict with base advancing at publication / queued fix base advances after session pause',
  'conflict with base advancing at publication / quota stops the architect',
  'conflict at third publication / queued fix base advances after session pause / clean before quota',
  'conflict with base advancing at publication / queued fix base advances after read 503 with edited review',
  ...[
    ['new conflict during the architect runs', 'session pause', 'clean'],
    ['conflict at third publication', 'task pause', 'clean'],
    ['conflict with base advancing at publication', 'task pause', 'unknown then conflict'],
    ['new conflict before the architect runs', 'task pause', 'unknown then clean'],
    ['conflict at third publication', 'session pause', 'clean then conflict'],
    ['new conflict during the architect runs', 'session pause', 'conflict then clean'],
    ['conflict with base advancing at publication', 'task pause', 'clean with edited summary'],
    ['conflict at third publication', 'stop in ancestry', 'conflict'],
    ['new conflict before the architect runs', 'restart in read', 'clean'],
    ['conflict with base advancing at publication', 'restart in ancestry', 'conflict'],
    ['new conflict during the architect runs', 'session pause', 'clean with answer'],
    ['conflict at third publication', 'task pause', 'clean with poll'],
    [
      'new conflict before the architect runs',
      'task pause',
      'clean with answer after another poll',
    ],
    ['conflict with base advancing at publication', 'session pause', 'clean with edited answer'],
    [
      'new conflict during the architect runs',
      'session pause',
      'clean with withdrawn feedback after answer',
    ],
    ['new conflict during the architect runs', 'resource pause', 'conflict'],
    ['conflict at third publication', 'resource pause', 'clean'],
    ['conflict with base advancing at publication', 'started resource pause', 'conflict'],
  ].map(
    ([order, event, outcome]) => `${order} / queued fix base advances after ${event} / ${outcome}`,
  ),
  ...[
    ['session pause', 'before snapshot', 'resume before advance'],
    ['task pause', 'after snapshot', 'resume after advance'],
    ['session pause', 'after snapshot', 'resume before advance'],
    ['task pause', 'after snapshot', 'poll after 503'],
    ['session pause', 'after snapshot', 'publication edited after resume'],
    ['task pause', 'working', 'explicit task pause'],
    ['session pause', 'working', 'worker stop'],
    ['session pause', 'working', 'resource recovery'],
    ['session pause', 'before snapshot', 'resume before advance', 'old add'],
    ['session pause', 'after snapshot', 'resume on same base', 'old add'],
    ['task pause', 'after snapshot', 'poll after 503', 'old summary'],
    ['session pause', 'after snapshot', 'resume on same base', 'confirmed add'],
    ['session pause', 'after snapshot', 'resume on same base', 'current add'],
    ['session pause', 'after snapshot', 'publication edited after resume', 'old add'],
    ['session pause', 'working', 'resource recovery', 'old add'],
    ['session pause', 'before snapshot', 'resume on same base', 'old edit'],
    ['session pause', 'after snapshot', 'resume on same base', 'old edit and add'],
    ['session pause', 'working', 'worker stop', 'second external edit landed'],
    ['session pause', 'working', 'explicit task pause', 'old remove'],
    ['session pause', 'working', 'resource recovery', 'old partial add'],
    ['task pause', 'after snapshot', 'poll after 503', 'old poll publication'],
    ['session pause', 'after snapshot', 'resume on same base', 'old retry publication'],
  ].map(
    ([event, stage, recovery, write]) =>
      `new conflict during the architect runs / queued fix base advances after ${event} / clean / restart admitted fix ${stage} / ${recovery}` +
      (write ? ' / review write ' + write : ''),
  ),
])('counts corrections from the same confirmed PR history (#201) — %s', async (variant) => {
  const [order, interruption, advancedOutcome, stopStage, recoveryEntry, writeCase] =
    variant.split(' / ');
  const reviewWrite = writeCase?.slice('review write '.length);
  const conflictCleared =
    advancedOutcome === 'unknown then clean' ||
    (advancedOutcome?.startsWith('clean') && advancedOutcome !== 'clean then conflict');
  const answerAfterPoll = advancedOutcome === 'clean with answer after another poll';
  const withdrawnAfterAnswer = advancedOutcome === 'clean with withdrawn feedback after answer';
  const afterQuestion =
    answerAfterPoll ||
    withdrawnAfterAnswer ||
    ['clean with answer', 'clean with edited answer'].includes(advancedOutcome);
  const pollDuringFix = advancedOutcome === 'clean with poll' || answerAfterPoll;
  const conflictReturns = advancedOutcome === 'clean then conflict';
  const conflictClearsLate = advancedOutcome === 'conflict then clean';
  const ordinaryFix = conflictCleared || conflictClearsLate;
  const unknownOnResume = advancedOutcome?.startsWith('unknown then ');
  const editedAfterConversion = advancedOutcome === 'clean with edited summary';
  variant = order;
  const f = daddyFixture(true);
  let restoreReviewRead: (() => void) | undefined;
  try {
    const source = join(f.dir, 'source');
    const remotePath = join(f.dir, 'remote.git');
    mkdirSync(source);
    const command = (...args: string[]) => git(args, source);
    await command('init', '-b', 'main');
    await command('config', 'user.name', 'Test');
    await command('config', 'user.email', 'test@localhost');
    writeFileSync(join(source, 'feature'), 'original\n');
    await command('add', 'feature');
    await command('commit', '-m', 'original');
    const base = await command('rev-parse', 'HEAD');
    await command('branch', 'feature');
    writeFileSync(join(source, 'feature'), 'upstream\n');
    await command('commit', '-am', 'target change');
    const advanced = await command('rev-parse', 'HEAD');
    await command('clone', '--bare', source, remotePath);

    const ref = {
      provider: 'github',
      host: 'github.com',
      repo: 'test/repo',
      number: 201,
      url: 'https://github.com/test/repo/pull/201',
    };
    const cloneUrl = 'ssh://git@github.com/test/repo.git';
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const provider = new DemoProvider(f.store);
    const localProvider = (store: Store) =>
      Object.assign(new DemoProvider(store), {
        targetAdvanced: async (_ref: unknown, from: string, to: string) =>
          command('merge-base', '--is-ancestor', from, to).then(
            () => true,
            () => false,
          ),
      });
    vi.spyOn(f.engine, 'provider').mockImplementation(() => localProvider(f.store));
    let pr: PullRequest = {
      ...(await provider.getPR(ref)),
      head: base,
      base,
      start: base,
      branch: 'feature',
      cloneUrl,
      draft: false,
      mergeable: true,
    };
    const update = (patch: Partial<PullRequest>) => {
      pr = { ...pr, ...patch };
      f.store.setSetting('demo-pr:' + ref.number, pr);
    };
    update({});
    const advanceCleanTarget = async (label: string) => {
      writeFileSync(join(source, 'README'), label + '\n');
      await command('add', 'README');
      await command('commit', '-m', label);
      const nextBase = await command('rev-parse', 'HEAD');
      update({ base: nextBase, start: nextBase });
    };
    const task = await f.engine.create({
      ref,
      repoPath: source,
      groupId: group.id,
      requirements: 'Preserve the feature',
    });
    await f.daddy.settings(group.id, { autoMerge: true });
    const current = () => f.store.getTask(task.id);
    const runWorkerTurn = async () => {
      await f.worker.tick();
      await f.worker.waitForGroup(group.id);
    };
    const setReviewOwner = async () => {
      const t = current();
      const handle = { ...t.review!, authorId: 'owner' };
      f.store.saveTask({ ...t, review: handle });
      f.store.setSetting('demo-review:' + handle.id, {
        ...(await provider.getReview(ref, handle)),
        authorId: 'owner',
      });
    };
    const withdrawnDrafts = new Map<
      string,
      NonNullable<ReturnType<typeof current>['feedback']>['comments'][number]
    >();
    const failedWrites = vi.fn(async () => new Response('Upstream error', { status: 502 }));
    const reviewHttp = new ProviderHttp('https://review.test', {}, failedWrites);
    const operationRows = (store: Store) =>
      store.db
        .prepare("SELECT * FROM operations WHERE task_id=? AND status='pending' ORDER BY id")
        .all(task.id);
    const review = async (finding?: string, afterPublish?: () => void, incomplete = false) => {
      await f.engine.review(task.id);
      if (
        reviewWrite &&
        finding ===
          (reviewWrite.startsWith('current')
            ? 'third failure'
            : reviewWrite.startsWith('second')
              ? 'second failure'
              : 'first failure')
      ) {
        await setReviewOwner();
        const publishRetry = reviewWrite.endsWith('publication');
        const submitReview = DemoProvider.prototype.publish;
        const publish = publishRetry
          ? vi.spyOn(DemoProvider.prototype, 'publish').mockImplementationOnce(async function (
              this: DemoProvider,
              ...args
            ) {
              await submitReview.call(this, ...args);
              await reviewHttp.request('POST', '/reviews/first/events');
            })
          : undefined;
        f.agentRuntime.run.mockImplementationOnce(async ({ job }) => {
          const broker = f.engine.broker;
          const addFinding = (body: string, key = 'criterion') =>
            broker.call(job, 'add_comment', { key, body, path: 'feature', line: 1 });
          const edit = reviewWrite.includes('edit');
          const remove = reviewWrite.endsWith('remove');
          if (reviewWrite.endsWith('summary')) {
            vi.spyOn(DemoProvider.prototype, 'updateSummary').mockImplementationOnce(async () => {
              await reviewHttp.request('PATCH', '/reviews/first');
            });
            await expect(
              broker.call(job, 'set_summary', { body: 'Early summary' }),
            ).rejects.toMatchObject({
              code: 'provider_502',
            });
            await broker.call(job, 'set_summary', { body: finding });
          } else {
            await broker.call(job, 'set_summary', { body: finding });
          }
          if (reviewWrite.endsWith('add')) {
            const add = DemoProvider.prototype.createComment;
            vi.spyOn(DemoProvider.prototype, 'createComment').mockImplementationOnce(
              async function (this: DemoProvider, ...args) {
                if (reviewWrite.endsWith('confirmed add')) await add.call(this, ...args);
                await reviewHttp.request('POST', '/reviews/comments');
                throw new Error('Expected HTTP 502');
              },
            );
            const absent = { key: 'absent', body: 'Earlier finding', path: 'feature', line: 1 };
            await expect(broker.call(job, 'add_comment', absent)).rejects.toMatchObject({
              code: 'provider_502',
            });
            if (reviewWrite.endsWith('confirmed add')) {
              const added = (await broker.call(job, 'add_comment', absent)) as { id: string };
              await broker.call(job, 'remove_comment', {
                id: added.id,
                outcome: 'withdrawn',
                reason: 'Already covered by the criterion',
              });
            }
          }
          if (edit) {
            const note = (await addFinding('Earlier finding')) as { id: string };
            const updateComment = DemoProvider.prototype.updateComment;
            vi.spyOn(DemoProvider.prototype, 'updateComment').mockImplementationOnce(
              async function (this: DemoProvider, ...args) {
                if (reviewWrite.endsWith('landed')) await updateComment.call(this, ...args);
                await reviewHttp.request('PATCH', '/reviews/comments');
                throw new Error('Expected HTTP 502');
              },
            );
            await expect(
              broker.call(job, 'edit_comment', { id: note.id, body: 'Intermediate wording' }),
            ).rejects.toMatchObject({ code: 'provider_502' });
            await broker.call(job, 'edit_comment', { id: note.id, body: finding });
          } else if (remove) {
            const note = (await addFinding('Earlier finding', 'duplicate')) as { id: string };
            vi.spyOn(DemoProvider.prototype, 'deleteComment').mockImplementationOnce(async () => {
              await reviewHttp.request('DELETE', '/reviews/comments');
            });
            const deletion = { id: note.id, outcome: 'withdrawn', reason: 'Duplicate finding' };
            await expect(broker.call(job, 'remove_comment', deletion)).rejects.toMatchObject({
              code: 'provider_502',
            });
            await broker.call(job, 'remove_comment', {
              ...deletion,
              reason: 'Covered by criterion',
            });
          }
          if (!edit) await addFinding(finding);
          return {
            status: reviewWrite.includes('partial') ? 'incomplete' : 'completed',
            checkedHead: pr.head,
            summary: 'Review with findings',
          };
        });
        await runWorkerTurn();
        const finished = current();
        if (finished.snapshot?.status !== 'published') {
          expect(finished.state, finished.reason).toBe('awaiting_publication');
          if (reviewWrite.includes('external')) {
            await submitReview.call(provider, ref, finished.review!);
            await f.engine.reconcile(task.id);
          } else {
            await f.engine.publish(task.id);
          }
        }
        if (publishRetry) {
          expect(current().state).toBe('awaiting_publication');
          const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 32_000);
          try {
            if (reviewWrite.includes('poll publication')) await f.engine.reconcile(task.id);
            else await f.engine.publish(task.id);
          } finally {
            clock.mockRestore();
          }
          expect(publish).toHaveBeenCalledOnce();
          expect(
            f.store.db
              .prepare('SELECT status FROM operations WHERE id=?')
              .get(finished.review!.marker + ':publish'),
          ).toMatchObject({ status: 'done' });
          publish?.mockRestore();
        }
        expect(current().snapshot?.status).toBe('published');
        expect(current().snapshot?.comments).toEqual([
          expect.objectContaining({ body: expect.stringContaining(finding) }),
        ]);
        if (reviewWrite.includes('partial'))
          expect(
            f.store.events(task.id).some((event) => event.type === 'review.findings_published'),
          ).toBe(true);
        expect(operationRows(f.store)).toHaveLength(
          /confirmed add|retry publication|poll publication/.test(reviewWrite)
            ? 0
            : reviewWrite.endsWith('and add')
              ? 2
              : 1,
        );
        return;
      }
      const job = f.store.claim()!;
      expect(job.kind).toBe('review');
      const started = current();
      await f.engine.refreshFindingEvidence(started, job);
      f.store.saveTask(started);
      f.store.saveJob(job);
      if (finding === 'second failure' && ['confirmed merge', 'mixed repair'].includes(variant)) {
        expect(buildContext(f.store, current(), job)).toContain(
          '"correctionReport": "merge resolution"',
        );
      }
      if (incomplete) await setReviewOwner();
      await f.engine.broker.call(job, 'set_summary', { body: finding ?? 'Clean review' });
      if (finding)
        await f.engine.broker.call(job, 'add_comment', {
          key: 'criterion',
          body: finding,
          path: 'feature',
          line: 1,
        });
      if (finding && variant.includes('with withdrawn draft')) {
        const draft = (await f.engine.broker.call(job, 'add_comment', {
          key: 'withdrawn-draft',
          body: 'Withdrawn before publication',
        })) as NonNullable<ReturnType<typeof current>['feedback']>['comments'][number];
        withdrawnDrafts.set(current().review!.id, draft);
        await f.engine.broker.call(job, 'remove_comment', {
          id: draft.id,
          outcome: variant.includes('events deferred')
            ? 'deferred'
            : variant.includes('events rejected')
              ? 'rejected'
              : 'withdrawn',
          reason: 'Draft only',
        });
      }
      await f.engine.completeJob(job, {
        status: incomplete ? 'incomplete' : 'completed',
        checkedHead: pr.head,
        summary: incomplete ? 'Independent check incomplete' : 'Full review',
        verifiedCommentIds: finding ? [] : Object.values(job.reviewFindingIds ?? {}).flat(),
      });
      f.store.saveJob({ ...job, status: 'completed' });
      if (markerlessFull && finding === 'third failure') {
        // The owner changed the draft before submission. The publication receipt
        // must pin that text so later polls and the conflict worker see the same review.
        const key = 'demo-review:' + current().review!.id;
        const draft = f.store.setting<NonNullable<ReturnType<typeof current>['snapshot']>>(key)!;
        f.store.setSetting(key, { ...draft, body: 'Plain external summary' });
      }
      if (afterPublish) {
        const publish = f.engine.broker.publish.bind(f.engine.broker);
        vi.spyOn(f.engine.broker, 'publish').mockImplementationOnce(async (pinned) => {
          const snapshot = await publish(pinned);
          afterPublish();
          return f.store.setting<typeof snapshot>('demo-review:' + pinned.review!.id) ?? snapshot;
        });
      }
      await f.engine.publish(task.id);
    };
    const undocumented = variant === 'legacy confirmation with undocumented generation change';
    const timedOut = variant.startsWith('legacy timeout ');
    const unrelatedTimeout = timedOut && variant.endsWith('unrelated reason');
    const sessionPauseAfterTimeout = variant.startsWith('legacy timeout with session pause ');
    const confirmedOnResume =
      variant === 'legacy confirmation during resume' ||
      (timedOut && variant.endsWith('during resume')) ||
      unrelatedTimeout;
    const pausedAfterSend =
      variant === 'legacy confirmation paused after push' || confirmedOnResume || timedOut;
    const sessionPause = variant === 'legacy confirmation with session pause';
    const confirmedBeforeUpgrade =
      variant === 'paused legacy merge confirmed before upgrade' ||
      undocumented ||
      pausedAfterSend ||
      sessionPause;
    const savedLegacy = variant.startsWith('saved legacy merge') || confirmedBeforeUpgrade;
    const fix = async (value: string, delayed = false, feedback?: string) => {
      const poller =
        value === 'third fix' && pollDuringFix
          ? new Worker(f.engine, f.checkouts, f.agentRuntime, f.agentRuntime, healthy, 0)
          : undefined;
      const savedCount = f.store
        .events(task.id)
        .filter((e) => e.type === 'author.fixes_saved').length;
      f.agentRuntime.run.mockImplementationOnce(async (input) => {
        expect(input.job.kind).toBe('fix');
        if (input.task.fixingMergeConflict) {
          expect(input.prompt.includes('"publishedFeedback"')).toBe(!!feedback);
          if (feedback) expect(input.prompt).toContain(feedback);
          if (value === 'third fix') {
            expect(input.prompt).toContain('"revisedFixPlan"');
            expect(input.prompt).toContain('Revised plan for the same worker');
            expect(
              f.store.events(task.id).filter((e) => e.type === 'review.architect_requested'),
            ).toHaveLength(1);
          }
        }
        await git(['config', 'protocol.allow', 'never'], input.cwd);
        await git(['config', 'protocol.file.allow', 'always'], input.cwd);
        await git(['config', 'url.' + remotePath + '.insteadOf', cloneUrl], input.cwd);
        writeFileSync(
          join(input.cwd, 'feature'),
          (pureAfterNoOp && value === 'merge resolution' ? 'upstream' : value) + '\n',
        );
        if (poller) {
          await advanceCleanTarget('Advance the clean target while the worker is editing');
          await poller.tick();
        }
        return { status: 'completed', summary: value, checkedHead: pr.head };
      });
      if (poller) {
        try {
          await poller.tick();
          await poller.waitForGroup(group.id);
        } finally {
          await poller.stop();
        }
      } else await runWorkerTurn();
      expect(current().state, current().reason).toBe('awaiting_push');
      expect(f.store.events(task.id).filter((e) => e.type === 'author.fixes_saved')).toHaveLength(
        savedCount + 1,
      );
      const saved = current().pendingAuthorHead!;
      if (savedLegacy && value === 'merge resolution') {
        // Persist the pre-upgrade save format before submission or confirmation.
        const old = current();
        delete old.pendingFix!.receiptId;
        f.store.saveTask(old);
        f.store.db
          .prepare(
            "UPDATE events SET data=json_remove(data,'$.target') WHERE task_id=? AND type='author.fixes_saved' AND json_extract(data,'$.head')=?",
          )
          .run(task.id, saved);
        if (sessionPause) {
          await f.daddy.pause(group.id);
          await f.daddy.resume(group.id);
        } else if (!delayed && !pausedAfterSend) {
          await f.engine.action(task.id, 'pause');
          await f.engine.action(task.id, 'resume');
        }
      }
      await f.engine.submitSavedFix(task.id, async (t, head) => {
        await f.checkouts.pushSavedFix(t, head);
        if (delayed) throw new Error('Connection lost after local push');
        if (pausedAfterSend && value === 'merge resolution') return;
        update({ head, mergeConflict: false, mergeable: true });
      });
      if (pausedAfterSend && value === 'merge resolution') {
        expect(current().state).toBe('awaiting_push');
        if (timedOut) {
          const waiting = current();
          waiting.pendingFix!.confirmUntil = new Date(0).toISOString();
          f.store.saveTask(waiting);
          await f.engine.reconcile(task.id);
          expect(current()).toMatchObject({
            state: 'needs_input',
            reason: expect.stringContaining(saved),
          });
          if (unrelatedTimeout) {
            const unrelated = current();
            unrelated.reason = unrelated.reason.replace(saved, 'f'.repeat(40));
            f.store.saveTask(unrelated);
            f.store.db
              .prepare(
                "UPDATE events SET data=json_set(data,'$.reason',replace(json_extract(data,'$.reason'),?,?)) WHERE id=(SELECT max(id) FROM events WHERE task_id=? AND type='task.state')",
              )
              .run(saved, 'f'.repeat(40), task.id);
          }
        }
        if (sessionPauseAfterTimeout) {
          await f.daddy.pause(group.id);
          await f.daddy.resume(group.id);
          expect(current().state).toBe('needs_input');
        } else {
          await f.engine.action(task.id, 'pause');
        }
        if (confirmedOnResume) update({ head: saved, mergeConflict: false, mergeable: true });
        await f.engine.action(task.id, 'resume');
        if (!confirmedOnResume) update({ head: saved, mergeConflict: false, mergeable: true });
        await f.engine.reconcile(task.id);
      }
      if (delayed) {
        expect(current().state).toBe('awaiting_push');
        expect(
          f.store
            .events(task.id)
            .some(
              (e) =>
                e.type === 'author.fix_confirmed' &&
                (e.data as { revision: { head: string } }).revision.head === saved,
            ),
        ).toBe(false);
        const restarted = new Store(join(f.dir, 'state.sqlite'));
        try {
          const engine = new Engine(restarted, () => new DemoProvider(restarted));
          engine.recoverInterruptedJobs();
          expect((await engine.reconcile(task.id)).state).toBe('awaiting_push');
          update({ head: saved, mergeConflict: false, mergeable: true });
          expect((await engine.reconcile(task.id)).state).toBe('queued');
        } finally {
          restarted.close();
        }
      }
      expect(current().state).toBe('queued');
      return saved;
    };

    const queuedLegacy = variant.startsWith('queued legacy conflict');
    const checkpoint = variant === 'queued legacy checkpoint conflict';
    const pauseBeforeReprepare = variant.endsWith('reprepared after session pause');
    const oldReprepare =
      variant === 'queued legacy conflict reprepared before upgrade' ||
      variant === 'queued legacy conflict reprepared after session pause';
    const reprepare =
      oldReprepare ||
      pauseBeforeReprepare ||
      variant === 'queued legacy conflict reprepared on a newer base';
    const provenMixed =
      variant === 'queued legacy conflict' ||
      variant === 'mixed repair' ||
      reprepare ||
      checkpoint ||
      variant === 'partial review unchanged before conflict fix';
    const partialEditEarly = variant === 'partial finding edited before preparation';
    const partialMarkerRemoved =
      variant === 'partial summary marker removed before finding edit during preparation';
    const markerlessLegacy = variant === 'markerless partial review already saved before upgrade';
    const advancesBeforePreparation = variant.startsWith(
      'edited partial finding before preparation',
    );
    const targetAdvanceDuringEdit =
      advancesBeforePreparation ||
      variant.startsWith('edited partial finding with target advance') ||
      variant.startsWith('legacy checkpoint carried') ||
      variant.startsWith('edited partial finding with unchanged base');
    const secondAdvance = variant.endsWith('before a second advance');
    const targetClearsConflict =
      variant.includes('clearing conflict') ||
      secondAdvance ||
      variant.includes('auto merge disabled');
    const committedOldMerge =
      variant.includes('after local merge') ||
      variant.endsWith('with local commit from checkpoint');
    const oldMergeWithoutReceipt = variant.endsWith('without recorded obsolete merge');
    const premergeEdits = variant.endsWith('with premerge edits');
    const fromCheckpoint = variant.endsWith('from checkpoint');
    const carriedCheckpoint = variant.startsWith('legacy checkpoint carried');
    const foreignCheckpoint = variant.includes('with foreign parent');
    const missingBase = variant.includes('with missing base');
    const withoutPins = variant.includes('without any pins');
    const checkpointContainsMerge = variant.includes('with checkpoint merge');

    const timeoutBeforePause = variant.includes('after timeout');
    const repeatedProviderRead = variant.includes('repeated provider read');
    const missingOriginalQueue = variant.includes('and original queue');
    const missingFirstEnqueue = variant.includes('without the original queue');
    const preservePreparationRecord = variant.includes('with preparation record');
    const missingTimeoutLink = variant.includes('timeout missing link');
    const localMergeChild = variant.includes('local merge and child');
    const interruptedTwice = variant.includes('second transfer');
    const newerCheckpoint = variant.includes('at newer checkpoint');
    let finalCheckpoint: string | undefined;
    const secondChild = variant.includes('with second transfer');
    const wrongMergeParent = variant.includes('with wrong parent');
    const profileChange = variant.includes('with profile change');
    const profileWithoutReplaces = variant.includes('without replaces');

    const interruptedRecheck = variant.includes('unchanged base interrupted');
    const missingTaskPause = variant.includes('with missing task pause');
    const brokenCheckpointHistory =
      variant.includes('with broken history') ||
      missingBase ||
      withoutPins ||
      missingTaskPause ||
      missingFirstEnqueue ||
      missingTimeoutLink ||
      wrongMergeParent ||
      profileWithoutReplaces;
    const legacySameBaseRecheck = variant.includes('old recheck');
    const sameBasePolicyCase = variant.startsWith('edited partial finding with unchanged base');
    const autoMergeDisabled = variant.includes('auto merge disabled');
    let savedCheckpoint: string | undefined;
    const partialEdited =
      variant === 'partial review edited during preparation' ||
      partialEditEarly ||
      partialMarkerRemoved ||
      markerlessLegacy ||
      targetAdvanceDuringEdit;
    const partialMixed =
      partialEdited || variant === 'partial review unchanged before conflict fix';
    const mixed = queuedLegacy || provenMixed || partialMixed || variant === 'review count only';
    const movedAtPublication = variant === 'conflict with base advancing at publication';
    const markerlessFull = variant.includes('without summary marker');
    const thirdAlreadyQueued =
      variant === 'third review already queued as legacy conflict' ||
      variant === 'legacy third full review without summary marker';
    const editedDuringPreparation = variant === 'accepted conflict plan edited during preparation';
    const untrustedBase = variant.includes('with unrelated base');
    const editedDivergence = variant.includes('and edited finding');
    const legacyReconcile = variant.endsWith('after legacy reconcile');
    const editAfterReconcile = legacyReconcile || variant.endsWith('after reconcile');
    const deletedFinding = variant.includes('and deleted finding');
    const oldPublication = variant.includes('legacy publication');
    const directIdentity = variant.includes('with direct ');
    const directHandle = variant.includes('direct remembered ID');
    const directUrl = variant.includes('direct native URL');
    const earlyCI = variant.includes('before early CI');
    const exactFresh = variant.endsWith('exact fresh fingerprint');
    const exactCached = variant.includes('exact cached fingerprint');
    const overlappingEdition = variant.includes('overlapping edition');
    const ordinaryAfterRecheck = variant.includes('ordinary after recheck');
    const checkpointFiles = variant.includes('checkpoint preserved files');
    const lostPublication = variant.includes('missing publication');
    const earlyReadRetry = variant.includes('after early 503');
    const retryOnFeedbackRead = variant.endsWith('during feedback read 503');
    const crossedEditOrder = variant.includes('crossed writes and responses');
    const collision = variant.includes('old active copy collision');
    const upgradeBeforeAdmission = variant.includes('through first admission');
    const legacyAdmission = variant.includes('unique markerless legacy admission');
    const nativeSummary = variant.includes('legacy admission native summary');
    const hiddenB = variant.includes('native B disappears');
    const changedHiddenSummary = variant.endsWith('changed summary with another finding');
    const bDisappears = variant.includes('B disappears during read') || changedHiddenSummary;
    const admittedRetry =
      variant.endsWith('after admitted 503') || upgradeBeforeAdmission || legacyAdmission;
    const mixedEditOrdering = variant.endsWith('mixed ordering');
    const legacyEarlyRetry = variant.includes('legacy first 503');
    const claimRestart = variant.endsWith('claim restart');
    const twoMissing = variant.includes('two missing findings');
    const oldAdmission = variant.includes('through saved wrong admission');
    const runningPause = variant.includes('running reviewer');
    const overlappingCount = Number(variant.match(/(12|13) overlaps/)?.[1] ?? 0);
    const wrongHandleAfterRetry = variant.includes('wrong handle after 503');
    const freshSummary = variant.endsWith('fresh summary and recorded operations');
    const laterMissingEditCompletion = variant.endsWith('later missing completion');
    const missingEditCompletion =
      overlappingEdition && variant.endsWith('missing completion') && !laterMissingEditCompletion;
    const delayedResponse =
      variant.endsWith('delayed response') ||
      missingEditCompletion ||
      laterMissingEditCompletion ||
      variant.includes('matching response ordering');
    const wrongHandleAfterCI = variant.endsWith('wrong handle after CI');
    const draftOnlyAfterCI = variant.includes('only draft after CI');
    const hasConfirmedDraftReplacement =
      variant.endsWith('and original summary') || variant.endsWith('with stored snapshot');
    const uniqueMarkerless = variant.includes('unique markerless');
    const fullMarkerless =
      variant.endsWith('markerless full review') ||
      variant.includes('proven current snapshot') ||
      directHandle;
    const ambiguousIdentity =
      (variant.includes('ambiguous identity') && !variant.endsWith('saved marker')) ||
      wrongHandleAfterCI ||
      wrongHandleAfterRetry ||
      oldAdmission ||
      bDisappears;
    const staleDraftDuringCI = variant.endsWith('stale draft during CI');
    const freshTextAfterCI = variant.endsWith('fresh text after CI');
    const staleTextDuringCI = variant.endsWith('stale text during CI') || freshTextAfterCI;
    const secondChangedVisible = variant.includes('ambiguous edition with two changed') ? 1 : 51;
    const publicationSize = Number(variant.match(/at size (\d+)/)?.[1] ?? 0);
    const mismatchedFingerprint = variant.endsWith('mismatched fingerprint');
    const discardedDraft = variant.includes('with removed draft');
    const restoredPublishedText = variant.includes('with restored text');
    const oldRemoval = variant.includes('null removal');
    const missingPublicationCompletion =
      variant.includes('without completion') || variant.includes('missing completion');
    const legacyEmptyFeedback =
      variant.includes('deleted finding before legacy reconcile') ||
      (oldPublication && !discardedDraft);
    const checkAccountability =
      variant.endsWith('available review') || deletedFinding || oldPublication;
    const verifyLegacyFinding =
      variant.endsWith('with verification') ||
      discardedDraft ||
      staleDraftDuringCI ||
      staleTextDuringCI ||
      directIdentity ||
      exactFresh ||
      exactCached ||
      (draftOnlyAfterCI && hasConfirmedDraftReplacement);

    const anotherFinding = variant.endsWith('with another finding');
    const advanceBeforeRead = variant.endsWith('advancing before final read');
    const advanceDuringRead = variant.endsWith('advancing during final read');
    const changeHeadDuringRead = variant.endsWith('changed head during final read');
    const changeTargetDuringRead = variant.endsWith('changed target during final read');

    const reviewUnavailable = variant.endsWith('unavailable review');
    const pendingDuringAdmission =
      variant.includes('pending CI during') ||
      staleDraftDuringCI ||
      staleTextDuringCI ||
      draftOnlyAfterCI;
    const pendingBeforeAdmission =
      variant.includes('pending CI before') || wrongHandleAfterCI || earlyCI;
    const replacedHeadBeforeAdmission = variant.endsWith('with externally moved head');
    const queuedBaseAdvance =
      variant.endsWith('queued partial recheck with advanced base') ||
      untrustedBase ||
      replacedHeadBeforeAdmission;
    const frozenInstructions = variant.endsWith('queued partial recheck with frozen instructions');
    const legacyPartialQueued = variant.startsWith('legacy queued partial recheck');
    const targetBranchChanged = variant.endsWith('recheck after target branch changes');
    const queuedUserMessage = variant.endsWith('with queued user message');
    const partialAfterRecheck =
      variant === 'feedback recheck publishes partial findings' ||
      legacyPartialQueued ||
      targetBranchChanged ||
      queuedBaseAdvance ||
      frozenInstructions;
    const legacyRecheck = variant === 'legacy recheck with failed CI on a replaced head';
    const failedNewHead =
      variant === 'new head with failed CI after feedback recheck' || legacyRecheck;
    const advancesAfterRecheck = variant === 'accepted conflict recheck after target advance';
    const recheckSessionPause = variant.endsWith('recheck restored from session pause');
    const editBeforeQueuedRefresh = interruption?.endsWith('with edited review');
    const editedFeedback =
      variant === 'accepted conflict plan with edited feedback' ||
      editBeforeQueuedRefresh ||
      editedAfterConversion ||
      editedDuringPreparation ||
      partialAfterRecheck ||
      failedNewHead ||
      advancesAfterRecheck ||
      recheckSessionPause;
    const blockDuringRead = variant.endsWith('while reading final review');
    const blockConflict = variant.endsWith('preparing accepted conflict') || blockDuringRead;
    const targetMovesDuringPlanning = variant === 'target moves before the conflict plan starts';
    const newConflict = variant.startsWith('new conflict ');
    const finalConflict =
      variant === 'conflict at third publication' ||
      movedAtPublication ||
      thirdAlreadyQueued ||
      markerlessFull ||
      editedFeedback ||
      blockConflict ||
      targetMovesDuringPlanning;
    const pureAfterNoOp = variant === 'legacy pure merge after a no-op fix';
    const onlyMerges = variant === 'merges only';
    const advance = () =>
      update({ base: advanced, start: advanced, mergeable: false, mergeConflict: true });
    let a = base;
    if (!mixed && !onlyMerges && !pureAfterNoOp) {
      await review('first failure');
      a = await fix('first fix');
      await review();
    }
    if (checkpoint) {
      await review('findings for the conflict worker');
      f.agentRuntime.run.mockImplementationOnce(async (input) => {
        expect(input.prompt).toContain('findings for the conflict worker');
        writeFileSync(join(input.cwd, 'feature'), 'retained partial fix\n');
        advance();
        return {
          status: 'incomplete',
          summary: 'Stopped for target conflict',
          checkedHead: pr.head,
        };
      });
      await runWorkerTurn();
      expect(current().fixingMergeConflict).toBe(true);
      a = current().conflictCheckpoint!;
      expect(a).toBeTruthy();
    } else if (partialMixed) {
      if (targetAdvanceDuringEdit) {
        await command('switch', 'feature');
        writeFileSync(join(source, 'feature'), 'feature change\n');
        await command('commit', '-am', 'independent feature change');
        await command('push', remotePath, 'feature');
        update({ head: await command('rev-parse', 'HEAD') });
        await command('switch', 'main');
      }
      update({ base: advanced, start: advanced });
      const complete = f.engine.completeJob.bind(f.engine);
      if (!fromCheckpoint) {
        vi.spyOn(f.engine, 'completeJob').mockImplementationOnce(async (...args) => {
          advance();
          return complete(...args);
        });
      }
      await review('findings for the conflict worker', undefined, true);
      if (fromCheckpoint) {
        f.agentRuntime.run.mockImplementationOnce(async (input) => {
          if (checkpointContainsMerge) {
            // Create a local merge before the service checkpoints the author edits.
            const tree = await git(['rev-parse', 'HEAD^{tree}'], input.cwd);
            const commit = (...parents: string[]) =>
              git(
                [
                  '-c',
                  'user.name=Worker',
                  '-c',
                  'user.email=worker@localhost',
                  'commit-tree',
                  tree,
                  ...parents.flatMap((parent) => ['-p', parent]),
                  '-m',
                  'Local worker history',
                ],
                input.cwd,
              );
            const parent = await commit(base);
            const localMerge = await commit(pr.head, parent);
            await git(['update-ref', '--no-deref', 'HEAD', localMerge], input.cwd);
          }
          writeFileSync(join(input.cwd, 'checkpoint-change'), 'saved before merging\n');
          advance();
          return {
            status: 'incomplete',
            summary: 'Checkpoint before conflict',
            checkedHead: pr.head,
          };
        });
        await runWorkerTurn();
        savedCheckpoint = current().conflictCheckpoint;
        expect(savedCheckpoint).toBeTruthy();
        f.agentRuntime.run.mockClear();
      }
    } else if (mixed) {
      await review('findings for the conflict worker', advance);
    } else {
      if (pureAfterNoOp) {
        await review('already addressed separately');
        await runWorkerTurn();
        expect(current().state, current().reason).toBe('queued');
        expect(pr.head).toBe(base);
      }
      advance();
      await f.engine.reconcile(task.id);
    }
    expect(current().fixingMergeConflict, current().state + ': ' + current().reason).toBe(true);
    if ((queuedLegacy && !oldReprepare) || pureAfterNoOp || checkpoint) {
      const legacy = current();
      delete legacy.conflictFeedback;
      if (variant.endsWith('stale feedback')) legacy.feedback!.revision.head = 'f'.repeat(40);
      f.store.saveTask(legacy);
      if (variant.endsWith('count only')) {
        f.store.db
          .prepare(
            "UPDATE events SET type='review.findings_published', data=json_object('reviewId', json_extract(data,'$.reviewId'), 'comments', 1) WHERE task_id=? AND type='review.published'",
          )
          .run(task.id);
      }
      const restarted = new Store(join(f.dir, 'state.sqlite'));
      try {
        new Engine(restarted, () => new DemoProvider(restarted)).recoverInterruptedJobs();
        expect(restarted.activeJobs(task.id)).toMatchObject([{ kind: 'fix' }]);
      } finally {
        restarted.close();
      }
    }
    let mergeBase = advanced;
    if (reprepare) {
      // The persisted job predates automatic refresh of a waiting conflict (#236).
      const [legacyJob] = f.store.activeJobs(task.id);
      f.store.saveJob({ ...legacyJob, initialConflictBase: undefined });
      writeFileSync(join(source, 'feature'), 'new upstream before the worker starts\n');
      await command('commit', '-am', 'advance the target again');
      mergeBase = await command('rev-parse', 'HEAD');
      update({ base: mergeBase, start: mergeBase });
      await runWorkerTurn();
      expect(current().state, current().reason).toBe('needs_input');
      expect(f.agentRuntime.run).not.toHaveBeenCalled();
      if (pauseBeforeReprepare) {
        await f.daddy.pause(group.id);
        await f.daddy.resume(group.id);
      }
      await f.engine.reconcile(task.id);
    }
    if (oldReprepare) {
      const legacy = current();
      delete legacy.conflictFeedback;
      f.store.saveTask(legacy);
      const reopened = new Store(join(f.dir, 'state.sqlite'));
      try {
        expect(reopened.activeJobs(task.id)).toMatchObject([{ kind: 'fix' }]);
      } finally {
        reopened.close();
      }
    }
    if (partialEdited) {
      const bound = current().conflictFeedback!;
      const prepare = f.checkouts.prepareConflict.bind(f.checkouts);
      const edit = (body: { summary?: string; finding?: string }) => {
        const snapshot = f.store.setting<typeof bound.snapshot>('demo-review:' + bound.reviewId)!;
        if (body.summary) snapshot.body = body.summary;
        if (body.finding) snapshot.comments[0].body = body.finding;
        f.store.setSetting('demo-review:' + bound.reviewId, snapshot);
      };
      if (partialMarkerRemoved || markerlessLegacy) edit({ summary: 'Plain external summary' });
      if (markerlessLegacy) {
        const [repair] = f.store.activeJobs(task.id);
        expect(await f.engine.admitConflictWork(repair, pr)).toBe(true);
        const saved = current();
        // The old admission path had already saved the owner's markerless summary.
        saved.conflictFeedback = {
          reviewId: bound.reviewId,
          snapshot: { ...bound.snapshot, body: 'Plain external summary' },
        };
        f.store.saveTask(saved);
        await f.engine.action(task.id, 'pause');
        await f.engine.action(task.id, 'resume');
        const reopened = new Store(join(f.dir, 'state.sqlite'));
        try {
          expect(reopened.getTask(task.id).conflictFeedback?.marker).toBeUndefined();
        } finally {
          reopened.close();
        }
      }
      let originalRepairId: string | undefined;
      if (carriedCheckpoint) {
        // Keep the checkpoint and exercise a queued job written before #236.
        const [legacyJob] = f.store.activeJobs(task.id);
        f.store.saveJob({ ...legacyJob, initialConflictBase: undefined });
        originalRepairId = legacyJob.id;
        let queuedRepairId = originalRepairId;
        const pauseWithQueuedFix = async () => {
          await f.daddy.pause(group.id);
          await f.daddy.resume(group.id);
          const [job] = f.store.activeJobs(task.id);
          expect(job.firstAttemptId).toBe(originalRepairId);
          queuedRepairId = job.id;
        };
        if (variant.includes('pause before 503')) await pauseWithQueuedFix();
        if (repeatedProviderRead) {
          const nativeRead = DemoProvider.prototype.getReview;
          let refused = false;
          const read = vi
            .spyOn(DemoProvider.prototype, 'getReview')
            .mockImplementation(async function (this: DemoProvider, ...args) {
              if (args[1].id === bound.reviewId && !refused) {
                refused = true;
                throw new GitHubRetryError(
                  'github_read_unavailable',
                  'GitHub read failed (HTTP 503).',
                  Date.now() - 1,
                  false,
                  503,
                );
              }
              return nativeRead.call(this, ...args);
            });
          try {
            await runWorkerTurn();
            expect(refused).toBe(true);
            expect(f.store.activeJobs(task.id)).toMatchObject([
              { id: queuedRepairId, status: 'queued' },
            ]);
            expect(
              f.store
                .events(task.id)
                .filter((event) => event.type === 'job.queued' && event.runId === queuedRepairId),
            ).toHaveLength(2);
            expect(f.agentRuntime.run).not.toHaveBeenCalled();
          } finally {
            read.mockRestore();
          }
        }
        if (variant.includes('pause after 503')) await pauseWithQueuedFix();
        if (profileChange) {
          const chatRole = variant.includes('reviewer chat') ? 'reviewer' : 'author';
          const chat = variant.includes(' chat');
          const running = variant.includes(' during ');
          if (chat) await f.engine.chat(task.id, chatRole, 'Continue the queued repair.');
          const active = running
            ? f.store.claim((job) => job.taskId === task.id && job.kind === (chat ? 'chat' : 'fix'))
            : undefined;
          if (running) expect(active).toBeTruthy();
          const profile = { engine: 'claude', model: 'sonnet', effort: 'high' };
          if (chatRole === 'reviewer')
            await f.daddy.settings(group.id, { profiles: { daddy: profile }, forceDaddy: true });
          else
            expect(
              await f.daddy.configureWorker(group.id, 1, profile, {
                force: true,
                expectedTaskId: task.id,
              }),
            ).toEqual({ restarted: running, profile });
          if (active) {
            const replaced = f.store
              .events(task.id)
              .find(
                (event) =>
                  event.type === 'job.queued' &&
                  (event.data as { replaces?: string }).replaces === active.id,
              );
            expect(replaced).toBeTruthy();
            if (chat) {
              const continuation = f.store
                .activeJobs(task.id)
                .find((job) => job.id === replaced!.runId)!;
              f.store.saveJob({ ...continuation, status: 'completed' });
              expect(f.store.activeJobs(task.id)[0]?.id).toBe(queuedRepairId);
            }
            if (!variant.includes('with generation receipt')) {
              const legacy = {
                role: active.role,
                kind: active.kind,
                ...(!profileWithoutReplaces && { replaces: active.id }),
              };
              f.store.db
                .prepare('UPDATE events SET data=? WHERE id=?')
                .run(JSON.stringify(legacy), replaced!.id);
            }
          }
        }

        if (timeoutBeforePause) {
          if (variant.includes('timeout between pauses')) {
            await f.daddy.pause(group.id);
            await f.daddy.resume(group.id);
          }
          f.agentRuntime.run.mockImplementationOnce(async () => {
            throw new AppError('run_timeout', 'Agent exceeded the configured run time limit');
          });
          await runWorkerTurn();
          const [continuation] = f.store.activeJobs(task.id);
          expect(continuation?.timeoutRetry).toBe(true);
          f.store.saveJob({ ...continuation, notBefore: undefined });
          f.agentRuntime.run.mockClear();
        }
        if (variant.includes('task pause before')) {
          await f.engine.action(task.id, 'pause', 'Keep the work paused');
          await f.engine.action(task.id, 'resume');
        }
        if (variant.includes('session pause before')) {
          await f.daddy.pause(group.id);
          await f.daddy.resume(group.id);
        }
        writeFileSync(join(source, 'feature'), 'intermediate upstream conflict\n');
        await command('commit', '-am', 'advance before the legacy preparation');
        const baseB = await command('rev-parse', 'HEAD');
        const advanceBase = () => update({ base: baseB, start: baseB });
        if (timeoutBeforePause)
          vi.spyOn(f.checkouts, 'prepareConflict').mockImplementationOnce(async (...args) => {
            const paths = await prepare(...args);
            advanceBase();
            return paths;
          });
        else advanceBase();
        vi.spyOn(f.engine, 'promotePublishedPartialFix').mockResolvedValueOnce(false);
        await runWorkerTurn();
        expect(current().state, current().reason).toBe('needs_input');
        if (variant.includes('session pause after')) {
          await f.daddy.pause(group.id);
          await f.daddy.resume(group.id);
        }
        await f.engine.reconcile(task.id);
        expect(current()).toMatchObject({
          fixingMergeConflict: true,
          conflictCheckpoint: savedCheckpoint,
        });
      }
      const preparedBase = pr.base;
      let reviewedBase = pr.base;
      let previousCopy: string | undefined;
      const editAndAdvance = async () => {
        edit({ finding: 'Edited partial finding' });
        if (!targetAdvanceDuringEdit || sameBasePolicyCase) return;
        const clears = targetClearsConflict && !secondAdvance;
        writeFileSync(
          join(source, 'feature'),
          clears ? 'feature change\n' : 'different upstream change\n',
        );
        await command('commit', '-am', 'advance the target');
        reviewedBase = await command('rev-parse', 'HEAD');
        const mergeTree = command('merge-tree', '--write-tree', 'main', 'feature');
        if (clears) await mergeTree;
        else await expect(mergeTree).rejects.toThrow();
        update({
          base: reviewedBase,
          start: reviewedBase,
          mergeConflict: !clears,
          mergeable: clears,
        });
      };
      if (partialEditEarly || advancesBeforePreparation) await editAndAdvance();
      else
        vi.spyOn(f.checkouts, 'prepareConflict').mockImplementationOnce(async (...args) => {
          if (premergeEdits)
            writeFileSync(
              join(args[0].authorWorktree!, 'saved-before-merge'),
              'preserve earlier work\n',
            );
          const preserved = await prepare(...args);
          if (targetAdvanceDuringEdit) {
            expect(await git(['ls-files', '-u'], args[0].authorWorktree!)).toContain('feature');
            writeFileSync(
              join(args[0].authorWorktree!, 'saved-during-merge'),
              'preserve this work\n',
            );
          }
          if (committedOldMerge) {
            writeFileSync(join(args[0].authorWorktree!, 'feature'), 'resolved against old base\n');
            await f.checkouts.commitFix(args[0], 'Resolved before SQLite receipt');
            await expect(prepare(...args)).resolves.toBeUndefined();
            if (localMergeChild) {
              const ordinary = { ...args[0], fixingMergeConflict: false };
              if (wrongMergeParent) {
                const cwd = ordinary.authorWorktree!;
                const tree = await git(['rev-parse', 'HEAD^{tree}'], cwd);
                const wrong = await git(
                  [
                    '-c',
                    'user.name=Worker',
                    '-c',
                    'user.email=worker@localhost',
                    'commit-tree',
                    tree,
                    '-p',
                    pr.head,
                    '-p',
                    pr.base,
                    '-m',
                    'Unproven merge',
                  ],
                  cwd,
                );
                await git(['update-ref', '--no-deref', 'HEAD', wrong], cwd);
              }
              writeFileSync(join(ordinary.authorWorktree!, 'later-local-file'), 'local work\n');
              await f.checkouts.commitFix(ordinary, 'Local change after the merge');
            }
          }
          if (foreignCheckpoint) {
            const cwd = args[0].authorWorktree!;
            const tree = await git(['rev-parse', 'HEAD^{tree}'], cwd);
            const foreign = await git(
              [
                '-c',
                'user.name=Other',
                '-c',
                'user.email=other@localhost',
                'commit-tree',
                tree,
                '-p',
                pr.head,
                '-m',
                'unrelated first parent',
              ],
              cwd,
            );
            await git(['update-ref', '--no-deref', 'HEAD', foreign], cwd);
          }
          previousCopy = args[0].authorWorktree;
          await editAndAdvance();
          return preserved;
        });
      const publishNextFinding = async (input: Parameters<typeof f.agentRuntime.run>[0]) => {
        expect(input.job.role).toBe('reviewer');
        await setReviewOwner();
        await f.engine.broker.call(input.job, 'set_summary', {
          body: 'Reviewed the changed finding',
        });
        await f.engine.broker.call(input.job, 'add_comment', {
          key: 'criterion',
          body: 'New independent finding',
          path: 'feature',
          line: 1,
        });
        return { status: 'incomplete' as const, summary: 'Partial result', checkedHead: pr.head };
      };
      if (targetAdvanceDuringEdit) f.agentRuntime.run.mockImplementationOnce(publishNextFinding);
      await runWorkerTurn();
      if (advancesBeforePreparation && f.store.busy(task.id)) await runWorkerTurn();
      expect(f.store.busy(task.id)).toBe(false);
      if (legacySameBaseRecheck) {
        const old = current();
        delete old.obsoleteConflict;
        f.store.saveTask(old);
      }
      if (targetAdvanceDuringEdit) await f.engine.reconcile(task.id);
      await runWorkerTurn();
      if (targetAdvanceDuringEdit && !f.agentRuntime.run.mock.calls.length) await runWorkerTurn();
      expect(f.agentRuntime.run).toHaveBeenCalledTimes(1);
      const input = f.agentRuntime.run.mock.calls[0][0];
      expect(input.job).toMatchObject({ kind: 'review', role: 'reviewer' });
      expect(input.prompt).toContain('Edited partial finding');
      expect(input.task.revision?.base).toBe(reviewedBase);
      expect(
        f.store.events(task.id).filter((event) => event.type === 'author.conflict_feedback'),
      ).toHaveLength(timeoutBeforePause ? 1 : 0);
      if (targetAdvanceDuringEdit) {
        if (autoMergeDisabled) await f.daddy.settings(group.id, { autoMerge: false });
        expect(current().state).toBe('awaiting_publication');
        const reopen = new Store(join(f.dir, 'state.sqlite'));
        try {
          const engine = new Engine(reopen, () => new DemoProvider(reopen));
          await engine.publish(task.id);
          engine.recoverInterruptedJobs();
        } finally {
          reopen.close();
        }
        if (oldMergeWithoutReceipt || (carriedCheckpoint && !preservePreparationRecord)) {
          const old = current();
          delete old.obsoleteConflict;
          f.store.saveTask(old);
          f.store.db
            .prepare("DELETE FROM events WHERE task_id=? AND type='author.conflict_preparing'")
            .run(task.id);
          if (missingTimeoutLink) {
            f.store.db
              .prepare("DELETE FROM events WHERE task_id=? AND type='conflict.timeout_retry'")
              .run(task.id);
            if (missingOriginalQueue) {
              expect(originalRepairId).toBeTruthy();
              const removed = f.store.db
                .prepare("DELETE FROM events WHERE task_id=? AND type='job.queued' AND run_id=?")
                .run(task.id, originalRepairId!);
              expect(removed.changes).toBe(1);
            }
          } else if (missingFirstEnqueue) {
            const removed = f.store.db
              .prepare(
                "DELETE FROM events WHERE task_id=? AND run_id=? AND type='job.queued' AND json_extract(data,'$.error') IS NULL",
              )
              .run(task.id, originalRepairId!);
            expect(removed.changes).toBe(1);
          } else if (withoutPins)
            f.store.db
              .prepare(
                "DELETE FROM events WHERE task_id=? AND type='revision.changed' AND json_extract(data,'$.revision.head')=? AND json_extract(data,'$.revision.base')<>?",
              )
              .run(task.id, pr.head, pr.base);
          else if (missingBase)
            f.store.db
              .prepare(
                "DELETE FROM events WHERE task_id=? AND type='revision.changed' AND json_extract(data,'$.revision.base')=?",
              )
              .run(task.id, preparedBase);
          else if (missingTaskPause)
            f.store.db
              .prepare(
                "DELETE FROM events WHERE task_id=? AND type='task.state' AND json_extract(data,'$.state')='paused'",
              )
              .run(task.id);
          else if (brokenCheckpointHistory)
            f.store.db
              .prepare(
                "UPDATE events SET data=json_set(data,'$.reason','unrelated stop') WHERE task_id=? AND type='task.state' AND json_extract(data,'$.state')='needs_input'",
              )
              .run(task.id);
        }
        let authorCalls = 1;
        if (secondAdvance) {
          writeFileSync(join(source, 'feature'), 'feature change\n');
          await command('commit', '-am', 'advance the target a second time');
          reviewedBase = await command('rev-parse', 'HEAD');
          await command('merge-tree', '--write-tree', 'main', 'feature');
          update({
            base: reviewedBase,
            start: reviewedBase,
            mergeConflict: false,
            mergeable: true,
          });
          await runWorkerTurn();
          await f.engine.reconcile(task.id);
          f.agentRuntime.run.mockImplementationOnce(publishNextFinding);
          await runWorkerTurn();
          expect(current().state).toBe('awaiting_publication');
          await f.engine.publish(task.id);
          authorCalls++;
        }
        if (sameBasePolicyCase && !autoMergeDisabled && !legacySameBaseRecheck)
          expect(current().conflictCheckpoint).toBe(savedCheckpoint);
        if (
          (!sameBasePolicyCase || variant.includes('after creating replacement')) &&
          !variant.includes('without restart') &&
          savedCheckpoint &&
          !foreignCheckpoint &&
          !brokenCheckpointHistory
        ) {
          const prepareWorker = f.checkouts.prepare.bind(f.checkouts);
          vi.spyOn(f.checkouts, 'prepare').mockImplementationOnce(async (task, ...args) => {
            // Recover after Git created the replacement but before its checkpoint was saved.
            delete task.conflictCheckpoint;
            await prepareWorker(structuredClone(task), ...args);
            return prepareWorker(task, ...args);
          });
        }
        if (variant.includes('after archiving')) {
          const cwd = current().authorWorktree!;
          const before = cwd + '-before-base-' + reviewedBase;
          const common = await git(['rev-parse', '--git-common-dir'], cwd);
          await git(['--git-dir', common, 'worktree', 'move', cwd, before], cwd);
          const reopen = new Store(join(f.dir, 'state.sqlite'));
          try {
            new Engine(reopen, () => new DemoProvider(reopen)).recoverInterruptedJobs();
          } finally {
            reopen.close();
          }
        }
        const originalHead = pr.head;
        if (interruptedTwice) {
          f.agentRuntime.run.mockImplementationOnce(async (input) => {
            const archive = input.readPaths?.find((path) =>
              existsSync(join(path, 'later-local-file')),
            );
            expect(archive).toBeTruthy();
            if (newerCheckpoint) {
              await git(['merge', '--abort'], input.cwd);
              writeFileSync(join(input.cwd, 'second-checkpoint'), 'from the newer checkpoint\n');
              finalCheckpoint = await f.checkouts.commitFix(
                { ...input.task, fixingMergeConflict: false },
                'New checkpoint Q',
              );
              expect(await git(['rev-parse', finalCheckpoint + '^'], input.cwd)).toBe(
                savedCheckpoint,
              );
              const pinned = current();
              pinned.conflictCheckpoint = finalCheckpoint;
              f.store.saveTask(pinned);
              f.store.event(
                task.id,
                'author.conflict_preparing',
                {
                  checkpoint: finalCheckpoint,
                  revision: pinned.revision,
                  target: reviewTarget(pinned),
                },
                input.job.id,
              );
              input.task.conflictCheckpoint = finalCheckpoint;
              if (!checkpointFiles) await f.checkouts.prepareConflict(input.task);
            }
            if (checkpointFiles) {
              writeFileSync(join(input.cwd, 'second-local-file'), 'saved again\n');
              writeFileSync(join(input.cwd, 'keep-local'), 'uncommitted on Q\n');
            } else {
              writeFileSync(join(input.cwd, 'feature'), 'Second merge resolution\n');
              if (!secondChild)
                writeFileSync(join(input.cwd, 'second-local-file'), 'saved again\n');
              await f.checkouts.commitFix(input.task, 'Second local resolution');
              if (secondChild) {
                writeFileSync(join(input.cwd, 'second-local-file'), 'saved again\n');
                await f.checkouts.commitFix(
                  { ...input.task, fixingMergeConflict: false },
                  'Second local edit',
                );
              }
            }
            if (newerCheckpoint && !variant.includes('before move')) {
              const common = await git(['rev-parse', '--git-common-dir'], input.cwd);
              const archive = checkpointFiles
                ? input.cwd + '-before-conflict-' + finalCheckpoint
                : input.cwd + '-before-base-' + reviewedBase + '-1';
              await git(['--git-dir', common, 'worktree', 'move', input.cwd, archive], input.cwd);
              if (variant.includes('after creation'))
                await git(
                  ['--git-dir', common, 'worktree', 'add', '--detach', input.cwd, finalCheckpoint!],
                  archive,
                );
            }
            const reopen = new Store(join(f.dir, 'state.sqlite'));
            try {
              new Engine(reopen, () => new DemoProvider(reopen)).recoverInterruptedJobs();
            } finally {
              reopen.close();
            }
            return {
              status: 'incomplete',
              summary: 'Interrupted again',
              checkedHead: originalHead,
            };
          });
          await runWorkerTurn();
          expect(current().state).toBe('needs_input');
          if (!ordinaryAfterRecheck) await f.engine.action(task.id, 'resume');
          authorCalls++;
          if (ordinaryAfterRecheck) {
            reviewedBase = await command(
              'commit-tree',
              reviewedBase + '^{tree}',
              '-p',
              reviewedBase,
              '-m',
              'Advance after moving checkpoint',
            );
            update({
              base: reviewedBase,
              start: reviewedBase,
              mergeConflict: false,
              mergeable: true,
            });
            const review = current().conflictFeedback!;
            const snapshot = f.store.setting<typeof review.snapshot>(
              'demo-review:' + review.reviewId,
            )!;
            snapshot.comments[0].body = 'Finding changed again after moving Q';
            f.store.setSetting('demo-review:' + review.reviewId, snapshot);
            f.store.saveTask({
              ...current(),
              resumeState: 'fixing',
              reason:
                'AppError: The PR changed before the queued job started. Reconcile and review the new revision.',
            });
            await f.engine.reconcile(task.id);
            f.agentRuntime.run.mockImplementationOnce(publishNextFinding);
            await runWorkerTurn();
            if (current().state !== 'awaiting_publication') {
              await f.engine.review(task.id);
              await runWorkerTurn();
            }
            expect(current().state, current().reason).toBe('awaiting_publication');
            await f.daddy.settings(group.id, { autoMerge: false });
            const reopen = new Store(join(f.dir, 'state.sqlite'));
            try {
              await new Engine(reopen, () => new DemoProvider(reopen)).publish(task.id);
              expect(reopen.getTask(task.id).obsoleteConflict?.checkpoint).toBe(finalCheckpoint);
            } finally {
              reopen.close();
            }
            if (variant.includes('old active copy')) {
              const cwd = current().authorWorktree!;
              const archive = cwd + '-before-conflict-' + finalCheckpoint;
              const common = await git(['rev-parse', '--git-common-dir'], archive);
              await git(
                ['--git-dir', common, 'worktree', 'add', '--detach', cwd, savedCheckpoint!],
                archive,
              );
              expect(await git(['rev-parse', 'HEAD'], cwd)).toBe(savedCheckpoint);
              if (collision) {
                if (variant.includes('collision ignored')) {
                  const excludes = join(f.dir, 'checkpoint-excludes');
                  writeFileSync(excludes, 'second-checkpoint\n');
                  await git(['config', 'core.excludesFile', excludes], cwd);
                }
                writeFileSync(join(cwd, 'second-checkpoint'), 'local only copy');
                expect(await git(['status', '--porcelain'], cwd)).toBe(
                  variant.includes('collision ignored') ? '' : '?? second-checkpoint',
                );
              }
              if (variant.includes('old active copy dirty'))
                writeFileSync(join(cwd, 'uncommitted-on-P'), 'preserve this edit');
            }
            authorCalls++;
          }
        }
        if (interruptedRecheck) {
          f.agentRuntime.run.mockImplementationOnce(async (input) => {
            expect(input.prompt).toContain('New independent finding');
            writeFileSync(join(input.cwd, 'retained-new-edit'), 'written before restart\n');
            const reopen = new Store(join(f.dir, 'state.sqlite'));
            try {
              new Engine(reopen, () => new DemoProvider(reopen)).recoverInterruptedJobs();
            } finally {
              reopen.close();
            }
            return { status: 'incomplete', summary: 'Interrupted', checkedHead: originalHead };
          });
          await runWorkerTurn();
          expect(current().state).toBe('needs_input');
          await f.engine.action(task.id, 'resume');
          authorCalls++;
        }
        const readCopyPin = async () => ({
          head: await git(['rev-parse', 'HEAD'], previousCopy!),
          merge: await git(['rev-parse', '--verify', 'MERGE_HEAD'], previousCopy!).catch(
            () => undefined,
          ),
        });
        const rejectedCopy =
          foreignCheckpoint || brokenCheckpointHistory ? await readCopyPin() : undefined;
        f.agentRuntime.run.mockImplementationOnce(async (input) => {
          expect(input.job.role).toBe('author');
          expect(input.prompt).toContain('New independent finding');
          if (interruptedRecheck)
            expect(readFileSync(join(input.cwd, 'retained-new-edit'), 'utf8')).toBe(
              'written before restart\n',
            );
          if (savedCheckpoint)
            expect(readFileSync(join(input.cwd, 'checkpoint-change'), 'utf8')).toBe(
              'saved before merging\n',
            );
          if (finalCheckpoint) {
            expect(await git(['rev-parse', 'HEAD'], input.cwd)).toBe(finalCheckpoint);
            expect(readFileSync(join(input.cwd, 'second-checkpoint'), 'utf8')).toBe(
              'from the newer checkpoint\n',
            );
          }
          const mergeHead = await git(['rev-parse', '--verify', 'MERGE_HEAD'], input.cwd).catch(
            () => undefined,
          );
          expect(mergeHead).toBe(
            targetClearsConflict ||
              ordinaryAfterRecheck ||
              (interruptedTwice && !secondChild) ||
              (sameBasePolicyCase && committedOldMerge && !localMergeChild)
              ? undefined
              : reviewedBase,
          );
          if (!advancesBeforePreparation && (!sameBasePolicyCase || autoMergeDisabled)) {
            const archive = input.readPaths?.find((path) =>
              existsSync(join(path, 'saved-during-merge')),
            );
            expect(archive).toBeTruthy();
            expect(readFileSync(join(archive!, 'saved-during-merge'), 'utf8')).toBe(
              'preserve this work\n',
            );
          }
          if (localMergeChild && !brokenCheckpointHistory) {
            const archive = input.readPaths?.find((path) =>
              existsSync(join(path, 'later-local-file')),
            );
            expect(archive).toBeTruthy();
            writeFileSync(
              join(input.cwd, 'later-local-file'),
              readFileSync(join(archive!, 'later-local-file')),
            );
          }
          if (interruptedTwice) {
            const saved = [input.cwd, ...(input.readPaths ?? [])].find((path) =>
              existsSync(join(path, 'second-local-file')),
            );
            expect(saved).toBeTruthy();
            expect(readFileSync(join(saved!, 'second-local-file'), 'utf8')).toBe('saved again\n');
            writeFileSync(join(input.cwd, 'second-local-file'), 'saved again\n');
            if (checkpointFiles)
              expect(readFileSync(join(saved!, 'keep-local'), 'utf8')).toBe('uncommitted on Q\n');
          }
          if (premergeEdits) {
            const archive = input.readPaths?.find((path) =>
              existsSync(join(path, 'saved-before-merge')),
            );
            expect(archive).toBeTruthy();
            expect(input.prompt).toContain(archive!);
            writeFileSync(
              join(input.cwd, 'saved-before-merge'),
              readFileSync(join(archive!, 'saved-before-merge')),
            );
          }
          writeFileSync(join(input.cwd, 'feature'), 'fixed after independent review\n');
          return {
            status: 'completed',
            summary: 'Saved new correction',
            checkedHead: originalHead,
          };
        });
        await runWorkerTurn();
        if (variant.includes('old active copy dirty') || collision) {
          expect(f.agentRuntime.run).toHaveBeenCalledTimes(authorCalls);
          expect(current().state).toBe('needs_input');
          expect(f.store.jobs(task.id).at(-1)?.errorCode).toBe('workspace_diverged');
          const cwd = current().authorWorktree!;
          expect(await git(['rev-parse', 'HEAD'], cwd)).toBe(savedCheckpoint);
          expect(
            readFileSync(join(cwd, collision ? 'second-checkpoint' : 'uncommitted-on-P'), 'utf8'),
          ).toBe(collision ? 'local only copy' : 'preserve this edit');
          expect(
            readFileSync(join(cwd + '-before-conflict-' + finalCheckpoint, 'keep-local'), 'utf8'),
          ).toBe('uncommitted on Q\n');
          return;
        }
        if (foreignCheckpoint || brokenCheckpointHistory) {
          expect(f.agentRuntime.run).toHaveBeenCalledTimes(authorCalls);
          expect(f.store.jobs(task.id).at(-1)?.errorCode).toBe('workspace_diverged');
          expect(current().state).toBe('needs_input');
          expect(current().pendingFix).toBeUndefined();
          expect(await readCopyPin()).toEqual(rejectedCopy);
          if (localMergeChild)
            expect(readFileSync(join(previousCopy!, 'later-local-file'), 'utf8')).toBe(
              'local work\n',
            );
          expect(readFileSync(join(previousCopy!, 'saved-during-merge'), 'utf8')).toBe(
            'preserve this work\n',
          );
          return;
        }
        expect(current().state, current().reason).toBe('awaiting_push');
        expect(
          await git(['show', current().pendingAuthorHead + ':feature'], current().authorWorktree!),
        ).toBe('fixed after independent review');
        expect(f.agentRuntime.run.mock.calls[authorCalls][0].job.role).toBe('author');
        if (localMergeChild)
          expect(
            await git(
              ['show', current().pendingAuthorHead + ':later-local-file'],
              current().authorWorktree!,
            ),
          ).toBe('local work');
        if (interruptedTwice)
          expect(
            await git(
              ['show', current().pendingAuthorHead + ':second-local-file'],
              current().authorWorktree!,
            ),
          ).toBe('saved again');
        if (premergeEdits)
          expect(
            await git(
              ['show', current().pendingAuthorHead + ':saved-before-merge'],
              current().authorWorktree!,
            ),
          ).toBe('preserve earlier work');
        expect(current().state, current().reason).toBe('awaiting_push');
        expect(
          await git(
            ['show', '-s', '--format=%P', current().pendingAuthorHead!],
            current().authorWorktree!,
          ),
        ).toBe(
          (finalCheckpoint ?? savedCheckpoint ?? originalHead) +
            (targetClearsConflict || ordinaryAfterRecheck ? '' : ' ' + reviewedBase),
        );
        if (interruptedRecheck)
          expect(
            await git(
              ['show', current().pendingAuthorHead + ':retained-new-edit'],
              current().authorWorktree!,
            ),
          ).toBe('written before restart');
        if (
          interruptedRecheck ||
          repeatedProviderRead ||
          variant.includes('pause before stale failure') ||
          (carriedCheckpoint && !targetClearsConflict && localMergeChild) ||
          profileChange ||
          (sameBasePolicyCase && localMergeChild)
        ) {
          const saved = current().pendingAuthorHead!;
          const cwd = current().authorWorktree!;
          await git(['config', 'protocol.allow', 'never'], cwd);
          await git(['config', 'protocol.file.allow', 'always'], cwd);
          await git(['config', 'url.' + remotePath + '.insteadOf', cloneUrl], cwd);
          await f.engine.submitSavedFix(task.id, async (t, head) => {
            await f.checkouts.pushSavedFix(t, head);
            update({ head, mergeConflict: false, mergeable: true });
          });
          expect(current().state, current().reason).toBe('queued');
          f.agentRuntime.run.mockImplementationOnce(async (input) => {
            expect(input.job).toMatchObject({ kind: 'review', role: 'reviewer' });
            expect(input.task.revision?.head).toBe(saved);
            expect(await git(['rev-parse', 'HEAD'], input.cwd)).toBe(saved);
            if (finalCheckpoint) {
              expect(readFileSync(join(input.cwd, 'second-checkpoint'), 'utf8')).toBe(
                'from the newer checkpoint\n',
              );
              expect(await git(['show', '-s', '--format=%P', 'HEAD'], input.cwd)).toBe(
                finalCheckpoint + (ordinaryAfterRecheck ? '' : ' ' + reviewedBase),
              );
            }
            expect(readFileSync(join(input.cwd, 'checkpoint-change'), 'utf8')).toBe(
              'saved before merging\n',
            );
            return {
              status: 'incomplete',
              summary: 'Observed confirmed correction',
              checkedHead: saved,
            };
          });
          await runWorkerTurn();
          expect(f.agentRuntime.run.mock.calls.length, current().reason).toBe(authorCalls + 2);
        }
      }
      return;
    }
    const merge = await fix(
      'merge resolution',
      variant === 'confirmed merge' || variant === 'saved legacy merge with lost push response',
      provenMixed || partialMixed || variant === 'review count only'
        ? 'findings for the conflict worker'
        : undefined,
    );
    expect(await git(['show', '-s', '--format=%P', merge], remotePath)).toBe(a + ' ' + mergeBase);
    expect(await git(['rev-parse', 'refs/heads/feature'], remotePath)).toBe(merge);
    const mergeReceipt = f.store
      .events(task.id)
      .find((e) => e.type === 'author.fixes_saved' && (e.data as { head: string }).head === merge)!;
    if (variant === 'mixed repair')
      expect(mergeReceipt.data).toMatchObject({ feedbackRevision: { head: a } });
    if (variant === 'confirmed merge')
      expect(mergeReceipt.data).not.toHaveProperty('feedbackRevision');
    const changeReceipt = (patch: string, ...args: string[]) =>
      f.store.db
        .prepare(`UPDATE events SET data=${patch} WHERE id=?`)
        .run(...args, mergeReceipt.id);
    if (variant === 'legacy merge') {
      changeReceipt("json_remove(data,'$.target')");
    }
    if (variant === 'another PR' || variant === 'another target') {
      const wrongTarget = reviewTarget({
        ...current(),
        ref: { ...ref, number: variant === 'another PR' ? ref.number + 1 : ref.number },
        pr: { ...pr, targetBranch: variant === 'another target' ? 'release' : pr.targetBranch },
      });
      changeReceipt("json_set(data,'$.target',?)", wrongTarget!);
    }
    if (variant === 'legacy merge' || variant === 'unconfirmed merge' || confirmedBeforeUpgrade) {
      f.store.db
        .prepare(
          "DELETE FROM events WHERE task_id=? AND type='author.fix_confirmed' AND json_extract(data,'$.receiptId')=?",
        )
        .run(task.id, mergeReceipt.id);
    }
    if (confirmedBeforeUpgrade) {
      if (undocumented)
        f.store.db
          .prepare(
            "DELETE FROM events WHERE task_id=? AND type='task.state' AND json_extract(data,'$.state')='paused'",
          )
          .run(task.id);
      const restarted = new Store(join(f.dir, 'state.sqlite'));
      try {
        expect(restarted.getTask(task.id).revision?.head).toBe(merge);
        new Engine(restarted, () => new DemoProvider(restarted)).recoverInterruptedJobs();
      } finally {
        restarted.close();
      }
    }
    if (variant === 'review count only') {
      const reviewId = (mergeReceipt.data as { reviewId: string }).reviewId;
      f.store.db
        .prepare(
          "UPDATE events SET type='review.findings_published', data=json_object('reviewId', ?, 'comments', 1) WHERE task_id=? AND type='review.published' AND json_extract(data,'$.reviewId')=?",
        )
        .run(reviewId, task.id, reviewId);
      f.store.db
        .prepare(
          "DELETE FROM events WHERE task_id=? AND run_id=? AND type='author.conflict_feedback'",
        )
        .run(task.id, mergeReceipt.runId!);
    }
    if (variant === 'external commit' || onlyMerges) {
      await review();
      const parent = onlyMerges ? advanced : merge;
      const tree = await git(['rev-parse', parent + '^{tree}'], remotePath);
      const head = await git(
        [
          '-c',
          'user.name=External',
          '-c',
          'user.email=external@localhost',
          'commit-tree',
          tree,
          '-p',
          parent,
          '-m',
          'external update',
        ],
        remotePath,
      );
      await command('fetch', '--no-tags', remotePath, head);
      if (onlyMerges) {
        update({ base: head, start: head, mergeable: false, mergeConflict: true });
        await f.engine.reconcile(task.id);
        await fix('second merge');
      } else {
        await git(['update-ref', 'refs/heads/feature', head], remotePath);
        update({ head });
        await f.engine.reconcile(task.id);
      }
    }

    let b = pr.head;
    if (!onlyMerges) {
      await review('second failure');
      b = await fix('second fix');
    }
    let preHandoff: ReturnType<typeof current> | undefined;
    let lastBase: string | undefined;
    if (finalConflict) {
      if (!movedAtPublication) await review();
      writeFileSync(join(source, 'feature'), 'second upstream change\n');
      await command('commit', '-am', 'second target change');
      lastBase = await command('rev-parse', 'HEAD');
      if (!movedAtPublication) {
        update({ base: lastBase, start: lastBase });
        await f.engine.reconcile(task.id);
      }
      if (thirdAlreadyQueued)
        vi.spyOn(
          f.engine as unknown as { scheduleReviewRecovery: () => boolean },
          'scheduleReviewRecovery',
        ).mockReturnValueOnce(false);
    }
    await review(
      'third failure',
      finalConflict
        ? () => {
            preHandoff = current();
            update({
              ...(movedAtPublication && { base: lastBase, start: lastBase }),
              mergeable: false,
              mergeConflict: true,
            });
          }
        : undefined,
    );

    if (thirdAlreadyQueued) {
      const legacy = current();
      expect(legacy.fixingMergeConflict).toBe(true);
      delete legacy.conflictFeedback;
      f.store.saveTask(legacy);
      const restarted = new Store(join(f.dir, 'state.sqlite'));
      try {
        new Engine(restarted, () => new DemoProvider(restarted)).recoverInterruptedJobs();
      } finally {
        restarted.close();
      }
      const calls = f.agentRuntime.run.mock.calls.length;
      await runWorkerTurn();
      expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'plan' }]);
      expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls);
    }
    if (
      !provenMixed &&
      !finalConflict &&
      (!savedLegacy || undocumented || unrelatedTimeout) &&
      !newConflict &&
      !['confirmed merge', 'legacy merge'].includes(variant)
    ) {
      expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix' }]);
      expect(
        f.store.events(task.id).filter((e) => e.type === 'review.architect_requested'),
      ).toHaveLength(0);
      return;
    }
    expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'plan' }]);
    if (targetMovesDuringPlanning) {
      writeFileSync(join(source, 'feature'), 'target advanced while the plan was queued\n');
      await command('commit', '-am', 'advance before the architect starts');
      const target = await command('rev-parse', 'HEAD');
      update({ base: target, start: target });
      const calls = f.agentRuntime.run.mock.calls.length;
      await runWorkerTurn();
      expect(f.store.busy(task.id)).toBe(false);
      expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls);
      expect(current()).toMatchObject({ state: 'queued', revision: { head: b, base: target } });
      return;
    }

    expect(
      current().reviewRecovery?.attempts.map((step) => [step.before.head, step.after]),
    ).toEqual([
      [base, mixed ? merge : a],
      [merge, b],
    ]);
    const t = current();
    expect(
      recoveryEvidence(f.store, t, t.reviewRecovery!).fixes.map((fix) => ({
        body: fix.findings?.[0]?.body,
        report: fix.workerReport,
      })),
    ).toEqual([
      {
        body: expect.stringContaining(mixed ? 'findings for the conflict worker' : 'first failure'),
        report: mixed ? 'merge resolution' : 'first fix',
      },
      { body: expect.stringContaining('second failure'), report: 'second fix' },
    ]);
    if (newConflict) {
      writeFileSync(join(source, 'feature'), 'target conflicts with the second fix\n');
      await command('commit', '-am', 'advance while replanning');
      lastBase = await command('rev-parse', 'HEAD');
    }
    const exposeConflict = () =>
      update({ base: lastBase, start: lastBase, mergeable: false, mergeConflict: true });
    if (newConflict && variant.includes(' before ')) exposeConflict();
    const queueEvent = interruption
      ?.replace(/ with edited review$/, '')
      .match(/^queued fix base advances after (.+)$/)?.[1];
    const taskPause = queueEvent === 'task pause' || queueEvent === 'started task pause';
    const startedResourcePause = queueEvent === 'started resource pause';
    const startedRepair = queueEvent === 'started task pause' || startedResourcePause;
    const advanceQueuedFix =
      !!queueEvent ||
      interruption === 'restart after queued fix base advances' ||
      interruption === 'restart with deferred plan and queued fix base advance' ||
      editBeforeQueuedRefresh;
    if (advanceQueuedFix)
      await f.daddy.settings(group.id, {
        instructions: { daddy: {}, worker: { prompt: 'Instructions for this queued fix' } },
      });
    const repeatAfterQuota = async (engine: Engine, original: Job) => {
      const stopped = new CodexRuntime({
        executable: process.execPath,
        args: [resolve('tests/fixtures/fake-codex.mjs'), 'usage-limit'],
        timeoutMs: 5000,
      });
      f.agentRuntime.run.mockImplementationOnce((input) => stopped.run({ ...input, tools: [] }));
      await runWorkerTurn();
      expect(f.store.job(original.id)).toMatchObject({
        status: 'failed',
        errorCode: 'agent_quota_exhausted',
      });
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.advanceTimersByTime(65_000);
      try {
        engine.recoverInterruptedJobs();
        engine.codexQuota = new CodexQuota(engine.store, {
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
        await vi.waitFor(async () => {
          await engine.recoverQuotaJob(task.id);
          expect(engine.store.activeJobs(task.id), current().reason).toHaveLength(1);
        });
        await engine.recoverQuotaJob(task.id);
      } finally {
        vi.useRealTimers();
      }
      const [retry] = engine.store.activeJobs(task.id);
      expect(retry, current().reason).toMatchObject({
        kind: original.kind,
        input: original.input,
        firstAttemptId: original.firstAttemptId ?? original.id,
      });
      expect(
        engine.store.events(task.id).filter((event) => event.type === 'job.quota_resumed'),
      ).toHaveLength(1);
      return retry;
    };
    const restarted = new Store(join(f.dir, 'state.sqlite'));
    try {
      const engine = new Engine(restarted, () => localProvider(restarted));
      if (!newConflict || variant.endsWith('after restart')) engine.recoverInterruptedJobs();
      let [planner] = restarted.activeJobs(task.id);
      expect(planner.kind).toBe('plan');
      if (interruption === 'quota stops the architect')
        planner = await repeatAfterQuota(engine, planner);
      const planResult = {
        status: 'completed',
        checkedHead: b,
        summary: 'Revised plan for the same worker',
      } satisfies AgentResult;
      const deferredPlan = interruption?.startsWith('restart with deferred plan');
      const planCalls = f.agentRuntime.run.mock.calls.length;
      const runPlan = async () => {
        f.agentRuntime.run.mockImplementationOnce(async (input) => {
          expect(input.job.kind).toBe('plan');
          expect(taskSession(input).readOnly).toBe(true);
          expect(input.prompt).toContain('third failure');
          expect(input.prompt).toContain(b);
          if (newConflict && variant.includes(' during ')) exposeConflict();
          if (sessionPauseAfterTimeout) {
            expect(input.prompt).toContain(a);
            expect(input.prompt).toContain(merge);
            expect(input.prompt).toContain('"criterion"');
          }
          if (deferredPlan)
            vi.spyOn(DemoProvider.prototype, 'getPR').mockRejectedValueOnce(
              new GitHubQuotaError(Date.now() + 60_000),
            );
          return planResult;
        });
        await runWorkerTurn();
      };
      if (deferredPlan) {
        await runPlan();
        const [retry] = restarted.activeJobs(task.id);
        expect(retry).toMatchObject({
          id: planner.id,
          status: 'queued',
          deferredResult: planResult,
        });
        expect(restarted.getTask(task.id).reviewRecovery?.plan).toBeUndefined();
        expect(
          restarted.events(task.id).filter((e) => e.type === 'review.architect_planned'),
        ).toHaveLength(0);
        engine.recoverInterruptedJobs();
        restarted.saveJob({ ...retry, notBefore: new Date(0).toISOString() });
        const calls = f.agentRuntime.run.mock.calls.length;
        const worker = new Worker(
          engine,
          f.checkouts,
          f.agentRuntime,
          f.agentRuntime,
          healthy,
          Infinity,
        );
        try {
          await worker.tick();
          await worker.waitForGroup(group.id);
        } finally {
          await worker.stop();
        }
        expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls);
        expect(
          restarted.jobs(task.id).find(({ id }) => id === planner.id)?.deferredResult,
        ).toBeUndefined();
      } else if (interruption?.endsWith('plan commit')) {
        // Stop in the engine before the worker's separate finalization can write the job.
        const job = f.store.claim()!;
        expect(job.id).toBe(planner.id);
        expect(await f.engine.admitReviewWork(job, current().feedback!, pr)).toBe(true);
        if (newConflict && variant.includes(' during ')) exposeConflict();
        const beforeCommit = interruption === 'restart before plan commit';
        if (beforeCommit) {
          const stopped = new Error('Stopped before accepting the plan');
          const transaction = f.store.transaction.bind(f.store);
          const stop = vi.spyOn(f.store, 'transaction').mockImplementationOnce((body) =>
            transaction(() => {
              body();
              throw stopped;
            }),
          );
          try {
            await expect(f.engine.completeJob(job, planResult)).rejects.toBe(stopped);
          } finally {
            stop.mockRestore();
          }
        } else {
          await f.engine.completeJob(job, planResult);
        }
        const reopened = new Store(join(f.dir, 'state.sqlite'));
        try {
          const events = reopened.events(task.id);
          expect
            .soft(reopened.jobs(task.id).find(({ id }) => id === planner.id)?.status)
            .toBe(beforeCommit ? 'running' : 'completed');
          expect
            .soft(events.filter((e) => e.type === 'job.completed' && e.runId === planner.id))
            .toHaveLength(beforeCommit ? 0 : 1);
          expect(
            events.filter((e) => e.type === 'review.architect_planned' && e.runId === planner.id),
          ).toHaveLength(beforeCommit ? 0 : 1);
          new Engine(reopened, () => new DemoProvider(reopened)).recoverInterruptedJobs();
          if (beforeCommit) {
            expect(reopened.activeJobs(task.id)).toMatchObject([{ id: planner.id, kind: 'plan' }]);
            expect(reopened.getTask(task.id).reviewRecovery?.plan).toBeUndefined();
          } else expect.soft(reopened.getTask(task.id).state).toBe('fixing');
        } finally {
          reopened.close();
        }
        if (beforeCommit) await runPlan();
        // Continue the pre-fix path after recording its unexpected pause to check the later prompt.
        else if (current().state === 'needs_input') await f.engine.action(task.id, 'resume');
      } else {
        await runPlan();
      }
      expect.soft(restarted.jobs(task.id).find((job) => job.id === planner.id)).toMatchObject({
        status: 'completed',
      });
      expect
        .soft(
          restarted
            .events(task.id)
            .filter((e) => e.type === 'job.completed' && e.runId === planner.id),
        )
        .toHaveLength(1);
      if (!newConflict && !interruption) {
        restarted.cancelJobs(task.id);
        const replay = restarted.getTask(task.id);
        if (preHandoff) {
          expect(replay.fixingMergeConflict).toBe(true);
          // Replay the publication from before its handoff, keeping the durable request.
          restarted.saveTask(preHandoff);
          await engine.reconcile(task.id);
        } else {
          delete replay.reviewRecovery;
          restarted.saveTask(replay);
          restarted.enqueue(replay, 'author', 'fix', 'Resume the same publication');
          expect(
            await engine.admitReviewWork(restarted.claim()!, replay.snapshot!, replay.pr!),
          ).toBe(false);
        }
      }
      expect(restarted.getTask(task.id).reviewRecovery?.plan).toBe(
        'Revised plan for the same worker',
      );
      expect(restarted.activeJobs(task.id)).toMatchObject([{ kind: 'fix', role: 'author' }]);
      expect(
        restarted.events(task.id).filter((e) => e.type === 'review.architect_requested'),
      ).toHaveLength(1);
      if (advanceQueuedFix) expect(f.agentRuntime.run).toHaveBeenCalledTimes(planCalls + 1);
    } finally {
      restarted.close();
    }
    const editAcceptedPublication = async () => {
      const handle = current().review!;
      const native = await provider.getReview(ref, handle);
      native.comments[0] = { ...native.comments[0], body: 'Edited after the plan was accepted' };
      f.store.setSetting('demo-review:' + handle.id, native);
    };
    if (advanceQueuedFix) {
      const [queued] = f.store.activeJobs(task.id);
      const publication = current().conflictFeedback!;
      expect(publication.reviewId).toBe(t.reviewRecovery!.reviewId);
      expect(queued.input).toContain('Apply the task architect’s revised plan');
      expect(queued.initialConflictBase).toBe(lastBase);
      expect(queued.instructions).toMatchObject({
        prompt: 'Instructions for this queued fix',
      });
      if (startedRepair) {
        const job = f.store.claim()!;
        expect(await f.engine.admitConflictWork(job, pr)).toBe(true);
        await f.checkouts.prepareConflict(current());
        if (startedResourcePause)
          await f.engine.interruptTask(task.id, 'Low memory', 'resource.pause', job);
      }
      if (taskPause) await f.engine.action(task.id, 'pause');
      if (queueEvent === 'session pause') await f.daddy.pause(group.id);
      await f.daddy.settings(group.id, {
        instructions: { daddy: {}, worker: { prompt: 'Instructions for later jobs' } },
      });
      const restoreCleanTarget = async () => {
        await command('fetch', '--no-tags', remotePath, b);
        const ancestor = await command('merge-base', b, 'HEAD');
        writeFileSync(
          join(source, 'feature'),
          (await command('show', ancestor + ':feature')) + '\n',
        );
      };
      if (conflictCleared || conflictReturns) await restoreCleanTarget();
      else {
        writeFileSync(join(source, 'feature'), 'target advanced again before the worker started\n');
      }
      await command('commit', '-am', 'advance before the queued fix starts');
      lastBase = await command('rev-parse', 'HEAD');
      if (conflictCleared || conflictReturns) {
        await command('merge-tree', '--write-tree', '--no-messages', b, lastBase);
        update({ base: lastBase, start: lastBase, mergeable: true, mergeConflict: false });
      } else {
        exposeConflict();
      }
      const settledPR = pr;
      const calls = f.agentRuntime.run.mock.calls.length;
      const unavailable = new GitHubRetryError(
        'github_read_unavailable',
        'Temporary provider failure',
        Date.now(),
        false,
        503,
      );
      if (queueEvent === 'read 503') {
        vi.spyOn(DemoProvider.prototype, 'getPR').mockRejectedValueOnce(unavailable);
        await runWorkerTurn();
      }
      if (editBeforeQueuedRefresh) await editAcceptedPublication();
      if (queueEvent === 'ancestry 503') {
        const compare = vi.fn().mockRejectedValueOnce(unavailable);
        vi.mocked(f.engine.provider).mockImplementation(() =>
          Object.assign(localProvider(f.store), { targetAdvanced: compare }),
        );
        try {
          await runWorkerTurn();
          expect(compare).toHaveBeenCalledTimes(1);
        } finally {
          vi.mocked(f.engine.provider).mockImplementation(() => localProvider(f.store));
        }
      }
      if (queueEvent === 'unknown mergeability') {
        update({ mergeable: null, mergeConflict: false });
        await runWorkerTurn();
        exposeConflict();
      }
      if (queueEvent === 'worker stop') {
        const stoppingWorker = new Worker(
          f.engine,
          f.checkouts,
          f.agentRuntime,
          f.agentRuntime,
          healthy,
          Infinity,
        );
        const read = DemoProvider.prototype.getPR;
        let stopped!: Promise<void>;
        vi.spyOn(DemoProvider.prototype, 'getPR').mockImplementationOnce(async function (
          this: DemoProvider,
          ...args
        ) {
          stopped = stoppingWorker.stop();
          return read.apply(this, args);
        });
        await stoppingWorker.tick();
        await stopped;
      }
      if (queueEvent === 'resource pause') {
        let resourcesOK = true;
        const worker = new Worker(
          f.engine,
          f.checkouts,
          f.agentRuntime,
          f.agentRuntime,
          () => ({ ...healthy(), ok: resourcesOK, reasons: resourcesOK ? [] : ['Low memory'] }),
          Infinity,
        );
        let release!: () => void;
        const pending = new Promise<void>((resolve) => {
          release = resolve;
        });
        const read = DemoProvider.prototype.getPR;
        const firstRead = vi
          .spyOn(DemoProvider.prototype, 'getPR')
          .mockImplementationOnce(async function (this: DemoProvider, ...args) {
            await pending;
            return read.apply(this, args);
          });
        const stoppedBeforeEvent = new Error('Stopped before recording the resource pause event');
        const record = f.store.event.bind(f.store);
        const pauseEvent = conflictCleared
          ? vi.spyOn(f.store, 'event').mockImplementation((...args) => {
              if (args[1] === 'resource.pause') throw stoppedBeforeEvent;
              return record(...args);
            })
          : undefined;
        try {
          await worker.tick();
          await vi.waitFor(() => expect(firstRead).toHaveBeenCalledOnce());
          resourcesOK = false;
          if (pauseEvent) await expect(worker.tick()).rejects.toBe(stoppedBeforeEvent);
          else await worker.tick();
          expect(f.store.events(task.id).some((event) => event.type === 'resource.pause')).toBe(
            !pauseEvent,
          );
          expect(current()).toMatchObject({ state: 'needs_input', resourcePause: {} });
          expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls);
          expect(f.store.jobs(task.id).find(({ id }) => id === queued.id)?.status).toBe(
            'cancelled',
          );
        } finally {
          release();
          await worker.waitForGroup(group.id);
          await worker.stop();
          firstRead.mockRestore();
          pauseEvent?.mockRestore();
        }
        const reopened = new Store(join(f.dir, 'state.sqlite'));
        const resumed = new Engine(reopened, () => localProvider(reopened));
        const coordinator = new Daddy(
          resumed,
          f.workspaces,
          f.tickets,
          f.worker,
          f.runtime,
          healthy,
          catalogue,
          f.context,
        );
        try {
          resumed.recoverInterruptedJobs();
          // The coordinator observes healthy resources and resumes without a user command.
          await coordinator.tick();
          await vi.waitFor(() => {
            expect(current().state, current().reason).toBe('fixing');
            expect(current().resourcePause).toBeUndefined();
          });
        } finally {
          await coordinator.stop();
          reopened.close();
        }
      }
      const interrupted =
        queueEvent === 'stop in ancestry' || queueEvent?.startsWith('restart in ');
      if (interrupted) {
        const stoppingWorker = new Worker(
          f.engine,
          f.checkouts,
          f.agentRuntime,
          f.agentRuntime,
          healthy,
          Infinity,
        );
        let stopped: Promise<void> | undefined;
        let snapshot: Store | undefined;
        const interrupt = async () => {
          if (queueEvent === 'stop in ancestry') {
            stopped = stoppingWorker.stop();
          } else {
            const file = join(f.dir, 'during-read.sqlite');
            f.store.db.prepare('VACUUM INTO ?').run(file);
            snapshot = new Store(file);
            new Engine(snapshot, () => localProvider(snapshot!)).recoverInterruptedJobs();
            stopped = stoppingWorker.stop();
          }
        };
        const read = DemoProvider.prototype.getPR;
        const compare = localProvider(f.store).targetAdvanced!;
        const hook =
          queueEvent === 'restart in read'
            ? vi.spyOn(DemoProvider.prototype, 'getPR').mockImplementationOnce(async function (
                this: DemoProvider,
                ...args
              ) {
                await interrupt();
                return read.apply(this, args);
              })
            : undefined;
        if (!hook) {
          vi.mocked(f.engine.provider).mockImplementation(() =>
            Object.assign(localProvider(f.store), {
              targetAdvanced: vi.fn(async (...args: Parameters<typeof compare>) => {
                await interrupt();
                return compare(...args);
              }),
            }),
          );
        }
        try {
          await stoppingWorker.tick();
          await stoppingWorker.waitForGroup(group.id);
          await stopped;
        } finally {
          await stoppingWorker.stop();
          hook?.mockRestore();
          vi.mocked(f.engine.provider).mockImplementation(() => localProvider(f.store));
        }
        const db = snapshot ?? f.store;
        try {
          const resumed = new Engine(db, () => localProvider(db));
          const paused = db.getTask(task.id);
          const outcome = snapshot ? 'failed' : 'cancelled';
          expect(paused.state).toBe('needs_input');
          expect(db.jobs(task.id).find(({ id }) => id === queued.id)?.status).toBe(outcome);
          await resumed.action(task.id, 'resume', undefined, {
            head: b,
            generation: paused.generation,
            revision: paused.revision,
          });
          const [next] = db.activeJobs(task.id);
          expect(next?.input).toBe(queued.input);
          expect(db.jobs(task.id).find(({ id }) => id === queued.id)?.status).toBe(outcome);
          const worker = new Worker(
            resumed,
            f.checkouts,
            f.agentRuntime,
            f.agentRuntime,
            healthy,
            Infinity,
          );
          f.agentRuntime.run.mockResolvedValueOnce({
            status: 'needs_input',
            checkedHead: b,
            question: 'Observed the resumed fix',
            summary: 'Observed',
          });
          try {
            await worker.tick();
            await worker.waitForGroup(group.id);
            const call = f.agentRuntime.run.mock.calls[calls]?.[0];
            expect(call?.job).toMatchObject({ kind: 'fix', input: queued.input });
            expect(call.cwd).toBe(t.authorWorktree);
            expect(taskSession(call).instructions).toContain('Instructions for this queued fix');
            expect(call.prompt).toContain('Revised plan for the same worker');
            expect(call.prompt).toContain('third failure');
            expect(call.prompt).toContain('first failure');
            expect(call.prompt).toContain('second failure');
            expect(
              db.events(task.id).filter((event) => event.type === 'review.architect_requested'),
            ).toHaveLength(1);
          } finally {
            await worker.stop();
          }
        } finally {
          snapshot?.close();
        }
        return;
      }
      if (
        queueEvent &&
        !taskPause &&
        !startedResourcePause &&
        !['session pause', 'resource pause'].includes(queueEvent)
      ) {
        const [parked] = f.store.activeJobs(task.id);
        expect(parked).toMatchObject({ id: queued.id, status: 'queued' });
        if (queueEvent === 'unknown mergeability')
          f.store.saveJob({ ...parked, notBefore: new Date(0).toISOString() });
        expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls);
      }
      const reopened = new Store(join(f.dir, 'state.sqlite'));
      try {
        const resumed = new Engine(reopened, () => localProvider(reopened));
        resumed.recoverInterruptedJobs();
        if (startedRepair) {
          await expect(resumed.action(task.id, 'resume')).rejects.toMatchObject({
            code: 'stale_revision',
          });
          expect(current().state).toBe(startedResourcePause ? 'needs_input' : 'paused');
          expect(await f.checkouts.pendingConflictBase(current())).toBe(queued.initialConflictBase);
          expect(f.store.activeJobs(task.id)).toHaveLength(0);
          expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls);
          return;
        }
        if (unknownOnResume) update({ mergeable: null, mergeConflict: false });
        if (taskPause)
          await resumed.action(task.id, 'resume', undefined, {
            head: b,
            generation: current().generation,
            revision: current().revision,
          });
        if (queueEvent === 'session pause') await f.daddy.resume(group.id);
        if ((!taskPause || unknownOnResume) && queueEvent !== 'resource pause') {
          const worker = new Worker(
            resumed,
            f.checkouts,
            f.agentRuntime,
            f.agentRuntime,
            healthy,
            Infinity,
          );
          try {
            await worker.tick();
            await worker.waitForGroup(group.id);
            if (unknownOnResume) {
              const [waiting] = reopened.activeJobs(task.id);
              expect(waiting).toMatchObject({ kind: 'fix', status: 'queued', input: queued.input });
              expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls);
              update(settledPR);
              reopened.saveJob({ ...waiting, notBefore: undefined });
              await worker.tick();
              await worker.waitForGroup(group.id);
            }
          } finally {
            await worker.stop();
          }
        }
      } finally {
        reopened.close();
      }
      expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls);
      expect(current()).toMatchObject({
        state: 'fixing',
        revision: { head: b, base: lastBase },
        reviewRecovery: {
          runId: t.reviewRecovery!.runId,
          plan: 'Revised plan for the same worker',
        },
        conflictFeedback: publication,
      });
      expect(f.store.activeJobs(task.id)).toMatchObject([
        {
          kind: 'fix',
          input: queued.input,
          instructions: taskPause ? { prompt: 'Instructions for later jobs' } : queued.instructions,
          initialConflictBase: lastBase,
        },
      ]);
      expect(f.store.jobs(task.id).find(({ id }) => id === queued.id)).toMatchObject({
        status: 'cancelled',
      });
      const [next] = f.store.activeJobs(task.id);
      const afterHandoff = new Store(join(f.dir, 'state.sqlite'));
      try {
        new Engine(afterHandoff, () => localProvider(afterHandoff)).recoverInterruptedJobs();
        expect(afterHandoff.activeJobs(task.id).map(({ id }) => id)).toEqual([next.id]);
        expect(
          afterHandoff
            .events(task.id)
            .filter((event) => event.type === 'review.architect_requested')
            .map(({ runId }) => runId),
        ).toEqual([t.reviewRecovery!.runId]);
      } finally {
        afterHandoff.close();
      }
      if (conflictReturns || conflictClearsLate) {
        const prepare = f.checkouts.prepare.bind(f.checkouts);
        // The merge status changes again during workspace setup, before the fix starts.
        vi.spyOn(f.checkouts, 'prepare').mockImplementationOnce(async (...args) => {
          const cwd = await prepare(...args);
          if (conflictClearsLate) await restoreCleanTarget();
          else writeFileSync(join(source, 'feature'), 'main conflicts with the feature again\n');
          await command('commit', '-am', 'change merge status before the model runs');
          lastBase = await command('rev-parse', 'HEAD');
          if (conflictClearsLate) {
            await command('merge-tree', '--write-tree', '--no-messages', b, lastBase);
            update({ base: lastBase, start: lastBase, mergeable: true, mergeConflict: false });
          } else exposeConflict();
          return cwd;
        });
        await runWorkerTurn();
        expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls);
        expect(current().revision?.base).toBe(lastBase);
        expect(!!current().fixingMergeConflict).toBe(conflictReturns);
        expect(f.store.activeJobs(task.id)).toMatchObject([
          { kind: 'fix', input: queued.input, instructions: queued.instructions },
        ]);
      }
    }
    if (blockConflict) {
      if (blockDuringRead) {
        const read = DemoProvider.prototype.getReview;
        let prepared = false;
        const prepare = f.checkouts.prepareConflict.bind(f.checkouts);
        vi.spyOn(f.checkouts, 'prepareConflict').mockImplementationOnce(async (...args) => {
          const result = await prepare(...args);
          prepared = true;
          return result;
        });
        const reads = vi
          .spyOn(DemoProvider.prototype, 'getReview')
          .mockImplementation(async function (this: DemoProvider, ...args) {
            const result = await read.apply(this, args);
            if (prepared) {
              prepared = false;
              if (variant.startsWith('draft')) update({ draft: true });
              else update({ head: lastBase });
            }
            return result;
          });
        try {
          const calls = f.agentRuntime.run.mock.calls.length;
          await runWorkerTurn();
          expect(f.store.busy(task.id)).toBe(false);
          expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls);
          expect(f.store.jobs(task.id).at(-1)?.errorCode).toBe(
            variant.startsWith('draft') ? 'conflict_repair_unavailable' : 'stale_revision',
          );
        } finally {
          reads.mockRestore();
        }
        return;
      }
      const block = async () => {
        if (variant.startsWith('draft')) update({ draft: true });
        else await f.daddy.settings(group.id, { autoMerge: false });
      };
      if (variant.includes(' during ')) {
        const prepare = f.checkouts.prepareConflict.bind(f.checkouts);
        vi.spyOn(f.checkouts, 'prepareConflict').mockImplementationOnce(async (...args) => {
          const preserved = await prepare(...args);
          await block();
          return preserved;
        });
      } else {
        await block();
      }
      const calls = f.agentRuntime.run.mock.calls.length;
      await runWorkerTurn();
      expect(f.store.busy(task.id)).toBe(false);
      expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls);
      expect(f.store.jobs(task.id).at(-1)?.errorCode).toBe('conflict_repair_unavailable');
      return;
    }
    if (editedFeedback) {
      if (editedDuringPreparation) {
        const prepare = f.checkouts.prepareConflict.bind(f.checkouts);
        vi.spyOn(f.checkouts, 'prepareConflict').mockImplementationOnce(async (...args) => {
          const preserved = await prepare(...args);
          await editAcceptedPublication();
          return preserved;
        });
      } else if (editedAfterConversion) {
        const handle = current().review!;
        const native = await provider.getReview(ref, handle);
        f.store.setSetting('demo-review:' + handle.id, {
          ...native,
          body: 'Edited summary after clean handoff',
        });
      } else if (!editBeforeQueuedRefresh) {
        await editAcceptedPublication();
      }
      const calls = f.agentRuntime.run.mock.calls.length;
      const admissions = () =>
        f.store.events(task.id).filter((e) => e.type === 'author.conflict_feedback').length;
      const previousAdmissions = admissions();
      await runWorkerTurn();
      expect(f.store.busy(task.id)).toBe(false);
      if (recheckSessionPause) {
        if (variant.startsWith('legacy')) f.store.saveTask({ ...current(), feedbackRecheck: true });
        await f.daddy.pause(group.id);
        await f.daddy.resume(group.id);
      }
      const reopened = new Store(join(f.dir, 'state.sqlite'));
      try {
        new Engine(reopened, () => new DemoProvider(reopened)).recoverInterruptedJobs();
      } finally {
        reopened.close();
      }
      if (failedNewHead) {
        const tree = await git(['rev-parse', b + '^{tree}'], remotePath);
        const next = await git(
          [
            '-c',
            'user.name=External',
            '-c',
            'user.email=external@localhost',
            'commit-tree',
            tree,
            '-p',
            b,
            '-m',
            'external update',
          ],
          remotePath,
        );
        await command('fetch', '--no-tags', remotePath, next);
        f.store.saveTask({ ...current(), policy: { ...current().policy, requireChecks: true } });
        if (legacyRecheck) {
          const stale = current();
          stale.feedbackRecheck = true;
          stale.revision = { ...stale.revision!, head: next };
          stale.pr = { ...stale.pr!, head: next };
          stale.state = 'awaiting_review_checks';
          stale.generation++;
          f.store.saveTask(stale);
          f.store.event(task.id, 'revision.changed', {
            revision: stale.revision,
            generation: stale.generation,
          });
        }
        update({ head: next, mergeConflict: false, mergeable: true, checks: 'failing' });
        await f.engine.review(task.id);
        await runWorkerTurn();
        expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls + 1);
        const input = f.agentRuntime.run.mock.calls[calls][0];
        expect(input.job).toMatchObject({ kind: 'fix', role: 'author' });
        expect(input.task.ciRepairRevision?.head).toBe(next);
        return;
      }
      let recheckBase = lastBase;
      if (advancesAfterRecheck || uniqueMarkerless) {
        writeFileSync(join(source, 'feature'), 'target advanced before the reviewer starts\n');
        await command('commit', '-am', 'advance before the reviewer starts');
        recheckBase = await command('rev-parse', 'HEAD');
        update({ base: recheckBase, start: recheckBase });
      }
      let staleDraft:
        NonNullable<ReturnType<typeof current>['feedback']>['comments'][number] | undefined;
      f.agentRuntime.run.mockImplementationOnce(async (input) => {
        if (partialAfterRecheck) {
          await setReviewOwner();
          await f.engine.broker.call(input.job, 'set_summary', {
            body: 'Independent check incomplete',
          });
          const refuseSend = async () => {
            const refusedProvider = vi
              .spyOn(DemoProvider.prototype, 'publish')
              .mockRejectedValueOnce(
                new GitHubRetryError(
                  'github_write_unavailable',
                  'Definitive provider refusal',
                  Date.now(),
                  true,
                  429,
                ),
              );
            try {
              await expect(f.engine.broker.publish(current())).rejects.toMatchObject({
                refusedWrite: true,
              });
            } finally {
              refusedProvider.mockRestore();
            }
          };
          if (variant.includes('refused before adding A') || variant.includes('after refused A'))
            await refuseSend();
          const finding = await f.engine.broker.call(input.job, 'add_comment', {
            key: fullMarkerless ? 'markerless-full' : 'criterion',
            body: 'New partial finding',
            path: 'feature',
            line: 1,
          });
          if (variant.includes('refused after adding A')) await refuseSend();
          if (variant.includes('with refused unrelated draft')) {
            const existing = current();
            const marker = `daddyloop:${task.id}:${existing.generation}:9999`;
            const alternate = await f.engine.broker.outbox.perform(
              task.id,
              marker,
              existing.revision!,
              () => provider.createReview(ref, existing.revision!, marker),
              async () => ({ found: false }),
            );
            f.store.saveTask({ ...existing, review: alternate });
            try {
              await refuseSend();
            } finally {
              f.store.saveTask(existing);
            }
            if (variant.includes('without refusal event'))
              expect(
                f.store.db
                  .prepare(
                    "DELETE FROM events WHERE task_id=? AND type='operation.refused' AND json_extract(data,'$.operationId')=?",
                  )
                  .run(task.id, marker + ':publish').changes,
              ).toBe(1);
          }
          if (oldPublication) {
            const handle = current().review!;
            if (missingPublicationCompletion) {
              const removed = f.store.db
                .prepare(
                  "DELETE FROM events WHERE task_id=? AND type='operation.completed' AND json_extract(data,'$.operationId')=?",
                )
                .run(task.id, handle.marker + ':comment:criterion');
              expect(removed.changes).toBe(1);
              const repeated = await f.engine.broker.call(input.job, 'add_comment', {
                key: 'criterion',
                body: 'New partial finding',
                path: 'feature',
                line: 1,
              });
              expect(repeated).toEqual(finding);
            }
            if (restoredPublishedText || staleTextDuringCI) {
              const before = f.store.setting<NonNullable<typeof input.task.feedback>>(
                'demo-review:' + handle.id,
              )!;
              const id = (finding as { id: string }).id;
              await f.engine.broker.call(input.job, 'edit_comment', {
                id,
                body: 'Working draft only',
              });
              if (variant.endsWith('edited receipt'))
                await f.engine.broker.call(input.job, 'edit_comment', {
                  id,
                  body: 'New partial finding',
                });
              else f.store.setSetting('demo-review:' + handle.id, before);
            }
            if (!restoredPublishedText && !staleTextDuringCI && !publicationSize) {
              const scratch = (await f.engine.broker.call(input.job, 'add_comment', {
                key: 'draft-only',
                body: 'Disproved draft finding',
                path: 'feature',
                line: 1,
              })) as NonNullable<ReturnType<typeof current>['feedback']>['comments'][number];
              staleDraft = scratch;
              if (discardedDraft) await provider.deleteComment(ref, handle, scratch.id);
              else {
                await f.engine.broker.call(input.job, 'remove_comment', {
                  id: scratch.id,
                  outcome: 'withdrawn',
                  reason: 'Draft observation was disproved',
                });
                if (oldRemoval)
                  f.store.db
                    .prepare("UPDATE operations SET result='null' WHERE task_id=? AND id GLOB ?")
                    .run(task.id, handle.marker + ':*:remove_comment:*');
              }
            }
          }
          if (publicationSize) {
            if (variant.includes('native removed extra draft')) {
              const draft = (await f.engine.broker.call(input.job, 'add_comment', {
                key: 'extra-unpublished',
                body: 'Removed before publication',
              })) as { id: string };
              await provider.deleteComment(ref, current().review!, draft.id);
            }
            const findings = [finding as { id: string }];
            for (let i = 1; i < publicationSize; i++)
              findings.push(
                (await f.engine.broker.call(input.job, 'add_comment', {
                  key: 'size-' + i,
                  body: 'New partial finding ' + i,
                })) as { id: string },
              );
            if (variant.includes('missing edit result'))
              await f.engine.broker.call(input.job, 'edit_comment', {
                id: findings[50].id,
                body: 'Published edit at index 50',
              });
            if (variant.includes('add with edit')) {
              for (const index of [2, 3])
                await f.engine.broker.call(input.job, 'edit_comment', {
                  id: findings[index].id,
                  body: 'New partial finding ' + index + ' edited',
                });
            }
            if (publicationSize === 11) {
              for (const [i, comment] of findings.entries())
                await f.engine.broker.call(input.job, 'edit_comment', {
                  id: comment.id,
                  body: 'New partial finding published version ' + i,
                });
            }
            const overlap = async (index: number, delayedResponse: boolean) => {
              const id = findings[index].id;
              const finalText =
                publicationSize === 11
                  ? 'New partial finding published version ' + index
                  : 'New partial finding ' + index;
              // Make the first call write last at the provider.
              await f.engine.broker.call(input.job, 'edit_comment', {
                id,
                body: 'Initial temporary text',
              });
              const laterEdit = () =>
                f.engine.broker.call(
                  input.job,
                  'edit_comment',
                  { id, body: 'Later text' },
                  'later-edit',
                );
              if (laterMissingEditCompletion) {
                const refusal = new GitHubRetryError('github_rate_limit', '429', 0, true, 429);
                const refused = vi
                  .spyOn(DemoProvider.prototype, 'updateComment')
                  .mockRejectedValueOnce(refusal);
                try {
                  await expect(laterEdit()).rejects.toThrow('429');
                } finally {
                  refused.mockRestore();
                }
              }
              let release!: () => void;
              let started!: () => void;
              const wait = new Promise<void>((resolve) => {
                release = resolve;
              });
              const entered = new Promise<void>((resolve) => {
                started = resolve;
              });
              let releaseResponse!: () => void;
              let temporaryWritten!: () => void;
              const response = new Promise<void>((resolve) => {
                releaseResponse = resolve;
              });
              const temporaryApplied = new Promise<void>((resolve) => {
                temporaryWritten = resolve;
              });
              const updateNative = DemoProvider.prototype.updateComment;
              const delayed = vi
                .spyOn(DemoProvider.prototype, 'updateComment')
                .mockImplementation(async function (this: DemoProvider, ...args) {
                  if (
                    crossedEditOrder &&
                    args[2] === id &&
                    args[3].startsWith('Intermediate text')
                  ) {
                    const written = await updateNative.call(this, ...args);
                    temporaryWritten();
                    await response;
                    return written;
                  }
                  if (
                    args[2] === id &&
                    args[3].startsWith(delayedResponse ? 'Intermediate text' : finalText)
                  ) {
                    const written = delayedResponse
                      ? await updateNative.call(this, ...args)
                      : undefined;
                    started();
                    await wait;
                    if (written) return written;
                  }
                  return updateNative.call(this, ...args);
                });
              const final = f.engine.broker.call(
                input.job,
                'edit_comment',
                { id, body: delayedResponse ? 'Intermediate text' : finalText },
                'delayed-final',
              );
              try {
                await entered;
                const temporary = f.engine.broker.call(
                  input.job,
                  'edit_comment',
                  { id, body: delayedResponse ? finalText : 'Intermediate text' },
                  'temporary',
                );
                if (crossedEditOrder) {
                  await temporaryApplied;
                  release();
                  await final;
                  releaseResponse();
                }
                await temporary;
              } finally {
                release();
                await final;
                delayed.mockRestore();
              }
              if (variant.endsWith('missing edit start')) {
                const removed = f.store.db
                  .prepare(
                    "DELETE FROM events WHERE task_id=? AND type='operation.started' AND json_extract(data,'$.operationId') GLOB ?",
                  )
                  .run(task.id, '*:' + input.job.id + ':edit_comment:temporary:*');
                expect(removed.changes).toBe(1);
              }
              if (missingEditCompletion) {
                const removed = f.store.db
                  .prepare(
                    "DELETE FROM events WHERE task_id=? AND type='operation.completed' AND json_extract(data,'$.operationId') GLOB ?",
                  )
                  .run(task.id, '*:' + input.job.id + ':edit_comment:temporary:*');
                expect(removed.changes).toBe(1);
              }
              if (laterMissingEditCompletion) {
                await laterEdit();
                const removed = f.store.db
                  .prepare(
                    "DELETE FROM events WHERE task_id=? AND type='operation.completed' AND json_extract(data,'$.operationId') GLOB ?",
                  )
                  .run(task.id, '*:' + input.job.id + ':edit_comment:later-edit:*');
                expect(removed.changes).toBe(1);
                const handle = current().review!;
                const comment = (await provider.getReview(ref, handle)).comments.find(
                  (entry) => entry.id === id,
                )!;
                await provider.updateComment(
                  ref,
                  handle,
                  id,
                  comment.body.replace('Later text', finalText),
                );
              }
              const native = await provider.getReview(ref, current().review!);
              expect(native.comments.find((comment) => comment.id === id)?.body).toContain(
                finalText,
              );
            };
            if (overlappingEdition) {
              if (overlappingCount) {
                for (let i = 1; i <= overlappingCount; i++)
                  await overlap(i, i === overlappingCount);
              } else await overlap(1, delayedResponse);
              if (mixedEditOrdering || variant.includes('matching response ordering'))
                await overlap(2, true);
              if (variant.includes('matching write ordering')) await overlap(2, false);
            }
            if (variant.endsWith('with restored edition')) {
              await f.engine.broker.call(input.job, 'edit_comment', {
                id: findings[1].id,
                body: 'Temporary version',
              });
              await f.engine.broker.call(input.job, 'edit_comment', {
                id: findings[1].id,
                body:
                  publicationSize === 11
                    ? 'New partial finding published version 1'
                    : 'New partial finding 1',
              });
            }
          }
          if (anotherFinding)
            await f.engine.broker.call(input.job, 'add_comment', {
              key: 'another-finding',
              body: 'Another published finding',
              path: 'feature',
              line: 1,
            });
          if (verifyLegacyFinding && !oldPublication) {
            const scratch = (await f.engine.broker.call(input.job, 'add_comment', {
              key: 'only-a-draft',
              body: 'Removed before publication',
              path: 'feature',
              line: 1,
            })) as { id: string };
            await f.engine.broker.call(input.job, 'remove_comment', {
              id: scratch.id,
              outcome: 'withdrawn',
              reason: 'Draft observation was disproved',
            });
          }
        }
        return {
          status: fullMarkerless ? 'completed' : 'incomplete',
          summary: 'Observed the updated finding',
          checkedHead: input.task.revision!.head,
        };
      });
      await runWorkerTurn();
      expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls + 1);
      const input = f.agentRuntime.run.mock.calls[calls][0];
      expect(input.job).toMatchObject({ kind: 'review', role: 'reviewer' });
      expect(input.task.revision?.base).toBe(recheckBase);
      expect(input.prompt).toContain(
        editedAfterConversion
          ? 'Edited summary after clean handoff'
          : 'Edited after the plan was accepted',
      );
      expect(input.prompt).not.toContain('Revised plan for the same worker');
      expect(admissions()).toBe(previousAdmissions);
      if (laterMissingEditCompletion) {
        expect(current()).toMatchObject({ state: 'needs_input', reviewFinished: false });
        await expect(f.engine.publish(task.id)).rejects.toMatchObject({
          code: 'publication_unavailable',
        });
        await runWorkerTurn();
        expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls + 1);
        const handle = current().review!;
        expect((await provider.getReview(ref, handle)).status).toBe('draft');
        return;
      }
      if (partialAfterRecheck) {
        expect(current().state).toBe('awaiting_publication');
        if (frozenInstructions)
          await f.daddy.settings(group.id, {
            instructions: { daddy: {}, worker: { prompt: 'Initial queued instruction' } },
          });
        if (legacyPartialQueued) {
          const route = f.engine.prAction.bind(f.engine);
          vi.spyOn(f.engine, 'prAction').mockImplementationOnce((...args) => {
            const action = route(...args);
            return action.kind === 'repair' ? { kind: 'fix-findings' } : action;
          });
        }
        const beforeBaseline = variant.endsWith('before publish baseline restart');
        const lostResponse = variant.endsWith('after lost publish response restart');
        const publishNative = DemoProvider.prototype.publish;
        const nativeWrites =
          beforeBaseline || lostResponse ? vi.spyOn(DemoProvider.prototype, 'publish') : undefined;
        if (lostResponse)
          nativeWrites?.mockImplementationOnce(async function (this: DemoProvider, ...args) {
            await publishNative.call(this, ...args);
            throw new Error('Publish response lost');
          });
        try {
          if (beforeBaseline || lostResponse) {
            const setSetting = f.store.setSetting.bind(f.store);
            const baseline = beforeBaseline
              ? vi.spyOn(f.store, 'setSetting').mockImplementation((key, value) => {
                  if (key.startsWith('review.publish-content:'))
                    throw new Error('Stopped before saving the publication baseline');
                  setSetting(key, value);
                })
              : undefined;
            try {
              await expect(f.engine.publish(task.id)).rejects.toThrow(
                beforeBaseline ? 'Stopped before saving' : 'Publish response lost',
              );
            } finally {
              baseline?.mockRestore();
            }
            expect(nativeWrites).toHaveBeenCalledTimes(Number(lostResponse));
          }
          if (legacyPartialQueued) await f.engine.publish(task.id);
          else {
            const reopened = new Store(join(f.dir, 'state.sqlite'));
            try {
              await new Engine(reopened, () => new DemoProvider(reopened)).publish(task.id);
            } finally {
              reopened.close();
            }
          }
          if (nativeWrites) expect(nativeWrites).toHaveBeenCalledOnce();
        } finally {
          nativeWrites?.mockRestore();
        }
        if (legacyPartialQueued) {
          expect(current().fixingMergeConflict).toBeFalsy();
          f.store.saveTask({ ...current(), feedbackRecheck: true });
          const reopened = new Store(join(f.dir, 'state.sqlite'));
          try {
            const engine = new Engine(reopened, () => new DemoProvider(reopened));
            engine.recoverInterruptedJobs();
            engine.recoverLostFixes();
          } finally {
            reopened.close();
          }
        }

        const userText = 'Please keep the appendix in this correction';
        let queuedChat: Job | undefined;
        if (queuedUserMessage) {
          await f.engine.chat(task.id, 'author', userText);
          queuedChat = f.store.activeJobs(task.id).find((job) => job.kind === 'chat');
          expect(queuedChat).toBeTruthy();
          const reopened = new Store(join(f.dir, 'state.sqlite'));
          try {
            new Engine(reopened, () => new DemoProvider(reopened)).recoverInterruptedJobs();
          } finally {
            reopened.close();
          }
        }
        let actualBase = lastBase;
        if (queuedBaseAdvance) {
          const previousBase = pr.base;
          writeFileSync(join(source, 'feature'), 'advance while fix is queued\n');
          await command('commit', '-am', 'advance after partial publication');
          actualBase = untrustedBase
            ? await command(
                'commit-tree',
                'HEAD^{tree}',
                '-p',
                previousBase + '^',
                '-m',
                'diverging target history',
              )
            : await command('rev-parse', 'HEAD');
          vi.spyOn(f.engine, 'provider').mockImplementation(() =>
            Object.assign(new DemoProvider(f.store), {
              targetAdvanced: async (_ref: unknown, from: string, to: string) =>
                command('merge-base', '--is-ancestor', from, to).then(
                  () => true,
                  () => false,
                ),
            }),
          );
          expect(previousBase).not.toBe(actualBase);
          update({
            base: actualBase,
            start: actualBase,
            ...(replacedHeadBeforeAdmission && { head: actualBase }),
          });
        }
        if (frozenInstructions) {
          expect(f.store.activeJobs(task.id)[0].instructions?.prompt).toBe(
            'Initial queued instruction',
          );
          await f.daddy.settings(group.id, {
            instructions: { daddy: {}, worker: { prompt: 'Instruction for later jobs' } },
          });
        }
        if (targetBranchChanged) update({ targetBranch: 'release-fixture' });
        if (untrustedBase || replacedHeadBeforeAdmission || targetBranchChanged) {
          await runWorkerTurn();
          expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls + 1);
          if (!targetBranchChanged)
            expect(f.store.jobs(task.id).at(-1)?.errorCode).toBe('stale_revision');
          let earlierFindingId: string | undefined;
          let staleReviewId: string | undefined;
          const reviewId = current().conflictFeedback?.reviewId ?? current().review?.id;
          const originalPublication = f.store.setting<NonNullable<typeof input.task.feedback>>(
            'demo-review:' + reviewId,
          );
          const deletedId =
            legacyEmptyFeedback || discardedDraft
              ? f.store.setting<NonNullable<typeof input.task.feedback>>('demo-review:' + reviewId)
                  ?.comments[0].id
              : undefined;
          const secondDeletedId = twoMissing ? originalPublication!.comments.at(-1)!.id : undefined;
          if (legacyEmptyFeedback) expect(deletedId).toBeTruthy();
          if (
            oldPublication &&
            (!uniqueMarkerless || nativeSummary) &&
            (!directIdentity || variant.includes('without snapshot')) &&
            !variant.endsWith('with stored snapshot')
          ) {
            expect(reviewId).toBeTruthy();
            f.store.db
              .prepare(
                "UPDATE events SET data=json_remove(data,'$.snapshot') WHERE task_id=? AND type='review.findings_published' AND json_extract(data,'$.reviewId')=?",
              )
              .run(task.id, reviewId!);
          }
          const editDivergedFinding = () => {
            const key = 'demo-review:' + reviewId;
            const snapshot = f.store.setting<NonNullable<typeof input.task.feedback>>(key)!;
            if (
              ambiguousIdentity ||
              lostPublication ||
              (uniqueMarkerless && !nativeSummary) ||
              directHandle ||
              directUrl ||
              exactFresh ||
              freshSummary ||
              (draftOnlyAfterCI && !variant.endsWith('and original summary'))
            )
              snapshot.body = 'Externally edited summary';
            if (deletedFinding || (legacyEmptyFeedback && !freshTextAfterCI))
              snapshot.comments.shift();
            else snapshot.comments[0].body = 'Edited after base divergence';
            if (twoMissing)
              snapshot.comments = snapshot.comments.filter(({ id }) => id !== secondDeletedId);
            if (
              variant.endsWith('with changed visible text') ||
              variant.endsWith('with two changed visible texts')
            )
              snapshot.comments.find(
                ({ id }) => id === originalPublication!.comments[50].id,
              )!.body = 'Updated visible text';
            if (variant.endsWith('with two changed visible texts'))
              snapshot.comments.find(
                ({ id }) => id === originalPublication!.comments[secondChangedVisible].id,
              )!.body = 'Updated second visible text';
            if (variant.includes('missing edit result'))
              snapshot.comments.find(
                ({ id }) => id === originalPublication!.comments[50].id,
              )!.body = originalPublication!.comments[50].body;
            if (variant.includes('matching old editions')) {
              snapshot.comments.find(
                ({ id }) => id === originalPublication!.comments[50].id,
              )!.body = originalPublication!.comments[50].body;
              snapshot.comments.find(
                ({ id }) => id === originalPublication!.comments[51].id,
              )!.body = originalPublication!.comments[51].body;
              for (const index of [1, 2]) {
                const id = originalPublication!.comments[index].id;
                const versions = f.store.db
                  .prepare(
                    "SELECT json_extract(result,'$.body') AS body FROM operations WHERE task_id=? AND id GLOB '*:edit_comment:*' AND json_extract(result,'$.id')=?",
                  )
                  .all(task.id, id);
                const old = versions.find(({ body }) =>
                  String(body).startsWith('Initial temporary text'),
                );
                expect(old).toBeTruthy();
                snapshot.comments.find((c) => c.id === id)!.body = String(old!.body);
              }
            }
            if (variant.endsWith('visible findings'))
              snapshot.comments = snapshot.comments.slice(
                0,
                variant.endsWith('one visible findings') ? 1 : 2,
              );
            f.store.setSetting(key, snapshot);
          };
          if (
            (editedDivergence || deletedFinding || legacyEmptyFeedback) &&
            !editAfterReconcile &&
            !freshTextAfterCI
          )
            editDivergedFinding();
          const reopen = new Store(join(f.dir, 'state.sqlite'));
          try {
            const engine = new Engine(reopen, () => f.engine.provider(ref));
            engine.recoverInterruptedJobs();
            await engine.reconcile(task.id);
            if (legacyReconcile || legacyEmptyFeedback) {
              const old = reopen.getTask(task.id);
              if (
                legacyReconcile ||
                ambiguousIdentity ||
                uniqueMarkerless ||
                variant.endsWith('without handle')
              ) {
                delete old.feedbackRecheckReview;
                reopen.db
                  .prepare(
                    "DELETE FROM events WHERE task_id=? AND type='review.recheck_source' AND json_extract(data,'$.generation')=?",
                  )
                  .run(task.id, old.generation);
              }
              if (legacyEmptyFeedback) {
                old.feedback!.comments = old.feedback!.comments.filter(
                  ({ id }) => id !== deletedId && id !== secondDeletedId,
                );
              }
              if (variant.includes('foreign ')) {
                const earlier = {
                  ...originalPublication!,
                  comments: [],
                  revision: {
                    ...originalPublication!.revision,
                    head: variant.includes('foreign same SHA')
                      ? originalPublication!.revision.head
                      : 'different-head',
                  },
                };
                const insert = reopen.db.prepare(
                  'INSERT INTO events(id,task_id,run_id,type,data,at) VALUES (?,?,NULL,?,?,?)',
                );
                insert.run(
                  -2,
                  task.id,
                  'review.published',
                  JSON.stringify({ reviewId: 'foreign', snapshot: earlier }),
                  '1970-01-01',
                );
                insert.run(-1, task.id, 'ticket.pr_connected', '{}', '1970-01-01');
              }
              if (variant.endsWith('with two changed visible texts')) {
                const native = reopen.setting<NonNullable<typeof old.feedback>>(
                  'demo-review:' + reviewId,
                )!;
                if (variant.includes('missing edit result'))
                  expect(
                    reopen.db
                      .prepare(
                        "DELETE FROM operations WHERE task_id=? AND id GLOB '*:edit_comment:*' AND json_extract(result,'$.id')=?",
                      )
                      .run(task.id, originalPublication!.comments[50].id).changes,
                  ).toBe(1);
                old.feedback!.comments = [...native.comments];
                // Some unchanged IDs are known only from the native review. This
                // keeps the test on the path that must combine both sources.
                const ids = originalPublication!.comments.slice(60, 63).map(({ id }) => id);
                expect(
                  reopen.db
                    .prepare(
                      "DELETE FROM operations WHERE task_id=? AND id GLOB '*:comment:*' AND json_extract(result,'$.id') IN (?, ?, ?)",
                    )
                    .run(task.id, ...ids).changes,
                ).toBe(3);
              }
              if (variant.endsWith('visible findings')) {
                const expected = variant.endsWith('one visible findings') ? 1 : 2;
                const visible = reopen.setting<NonNullable<typeof old.feedback>>(
                  'demo-review:' + reviewId,
                )!.comments;
                expect(visible).toHaveLength(expected);
                old.feedback!.comments = [...visible];
                expect(old.feedback!.comments).toHaveLength(expected);
                if (variant.includes('add with edit')) {
                  const indexes = variant.includes('missing two add') ? [2, 3] : [2];
                  for (const index of indexes) {
                    const id = originalPublication!.comments[index].id;
                    expect(
                      reopen.db
                        .prepare(
                          "DELETE FROM operations WHERE task_id=? AND id GLOB '*:comment:*' AND json_extract(result,'$.id')=?",
                        )
                        .run(task.id, id).changes,
                    ).toBe(1);
                  }
                }
              }
              if (directIdentity) {
                if (legacyPartialQueued && directHandle) {
                  old.feedbackRecheck = true;
                  reopen.event(task.id, 'task.state', {
                    state: 'queued',
                    head: old.revision!.head,
                    generation: old.generation,
                    reason:
                      'Published findings changed. Independent review will check the current evidence.',
                  });
                }
                const earlier = reopen.events(task.id).findLast((event) => {
                  const snapshot = (event.data as { snapshot?: typeof old.feedback }).snapshot;
                  return (
                    event.type === 'review.published' &&
                    (!(
                      variant.includes('conflicting cached URL') ||
                      variant.includes('proven current snapshot')
                    ) ||
                      (event.data as { reviewId: string }).reviewId !== reviewId) &&
                    snapshot?.revision.base === old.feedback?.revision.base &&
                    snapshot?.revision.head === old.feedback?.revision.head &&
                    !!snapshot?.comments.length
                  );
                })!;
                expect(earlier).toBeTruthy();
                const earlierSnapshot = (
                  earlier.data as { snapshot: NonNullable<typeof old.feedback> }
                ).snapshot;
                if (
                  variant.endsWith('withdrawn draft in cache') ||
                  variant.includes('withdrawn draft beside B')
                ) {
                  const draft = withdrawnDrafts.get(
                    String((earlier.data as { reviewId: string }).reviewId),
                  )!;
                  expect(draft).toBeTruthy();
                  expect(earlierSnapshot.comments.map(({ id }) => id)).not.toContain(draft.id);
                  old.feedback!.comments = variant.includes('beside B')
                    ? [...old.feedback!.comments, draft]
                    : [draft];
                }
                if (
                  variant.includes('missing removal completion') ||
                  variant.includes('missing both removal events')
                ) {
                  expect(
                    reopen.db
                      .prepare(
                        "DELETE FROM events WHERE task_id=? AND type LIKE ? AND json_extract(data,'$.operationId') GLOB '*:remove_comment:*'",
                      )
                      .run(
                        task.id,
                        variant.includes('missing both removal events')
                          ? 'operation.%'
                          : 'operation.completed',
                      ).changes,
                  ).toBeGreaterThan(0);
                }
                if (variant.endsWith('missing only creation'))
                  reopen.db
                    .prepare(
                      "DELETE FROM events WHERE task_id=? AND type IN ('review.published','review.findings_published') AND json_extract(data,'$.reviewId')!=?",
                    )
                    .run(task.id, reviewId!);
                earlierFindingId = (earlier.data as { snapshot: NonNullable<typeof old.feedback> })
                  .snapshot.comments[0].id;
                const originalMarker = originalPublication!.body.match(
                  /<!-- (daddyloop:[^\s<>]+) -->\s*$/,
                )?.[1];
                expect(originalMarker).toBeTruthy();
                old.feedback!.body = directHandle
                  ? 'Externally edited summary'
                  : originalPublication!.body;
                if (variant.includes('with copied summary'))
                  old.feedback!.body = (
                    earlier.data as { snapshot: NonNullable<typeof old.feedback> }
                  ).snapshot.body;
                delete old.feedbackRecheckReview;
                if (directHandle)
                  old.feedbackRecheckReview = {
                    id: reviewId!,
                    revision: originalPublication!.revision,
                    marker: originalMarker!,
                  };
                if (variant.includes('conflicting cached URL')) {
                  const wrongId = '10005';
                  old.feedback!.body = originalPublication!.body;
                  old.feedback!.comments = originalPublication!.comments.slice(-1);
                  old.feedback!.url = ref.url + '#pullrequestreview-' + wrongId;
                  reopen.db
                    .prepare("UPDATE events SET data=json_set(data,'$.reviewId',?) WHERE id=?")
                    .run(wrongId, earlier.id);
                  reopen.setSetting('demo-review:' + wrongId, earlierSnapshot);
                }
                if (directUrl) {
                  old.feedback!.url = ref.url + '#pullrequestreview-10006';
                  if (variant.endsWith('and copied marker'))
                    old.feedback!.body = (
                      earlier.data as { snapshot: NonNullable<typeof old.feedback> }
                    ).snapshot.body;
                  reopen.db
                    .prepare(
                      "UPDATE events SET data=json_set(data,'$.reviewId','10006') WHERE task_id=? AND type='review.findings_published' AND json_extract(data,'$.reviewId')=?",
                    )
                    .run(task.id, reviewId!);
                  reopen.setSetting('demo-review:10006', { ...originalPublication!, comments: [] });
                }
                reopen.db
                  .prepare(
                    "DELETE FROM events WHERE task_id=? AND type='review.recheck_source' AND json_extract(data,'$.generation')=?",
                  )
                  .run(task.id, old.generation);
              }
              if (variant.includes('stale publication')) {
                const earlier = reopen.events(task.id).findLast((event) => {
                  const recorded = (event.data as { snapshot?: typeof old.feedback }).snapshot;
                  return (
                    event.type === 'review.published' &&
                    recorded?.revision.base === originalPublication!.revision.base &&
                    recorded?.revision.head === originalPublication!.revision.head &&
                    !!recorded?.comments.length
                  );
                })!;
                staleReviewId = (earlier.data as { reviewId: string }).reviewId;
                const previous = (earlier.data as { snapshot: NonNullable<typeof old.feedback> })
                  .snapshot;
                const currentMarker = originalPublication!.body.match(
                  /<!-- (daddyloop:[^\s<>]+) -->\s*$/,
                )![1];
                const oldMarker = previous.body.match(/<!-- (daddyloop:[^\s<>]+) -->\s*$/)![1];
                const moved = reopen.db
                  .prepare(
                    "UPDATE events SET type='revision.changed',data=? WHERE task_id=? AND id>? AND type='operation.started' AND json_extract(data,'$.operationId')=?",
                  )
                  .run(
                    JSON.stringify({
                      revision: { ...originalPublication!.revision, head: 'intervening-head' },
                    }),
                    task.id,
                    earlier.id,
                    currentMarker,
                  );
                expect(moved.changes).toBe(1);
                if (variant.includes('without send events'))
                  expect(
                    reopen.db
                      .prepare(
                        "DELETE FROM events WHERE task_id=? AND json_extract(data,'$.operationId')=?",
                      )
                      .run(task.id, oldMarker + ':publish').changes,
                  ).toBeGreaterThan(0);
                // Keep the old native publication fully reproducible except for its position.
                expect(
                  reopen.db
                    .prepare('SELECT status FROM operations WHERE task_id=? AND id=?')
                    .get(task.id, oldMarker + ':publish'),
                ).toMatchObject({ status: 'done' });
                reopen.setSetting(
                  'demo-review:' + (earlier.data as { reviewId: string }).reviewId,
                  previous,
                );
                reopen.setSetting(
                  'review.publish-content:' +
                    oldMarker +
                    ':publish:' +
                    previous.revision.head +
                    ':' +
                    previous.revision.base,
                  draftFingerprint(previous),
                );
                old.feedback!.body = previous.body;
                old.feedback!.comments = [];
              }
              if (variant.includes('missing B operation events')) {
                const b = originalPublication!.comments.at(-1)!;
                const removed = reopen.db
                  .prepare(
                    `DELETE FROM events WHERE task_id=? AND json_extract(data,'$.operationId') IN
                    (SELECT id FROM operations WHERE task_id=? AND status='done' AND json_extract(result,'$.id')=?)`,
                  )
                  .run(task.id, task.id, b.id);
                expect(removed.changes).toBeGreaterThan(0);
              }
              const originalOwnMarker = originalPublication!.body.match(
                /<!-- (daddyloop:[^\s<>]+) -->\s*$/,
              )?.[1];
              if (variant.includes('missing B row'))
                expect(
                  reopen.db
                    .prepare(
                      "DELETE FROM operations WHERE task_id=? AND id GLOB ? AND json_extract(result,'$.id')=?",
                    )
                    .run(
                      task.id,
                      originalOwnMarker + ':comment:*',
                      originalPublication!.comments.at(-1)!.id,
                    ).changes,
                ).toBe(1);
              if (variant.includes('lost publish event at first admission'))
                expect(
                  reopen.db
                    .prepare(
                      "DELETE FROM events WHERE task_id=? AND type='review.findings_published' AND json_extract(data,'$.reviewId')=?",
                    )
                    .run(task.id, reviewId!).changes,
                ).toBe(1);
              if (variant.includes('missing A ')) {
                const addition = reopen.db
                  .prepare(
                    "SELECT id FROM operations WHERE task_id=? AND id GLOB ? AND json_extract(result,'$.id')=?",
                  )
                  .get(task.id, originalOwnMarker + ':comment:*', deletedId!)!;
                expect(addition).toBeTruthy();
                const type = variant.includes('missing A start')
                  ? 'operation.started'
                  : variant.includes('missing A completion')
                    ? 'operation.completed'
                    : 'operation.%';
                expect(
                  reopen.db
                    .prepare(
                      "DELETE FROM events WHERE task_id=? AND type LIKE ? AND json_extract(data,'$.operationId')=?",
                    )
                    .run(task.id, type, addition.id!).changes,
                ).toBeGreaterThan(0);
              }
              if (lostPublication) {
                reopen.db
                  .prepare(
                    "DELETE FROM events WHERE task_id=? AND type IN ('review.published','review.findings_published') AND json_extract(data,'$.reviewId')=?",
                  )
                  .run(task.id, directUrl ? '10006' : reviewId!);
                const publishedRevision = originalPublication!.revision;
                // Keep this control unprovable even if the native ID survives in the outbox.
                reopen.setSetting(
                  'review.publish-content:' +
                    originalOwnMarker +
                    ':publish:' +
                    publishedRevision.head +
                    ':' +
                    publishedRevision.base,
                  'unmatched',
                );
              }
              if (variant.endsWith('and creation') || variant.endsWith('missing only creation')) {
                const deleted = reopen.db
                  .prepare(
                    "DELETE FROM operations WHERE task_id=? AND json_extract(result,'$.id')=?",
                  )
                  .run(task.id, reviewId!);
                expect(deleted.changes).toBeGreaterThan(0);
              }
              if (exactCached) {
                old.feedback = originalPublication;
                reopen.db
                  .prepare('DELETE FROM operations WHERE task_id=? AND id=?')
                  .run(task.id, old.feedbackRecheckReview!.marker + ':comment:criterion');
              }
              if (nativeSummary) {
                old.feedback = originalPublication;
                reopen.setSetting('demo-review:' + reviewId, {
                  ...originalPublication!,
                  body: 'Externally edited summary',
                  comments: [],
                });
              }
              reopen.saveTask(old);
            }
          } finally {
            reopen.close();
          }
          if (exactFresh) f.store.setSetting('demo-review:' + reviewId, originalPublication);
          if (
            freshSummary ||
            (exactCached &&
              (pendingDuringAdmission ||
                variant.endsWith('pause before proof') ||
                variant.includes('restart ') ||
                runningPause))
          )
            f.store.setSetting('demo-review:' + reviewId, {
              ...originalPublication!,
              comments: freshSummary
                ? []
                : originalPublication!.comments.map((comment) => ({
                    ...comment,
                    body: 'Edited after base divergence',
                  })),
            });
          if (exactFresh || exactCached) {
            const review = current().feedbackRecheckReview!;
            const { head, base } = review.revision;
            expect(draftFingerprint(originalPublication!)).toBe(
              f.store.setting(
                'review.publish-content:' + review.marker + ':publish:' + head + ':' + base,
              ),
            );
          }
          if (mismatchedFingerprint) {
            const old = current().feedbackRecheckReview!;
            f.store.setSetting(
              'review.publish-content:' +
                old.marker +
                ':publish:' +
                old.revision.head +
                ':' +
                old.revision.base,
              'unmatched',
            );
          }
          if (editAfterReconcile) editDivergedFinding();
          if (reviewUnavailable) {
            const key = 'demo-review:' + reviewId;
            const snapshot = f.store.setting<NonNullable<typeof input.task.feedback>>(key)!;
            f.store.setSetting(key, { ...snapshot, status: 'missing', comments: [] });
          }
          if (admittedRetry)
            f.agentRuntime.run.mockImplementationOnce(async (input) => {
              expect(input.task.feedback?.comments.map(({ id }) => id).sort()).toEqual(
                upgradeBeforeAdmission
                  ? originalPublication!.comments.map(({ id }) => id).sort()
                  : [deletedId],
              );
              const read = vi
                .spyOn(DemoProvider.prototype, 'getReview')
                .mockRejectedValueOnce(
                  new GitHubRetryError(
                    'github_read_unavailable',
                    'GitHub read failed (HTTP 503).',
                    Date.now() - 1,
                    false,
                    503,
                  ),
                );
              try {
                await expect(
                  input.onTool('read_review', {}, '503-after-admission'),
                ).rejects.toMatchObject({
                  code: 'github_read_unavailable',
                });
              } finally {
                read.mockRestore();
              }
              return {
                status: 'completed',
                checkedHead: pr.head,
                summary: 'Retry interrupted read',
              };
            });
          if (checkAccountability)
            f.agentRuntime.run.mockImplementationOnce(async (input) => ({
              status: 'completed',
              summary: 'No new findings',
              checkedHead: pr.head,
              ...(verifyLegacyFinding &&
                !variant.endsWith('without verification') && {
                  verifiedCommentIds:
                    variant.includes('confirming earlier ID') || upgradeBeforeAdmission
                      ? [earlierFindingId!]
                      : Object.values(input.job.reviewFindingIds ?? {}).flat(),
                }),
              ...(publicationSize && {
                verifiedCommentIds: (variant.endsWith('visible findings')
                  ? originalPublication!.comments.slice(
                      1,
                      variant.endsWith('one visible findings') ? 2 : 3,
                    )
                  : originalPublication!.comments
                )
                  .filter(({ id }) => id !== deletedId && id !== secondDeletedId)
                  .map(({ id }) => id),
              }),
              ...((ambiguousIdentity || lostPublication) && {
                verifiedCommentIds: input.task.feedback?.comments.map(({ id }) => id),
              }),
            }));
          if (pendingDuringAdmission || pendingBeforeAdmission) {
            f.store.saveTask({
              ...current(),
              policy: { ...current().policy, requireChecks: true },
            });
            if (wrongHandleAfterCI || variant.endsWith('queued reviewer')) {
              update({ checks: 'passing' });
              await f.engine.review(task.id);
            }
            update({ checks: pendingBeforeAdmission ? 'pending' : 'passing' });
            if (pendingDuringAdmission) {
              const read = DemoProvider.prototype.getReview;
              vi.spyOn(DemoProvider.prototype, 'getReview').mockImplementation(async function (
                this: DemoProvider,
                ...args
              ) {
                if (args[1].id === reviewId) update({ checks: 'pending' });
                return read.call(this, ...args);
              });
            }
          }
          if (
            advanceBeforeRead ||
            advanceDuringRead ||
            changeHeadDuringRead ||
            changeTargetDuringRead
          ) {
            const diverged = pr.base;
            const nextBase = await command(
              'commit-tree',
              diverged + '^{tree}',
              '-p',
              diverged,
              '-m',
              'Advance after reconciliation',
            );
            await command('merge-base', '--is-ancestor', diverged, nextBase);
            let advanced = advanceBeforeRead;
            if (advanceBeforeRead) update({ base: nextBase, start: nextBase });
            const read = DemoProvider.prototype.getReview;
            const mockedRead = vi
              .spyOn(DemoProvider.prototype, 'getReview')
              .mockImplementation(async function (this: DemoProvider, ...args) {
                const snapshot = await read.call(this, ...args);
                const [, handle] = args;
                if (!advanced && handle.id === reviewId) {
                  advanced = true;
                  if (changeHeadDuringRead) update({ head: nextBase });
                  else if (changeTargetDuringRead) update({ targetBranch: 'release' });
                  else update({ base: nextBase, start: nextBase });
                }
                // GitHub returns the pinned base from the handle with the native head.
                if (snapshot.status === 'draft')
                  return {
                    ...snapshot,
                    body: 'Review in progress.\n\n<!-- ' + handle.marker + ' -->',
                    revision: { ...handle.revision, head: snapshot.revision.head },
                  };
                return snapshot;
              });
            restoreReviewRead = () => mockedRead.mockRestore();
          }
          if (hiddenB && !bDisappears)
            f.store.setSetting('demo-review:' + reviewId, {
              ...originalPublication!,
              comments: [],
            });
          if (
            variant.endsWith('unrelated review 503') ||
            variant.includes('proven current snapshot')
          ) {
            const wrong = f.store
              .events(task.id)
              .findLast(
                (e) =>
                  e.type === 'review.published' &&
                  (e.data as { reviewId?: string }).reviewId !== reviewId &&
                  (e.data as { snapshot?: typeof originalPublication }).snapshot?.revision.base ===
                    originalPublication!.revision.base,
              )!;
            const data = wrong.data as {
              reviewId: string;
              snapshot: NonNullable<typeof originalPublication>;
            };
            const marker = data.snapshot.body.match(/<!-- (daddyloop:[^\s<>]+) -->\s*$/)![1];
            f.store.db
              .prepare("UPDATE events SET type='review.findings_published',data=? WHERE id=?")
              .run(
                JSON.stringify({
                  reviewId: data.reviewId,
                  revision: data.snapshot.revision,
                  comments: 1,
                }),
                wrong.id,
              );
            f.store.setSetting(
              'review.publish-content:' +
                marker +
                ':publish:' +
                data.snapshot.revision.head +
                ':' +
                data.snapshot.revision.base,
              draftFingerprint(data.snapshot),
            );
            if (variant.includes('unrelated changed summary')) {
              f.store.setSetting('demo-review:' + data.reviewId, {
                ...data.snapshot,
                body: 'Externally edited unrelated summary',
              });
            }
            if (variant.endsWith('unrelated review 503')) {
              const native = DemoProvider.prototype.getReview;
              const unavailable = vi
                .spyOn(DemoProvider.prototype, 'getReview')
                .mockImplementation(async function (this: DemoProvider, ...args) {
                  if (args[1].id === data.reviewId)
                    throw new GitHubRetryError(
                      'github_read_unavailable',
                      'Unrelated review unavailable',
                      Date.now() - 1,
                      false,
                      503,
                    );
                  return native.call(this, ...args);
                });
              restoreReviewRead = () => unavailable.mockRestore();
              if (variant.includes('after admission unrelated review')) {
                await f.engine.review(task.id);
                const admitted = f.store.claim((job) => job.taskId === task.id)!;
                await f.engine.refreshFeedbackForReview(
                  admitted,
                  await f.engine.provider(ref).getPR(ref),
                );
                expect(
                  f.store
                    .events(task.id)
                    .findLast((event) => event.type === 'review.feedback_admitted')?.data,
                ).toMatchObject({
                  publicationEvidence: true,
                });
                const opened = new Store(join(f.dir, 'state.sqlite'));
                try {
                  new Engine(opened, () => new DemoProvider(opened)).recoverInterruptedJobs();
                } finally {
                  opened.close();
                }
                await f.engine.review(task.id, true);
              }
            }
          }
          if (variant.includes('legacy publicationEvidence')) {
            await f.engine.review(task.id);
            const admitted = f.store.claim((job) => job.taskId === task.id)!;
            const cached = current();
            // The old selector preferred the URL at admission. Run the same
            // writer with that source and reopen the resulting legacy rows.
            delete cached.feedbackRecheckReview;
            f.store.saveTask(cached);
            await f.engine.refreshFeedbackForReview(
              admitted,
              await f.engine.provider(ref).getPR(ref),
            );
            const receipt = f.store
              .events(task.id)
              .findLast((e) => e.type === 'review.feedback_admitted')!;
            expect(receipt.data).toMatchObject({
              publicationEvidence: true,
              review: { id: '10005' },
              comments: [expect.objectContaining({ id: earlierFindingId })],
            });
            f.store.db
              .prepare("UPDATE events SET data=json_remove(data,'$.recheckEventId') WHERE id=?")
              .run(receipt.id);
            const reopened = new Store(join(f.dir, 'state.sqlite'));
            try {
              new Engine(reopened, () => new DemoProvider(reopened)).recoverInterruptedJobs();
            } finally {
              reopened.close();
            }
            await f.engine.review(task.id, true);
          }
          const readPastRevision = staleReviewId
            ? vi.spyOn(DemoProvider.prototype, 'getReview')
            : undefined;
          if (bDisappears)
            f.store.setSetting('demo-review:' + reviewId, {
              ...originalPublication!,
              body: 'Changed native summary',
              comments: [],
            });
          if (earlyReadRetry || admittedRetry || retryOnFeedbackRead || legacyEarlyRetry) {
            await f.engine.review(task.id);
            const [job] = f.store.activeJobs(task.id);
            const error = new GitHubRetryError(
              'github_read_unavailable',
              'GitHub read failed (HTTP 503).',
              Date.now() - 1,
              false,
              503,
            );
            if (earlyReadRetry || legacyEarlyRetry) {
              vi.spyOn(DemoProvider.prototype, 'getPR').mockRejectedValueOnce(error);
            }
            const failingRead = retryOnFeedbackRead
              ? vi.spyOn(DemoProvider.prototype, 'getReview').mockRejectedValueOnce(error)
              : undefined;
            await runWorkerTurn();
            failingRead?.mockRestore();
            vi.mocked(DemoProvider.prototype.getPR).mockRestore?.();
            expect(f.store.activeJobs(task.id)).toMatchObject([{ id: job.id, status: 'queued' }]);
            const reopened = new Store(join(f.dir, 'state.sqlite'));
            try {
              if (legacyAdmission)
                reopened.db
                  .prepare(
                    "UPDATE events SET data=json_remove(data,'$.selectionVerified','$.publicationEvidence') WHERE task_id=? AND run_id=? AND type='review.feedback_admitted'",
                  )
                  .run(task.id, job.id);
              if (legacyEarlyRetry) {
                const started = reopened.activeJobs(task.id)[0].startedAt!;
                reopened.db
                  .prepare("UPDATE jobs SET data=json_remove(data,'$.reviewClaimId') WHERE id=?")
                  .run(job.id);
                reopened.db
                  .prepare(
                    "UPDATE events SET at=? WHERE run_id=? AND type='job.queued' AND json_extract(data,'$.error') IS NOT NULL",
                  )
                  .run(
                    variant.includes('equal time')
                      ? started
                      : new Date(Date.parse(started) + 1).toISOString(),
                    job.id,
                  );
              }
              expect(reopened.activeJobs(task.id)[0].id).toBe(job.id);
              if (nativeSummary)
                reopened.setSetting('demo-review:' + reviewId, {
                  ...originalPublication!,
                  comments: [],
                });
              if (variant.includes('then reclaimed before restart')) {
                expect(
                  reopened.claim((job) => job.taskId === task.id && job.kind === 'review'),
                ).toBeTruthy();
                const engine = new Engine(reopened, () => new DemoProvider(reopened));
                engine.recoverInterruptedJobs();
                await engine.review(task.id, true);
              }
            } finally {
              reopened.close();
            }
          }
          if (variant.endsWith('pause before proof') || variant.endsWith('503 session pause')) {
            await f.daddy.pause(group.id);
            await f.daddy.resume(group.id);
          }
          if (claimRestart) {
            await f.engine.review(task.id);
            if (
              variant.includes('after claim restart') ||
              variant.includes('after admission start')
            ) {
              const claimed = f.store.claim(
                (job) => job.taskId === task.id && job.kind === 'review',
              )!;
              expect(claimed).toBeTruthy();
              if (variant.includes('after admission start'))
                f.store.event(
                  task.id,
                  'review.feedback_admission_started',
                  { reviewClaimId: claimed.reviewClaimId },
                  claimed.id,
                );
            }
            const reopened = new Store(join(f.dir, 'state.sqlite'));
            try {
              const engine = new Engine(reopened, () => new DemoProvider(reopened));
              engine.recoverInterruptedJobs();
              if (!reopened.busy(task.id)) await engine.review(task.id, true);
            } finally {
              reopened.close();
            }
          }
          if (runningPause) {
            await f.engine.review(task.id);
            const job = f.store.claim((job) => job.taskId === task.id && job.kind === 'review')!;
            const ready = await f.engine.refreshFeedbackForReview(job, pr);
            expect(ready?.feedback?.comments.map(({ id }) => id)).toEqual([deletedId]);
            if (variant.endsWith('task pause')) {
              await f.engine.action(task.id, 'pause');
              await f.engine.action(task.id, 'resume');
              if (!f.store.busy(task.id)) await f.engine.review(task.id, true);
            } else {
              await f.daddy.pause(group.id);
              await f.daddy.resume(group.id);
            }
          }
          if (wrongHandleAfterRetry || oldAdmission) {
            await f.engine.review(task.id);
            const [job] = f.store.activeJobs(task.id);
            if (variant.includes('repeated ')) {
              const retry = vi
                .spyOn(DemoProvider.prototype, 'getPR')
                .mockRejectedValueOnce(
                  new GitHubRetryError(
                    'github_read_unavailable',
                    'GitHub read failed (HTTP 503).',
                    Date.now() - 1,
                    false,
                    503,
                  ),
                );
              await runWorkerTurn();
              retry.mockRestore();
            }
            const read = vi
              .spyOn(f.engine, 'refreshFeedbackForReview')
              .mockImplementationOnce(async () => {
                const old = current();
                const earlier = f.store
                  .events(task.id)
                  .findLast(
                    (event) =>
                      event.type === 'review.published' &&
                      (event.data as { snapshot?: typeof old.feedback }).snapshot?.revision.base ===
                        old.feedback?.revision.base,
                  )!;
                const { reviewId: id, snapshot } = earlier.data as {
                  reviewId: string;
                  snapshot: NonNullable<typeof old.feedback>;
                };
                old.feedback = snapshot;
                old.feedbackRecheckReview = {
                  id,
                  revision: snapshot.revision,
                  marker: variant.includes('old selectionVerified')
                    ? snapshot.body.match(/<!-- (daddyloop:[^\s<>]+) -->\s*$/)![1]
                    : '',
                };
                f.store.saveTask(old);
                if (oldAdmission)
                  f.store.event(
                    task.id,
                    'review.feedback_admitted',
                    {
                      generation: old.generation,
                      target: reviewTarget(old),
                      review: old.feedbackRecheckReview,
                      comments: snapshot.comments,
                      ...(variant.includes('old selectionVerified') && { selectionVerified: true }),
                    },
                    job.id,
                  );
                throw new GitHubRetryError(
                  'github_read_unavailable',
                  'GitHub read failed (HTTP 503).',
                  Date.now() - 1,
                  false,
                  503,
                );
              });
            await runWorkerTurn();
            read.mockRestore();
            expect(f.store.activeJobs(task.id)).toMatchObject([{ id: job.id, status: 'queued' }]);
            const reopened = new Store(join(f.dir, 'state.sqlite'));
            try {
              if (variant.includes('lost publish event')) {
                const marker = originalPublication!.body.match(
                  /<!-- (daddyloop:[^\s<>]+) -->\s*$/,
                )![1];
                expect(
                  reopened.db
                    .prepare('SELECT status FROM operations WHERE task_id=? AND id=?')
                    .get(task.id, marker + ':publish'),
                ).toMatchObject({ status: 'done' });
                expect(
                  reopened.db
                    .prepare(
                      "DELETE FROM events WHERE task_id=? AND type='review.findings_published' AND json_extract(data,'$.reviewId')=?",
                    )
                    .run(task.id, reviewId!).changes,
                ).toBe(1);
              }
              if (variant.includes('missing publish row and events')) {
                const marker = originalPublication!.body.match(
                  /<!-- (daddyloop:[^\s<>]+) -->\s*$/,
                )![1];
                const refusal = reopened.db
                  .prepare(
                    "SELECT id FROM events WHERE task_id=? AND type='operation.refused' AND json_extract(data,'$.operationId')=?",
                  )
                  .get(task.id, marker + ':publish');
                expect(
                  reopened.db
                    .prepare(
                      "DELETE FROM events WHERE task_id=? AND json_extract(data,'$.operationId')=? AND id>?",
                    )
                    .run(task.id, marker + ':publish', refusal?.id ?? 0).changes,
                ).toBeGreaterThan(0);
              }
              if (variant.includes('missing publish row')) {
                const marker = originalPublication!.body.match(
                  /<!-- (daddyloop:[^\s<>]+) -->\s*$/,
                )![1];
                expect(
                  reopened.db
                    .prepare('DELETE FROM operations WHERE task_id=? AND id=?')
                    .run(task.id, marker + ':publish').changes,
                ).toBe(1);
              }
              if (
                variant.includes('missing creation row') ||
                variant.includes('missing publish events')
              ) {
                const marker = originalPublication!.body.match(
                  /<!-- (daddyloop:[^\s<>]+) -->\s*$/,
                )![1];
                const removed = variant.includes('missing creation row')
                  ? reopened.db
                      .prepare('DELETE FROM operations WHERE task_id=? AND id=?')
                      .run(task.id, marker)
                  : reopened.db
                      .prepare(
                        "DELETE FROM events WHERE task_id=? AND json_extract(data,'$.operationId')=?",
                      )
                      .run(task.id, marker + ':publish');
                expect(removed.changes).toBeGreaterThan(0);
              }
              if (variant.includes('repeated ')) {
                const receipts = reopened
                  .events(task.id)
                  .filter(
                    (event) =>
                      event.runId === job.id &&
                      event.type === 'job.queued' &&
                      (event.data as { error?: string }).error,
                  );
                expect(receipts).toHaveLength(2);
                const row = reopened.activeJobs(task.id)[0];
                reopened.db
                  .prepare('UPDATE events SET at=? WHERE id=?')
                  .run(
                    variant.includes('equal time')
                      ? row.startedAt!
                      : new Date(
                          Date.parse(row.startedAt!) +
                            (variant.includes('backwards time') ? 1 : -1),
                        ).toISOString(),
                    receipts[0].id,
                  );
                if (variant.endsWith('retry event missing'))
                  reopened.db.prepare('DELETE FROM events WHERE id=?').run(receipts[1].id);
                // Emulate the previous writer, which had no per-claim ID.
                reopened.db
                  .prepare("UPDATE jobs SET data=json_remove(data,'$.reviewClaimId') WHERE id=?")
                  .run(job.id);
              }
              if (variant.endsWith('missing retry event')) {
                const removed = reopened.db
                  .prepare(
                    "DELETE FROM events WHERE task_id=? AND run_id=? AND type='job.queued' AND json_extract(data,'$.error') IS NOT NULL",
                  )
                  .run(task.id, job.id);
                expect(removed.changes).toBe(1);
              }
              expect(reopened.activeJobs(task.id)[0]).toMatchObject({
                id: job.id,
                status: 'queued',
              });
            } finally {
              reopened.close();
            }
          }
          if (variant.includes('restart ') && exactCached) {
            await f.engine.review(task.id);
            const job = f.store.claim((job) => job.taskId === task.id && job.kind === 'review')!;
            if (variant.endsWith('restart after admission'))
              await f.engine.refreshFeedbackForReview(job, pr);
            const reopened = new Store(join(f.dir, 'state.sqlite'));
            try {
              const engine = new Engine(reopened, () => new DemoProvider(reopened));
              engine.recoverInterruptedJobs();
              expect(reopened.getTask(task.id).state).toBe('needs_input');
              await engine.review(task.id, true);
            } finally {
              reopened.close();
            }
          }
          await runWorkerTurn();
          if (changeHeadDuringRead || changeTargetDuringRead) {
            expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls + 1);
            expect(f.store.jobs(task.id).at(-1)?.errorCode).toBe('stale_revision');
            return;
          }
          if (advanceDuringRead) {
            expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls + 1);
            await f.engine.reconcile(task.id);
            await runWorkerTurn();
          }
          if (pendingDuringAdmission || pendingBeforeAdmission) {
            expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls + 1);
            expect(current().state).toBe('awaiting_review_checks');
            if (wrongHandleAfterCI || draftOnlyAfterCI) {
              const db = new Store(join(f.dir, 'state.sqlite'));
              try {
                const old = db.getTask(task.id);
                if (wrongHandleAfterCI) {
                  db.db
                    .prepare(
                      "DELETE FROM events WHERE task_id=? AND type='review.checks_before_feedback'",
                    )
                    .run(task.id);
                  const earlier = db.events(task.id).findLast((event) => {
                    const snapshot = (event.data as { snapshot?: typeof old.feedback }).snapshot;
                    return (
                      event.type === 'review.published' &&
                      snapshot?.revision.base === old.feedback?.revision.base &&
                      snapshot?.revision.head === old.feedback?.revision.head &&
                      !!snapshot?.comments.length
                    );
                  })!;
                  expect(earlier).toBeTruthy();
                  const { reviewId: id, snapshot } = earlier.data as {
                    reviewId: string;
                    snapshot: NonNullable<typeof old.feedback>;
                  };
                  old.feedback = snapshot;
                  old.feedbackRecheckReview = { id, revision: snapshot.revision, marker: '' };
                } else old.feedback!.comments = [staleDraft!];
                db.saveTask(old);
              } finally {
                db.close();
              }
            }
            if (staleDraftDuringCI || staleTextDuringCI) {
              const db = new Store(join(f.dir, 'state.sqlite'));
              try {
                const old = db.getTask(task.id);
                expect(old.state).toBe('awaiting_review_checks');
                if (staleDraftDuringCI) old.feedback!.comments.push(staleDraft!);
                else old.feedback!.comments[0].body = 'Working draft only';
                db.saveTask(old);
              } finally {
                db.close();
              }
              if (freshTextAfterCI) editDivergedFinding();
            }
            if (variant.includes('repeated poll')) {
              const jobs = f.store.jobs(task.id).length;
              await f.engine.review(task.id);
              expect(f.store.jobs(task.id)).toHaveLength(jobs);
              expect(current().state).toBe('awaiting_review_checks');
            }
            if (variant.endsWith('pause after proof')) {
              await f.daddy.pause(group.id);
              await f.daddy.resume(group.id);
            }
            if (variant.endsWith('session pauses after proof')) {
              for (let i = 0; i < 2; i++) {
                await f.daddy.pause(group.id);
                await f.daddy.resume(group.id);
              }
            }
            if (variant.endsWith('task pause after proof')) {
              await f.engine.action(task.id, 'pause');
              await f.engine.action(task.id, 'resume');
            }
            if (variant.endsWith('profile change after proof'))
              await f.engine.setTaskAgent(task.id, 'author', {
                engine: 'claude',
                model: 'sonnet',
                effort: 'high',
              });
            const changeProfile = () =>
              f.engine.setTaskAgent(task.id, 'author', {
                engine: 'claude',
                model: 'sonnet',
                effort: 'high',
              });
            if (variant.endsWith('profile before task pause')) await changeProfile();
            if (
              variant.includes('profile inside task pause') ||
              variant.endsWith('profile before task pause') ||
              variant.includes('before early CI task pause')
            ) {
              await f.engine.action(task.id, 'pause');
              if (variant.endsWith('profile inside task pause')) await changeProfile();
              await f.engine.action(task.id, 'resume');
            }
            if (variant.endsWith('legacy profile after proof')) {
              await changeProfile();
              f.store.db
                .prepare(
                  "UPDATE events SET data=json_remove(data,'$.generation','$.previousGeneration') WHERE task_id=? AND type='agents.updated'",
                )
                .run(task.id);
              f.store.db
                .prepare(
                  "UPDATE events SET data=json_remove(data,'$.selectionVerified','$.publicationEvidence') WHERE task_id=? AND type='review.checks_after_feedback'",
                )
                .run(task.id);
            }
            let question = variant.includes('rollback quoted')
              ? `Which authorization "rule"${variant.includes('quoted multiline') ? '\n' : ' '}should I verify?`
              : variant.includes('rollback multiline')
                ? 'Which authorization rule\nshould I verify?'
                : variant.includes('redacted')
                  ? 'Which authorization rule should I verify?'
                  : 'Which correction should I verify?';
            if (variant.includes('chat interrupted after proof')) {
              const continuity = variant.match(/continuity (.*?) without verification/)?.[1];
              const ownerOrder = variant.match(/question owner (.*?) without verification/)?.[1];
              const interruptions =
                continuity === 'profile without restart'
                  ? 1
                  : variant.includes('legacy restart twice')
                    ? 3
                    : variant.includes('after proof twice')
                      ? 2
                      : 1;
              const codexRollback = variant.includes('codex rollback');

              const chatRole = variant.includes('reviewer chat') ? 'reviewer' : 'author';
              const profileOrder = variant.match(
                /question profile (.*?) without verification/,
              )?.[1];
              const missingProfileEvidence = profileOrder?.endsWith('without evidence');
              const staleProfileRequest = profileOrder?.startsWith('saved stale request');
              const legacyProfile = profileOrder?.startsWith('legacy ');
              if (
                (profileOrder?.includes('during') &&
                  (!legacyProfile || profileOrder === 'legacy during')) ||
                profileOrder === 'unchanged'
              ) {
                // Exercise the held admission receipt independently of the direct source.
                f.store.db
                  .prepare("DELETE FROM events WHERE task_id=? AND type='review.recheck_source'")
                  .run(task.id);
              }
              const coordinate = async (
                control: (tool: SessionInput['onTool']) => Promise<void>,
              ) => {
                f.daddy.chat(group.id, 'Manage the paused review');
                f.runtime.runSession.mockImplementationOnce(async ({ onTool }) => {
                  await control(onTool);
                  return { status: 'completed', summary: 'Updated', checkedHead: '' };
                });
                await f.daddy.tick();
                await vi.waitFor(() =>
                  expect(f.store.daddyJobs(group.id).at(-1)?.status).toBe('completed'),
                );
              };
              const rollbackOrder = variant.match(/history (.*?) without verification/)?.[1];
              const profile = {
                engine: 'codex' as const,
                model: 'gpt-5.6-sol',
                effort: 'medium' as const,
              };
              const legacyProfileChange = (store: Store, writeEvent: boolean) => {
                // main's idle author setter saved the task before emitting its unversioned event.
                const saved = store.getTask(task.id);
                new Engine(store, () => new DemoProvider(store)).applyAuthorProfile(saved, profile);
                if (saved.workerRequest) saved.workerRequest.profile = profile;
                saved.contextVersion++;
                saved.generation++;
                store.saveTask(saved);
                if (writeEvent) store.event(task.id, 'agents.updated', { role: 'author', profile });
              };
              const pauseQuestion = async () => {
                if (continuity?.startsWith('session')) {
                  await f.daddy.pause(group.id);
                  await f.daddy.resume(group.id);
                } else {
                  await f.engine.action(task.id, 'pause');
                  await f.engine.action(task.id, 'resume');
                }
              };
              const expectQuestionReminder = (store: Store, task: Task) => {
                expect(task.inputRequest?.runId).toBe(questionRun);
                const revision = task.revision;
                expect(taskRequestKey(store, task)).toBe(
                  questionRun +
                    ':' +
                    JSON.stringify([
                      task.generation,
                      revision?.head,
                      revision?.base,
                      revision?.start,
                      revision?.revisionId,
                    ]),
                );
              };
              let requestKey: string | undefined;
              let questionRun: string | undefined;
              const finishChat = async (role: 'author' | 'reviewer', replacement?: string) => {
                await f.engine.chat(task.id, role, 'Explain current CI status');
                const chat = f.store.claim((job) => job.taskId === task.id && job.kind === 'chat')!;
                const status = replacement ? 'needs_input' : 'completed';
                await f.engine.completeJob(chat, {
                  status,
                  checkedHead: pr.head,
                  summary: 'Checks are pending',
                  question: replacement,
                });
                f.store.saveJob({
                  ...chat,
                  status: 'completed',
                  finishedAt: new Date().toISOString(),
                });
                return chat.id;
              };
              for (let i = 0; i < interruptions; i++) {
                await f.engine.chat(task.id, chatRole, 'Explain the saved work');
                const running = f.store.claim(
                  (job) => job.taskId === task.id && job.kind === 'chat',
                )!;
                expect(running).toBeTruthy();
                if (i > 0 && continuity === 'cancelled chat')
                  await f.engine.chat(task.id, chatRole, 'Any update on checks?');
                const opened = new Store(join(f.dir, 'state.sqlite'));
                try {
                  if (
                    i > 0 &&
                    variant.includes('legacy restart') &&
                    !(i === 1 && rollbackOrder === 'current first')
                  ) {
                    // The recovery handler on a8bda4b8 saves these separately.
                    const previous = opened.getTask(task.id);
                    const interrupted = running;
                    const reason =
                      'Server restarted during this run. Its external effects must be reconciled before retry.';
                    opened.saveJob({
                      ...interrupted,
                      status: 'failed',
                      error: reason,
                      errorCode: 'server_restarted',
                      finishedAt: new Date().toISOString(),
                    });
                    opened.cancelJobs(task.id);
                    const cut =
                      i === interruptions - 1
                        ? variant.match(/ cut (.*?) without/)?.[1]
                        : i === 1
                          ? rollbackOrder?.match(/^first cut (.*)/)?.[1]
                          : undefined;
                    if (cut !== 'before save')
                      opened.saveTask({
                        ...previous,
                        inputRequest: undefined,
                        reason,
                        generation: previous.generation + 1,
                        resumeState: codexRollback ? previous.state : 'awaiting_review_checks',
                      });
                    if (cut !== 'before save' && cut !== 'after save')
                      opened.event(task.id, 'task.state', {
                        state: 'needs_input',
                        previousState: 'needs_input',
                        reason,
                        head: previous.revision!.head,
                        generation: previous.generation + 1,
                      });
                    if (!cut) opened.event(task.id, 'job.interrupted', {}, interrupted.id);
                  }
                  if (
                    (i === 1 && rollbackOrder === 'legacy profile between') ||
                    (i === interruptions - 1 && rollbackOrder?.startsWith('legacy profile after'))
                  )
                    legacyProfileChange(opened, !rollbackOrder?.endsWith('without event'));
                  if (
                    i === interruptions - 1 ||
                    !variant.includes('legacy restart') ||
                    i === 0 ||
                    (i === 1 &&
                      ['current first', 'recovered between'].includes(rollbackOrder ?? ''))
                  )
                    new Engine(opened, () => new DemoProvider(opened)).recoverInterruptedJobs();
                } finally {
                  opened.close();
                }
                if (i === 0 && variant.includes('intervening question')) {
                  await f.engine.chat(
                    task.id,
                    profileOrder || codexRollback ? chatRole : 'author',
                    'Ask the human',
                  );
                  const queuedQuestion = f.store
                    .activeJobs(task.id)
                    .find((job) => job.kind === 'chat')!;
                  f.agentRuntime.run.mockReset();
                  f.agentRuntime.run.mockImplementationOnce(async (input) => {
                    const result = {
                      status: 'needs_input' as const,
                      checkedHead: pr.head,
                      summary: 'Question pending',
                      question,
                      verifiedCommentIds: [],
                      disputedCommentIds: [],
                    };
                    if (codexRollback) {
                      const runtime = new CodexRuntime({
                        executable: process.execPath,
                        args: [
                          resolve('tests/fixtures/fake-codex.mjs'),
                          'question',
                          '',
                          JSON.stringify(result),
                        ],
                        timeoutMs: 5000,
                      });
                      return runtime.run(input);
                    }
                    input.onEvent('runtime.item', {
                      type: 'agentMessage',
                      phase: 'final_answer',
                      text: JSON.stringify(result),
                    });
                    return result;
                  });
                  await runWorkerTurn();
                  expect(current().inputRequest?.runId, current().reason).toBe(queuedQuestion.id);
                  if (variant.includes('redacted')) {
                    const event = f.store
                      .events(task.id)
                      .find((e) => e.runId === queuedQuestion.id && e.type === 'runtime.item');
                    expect(event?.data).toMatchObject({
                      text: expect.stringContaining('authorization [REDACTED]'),
                    });
                  }
                  questionRun = queuedQuestion.id;
                  if (variant.includes('main question')) {
                    // main state() links the accepted question through the event's run_id.
                    f.store.db
                      .prepare(
                        "UPDATE events SET data=json_remove(data,'$.inputRunId') WHERE type='task.state' AND run_id=?",
                      )
                      .run(queuedQuestion.id);
                  }
                  if (rollbackOrder === 'profile before')
                    await f.engine.setTaskAgent(task.id, 'author', profile);
                  requestKey = taskRequestKey(f.store, current());
                  expect(requestKey).toBeTruthy();
                  if (continuity === 'completed chat') {
                    await finishChat(chatRole);
                    expect(current().inputRequest?.runId).toBe(questionRun);
                  }
                  if (ownerOrder) {
                    const other = chatRole === 'author' ? 'reviewer' : 'author';
                    if (ownerOrder.includes('profile before')) legacyProfileChange(f.store, true);
                    if (ownerOrder.startsWith('same') || ownerOrder.startsWith('mixed'))
                      await finishChat(chatRole);
                    if (ownerOrder.startsWith('other') || ownerOrder.startsWith('mixed'))
                      await finishChat(other);
                    expect(current().inputRequest?.runId).toBe(questionRun);
                    if (ownerOrder.endsWith('replaced question')) {
                      question = 'Which correction in the CI log should I verify?';
                      questionRun = await finishChat(other, question);
                      expect(current().inputRequest?.runId).toBe(questionRun);
                      expect(taskRequestKey(f.store, current())).not.toBe(requestKey);
                      requestKey = taskRequestKey(f.store, current());
                      expect(requestKey).toBeTruthy();
                    }
                    if (ownerOrder.includes('profile after')) legacyProfileChange(f.store, true);
                  }
                  if (continuity === 'profile then task pause') {
                    await f.engine.action(task.id, 'pause');
                    legacyProfileChange(f.store, true);
                    await f.engine.action(task.id, 'resume');
                  } else if (continuity?.startsWith('profile')) {
                    legacyProfileChange(f.store, true);
                    if (continuity === 'profile without restart') {
                      const reopened = new Store(join(f.dir, 'state.sqlite'));
                      try {
                        new Engine(
                          reopened,
                          () => new DemoProvider(reopened),
                        ).recoverInterruptedJobs();
                      } finally {
                        reopened.close();
                      }
                    }
                  }
                  if (continuity?.endsWith('pause before')) await pauseQuestion();
                }
                if (i === 0 && variant.includes('pause explicit retry')) {
                  if (variant.includes('session pause')) {
                    await f.daddy.pause(group.id);
                    await f.daddy.resume(group.id);
                  } else {
                    await f.engine.action(task.id, 'pause');
                    await f.engine.action(task.id, 'resume');
                  }
                }
              }
              if (continuity?.endsWith('pause after')) await pauseQuestion();
              if (rollbackOrder?.endsWith('without event')) {
                expect(current().inputRequest).toBeUndefined();
                expect(taskRequestKey(f.store, current())).toBeUndefined();
                expect(f.store.activeJobs(task.id)).toHaveLength(0);
                return;
              }
              if (rollbackOrder === 'first cut after save')
                f.store.db
                  .prepare("DELETE FROM events WHERE task_id=? AND type='review.recheck_source'")
                  .run(task.id);
              if (profileOrder) {
                const oldSetProfile = (effort: 'medium' | 'max') => {
                  // a8bda4b8 setTaskAgent saved a new generation without rebinding the request.
                  const saved = current();
                  const profile = { engine: 'codex' as const, model: 'gpt-5.6-sol', effort };
                  f.engine.applyAuthorProfile(saved, profile);
                  if (saved.workerRequest) saved.workerRequest.profile = profile;
                  saved.contextVersion++;
                  saved.generation++;
                  f.store.saveTask(saved);
                  f.store.event(task.id, 'agents.updated', { role: 'author', profile });
                };
                await coordinate(async (tool) => {
                  const setProfile = (effort: 'medium' | 'max') =>
                    tool(
                      'set_worker_model',
                      {
                        taskId: task.id,
                        profile: { engine: 'codex', model: 'gpt-5.6-sol', effort },
                      },
                      `profile-${effort}`,
                    );
                  if (profileOrder === 'legacy idle') {
                    oldSetProfile('medium');
                    return;
                  }
                  if (profileOrder === 'before') await setProfile('medium');
                  await tool(
                    'pause_task',
                    { taskId: task.id, reason: 'Pausing this review' },
                    'pause',
                  );
                  if (legacyProfile) {
                    oldSetProfile('medium');
                    if (profileOrder === 'legacy twice during') oldSetProfile('max');
                    if (!missingProfileEvidence)
                      new Engine(f.store, () => new DemoProvider(f.store)).recoverInterruptedJobs();
                  } else if (profileOrder.includes('during')) await setProfile('medium');
                  if (profileOrder === 'twice during') await setProfile('max');
                  if (!legacyProfile || !missingProfileEvidence)
                    await tool('resume_task', { taskId: task.id }, 'resume');
                  if (profileOrder === 'after') await setProfile('medium');
                });
                if (staleProfileRequest) {
                  // The old setter advanced the task while saving the previous request generation.
                  const saved = current();
                  expect(saved.inputRequest?.runId).toBe(questionRun);
                  saved.inputRequest!.generation = saved.generation - 1;
                  f.store.saveTask(saved);
                }
                if (missingProfileEvidence)
                  f.store.db
                    .prepare("DELETE FROM events WHERE task_id=? AND type='agents.updated'")
                    .run(task.id);
                const reopened = new Store(join(f.dir, 'state.sqlite'));
                try {
                  new Engine(reopened, () => new DemoProvider(reopened)).recoverInterruptedJobs();
                  if ((staleProfileRequest || legacyProfile) && missingProfileEvidence) {
                    expect(taskRequestKey(reopened, reopened.getTask(task.id))).toBeUndefined();
                    return;
                  }
                  expectQuestionReminder(reopened, reopened.getTask(task.id));
                } finally {
                  reopened.close();
                }
              } else if (questionRun && variant.includes('task pause'))
                await f.engine.action(task.id, 'pause');
              if (!profileOrder && questionRun && variant.includes('session pause')) {
                await f.daddy.pause(group.id);
                await f.daddy.resume(group.id);
              } else if (!profileOrder) await f.engine.action(task.id, 'resume');
              if (questionRun) {
                expectQuestionReminder(f.store, current());
                if (variant.includes('coordinator retry')) expect(current().reason).toBe(question);
              }
            }
            vi.mocked(DemoProvider.prototype.getReview).mockRestore?.();
            update({ checks: 'passing' });
            if (variant.includes('ordinary resume')) {
              if (variant.includes('intervening question')) {
                (f.worker as unknown as { lastPoll: number }).lastPoll = 0;
                await runWorkerTurn();
                expect(f.agentRuntime.run).toHaveBeenCalledTimes(1);

                expect(current()).toMatchObject({ state: 'needs_input', reason: question });
                expect(current().inputRequest).toBeTruthy();
                if (variant.includes('coordinator retry')) {
                  f.agentRuntime.run.mockReset();
                  f.daddy.chat(group.id, 'Verify the review decision');
                  f.runtime.runSession.mockImplementationOnce(async (input) => {
                    expect(
                      await input.onTool('read_task', { taskId: task.id }, 'read'),
                    ).toMatchObject({
                      task: {
                        blocker: {
                          question: redact(question),
                        },
                      },
                    });
                    await expect(
                      input.onTool('retry_review', { taskId: task.id }, 'retry'),
                    ).rejects.toMatchObject({ code: 'review_clarification_required' });
                    expect(f.store.activeJobs(task.id)).toHaveLength(0);
                    await input.onTool(
                      'retry_review',
                      {
                        taskId: task.id,
                        clarification: 'Verify finding A',
                      },
                      'clarify',
                    );
                    return { status: 'completed', summary: 'Clarified', checkedHead: '' };
                  });
                  await f.daddy.tick();
                  await vi.waitFor(() => expect(f.store.activeJobs(task.id)).toHaveLength(1));
                  if (variant.includes('during without evidence')) {
                    await runWorkerTurn();
                    expect(f.agentRuntime.run).not.toHaveBeenCalled();
                    expect(current().state).toBe('needs_input');
                    return;
                  }
                  f.agentRuntime.run.mockImplementationOnce(async (input) => {
                    expect(input.task.feedback?.comments).toEqual([
                      expect.objectContaining({
                        id: deletedId,
                        body: 'Edited after base divergence',
                      }),
                    ]);
                    return {
                      status: 'completed',
                      summary: 'Verified A',
                      checkedHead: pr.head,
                      verifiedCommentIds: Object.values(input.job.reviewFindingIds ?? {}).flat(),
                    };
                  });
                  await runWorkerTurn();
                  expect(current().state, current().reason).toBe('awaiting_publication');
                  expect(current().latestClarification?.text).toBe('Verify finding A');
                }
                return;
              }
              expect(current().state, current().reason).toBe('awaiting_review_checks');
              // Let the actual worker poll this passing CI revision.
              (f.worker as unknown as { lastPoll: number }).lastPoll = 0;
            } else await f.engine.review(task.id, variant.includes('after proof twice'));

            if (variant.includes('early CI twice')) {
              update({ checks: 'pending' });
              await runWorkerTurn();
              expect(current().state).toBe('awaiting_review_checks');
              const reopened = new Store(join(f.dir, 'state.sqlite'));
              try {
                expect(
                  reopened
                    .events(task.id)
                    .filter((event) => event.type === 'review.checks_before_feedback'),
                ).toHaveLength(2);
              } finally {
                reopened.close();
              }
              update({ checks: 'passing' });
              await f.engine.review(task.id);
            }
            await runWorkerTurn();
          }
          if (readPastRevision) {
            expect(
              readPastRevision.mock.calls.some(([, handle]) => handle.id === staleReviewId),
            ).toBe(false);
          }
          if (
            ambiguousIdentity ||
            variant.includes('legacy publicationEvidence') ||
            lostPublication ||
            mismatchedFingerprint ||
            (draftOnlyAfterCI && !hasConfirmedDraftReplacement)
          ) {
            expect(current().state).toBe('needs_input');
            expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls + 1);
            return;
          }
          if (checkAccountability) {
            if (reviewUnavailable) {
              expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls + 2);
              expect(f.store.jobs(task.id).at(-1)?.status).toBe('completed');
              const native = await new DemoProvider(f.store).getReview(
                prRef(current()),
                current().review!,
              );
              expect(native.status).toBe('draft');
            }
            if (
              verifyLegacyFinding &&
              !variant.includes('confirming earlier ID') &&
              !variant.includes('through first admission') &&
              !variant.endsWith('without verification') &&
              !variant.endsWith('visible findings')
            )
              expect(current().state, current().reason).toBe('awaiting_publication');
            else {
              expect(current().state).toBe('needs_input');
              expect(current().reason).toContain('previously published findings');
            }
          }
          const next = f.agentRuntime.run.mock.calls[calls + 1 + Number(admittedRetry)]?.[0];
          if (legacyEmptyFeedback || discardedDraft) {
            const restored = next?.task.feedback?.comments ?? [];
            expect(restored).toHaveLength(publicationSize || (anotherFinding ? 2 : 1));
            expect(restored.map(({ id }) => id)).toContain(deletedId);
            if (publicationSize) {
              const contents = (comments: typeof restored) =>
                comments.map(({ id, body }) => [id, body]).sort(([a], [b]) => a.localeCompare(b));
              expect(contents(restored)).toEqual(
                contents(
                  originalPublication!.comments.map((comment, index) => {
                    if (
                      variant.includes('missing edit result') ||
                      variant.includes('matching old editions')
                    )
                      return (
                        f.store
                          .setting<NonNullable<typeof originalPublication>>(
                            'demo-review:' + reviewId,
                          )!
                          .comments.find(({ id }) => id === comment.id) ?? comment
                      );
                    return (variant.endsWith('with changed visible text') ||
                      variant.endsWith('with two changed visible texts')) &&
                      (index === 50 ||
                        (index === secondChangedVisible &&
                          variant.endsWith('with two changed visible texts')))
                      ? {
                          ...comment,
                          body:
                            index === 50 ? 'Updated visible text' : 'Updated second visible text',
                        }
                      : comment;
                  }),
                ),
              );
            }
            if (publicationSize === 11)
              expect(restored.map(({ body }) => body.split('\n')[0]).sort()).toEqual(
                Array.from(
                  { length: 11 },
                  (_, i) => 'New partial finding published version ' + i,
                ).sort(),
              );
            expect(next?.prompt).not.toContain('Removed before publication');
            expect(next?.prompt).not.toContain('Working draft only');
            expect(next?.prompt).not.toContain('Disproved draft finding');
          }
          if (untrustedBase || replacedHeadBeforeAdmission) {
            expect(next?.job).toMatchObject({ role: 'reviewer', kind: 'review' });
            expect(next?.task.revision?.head).toBe(pr.head);
            expect(next?.task.revision?.base).toBe(pr.base);
            if (untrustedBase)
              expect(next?.prompt).toContain(
                editedDivergence ||
                  freshTextAfterCI ||
                  (exactCached &&
                    (pendingDuringAdmission ||
                      variant.endsWith('pause before proof') ||
                      variant.includes('restart ') ||
                      runningPause))
                  ? 'Edited after base divergence'
                  : 'New partial finding',
              );
          } else expect(next).toBeUndefined();
          return;
        }
        if (queuedUserMessage)
          f.agentRuntime.run.mockImplementationOnce(async (input) => ({
            status: 'completed',
            checkedHead: input.task.revision!.head,
            summary: 'Acknowledged the appendix',
          }));
        f.agentRuntime.run.mockImplementationOnce(async (input) => {
          expect(await git(['rev-parse', 'MERGE_HEAD'], input.cwd)).toBe(actualBase);
          if (queuedBaseAdvance) {
            writeFileSync(join(input.cwd, 'feature'), 'fix after promotion\n');
            return { status: 'completed', summary: 'Saved promoted correction', checkedHead: b };
          }
          return {
            status: 'incomplete',
            summary: 'Observed the prepared conflict',
            checkedHead: b,
          };
        });
        await runWorkerTurn();
        if (queuedUserMessage) {
          const reopened = new Store(join(f.dir, 'state.sqlite'));
          try {
            new Engine(reopened, () => new DemoProvider(reopened)).recoverInterruptedJobs();
            expect(
              reopened
                .activeJobs(task.id)
                .map((job) => job.kind)
                .sort(),
            ).toEqual(['chat', 'fix']);
          } finally {
            reopened.close();
          }
          await runWorkerTurn();
          await runWorkerTurn();
          const runs = f.agentRuntime.run.mock.calls.slice(calls + 1).map(([input]) => input);
          expect(runs.map((input) => input.job.kind)).toEqual(['chat', 'fix']);
          expect(runs[0].job.id).toBe(queuedChat!.id);
          expect(runs[0].prompt).toContain(userText);
          expect(runs[1].task.fixingMergeConflict).toBe(true);
          return;
        }
        if (
          (legacyPartialQueued || queuedBaseAdvance) &&
          f.agentRuntime.run.mock.calls.length === calls + 1
        )
          await runWorkerTurn();
        if (queuedBaseAdvance && f.agentRuntime.run.mock.calls.length === calls + 1)
          await runWorkerTurn();
        expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls + 2);
        const next = f.agentRuntime.run.mock.calls[calls + 1][0];
        expect(next.job).toMatchObject({ kind: 'fix', role: 'author' });
        expect(next.task.fixingMergeConflict).toBe(true);
        expect(next.prompt).toContain('New partial finding');
        if (frozenInstructions) {
          expect(taskSession(next).instructions).toContain('Initial queued instruction');
          expect(taskSession(next).instructions).not.toContain('Instruction for later jobs');
        }
        if (queuedBaseAdvance) {
          expect(current().state, current().reason).toBe('awaiting_push');
          const saved = current().pendingAuthorHead!;
          expect(await git(['show', '-s', '--format=%P', saved], current().authorWorktree!)).toBe(
            b + ' ' + actualBase,
          );
          const reopened = new Store(join(f.dir, 'state.sqlite'));
          try {
            const engine = new Engine(reopened, () => new DemoProvider(reopened));
            engine.recoverInterruptedJobs();
            expect(reopened.activeJobs(task.id)).toHaveLength(0);
            await engine.submitSavedFix(task.id, async (t, head) => {
              await f.checkouts.pushSavedFix(t, head);
              update({ head, mergeConflict: false, mergeable: true });
            });
          } finally {
            reopened.close();
          }
          await runWorkerTurn();
          const reviewer = f.agentRuntime.run.mock.calls[calls + 2][0];
          expect(reviewer.job).toMatchObject({ kind: 'review', role: 'reviewer' });
          expect(reviewer.task.revision?.head).toBe(saved);
        } else {
          expect(current().reason).toBe('Observed the prepared conflict');
        }
      }
      return;
    }
    const checkPlanHistory =
      newConflict || movedAtPublication || variant === 'conflict at third publication';
    const examples = (prompt: string) =>
      JSON.parse(prompt.slice(prompt.indexOf('\n{'), prompt.indexOf('\n\nCurrent instruction')))
        .repeatedReviewCriteria?.fixes;
    let third: string | undefined;
    if (finalConflict || newConflict) {
      expect(current().conflictFeedback?.snapshot.comments[0]?.body).toContain('third failure');
      if (advancedOutcome === 'clean before quota') {
        const [original] = f.store.activeJobs(task.id);
        const reopened = new Store(join(f.dir, 'state.sqlite'));
        try {
          await repeatAfterQuota(new Engine(reopened, () => localProvider(reopened)), original);
        } finally {
          reopened.close();
        }
      }
      const call = f.agentRuntime.run.mock.calls.length;
      if (stopStage) {
        const [original] = f.store.activeJobs(task.id);
        const working = stopStage.endsWith('working');
        const resource = recoveryEntry === 'resource recovery';
        const manualPause = recoveryEntry === 'explicit task pause';
        const serviceStop = recoveryEntry === 'worker stop';
        const autoPoll = recoveryEntry === 'poll after 503';
        const advanceAfterResume = recoveryEntry === 'resume before advance';
        const sameBase = recoveryEntry === 'resume on same base';
        const changedPublication = recoveryEntry === 'publication edited after resume';
        const liveFile = join(f.dir, 'state.sqlite');
        const copyPath = join(f.dir, 'admission.sqlite');
        const attemptSave = f.store.event.bind(f.store);
        const event = vi.spyOn(f.store, 'event').mockImplementation((...args) => {
          const snapshot = args[0] === task.id && args[1] === 'author.feedback_snapshot';
          if (snapshot && stopStage.endsWith('before snapshot'))
            f.store.db.prepare('VACUUM INTO ?').run(copyPath);
          const value = attemptSave(...args);
          if (snapshot && stopStage.endsWith('after snapshot'))
            f.store.db.prepare('VACUUM INTO ?').run(copyPath);
          return value;
        });
        let resourceOK = true;
        let release!: () => void;
        const blocked = new Promise<void>((resolve) => (release = resolve));
        f.agentRuntime.run.mockImplementationOnce(async (input) => {
          if (working) {
            writeFileSync(join(input.cwd, 'in-progress'), 'Preserved work\n');
            await blocked;
          }
          return {
            status: 'needs_input',
            summary: 'Stopped',
            question: 'Continue?',
            checkedHead: b,
          };
        });
        if (working) {
          let stopped: Promise<void> | undefined;
          const worker = new Worker(
            f.engine,
            f.checkouts,
            f.agentRuntime,
            f.agentRuntime,
            () => ({ ...healthy(), ok: resourceOK, reasons: resourceOK ? [] : ['Low memory'] }),
            Infinity,
          );
          try {
            await worker.tick();
            await vi.waitFor(() => expect(f.agentRuntime.run).toHaveBeenCalledTimes(call + 1));
            if (manualPause) {
              await f.engine.action(task.id, 'pause');
              await f.daddy.pause(group.id);
              await f.daddy.settings(group.id, {
                instructions: { daddy: {}, worker: { prompt: 'Instructions after task pause' } },
              });
              await f.daddy.resume(group.id);
            } else if (serviceStop) {
              stopped = worker.stop();
              await vi.waitFor(() => expect(current().state).toBe('needs_input'));
            } else {
              resourceOK = false;
              await worker.tick();
            }
          } finally {
            release();
            await (stopped ?? worker.stop());
            event.mockRestore();
          }
        } else {
          try {
            await runWorkerTurn();
          } finally {
            event.mockRestore();
          }
        }
        if (!advanceAfterResume && !sameBase)
          await advanceCleanTarget('Advance while delivery is interrupted');
        const recovered = new Store(working ? liveFile : copyPath);
        recovered.setSetting('demo-pr:' + ref.number, pr);
        const recoveredProvider = localProvider(recovered);
        const unavailable = new GitHubRetryError(
          'github_read_unavailable',
          'Temporary provider failure',
          Date.now(),
          false,
          503,
        );
        const compare = vi.spyOn(recoveredProvider, 'targetAdvanced');
        if (autoPoll) compare.mockRejectedValueOnce(unavailable);
        const engine = new Engine(recovered, () => recoveredProvider);
        const worker = new Worker(engine, f.checkouts, f.agentRuntime, f.agentRuntime, healthy, 0);
        const coordinator = new Daddy(
          engine,
          f.workspaces,
          f.tickets,
          worker,
          f.runtime,
          healthy,
          catalogue,
          f.context,
        );
        const turn = async () => {
          await worker.tick();
          await worker.waitForGroup(group.id);
        };
        try {
          engine.recoverInterruptedJobs();
          const operations = operationRows(recovered);
          const initial = recovered.getTask(task.id);
          expect(initial.state).toBe(manualPause ? 'paused' : 'needs_input');
          if (resource) {
            await coordinator.tick();
            await vi.waitFor(() => {
              const resumed = recovered.getTask(task.id);
              expect(resumed.state, resumed.reason).toBe('fixing');
              expect(resumed.resourcePause).toBeUndefined();
            });
          } else if (!autoPoll) {
            coordinator.chat(group.id, 'Resume the interrupted fix');
            const job = recovered.daddyJobs(group.id).at(-1)!;
            const resume = () =>
              coordinator.call(
                job,
                'resume_task',
                { taskId: task.id },
                'resume-author',
                new AbortController().signal,
              );
            if (reviewWrite?.endsWith('current add')) {
              await expect(resume()).rejects.toMatchObject({ code: 'stale_revision' });
              const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 65_000);
              try {
                await turn();
                await turn();
              } finally {
                clock.mockRestore();
              }
              expect(recovered.activeJobs(task.id)).toHaveLength(0);
              expect(recovered.getTask(task.id).state).toBe('needs_input');
              expect(operationRows(recovered)).toEqual(operations);
              expect(failedWrites).toHaveBeenCalledOnce();
              return;
            }
            await resume();
            await resume();
          } else {
            await turn();
            expect(compare).toHaveBeenCalledOnce();
            expect(recovered.activeJobs(task.id)).toHaveLength(0);
            expect(recovered.getTask(task.id).state).toBe('needs_input');
          }
          if (advanceAfterResume) {
            await advanceCleanTarget('Advance after resume queues the fix');
            recovered.setSetting('demo-pr:' + ref.number, pr);
          }
          if (!autoPoll) expect(recovered.activeJobs(task.id)).toHaveLength(1);
          const resumedCall = f.agentRuntime.run.mock.calls.length;
          if (changedPublication) {
            const review = initial.review!;
            const snapshot = await recoveredProvider.getReview(ref, review);
            recovered.setSetting('demo-review:' + review.id, {
              ...snapshot,
              body: 'Summary edited while the continuation waited',
            });
            const saved = recovered.events(task.id).filter((e) => e.type === 'author.fixes_saved');
            await turn();
            expect(f.agentRuntime.run).toHaveBeenCalledTimes(resumedCall);
            expect(recovered.getTask(task.id)).toMatchObject({
              state: 'queued',
              feedbackRecheck: { head: b },
            });
            expect(
              recovered.events(task.id).filter((e) => e.type === 'author.fixes_saved'),
            ).toEqual(saved);
            await engine.review(task.id);
            f.agentRuntime.run.mockResolvedValueOnce({
              status: 'needs_input',
              summary: 'Observed',
              checkedHead: b,
            });
            await turn();
            const [reviewer] = f.agentRuntime.run.mock.calls[resumedCall];
            expect(reviewer.job).toMatchObject({ kind: 'review', role: 'reviewer' });
            expect(reviewer.prompt).toContain('Summary edited while the continuation waited');
            expect(operationRows(recovered)).toEqual(operations);
            return;
          }
          f.agentRuntime.run.mockImplementationOnce(async (input) => {
            expect(input.job).toMatchObject({ kind: 'fix', input: original.input });
            expect(input.job.instructions).toEqual(
              manualPause ? { prompt: 'Instructions after task pause' } : original.instructions,
            );
            expect(taskSession(input).instructions).toContain(
              manualPause ? 'Instructions after task pause' : original.instructions!.prompt!,
            );
            expect(input.cwd).toBe(t.authorWorktree);
            expect(input.prompt).toContain('Revised plan for the same worker');
            expect(input.prompt).toContain('third failure');
            expect(examples(input.prompt)).toMatchObject([
              {
                from: base,
                to: a,
                workerReport: 'first fix',
                findings: [{ body: expect.stringContaining('first failure') }],
              },
              {
                from: merge,
                to: b,
                workerReport: 'second fix',
                findings: [{ body: expect.stringContaining('second failure') }],
              },
            ]);
            if (working)
              expect(readFileSync(join(input.cwd, 'in-progress'), 'utf8')).toBe('Preserved work\n');
            writeFileSync(join(input.cwd, 'feature'), 'Third fix after restart\n');
            return { status: 'completed', summary: 'Recovered fix', checkedHead: b };
          });
          const clock = autoPoll
            ? vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 32_000)
            : undefined;
          try {
            await turn();
            if (f.agentRuntime.run.mock.calls.length === resumedCall) await turn();
          } finally {
            clock?.mockRestore();
          }
          expect(f.agentRuntime.run).toHaveBeenCalledTimes(resumedCall + 1);
          const saved = recovered.getTask(task.id);
          expect(saved.state, saved.reason).toBe('awaiting_push');
          const head = saved.pendingAuthorHead!;
          expect(await git(['show', '-s', '--format=%P', head], saved.authorWorktree!)).toBe(b);
          const submit = vi.fn(async (savedTask: Task, sha: string) => {
            await f.checkouts.pushSavedFix(savedTask, sha);
            if (serviceStop) throw new Error('Connection lost after local push');
            recovered.setSetting('demo-pr:' + ref.number, { ...pr, head: sha });
          });
          await engine.submitSavedFix(task.id, submit);
          if (serviceStop) {
            expect(recovered.getTask(task.id).state).toBe('awaiting_push');
            expect(
              recovered
                .events(task.id)
                .filter((e) => e.type === 'author.fix_confirmed')
                .some((e) => (e.data as { revision: { head: string } }).revision.head === head),
            ).toBe(false);
            const confirmed = new Store(liveFile);
            try {
              const engine = new Engine(confirmed, () => localProvider(confirmed));
              engine.recoverInterruptedJobs();
              await engine.submitSavedFix(task.id, submit);
              confirmed.setSetting('demo-pr:' + ref.number, { ...pr, head });
              await engine.reconcile(task.id);
            } finally {
              confirmed.close();
            }
          }
          expect(submit).toHaveBeenCalledOnce();
          const events = recovered.events(task.id);
          expect(events.filter((e) => e.type === 'review.architect_requested')).toHaveLength(1);
          expect(
            events.filter(
              (e) =>
                e.type === 'author.fixes_saved' &&
                e.runId === f.agentRuntime.run.mock.calls[resumedCall][0].job.id,
            ),
          ).toHaveLength(1);
          expect(
            events.filter(
              (e) =>
                e.type === 'author.fix_confirmed' &&
                (e.data as { revision: { head: string } }).revision.head === head,
            ),
          ).toHaveLength(1);
          expect(recovered.jobs(task.id).find(({ id }) => id === original.id)?.status).toBe(
            working ? 'cancelled' : 'failed',
          );
          await engine.review(task.id);
          f.agentRuntime.run.mockResolvedValueOnce({
            status: 'needs_input',
            summary: 'Observed',
            checkedHead: head,
          });
          await turn();
          const reviewer = f.agentRuntime.run.mock.calls[resumedCall + 1][0];
          expect(reviewer.job).toMatchObject({ kind: 'review', role: 'reviewer' });
          expect(reviewer.task.revision?.head).toBe(head);
          expect(reviewer.cwd).not.toBe(t.authorWorktree);
          if (reviewWrite) expect(operationRows(recovered)).toEqual(operations);
        } finally {
          if (reviewWrite)
            expect(failedWrites).toHaveBeenCalledTimes(reviewWrite.endsWith('and add') ? 2 : 1);
          await coordinator.stop();
          await worker.stop();
          recovered.close();
        }
        return;
      }
      if (afterQuestion) {
        f.agentRuntime.run.mockResolvedValueOnce({
          status: 'needs_input',
          checkedHead: b,
          question: 'Which queue?',
          summary: 'Waiting for an answer',
        });
        await runWorkerTurn();
        expect(current()).toMatchObject({ state: 'needs_input', reason: 'Which queue?' });
        if (answerAfterPoll) {
          const reopened = new Store(join(f.dir, 'state.sqlite'));
          try {
            const provider = localProvider(reopened);
            const unavailable = new GitHubRetryError(
              'github_read_unavailable',
              'Temporary provider failure',
              Date.now(),
              false,
              503,
            );
            const compare = vi.fn(provider.targetAdvanced).mockRejectedValueOnce(unavailable);
            const resumed = new Engine(reopened, () =>
              Object.assign(provider, { targetAdvanced: compare }),
            );
            resumed.recoverInterruptedJobs();
            await advanceCleanTarget('Advance the clean target before answering');
            await expect(resumed.reconcile(task.id)).rejects.toBe(unavailable);
            expect(current()).toMatchObject({ state: 'needs_input', reason: 'Which queue?' });
            await resumed.reconcile(task.id);
            expect(compare).toHaveBeenCalledTimes(2);
            expect(current()).toMatchObject({ state: 'needs_input', reason: 'Which queue?' });
            await resumed.chat(task.id, 'author', 'Use queue A');
          } finally {
            reopened.close();
          }
        } else {
          f.daddy.chat(group.id, 'Use queue A');
          const coordinator = f.store.daddyJobs(group.id).at(-1)!;
          const answer = () =>
            f.daddy.call(
              coordinator,
              'message_worker',
              { taskId: task.id, instruction: 'Use queue A' },
              'answer-worker',
              new AbortController().signal,
            );
          await answer();
          await answer();
        }
        expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix', input: 'Use queue A' }]);
        if (advancedOutcome === 'clean with edited answer' || withdrawnAfterAnswer) {
          if (withdrawnAfterAnswer) {
            const handle = current().review!;
            const snapshot = await provider.getReview(ref, handle);
            f.store.setSetting('demo-review:' + handle.id, { ...snapshot, status: 'missing' });
          } else await editAcceptedPublication();
          await runWorkerTurn();
          expect(f.agentRuntime.run).toHaveBeenCalledTimes(call + 1);
          expect(current(), current().reason).toMatchObject({
            state: 'queued',
            feedbackRecheck: { head: b },
          });
          await f.engine.review(task.id);
          f.agentRuntime.run.mockImplementationOnce(async (input) => {
            expect(input.job).toMatchObject({ kind: 'review', role: 'reviewer' });
            expect(input.task.revision?.head).toBe(b);
            if (!withdrawnAfterAnswer)
              expect(input.prompt).toContain('Edited after the plan was accepted');
            return { status: 'needs_input', summary: 'Observed changed review', checkedHead: b };
          });
          await runWorkerTurn();
          expect(f.agentRuntime.run, current().reason).toHaveBeenCalledTimes(call + 2);
          return;
        }
      }
      if (markerlessFull && variant.endsWith('edited before saving')) {
        const { reviewId, snapshot } = current().conflictFeedback!;
        expect(snapshot.body).toBe('Plain external summary');
        const commit = vi.spyOn(f.checkouts, 'commitFix');
        const push = vi.spyOn(f.checkouts, 'pushSavedFix');
        f.agentRuntime.run.mockImplementationOnce(async ({ job }) => {
          expect(job.kind).toBe('fix');
          const key = 'demo-review:' + reviewId;
          const published = f.store.setting<typeof snapshot>(key)!;
          f.store.setSetting(key, {
            ...published,
            body: 'Edited after the conflict worker started',
          });
          return { status: 'completed', summary: 'Resolved conflict', checkedHead: b };
        });
        await runWorkerTurn();
        await runWorkerTurn();
        expect(f.agentRuntime.run).toHaveBeenCalledTimes(call + 1);
        expect(current()).toMatchObject({
          state: 'needs_input',
          reason: expect.stringContaining('published review changed'),
        });
        expect(commit).not.toHaveBeenCalled();
        expect(push).not.toHaveBeenCalled();
        return;
      }
      third = await fix('third fix', false, 'third failure');
      if (afterQuestion || pollDuringFix || queueEvent === 'resource pause') {
        const receipts = f.store
          .events(task.id)
          .filter(
            (event) =>
              event.type === 'author.fix_confirmed' &&
              (event.data as { revision: { head: string } }).revision.head === third,
          );
        expect(receipts).toHaveLength(1);
      }
      if (afterQuestion) {
        const [answer] = f.agentRuntime.run.mock.calls[call + 1];
        expect(answer.cwd).toBe(t.authorWorktree);
        expect(answer.prompt).toContain('third failure');
        expect(answer.job.input).toBe('Use queue A');
        expect(answer.prompt).toContain('Which queue?');
        expect(answer.prompt).toContain('Revised plan for the same worker');
        expect(examples(answer.prompt)).toEqual(
          examples(f.agentRuntime.run.mock.calls[call][0].prompt),
        );
      }
      expect(await git(['show', '-s', '--format=%P', third], remotePath)).toBe(
        ordinaryFix ? b : b + ' ' + lastBase,
      );
      if (checkPlanHistory) {
        const worker = f.agentRuntime.run.mock.calls[call][0];
        expect(worker.cwd).toBe(t.authorWorktree);
        expect(worker.prompt).toContain('"revisedFixPlan"');
        expect(worker.prompt).toContain('Revised plan for the same worker');
        expect(worker.prompt).toContain('"publishedFeedback"');
        expect(worker.prompt).toContain('third failure');
        if (advanceQueuedFix) {
          expect(worker.job.input).toContain('Apply the task architect’s revised plan');
          expect(taskSession(worker).instructions).toContain(
            taskPause ? 'Instructions for later jobs' : 'Instructions for this queued fix',
          );
          expect(taskSession(worker).instructions).not.toContain(
            taskPause ? 'Instructions for this queued fix' : 'Instructions for later jobs',
          );
        }
        const publishedRevision = worker.task.conflictFeedback!.snapshot.revision;
        expect(publishedRevision).toEqual(t.reviewRecovery!.revision);
        expect(publishedRevision.base === lastBase).toBe(
          variant === 'conflict at third publication' && !advanceQueuedFix,
        );
        expect.soft(examples(worker.prompt)).toMatchObject([
          {
            from: base,
            to: a,
            findings: [{ body: expect.stringContaining('first failure') }],
            workerReport: 'first fix',
          },
          {
            from: merge,
            to: b,
            findings: [{ body: expect.stringContaining('second failure') }],
            workerReport: 'second fix',
          },
        ]);
        const changed = structuredClone(worker.task);
        const snapshot = ordinaryFix ? changed.feedback! : changed.conflictFeedback!.snapshot;
        const mismatched = structuredClone(changed);
        if (ordinaryFix) mismatched.review!.id = 'a different publication';
        else mismatched.conflictFeedback!.reviewId = 'a different publication';
        expect(examples(buildContext(f.store, mismatched, worker.job))).toBeUndefined();
        snapshot.body = 'An edited publication';
        expect(examples(buildContext(f.store, changed, worker.job))).toBeUndefined();
      }
    } else {
      await fix('third fix');
    }
    if (checkPlanHistory) {
      expect(current().authorWorktree).toBe(t.authorWorktree);
      const calls = f.agentRuntime.run.mock.calls.length;
      await f.engine.review(task.id);
      f.agentRuntime.run.mockImplementationOnce(async (input) => {
        expect(input.job).toMatchObject({ kind: 'review', role: 'reviewer' });
        expect(input.task.revision?.head).toBe(third);
        expect(input.cwd).not.toBe(t.authorWorktree);
        await f.engine.broker.call(input.job, 'set_summary', { body: 'Fourth full review' });
        await f.engine.broker.call(input.job, 'add_comment', {
          key: 'criterion',
          body: 'fourth failure',
          path: 'feature',
          line: 1,
        });
        return {
          status: 'completed',
          checkedHead: pr.head,
          summary: 'Full review',
        };
      });
      await runWorkerTurn();
      expect(f.agentRuntime.run).toHaveBeenCalledTimes(calls + 1);
      await f.engine.publish(task.id);
      expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix', role: 'author' }]);
      const fourth = await fix('fourth fix');
      await review('fifth failure');
      expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'plan' }]);
      const planCall = f.agentRuntime.run.mock.calls.length;
      f.agentRuntime.run.mockResolvedValueOnce({
        status: 'completed',
        checkedHead: fourth,
        summary: 'A new strategy for the same worker',
      });
      await runWorkerTurn();
      const planner = f.agentRuntime.run.mock.calls[planCall][0];
      expect(planner.job.kind).toBe('plan');
      const confirmedExamples = [
        {
          from: b,
          to: third,
          findings: [{ body: expect.stringContaining('third failure') }],
          previousStrategy: { criteria: ['criterion'], text: 'Revised plan for the same worker' },
        },
        {
          from: third,
          to: fourth,
          findings: [{ body: expect.stringContaining('fourth failure') }],
        },
      ];
      expect.soft(examples(planner.prompt)).toMatchObject(confirmedExamples);
      const fixCall = f.agentRuntime.run.mock.calls.length;
      await fix('fifth fix');
      const worker = f.agentRuntime.run.mock.calls[fixCall][0];
      expect(worker.cwd).toBe(t.authorWorktree);
      expect(worker.prompt).toContain('A new strategy for the same worker');
      expect.soft(examples(worker.prompt)).toMatchObject(confirmedExamples);
    }
    await review();
    expect(current().state).toBe('awaiting_merge');
  } finally {
    restoreReviewRead?.();
    vi.mocked(DemoProvider.prototype.getReview).mockRestore?.();
    await f.close();
  }
});
