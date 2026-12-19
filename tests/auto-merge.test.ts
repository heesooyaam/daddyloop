import { buildContext } from '../src/runtime/context.js';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from '../src/runtime/git.js';
import { describe, expect, it, vi } from 'vitest';
import { reconcileWorkerPools, workerSlots, saveWorkerSlots } from '../src/core/worker-pool.js';
import { autoMergeSettings, githubActivityStatus, pollAutoMerge } from '../src/core/auto-merge.js';
import { taskActivity } from '../src/core/task-activity.js';
import { AppError, prRef, type PullRequest } from '../src/core/types.js';
import { queueCard, taskCard } from '../src/integrations/telegram-tasks.js';
import { TelegramProgress } from '../src/integrations/telegram-progress.js';
import { TelegramApi } from '../src/integrations/telegram.js';
import { translate } from '../src/i18n/index.js';
import { githubBackoff } from '../src/providers/github-quota.js';
import { DemoProvider } from '../src/providers/demo.js';
import { Engine } from '../src/core/engine.js';
import { Store } from '../src/core/store.js';
import { redactEvent } from '../src/core/security.js';
import { taskRequestKey } from '../src/integrations/telegram-reminders.js';
import { GitHubRetryError } from '../src/providers/github-quota.js';
import { daddyFixture } from './daddy-fixture.js';

async function setup(f = daddyFixture(), initial: Partial<PullRequest> = {}, repoPath = f.dir) {
  const group = f.daddy.create({ workspaceId: f.workspace.id });
  const ref = {
    provider: 'github',
    host: 'github.com',
    repo: 'test/repo',
    number: 12,
    url: 'https://github.com/test/repo/pull/12',
  };
  const provider = new DemoProvider(f.store);
  let remote: PullRequest = {
    ...(await provider.getPR(ref)),
    draft: false,
    mergeable: true,
    ...initial,
  };
  function setRemote(patch: Partial<PullRequest>) {
    remote = { ...remote, ...patch };
    f.store.setSetting('demo-pr:' + ref.number, remote);
  }
  setRemote(remote);
  const send = vi.fn(async (_head: string) => {
    setRemote({ state: 'merged', mergeCommit: 'integration-commit' });
    return remote.mergeCommit!;
  });
  const prepareMerge = vi.fn(async () => send);
  const getPR = vi.spyOn(provider, 'getPR').mockImplementation(async () => ({ ...remote }));
  vi.spyOn(f.engine, 'provider').mockReturnValue(Object.assign(provider, { prepareMerge }));
  const task = await f.engine.create({
    ref,
    requirements: 'Implement the feature',
    repoPath,
    groupId: group.id,
  });
  // Complete a genuine published-review cycle before attempting to merge.
  await f.engine.review(task.id);
  const job = f.store.claim()!;
  await f.engine.completeJob(job, {
    status: 'completed',
    summary: 'Verified',
    checkedHead: remote.head,
  });
  f.store.saveJob({ ...job, status: 'completed' });
  await f.engine.publish(task.id);
  expect(f.store.getTask(task.id).state).toBe('complete');
  const poll = () => pollAutoMerge(f.engine, () => false);
  return {
    ...f,
    group,
    task,
    provider,
    send,
    prepareMerge,
    getPR,
    poll,
    setRemote,
  };
}

describe('opt-in GitHub merging', () => {
  it.each([
    'same target',
    'other branch',
    'other repository',
    'waiting',
    'slow provider',
    'manual',
    'author',
  ])('does not race the next review against a ready merge: %s', async (scenario) => {
    const f = await setup();
    let release!: () => void;
    const pending = new Promise<void>((done) => {
      release = done;
    });
    try {
      await f.daddy.settings(f.group.id, { autoMerge: true });
      f.engine.finishReviewedTask(f.store.getTask(f.task.id));
      const second = f.daddy.create({ workspaceId: f.workspace.id });
      const repo = scenario === 'other repository' ? 'test/other' : 'test/repo';
      const ref = {
        ...prRef(f.task),
        repo,
        number: 13,
        url: `https://github.com/${repo}/pull/13`,
      };
      const provider = new DemoProvider(f.store);
      const pr = {
        ...(await provider.getPR(ref)),
        draft: false,
        targetBranch: scenario === 'other branch' ? 'release' : 'main',
      };
      f.store.setSetting('demo-pr:13', pr);
      vi.mocked(f.engine.provider).mockImplementation((r) =>
        r.number === 13 ? provider : f.provider,
      );
      vi.spyOn(f.checkouts, 'prepare').mockResolvedValue(f.dir);
      const task = await f.engine.create({
        groupId: second.id,
        requirements: 'Review the next change',
        ref,
        repoPath: f.dir,
      });
      await f.engine.review(task.id);
      if (scenario === 'manual') f.daddy.taskAutoMerge(f.group.id, f.task.id, 'off');
      if (scenario === 'author') {
        const review = f.store.claim()!;
        await f.engine.broker.call(review, 'add_comment', { key: 'missing', body: 'Check reset' });
        await f.engine.completeJob(review, {
          status: 'completed',
          summary: 'Checked',
          checkedHead: pr.head,
        });
        f.store.saveJob({ ...review, status: 'completed' });
        await f.engine.publish(task.id);
        vi.spyOn(f.checkouts, 'commitFix').mockResolvedValue('e'.repeat(40));
      }
      const [original] = f.store.activeJobs(task.id);
      if (scenario === 'waiting') f.setRemote({ checks: 'pending' });
      else
        f.send.mockImplementationOnce(async () => {
          await pending;
          return 'confirmed';
        });
      await f.worker.tick();
      await f.worker.waitForGroup(second.id);
      if (['other branch', 'other repository', 'manual', 'author'].includes(scenario)) {
        expect(f.agentRuntime.run).toHaveBeenCalledOnce();
        expect(f.agentRuntime.run.mock.calls[0][0].job.kind).toBe(
          scenario === 'author' ? 'fix' : 'review',
        );
        return;
      }
      expect(f.agentRuntime.run).not.toHaveBeenCalled();
      expect(f.store.activeJobs(task.id)).toMatchObject([{ id: original.id, status: 'queued' }]);
      if (scenario === 'waiting') {
        await vi.waitFor(() =>
          expect(
            autoMergeSettings(f.store, f.group, f.store.getTask(f.task.id)).result?.state,
          ).toBe('waiting'),
        );
      } else {
        await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce());
        await f.worker.tick();
        expect(f.agentRuntime.run).not.toHaveBeenCalled();
        if (scenario === 'slow provider') {
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.advanceTimersByTime(31_000);
        } else {
          f.store.setSetting('demo-pr:13', { ...pr, checks: 'pending' });
          release();
          await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('complete'));
        }
      }
      await f.worker.tick();
      await f.worker.waitForGroup(second.id);
      if (scenario === 'same target') {
        expect(f.agentRuntime.run).not.toHaveBeenCalled();
        expect(f.store.getTask(task.id).state).toBe('awaiting_review_checks');
      } else {
        expect(f.agentRuntime.run).toHaveBeenCalledOnce();
      }
    } finally {
      vi.useRealTimers();
      release();
      await f.close();
    }
  });

  function expectStatus(
    f: Awaited<ReturnType<typeof setup>>,
    label: string,
    publishedReason?: string,
    russian?: string,
  ) {
    const task = f.store.getTask(f.task.id);
    const group = f.store.getGroup(f.group.id);
    const [item] = taskActivity(
      [task],
      f.store.activeJobs(task.id),
      (task, job) =>
        githubActivityStatus(
          task,
          autoMergeSettings(f.store, group, task),
          githubBackoff(f.store, task.ref),
          job,
        ),
      workerSlots(f.store, group),
    );
    const boardTask = f.daddy.board(group.id).tasks.find((row) => row.id === task.id)!;
    expect(boardTask.statusLabel).toBe(label);
    if (publishedReason) expect(boardTask.reason).toBe(publishedReason);
    for (const locale of ['en', 'ru'] as const) {
      const expected = locale === 'ru' && russian ? russian : translate(locale, label);
      expect(translate(locale, boardTask.statusLabel)).toBe(expected);
      expect(queueCard(locale, group.id, [item!]).text).toContain(expected);
      const details = taskCard(locale, item!).text;
      expect(details).toContain(expected);
      if (publishedReason) {
        expect(details).toContain(translate(locale, publishedReason));
        expect(details).not.toContain(translate(locale, task.reason));
        const progress = new TelegramProgress(
          f.store,
          new TelegramApi('123456:abcdefghijklmnopqrstuvwxyz123456', async () => {
            throw new Error('Rendering the status card must stay offline');
          }),
          'fixture:',
          () => locale,
          () => undefined,
        ).card(group).text;
        expect(progress.split('\n')[1]).toBe(expected);
        expect(progress).toContain(`${task.title} · ${expected}`);
      }
    }
  }

  it.each([
    ['completed', false],
    ['completed', true],
    ['incomplete', true],
    ['needs_input', true],
  ] as const)(
    'shows GitHub mergeability after publishing a %s review (findings: %s)',
    async (status, findings) => {
      const f = await setup();
      try {
        await f.daddy.settings(f.group.id, { autoMerge: true });
        await f.engine.review(f.task.id, true);
        const task = f.store.getTask(f.task.id);
        const handle = { ...task.review!, authorId: 'owner' };
        f.store.saveTask({ ...task, review: handle });
        f.store.setSetting('demo-review:' + handle.id, {
          ...(await f.provider.getReview(prRef(task), handle)),
          authorId: 'owner',
        });
        const job = f.store.claim()!;
        if (findings)
          await f.engine.broker.call(job, 'add_comment', { key: 'R1', body: 'Published finding' });
        await f.engine.broker.call(job, 'set_summary', { body: 'Checked the change' });
        await f.engine.completeJob(job, {
          status,
          summary: 'Report',
          question: status === 'needs_input' ? 'Which behavior is intended?' : undefined,
          checkedHead: task.revision!.head,
        });
        f.store.saveJob({ ...job, status: 'completed' });
        expectStatus(f, 'Publishing review');

        f.setRemote({ mergeable: null });
        await f.engine.publish(task.id);
        const waiting = f.store.getTask(task.id);
        expect(waiting).toMatchObject({
          state: 'awaiting_publication',
          snapshot: { status: 'published' },
        });
        expect(f.store.activeJobs(task.id)).toHaveLength(0);
        const reason = 'The review is published. Waiting for GitHub to determine mergeability.';
        let mergeability = 'GitHub is calculating mergeability';
        if (waiting.partialReview) {
          const until = waiting.partialReview.retryAt!;
          const time = new Date(Math.ceil(until / 1000) * 1000).toISOString().slice(11, 19);
          mergeability = `GitHub mergeability check · retry at ${time} UTC · PR #12`;
        }
        expectStatus(f, mergeability, reason);
        const key = `github.read-backoff:${task.ref.host}`;
        const until = Math.ceil(Date.now() / 1000) * 1000 + 60_000;
        const time = new Date(until).toISOString().slice(11, 19);
        for (const http of [undefined, 408, 500, 502, 503, 504]) {
          f.store.setSetting(key, { status: http, until, delay: 60_000 });
          const failure = http ? `HTTP ${http}` : 'offline';
          expectStatus(
            f,
            `GitHub is calculating mergeability · PR #12 · GitHub ${failure} · retry at ${time} UTC`,
            reason,
            `GitHub проверяет возможность слияния · PR #12 · GitHub ${failure} · повтор в ${time} UTC`,
          );
        }
        f.store.setSetting(key, null);
        expectStatus(f, mergeability, reason);

        f.setRemote({ mergeable: true });
        await f.engine.publish(task.id);
        expect(f.store.getTask(task.id).state).toBe(findings ? 'fixing' : 'awaiting_merge');
        expectStatus(f, findings ? 'Waiting for a worker' : 'Checking GitHub auto-merge');
      } finally {
        await f.close();
      }
    },
  );

  it.each([false, true])(
    'shows deferred author discussion after clean publication (auto-merge: %s)',
    async (autoMerge) => {
      const f = await setup();
      try {
        await f.daddy.settings(f.group.id, { autoMerge });
        await f.engine.review(f.task.id, true);
        const review = f.store.claim()!;
        await f.engine.chat(f.task.id, 'author', 'Explain the decision', 'deferred-chat', true);
        await f.engine.completeJob(review, {
          status: 'completed',
          summary: 'Verified',
          checkedHead: f.task.revision!.head,
        });
        f.store.saveJob({ ...review, status: 'completed' });
        await f.engine.publish(f.task.id);
        expect(f.store.getTask(f.task.id).state).toBe(autoMerge ? 'awaiting_merge' : 'complete');
        await f.engine.deliverWorkerInstruction(f.task.id);
        expect(f.daddy.board(f.group.id).taskQueue).toEqual([f.task.id]);
        expectStatus(f, 'Waiting for task discussion');

        saveWorkerSlots(f.store, f.store.getGroup(f.group.id), [{ number: 1, taskId: f.task.id }]);
        const chat = f.store.claim()!;
        expect(chat.kind).toBe('chat');
        expectStatus(f, 'Task discussion in progress');
        const task = f.store.getTask(f.task.id);
        expect(
          queueCard('en', f.group.id, [{ task, job: chat, assignedWorker: 1 }]).text,
        ).toContain('Worker 1 · <1 min elapsed');
        await f.engine.completeJob(chat, {
          status: 'completed',
          summary: 'Explained',
          checkedHead: f.task.revision!.head,
        });
        f.store.saveJob({ ...chat, status: 'completed' });
        expect(f.daddy.board(f.group.id).taskQueue).toEqual([]);
        if (autoMerge) expectStatus(f, 'Checking GitHub auto-merge');
        else
          expect(
            queueCard('en', f.group.id, [{ task: f.store.getTask(f.task.id) }]).text,
          ).toContain('No unfinished tasks.');
      } finally {
        await f.close();
      }
    },
  );

  it('restores a legacy timed-out conflict once, only with the original task generation and an active merge policy', async () => {
    const f = await setup();
    try {
      await f.daddy.settings(f.group.id, { autoMerge: true });
      f.setRemote({ mergeConflict: true, mergeable: false });
      await f.poll();
      const job = f.store.claim()!;
      const task = f.store.getTask(job.taskId);
      const failure = 'AppError: Agent exceeded the configured run time limit';
      Object.assign(task, {
        state: 'needs_input',
        resumeState: 'fixing',
        reason: failure,
        authorWorktree: f.dir,
      });
      f.store.saveTask(task);
      f.store.saveJob({
        ...job,
        status: 'failed',
        errorCode: 'run_timeout',
        error: failure,
        generation: task.generation - 1,
      });
      f.engine.recoverInterruptedJobs();
      expect(f.store.activeJobs(task.id)).toHaveLength(0);
      f.store.saveJob({ ...job, status: 'failed', errorCode: 'run_timeout', error: failure });
      f.daddy.taskAutoMerge(f.group.id, task.id, 'off');
      f.engine.recoverInterruptedJobs();
      expect(f.store.activeJobs(task.id)).toHaveLength(0);
      f.daddy.taskAutoMerge(f.group.id, task.id, 'on');
      f.engine.recoverInterruptedJobs();
      f.engine.recoverInterruptedJobs();
      expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix', timeoutRetry: true }]);
    } finally {
      await f.close();
    }
  });

  it('recovers the recorded in-progress merge when an earlier service repinned a timed-out repair', async () => {
    const f = await setup();
    try {
      await f.daddy.settings(f.group.id, { autoMerge: true });
      f.setRemote({ mergeConflict: true, mergeable: false });
      await f.poll();
      const job = f.store.claim()!;
      const task = f.store.getTask(job.taskId);
      const original = task.revision!;
      f.store.saveJob({ ...job, status: 'failed', errorCode: 'run_timeout', error: 'timeout' });
      Object.assign(task, {
        state: 'needs_input',
        resumeState: 'fixing',
        reason: 'timeout',
        authorWorktree: f.dir,
      });
      f.store.saveTask(task);
      const base = '9'.repeat(40);
      f.setRemote({ base, start: base });
      await f.engine.review(task.id, true);
      expect(f.store.getTask(task.id).revision).toEqual(original);
      task.generation++;
      task.revision = { ...original, base, start: base };
      task.reason = 'different merge';
      f.store.saveTask(task);
      const failure = f.store.enqueue(task, 'author', 'fix', 'Resolve the conflict');
      f.store.saveJob({
        ...failure,
        status: 'failed',
        errorCode: 'workspace_diverged',
        error: task.reason,
      });
      const compare = vi.fn().mockResolvedValue(false);
      Object.assign(f.provider, { targetAdvanced: compare });
      await f.engine.restorePendingConflict(task.id, async () => original.base);
      expect(f.store.activeJobs(task.id)).toHaveLength(0);
      compare.mockResolvedValue(true);
      await f.engine.restorePendingConflict(task.id, async () => '8'.repeat(40));
      expect(f.store.activeJobs(task.id)).toHaveLength(0);
      await f.engine.restorePendingConflict(task.id, async () => original.base);
      expect(f.store.getTask(task.id)).toMatchObject({ state: 'fixing', revision: original });
      expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix', timeoutRetry: true }]);
    } finally {
      await f.close();
    }
  });

  it('honors session inheritance, both overrides, and a disabled default', async () => {
    const f = await setup();
    try {
      await f.poll();
      await f.daddy.settings(f.group.id, { autoMerge: true });
      f.daddy.taskAutoMerge(f.group.id, f.task.id, 'off');
      await f.poll();
      expect(f.send).not.toHaveBeenCalled();
      f.daddy.taskAutoMerge(f.group.id, f.task.id, 'inherit');
      await f.poll();
      await f.poll();
      expect(f.send).toHaveBeenCalledExactlyOnceWith(f.task.revision!.head);
      expect(f.store.getTask(f.task.id).pr?.mergeCommit).toBe('integration-commit');
    } finally {
      await f.close();
    }
  });

  it.each([
    'draft',
    'conflict',
    'ci',
    'unpublished',
    'findings',
    'changed head',
    'changed base',
    'revoked',
    'late check failure',
    'late native findings',
  ] as const)('holds the merge for %s', async (why) => {
    const f = await setup();
    try {
      f.daddy.taskAutoMerge(f.group.id, f.task.id, 'on');
      if (why === 'draft') f.setRemote({ draft: true });
      if (why === 'conflict') f.setRemote({ mergeable: false });
      if (why === 'ci') f.setRemote({ checks: 'pending' });
      if (why === 'unpublished' || why === 'findings') {
        const task = f.store.getTask(f.task.id);
        const snapshot = await f.provider.getReview(prRef(task), task.review!);
        f.store.setSetting('demo-review:' + task.review!.id, {
          ...snapshot,
          status: why === 'unpublished' ? 'draft' : 'published',
          comments: why === 'findings' ? [{ id: 'finding' }] : [],
        });
      }
      if (why === 'changed head') f.setRemote({ head: 'c'.repeat(40) });
      if (why === 'changed base') f.setRemote({ base: 'd'.repeat(40) });
      if (why === 'late check failure')
        f.prepareMerge.mockImplementationOnce(async () => {
          f.setRemote({ checks: 'failing' });
          return f.send;
        });
      if (why === 'late native findings')
        f.prepareMerge.mockImplementationOnce(async () => {
          const t = f.store.getTask(f.task.id),
            review = t.review!;
          const native = await f.provider.getReview(prRef(t), review);
          f.store.setSetting('demo-review:' + review.id, {
            ...native,
            comments: [{ id: 'new-finding' }],
          });
          return f.send;
        });
      if (why === 'revoked')
        f.prepareMerge.mockImplementationOnce(async () => {
          f.daddy.taskAutoMerge(f.group.id, f.task.id, 'off');
          return f.send;
        });
      await f.poll();
      expect(f.send).not.toHaveBeenCalled();
      if (why.startsWith('changed')) expect(f.store.getTask(f.task.id).state).toBe('queued');
    } finally {
      await f.close();
    }
  });

  it.each(['review', 'reconcile', 'merge poll', 'last merge check'] as const)(
    'assigns the same pinned repair once when the conflict is first seen by %s',
    async (source) => {
      const f = await setup();
      try {
        await f.daddy.settings(f.group.id, { autoMerge: true });
        const group = f.store.getGroup(f.group.id);
        saveWorkerSlots(f.store, group, [{ number: 1, taskId: f.task.id }]);
        const base = 'd'.repeat(40);
        const conflict = () =>
          f.setRemote({ base, start: base, mergeable: false, mergeConflict: true });
        if (source === 'last merge check')
          f.prepareMerge.mockImplementationOnce(async () => {
            conflict();
            return f.send;
          });
        else conflict();
        if (source === 'review') await f.engine.review(f.task.id, true);
        else if (source === 'reconcile') await f.engine.reconcile(f.task.id);
        else await f.poll();
        await Promise.all([f.engine.reconcile(f.task.id), f.poll()]);
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'fixing',
          fixingMergeConflict: true,
          reviewFinished: false,
          revision: { head: f.task.revision!.head, base },
        });
        expect(f.store.activeJobs(f.task.id)).toMatchObject([{ role: 'author', kind: 'fix' }]);
        expect(workerSlots(f.store, f.store.getGroup(group.id))[0].taskId).toBe(f.task.id);
        expect(f.send).not.toHaveBeenCalled();
      } finally {
        await f.close();
      }
    },
  );

  it.each(['same', 'other run', 'moved base', 'owner question', 'paused', 'cancelled', 'plain'])(
    'resumes a stopped conflict with the verified failing cases for that attempt (%s)',
    async (scenario) => {
      const f = await setup(daddyFixture(true));
      try {
        const { id } = f.task;
        await f.daddy.settings(f.group.id, { autoMerge: true });
        const base = 'd'.repeat(40);
        f.setRemote({ base, start: base, mergeable: false, mergeConflict: true });
        await f.engine.reconcile(id);
        const previous = f.store.claim()!;
        expect(previous.kind).toBe('fix');
        const result = {
          status:
            scenario === 'owner question' ? ('needs_input' as const) : ('incomplete' as const),
          summary: 'The full suite is still running',
          question: scenario === 'owner question' ? 'Which target?' : undefined,
          checkedHead: f.task.revision!.head,
        };
        f.store.event(id, 'runtime.result', result, previous.id);
        await f.engine.completeJob(previous, result);
        f.store.saveJob({ ...previous, status: 'completed' });
        const stopped = f.store.getTask(id);
        expect(stopped).toMatchObject({
          state: 'needs_input',
          resumeState: 'fixing',
          fixingMergeConflict: true,
        });
        const job = {
          id: 'coordinator',
          groupId: f.group.id,
          generation: f.group.generation,
          profile: f.group.daddy,
          createdAt: f.group.createdAt,
          trigger: 'worker' as const,
          status: 'running' as const,
          input: 'Check the interrupted fix',
        };
        const summary = 'queue.test.ts fails after restart with an empty receipt';
        const request = {
          taskId: id,
          ...(scenario !== 'plain' && {
            fixChecks: { runId: scenario === 'other run' ? f.group.id : previous.id, summary },
          }),
        };
        const controller = new AbortController();
        const resume = () =>
          f.daddy.call(job, 'resume_task', request, 'resume-once', controller.signal);
        if (scenario === 'moved base') f.setRemote({ base: 'e'.repeat(40) });
        if (scenario === 'paused') await f.engine.action(id, 'pause');
        if (scenario === 'cancelled')
          f.getPR.mockImplementationOnce(async () => {
            controller.abort();
            return stopped.pr!;
          });
        if (scenario !== 'same' && scenario !== 'plain') {
          const before = f.store.getTask(id);
          await expect(resume()).rejects.toMatchObject({ code: expect.stringMatching(/^stale_/) });
          expect(f.store.activeJobs(id)).toHaveLength(0);
          expect(f.store.getTask(id)).toEqual(before);
          return;
        }
        await resume();
        if (scenario === 'same') {
          // Simulate a restart between enqueueing the fix and confirming the tool call.
          const queued = f.store.activeJobs(id)[0];
          f.store.db
            .prepare("UPDATE operations SET status='pending', result=NULL WHERE id=?")
            .run(queued.actionId!);
        }
        await resume();
        const jobs = f.store.activeJobs(id);
        expect(jobs).toMatchObject([{ role: 'author', kind: 'fix' }]);
        const current = f.store.getTask(id);
        const prompt = buildContext(f.store, current, jobs[0]);
        expect(prompt).toContain('Resolve the merge conflicts');
        expect(prompt.includes(summary)).toBe(scenario === 'same');
        expect(
          buildContext(f.store, { ...current, generation: current.generation + 1 }, jobs[0]),
        ).not.toContain(summary);
        expect(
          buildContext(
            f.store,
            { ...current, revision: { ...current.revision!, base: 'changed' } },
            jobs[0],
          ),
        ).not.toContain(summary);
        expect(f.send).not.toHaveBeenCalled();
      } finally {
        await f.close();
      }
    },
  );

  it.each([
    'advance',
    'new head',
    'different target',
    'unrelated base',
    'disabled',
    'paused',
    'retry',
  ])('checks a waiting conflict before starting the worker: %s', async (scenario) => {
    const f = await setup();
    try {
      await f.daddy.settings(f.group.id, { autoMerge: true });
      const group = f.store.getGroup(f.group.id);
      const { id } = f.task;
      saveWorkerSlots(f.store, group, [{ number: 1, taskId: id }]);
      const base = 'c'.repeat(40);
      f.setRemote({ base, start: base, mergeable: false, mergeConflict: true });
      await f.engine.reconcile(id);
      const repair = f.store.getTask(id);
      const first = f.store.activeJobs(id)[0];
      expect(repair.fixingMergeConflict).toBe(true);
      const nextBase = 'd'.repeat(40);
      const checkpoint = 'f'.repeat(40);
      f.store.saveTask({ ...repair, conflictCheckpoint: checkpoint });
      const advanced = vi.fn(async () => {
        if (scenario === 'paused') await f.engine.action(id, 'pause');
        return scenario !== 'unrelated base';
      });
      Object.assign(f.provider, { targetAdvanced: advanced });
      f.setRemote({
        base: nextBase,
        start: nextBase,
        ...(scenario === 'new head' && { head: 'e'.repeat(40) }),
        ...(scenario === 'different target' && { targetBranch: 'release' }),
      });
      if (scenario === 'disabled') f.daddy.taskAutoMerge(group.id, id, 'off');
      if (scenario === 'retry') f.store.saveJob({ ...first, firstAttemptId: 'earlier-run' });
      const last = f.store.events(id).at(-1)!.id;
      await f.worker.tick();
      await vi.waitFor(() =>
        expect(f.store.jobs(id).find((job) => job.id === first.id)?.status).toMatch(
          /cancelled|failed/,
        ),
      );
      expect(f.agentRuntime.run).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
      if (scenario !== 'advance') {
        if (scenario === 'paused') expect(f.store.getTask(id).state).toBe('paused');
        expect(f.store.getTask(id).revision?.base).not.toBe(nextBase);
        expect(f.store.activeJobs(id)).toHaveLength(0);
        return;
      }
      expect(advanced).toHaveBeenCalledWith(prRef(repair), base, nextBase);
      expect(f.store.getTask(id)).toMatchObject({
        state: 'fixing',
        generation: repair.generation + 1,
        fixingMergeConflict: true,
        conflictCheckpoint: checkpoint,
        revision: { head: repair.revision!.head, base: nextBase },
        round: repair.round,
      });
      expect(f.store.activeJobs(id)).toMatchObject([
        { kind: 'fix', generation: repair.generation + 1, status: 'queued' },
      ]);
      expect(workerSlots(f.store, f.store.getGroup(group.id))[0].taskId).toBe(id);
      expect(
        f.store
          .events(id, last)
          .some(
            (event) =>
              event.type === 'job.failed' ||
              (event.type === 'task.state' &&
                (event.data as { state: string }).state === 'needs_input'),
          ),
      ).toBe(false);
    } finally {
      await f.close();
    }
  });

  it.each(['completed', 'incomplete'] as const)(
    'waits for GitHub before dispatching fixes from a %s review',
    async (status) => {
      const f = await setup();
      try {
        await f.daddy.settings(f.group.id, { autoMerge: true });
        await f.engine.review(f.task.id, true);
        const t = f.store.getTask(f.task.id),
          h = { ...t.review!, authorId: 'owner' };
        f.store.saveTask({ ...t, review: h });
        f.store.setSetting('demo-review:' + h.id, {
          ...(await f.provider.getReview(prRef(t), h)),
          authorId: 'owner',
        });
        const job = f.store.claim()!;
        await f.engine.broker.call(job, 'add_comment', { key: 'R1', body: 'Published finding' });
        await f.engine.broker.call(job, 'set_summary', { body: 'Checked the change' });
        await f.engine.completeJob(job, {
          status,
          summary: 'Report',
          checkedHead: t.revision!.head,
        });
        f.store.saveJob({ ...job, status: 'completed' });
        f.setRemote({ mergeable: null });
        await f.engine.publish(t.id);
        expect(f.store.getTask(t.id).state).toBe('awaiting_publication');
        expect(f.store.activeJobs(t.id)).toHaveLength(0);
        f.setRemote({ mergeable: false, mergeConflict: true });
        await f.engine.publish(t.id);
        expect(f.store.getTask(t.id)).toMatchObject({
          state: 'fixing',
          fixingMergeConflict: true,
          feedback: { comments: [{ body: expect.stringContaining('Published finding') }] },
        });
        expect(f.store.activeJobs(t.id)).toHaveLength(1);
        expect(f.send).not.toHaveBeenCalled();
      } finally {
        await f.close();
      }
    },
  );
  it.each(['review', 'reconcile', 'publish'] as const)(
    'preserves a just-published review when the base moves before %s',
    async (entry) => {
      const f = await setup();
      try {
        await f.daddy.settings(f.group.id, { autoMerge: true });
        await f.engine.review(f.task.id, true);
        const job = f.store.claim()!;
        await f.engine.broker.call(job, 'add_comment', { key: 'R1', body: 'A confirmed finding' });
        await f.engine.completeJob(job, {
          status: 'completed',
          summary: 'Checked',
          checkedHead: f.task.revision!.head,
        });
        f.store.saveJob({ ...job, status: 'completed' });
        const advance = () =>
          f.setRemote({
            base: 'f'.repeat(40),
            start: 'f'.repeat(40),
            mergeable: false,
            mergeConflict: true,
          });
        const task = f.store.getTask(f.task.id);
        if (entry === 'publish') {
          const send = f.engine.broker.publish.bind(f.engine.broker);
          vi.spyOn(f.engine.broker, 'publish').mockImplementationOnce(async (t) => {
            const published = await send(t);
            advance();
            return published;
          });
          await f.engine.publish(task.id);
        } else {
          await f.provider.publish(prRef(task), task.review!);
          advance();
          if (entry === 'review') await f.engine.review(task.id, true);
          else await f.engine.reconcile(task.id);
        }
        expect(f.store.getTask(task.id)).toMatchObject({
          state: 'fixing',
          fixingMergeConflict: true,
          reviewFinished: false,
          revision: { base: 'f'.repeat(40) },
          feedback: {
            status: 'published',
            comments: [{ body: expect.stringContaining('A confirmed finding') }],
          },
        });
        expect(f.store.activeJobs(task.id)).toMatchObject([{ role: 'author', kind: 'fix' }]);
        expect(f.send).not.toHaveBeenCalled();
      } finally {
        await f.close();
      }
    },
  );
  it('resumes an author fix with the answer and keeps the decision for the next independent review', async () => {
    const f = await setup();
    try {
      await f.engine.review(f.task.id, true);
      const review = f.store.claim()!;
      const head = f.store.getTask(f.task.id).revision!.head;
      await f.engine.broker.call(review, 'add_comment', { key: 'F', body: 'Fix the queue' });
      await f.engine.completeJob(review, {
        status: 'completed',
        checkedHead: head,
        summary: 'Found a defect',
      });
      f.store.saveJob({ ...review, status: 'completed' });
      await f.engine.publish(f.task.id);
      const author = f.store.claim()!;
      await f.engine.completeJob(author, {
        status: 'needs_input',
        summary: 'A decision is missing',
        question: 'Keep the manual step?',
        checkedHead: head,
      });
      f.store.saveJob({ ...author, status: 'completed' });
      const answer = 'Use automatic publication per the approved issue.';
      await f.engine.chat(f.task.id, 'author', answer, 'daddy:turn:answer');
      const t = f.store.getTask(f.task.id);
      expect(t).toMatchObject({
        state: 'fixing',
        latestClarification: { text: answer, question: 'Keep the manual step?' },
      });
      expect(t.inputRequest).toBeUndefined();
      expect(f.store.activeJobs(t.id)).toMatchObject([
        { kind: 'fix', role: 'author', input: answer },
      ]);
      const prompt = buildContext(f.store, t, { ...review, generation: t.generation });
      expect(prompt).toContain(answer);
    } finally {
      await f.close();
    }
  });
  it('reserves the original worker from clean review through a late conflict', async () => {
    const f = await setup();
    try {
      await f.engine.review(f.task.id, true);
      const group = f.store.getGroup(f.group.id);
      saveWorkerSlots(f.store, group, [{ number: 1, taskId: f.task.id }]);
      await f.daddy.settings(group.id, { autoMerge: true });
      const job = f.store.claim()!;
      await f.engine.completeJob(job, {
        status: 'completed',
        summary: 'Verified',
        checkedHead: f.task.revision!.head,
      });
      f.store.saveJob({ ...job, status: 'completed' });
      await f.engine.publish(f.task.id);
      const slots = () => workerSlots(f.store, f.store.getGroup(group.id));
      reconcileWorkerPools(f.store);
      expect(f.store.getTask(f.task.id).state).toBe('awaiting_merge');
      expect(slots()[0].taskId).toBe(f.task.id);
      await f.engine.action(f.task.id, 'pause');
      await f.engine.action(f.task.id, 'resume');
      expect(f.store.getTask(f.task.id).state).toBe('awaiting_merge');
      f.setRemote({ mergeConflict: true, mergeable: false });
      await f.poll();
      expect(f.daddy.board(group.id).tasks[0].statusLabel).toBe(
        'Conflict repair queued for worker 1',
      );
      expect(slots()[0].taskId).toBe(f.task.id);
    } finally {
      await f.close();
    }
  });
  it('retains legacy assignments until merge confirmation or opt-out', async () => {
    const f = await setup();
    try {
      const group = f.store.getGroup(f.group.id);
      saveWorkerSlots(f.store, group, [{ number: 1, taskId: f.task.id }]);
      await f.daddy.settings(group.id, { autoMerge: true });
      f.engine.restoreMergeWaits();
      reconcileWorkerPools(f.store);
      expect(f.daddy.board(group.id).workers.occupied).toBe(1);
      f.daddy.taskAutoMerge(group.id, f.task.id, 'off');
      await f.poll();
      expect(f.store.getTask(f.task.id).state).toBe('complete');
      expect(f.send).not.toHaveBeenCalled();
      f.daddy.taskAutoMerge(group.id, f.task.id, 'on');
      await f.poll();
      expect(f.store.getTask(f.task.id)).toMatchObject({
        state: 'complete',
        pr: { state: 'merged' },
      });
      reconcileWorkerPools(f.store);
      expect(f.daddy.board(group.id).workers.occupied).toBe(0);
    } finally {
      await f.close();
    }
  });
  it.each(['poll', 'completion', 'admission'] as const)(
    'restarts a review on target advance during %s without requiring auto-merge or human input',
    async (path) => {
      const f = await setup();
      try {
        await f.engine.review(f.task.id, true);
        const old = f.store.getTask(f.task.id);
        const job = path === 'admission' ? undefined : f.store.claim()!;
        const handle = old.review!,
          key = 'demo-review:' + handle.id;
        f.store.setSetting(key, {
          ...(await f.provider.getReview(prRef(old), handle)),
          body: `Review in progress.\n\n<!-- ${handle.marker} -->`,
        });
        f.setRemote({ base: 'd'.repeat(40), start: 'd'.repeat(40) });
        const lastEvent = f.store.events(old.id).at(-1)?.id ?? 0;
        if (path === 'completion') {
          await f.engine.completeJob(job!, {
            status: 'completed',
            summary: 'Old assessment',
            checkedHead: old.revision!.head,
          });
        } else if (path === 'admission') {
          await f.worker.tick();
          await vi.waitFor(() =>
            expect(f.store.getTask(old.id).revision?.base).toBe('d'.repeat(40)),
          );
        } else {
          await f.engine.reconcile(old.id);
        }
        expect(
          f.store
            .events(old.id)
            .filter((e) => e.id > lastEvent && e.type === 'task.state')
            .map((e) => e.data),
        ).not.toContainEqual(expect.objectContaining({ state: 'needs_input' }));
        expect(f.store.activeJobs(old.id)).toHaveLength(1);
        expect(f.store.getTask(old.id)).toMatchObject({
          state: 'reviewing',
          review: { id: handle.id, revision: { base: 'd'.repeat(40) } },
        });
      } finally {
        await f.close();
      }
    },
  );

  it.each(['queued replacement', 'model started', 'lost replacement', 'other failure'])(
    'restores a session after a queued review changed base: %s',
    async (scenario) => {
      const f = await setup(daddyFixture(true));
      try {
        await f.engine.review(f.task.id, true);
        const old = f.store.getTask(f.task.id);
        const first = f.store.activeJobs(old.id)[0];
        const handle = old.review!;
        f.store.setSetting('demo-review:' + handle.id, {
          ...(await f.provider.getReview(prRef(old), handle)),
          body: `Review in progress.\n\n<!-- ${handle.marker} -->`,
        });
        if (scenario === 'model started') f.store.event(old.id, 'runtime.execution', {}, first.id);
        f.setRemote({ base: 'd'.repeat(40), start: 'd'.repeat(40) });
        await f.worker.tick();
        await vi.waitFor(() =>
          expect(f.store.jobs(old.id).find((job) => job.id === first.id)?.status).toBe('cancelled'),
        );
        const [replacement] = f.store.activeJobs(old.id);
        expect(replacement).toMatchObject({
          kind: 'review',
          generation: old.generation + 1,
          nativeReviewMarker: handle.marker,
        });
        if (scenario === 'lost replacement') f.store.cancelJobs(old.id);
        if (scenario === 'other failure') {
          const other = await f.daddy.createTask(f.group.id, {
            requirements: 'Check the queue',
            requestId: 'other',
          });
          const [job] = f.store.activeJobs(other.id);
          f.store.saveJob({ ...job, status: 'failed', finishedAt: new Date().toISOString() });
        }
        f.daddy.start();
        const recovery = f.store.daddyJobs(f.group.id).filter((job) => job.trigger === 'recovery');
        expect(recovery).toHaveLength(scenario === 'queued replacement' ? 0 : 1);
        if (scenario !== 'lost replacement') {
          expect(f.store.activeJobs(old.id)).toEqual([replacement]);
          expect(f.store.getTask(old.id).round).toBe(old.round);
        }
      } finally {
        await f.close();
      }
    },
  );

  it.each([
    { conflict: false, legacy: false },
    { conflict: true, legacy: false },
    { conflict: true, legacy: true },
  ])(
    'publishes incomplete findings and dispatches the assigned author: %j',
    async ({ conflict, legacy }) => {
      const f = await setup();
      try {
        await f.daddy.settings(f.group.id, { autoMerge: true });
        await f.engine.review(f.task.id, true);
        const task = f.store.getTask(f.task.id);
        const handle = { ...task.review!, authorId: 'owner' };
        f.store.saveTask({ ...task, review: handle });
        saveWorkerSlots(f.store, f.store.getGroup(f.group.id), [{ number: 1, taskId: task.id }]);
        f.store.setSetting('demo-review:' + handle.id, {
          ...(await f.provider.getReview(prRef(task), handle)),
          authorId: 'owner',
        });
        const job = f.store.claim()!;
        await f.engine.broker.call(job, 'add_comment', {
          key: 'R1',
          body: 'Fix the visible defect',
        });
        await f.engine.broker.call(job, 'set_summary', {
          body: 'Verified one defect. Full validation remains open.',
        });
        const result = {
          status: 'incomplete' as const,
          summary: 'A required check is blocked.',
          checkedHead: task.revision!.head,
          question: conflict ? '' : 'Which API decision was approved?',
        };
        if (conflict) {
          f.setRemote({
            mergeable: false,
            mergeConflict: true,
            base: 'd'.repeat(40),
            start: 'd'.repeat(40),
          });
          Object.assign(f.provider, { targetAdvanced: async () => true });
        }
        if (legacy) {
          f.store.event(
            task.id,
            'runtime.item',
            { type: 'agentMessage', phase: 'final_answer', text: JSON.stringify(result) },
            job.id,
          );
          f.store.saveTask({
            ...f.store.getTask(task.id),
            state: 'needs_input',
            resumeState: 'reviewing',
            reason: result.summary,
          });
        } else await f.engine.completeJob(job, result);
        f.store.saveJob({ ...job, status: 'completed' });
        if (legacy) {
          await f.engine.retryInterruptedStep(task.id);
          await f.engine.retryInterruptedStep(task.id);
        }
        expect(f.store.getTask(task.id)).toMatchObject({
          state: 'awaiting_publication',
          reviewFinished: false,
        });

        // A restart after the native write must adopt the same published review.
        if (legacy) await f.provider.publish(prRef(task), handle);
        await f.engine.publish(task.id);
        expect((await f.provider.getReview(prRef(task), handle)).status).toBe('published');
        expect(
          f.store
            .events(task.id)
            .filter(
              (e) =>
                e.type === 'operation.completed' &&
                (e.data as { operationId?: string }).operationId === handle.marker + ':publish',
            ),
        ).toHaveLength(legacy ? 0 : 1);
        const next = f.store.getTask(task.id);
        expect(next).toMatchObject({
          state: 'fixing',
          reviewFinished: false,
          feedback: {
            status: 'published',
            comments: [{ body: expect.stringContaining('Fix the visible defect') }],
          },
        });
        expect(!!next.fixingMergeConflict).toBe(conflict);
        if (!conflict) expect(f.engine.coordinationBlocker(next)?.question).toBe(result.question);
        expect(f.store.activeJobs(task.id)).toMatchObject([{ role: 'author', kind: 'fix' }]);
        expect(workerSlots(f.store, f.store.getGroup(f.group.id))[0].taskId).toBe(task.id);
        await f.poll();
        expect(f.send).not.toHaveBeenCalled();
      } finally {
        await f.close();
      }
    },
  );

  it('keeps external edits private when the partial findings change before publication', async () => {
    const f = await setup();
    try {
      await f.engine.review(f.task.id, true);
      const t = f.store.getTask(f.task.id),
        handle = { ...t.review!, authorId: 'owner' };
      f.store.saveTask({ ...t, review: handle });
      f.store.setSetting('demo-review:' + handle.id, {
        ...(await f.provider.getReview(prRef(t), handle)),
        authorId: 'owner',
      });
      const job = f.store.claim()!;
      await f.engine.broker.call(job, 'add_comment', { key: 'R1', body: 'Service finding' });
      await f.engine.broker.call(job, 'set_summary', { body: 'Service summary' });
      await f.engine.completeJob(job, {
        status: 'incomplete',
        checkedHead: t.revision!.head,
        summary: 'Blocked',
      });
      f.store.saveJob({ ...job, status: 'completed' });
      await f.provider.updateSummary(prRef(t), handle, 'Private human note');
      await expect(f.engine.publish(t.id)).rejects.toMatchObject({ code: 'draft_changed' });
      expect((await f.provider.getReview(prRef(t), handle)).status).toBe('draft');
      expect(f.store.activeJobs(t.id)).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  it.each([
    {
      scenario: 'empty draft, reconcile before resource resume',
      legacy: false,
      ownerPaused: false,
    },
    { scenario: 'findings after multiple legacy base changes', legacy: true },
    { scenario: 'empty draft persisted with a stale resource marker', legacyPause: true },
    {
      scenario: 'findings persisted with a stale resource marker',
      legacy: true,
      legacyPause: true,
    },
    { scenario: 'owner pause with a stale resource marker', legacyPause: true, ownerPaused: true },
  ])(
    'handles a target-branch advance with a resource-paused GitHub review ($scenario)',
    async ({ legacy, legacyPause, ownerPaused }) => {
      const previousBase = 'b9fd4147112ca77d3d76a9cf5924ae2bce5a0590';
      const f = await setup(daddyFixture(), {
        head: legacy
          ? 'f9b309ee72b7d5d1490c2d21c5653ea942c2747f'
          : '743ed0b7404411a04341e85a4cd7291e523c1c4b',
        base: previousBase,
        start: previousBase,
      });
      try {
        const generation = legacy ? 69 : 29;
        f.store.saveTask({ ...f.store.getTask(f.task.id), generation: generation - 1 });
        await f.engine.review(f.task.id, true);
        const old = f.store.getTask(f.task.id);
        const handle = { ...old.review!, authorId: 'reviewer' };
        const key = 'demo-review:' + handle.id;
        f.store.saveTask({ ...old, review: handle });
        f.store.setSetting(key, {
          ...(await f.provider.getReview(prRef(old), handle)),
          authorId: handle.authorId,
          body: `Review in progress.

<!-- ${handle.marker} -->`,
        });
        const job = f.store.claim()!;
        const finding = legacy
          ? ((await f.engine.broker.call(job, 'add_comment', {
              key: 'finding',
              body: 'Check layout',
            })) as { id: string })
          : undefined;
        const earlier = await f.provider.getReview(prRef(old), handle);
        let restoredDeletion = earlier.comments;
        if (finding) {
          await f.engine.broker.call(job, 'set_summary', { body: 'Earlier summary' });
          earlier.body = (await f.provider.getReview(prRef(old), handle)).body;
          await f.engine.broker.call(job, 'edit_comment', {
            id: finding.id,
            body: 'Check spacing',
          });
          if (legacyPause) {
            for (let version = 0; version < 98; version++)
              await f.engine.broker.call(job, 'set_summary', { body: `Intermediate ${version}` });
            f.store.db
              .prepare(
                `WITH RECURSIVE history(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM history WHERE n<50000)
                 INSERT INTO events(task_id,type,data,at)
                 SELECT ?, 'runtime.item', '{}', ? FROM history`,
              )
              .run(old.id, new Date().toISOString());
          }
          await f.engine.broker.call(job, 'set_summary', { body: 'Current summary' });
          const removed = (await f.engine.broker.call(job, 'add_comment', {
            key: 'removed',
            body: 'Resolved finding',
          })) as { id: string };
          restoredDeletion = (await f.provider.getReview(prRef(old), handle)).comments;
          await f.engine.broker.call(job, 'remove_comment', {
            id: removed.id,
            reason: 'Already resolved',
            outcome: 'withdrawn',
          });
        }
        const draft = await f.provider.getReview(prRef(old), handle);
        await f.engine.chat(old.id, legacy ? 'reviewer' : 'author', 'Queued during review');
        await f.engine.interruptTask(old.id, 'Disk threshold', 'resource.pause');
        expect(f.store.jobs(old.id).at(-1)).toMatchObject({ kind: 'chat', status: 'cancelled' });
        expect(f.store.jobs(old.id).find(({ id }) => id === job.id)?.status).toBe('cancelled');
        const base = '9bf00a4f8ca1bb3ae882ed58da1a0186aaac73e7';
        const targetAdvanced = vi.fn(async () => false);
        Object.assign(f.provider, { targetAdvanced });
        if (!legacy || legacyPause) {
          f.setRemote({ base, start: base });
          if (legacyPause) {
            // Older reconciliation had no resource-pause guard and saved the new pin first.
            const waiting = vi
              .spyOn(
                f.engine as unknown as { reviewWaitingForResources(): boolean },
                'reviewWaitingForResources',
              )
              .mockReturnValue(false);
            try {
              await f.engine.reconcile(old.id);
            } finally {
              waiting.mockRestore();
            }
            expect(f.store.getTask(old.id)).toMatchObject({
              generation: generation + 2,
              revision: { base },
              review: { revision: old.revision },
              resourcePause: { generation: generation + 1 },
            });
          }
          await f.engine.reconcile(old.id);
          await f.engine.retryInterruptedStep(old.id);
          await f.engine.review(old.id, true);
          expect(f.store.activeJobs(old.id)).toHaveLength(0);
          expect(f.store.getTask(old.id)).toMatchObject({
            revision: { base: legacyPause ? base : previousBase },
            resourcePause: { generation: generation + 1 },
          });
        }
        if (ownerPaused) {
          await f.engine.action(old.id, 'pause');
          f.daddy.tick();
          await f.engine.reconcile(old.id);
          await f.engine.retryInterruptedStep(old.id);
          await expect(f.engine.review(old.id, true)).rejects.toMatchObject({
            code: 'task_paused',
          });
          expect(f.store.getTask(old.id).state).toBe('paused');
          expect(f.store.activeJobs(old.id)).toHaveLength(0);
          return;
        }
        f.daddy.tick();
        await vi.waitFor(() => expect(f.store.getTask(old.id).resourcePause).toBeUndefined());
        expect(f.store.getTask(old.id)).toMatchObject({
          state: 'needs_input',
          generation: generation + (legacyPause ? 2 : 1),
        });
        f.setRemote({ base, start: base });
        const currentBase = legacy && !legacyPause ? 'd'.repeat(40) : base;
        if (legacy && !legacyPause) {
          // Reach the persisted stale-draft state while the native draft cannot be carried.
          f.store.setSetting(key, { ...draft, body: 'Unrecognized native edit' });
          await f.engine.reconcile(old.id);
          expect(f.store.getTask(old.id)).toMatchObject({
            state: 'needs_input',
            generation: generation + 2,
            revision: { base },
            review: { revision: old.revision },
          });
          await f.engine.action(old.id, 'resume');
          await f.engine.reconcile(old.id);
          expect(f.store.getTask(old.id).reason).toBe('Review points to a different revision');
          f.setRemote({ base: currentBase, start: currentBase });
          await f.engine.reconcile(old.id);
          expect(f.store.getTask(old.id)).toMatchObject({
            generation: generation + 3,
            revision: { base: currentBase },
          });
          await f.engine.action(old.id, 'resume');
          f.store.setSetting(key, draft);
          await f.engine.reconcile(old.id);
        }
        await f.engine.retryInterruptedStep(old.id);
        expect(f.store.activeJobs(old.id)).toHaveLength(0);
        targetAdvanced.mockResolvedValue(true);
        for (const patch of [
          { state: 'closed' as const },
          { draft: true },
          { branch: 'another-source' },
          { targetBranch: 'another-target' },
          { head: 'e'.repeat(40) },
        ]) {
          f.setRemote(patch);
          await f.engine.retryInterruptedStep(old.id);
          expect(f.store.activeJobs(old.id)).toHaveLength(0);
          f.setRemote({ ...old.pr!, base: currentBase, start: currentBase });
        }
        for (const patch of [
          { authorId: 'another-reviewer' },
          { body: 'Unrecognized native edit' },
          ...(finding
            ? [
                { comments: [] },
                { comments: earlier.comments },
                { comments: restoredDeletion },
                { body: earlier.body },
                {
                  body: `Review in progress.

<!-- ${handle.marker} -->`,
                },
              ]
            : []),
        ]) {
          f.store.setSetting(key, { ...draft, ...patch });
          await f.engine.retryInterruptedStep(old.id);
          expect(f.store.activeJobs(old.id)).toHaveLength(0);
        }
        f.store.setSetting(key, draft);
        const pending = handle.marker + ':' + job.id + ':set_summary:lost-response';
        f.store.db
          .prepare('INSERT INTO operations VALUES(?,?,?,?,NULL)')
          .run(pending, old.id, 'pending', 'unconfirmed-summary');
        await f.engine.retryInterruptedStep(old.id);
        expect(f.store.activeJobs(old.id)).toHaveLength(0);
        f.store.db.prepare('DELETE FROM operations WHERE id=?').run(pending);

        if (legacy) {
          // Confirm that older removal receipts are still useful when their decision was saved.
          f.store.db
            .prepare("UPDATE operations SET result='null' WHERE task_id=? AND id GLOB ?")
            .run(old.id, handle.marker + ':*:remove_comment:*');
          if (legacyPause) await f.engine.retryInterruptedStep(old.id);
          else {
            await f.engine.review(old.id, true);
            expect(targetAdvanced).toHaveBeenCalledWith(prRef(old), base, currentBase);
          }
        } else await f.engine.retryInterruptedStep(old.id);
        await f.engine.retryInterruptedStep(old.id);
        expect(targetAdvanced).toHaveBeenCalledWith(prRef(old), previousBase, base);
        const recovered = f.store.getTask(old.id);
        expect(recovered).toMatchObject({
          state: 'reviewing',
          review: { id: handle.id, marker: handle.marker, revision: { base: currentBase } },
          reviewFinished: false,
        });
        expect(recovered.draftRecheck).toEqual(finding ? { commentIds: [finding.id] } : undefined);
        expect(f.store.activeJobs(old.id)).toMatchObject([
          { kind: 'review', generation: recovered.generation },
        ]);
        const result = {
          status: 'completed' as const,
          summary: 'Reviewed',
          checkedHead: old.revision!.head,
        };
        await f.engine.completeJob(job, result);
        await expect(
          f.engine.broker.call(job, 'set_summary', { body: 'Late summary' }),
        ).rejects.toMatchObject({ code: 'stale_run' });
        expect(f.store.getTask(old.id).reviewFinished).toBe(false);
        expect(await f.provider.getReview(prRef(old), handle)).toEqual(draft);
        if (finding) {
          const unchecked = f.store.claim()!;
          await f.engine.completeJob(unchecked, result);
          expect(f.store.getTask(old.id).reviewFinished).toBe(false);
          f.store.saveJob({ ...unchecked, status: 'completed' });
          const checked = f.store.claim()!;
          await f.engine.broker.call(checked, 'edit_comment', {
            id: finding.id,
            body: 'Verified against the new base',
          });
          await f.engine.broker.call(checked, 'set_summary', { body: 'Rechecked' });
          await f.engine.completeJob(checked, result);
          expect(f.store.getTask(old.id)).toMatchObject({
            state: 'awaiting_publication',
            reviewFinished: true,
          });
        }
      } finally {
        await f.close();
      }
    },
  );

  it('retains recorded draft findings across a target advance and requires a new check before publication', async () => {
    const f = await setup();
    try {
      await f.daddy.settings(f.group.id, { autoMerge: true });
      await f.engine.review(f.task.id, true);
      const old = f.store.getTask(f.task.id);
      const handle = { ...old.review!, authorId: 'reviewer' };
      const key = 'demo-review:' + handle.id;
      f.store.saveTask({
        ...old,
        review: handle,
        ticketRepository: {
          baseHead: old.revision!.base,
          baseBranch: old.pr!.targetBranch,
          branch: old.pr!.branch,
          cloneUrl: old.pr!.cloneUrl,
        },
      });
      f.store.setSetting(key, {
        ...(await f.provider.getReview(prRef(old), handle)),
        authorId: handle.authorId,
      });
      const job = f.store.claim()!;
      const { id } = (await f.engine.broker.call(job, 'add_comment', {
        key: 'finding',
        body: 'Check layout',
      })) as { id: string };
      await f.engine.broker.call(job, 'set_summary', { body: 'Old summary' });
      const before = await f.provider.getReview(prRef(old), handle);
      const comment = before.comments[0];
      Object.assign(f.provider, { targetAdvanced: async () => true });
      f.setRemote({ base: 'd'.repeat(40), start: 'd'.repeat(40) });
      f.store.setSetting(key, {
        ...before,
        comments: [{ ...comment, body: 'Private human edit' }],
      });
      await f.engine.reconcile(old.id);
      await f.engine.retryInterruptedStep(old.id);
      expect(f.store.getTask(old.id).state).toBe('needs_input');
      f.store.setSetting(key, before);
      const observedEdit = handle.marker + ':' + job.id + ':edit_comment:lost-response';
      const digest = createHash('sha256')
        .update(JSON.stringify({ id, body: 'Check layout' }))
        .digest('hex');
      f.store.db
        .prepare('INSERT INTO operations VALUES(?,?,?,?,NULL)')
        .run(observedEdit, old.id, 'pending', digest);
      // A timeout remains uncertain. A refused legacy REST edit can be retired after a native read.
      const op = handle.marker + ':' + job.id + ':edit_comment:old:hash';
      f.store.db
        .prepare('INSERT INTO operations VALUES(?,?,?,?,NULL)')
        .run(op, old.id, 'pending', 'different-text');
      await f.engine.retryInterruptedStep(old.id);
      expect(
        f.store.db.prepare('SELECT status FROM operations WHERE id=?').get(observedEdit)?.status,
      ).toBe('done');
      expect(f.store.getTask(old.id).reason).toContain('Waiting to confirm');
      expect(f.store.activeJobs(old.id)).toHaveLength(0);
      f.store.event(old.id, 'operation.uncertain', {
        operationId: op,
        error: `AppError: PATCH /repos/${old.ref.repo}/pulls/comments/${id}: HTTP 404 Not Found`,
      });

      await f.engine.retryInterruptedStep(old.id);
      expect(f.store.getTask(old.id)).toMatchObject({
        state: 'reviewing',
        review: { id: handle.id },
        draftRecheck: { commentIds: [id] },
      });
      // Reopening the store first fences the crashed reviewer. Only its confirmed native work can be resumed.
      const interrupted = f.store.claim()!;
      f.engine.recoverInterruptedJobs();
      expect(f.store.getTask(old.id).state).toBe('needs_input');
      await f.engine.retryInterruptedStep(old.id);
      expect(f.store.getTask(old.id)).toMatchObject({
        state: 'reviewing',
        review: { id: handle.id },
        draftRecheck: { commentIds: [id] },
      });
      expect(f.store.jobs(old.id).find((j) => j.id === interrupted.id)?.status).toBe('failed');
      const first = f.store.claim()!;
      const result = {
        status: 'completed' as const,
        summary: 'Reviewed',
        checkedHead: old.revision!.head,
      };
      await f.engine.completeJob(first, result);
      f.store.saveJob({ ...first, status: 'completed' });
      expect(f.store.getTask(old.id).reviewFinished).toBe(false);
      const second = f.store.claim()!;
      await f.engine.broker.call(second, 'edit_comment', {
        id,
        body: 'Verified against the new base',
      });
      await f.engine.broker.call(second, 'set_summary', { body: 'Rechecked' });
      await f.engine.completeJob(second, result);
      expect(f.store.getTask(old.id)).toMatchObject({
        state: 'awaiting_publication',
        reviewFinished: true,
      });
    } finally {
      await f.close();
    }
  });

  it('recovers an exhausted shared reviewer once, retaining its native draft and coordinator thread', async () => {
    const f = await setup();
    try {
      await f.daddy.settings(f.group.id, { autoMerge: true });
      await f.engine.review(f.task.id, true);
      const job = f.store.claim()!;
      job.threadId = 'codex:old';
      const group = f.store.getGroup(f.group.id);
      group.reviewerThreadId = job.threadId;
      group.daddyThreadId = 'codex:coordinator';
      f.store.saveGroup(group);
      const failure = new AppError(
        'incomplete_turn',
        'Codex turn failed: {"codexErrorInfo":"contextWindowExceeded"}',
      );
      f.engine.failJob(job, failure);
      f.store.saveJob({ ...job, status: 'failed', error: String(failure) });
      const old = f.store.getTask(f.task.id);
      const key = 'demo-review:' + old.review!.id;
      const draft = await f.provider.getReview(prRef(old), old.review!);
      const tip = 'd'.repeat(40);
      f.setRemote({ base: tip, start: tip });
      f.store.setSetting(key, { ...draft, body: 'Private review notes' });
      await f.engine.retryInterruptedStep(old.id);
      expect(f.store.activeJobs(old.id)).toHaveLength(0);
      f.store.setSetting(key, {
        ...draft,
        body: `Review in progress.\n\n<!-- ${old.review!.marker} -->`,
      });
      f.setRemote({ checks: 'pending' });
      await Promise.all([
        f.engine.retryInterruptedStep(old.id),
        f.engine.retryInterruptedStep(old.id),
      ]);
      expect(f.store.getTask(old.id)).toMatchObject({
        state: 'awaiting_review_checks',
        reviewFinished: false,
        review: { id: old.review!.id, revision: { base: tip } },
      });
      expect(f.store.getGroup(group.id).daddyThreadId).toBe('codex:coordinator');
      expect(f.store.getGroup(group.id).reviewerThreadId).toBeUndefined();
      const round = f.store.getTask(old.id).round;
      expect(f.store.activeJobs(old.id)).toHaveLength(0);
      await f.engine.review(old.id);
      expect(f.store.activeJobs(old.id)).toHaveLength(0);
      f.setRemote({ checks: 'passing' });
      await f.engine.review(old.id);
      expect(f.store.getTask(old.id)).toMatchObject({
        state: 'reviewing',
        round,
        review: { id: old.review!.id },
      });
      const retry = f.store.claim()!;
      expect(retry.freshContextRetry).toBe(true);
      f.engine.failJob(retry, failure);
      f.store.saveJob({ ...retry, status: 'failed', error: String(failure) });
      await f.engine.retryInterruptedStep(old.id);
      expect(f.store.activeJobs(old.id)).toHaveLength(0);
      expect(f.send).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

  it.each(['quota', 'timeout'] as const)(
    'rechecks the native placeholder before automatically resuming a %s review',
    async (cause) => {
      const f = await setup();
      try {
        await f.daddy.settings(f.group.id, { autoMerge: true });
        await f.engine.review(f.task.id, true);
        const job = f.store.claim()!;
        const error =
          cause === 'quota'
            ? new AppError(
                'provider_403',
                'GET /repos/test/repo/pulls/12: HTTP 403 {\n  "message":"API rate limit exceeded for user ID 7."\n}\n',
              )
            : new AppError('run_timeout', 'Agent exceeded the configured run time limit');
        f.engine.failJob(job, error);
        f.store.saveJob({ ...job, status: 'failed', error: String(error), errorCode: error.code });
        const t = f.store.getTask(f.task.id),
          key = 'demo-review:' + t.review!.id;
        const draft = await f.provider.getReview(prRef(t), t.review!);
        const group = f.store.getGroup(f.group.id);
        group.reviewerThreadId = 'codex:existing';
        f.store.saveGroup(group);
        f.store.setSetting(key, {
          ...draft,
          body: `Review in progress.\n\n<!-- ${t.review!.marker} -->`,
        });
        f.setRemote({ base: 'e'.repeat(40), start: 'e'.repeat(40) });
        await f.engine.retryInterruptedStep(t.id);
        expect(f.store.getTask(t.id)).toMatchObject({
          state: 'reviewing',
          review: { id: t.review!.id, revision: { base: 'e'.repeat(40) } },
        });
        expect(f.store.getGroup(group.id).reviewerThreadId).toBe('codex:existing');
        expect(f.store.activeJobs(t.id)).toHaveLength(1);
      } finally {
        await f.close();
      }
    },
  );

  it('archives a stale service draft before deletion and opens a fresh draft only on the confirmed saved head', async () => {
    const f = await setup();
    try {
      const t = f.store.getTask(f.task.id),
        old = t.review!,
        head = 'e'.repeat(40);
      await f.daddy.settings(f.group.id, { autoMerge: true });
      old.authorId = '123';
      t.state = 'needs_input';
      t.pendingFix = { revision: t.revision! };
      t.pendingAuthorHead = head;
      t.pr = { ...t.pr!, head };
      t.revision = { ...t.revision!, head };
      t.reason = `Saved fix ${head} is on the PR. Inspect the earlier draft review ${old.id} before starting another review.`;
      f.setRemote({ head, mergeConflict: true });
      const key = 'demo-review:' + old.id,
        snapshot = await f.provider.getReview(prRef(t), old);
      const draft = {
        ...snapshot,
        status: 'draft',
        body: `Review in progress.\n\n<!-- ${old.marker} -->`,
      };
      const discard = vi.fn(async () => {
        expect(f.store.setting('review.archive:' + t.id + ':' + old.id)).toEqual(draft);
        f.store.setSetting(key, { ...draft, status: 'missing' });
      });
      Object.assign(f.provider, { discardSupersededDraft: discard });
      f.store.saveTask(t);
      f.store.setSetting(key, { ...draft, body: 'Human edit' });
      await f.engine.review(t.id, true);
      expect(discard).not.toHaveBeenCalled();
      f.store.saveTask(t);
      f.store.setSetting(key, draft);
      await f.engine.review(t.id, true);
      expect(discard).toHaveBeenCalledTimes(1);
      const current = f.store.getTask(t.id);
      expect(current).toMatchObject({
        state: 'reviewing',
        review: { revision: { head } },
        reviewFinished: false,
      });
      expect(current.review!.id).not.toBe(old.id);
      expect(f.store.activeJobs(t.id)).toHaveLength(1);
    } finally {
      await f.close();
    }
  });

  it.each([
    'stale admission',
    'restart on same base',
    'restart with advanced base',
    'confirmed included fix',
  ] as const)(
    'continues a published fix after %s while keeping its original head',
    async (cause) => {
      const f = await setup();
      try {
        const confirmedHead = '9'.repeat(40);
        if (cause === 'confirmed included fix') {
          const t = f.store.getTask(f.task.id);
          const author = f.store.enqueue(t, 'author', 'fix', 'Earlier correction');
          f.store.saveJob({ ...author, status: 'completed' });
          f.store.event(
            t.id,
            'author.fixes_saved',
            {
              head: confirmedHead,
              revision: { ...t.revision, head: 'f'.repeat(40) },
              branch: t.pr!.branch,
              targetBranch: t.pr!.targetBranch,
            },
            author.id,
          );
          f.store.event(t.id, 'author.submitted', { head: confirmedHead, pushed: true });
          f.store.event(t.id, 'revision.changed', {
            revision: { ...t.revision, head: confirmedHead },
          });
        }
        await f.engine.review(f.task.id, true);
        const review = f.store.claim()!;
        const pinned = f.store.getTask(f.task.id).revision!;
        await f.engine.broker.call(review, 'add_comment', {
          key: 'action',
          body: 'Fix the layout',
        });
        await f.engine.completeJob(review, {
          status: 'completed',
          summary: 'Found an issue',
          checkedHead: pinned.head,
        });
        f.store.saveJob({ ...review, status: 'completed' });
        await f.engine.publish(f.task.id);
        const original = f.store.activeJobs(f.task.id)[0];
        const target = 'd'.repeat(40);
        const advanced = vi.fn(
          async (_ref: unknown, before: string, after: string) =>
            (before === pinned.base && after === target) ||
            (before === confirmedHead && after === pinned.head),
        );
        Object.assign(f.provider, { targetAdvanced: advanced });
        if (cause !== 'restart on same base') f.setRemote({ base: target, start: target });
        await f.engine.reconcile(f.task.id);
        expect(f.store.activeJobs(f.task.id).map((j) => j.id)).toEqual([original.id]);
        const job = f.store.claim()!;
        const error = new AppError(
          'stale_revision',
          'The PR changed before the queued job started. Reconcile and review the new revision.',
        );
        if (cause === 'stale admission' || cause === 'confirmed included fix') {
          f.engine.failJob(job, error);
          f.store.saveJob({
            ...job,
            status: 'failed',
            errorCode: error.code,
            error: String(error),
          });
        } else {
          f.engine.recoverInterruptedJobs();
        }
        f.setRemote({ head: 'e'.repeat(40) });
        const checkpoint = vi.fn();
        if (cause === 'confirmed included fix')
          f.store.saveTask({ ...f.store.getTask(f.task.id), pendingAuthorHead: confirmedHead });
        await f.engine.recoverInterruptedFix(f.task.id, checkpoint);
        expect(f.store.getTask(f.task.id).state).toBe('needs_input');
        f.setRemote({ head: pinned.head });
        await f.engine.recoverInterruptedFix(f.task.id, checkpoint);
        expect(f.store.getTask(f.task.id)).toMatchObject({ state: 'fixing', revision: pinned });
        expect(f.store.activeJobs(f.task.id)).toHaveLength(1);
        expect(checkpoint).not.toHaveBeenCalled();
        vi.spyOn(f.checkouts, 'prepare').mockResolvedValue(f.dir);
        const saved = 'f'.repeat(40);
        vi.spyOn(f.checkouts, 'commitFix').mockResolvedValue(saved);
        f.agentRuntime.run.mockImplementationOnce(async (input) => {
          expect(input.task.feedback?.comments[0]?.body).toContain('Fix the layout');
          return { status: 'completed', summary: 'Layout fixed', checkedHead: pinned.head };
        });
        await f.worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: 'awaiting_push',
            pendingAuthorHead: saved,
          }),
        );
        expect(f.agentRuntime.run).toHaveBeenCalledOnce();
      } finally {
        await f.close();
      }
    },
  );
  it.each(
    (['author', 'reviewer'] as const).flatMap((role) =>
      (['full', 'legacy', 'lost-state', 'lost-message'] as const).map((journal) => ({
        role,
        journal,
      })),
    ),
  )('recovers the reminder owner by completion order: %j', async ({ role, journal }) => {
    const f = await setup(daddyFixture(true));
    try {
      const current = () => f.store.getTask(f.task.id);
      f.store.saveTask({ ...current(), state: 'fixing' });
      for (const reverse of journal === 'lost-message' ? [false] : [false, true]) {
        await f.engine.chat(f.task.id, role, 'First');
        if (journal !== 'lost-message')
          await f.engine.chat(f.task.id, role === 'author' ? 'reviewer' : 'author', 'Second');
        const chats = f.store.activeJobs(f.task.id).filter(({ kind }) => kind === 'chat');
        const order = reverse ? [...chats].reverse() : chats;
        for (const chat of order) {
          const job = f.store.claim(({ id }) => id === chat.id)!;
          const result = {
            status: 'needs_input' as const,
            summary: 'Please confirm',
            question:
              'Review authorization\n' +
              (journal !== 'legacy' || chat.id === chats[0].id ? 'pending' : 'approved'),
            checkedHead: current().revision!.head,
          };
          const recorded = redactEvent(result);
          expect(recorded).toMatchObject({ question: 'Review authorization\n[REDACTED]' });
          f.store.event(f.task.id, 'runtime.result', recorded, chat.id);
          await f.engine.completeJob(job, result);
          f.store.saveJob({ ...job, status: 'completed' });
        }
        const expected = order.at(-1)!;
        const requestKey = taskRequestKey(f.store, current());
        expect(requestKey).toBeDefined();
        expect(current().inputRequest?.runId).toBe(expected.id);
        f.store.saveTask({ ...current(), inputRequest: undefined });
        f.store.db
          .prepare("UPDATE events SET run_id=NULL WHERE task_id=? AND type='task.state'")
          .run(f.task.id);
        if (journal === 'lost-state')
          f.store.db
            .prepare(
              "DELETE FROM events WHERE id=(SELECT max(id) FROM events WHERE task_id=? AND type='task.state')",
            )
            .run(f.task.id);
        if (journal === 'lost-message')
          f.store.db
            .prepare("DELETE FROM events WHERE task_id=? AND run_id=? AND type='message.created'")
            .run(f.task.id, expected.id);
        const reopened = new Store(join(f.dir, 'state.sqlite'));
        try {
          new Engine(reopened, () => f.provider).recoverInterruptedJobs();
          const restored = reopened.getTask(f.task.id);
          expect(taskRequestKey(reopened, restored)).toBe(requestKey);
          expect(restored.inputRequest).toMatchObject({ runId: expected.id, role: expected.role });
        } finally {
          reopened.close();
        }
      }
    } finally {
      await f.close();
    }
  });

  it.each(
    (['author', 'reviewer'] as const).flatMap((role) =>
      (['same', 'after', 'twice', 'before-and-after'] as const).flatMap((transfer) =>
        [false, true].map((wrongHead) => ({ role, transfer, wrongHead })),
      ),
    ),
  )(
    'recovers a delivered reminder on the accepted SHA: %j',
    async ({ role, transfer, wrongHead }) => {
      const f = await setup(daddyFixture(true));
      try {
        const current = () => f.store.getTask(f.task.id);
        f.store.saveTask({ ...current(), state: 'fixing' });
        vi.spyOn(f.checkouts, 'prepare').mockResolvedValue(f.dir);
        await f.engine.chat(f.task.id, role, 'Explain the review');
        if (transfer === 'before-and-after') {
          await f.daddy.pause(f.group.id);
          await f.daddy.resume(f.group.id);
        }
        const result = {
          status: 'needs_input' as const,
          summary: 'Please confirm',
          question: 'Review authorization\npending',
          checkedHead: current().revision!.head,
        };
        const record = redactEvent(result);
        expect(record).toMatchObject({ question: 'Review authorization\n[REDACTED]' });
        f.agentRuntime.run.mockImplementationOnce(async (input) => {
          input.onEvent('runtime.result', record);
          f.getPR.mockRejectedValueOnce(
            new GitHubRetryError('github_read_unavailable', '503', Date.now() + 30000, false, 503),
          );
          return result;
        });
        await f.worker.tick();
        await f.worker.waitForGroup(f.group.id);
        const queued = f.store.activeJobs(f.task.id)[0];
        expect(queued.deferredResult).toEqual(result);
        for (
          let pauses = transfer === 'same' ? 0 : transfer === 'twice' ? 2 : 1;
          pauses > 0;
          pauses--
        ) {
          await f.daddy.pause(f.group.id);
          await f.daddy.resume(f.group.id);
        }
        const retry = f.store.activeJobs(f.task.id)[0];
        expect(retry.id === queued.id).toBe(transfer === 'same');
        const checkedHead = wrongHead ? 'f'.repeat(40) : result.checkedHead;
        f.store.saveJob({
          ...retry,
          notBefore: undefined,
          deferredResult: { ...result, checkedHead },
        });
        await f.worker.tick();
        await f.worker.waitForGroup(f.group.id);
        expect(f.agentRuntime.run).toHaveBeenCalledTimes(1);
        expect(f.store.events(f.task.id)).toContainEqual(
          expect.objectContaining({
            runId: retry.id,
            type: 'chat.deferred_delivered',
            data: expect.objectContaining({ result: expect.objectContaining({ checkedHead }) }),
          }),
        );
        const requestKey = taskRequestKey(f.store, current());
        expect(requestKey).toBeDefined();
        expect(current().inputRequest?.runId).toBe(retry.id);
        f.store.saveTask({ ...current(), inputRequest: undefined });
        const reopened = new Store(join(f.dir, 'state.sqlite'));
        try {
          new Engine(reopened, () => f.provider).recoverInterruptedJobs();
          const restored = reopened.getTask(f.task.id);
          expect(taskRequestKey(reopened, restored)).toBe(wrongHead ? undefined : requestKey);
          expect(restored.inputRequest?.runId).toBe(wrongHead ? undefined : retry.id);
          expect(restored.inputRequest?.role).toBe(wrongHead ? undefined : role);
        } finally {
          reopened.close();
        }
      } finally {
        await f.close();
      }
    },
  );

  it.each(
    ['Which API decision was approved?', 'Review authorization\npending'].flatMap((question) =>
      (['direct', 'with-chat', 'deferred', 'wrong-head'] as const).map((path) => ({
        question,
        path,
      })),
    ),
  )(
    'releases recorded incomplete findings with recovered question %j',
    async ({ question, path }) => {
      const f = await setup(daddyFixture(true));
      try {
        await f.daddy.settings(f.group.id, { autoMerge: true });
        await f.engine.review(f.task.id, true);
        const task = f.store.getTask(f.task.id);
        const handle = { ...task.review!, authorId: 'owner' };
        f.store.saveTask({ ...task, review: handle });
        const key = 'demo-review:' + handle.id;
        f.store.setSetting(key, {
          ...(await f.provider.getReview(prRef(task), handle)),
          authorId: 'owner',
        });
        const job = f.store.claim()!;
        await f.engine.broker.call(job, 'add_comment', {
          key: 'R1',
          body: 'Fix the visible defect',
        });
        await f.engine.broker.call(job, 'set_summary', { body: 'Verified one defect' });
        const draft = await f.provider.getReview(prRef(task), handle);
        const result = {
          status: 'incomplete' as const,
          summary: 'Found a defect',
          question,
          checkedHead: task.revision!.head,
        };
        f.store.event(task.id, 'runtime.result', redactEvent(result), job.id);
        f.store.setSetting(key, {
          ...draft,
          comments: draft.comments.map((comment) => ({
            ...comment,
            body: 'Temporarily changed draft',
          })),
        });
        if (path === 'deferred' || path === 'wrong-head') {
          const unavailable = new GitHubRetryError(
            'github_read_unavailable',
            '503',
            Date.now() + 30000,
            false,
            503,
          );
          f.getPR.mockRejectedValueOnce(unavailable);
          await expect(f.engine.completeJob(job, result)).rejects.toBe(unavailable);
          const checkedHead = path === 'wrong-head' ? 'f'.repeat(40) : result.checkedHead;
          f.store.saveJob({ ...job, status: 'queued', deferredResult: { ...result, checkedHead } });
          const delivery = vi.spyOn(f.engine, 'completeJob');
          await f.worker.tick();
          await f.worker.waitForGroup(f.group.id);
          expect(delivery.mock.calls.at(-1)?.[1].checkedHead).toBe(checkedHead);
          expect(f.agentRuntime.run).not.toHaveBeenCalled();
          delivery.mockRestore();
        } else {
          await f.engine.completeJob(job, result);
          f.store.saveJob({ ...job, status: 'completed' });
        }
        const waiting = f.store.getTask(task.id);
        expect(waiting.state).toBe('needs_input');
        f.store.saveTask({ ...waiting, inputRequest: undefined });
        if (path === 'with-chat') {
          await f.engine.chat(task.id, 'author', 'What is the status?');
          const chat = f.store.claim()!;
          await f.engine.completeJob(chat, {
            status: 'completed',
            summary: 'Still investigating',
            checkedHead: result.checkedHead,
          });
          f.store.saveJob({ ...chat, status: 'completed' });
        }
        f.store.setSetting(key, draft);
        const reopened = new Store(join(f.dir, 'state.sqlite'));
        try {
          const engine = new Engine(reopened, () => f.provider);
          engine.recoverInterruptedJobs();
          const restored = reopened.getTask(task.id);
          if (path === 'wrong-head') {
            await engine.retryInterruptedStep(task.id);
            expect(reopened.getTask(task.id).state).toBe('needs_input');
            expect((await f.provider.getReview(prRef(task), handle)).status).toBe('draft');
            expect(reopened.activeJobs(task.id)).toHaveLength(0);
            return;
          }
          expect(taskRequestKey(reopened, restored)).toBeDefined();
          expect(restored.inputRequest?.runId).toBe(job.id);
          expect(engine.coordinationBlocker(restored)?.question).toBe(redactEvent(question));
          await engine.retryInterruptedStep(task.id);
          expect(reopened.getTask(task.id).state).toBe('awaiting_publication');
          await engine.publish(task.id);
          expect(reopened.getTask(task.id).feedback?.comments[0]?.body).toContain(
            'Fix the visible defect',
          );
          expect(reopened.activeJobs(task.id)).toMatchObject([{ kind: 'fix', role: 'author' }]);
        } finally {
          reopened.close();
        }
      } finally {
        await f.close();
      }
    },
  );

  it.each(
    ['Integration blocked on conflict', 'Review authorization\npending'].flatMap((summary) =>
      (['direct', 'deferred', 'wrong-head'] as const).map((path) => ({ summary, path })),
    ),
  )('checkpoints an interrupted fix with recorded summary %j', async ({ summary, path }) => {
    const f = await setup(daddyFixture(true));
    try {
      await f.daddy.settings(f.group.id, { autoMerge: true });
      const task = {
        ...f.store.getTask(f.task.id),
        state: 'fixing' as const,
        authorWorktree: f.dir,
      };
      f.store.saveTask(task);
      const next = f.store.enqueue(task, 'author', 'fix', 'Fix the published findings');
      const job = f.store.claim(({ id }) => id === next.id)!;
      const result = { status: 'incomplete' as const, summary, checkedHead: task.revision!.head };
      f.store.event(task.id, 'runtime.result', redactEvent(result), job.id);
      if (path === 'deferred' || path === 'wrong-head') {
        const unavailable = new GitHubRetryError(
          'github_read_unavailable',
          '503',
          Date.now() + 30000,
          false,
          503,
        );
        f.getPR.mockRejectedValueOnce(unavailable);
        await expect(f.engine.completeJob(job, result)).rejects.toBe(unavailable);
        const checkedHead = path === 'wrong-head' ? 'f'.repeat(40) : result.checkedHead;
        f.store.saveJob({ ...job, status: 'queued', deferredResult: { ...result, checkedHead } });
        const delivery = vi.spyOn(f.engine, 'completeJob');
        await f.worker.tick();
        await f.worker.waitForGroup(f.group.id);
        expect(delivery.mock.calls.at(-1)?.[1].checkedHead).toBe(checkedHead);
        expect(f.agentRuntime.run).not.toHaveBeenCalled();
        delivery.mockRestore();
      } else {
        await f.engine.completeJob(job, result);
        f.store.saveJob({ ...job, status: 'completed' });
      }
      f.setRemote({ mergeable: false, mergeConflict: true });
      const checkpoint = vi.fn(async (_task: unknown) => 'c'.repeat(40));
      const reopened = new Store(join(f.dir, 'state.sqlite'));
      try {
        const engine = new Engine(reopened, () => f.provider);
        await engine.recoverInterruptedFix(task.id, checkpoint);
        if (path === 'wrong-head') {
          expect(checkpoint).not.toHaveBeenCalled();
          expect(reopened.getTask(task.id).state).toBe('needs_input');
          return;
        }
        expect(checkpoint).toHaveBeenCalledOnce();
        expect(checkpoint.mock.calls[0][0]).toMatchObject({ revision: task.revision });
        expect(reopened.getTask(task.id)).toMatchObject({
          state: 'fixing',
          fixingMergeConflict: true,
          conflictCheckpoint: 'c'.repeat(40),
        });
      } finally {
        reopened.close();
      }
    } finally {
      await f.close();
    }
  });

  it('hands an incomplete published fix to conflict repair, keeping the local checkpoint and the worker’s slot', async () => {
    const f = await setup();
    try {
      await f.daddy.settings(f.group.id, { autoMerge: true });
      const task = f.store.getTask(f.task.id);
      task.state = 'fixing';
      task.authorWorktree = f.dir;
      f.store.saveTask(task);
      saveWorkerSlots(f.store, f.store.getGroup(f.group.id), [{ number: 1, taskId: task.id }]);
      f.setRemote({ mergeable: false, mergeConflict: true });
      const job = f.store.enqueue(task, 'author', 'fix', 'Fix the published findings');
      f.store.claim();
      const save = vi.fn(async () => 'c'.repeat(40));
      await f.engine.completeJob(
        job,
        {
          status: 'incomplete',
          summary: 'Integration blocked on conflict',
          checkedHead: task.revision!.head,
        },
        save,
      );
      f.store.saveJob({ ...job, status: 'completed' });
      expect(save).toHaveBeenCalledOnce();
      expect(f.store.getTask(task.id)).toMatchObject({
        state: 'fixing',
        fixingMergeConflict: true,
        conflictCheckpoint: 'c'.repeat(40),
      });
      expect(f.store.activeJobs(task.id)).toHaveLength(1);
      expect(f.daddy.board(f.group.id).workers.slots[0].taskId).toBe(task.id);
    } finally {
      await f.close();
    }
  });

  it('assigns one conflict repair, pushes a two-parent commit, then requires fresh review and CI', async () => {
    const fixture = daddyFixture();
    try {
      const repo = join(fixture.dir, 'source'),
        remoteRepo = join(fixture.dir, 'remote.git');
      mkdirSync(repo);
      const command = (...args: string[]) => git(args, repo);
      await command('init', '-b', 'main');
      await command('config', 'user.name', 'Test');
      await command('config', 'user.email', 'test@localhost');
      const commit = async (value: string) => {
        writeFileSync(join(repo, 'feature'), value + '\n');
        await command('add', 'feature');
        await command('commit', '-m', value);
        return command('rev-parse', 'HEAD');
      };
      const original = await commit('original');
      await command('switch', '-c', 'feature');
      const head = await commit('worker');
      await command('switch', 'main');
      const base = await commit('upstream');
      await command('clone', '--bare', repo, remoteRepo);
      const cloneUrl = 'ssh://git@github.com/test/repo.git';
      const f = await setup(
        fixture,
        { head, base: original, start: original, branch: 'feature', cloneUrl },
        repo,
      );
      f.setRemote({ base, start: base, mergeable: false, mergeConflict: true, checks: 'missing' });
      await f.poll();
      expect(f.store.busy(f.task.id)).toBe(false);
      await f.daddy.settings(f.group.id, { autoMerge: true });
      await Promise.all([f.poll(), f.poll()]);
      const task = f.store.getTask(f.task.id);
      expect(task).toMatchObject({
        state: 'fixing',
        fixingMergeConflict: true,
        revision: { head, base },
      });
      expect(f.store.activeJobs(task.id)).toHaveLength(1);
      expect(f.send).not.toHaveBeenCalled();
      const previousCopy = await f.checkouts.prepare(task, 'author');
      writeFileSync(join(previousCopy, 'untracked-note'), 'work in progress');
      writeFileSync(join(previousCopy, 'feature'), 'previous resolution');
      f.agentRuntime.run.mockImplementationOnce(async (input) => {
        expect(input.job.role).toBe('author');
        const preserved = previousCopy + '-before-conflict-' + head;
        expect(input.readPaths).toContain(preserved);
        expect(input.prompt).toContain(preserved);
        expect(readFileSync(join(preserved, 'untracked-note'), 'utf8')).toBe('work in progress');
        expect(readFileSync(join(preserved, 'feature'), 'utf8')).toBe('previous resolution');
        expect(input.prompt).toContain('resolving a GitHub PR conflict');
        expect(readFileSync(join(input.cwd, 'feature'), 'utf8')).toContain('<<<<<<<');
        await expect(f.checkouts.commitFix(input.task, 'premature')).rejects.toMatchObject({
          code: 'unresolved_merge',
        });
        expect(await git(['rev-parse', 'HEAD'], input.cwd)).toBe(head);
        await f.checkouts.prepareConflict(input.task);

        writeFileSync(join(input.cwd, 'feature'), 'first half of the resolution');
        throw new AppError('run_timeout', 'Agent exceeded the configured run time limit');
      });
      await f.worker.tick();
      await vi.waitFor(() => expect(f.store.activeJobs(task.id)[0]?.timeoutRetry).toBe(true));
      const retry = f.store.activeJobs(task.id)[0];
      expect(Date.parse(retry.notBefore!)).toBeGreaterThan(Date.now());
      expect(f.store.getTask(task.id)).toMatchObject({
        state: 'fixing',
        revision: { head, base },
        authorWorktree: previousCopy,
      });
      f.store.saveJob({ ...retry, notBefore: undefined });
      const newerBase = await commit('later upstream');
      const targetAdvanced = vi.fn(
        async (_ref: unknown, before: string, after: string) =>
          before === base && after === newerBase,
      );
      Object.assign(f.provider, { targetAdvanced });
      f.setRemote({ base: newerBase, start: newerBase });
      f.agentRuntime.run.mockImplementationOnce(async (input) => {
        expect(input.cwd).toBe(previousCopy);
        expect(await git(['rev-parse', 'MERGE_HEAD'], input.cwd)).toBe(base);
        expect(readFileSync(join(input.cwd, 'feature'), 'utf8')).toBe(
          'first half of the resolution',
        );

        // Exercise the real push path against a local bare remote. Disallow network transports.
        await git(['config', 'protocol.allow', 'never'], input.cwd);
        await git(['config', 'protocol.file.allow', 'always'], input.cwd);
        await git(['config', 'url.' + remoteRepo + '.insteadOf', cloneUrl], input.cwd);
        writeFileSync(join(input.cwd, 'feature'), 'upstream and worker\n');
        return { status: 'completed', summary: 'Combined both changes', checkedHead: head };
      });
      await f.worker.tick();
      await vi.waitFor(() => expect(f.store.getTask(task.id).state).toBe('awaiting_push'), {
        timeout: 5000,
      });
      const saved = f.store.getTask(task.id).pendingAuthorHead!;
      await f.engine.submitSavedFix(task.id, async (current, sha) => {
        await f.checkouts.pushSavedFix(current, sha);
        expect(await git(['rev-parse', 'refs/heads/feature'], remoteRepo)).toBe(saved);
        expect(await git(['show', '-s', '--format=%P', saved], remoteRepo)).toBe(head + ' ' + base);
        f.setRemote({ head: saved, mergeConflict: false, mergeable: true, checks: 'pending' });
      });
      expect(f.store.getTask(task.id)).toMatchObject({
        state: 'queued',
        revision: { base: newerBase, head: saved },
      });
      expect(targetAdvanced).toHaveBeenCalled();
      await f.poll();
      expect(f.send).not.toHaveBeenCalled();
      await f.engine.review(task.id);
      expect(f.store.getTask(task.id).state).toBe('awaiting_review_checks');
      expect(f.store.activeJobs(task.id)).toHaveLength(0);
      f.setRemote({ checks: 'passing' });
      await f.engine.review(task.id);
      const review = f.store.claim()!;
      await f.engine.completeJob(review, {
        status: 'completed',
        summary: 'Verified both branches',
        checkedHead: saved,
      });
      f.store.saveJob({ ...review, status: 'completed' });
      f.setRemote({ checks: 'pending' });
      await f.engine.publish(task.id);
      await f.poll();
      expect(f.send).not.toHaveBeenCalled();
      f.setRemote({ checks: 'passing' });
      await f.engine.reconcile(task.id);
      await f.poll();
      expect(f.send).toHaveBeenCalledExactlyOnceWith(saved);
    } finally {
      await fixture.close();
    }
  });

  it('rechecks readiness after GitHub definitively refuses a merge', async () => {
    const f = await setup();
    try {
      f.daddy.taskAutoMerge(f.group.id, f.task.id, 'on');
      f.send.mockRejectedValueOnce(new AppError('provider_405', 'Merge blocked', 405));
      await f.poll();
      const key = 'autoMerge.result:' + f.task.id;
      const result = f.store.setting<{ state: string; checkedAt: number }>(key)!;
      expect(result.state).toBe('waiting');
      expect(f.store.getTask(f.task.id).pr?.state).toBe('open');
      f.store.setSetting(key, { ...result, checkedAt: 0 });
      await f.poll();
      expect(f.prepareMerge).toHaveBeenCalledTimes(2);
      expect(f.store.getTask(f.task.id).pr?.state).toBe('merged');
    } finally {
      await f.close();
    }
  });

  it('reconciles a lost response without a second write, even if consent was since disabled', async () => {
    const f = await setup();
    try {
      f.daddy.taskAutoMerge(f.group.id, f.task.id, 'on');
      f.send.mockImplementationOnce(async () => {
        throw new Error('response lost');
      });
      await f.poll();
      await f.engine.action(f.task.id, 'pause');
      await f.engine.action(f.task.id, 'resume');
      const resultKey = 'autoMerge.result:' + f.task.id;
      const previous = f.store.setting<{ state: string; checkedAt: number }>(resultKey)!;
      expect(previous.state).toBe('uncertain');
      f.store.setSetting(resultKey, { ...previous, checkedAt: 0 });
      await f.poll();
      expect(f.send).toHaveBeenCalledTimes(1);
      f.setRemote({ state: 'merged', mergeCommit: 'confirmed' });
      f.daddy.taskAutoMerge(f.group.id, f.task.id, 'off');
      f.store.setSetting(resultKey, { ...previous, checkedAt: 0 });
      await f.poll();
      expect(f.store.getTask(f.task.id).pr?.mergeCommit).toBe('confirmed');
      expect(
        f.store.db.prepare("SELECT status FROM operations WHERE id LIKE 'auto-merge:%'").get()
          ?.status,
      ).toBe('done');
      expect(f.send).toHaveBeenCalledTimes(1);
    } finally {
      await f.close();
    }
  });
});

it.each([
  'confirmed',
  'unconfirmed',
  'different target',
  'diverged',
  'newer receipt',
  'pending write',
  'raced head',
] as const)(
  'retires only the included saved head with matching publication evidence: %s',
  async (caseName) => {
    const f = await setup();
    try {
      const t = f.store.getTask(f.task.id),
        saved = 'e'.repeat(40),
        pr = await f.provider.getPR(prRef(t)),
        before = { ...t.revision!, head: 'f'.repeat(40) };
      const job = f.store.enqueue(t, 'author', 'fix', 'Earlier correction');
      f.store.saveJob({ ...job, status: 'completed' });
      f.store.event(
        t.id,
        'author.fixes_saved',
        { revision: before, head: saved, branch: pr.branch, targetBranch: pr.targetBranch },
        job.id,
      );
      f.store.event(t.id, 'author.submitted', { head: saved, pushed: true });
      if (caseName !== 'unconfirmed')
        f.store.event(t.id, 'revision.changed', { revision: { ...before, head: saved } });
      if (caseName === 'newer receipt')
        f.store.event(t.id, 'author.fixes_saved', { head: 'd'.repeat(40) }, 'missing-job');
      t.pendingAuthorHead = saved;
      if (caseName === 'pending write') t.pendingFix = { revision: before };
      f.store.saveTask(t);
      const fresh = { ...pr, ...(caseName === 'different target' && { targetBranch: 'another' }) };
      Object.assign(f.provider, { targetAdvanced: vi.fn(async () => caseName !== 'diverged') });
      if (caseName === 'raced head') f.setRemote({ head: 'a-different-head' });
      await f.engine.lock(t.id, async () => f.engine.retireIncludedFix(t, fresh));
      await f.engine.lock(t.id, async () => f.engine.retireIncludedFix(t, fresh));
      expect(f.store.getTask(t.id).pendingAuthorHead).toBe(
        caseName === 'confirmed' ? undefined : saved,
      );
      expect(
        f.store.events(t.id).filter((e) => e.type === 'author.confirmed_fix_included'),
      ).toHaveLength(caseName === 'confirmed' ? 1 : 0);
      expect(f.store.getTask(t.id).review).toEqual(t.review);
      expect(f.store.getTask(t.id).round).toBe(t.round);
      expect(f.store.activeJobs(t.id)).toHaveLength(0);
    } finally {
      await f.close();
    }
  },
);
