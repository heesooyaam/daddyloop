import { expect, it, vi } from 'vitest';
import { prRef, type PullRequest } from '../src/core/types.js';
import { Worker } from '../src/runtime/worker.js';
import { DemoRuntime } from '../src/runtime/demo.js';
import { Workspaces } from '../src/runtime/workspaces.js';
import { fixture } from './helpers.js';
import { codexInputLimit, taskSession } from '../src/runtime/agent.js';
import { daddyFixture } from './daddy-fixture.js';
import { DemoProvider } from '../src/providers/demo.js';

async function setup() {
  const f = await fixture();
  const ref = prRef(f.task);
  const current = () => f.store.getTask(f.task.id);
  const ci = async (checks: PullRequest['checks']) => {
    const pr = await f.provider.getPR(ref);
    f.store.setSetting('demo-pr:' + ref.number, {
      ...pr,
      checks,
      checkDetails: [{ name: 'mobile layout', status: checks, url: 'https://example.org/jobs/42' }],
    });
  };
  const runtime = new DemoRuntime();
  const run = vi.spyOn(runtime, 'run');
  const worker = new Worker(
    f.engine,
    new Workspaces('/tmp'),
    runtime,
    runtime,
    () => ({
      memoryAvailableGiB: 30,
      memoryTotalGiB: 90,
      diskAvailableGiB: 180,
      diskUsedPercent: 77,
      ok: true,
      reasons: [],
    }),
    0,
  );
  return { ...f, current, ci, worker, run };
}

const evidenceCases = [
  'same head',
  'same head without timings',
  'missing steps',
  'different head',
  'cancelled during lookup',
];

it.each(evidenceCases)(
  'only attaches matching CI evidence at reviewer admission (%s)',
  async (change) => {
    const f = await setup();
    const id = f.task.id;
    try {
      const read = vi.fn(async () => {
        if (change === 'cancelled during lookup') await f.engine.action(id, 'pause');
        if (change === 'missing steps') return;
        return {
          head: change === 'different head' ? 'f'.repeat(40) : f.current().revision!.head,
          workflow: '.github/workflows/test.yml',
          runId: 7,
          attempt: 2,
          jobId: 9,
          runner: 'ubuntu-24.04',
          commands: ['npm ci', 'npm run check'],
          ...(change !== 'same head without timings' && {
            commandDurationsSeconds: [null, 1271],
          }),
        };
      });
      Object.assign(f.provider, { reviewSteps: read });
      await f.engine.review(id);
      expect(read).not.toHaveBeenCalled();
      const pr = await f.provider.getPR(prRef(f.task));
      pr.checkDetails = [{ name: 'fresh checks', status: 'success' }];
      f.store.setSetting('demo-pr:1', pr);
      await f.worker.tick();
      await vi.waitFor(() => expect(f.store.busy(id)).toBe(false));
      expect(read).toHaveBeenCalledOnce();
      if (change === 'cancelled during lookup') {
        expect(f.run).not.toHaveBeenCalled();
        expect(f.current().state).toBe('paused');
        return;
      }
      expect(f.run).toHaveBeenCalledOnce();
      const runInput = f.run.mock.calls[0][0];
      const input = taskSession(runInput);
      const verified = change === 'same head' || change === 'same head without timings';
      expect(input.prompt).toContain('fresh checks');
      expect(input.prompt.includes('"attempt":2')).toBe(verified);
      expect(input.prompt.includes('"jobId":9')).toBe(verified);
      expect(input.prompt.includes('"commandDurationsSeconds":[null,1271]')).toBe(
        change === 'same head',
      );
      expect(input.prompt.includes('measured in CI')).toBe(change === 'same head');
      expect(input.prompt).toContain(
        'Report incomplete when the full review could not be finished',
      );
      if (verified) {
        expect(input.prompt).toContain(
          'skip duplicate suites and costly subsets regardless of command',
        );
        expect(input.prompt).toContain(
          'name the untested case, pick the smallest check and leave time to record the review',
        );
        expect(input.prompt).toContain(
          'Still check explicit requirements, discrepancies and unknown or partial coverage',
        );
        expect(input.prompt).toContain(
          'Independently test pinned and broken versions and adjacent cases',
        );
      } else {
        expect(input.prompt).toContain('Names alone do not prove coverage');
        expect(input.prompt).not.toContain('skip duplicate suites and costly subsets');
      }
      expect(input.prompt.endsWith(runInput.prompt)).toBe(true);
      if (change === 'same head') {
        expect(input.prompt).toContain('remaining turn time');
        expect(input.prompt).not.toMatch(/started_at|completed_at/);

        const { commandDurationsSeconds, ...push } = runInput.reviewSteps!;
        const probe = { ...runInput, prompt: '', reviewSteps: push };
        const plain = taskSession(probe).prompt;
        const timed = taskSession(runInput).prompt.slice(0, -runInput.prompt.length);
        const evidence = { head: push.head, successfulChecks: ['fresh checks'] };
        // Keep the pre-change room for evidence independent of the current wording.
        for (const [steps, overhead, expected] of [
          [push, 482, plain],
          [runInput.reviewSteps, 658, timed],
        ] as const) {
          const length = JSON.stringify({ ...evidence, push: steps }).length + overhead;
          const prompt = 'p'.repeat(codexInputLimit - length);
          expect(taskSession({ ...runInput, prompt, reviewSteps: steps }).prompt).toBe(
            expected + prompt,
          );
        }
        for (const [prefix, expected] of [
          [timed, timed],
          [plain, plain],
        ] as const) {
          const prompt = 'p'.repeat(codexInputLimit - prefix.length);
          expect(taskSession({ ...runInput, prompt }).prompt).toBe(expected + prompt);
        }
        const prompt = 'p'.repeat(codexInputLimit - plain.length + 1);
        expect(taskSession({ ...runInput, prompt }).prompt).toBe(prompt);

        const evidenceSize = (name: string, timings = {}) =>
          JSON.stringify({
            head: push.head,
            successfulChecks: [...Array(10).fill('x'.repeat(85)), name],
            push: { ...push, ...timings },
          }).length;
        for (const timings of [{ commandDurationsSeconds }, {}]) {
          const tail = 'y'.repeat(1200 - evidenceSize('', timings));
          expect(tail.length).toBeGreaterThan(0);
          expect(tail.length).toBeLessThan(120);
          for (const overflow of [false, true]) {
            const name = overflow ? tail + 'y' : tail;
            const sized = {
              ...runInput,
              task: {
                ...runInput.task,
                pr: {
                  ...runInput.task.pr!,
                  checkDetails: [...Array(10).fill('x'.repeat(85)), name].map((check) => ({
                    name: check,
                    status: 'success' as const,
                  })),
                },
              },
            };
            const rendered = taskSession(sized).prompt;
            const expectTimings = 'commandDurationsSeconds' in timings && !overflow;
            if (expectTimings) expect(rendered).toContain('"commandDurationsSeconds":[null,1271]');
            else expect(rendered).toBe(taskSession({ ...sized, reviewSteps: push }).prompt);
            expect(rendered === runInput.prompt).toBe(
              !('commandDurationsSeconds' in timings) && overflow,
            );
          }
        }
      }
      expect(input.instructions).toContain('independently locate the permanent repository test');
    } finally {
      await f.worker.stop();
      f.store.close();
    }
  },
);

it('waits without a round, assigns red CI to the worker, and reviews only the new passing commit', async () => {
  const f = await setup();
  const id = f.task.id;
  const original = f.current().revision!.head;
  const draft = vi.spyOn(f.provider, 'createReview');
  const readReview = vi.spyOn(f.provider, 'getReview');
  try {
    await f.ci('pending');
    await f.worker.tick();
    expect(f.current()).toMatchObject({ state: 'awaiting_review_checks', round: 0 });
    expect(f.store.jobs(id)).toHaveLength(0);
    expect(draft).not.toHaveBeenCalled();
    await f.ci('failing');
    await f.engine.review(id);
    expect(f.store.activeJobs(id)).toMatchObject([{ kind: 'fix', role: 'author' }]);
    await f.worker.tick();
    await vi.waitFor(() => expect(f.store.busy(id)).toBe(false));
    expect(f.current().state, f.current().reason).toBe('queued');
    expect(readReview).not.toHaveBeenCalled();
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(f.run.mock.calls[0][0].prompt).toContain('https://example.org/jobs/42');
    const repaired = f.current().revision!.head;
    expect(repaired).not.toBe(original);
    await f.ci('pending');
    await f.engine.review(id);
    await f.engine.review(id);
    expect(f.current().round).toBe(0);
    expect(draft).not.toHaveBeenCalled();
    await f.ci('passing');
    await f.worker.tick();
    await vi.waitFor(() => expect(f.current().state).toBe('awaiting_publication'));
    expect(draft).toHaveBeenCalledTimes(1);
    expect(f.run.mock.calls.map(([input]) => [input.job.kind, input.task.revision?.head])).toEqual([
      ['fix', original],
      ['review', repaired],
    ]);
    expect(f.current().round).toBe(1);
  } finally {
    await f.worker.stop();
    f.store.close();
  }
});

it('rechecks a previously queued reviewer before the model and resumes the same draft and round', async () => {
  const f = await setup();
  const id = f.task.id;
  try {
    await f.engine.review(id);
    const draft = f.current().review;
    const first = f.store.activeJobs(id)[0];
    first.input = 'Continue the preserved run';
    f.store.saveJob(first);
    await f.ci('pending');
    await f.worker.tick();
    await vi.waitFor(() => expect(f.current().state).toBe('awaiting_review_checks'));
    expect(f.store.activeJobs(id)).toHaveLength(0);
    expect(f.current().review).toEqual(draft);
    expect(f.run).not.toHaveBeenCalled();
    await f.engine.action(id, 'pause');
    await f.engine.action(id, 'resume');
    await f.ci('passing');
    await f.engine.review(id);
    f.engine.recoverInterruptedJobs();
    expect(f.store.activeJobs(id)).toMatchObject([{ kind: 'review' }]);
    await f.worker.tick();
    await vi.waitFor(() => expect(f.current().state).toBe('awaiting_publication'));
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(f.run.mock.calls[0][0].job.input).toBe(first.input);
    expect(f.current()).toMatchObject({ round: 1, review: draft });
  } finally {
    await f.worker.stop();
    f.store.close();
  }
});

it.each(['review', 'fix', 'round limit', 'model started', 'other failure', 'lost handoff'])(
  'restarts after CI changed before the model ran (%s)',
  async (scenario) => {
    let f = daddyFixture(true);
    try {
      const group = f.daddy.create({ workspaceId: f.workspace.id });
      const ref = {
        provider: 'github',
        host: 'github.com',
        repo: 'test/repo',
        number: 12,
        url: 'https://github.com/test/repo/pull/12',
      };
      const demo = new DemoProvider(f.store);
      const pr = await demo.getPR(ref);
      const setChecks = (checks: PullRequest['checks']) =>
        f.store.setSetting('demo-pr:12', { ...pr, checks });
      setChecks(scenario === 'review' ? 'passing' : 'failing');
      const task = await f.engine.create({
        groupId: group.id,
        requirements: 'Review',
        ref,
        repoPath: f.dir,
      });
      if (scenario === 'round limit') f.store.saveTask({ ...task, round: 1, reviewRoundLimit: 1 });
      await f.engine.review(task.id);
      const [job] = f.store.activeJobs(task.id);
      expect(job.kind).toBe(scenario === 'review' ? 'review' : 'fix');
      setChecks('pending');
      await f.worker.tick();
      await f.worker.waitForGroup(group.id);
      expect(f.store.getTask(task.id).state).toBe('awaiting_review_checks');
      expect(f.agentRuntime.run).not.toHaveBeenCalled();
      if (scenario === 'lost handoff')
        f.store.saveTask({ ...f.store.getTask(task.id), state: 'needs_input' });
      if (scenario === 'model started') f.store.event(task.id, 'runtime.execution', {}, job.id);
      if (scenario === 'other failure') {
        const other = await f.daddy.createTask(group.id, {
          requirements: 'Other',
          requestId: 'other',
        });
        const [failed] = f.store.activeJobs(other.id);
        f.store.saveJob({ ...failed, status: 'failed', finishedAt: new Date().toISOString() });
      }
      if (scenario === 'round limit') {
        setChecks('passing');
        await f.engine.review(task.id);
        expect(f.store.getTask(task.id).state).toBe('paused');
      }
      const prior = f.store.getTask(task.id);
      await f.daddy.stop();
      await f.worker.stop();
      f.store.close();
      f = daddyFixture(true, 1, f.dir);
      f.engine.recoverInterruptedJobs();
      f.daddy.start();
      const recovery = f.store.daddyJobs(group.id).filter((j) => j.trigger === 'recovery');
      expect(recovery).toHaveLength(['review', 'fix', 'round limit'].includes(scenario) ? 0 : 1);
      expect(f.store.getTask(task.id)).toMatchObject({
        state: prior.state,
        round: prior.round,
        revision: prior.revision,
      });
      if (scenario === 'review' || scenario === 'fix') {
        setChecks('passing');
        await f.engine.review(task.id);
        expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'review' }]);
        expect(f.store.getTask(task.id).round).toBe(1);
      }
    } finally {
      await f.close();
    }
  },
);

it('a revision-bound CI waiver admits review without completing it, and expires on a different head', async () => {
  const f = await setup();
  const id = f.task.id;
  try {
    await f.ci('missing');
    await f.engine.review(id);
    await expect(f.engine.action(id, 'waive-checks', '')).rejects.toMatchObject({
      code: 'waiver_invalid',
    });
    await f.engine.action(id, 'waive-checks', 'Verified the tests offline');
    await f.engine.review(id);
    expect(f.current().state).toBe('reviewing');
    expect(f.current().reviewFinished).toBe(false);
    await f.provider.advance(prRef(f.task));
    await f.engine.reconcile(id);
    expect(f.current().checksWaivedAt).toBeUndefined();
  } finally {
    await f.worker.stop();
    f.store.close();
  }
});

it('a 15-round task limit permits round 15, blocks the new 16th draft, and leaves other tasks running', async () => {
  const f = await setup();
  try {
    const ref = prRef(f.task);
    f.store.saveTask({ ...f.current(), round: 14, reviewRoundLimit: 15 });
    await f.engine.review(f.task.id);
    expect(f.current().round).toBe(15);
    f.store.cancelJobs(f.task.id);
    // The previous round finished and the worker has submitted a different commit.
    const pr = await f.provider.getPR(ref);
    const next = { ...pr, head: 'e'.repeat(40) };
    f.store.setSetting('demo-pr:' + ref.number, next);
    f.store.saveTask({ ...f.current(), state: 'queued', review: undefined, snapshot: undefined });
    const other = await f.engine.create({
      ref: { ...ref, number: 2, url: 'https://demo.local/pull/2' },
      repoPath: '/tmp',
      requirements: 'Independent task',
    });
    const draft = vi.spyOn(f.provider, 'createReview');
    await f.engine.review(f.task.id);
    expect(f.current()).toMatchObject({ round: 15, state: 'paused' });
    expect(draft).not.toHaveBeenCalled();
    await f.engine.review(other.id);
    expect(f.store.getTask(other.id)).toMatchObject({ state: 'reviewing', round: 1 });
    f.store.saveTask({ ...f.current(), reviewRoundLimit: 16 });
    await f.engine.action(f.task.id, 'resume');
    await f.engine.review(f.task.id);
    expect(f.current()).toMatchObject({ state: 'reviewing', round: 16 });
  } finally {
    await f.worker.stop();
    f.store.close();
  }
});

it('admits only a raised task budget at the observed head and generation in an active session', async () => {
  const { daddyFixture } = await import('./daddy-fixture.js');
  const f = daddyFixture(true);
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const task = await f.engine.create({
      groupId: group.id,
      repoPath: f.dir,
      requirements: 'Verify one revision',
      ref: {
        provider: 'demo',
        host: 'demo.local',
        repo: 'test/repo',
        number: 31,
        url: 'https://demo.local/pull/31',
      },
    });
    f.store.saveTask({ ...task, round: 15, reviewRoundLimit: 15 });
    await f.engine.review(task.id);
    const held = f.store.getTask(task.id);
    const expected = {
      head: held.revision!.head,
      revision: held.revision,
      generation: held.generation,
      groupId: group.id,
    };
    await expect(
      f.engine.action(task.id, 'resume-review-limit', '', expected),
    ).rejects.toMatchObject({ code: 'review_limit_held' });
    await f.daddy.taskReviewLimit(group.id, task.id, 16, {
      task: expected,
      groupGeneration: f.daddy.group(group.id).generation,
      limit: 15,
    });
    await expect(
      f.engine.action(task.id, 'resume-review-limit', '', { ...expected, head: 'stale' }),
    ).rejects.toThrow();
    await f.daddy.pause(group.id);
    await expect(
      f.engine.action(task.id, 'resume-review-limit', '', expected),
    ).rejects.toMatchObject({ code: 'review_limit_held' });
    await f.daddy.resume(group.id);
    expect((await f.engine.action(task.id, 'resume-review-limit', '', expected)).state).toBe(
      'queued',
    );
    await expect(
      f.engine.action(task.id, 'resume-review-limit', '', expected),
    ).rejects.toMatchObject({ code: 'review_limit_held' });
  } finally {
    await f.close();
  }
});
