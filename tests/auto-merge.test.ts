import Fastify from 'fastify';
import { registerDaddy } from '../src/server/daddy.js';
import { TelegramWorkspace } from '../src/integrations/telegram-workspace.js';
import { Worker } from '../src/runtime/worker.js';
import { healthy } from './planning-fixture.js';
import { buildContext } from '../src/runtime/context.js';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from '../src/runtime/git.js';
import { describe, expect, it, vi } from 'vitest';
import { reconcileWorkerPools, workerSlots, saveWorkerSlots } from '../src/core/worker-pool.js';
import { autoMergeSettings, githubActivityStatus, pollAutoMerge } from '../src/core/auto-merge.js';
import { draftInspectionRequired, taskActivity } from '../src/core/task-activity.js';
import { findingVersion } from '../src/core/review-decisions.js';
import { AppError, prRef, type PullRequest, type Task } from '../src/core/types.js';
import { queueCard, taskCard } from '../src/integrations/telegram-tasks.js';
import { TelegramProgress } from '../src/integrations/telegram-progress.js';
import { TelegramApi } from '../src/integrations/telegram.js';
import { translate } from '../src/i18n/index.js';
import { githubBackoff } from '../src/providers/github-quota.js';
import { DemoProvider } from '../src/providers/demo.js';
import { GitHubProvider } from '../src/providers/github.js';
import type { ReviewProvider } from '../src/providers/provider.js';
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

  const retirementCases = [
    'draft',
    'publication',
    'read unavailable',
    'uncertain DELETE',
    'confirmed DELETE',
  ];
  it.each(retirementCases)('reconciles the old %s after push', async (earlier) => {
    const f = await setup(daddyFixture(true));
    let reopened: Store | undefined;
    try {
      const t = f.store.getTask(f.task.id),
        head = 'e'.repeat(40);
      const created = await f.provider.createReview(
        prRef(t),
        t.revision!,
        `daddyloop:${t.id}:${t.generation}:${t.round + 1}`,
      );
      const old = {
        ...created,
        ...(earlier !== 'draft' && earlier !== 'publication' ? { id: '10' } : {}),
        authorId: '123',
      };
      await f.daddy.settings(f.group.id, { autoMerge: true });
      t.review = old;
      t.state = 'needs_input';
      t.pendingFix = { revision: t.revision! };
      t.pendingAuthorHead = head;
      t.pr = { ...t.pr!, head };
      t.revision = { ...t.revision!, head };
      t.reason = `Saved fix ${head} is on the PR. Inspect the earlier draft review ${old.id} before starting another review.`;
      f.setRemote({ head });
      const key = 'demo-review:' + old.id,
        snapshot = await f.provider.getReview(prRef(t), created);
      const draft = {
        ...snapshot,
        status: 'draft' as const,
        authorId: old.authorId,
        body: `Review in progress.\n\n<!-- ${old.marker} -->`,
      };
      t.snapshot = draft;
      const discard = vi.fn(async () => {
        expect(f.store.setting('review.archive:' + t.id + ':' + old.id)).toEqual(draft);
        f.store.setSetting(key, { ...draft, status: 'missing' });
      });
      Object.assign(f.provider, { prepareDiscardSupersededDraft: async () => discard });
      f.store.saveTask(t);
      if (earlier !== 'draft' && earlier !== 'publication') {
        let hidden = false;
        let preflight = earlier === 'read unavailable';
        let readsInDiscard = false;
        let deletes = 0;
        const native = new GitHubProvider('github.com', 'fixture', async (url, init) => {
          const path = new URL(String(url)).pathname;
          if (path === '/user') return Response.json({ id: 123 });
          if (init?.method === 'DELETE') {
            deletes++;
            hidden = true;
            return new Response(null, { status: earlier === 'uncertain DELETE' ? 503 : 204 });
          }
          if (hidden || (preflight && readsInDiscard)) return new Response(null, { status: 404 });
          if (path.endsWith('/comments')) return Response.json([]);
          return Response.json({
            id: Number(old.id),
            user: { id: 123 },
            commit_id: old.revision.head,
            state: 'PENDING',
            body: draft.body,
          });
        });
        const read = f.provider.getReview.bind(f.provider);
        vi.spyOn(f.provider, 'getReview').mockImplementation(
          (...args: Parameters<GitHubProvider['getReview']>) =>
            args[1].id === old.id ? native.getReview(...args) : read(args[0], args[1]),
        );
        Object.assign(f.provider, {
          prepareDiscardSupersededDraft: async (
            ...args: Parameters<GitHubProvider['prepareDiscardSupersededDraft']>
          ) => {
            readsInDiscard = true;
            try {
              return await native.prepareDiscardSupersededDraft(...args);
            } finally {
              readsInDiscard = false;
            }
          },
        });
        const stopped = new Error('Stopped before saving the revision');
        if (earlier === 'confirmed DELETE') {
          const event = f.store.event.bind(f.store);
          const spy = vi.spyOn(f.store, 'event').mockImplementation((...args) => {
            if (args[1] === 'revision.changed') throw stopped;
            return event(...args);
          });
          try {
            await expect(f.engine.review(t.id, true)).rejects.toBe(stopped);
          } finally {
            spy.mockRestore();
          }
        } else if (earlier === 'uncertain DELETE') {
          await expect(f.engine.review(t.id, true)).rejects.toMatchObject({
            code: 'provider_503',
          });
        } else await f.engine.review(t.id, true);
        expect(deletes).toBe(earlier === 'read unavailable' ? 0 : 1);
        reopened = new Store(join(f.dir, 'state.sqlite'));
        const resumed = new Engine(reopened, () => f.provider);
        resumed.recoverInterruptedJobs();
        const operation = reopened.db
          .prepare('SELECT status FROM operations WHERE id=?')
          .get(old.marker + ':retire:' + old.id);
        expect(operation?.status).toBe(
          earlier === 'uncertain DELETE'
            ? 'pending'
            : earlier === 'confirmed DELETE'
              ? 'done'
              : undefined,
        );
        preflight = false;
        await resumed.review(t.id, true);
        expect(deletes).toBe(1);
        if (earlier === 'uncertain DELETE') {
          expect(reopened.getTask(t.id)).toMatchObject({ state: 'needs_input', review: old });
          expect(reopened.activeJobs(t.id)).toHaveLength(0);
        } else {
          expect(reopened.activeJobs(t.id)).toMatchObject([{ kind: 'review' }]);
          expect(reopened.getTask(t.id).review?.revision.head).toBe(head);
        }
        return;
      }
      f.store.setSetting(key, { ...draft, body: 'Human edit' });
      await f.engine.review(t.id, true);
      expect(discard).not.toHaveBeenCalled();
      f.store.saveTask(t);
      const finding = { id: '56', body: 'Earlier finding', url: t.ref.url };
      if (earlier === 'publication') {
        f.store.saveTask({ ...t, snapshot: { ...draft, comments: [finding] } });
        f.store.setSetting(key, { ...draft, status: 'published' });
        const held = await f.engine.review(t.id, true);
        expect(held).toMatchObject({ state: 'needs_input', review: old, reason: t.reason });
        expect(f.store.activeJobs(t.id)).toHaveLength(0);
      }
      f.store.setSetting(
        key,
        earlier === 'publication' ? { ...draft, status: 'published', comments: [finding] } : draft,
      );
      await f.engine.review(t.id, true);
      expect(discard).toHaveBeenCalledTimes(earlier === 'draft' ? 1 : 0);
      const current = f.store.getTask(t.id);
      expect(current).toMatchObject({
        state: 'reviewing',
        review: { revision: { head } },
        reviewFinished: false,
      });
      expect(current.review!.id).not.toBe(old.id);
      expect(f.store.activeJobs(t.id)).toHaveLength(1);
      if (earlier === 'publication') {
        const [job] = f.store.activeJobs(t.id);
        const feedback = await f.engine.refreshFindingEvidence(current, job);
        expect(feedback).toContainEqual(expect.objectContaining({ comments: [finding] }));
        expect(job.reviewFindingIds).toMatchObject({ [old.id]: ['56'] });
      }
    } finally {
      reopened?.close();
      await f.close();
    }
  });

  it.each([
    'stale admission',
    'restart on same base',
    'restart with advanced base',
    'shutdown during admission before base advance',
    'confirmed included fix',
  ] as const)(
    'continues a published fix after %s while keeping its original head',
    async (cause) => {
      const f = await setup();
      let admissionWorker: Worker | undefined;
      const makeWorker = () =>
        new Worker(f.engine, f.checkouts, f.agentRuntime, f.agentRuntime, healthy, Infinity);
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
        if (cause === 'shutdown during admission before base advance') {
          admissionWorker = makeWorker();
          const pr = await f.provider.getPR(prRef(f.task));
          let release!: () => void;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          f.getPR.mockImplementationOnce(() => gate.then(() => pr));
          try {
            await admissionWorker.tick();
            expect(f.store.activeJobs(f.task.id)).toMatchObject([
              { id: original.id, status: 'running' },
            ]);
            const stopping = admissionWorker.stop();
            f.setRemote({ base: target, start: target });
            release();
            await stopping;
          } finally {
            release();
          }
          expect(f.agentRuntime.run).not.toHaveBeenCalled();
          expect(f.store.activeJobs(f.task.id)).toMatchObject([
            { id: original.id, status: 'queued' },
          ]);
          f.engine.recoverInterruptedJobs();
          admissionWorker = makeWorker();
        } else {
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
        }
        vi.spyOn(f.checkouts, 'assertReviewerReady').mockResolvedValue();
        vi.spyOn(f.checkouts, 'prepare').mockResolvedValue(f.dir);
        const saved = 'f'.repeat(40);
        vi.spyOn(f.checkouts, 'commitFix').mockResolvedValue(saved);
        f.agentRuntime.run.mockImplementationOnce(async (input) => {
          expect(input.task.feedback?.comments[0]?.body).toContain('Fix the layout');
          return { status: 'completed', summary: 'Layout fixed', checkedHead: pinned.head };
        });
        await (admissionWorker ?? f.worker).tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: 'awaiting_push',
            pendingAuthorHead: saved,
          }),
        );
        expect(f.agentRuntime.run).toHaveBeenCalledOnce();
        if (cause === 'shutdown during admission before base advance') {
          expect(advanced).toHaveBeenCalledWith(prRef(f.task), pinned.base, target);
          expect(f.agentRuntime.run.mock.calls[0][0].job.id).toBe(original.id);
        }
      } finally {
        await admissionWorker?.stop();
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

  it.each(
    ['ordinary', 'restart after moving the copy'].flatMap((interruption) =>
      ['linear advance', 'unverified merge'].map((history) => ({ interruption, history })),
    ),
  )(
    'uses the exact Git checkpoint for conflict repair even when the author copy advances ($interruption, $history)',
    async ({ interruption, history }) => {
      const fixture = daddyFixture(true);
      try {
        const repo = join(fixture.dir, 'source');
        mkdirSync(repo);
        await git(['init'], repo);
        const commit = (cwd: string, subject: string) =>
          git(
            ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-am', subject],
            cwd,
          );
        writeFileSync(join(repo, 'file'), 'H1\n');
        await git(['add', '.'], repo);
        await commit(repo, 'H1');
        const head = await git(['rev-parse', 'HEAD'], repo);
        const remote = join(fixture.dir, 'remote.git');
        await git(['clone', '--bare', repo, remote], fixture.dir);
        await git(['push', remote, 'HEAD:refs/heads/feature'], repo);
        writeFileSync(join(repo, 'file'), 'target\n');
        await commit(repo, 'Target branch advanced');
        const target = await git(['rev-parse', 'HEAD'], repo);
        const cloneUrl = 'ssh://git@github.com/test/repo.git';
        const f = await setup(
          fixture,
          { head, base: head, start: head, branch: 'feature', cloneUrl },
          repo,
        );
        await f.daddy.settings(f.group.id, { autoMerge: true });
        const task = f.store.getTask(f.task.id);
        task.state = 'fixing';
        const author = await f.checkouts.prepare(task, 'author');
        f.store.saveTask(task);
        saveWorkerSlots(f.store, f.store.getGroup(f.group.id), [{ number: 1, taskId: task.id }]);
        f.setRemote({ base: target, start: target, mergeable: false, mergeConflict: true });
        f.store.enqueue(task, 'author', 'fix', 'Fix the published findings');
        const job = f.store.claim()!;
        writeFileSync(join(author, 'file'), 'H2\n');
        let h2 = '',
          h3 = '';
        await f.engine.completeJob(
          job,
          { status: 'incomplete', summary: 'Integration blocked on conflict', checkedHead: head },
          async (current, save) => {
            expect(save?.runId).toBe(job.id);
            h2 = await f.checkouts.commitFix(current, 'H2', undefined, save);
            writeFileSync(join(author, 'file'), 'H3\n');
            await commit(author, 'H3');
            h3 = await git(['rev-parse', 'HEAD'], author);
            if (history === 'unverified merge') {
              await git(['fetch', repo, target], author);
              const tree = await git(['rev-parse', 'HEAD^{tree}'], author);
              h3 = await git(
                [
                  '-c',
                  'user.name=Test',
                  '-c',
                  'user.email=test@local',
                  'commit-tree',
                  tree,
                  '-p',
                  h3,
                  '-p',
                  target,
                  '-m',
                  'Merge with a different first parent',
                ],
                author,
              );
              await git(['update-ref', '--no-deref', 'HEAD', h3], author);
            }
            writeFileSync(join(author, 'staged.txt'), 'keep in index');
            await git(['add', 'staged.txt'], author);
            writeFileSync(join(author, 'untracked.txt'), 'keep untracked');
            await git(['config', 'protocol.allow', 'never'], author);
            await git(['config', 'protocol.file.allow', 'always'], author);
            await git(['config', 'url.' + remote + '.insteadOf', cloneUrl], author);
            return h2;
          },
        );
        expect(h2).not.toBe(h3);
        expect(f.store.getTask(task.id)).toMatchObject({
          state: 'fixing',
          fixingMergeConflict: true,
          conflictCheckpoint: h2,
        });
        expect(await git(['rev-parse', 'HEAD'], author)).toBe(h3);
        expect(readFileSync(join(author, 'file'), 'utf8')).toBe('H3\n');
        const preserved = author + '-before-conflict-' + h2;
        if (interruption === 'restart after moving the copy') {
          await git(['worktree', 'move', author, preserved], author);
          const reopened = new Store(join(f.dir, 'state.sqlite'));
          try {
            new Engine(reopened, () => f.provider).recoverInterruptedJobs();
            expect(reopened.getTask(task.id).conflictCheckpoint).toBe(h2);
          } finally {
            reopened.close();
          }
        }
        if (history === 'unverified merge') {
          const retained = interruption === 'ordinary' ? author : preserved;
          await f.worker.tick();
          await vi.waitFor(() => expect(f.store.getTask(task.id).state).toBe('needs_input'));
          expect(f.agentRuntime.run).not.toHaveBeenCalled();
          expect(f.store.jobs(task.id).at(-1)?.errorCode).toBe('workspace_diverged');
          expect(f.store.getTask(task.id).pendingFix).toBeUndefined();
          expect(await git(['rev-parse', 'HEAD'], retained)).toBe(h3);
          expect(await git(['show', ':staged.txt'], retained)).toBe('keep in index');
          expect(readFileSync(join(retained, 'untracked.txt'), 'utf8')).toBe('keep untracked');
          expect(await git(['rev-parse', 'refs/heads/feature'], remote)).toBe(head);
          return;
        }
        f.agentRuntime.run.mockImplementationOnce(async (input) => {
          expect(input.job.role).toBe('author');
          expect(await git(['rev-parse', 'HEAD'], input.cwd)).toBe(h2);
          expect(await git(['rev-parse', 'MERGE_HEAD'], input.cwd)).toBe(target);
          expect(await git(['rev-parse', 'HEAD'], preserved)).toBe(h3);
          expect(await git(['show', ':staged.txt'], preserved)).toBe('keep in index');
          expect(readFileSync(join(preserved, 'untracked.txt'), 'utf8')).toBe('keep untracked');
          writeFileSync(join(input.cwd, 'file'), 'combined\n');
          return { status: 'completed', summary: 'Both branches preserved', checkedHead: head };
        });
        await f.worker.tick();
        await vi.waitFor(() => {
          const current = f.store.getTask(task.id);
          expect(current.state, current.reason).toBe('awaiting_push');
        });
        const saved = f.store.getTask(task.id).pendingAuthorHead!;
        await f.engine.submitSavedFix(task.id, async (current, sha) => {
          await f.checkouts.pushSavedFix(current, sha);
          expect(await git(['rev-parse', 'refs/heads/feature'], remote)).toBe(saved);
          expect(await git(['show', '-s', '--format=%P', saved], remote)).toBe(h2 + ' ' + target);
          f.setRemote({ head: saved, mergeable: true, mergeConflict: false });
        });
        await f.engine.review(task.id);
        expect(f.store.getTask(task.id).review?.revision.head).toBe(saved);
        f.agentRuntime.run.mockImplementationOnce(async (input) => {
          expect(input.job.role).toBe('reviewer');
          expect(await git(['rev-parse', 'HEAD'], input.cwd)).toBe(saved);
          return { status: 'completed', summary: 'Checked the repaired merge', checkedHead: saved };
        });
        await f.worker.tick();
        await vi.waitFor(() => expect(f.store.getTask(task.id).state).toBe('awaiting_publication'));
        expect(await git(['rev-parse', 'HEAD'], preserved)).toBe(h3);
        expect(f.daddy.board(f.group.id).workers.slots[0].taskId).toBe(task.id);
      } finally {
        await fixture.close();
      }
    },
  );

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
      const targetAdvanced = vi.fn(async (_ref: unknown, before: string, after: string) =>
        command('merge-base', '--is-ancestor', before, after).then(
          () => true,
          () => false,
        ),
      );
      Object.assign(f.provider, { targetAdvanced });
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
      await vi.waitFor(
        () => {
          expect(f.store.getTask(task.id).state).toBe('awaiting_push');
          // The worker persists the saved commit before it releases the job.
          expect(f.store.busy(task.id)).toBe(false);
        },
        { timeout: 5000 },
      );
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

it.each(
  ['manual', 'service'].flatMap((publication) =>
    [false, true]
      .flatMap((conflict) =>
        (['before preparation', 'during preparation'] as const).flatMap((phase) =>
          [false, true].map((omit) => ({
            publication,
            conflict,
            omit,
            phase,
            legacy: undefined as string | undefined,
            retarget: false,
            unchanged: false,
          })),
        ),
      )
      .concat(
        ['linked', 'ambiguous'].map((legacy) => ({
          publication,
          conflict: true,
          omit: false,
          phase: 'before preparation' as const,
          legacy,
          retarget: false,
          unchanged: false,
        })),
      )
      .concat([
        {
          publication,
          conflict: true,
          omit: false,
          phase: 'before preparation' as const,
          legacy: undefined,
          retarget: false,
          unchanged: true,
        },
        {
          publication,
          conflict: true,
          omit: false,
          phase: 'during preparation' as const,
          legacy: undefined,
          retarget: true,
          unchanged: false,
        },
      ]),
  ),
)(
  'hands off current findings after $publication publication (conflict=$conflict, missing=$omit, $phase, legacy=$legacy, retarget=$retarget, unchanged=$unchanged)',
  async ({ publication, conflict, omit, phase, legacy, retarget, unchanged }) => {
    const f = await setup(daddyFixture(!!legacy));
    let reopened: Store | undefined;
    let restartedWorker: Worker | undefined;
    try {
      if (conflict) await f.daddy.settings(f.group.id, { autoMerge: true });
      const id = f.task.id;
      await f.engine.review(id, true);
      const draft = f.store.getTask(id);
      const review = { ...draft.review! };
      if (legacy) {
        const initial = await f.provider.getReview(prRef(draft), review);
        review.id = '147';
        draft.review = review;
        f.store.saveTask(draft);
        f.store.setSetting('demo-review:' + review.id, {
          ...initial,
          url: draft.ref.url + '#pullrequestreview-147',
        });
      }
      const job = f.store.claim()!;
      await f.engine.broker.call(job, 'set_summary', { body: 'Checked the change' });
      const { id: finding } = (await f.engine.broker.call(job, 'add_comment', {
        key: 'handoff',
        body: 'Original finding',
      })) as { id: string };
      await f.engine.completeJob(job, {
        status: 'completed',
        summary: 'Reviewed',
        checkedHead: f.task.revision!.head,
      });
      f.store.saveJob({ ...job, status: 'completed' });
      f.setRemote({ mergeable: !conflict, mergeConflict: conflict });
      const ref = prRef(f.task);
      if (publication === 'manual') {
        await f.provider.publish(ref, review);
        await f.engine.reconcile(id);
      } else await f.engine.publish(id);
      const queued = f.store.getTask(id);
      expect(queued.state).toBe('fixing');
      expect(!!queued.fixingMergeConflict).toBe(conflict);
      expect(queued.feedbackReview?.id).toBe(review.id);
      const edited = 'Updated **Markdown** from the published review';
      const expected = unchanged ? 'Original finding' : edited;
      const recheck = conflict && !unchanged && !omit && legacy !== 'ambiguous' && !retarget;
      const update = async () => {
        if (unchanged) return;
        if (omit) await f.provider.deleteComment(ref, review, finding);
        else await f.provider.updateComment(ref, review, finding, edited);
      };
      if (phase === 'before preparation') await update();
      vi.spyOn(f.checkouts, 'assertReviewerReady').mockResolvedValue();
      vi.spyOn(f.checkouts, 'prepare').mockImplementation(async () => {
        if (!conflict && phase === 'during preparation') await update();
        return f.dir;
      });
      const prepareConflict = vi
        .spyOn(f.checkouts, 'prepareConflict')
        .mockImplementation(async () => {
          if (retarget) f.setRemote({ targetBranch: 'release' });
          if (phase === 'during preparation') await update();
          return undefined;
        });
      if (legacy) {
        const old = f.store.getTask(id);
        delete old.feedbackReview;
        if (legacy === 'ambiguous') old.feedback!.url = old.ref.url + '#pullrequestreview-148';
        f.store.saveTask(old);
        reopened = new Store(join(f.dir, 'state.sqlite'));
        const provider = new DemoProvider(reopened);
        const engine = new Engine(reopened, () => provider);
        engine.recoverInterruptedJobs();
        restartedWorker = new Worker(engine, f.checkouts, f.agentRuntime, f.agentRuntime, healthy);
      }
      const store = reopened ?? f.store;
      f.agentRuntime.run.mockImplementationOnce(async (input) => {
        expect(input.job.kind).toBe(recheck ? 'review' : 'fix');
        expect(input.prompt).toContain(expected);
        expect(input.task.feedback?.comments).toMatchObject([{ id: finding }]);
        expect(input.task.feedback?.comments[0].body).toContain(expected);
        if (!recheck)
          expect(await input.onTool('read_review', {})).toMatchObject({
            status: 'published',
            comments: [{ id: finding, body: expect.stringContaining(expected) }],
          });
        return {
          status: 'needs_input',
          summary: 'Author received the findings',
          checkedHead: input.task.revision!.head,
        };
      });
      const worker = restartedWorker ?? f.worker;
      await worker.tick();
      if (recheck) {
        await vi.waitFor(() => {
          expect(store.busy(id)).toBe(false);
          expect(store.getTask(id).state).toBe('queued');
        });
        expect(f.agentRuntime.run).not.toHaveBeenCalled();
        expect(prepareConflict).toHaveBeenCalledTimes(phase === 'during preparation' ? 1 : 0);
        await worker.tick();
      }
      await vi.waitFor(() => expect(store.getTask(id).state).toBe('needs_input'));
      if (retarget) {
        expect(f.agentRuntime.run).not.toHaveBeenCalled();
        expect(prepareConflict).toHaveBeenCalledOnce();
        expect(store.getTask(id).reason).toContain('before the queued job started');
        expect(store.getTask(id).pr?.targetBranch).toBe(queued.pr?.targetBranch);
      } else if (omit || legacy === 'ambiguous') {
        expect(f.agentRuntime.run).not.toHaveBeenCalled();
        expect(prepareConflict).toHaveBeenCalledTimes(
          conflict && phase === 'during preparation' ? 1 : 0,
        );
        expect(store.getTask(id).feedback?.comments).toEqual(queued.feedback?.comments);
      } else {
        expect(f.agentRuntime.run).toHaveBeenCalledOnce();
        expect(store.getTask(id).reason).toBe('Author received the findings');
        expect(prepareConflict).toHaveBeenCalledTimes(
          conflict && (!recheck || phase === 'during preparation') ? 1 : 0,
        );
      }
    } finally {
      await restartedWorker?.stop();
      reopened?.close();
      await f.close();
    }
  },
);

it.each([
  'missing finding after restart',
  'target changed',
  'checks pending',
  'unchanged',
] as const)(
  'uses the last published evidence and PR state for auto-merge (%s)',
  async (scenario) => {
    const f = await setup(daddyFixture(true));
    let reopened: Store | undefined;
    try {
      f.daddy.taskAutoMerge(f.group.id, f.task.id, 'on');
      const task = f.store.getTask(f.task.id);
      const ref = prRef(task);
      const previous = await f.provider.createReview(ref, task.revision!, 'earlier-publication');
      await f.provider.createComment(ref, previous, 'Known finding', 'known');
      await f.provider.publish(ref, previous);
      const original = await f.provider.getReview(ref, previous);
      f.store.event(task.id, 'review.published', {
        reviewId: previous.id,
        handle: previous,
        snapshot: original,
      });
      const job = f.store.jobs(task.id).find((job) => job.kind === 'review')!;
      delete job.publishedFindingReviews;
      delete job.publishedFindingReview;
      await f.engine.refreshFindingEvidence(task, job);
      f.store.saveJob(job);

      let changed = false;
      const read = f.provider.getReview.bind(f.provider);
      vi.spyOn(f.provider, 'getReview').mockImplementation(async (ref, handle) => {
        const snapshot = await read(ref, handle);
        if (handle.id !== previous.id || changed) return snapshot;
        changed = true;
        if (scenario === 'target changed') f.setRemote({ targetBranch: 'release' });
        if (scenario === 'checks pending') f.setRemote({ checks: 'pending' });
        if (scenario === 'missing finding after restart')
          return {
            ...snapshot,
            comments: [...snapshot.comments, { id: 'new', body: 'New finding', url: snapshot.url }],
          };
        return snapshot;
      });
      await pollAutoMerge(new Engine(f.store, () => f.provider), () => false);
      expect(changed).toBe(true);
      expect(f.send).toHaveBeenCalledTimes(scenario === 'unchanged' ? 1 : 0);
      if (scenario !== 'missing finding after restart') return;
      reopened = new Store(join(f.dir, 'state.sqlite'));
      const key = 'autoMerge.result:' + task.id;
      reopened.setSetting(key, { ...reopened.setting<object>(key), checkedAt: 0 });
      await pollAutoMerge(new Engine(reopened, () => f.provider), () => false);
      expect(f.send).not.toHaveBeenCalled();
      expect(reopened.getTask(task.id).state).toBe('awaiting_merge');
      expect(reopened.setting(key)).toMatchObject({
        state: 'waiting',
        message: 'Published findings could not be confirmed. Retry review before merging.',
      });
    } finally {
      reopened?.close();
      await f.close();
    }
  },
);

it.each([
  'confirmed',
  'unconfirmed',
  'different target',
  'diverged',
  'newer receipt',
  'pending write',
  'pending local save',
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
      if (caseName === 'pending local save') {
        const interrupted = f.store.enqueue(t, 'author', 'fix', 'Another correction');
        f.store.saveJob({ ...interrupted, status: 'failed' });
        t.fixSave = {
          runId: interrupted.id,
          generation: t.generation,
          revision: t.revision!,
          ref: prRef(t),
          pr,
          summary: 'The result of the local save is still unknown',
        };
      }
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
      expect(f.store.getTask(t.id).fixSave).toEqual(t.fixSave);
      expect(f.store.getTask(t.id).round).toBe(t.round);
      expect(f.store.activeJobs(t.id)).toHaveLength(0);
    } finally {
      await f.close();
    }
  },
);

it.each(
  ['poll', 'reconcile', 'verify-merge'].flatMap((entry) =>
    ['exact saved head', 'included', 'unconfirmed', 'diverged'].map((proof) => ({ entry, proof })),
  ),
)('accounts for the saved head of a merged PR via $entry ($proof)', async ({ entry, proof }) => {
  const f = await setup();
  try {
    f.daddy.taskAutoMerge(f.group.id, f.task.id, 'on');
    const task = f.store.getTask(f.task.id);
    const saved = proof === 'exact saved head' ? task.revision!.head : 'e'.repeat(40);
    const pr = await f.provider.getPR(prRef(task));
    const job = f.store.enqueue(task, 'author', 'fix', 'Earlier correction');
    f.store.saveJob({ ...job, status: 'completed' });
    f.store.event(
      task.id,
      'author.fixes_saved',
      {
        revision: { ...task.revision!, head: 'f'.repeat(40) },
        head: saved,
        branch: pr.branch,
        targetBranch: pr.targetBranch,
      },
      job.id,
    );
    if (proof !== 'unconfirmed') {
      f.store.event(task.id, 'author.submitted', { head: saved, pushed: true });
      f.store.event(task.id, 'revision.changed', { revision: { ...task.revision!, head: saved } });
    }
    task.pendingAuthorHead = saved;
    task.state = entry === 'verify-merge' ? 'needs_input' : 'awaiting_merge';
    f.store.saveTask(task);
    const expected = proof === 'exact saved head' || proof === 'included';
    Object.assign(f.provider, { targetAdvanced: vi.fn(async () => proof === 'included') });
    f.setRemote({ state: 'merged', mergeCommit: 'external' });
    if (entry === 'poll') await f.poll();
    else if (entry === 'reconcile') await f.engine.reconcile(task.id);
    else if (!expected)
      await expect(f.engine.action(task.id, 'verify-merge')).rejects.toMatchObject({
        code: 'unsubmitted_changes',
      });
    else {
      await f.engine.action(task.id, 'verify-merge');
      const check = f.store.claim()!;
      await f.engine.completeJob(check, {
        status: 'completed',
        summary: 'Merged result verified',
        checkedHead: pr.head,
      });
      f.store.saveJob({ ...check, status: 'completed' });
    }
    const result = f.store.getTask(task.id);
    expect(result.state === 'complete').toBe(expected);
    expect(result.pendingAuthorHead).toBe(proof === 'included' ? undefined : saved);
    if (expected) expect(result.pr?.mergeCommit).toBe('external');
    expect(f.send).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it.each(
  ['poll', 'reconcile'].flatMap((entry) => [false, true].map((pending) => ({ entry, pending }))),
)(
  'rechecks merged PR checks after reading earlier findings via $entry (pending=$pending)',
  async ({ entry, pending }) => {
    const f = await setup();
    try {
      f.daddy.taskAutoMerge(f.group.id, f.task.id, 'on');
      const task = f.store.getTask(f.task.id);
      task.state = 'awaiting_merge';
      f.store.saveTask(task);
      const ref = prRef(task);
      const earlier = await f.provider.createReview(ref, task.revision!, 'earlier-publication');
      await f.provider.createComment(ref, earlier, 'Known finding', 'known');
      await f.provider.publish(ref, earlier);
      const original = await f.provider.getReview(ref, earlier);
      f.store.event(task.id, 'review.published', {
        reviewId: earlier.id,
        handle: earlier,
        snapshot: original,
      });
      const job = f.store.jobs(task.id).find((job) => job.kind === 'review')!;
      delete job.publishedFindingReviews;
      delete job.publishedFindingReview;
      const engine = new Engine(f.store, () => f.provider);
      await engine.refreshFindingEvidence(task, job);
      f.store.saveJob(job);

      const read = f.provider.getReview.bind(f.provider);
      let readEarlier = false;
      let moveChecksToPending = pending;
      vi.spyOn(f.provider, 'getReview').mockImplementation(async (ref, handle) => {
        const snapshot = await read(ref, handle);
        if (handle.id === earlier.id) {
          readEarlier = true;
          if (moveChecksToPending) f.setRemote({ checks: 'pending' });
        }
        return snapshot;
      });
      f.setRemote({ state: 'merged', mergeCommit: 'external' });
      if (entry === 'poll') await pollAutoMerge(engine, () => false);
      else await engine.reconcile(task.id);
      expect(readEarlier).toBe(true);
      expect(f.store.getTask(task.id)).toMatchObject({
        state: pending ? 'awaiting_merge' : 'complete',
        pr: { state: 'merged', mergeCommit: 'external', checks: pending ? 'pending' : 'passing' },
      });
      if (pending) {
        moveChecksToPending = false;
        f.setRemote({ checks: 'passing' });
        if (entry === 'poll') {
          const key = 'autoMerge.result:' + task.id;
          f.store.setSetting(key, { ...f.store.setting<object>(key), checkedAt: 0 });
          await pollAutoMerge(engine, () => false);
        } else await engine.reconcile(task.id);
        expect(f.store.getTask(task.id)).toMatchObject({
          state: 'complete',
          pr: { mergeCommit: 'external', checks: 'passing' },
        });
      }
      expect(f.send).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  },
);

it.each(['open poll', 'merged poll', 'merged reconcile', 'coordinator read'] as const)(
  'retains findings from the current published review across restart (%s)',
  async (entry) => {
    const f = await setup(daddyFixture(true));
    let reopened: Store | undefined;
    try {
      f.daddy.taskAutoMerge(f.group.id, f.task.id, 'on');
      const task = f.store.getTask(f.task.id);
      const ref = prRef(task);
      const handle = task.review!;
      const original = await f.provider.getReview(ref, handle);
      const finding = await f.provider.createComment(
        ref,
        handle,
        'New finding in current review',
        'new',
      );
      const changed = await f.provider.getReview(ref, handle);
      task.state = 'awaiting_merge';
      f.store.saveTask(task);
      if (entry !== 'open poll') f.setRemote({ state: 'merged', mergeCommit: 'external' });
      const observe = async (engine: Engine) => {
        if (entry === 'merged reconcile') await engine.reconcile(task.id);
        else await pollAutoMerge(engine, () => false);
      };
      // Use the fixture's provider instance for both the Engine and the Broker.
      if (entry === 'coordinator read') {
        let readReview = false;
        f.runtime.runSession.mockImplementationOnce(async (input) => {
          const outcome = await input.onTool('read_task', { taskId: task.id }, 'inspect');
          expect(JSON.stringify(outcome)).toContain('New finding in current review');
          readReview = true;
          return { status: 'completed', summary: 'Saw the published finding', checkedHead: '' };
        });
        f.daddy.chat(f.group.id, 'Inspect the task');
        f.daddy.tick();
        await vi.waitFor(() => expect(readReview).toBe(true));
      } else await observe(new Engine(f.store, () => f.provider));
      expect(f.send).not.toHaveBeenCalled();
      expect(f.store.getTask(task.id).state).not.toBe('complete');
      f.store.setSetting('demo-review:' + handle.id, original);
      reopened = new Store(join(f.dir, 'state.sqlite'));
      const key = 'autoMerge.result:' + task.id;
      reopened.setSetting(key, { ...reopened.setting<object>(key), checkedAt: 0 });
      const recovered = new Engine(reopened, () => f.provider);
      await observe(recovered);
      expect(f.send).not.toHaveBeenCalled();
      expect(reopened.getTask(task.id).state).not.toBe('complete');
      if (entry === 'open poll') return;
      if (entry !== 'merged reconcile') await recovered.reconcile(task.id);
      expect(reopened.getTask(task.id).state).toBe('needs_input');
      await recovered.action(task.id, 'verify-merge');
      const missing = reopened.claim()!;
      await expect(
        recovered.refreshFindingEvidence(reopened.getTask(task.id), missing),
      ).rejects.toMatchObject({ code: 'feedback_unconfirmed' });
      recovered.failJob(missing, new Error('Review evidence incomplete'));
      reopened.saveJob({ ...missing, status: 'failed' });
      f.store.setSetting('demo-review:' + handle.id, changed);
      await recovered.action(task.id, 'verify-merge');
      const restored = reopened.claim()!;
      const current = reopened.getTask(task.id);
      await recovered.refreshFindingEvidence(current, restored);
      reopened.saveTask(current);
      reopened.saveJob(restored);
      await recovered.completeJob(restored, {
        status: 'completed',
        summary: 'Verified the restored finding',
        checkedHead: task.revision!.head,
        verifiedCommentIds: [finding.id],
      });
      reopened.saveJob({ ...restored, status: 'completed' });
      expect(reopened.getTask(task.id).state).toBe('complete');
    } finally {
      reopened?.close();
      await f.close();
    }
  },
);

async function verifyFromTelegram(telegram: TelegramWorkspace, api: TelegramApi, taskId: string) {
  const click = (id: number, data: string) =>
    telegram.handle({
      update_id: id,
      callback_query: {
        id: String(id),
        data,
        from: { id: 7 },
        message: { chat: { id: 7, type: 'private' } },
      },
    });
  await click(1, `dad:task:${taskId}`);
  const card = vi.mocked(api.send).mock.calls.at(-1)?.[1];
  expect(card).toBeDefined();
  const verify =
    typeof card === 'object'
      ? card.buttons?.flat().find((button) => button?.text === 'Verify merge')?.callback_data
      : undefined;
  expect(verify).toMatch(/^dad:vm:/);
  await click(2, verify!);
}

it.each(
  [false, true].flatMap((pollFirst) =>
    ['web', 'telegram', 'retry'].flatMap((entry) =>
      (pollFirst ? ['unchanged', 'advanced', 'retargeted'] : ['unchanged']).map((base) => ({
        pollFirst,
        entry,
        base,
      })),
    ),
  ),
)(
  'keeps merged verification available with missing CI ($entry, poll=$pollFirst, target=$base)',
  async ({ pollFirst, entry, base }) => {
    const f = await setup();
    const app = Fastify();
    registerDaddy(app, f.daddy);
    const api = {
      replaceCard: async (_callback: unknown, action: () => Promise<unknown>) => action(),
      call: vi.fn(async () => true),
      send: vi.fn(async () => ({ message_id: 1 })),
    } as unknown as TelegramApi;
    const telegram = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
    try {
      f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
      f.daddy.taskAutoMerge(f.group.id, f.task.id, 'on');
      const before = f.store.getTask(f.task.id);
      before.state = 'awaiting_merge';
      f.store.saveTask(before);
      const compareBase = base === 'advanced' ? 'd'.repeat(40) : before.revision!.base;
      f.setRemote({
        state: 'merged',
        mergeCommit: 'external',
        checks: 'missing',
        ...(base === 'advanced' && { base: compareBase, start: compareBase }),
        ...(base === 'retargeted' && { targetBranch: 'release' }),
      });
      if (pollFirst) await f.poll();
      else await f.engine.reconcile(f.task.id);
      const current = f.store.getTask(f.task.id);
      expect(current.state).toBe('awaiting_merge');
      if (base === 'retargeted') {
        expect(current.pr?.state).toBe('open');
        expect(f.daddy.board(f.group.id).tasks[0].canVerifyMerge).toBe(false);
        expect(f.store.activeJobs(current.id)).toHaveLength(0);
        return;
      }
      expect(current.pr).toMatchObject({
        mergeCommit: 'external',
        checks: 'missing',
        base: compareBase,
      });
      const [item] = taskActivity([current], []);
      const board = f.daddy.board(f.group.id);
      const label =
        base === 'advanced'
          ? 'Merged result needs verification'
          : 'Waiting for CI on the merged revision';
      expect(board.tasks[0].reason).toContain(
        base === 'advanced' ? 'comparison base changed' : 'CI results are missing',
      );
      expect(board.tasks[0].statusLabel).toBe(label);
      expect(board.tasks[0].canVerifyMerge).toBe(true);
      expect(queueCard('en', f.group.id, [item]).text).toContain(label);
      const action = (action: string, task: Task, reason?: string) =>
        app.inject({
          method: 'POST',
          url: `/api/daddy/sessions/${f.group.id}/task-action`,
          payload: {
            taskId: current.id,
            action,
            expectedGeneration: task.generation,
            expectedHead: task.revision!.head,
            expectedRevision: task.revision,
            reason,
          },
        });
      expect(
        (await action('waive-checks', current, 'CI is unavailable')).statusCode,
      ).toBeGreaterThanOrEqual(400);
      if (entry === 'web') {
        expect((await action('verify-merge', current)).statusCode).toBe(200);
      } else if (entry === 'telegram') {
        await verifyFromTelegram(telegram, api, current.id);
      } else await f.engine.review(f.task.id, true);
      const job = f.store.claim()!;
      expect(job.kind).toBe('verify_merge');
      expect(f.store.getTask(current.id).revision?.base).toBe(compareBase);
      await f.engine.completeJob(job, {
        status: 'completed',
        summary: 'Verified external merge',
        checkedHead: current.revision!.head,
      });
      f.store.saveJob({ ...job, status: 'completed' });
      const held = f.store.getTask(f.task.id);
      expect(held.state).toBe('awaiting_checks');
      expect(held.verifiedMerge?.mergeCommit).toBe('external');
      expect((await action('waive-checks', held, 'CI is unavailable')).statusCode).toBe(200);
      expect(f.store.getTask(f.task.id).state).toBe('complete');
      expect(f.send).not.toHaveBeenCalled();
    } finally {
      await telegram.stop();
      await app.close();
      await f.close();
    }
  },
);

it.each(
  [
    'first poll',
    'after CI wait',
    'recorded on same base',
    'recorded on older base',
    'legacy without comparison',
  ].flatMap((when) => ['web', 'telegram', 'retry'].map((entry) => ({ when, entry }))),
)('preserves a merged PR with a new finding ($when, $entry)', async ({ when, entry }) => {
  const f = await setup();
  const app = Fastify();
  registerDaddy(app, f.daddy);
  const api = {
    replaceCard: async (_callback: unknown, action: () => Promise<unknown>) => action(),
    call: vi.fn(async () => true),
    send: vi.fn(async () => ({ message_id: 1 })),
  } as unknown as TelegramApi;
  const telegram = new TelegramWorkspace(f.daddy, api, 'fixture_bot', () => 'en');
  try {
    f.store.setSetting('telegram.pairing', { chatId: 7, userId: 7 });
    f.daddy.taskAutoMerge(f.group.id, f.task.id, 'on');
    const before = f.store.getTask(f.task.id);
    before.state = 'awaiting_merge';
    f.store.saveTask(before);
    f.setRemote({ state: 'merged', mergeCommit: 'external', checks: 'missing' });
    const settings = 'autoMerge.result:' + before.id;
    if (when === 'after CI wait') {
      await f.poll();
      expect(f.store.getTask(before.id).pr).toMatchObject({ state: 'merged', checks: 'missing' });
      f.setRemote({ checks: 'passing' });
      f.store.setSetting(settings, { ...f.store.setting<object>(settings), checkedAt: 0 });
    }
    const finding = await f.provider.createComment(
      prRef(before),
      before.review!,
      'New finding',
      'new',
    );
    const decided = when.startsWith('recorded');
    const advanced = when === 'recorded on older base';
    const legacy = when === 'legacy without comparison';
    let decisionId: string | undefined;
    if (decided || legacy) {
      const decision = f.store.decision(
        { ...before, snapshot: { ...before.snapshot!, comments: [finding] } },
        {
          commentId: finding.id,
          outcome: 'verified',
          reason: 'Verified on the original comparison',
        },
      );
      decisionId = decision.id;
    }
    if (legacy)
      f.store.db
        .prepare(
          `UPDATE events SET data=json_remove(data,'$.revision')
        WHERE task_id=? AND type='decision.recorded' AND json_extract(data,'$.id')=?`,
        )
        .run(before.id, decisionId!);
    if (advanced) f.setRemote({ base: 'd'.repeat(40), start: 'd'.repeat(40) });
    await f.poll();
    const waiting = f.store.getTask(before.id);
    expect(waiting.state).not.toBe('complete');
    expect(waiting.pr).toMatchObject({
      state: 'merged',
      mergeCommit: 'external',
      checks: when === 'after CI wait' ? 'passing' : 'missing',
    });
    const [item] = taskActivity([waiting], []);
    const board = f.daddy.board(f.group.id).tasks[0];
    expect(board.canVerifyMerge).toBe(true);
    expect(board.statusLabel).toBe('Merged result needs verification');
    expect(board.reason).toContain(
      advanced ? 'comparison base changed' : 'Published findings need verification',
    );
    expect(queueCard('en', f.group.id, [item]).text).toContain('Merged result needs verification');
    expect(queueCard('ru', f.group.id, [item]).text).toContain('Нужна проверка слитого результата');

    if (entry === 'web') {
      const result = await app.inject({
        method: 'POST',
        url: `/api/daddy/sessions/${f.group.id}/task-action`,
        payload: {
          taskId: waiting.id,
          action: 'verify-merge',
          expectedGeneration: waiting.generation,
          expectedHead: waiting.revision!.head,
          expectedRevision: waiting.revision,
        },
      });
      expect(result.statusCode).toBe(200);
    } else if (entry === 'telegram') {
      await verifyFromTelegram(telegram, api, waiting.id);
    } else await f.engine.review(waiting.id, true);

    const verify = async (verifiedCommentIds: string[]) => {
      const job = f.store.claim()!;
      expect(job.kind).toBe('verify_merge');
      const current = f.store.getTask(waiting.id);
      await f.engine.refreshFindingEvidence(current, job);
      expect(Object.values(job.reviewFindingIds ?? {}).flat()).toContain(finding.id);
      f.store.saveTask(current);
      f.store.saveJob(job);
      await f.engine.completeJob(job, {
        status: 'completed',
        summary: 'Checked the merge',
        checkedHead: waiting.revision!.head,
        verifiedCommentIds,
      });
      f.store.saveJob({ ...job, status: 'completed' });
    };
    await verify([]);
    if (decided && !advanced) {
      expect(f.store.getTask(waiting.id).state).toBe('awaiting_checks');
      return;
    }
    expect(f.store.getTask(waiting.id).state).toBe('needs_input');
    await f.engine.action(waiting.id, 'verify-merge');
    await verify([finding.id]);
    expect(f.store.getTask(waiting.id)).toMatchObject({
      state: when === 'after CI wait' ? 'complete' : 'awaiting_checks',
      pr: { mergeCommit: 'external' },
    });
    expect(f.send).not.toHaveBeenCalled();
  } finally {
    await telegram.stop();
    await app.close();
    await f.close();
  }
});

async function submitRevisionWithFinding(f: Awaited<ReturnType<typeof setup>>, head: string) {
  const id = f.task.id;
  await f.engine.review(id, true);
  const prior = f.store.claim()!;
  const firstFinding = (await f.engine.broker.call(prior, 'add_comment', {
    key: 'first',
    body: 'Earlier finding',
  })) as { id: string };
  await f.engine.completeJob(prior, {
    status: 'completed',
    summary: 'Found a defect',
    checkedHead: f.task.revision!.head,
  });
  f.store.saveJob({ ...prior, status: 'completed' });
  await f.engine.publish(id);
  const repair = f.store.claim()!;
  await f.engine.completeJob(
    repair,
    {
      status: 'completed',
      summary: 'Saved a correction',
      checkedHead: f.task.revision!.head,
    },
    async () => head,
  );
  f.store.saveJob({ ...repair, status: 'completed' });
  const push = vi.fn(async (_task: Task, saved: string) => f.setRemote({ head: saved }));
  await f.engine.submitSavedFix(id, push);
  return { firstFinding, push };
}

function mockNativeReview(f: Awaited<ReturnType<typeof setup>>, head: string) {
  let marker = '';
  const demo: ReviewProvider = DemoProvider.prototype;
  const createReview = demo.createReview;
  // Draft creation runs through the Broker's provider instance.
  const spy = vi.spyOn(demo, 'createReview').mockImplementation(async function (
    this: DemoProvider,
    ref,
    revision,
    value,
  ) {
    if (revision.head !== head || (marker && marker !== value))
      return createReview.call(this, ref, revision, value);
    marker = value;
    return { id: '10', authorId: '7', revision, marker };
  });
  return {
    get marker() {
      return marker;
    },
    use(native: GitHubProvider) {
      const read = f.provider.getReview.bind(f.provider);
      vi.spyOn(f.provider, 'getReview').mockImplementation((...args) =>
        args[1].id === '10' ? native.getReview(...args) : read(args[0], args[1]),
      );
    },
    restore: () => spy.mockRestore(),
  };
}

it.each([
  { flow: 'CI', endpoint: 'earlier metadata' },
  { flow: 'CI', endpoint: 'metadata' },
  { flow: 'CI', endpoint: 'comments' },
  { flow: 'CI', endpoint: 'user' },
  { flow: 'CI', endpoint: 'user', status: 404 },
  { flow: 'CI', endpoint: 'DELETE' },
  { flow: 'conflict', endpoint: 'metadata' },
  { flow: 'CI', endpoint: 'late publication' },
])(
  'replays draft retirement after $endpoint fails during $flow repair ($status)',
  async ({ flow, endpoint, status = 503 }) => {
    const f = await setup(daddyFixture(true));
    let reopened: Store | undefined;
    let worker: Worker | undefined;
    const lateRead = deferred<void>();
    const releaseLateRead = deferred<void>();
    const initialWorker = new Worker(
      new Engine(f.store, () => f.provider),
      f.checkouts,
      f.agentRuntime,
      f.agentRuntime,
      healthy,
      0,
    );
    let restoreCreateReview: (() => void) | undefined;
    try {
      const { id } = f.task;
      const head = 'f'.repeat(40);
      const handle = mockNativeReview(f, head);
      restoreCreateReview = handle.restore;

      const { push } = await submitRevisionWithFinding(f, head);
      vi.spyOn(f.checkouts, 'prepare').mockResolvedValue(f.dir);
      vi.spyOn(f.checkouts, 'prepareConflict').mockResolvedValue(undefined);
      const run = vi.spyOn(f.agentRuntime, 'run').mockImplementation(async () => ({
        status: 'incomplete',
        summary: 'Repair started on the saved revision',
        checkedHead: head,
      }));
      const retryKey = 'github.read-backoff:github.com';
      const operation = (store: Store) =>
        store.db
          .prepare('SELECT status FROM operations WHERE id=?')
          .get(handle.marker + ':retire:10')?.status;
      let preflight = false;
      let armed = false;
      let failed = false;
      let deletes = 0;
      let removed = false;
      let published = false;
      const github = new GitHubProvider(
        'github.com',
        'fixture',
        async (url, init) => {
          const path = new URL(String(url)).pathname;
          const point =
            init?.method === 'DELETE'
              ? 'DELETE'
              : path === '/user'
                ? 'user'
                : path.endsWith('/comments')
                  ? preflight
                    ? 'comments'
                    : 'earlier comments'
                  : preflight
                    ? 'metadata'
                    : 'earlier metadata';
          if (point === 'DELETE') {
            deletes++;
            expect(operation(f.store)).toBe('pending');
          }
          if (armed && !failed && endpoint === 'late publication' && point === 'comments') {
            failed = true;
            lateRead.resolve();
            await releaseLateRead.promise;
            return Response.json([]);
          }
          if (armed && !failed && point === endpoint) {
            failed = true;
            return new Response(null, { status });
          }
          if (point === 'DELETE') {
            removed = true;
            return new Response(null, { status: 204 });
          }
          if (point === 'user') return Response.json({ id: 7 });
          if (removed) return new Response(null, { status: 404 });
          if (path.endsWith('/comments'))
            return Response.json(
              published
                ? [
                    {
                      id: 56,
                      body: 'Published during retirement',
                      html_url: f.task.ref.url + '#discussion_r56',
                    },
                  ]
                : [],
            );

          return Response.json({
            id: 10,
            commit_id: head,
            state: published ? 'COMMENTED' : 'PENDING',
            user: { id: 7 },
            body: `Review in progress.\n\n<!-- ${handle.marker} -->`,
          });
        },
        f.store,
      );
      handle.use(github);
      Object.assign(f.provider, {
        prepareDiscardSupersededDraft: async (
          ...args: Parameters<GitHubProvider['prepareDiscardSupersededDraft']>
        ) => {
          preflight = true;
          try {
            return await github.prepareDiscardSupersededDraft(...args);
          } finally {
            preflight = false;
          }
        },
      });
      const tick = async (target: Worker) => {
        await target.tick();
        await target.waitForGroup(f.group.id);
      };
      await f.engine.review(id);
      expect(f.store.getTask(id).review).toMatchObject({ id: '10' });
      if (flow === 'CI') {
        f.setRemote({ checks: 'failing' });
        await tick(initialWorker);
        expect(f.store.getTask(id).state).toBe('awaiting_review_checks');
      } else {
        await f.daddy.settings(f.group.id, { autoMerge: true });
        run.mockImplementationOnce(async () => {
          f.setRemote({ mergeable: false, mergeConflict: true });
          return { status: 'incomplete', summary: 'Conflict found', checkedHead: head };
        });
      }
      armed = true;
      const retiring = tick(initialWorker);
      if (endpoint === 'late publication') {
        await lateRead.promise;
        published = true;
        expect(JSON.stringify(await readTaskReview(f))).toContain('Published during retirement');
        releaseLateRead.resolve();
      }
      await retiring;
      expect(failed).toBe(true);
      expect(deletes).toBe(endpoint === 'DELETE' ? 1 : 0);
      expect.soft(operation(f.store)).toBe(endpoint === 'DELETE' ? 'pending' : undefined);
      expect(f.store.jobs(id).filter((job) => job.role === 'author')).toHaveLength(1);
      reopened = new Store(join(f.dir, 'state.sqlite'));
      const engine = new Engine(reopened, () => f.provider);
      engine.recoverInterruptedJobs();
      reopened.setSetting(retryKey, { until: 0, delay: 0 });
      for (const job of reopened.activeJobs(id))
        if (job.notBefore) reopened.saveJob({ ...job, notBefore: undefined });
      worker = new Worker(engine, f.checkouts, f.agentRuntime, f.agentRuntime, healthy, 0);
      if (status === 404) await engine.review(id, true);
      await tick(worker);
      await tick(worker);
      if (endpoint === 'late publication') {
        expect(deletes).toBe(0);
        expect(operation(reopened)).toBeUndefined();
        expect(reopened.getTask(id)).toMatchObject({ state: 'needs_input', review: { id: '10' } });
        expect(run).not.toHaveBeenCalled();
        return;
      }
      expect(deletes).toBe(1);
      expect(reopened.jobs(id).filter((job) => job.role === 'author')).toHaveLength(
        endpoint === 'DELETE' ? 1 : 2,
      );
      expect(operation(reopened)).toBe(endpoint === 'DELETE' ? 'pending' : 'done');
      if (endpoint === 'DELETE') {
        expect(reopened.getTask(id).state).toBe('needs_input');
        expect(run).not.toHaveBeenCalled();
      } else {
        const repairs = run.mock.calls.filter(([input]) => input.job.kind === 'fix');
        expect(repairs).toHaveLength(1);
        expect(repairs[0][0].task.revision?.head).toBe(head);
        expect(repairs[0][0].job.input).toMatch(flow === 'CI' ? /failing CI/ : /merge conflicts/);
      }
      if (flow === 'conflict')
        expect(run.mock.calls.filter(([input]) => input.job.kind === 'review')).toHaveLength(1);
      expect(push).toHaveBeenCalledExactlyOnceWith(expect.anything(), head);
    } finally {
      releaseLateRead.resolve();
      await initialWorker.stop();
      await worker?.stop();
      restoreCreateReview?.();
      reopened?.close();
      await f.close();
    }
  },
);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function readTaskReview(f: Awaited<ReturnType<typeof setup>>) {
  const reading = deferred<unknown>();
  f.runtime.runSession.mockImplementationOnce(async (input) => {
    try {
      reading.resolve(await input.onTool('read_task', { taskId: f.task.id }, 'inspect'));
    } catch (error) {
      reading.reject(error);
      throw error;
    }
    return { status: 'completed', summary: 'Inspected the native review', checkedHead: '' };
  });
  f.daddy.chat(f.group.id, 'Inspect the task');
  f.daddy.tick();
  return reading.promise;
}

function hasDraftFinding(store: Store, taskId: string, reviewId: string, findingId: string) {
  return !!store.db
    .prepare(
      `SELECT 1 FROM events, json_each(events.data, '$.ids') AS finding
       WHERE task_id=? AND events.type='review.draft_findings_observed'
         AND json_extract(data, '$.reviewId')=? AND finding.value=?`,
    )
    .get(taskId, reviewId, findingId);
}

it.each([
  'metadata first',
  'comments first',
  'carry first',
  'during verify-merge',
  'retry on open PR',
] as const)(
  'keeps native findings when publication races with carrying the draft (%s)',
  async (order) => {
    const f = await setup(daddyFixture(true));
    let reopened: Store | undefined;
    let worker: Worker | undefined;
    let restoreCreateReview: (() => void) | undefined;
    const staleRead = deferred<void>();
    const finishStaleRead = deferred<void>();
    const publicationRead = deferred<void>();
    const verificationRead = deferred<void>();
    const finishVerificationRead = deferred<void>();
    const finishPublicationRead = deferred<void>();
    try {
      const { id } = f.task;
      const head = 'f'.repeat(40);
      const base = 'd'.repeat(40);
      const handle = mockNativeReview(f, head);
      restoreCreateReview = handle.restore;
      const hasReceipt = (type: string) =>
        !!f.store.db
          .prepare(
            `SELECT 1 FROM events WHERE task_id=? AND type=?
         AND COALESCE(json_extract(data,'$.handle.id'),json_extract(data,'$.reviewId'))=?`,
          )
          .get(id, type, '10');
      type Phase =
        'draft' | 'stale' | 'publishing' | 'unavailable' | 'stale verification' | 'restored';
      let phase: Phase = 'draft';
      const native = new GitHubProvider('github.com', 'fixture', async (url) => {
        const requested = phase;
        const path = new URL(String(url)).pathname;
        expect(path).toMatch(/\/reviews\/10(?:\/comments)?$/);
        const comments = path.endsWith('/comments');
        if (requested === 'stale' && comments) {
          staleRead.resolve();
          await finishStaleRead.promise;
        }
        if (requested === 'stale verification' && comments) {
          verificationRead.resolve();
          await finishVerificationRead.promise;
        }
        if (requested === 'publishing') {
          publicationRead.resolve();
          if (order === 'carry first') await finishPublicationRead.promise;
          if ((order === 'metadata first' || order === 'retry on open PR') && comments)
            await vi.waitFor(() => expect(hasReceipt('review.findings_observed')).toBe(true));
          if (order === 'comments first' && !comments)
            await vi.waitFor(() => expect(hasReceipt('review.draft_findings_observed')).toBe(true));
        }
        if (comments)
          return Response.json(
            requested === 'publishing' || requested === 'restored'
              ? [
                  {
                    id: 56,
                    body: requested === 'restored' ? 'Updated wording' : 'Owner wording',
                    html_url: f.task.ref.url + '#discussion_r56',
                    path: 'a.ts',
                    line: 4,
                  },
                ]
              : [],
          );
        return Response.json({
          id: 10,
          commit_id: head,
          state: requested === 'stale' || requested === 'draft' ? 'PENDING' : 'COMMENTED',
          user: { id: 7 },
          body: `Review in progress.\n\n<!-- ${handle.marker} -->`,
          html_url: f.task.ref.url + '#pullrequestreview-10',
        });
      });
      handle.use(native);
      const { firstFinding, push } = await submitRevisionWithFinding(f, head);
      await f.engine.review(id);
      const before = f.store.getTask(id);
      expect(before).toMatchObject({ state: 'reviewing', review: { id: '10' } });
      phase = 'stale';
      f.setRemote({ base, start: base });
      const moving = f.engine.reconcile(id);
      await staleRead.promise;
      const readPublication = () => {
        phase = 'publishing';
        return readTaskReview(f);
      };
      if (order !== 'during verify-merge') {
        const observed = readPublication();
        await publicationRead.promise;
        if (order === 'carry first') {
          finishStaleRead.resolve();
          await moving;
          finishPublicationRead.resolve();
        }
        expect(JSON.stringify(await observed)).toContain('Owner wording');
      }
      finishStaleRead.resolve();
      await moving;
      if (order !== 'comments first')
        expect
          .soft(f.store.getTask(id).review?.revision.base)
          .toBe(
            order === 'carry first' || order === 'during verify-merge'
              ? base
              : before.revision!.base,
          );

      reopened = new Store(join(f.dir, 'state.sqlite'));
      const engine = new Engine(reopened, () => f.provider);
      engine.recoverInterruptedJobs();
      vi.spyOn(f.checkouts, 'prepare').mockResolvedValue(f.dir);
      const run = vi.spyOn(f.agentRuntime, 'run').mockResolvedValue({
        status: 'completed',
        summary: 'Checked',
        checkedHead: head,
        verifiedCommentIds: [firstFinding.id],
      });
      worker = new Worker(engine, f.checkouts, f.agentRuntime, f.agentRuntime, healthy, Infinity);
      const open = order === 'retry on open PR';
      if (!open) {
        f.setRemote({ state: 'merged', mergeCommit: 'external', checks: 'passing' });
        await engine.reconcile(id);
      }
      phase = 'unavailable';
      const verify = async () => {
        if (open) {
          if (!reopened!.busy(id)) await engine.review(id, true);
        } else if (order === 'carry first') await engine.review(id, true);
        else await engine.action(id, 'verify-merge');
        await worker!.tick();
        await worker!.waitForGroup(f.group.id);
      };
      if (order === 'during verify-merge') {
        phase = 'stale verification';
        const verifying = verify();
        await verificationRead.promise;
        expect(JSON.stringify(await readPublication())).toContain('Owner wording');
        finishVerificationRead.resolve();
        await verifying;
      } else await verify();
      expect.soft(run.mock.calls.length).toBe(0);
      expect(reopened.getTask(id).state).toBe('needs_input');

      phase = 'restored';
      await verify();
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0][0]).toMatchObject({
        job: { reviewFindingIds: { '10': ['56'] } },
        prompt: expect.stringContaining('Updated wording'),
      });
      expect(reopened.getTask(id).state).toBe('needs_input');
      run.mockResolvedValue({
        status: 'completed',
        summary: 'Checked all findings',
        checkedHead: head,
        verifiedCommentIds: [firstFinding.id, '56'],
      });
      await verify();
      expect(reopened.getTask(id).state).toBe(open ? 'awaiting_publication' : 'complete');
      expect(push).toHaveBeenCalledExactlyOnceWith(expect.anything(), head);
      expect(f.send).not.toHaveBeenCalled();
    } finally {
      finishStaleRead.resolve();
      finishPublicationRead.resolve();
      finishVerificationRead.resolve();
      await worker?.stop();
      restoreCreateReview?.();
      reopened?.close();
      await f.close();
    }
  },
);

it.each([
  'before workspace',
  'after workspace',
  'reconcile',
  'already observed',
  'review 404',
  'comments 404',
  'both 404',
  'review 404 after confirmation',
  'before workspace / first review 404',
  'after workspace / first both 404',
  'reconcile / first review 404',
  'reconcile / list 404 before metadata',
  'reconcile / review 404 before list',
  'retry / review 404',
  'reconcile / first review 404, then missing finding',
  'reconcile / saved draft with comments 404, then missing finding',
  'retry / comments 404',
  'reconcile / first review 404 / before finding receipt',
  'reconcile / first review 404 / after finding receipt',
  'reconcile / list 404 before metadata / before publication receipt',
  'reconcile / list 404 before metadata / after publication receipt',
  'reconcile / list 404 before metadata / before round reset',
  'reconcile / list 404 before metadata / after round reset',
] as const)(
  'retains a publication when the approved review comparison moves (%s)',
  async (entry) => {
    const f = await setup(daddyFixture(true));
    let reopened: Store | undefined;
    let worker: Worker | undefined;
    let restoreCreateReview: (() => void) | undefined;
    const app = Fastify();
    registerDaddy(app, f.daddy);
    try {
      const id = f.task.id;
      const head = 'f'.repeat(40);
      const base = 'd'.repeat(40);
      const [step, outage = entry, cut] = entry.split(' / ');
      const retry = step === 'retry';
      const savedDraft = outage.startsWith('saved draft');
      const firstRead = outage.startsWith('first ') || outage.endsWith('before metadata');
      const confirmedBefore404 = entry === 'review 404 after confirmation';
      const reviewMissing = outage.includes('review 404') || outage.includes('both 404');
      const commentsMissing =
        outage.includes('comments 404') ||
        outage.includes('both 404') ||
        outage.startsWith('list 404');
      const usingGitHub = reviewMissing || commentsMissing;
      let interrupted = false;
      let published = false;
      let ownerAddedFinding = false;
      let hideFinding = false;
      const findingLocation = { path: 'a.ts', line: 4, side: 'RIGHT' } as const;
      const nativeFinding = {
        id: 56,
        body: 'Owner wording',
        html_url: `${f.task.ref.url}#discussion_r56`,
        ...findingLocation,
      };
      if (usingGitHub) {
        let draftMarker = '';
        const demo: ReviewProvider = DemoProvider.prototype;
        const createReview = demo.createReview;
        const spy = vi.spyOn(demo, 'createReview').mockImplementation(async function (
          this: DemoProvider,
          ref,
          revision,
          marker,
        ) {
          if (revision.head !== head || revision.base === base)
            return createReview.call(this, ref, revision, marker);
          draftMarker = marker;
          return { id: '10', authorId: '7', revision, marker };
        });
        restoreCreateReview = () => spy.mockRestore();
        const getReview = f.provider.getReview.bind(f.provider);
        const github = new GitHubProvider('github.com', 'fixture', async (url) => {
          const path = new URL(String(url)).pathname;
          expect(path).toMatch(/^\/repos\/test\/repo\/pulls\/12\/reviews\/10(?:\/comments)?$/);
          const comments = path.endsWith('/comments');
          if (
            interrupted &&
            ((outage.endsWith('before metadata') && !comments) ||
              (outage.endsWith('before list') && comments))
          )
            await new Promise((resolve) => setTimeout(resolve, 25));
          if (interrupted && (comments ? commentsMissing : reviewMissing))
            return Response.json({ message: 'Not Found' }, { status: 404 });
          if (comments)
            return Response.json(ownerAddedFinding && !hideFinding ? [nativeFinding] : []);
          return Response.json({
            id: 10,
            commit_id: head,
            state: published ? 'COMMENTED' : 'PENDING',
            user: { id: 7 },
            body: `Review in progress.\n\n<!-- ${draftMarker} -->`,
            html_url: `${f.task.ref.url}#pullrequestreview-10`,
          });
        });
        vi.spyOn(f.provider, 'getReview').mockImplementation(
          (...args: Parameters<GitHubProvider['getReview']>) =>
            args[1].id === '10' ? github.getReview(...args) : getReview(args[0], args[1]),
        );
      }
      const run = vi.spyOn(f.agentRuntime, 'run');
      const { firstFinding, push } = await submitRevisionWithFinding(f, head);
      const limit = f.store.getTask(id).round + 1;
      if (!retry) {
        f.store.saveTask({ ...f.store.getTask(id), reviewRoundLimit: limit - 1 });
        await f.engine.review(id);
        const held = f.store.getTask(id);
        expect(held.state).toBe('paused');
        f.store.saveTask({ ...held, reviewRoundLimit: limit });
      }
      const resume = async () => {
        const task = f.store.getTask(id);
        const response = await app.inject({
          method: 'POST',
          url: `/api/daddy/sessions/${f.group.id}/tasks/${id}/review-limit/resume`,
          payload: {
            groupGeneration: f.store.getGroup(f.group.id).generation,
            limit,
            task: { head, revision: task.revision, generation: task.generation },
          },
        });
        expect(response.statusCode).toBe(200);
      };
      if (!retry) await resume();
      await f.engine.review(id);
      const queued = f.store.getTask(id);
      expect(queued.state).toBe('reviewing');
      const handle = queued.review!;
      const ref = prRef(queued);
      Object.assign(f.provider, {
        targetAdvanced: async (_ref: typeof ref, prior: string, next: string) =>
          prior === handle.revision.base && next === base,
      });
      const advance = () => f.setRemote({ base, start: base });
      const finding = usingGitHub
        ? { id: String(nativeFinding.id) }
        : await f.provider.createComment(ref, handle, 'Owner wording', 'owner', findingLocation);
      const publish = vi.spyOn(f.provider, 'publish');
      if (usingGitHub) {
        ownerAddedFinding = true;
        if (!firstRead) {
          advance();
          if (savedDraft) {
            // The installed round-limit handler saved the provider snapshot
            // without a separate finding receipt.
            const snapshot = await f.provider.getReview(ref, handle);
            f.store.cancelJobs(id);
            f.store.saveTask({
              ...queued,
              round: queued.reviewLimitResume!.previousRound,
              state: 'needs_input',
              reason: draftInspectionRequired,
              snapshot,
            });
          } else await f.engine.reconcile(id);
          expect(f.store.getTask(id)).toMatchObject({
            state: 'needs_input',
            review: { id: '10' },
            ...(!retry ? { snapshot: { status: 'draft', comments: [{ id: finding.id }] } } : {}),
          });
        }
      }
      if (retry)
        expect(f.engine.broker.hasRecordedDraftFindings(f.store.getTask(id), handle)).toBe(true);
      if (usingGitHub) published = true;
      else await f.provider.publish(ref, handle);
      if (entry === 'already observed' || confirmedBefore404)
        await f.engine.broker.observeReview(queued, handle, f.provider);
      interrupted = usingGitHub;
      const prepare = vi.spyOn(f.checkouts, 'prepare').mockResolvedValue(f.dir);
      if (step === 'after workspace') {
        prepare.mockImplementationOnce(async () => {
          advance();
          return f.dir;
        });
      } else advance();
      if (cut) {
        const stop = new Error('Review handoff interrupted');
        const eventType = cut.endsWith('finding receipt')
          ? 'review.draft_findings_observed'
          : 'review.findings_observed';
        if (cut.endsWith('round reset')) {
          const transaction = f.store.transaction.bind(f.store);
          const spy = vi.spyOn(f.store, 'transaction').mockImplementation((callback) =>
            transaction(() => {
              const result = callback();
              if (f.store.getTask(id).state === 'paused') {
                if (cut.startsWith('before')) throw stop;
              }
              return result;
            }),
          );
          try {
            if (cut.startsWith('before')) {
              await expect(f.engine.reconcile(id)).rejects.toBe(stop);
            } else {
              await f.engine.reconcile(id);
              expect(f.store.getTask(id).state).toBe('paused');
            }
          } finally {
            spy.mockRestore();
          }
        } else {
          const event = f.store.event.bind(f.store);
          const transaction = f.store.transaction.bind(f.store);
          let afterCommit = false;
          const commit = vi.spyOn(f.store, 'transaction').mockImplementation((callback) => {
            const result = transaction(callback);
            if (afterCommit) throw stop;
            return result;
          });
          const spy = vi.spyOn(f.store, 'event').mockImplementation((...args) => {
            if (args[1] !== eventType) return event(...args);
            if (cut.startsWith('before')) throw stop;
            const recorded = event(...args);
            if (!f.store.db.isTransaction) throw stop;
            afterCommit = true;
            return recorded;
          });
          try {
            await expect(f.engine.reconcile(id)).rejects.toBe(stop);
          } finally {
            spy.mockRestore();
            commit.mockRestore();
          }
        }
      } else if (retry) {
        if (reviewMissing)
          await expect
            .soft(f.engine.review(id, true))
            .rejects.toMatchObject({ code: 'stale_draft' });
        else await f.engine.review(id, true);
      } else if (step === 'reconcile' || (usingGitHub && !firstRead)) await f.engine.reconcile(id);
      else {
        worker = new Worker(
          f.engine,
          f.checkouts,
          f.agentRuntime,
          f.agentRuntime,
          healthy,
          Infinity,
        );
        await worker.tick();
        await worker.waitForGroup(f.group.id);
        await worker.stop();
        worker = undefined;
      }
      expect(run).not.toHaveBeenCalled();
      reopened = new Store(join(f.dir, 'state.sqlite'));
      const engine = new Engine(reopened, () => f.provider);
      engine.recoverInterruptedJobs();
      if (cut) {
        const type = cut.endsWith('finding receipt')
          ? 'review.draft_findings_observed'
          : 'review.findings_observed';
        const recorded = reopened.db
          .prepare(
            "SELECT 1 FROM events WHERE task_id=? AND type=? AND COALESCE(json_extract(data,'$.handle.id'),json_extract(data,'$.reviewId'))=?",
          )
          .get(id, type, handle.id);
        expect(!!recorded).toBe(cut.startsWith('after') || cut.endsWith('round reset'));
        await engine.reconcile(id);
      }
      if (reviewMissing && !confirmedBefore404) {
        expect.soft(reopened.getTask(id)).toMatchObject({
          state: 'needs_input',
          review: { id: handle.id },
          ...(!firstRead && !retry
            ? { snapshot: { status: 'draft', comments: [{ id: finding.id }] } }
            : {}),
        });
        if (!retry && reopened.getTask(id).state === 'needs_input') {
          await engine.action(id, 'resume');
          expect(reopened.getTask(id).state).toBe('needs_input');
          await engine.review(id, true);
        }
        expect(reopened.activeJobs(id)).toHaveLength(0);
      }
      interrupted = false;
      const update = async (body: string) => {
        if (usingGitHub) nativeFinding.body = body;
        else await f.provider.updateComment(ref, handle, finding.id, body);
      };
      await update('Updated wording');
      const incompleteReadback = outage.endsWith('then missing finding');
      if (incompleteReadback) hideFinding = true;
      if (retry) {
        if (reopened.getTask(id).state === 'needs_input') await engine.review(id, true);
      } else {
        if (reopened.getTask(id).state === 'needs_input') {
          if (outage.includes('both 404')) await engine.reconcile(id);
          else await engine.action(id, 'resume');
        }
        const paused = reopened.getTask(id);
        expect(paused).toMatchObject({ state: 'paused', revision: { head, base } });
        if (!usingGitHub)
          expect(engine.broker.recordedFindings(paused, handle).known).toEqual([finding.id]);
        await resume();
        await engine.review(id);
      }
      expect(reopened.getTask(id).review?.id).not.toBe(handle.id);
      worker = new Worker(engine, f.checkouts, f.agentRuntime, f.agentRuntime, healthy, Infinity);
      if (incompleteReadback) {
        await worker.tick();
        await worker.waitForGroup(f.group.id);
        expect(run).not.toHaveBeenCalled();
        expect(reopened.getTask(id).state).toBe('needs_input');
        hideFinding = false;
        await engine.review(id, true);
      }
      let expectedWording = 'Updated wording';
      const verify = async (verifiedCommentIds: string[], editDuringReview = false) => {
        run.mockImplementationOnce(async () => {
          if (editDuringReview) await update('Edited during verification');
          return {
            status: 'completed',
            summary: 'Checked',
            checkedHead: head,
            verifiedCommentIds,
          };
        });
        const calls = run.mock.calls.length;
        await worker!.tick();
        await worker!.waitForGroup(f.group.id);
        expect(run).toHaveBeenCalledTimes(calls + 1);
        const input = run.mock.calls[calls][0];
        expect(input.job.reviewFindingIds?.[handle.id]).toEqual([finding.id]);
        expect(input.prompt).toContain(expectedWording);
        expect(input.prompt).not.toContain('Owner wording');
      };
      await verify([firstFinding.id]);
      expect(reopened.getTask(id).state).toBe('needs_input');
      f.setRemote({ state: 'merged', mergeCommit: 'external', checks: 'passing' });
      await engine.action(id, 'verify-merge');
      await verify([firstFinding.id]);
      expect(reopened.getTask(id).state).toBe('needs_input');
      if (entry === 'after workspace') {
        await engine.action(id, 'verify-merge');
        await verify([firstFinding.id, finding.id], true);
        expect(reopened.getTask(id).state).toBe('needs_input');
        expectedWording = 'Edited during verification';
      }
      await engine.action(id, 'verify-merge');
      await verify([firstFinding.id, finding.id]);
      expect(reopened.getTask(id).state).toBe('complete');
      expect(push).toHaveBeenCalledExactlyOnceWith(expect.anything(), head);
      expect(publish).toHaveBeenCalledTimes(usingGitHub ? 0 : 1);
    } finally {
      await worker?.stop();
      restoreCreateReview?.();
      reopened?.close();
      await app.close();
      await f.close();
    }
  },
);

it.each([
  ['early', 'add'],
  ['last', 'add'],
  ['last', 'add', 'late metadata'],
  ['last', 'add', 404],
  ['last', 'add', 503],
  ['last', 'edit'],
  ['last', 'edit', 404],
  ['last', 'move', 503],
  ['last', 'edit', 'late metadata'],
  ['last', 'edit', 'page first'],
  ['last', 'range', 'page first'],
  ['last', 'revert', 'page first'],
  ['last', 'edit', 'metadata first'],
  ['last', 'edit', 'pending first'],
  ['last', 'unchanged', 'page first'],
  ['last', 'overlap'],
  ['last', 'move'],
  ['last', 'missing'],
  ['last', 'unchanged'],
  ['last', 'unchanged', 404],
  ...(['first', 'repeat'] as const).flatMap((receipt) =>
    ([404, 503, 'confirmed'] as const).flatMap((metadata) =>
      (['edit', 'unchanged'] as const).map(
        (change) => ['stale list', change, metadata, receipt] as const,
      ),
    ),
  ),
  ['stale second page', 'move', 404, 'repeat'],
  ['stale second page', 'unchanged', 404, 'repeat'],
] as const)(
  'keeps published finding versions current through the final PR read (%s, %s, %s, %s)',
  async (timing, change, partialRead = undefined, receipt = undefined) => {
    const f = await setup(daddyFixture(true));
    const { id } = f.task;
    const head = 'f'.repeat(40);
    const base = 'd'.repeat(40);
    const nativeHandle = mockNativeReview(f, head);
    const initial = {
      id: 56,
      body: 'Owner wording',
      path: 'a.ts',
      ...(change === 'range' ? { original_line: 4 } : { line: 4 }),
      html_url: f.task.ref.url + '#discussion_r56',
    };
    const metadataFirst = partialRead === 'metadata first' || partialRead === 'pending first';
    const staleList = timing === 'stale list' || timing === 'stale second page';
    const paginated = partialRead === 'page first' || metadataFirst || staleList;
    const extraRows = paginated
      ? Array.from({ length: 99 }, (_, i) => ({ ...initial, id: 100 + i }))
      : [];
    const secondPage = deferred<void>();
    const confirmMetadata = deferred<void>();
    let pagingRace = false;
    let published = false;
    let rows: (typeof initial)[] = [];
    const oldList = deferred<void>();
    const finishOldList = deferred<void>();
    const finishMetadata = deferred<void>();
    let inspectMetadata = false;
    let metadataStatus = typeof partialRead === 'number' ? partialRead : undefined;
    let inspection: Promise<unknown> | undefined;
    let delayList = false;
    const pageReturned = deferred<void>();
    const native = new GitHubProvider('github.com', 'fixture', async (url) => {
      const request = new URL(String(url));
      if (request.pathname.endsWith('/comments')) {
        const second = request.searchParams.get('page') === '2';
        if (delayList && second === (timing === 'stale second page')) {
          // Capture the response before the concurrent inspection updates the fixture.
          const snapshot = second ? [] : published ? [...rows, ...extraRows] : rows;
          delayList = false;
          oldList.resolve();
          await finishOldList.promise;
          return Response.json(snapshot);
        }
        if (second) {
          if (!pagingRace) return Response.json([]);
          secondPage.resolve();
          await confirmMetadata.promise;
          return new Response(null, { status: 503 });
        }
        if (pagingRace && metadataFirst) await confirmMetadata.promise;
        const snapshot = published ? [...rows, ...extraRows] : rows;
        const response = Response.json(snapshot);
        const readBody = response.text.bind(response);
        response.text = async () => {
          const value = await readBody();
          if (inspection) pageReturned.resolve();
          return value;
        };
        return response;
      }
      if (pagingRace) {
        if (partialRead === 'page first') await secondPage.promise;
        setImmediate(() => confirmMetadata.resolve());
      }
      if (inspectMetadata) {
        inspectMetadata = false;
        if (metadataStatus) return new Response(null, { status: metadataStatus });
        await finishMetadata.promise;
      }
      return Response.json({
        id: 10,
        user: { id: 7 },
        commit_id: head,
        state:
          published && !(pagingRace && partialRead === 'pending first') ? 'COMMENTED' : 'PENDING',
        body: 'Review in progress.\n\n<!-- ' + nativeHandle.marker + ' -->',
        html_url: f.task.ref.url + '#pullrequestreview-10',
      });
    });
    nativeHandle.use(native);
    let worker: Worker | undefined;
    let reopened: Store | undefined;
    let restarted: Store | undefined;
    try {
      const { firstFinding, push } = await submitRevisionWithFinding(f, head);
      await f.engine.review(id);
      f.setRemote({ base, start: base });
      await f.engine.reconcile(id);
      expect(f.store.getTask(id).review).toMatchObject({ id: '10', revision: { base } });

      reopened = new Store(join(f.dir, 'state.sqlite'));
      const engine = new Engine(reopened, () => f.provider);
      engine.recoverInterruptedJobs();
      published = true;
      if (change !== 'add') rows = [initial];
      f.setRemote({
        state: 'merged',
        mergeCommit: 'external',
        checks: paginated ? 'missing' : 'passing',
      });
      await engine.reconcile(id);
      vi.spyOn(f.checkouts, 'prepare').mockResolvedValue(f.dir);
      let agentReturned = false;
      let readsAfterReport = 0;
      let observed: unknown;
      const allIds = [firstFinding.id, '56', ...extraRows.map(({ id }) => String(id))];
      let verified = change === 'add' ? [firstFinding.id] : allIds;
      const run = f.agentRuntime.run.mockImplementation(async () => {
        agentReturned = true;
        return {
          status: 'completed',
          summary: 'Checked findings',
          checkedHead: head,
          verifiedCommentIds: verified,
        };
      });
      const readPR = f.getPR.getMockImplementation()!;
      const changed = {
        ...initial,
        ...(change === 'edit' || change === 'overlap' || change === 'revert'
          ? { body: 'Updated wording' }
          : change === 'move'
            ? { line: 7 }
            : change === 'range'
              ? { original_start_line: 2 }
              : {}),
      };
      const inject = async () => {
        let stale: Promise<unknown> | undefined;
        if (change === 'overlap') {
          delayList = true;
          const task = f.store.getTask(id);
          stale = f.engine.broker
            .observeReview(task, task.review!, f.provider)
            .catch((error: unknown) => error);
          await oldList.promise;
        }
        rows = change === 'missing' ? [] : [changed];
        try {
          if (paginated) {
            pagingRace = true;
            try {
              await expect(readTaskReview(f)).rejects.toMatchObject({ code: 'provider_503' });
            } finally {
              pagingRace = false;
            }
            if (change === 'revert') {
              rows = [initial];
              expect(await readTaskReview(f)).toMatchObject({
                task: {
                  review: {
                    comments: expect.arrayContaining([
                      expect.objectContaining({
                        id: '56',
                        body: initial.body,
                      }),
                    ]),
                  },
                },
              });
            }
          } else if (partialRead === undefined) observed = await readTaskReview(f);
          else {
            inspectMetadata = true;
            inspection = readTaskReview(f).catch((error: unknown) => error);
            await pageReturned.promise;
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (typeof partialRead === 'number') await inspection;
          }
        } finally {
          finishOldList.resolve();
          await stale;
        }
      };
      const observeEdit = async (status = partialRead) => {
        rows = [changed];
        metadataStatus = typeof status === 'number' ? status : undefined;
        inspectMetadata = metadataStatus !== undefined;
        if (status === 503)
          await expect(readTaskReview(f)).rejects.toMatchObject({ code: 'provider_503' });
        else await readTaskReview(f);
      };
      f.getPR.mockImplementation(async (...args) => {
        const pr = await readPR(...args);
        if (!paginated && agentReturned && ++readsAfterReport === (timing === 'early' ? 1 : 2))
          await inject();
        return pr;
      });
      worker = new Worker(engine, f.checkouts, f.agentRuntime, f.agentRuntime, healthy, Infinity);
      await engine.action(id, 'verify-merge');
      await worker.tick();
      await worker.waitForGroup(f.group.id);
      if (paginated) {
        expect(reopened.getTask(id).state).toBe('awaiting_checks');
        f.setRemote({ checks: 'passing' });
        if (staleList) {
          if (receipt === 'repeat') await observeEdit(404);
          rows = [initial];
          delayList = true;
          const reconciling = engine.reconcile(id);
          await Promise.race([
            oldList.promise,
            reconciling.then(() => {
              throw new Error('Merge verification did not read the old list');
            }),
          ]);
          try {
            await observeEdit();
          } finally {
            finishOldList.resolve();
            await reconciling;
          }
        } else {
          f.getPR.mockImplementation(async (...args) => {
            const pr = await readPR(...args);
            if (++readsAfterReport === 2) await inject();
            return pr;
          });
          await engine.reconcile(id);
        }
        expect(reopened.getTask(id).state).toBe(
          change === 'unchanged' ? 'complete' : staleList ? 'awaiting_checks' : 'needs_input',
        );
      } else if (partialRead !== undefined) {
        // The metadata response has not vouched for these IDs yet.
        expect(reopened.getTask(id).state).toBe(
          change === 'unchanged' ? 'complete' : 'needs_input',
        );
        expect(inspection).toBeDefined();
        expect(hasDraftFinding(f.store, id, '10', '56')).toBe(change === 'add');
        finishMetadata.resolve();
        await inspection;
      } else expect(observed).toBeDefined();
      if (change !== 'missing' && partialRead === undefined)
        expect(observed).toMatchObject({
          task: {
            review: {
              comments: [
                { id: '56', body: changed.body, location: { line: change === 'move' ? 7 : 4 } },
              ],
            },
          },
        });
      expect(run).toHaveBeenCalledOnce();
      await worker.stop();
      reopened.close();
      reopened = undefined;
      restarted = new Store(join(f.dir, 'state.sqlite'));
      const resumed = new Engine(restarted, () => f.provider);
      await resumed.reconcile(id);
      if (change === 'unchanged') {
        expect(restarted.getTask(id).state).toBe('complete');
      } else {
        expect(restarted.getTask(id).state).not.toBe('complete');
        const current = change === 'revert' ? initial : changed;
        rows = [current];
        verified = allIds;
        await resumed.action(id, 'verify-merge');
        worker = new Worker(
          resumed,
          f.checkouts,
          f.agentRuntime,
          f.agentRuntime,
          healthy,
          Infinity,
        );
        await worker.tick();
        await worker.waitForGroup(f.group.id);
        expect(run).toHaveBeenCalledTimes(2);
        expect(run.mock.calls[1][0].prompt).toContain(current.body);
        expect(restarted.getTask(id)).toMatchObject({
          state: 'complete',
          verifiedMerge: {
            reviewFindingIds: { '10': allIds.slice(1) },
            mergeFindingVersions: {
              '56': findingVersion({
                id: '56',
                body: current.body,
                url: current.html_url,
                location: {
                  path: current.path,
                  line: change === 'move' ? 7 : 4,
                  side: 'RIGHT',
                  startLine: change === 'range' ? 2 : undefined,
                },
              }),
            },
          },
        });
      }
      expect(push).toHaveBeenCalledExactlyOnceWith(expect.anything(), head);
      expect(f.send).not.toHaveBeenCalled();
    } finally {
      finishMetadata.resolve();
      secondPage.resolve();
      confirmMetadata.resolve();
      await inspection;
      await worker?.stop();
      reopened?.close();
      restarted?.close();
      nativeHandle.restore();
      await f.close();
    }
  },
);

it.each([
  ['early'],
  ['last'],
  ['last', 404],
  ['in flight'],
  ['in flight', 503],
  ['lost response'],
  ['lost response', 404],
  ['unchanged'],
] as const)(
  'checks the latest findings at the GitHub merge request (%s, %s)',
  async (timing, partialRead = undefined) => {
    const f = await setup(daddyFixture(true));
    const { id } = f.task;
    const task = f.store.getTask(id);
    const key = 'demo-review:' + task.review!.id;
    const inject = async () => {
      if (partialRead !== undefined) {
        const native = new GitHubProvider('github.com', 'fixture', async (url) =>
          new URL(String(url)).pathname.endsWith('/comments')
            ? Response.json([{ id: 56, body: 'Owner wording', path: 'a.ts', line: 4 }])
            : new Response(null, { status: partialRead }),
        );
        const read = f.provider.getReview.bind(f.provider);
        const spy = vi
          .spyOn(f.provider, 'getReview')
          .mockImplementation((...args) =>
            args[1].id === task.review!.id ? native.getReview(...args) : read(args[0], args[1]),
          );
        try {
          expect(JSON.stringify(await readTaskReview(f).catch(() => null))).not.toContain(
            'Owner wording',
          );
        } finally {
          spy.mockRestore();
        }
        return;
      }
      const before = f.store.setting<import('../src/core/types.js').ReviewSnapshot>(key)!;
      f.store.setSetting(key, {
        ...before,
        comments: [{ id: '56', body: 'Owner wording', url: task.ref.url + '#discussion_r56' }],
      });
      expect(JSON.stringify(await readTaskReview(f))).toContain('Owner wording');
    };
    try {
      await f.daddy.settings(f.group.id, { autoMerge: true });
      const readPR = f.getPR.getMockImplementation()!;
      let reads = 0;
      f.getPR.mockImplementation(async (...args) => {
        const pr = await readPR(...args);
        if (++reads === (timing === 'early' ? 1 : timing === 'last' ? 3 : 0)) await inject();
        return pr;
      });
      if (timing === 'in flight' || timing === 'lost response') {
        const send = f.send.getMockImplementation()!;
        f.send.mockImplementation(async (head) => {
          await inject();
          const commit = await send(head);
          if (timing === 'lost response') throw new Error('Merge response lost');
          return commit;
        });
      }
      await f.poll();
      if (partialRead !== undefined)
        expect(hasDraftFinding(f.store, id, task.review!.id, '56')).toBe(true);
      const sent = ['in flight', 'lost response', 'unchanged'].includes(timing) ? 1 : 0;
      expect(f.send).toHaveBeenCalledTimes(sent);
      if (timing === 'unchanged') expect(f.store.getTask(id).state).toBe('complete');
      else expect(f.store.getTask(id).state).not.toBe('complete');
      const reopened = new Store(join(f.dir, 'state.sqlite'));
      try {
        const saved = reopened.setting<Record<string, unknown>>('autoMerge.result:' + id)!;
        reopened.setSetting('autoMerge.result:' + id, { ...saved, checkedAt: Date.now() - 61_000 });
        const resumed = new Engine(reopened, () => f.provider);
        await pollAutoMerge(resumed, () => false);
        expect(f.send).toHaveBeenCalledTimes(sent);
        if (timing !== 'unchanged') expect(reopened.getTask(id).state).not.toBe('complete');
        if (timing === 'in flight' || timing === 'lost response')
          expect(
            reopened.db
              .prepare("select status from operations where task_id=? and id glob 'auto-merge:*'")
              .get(id),
          ).toMatchObject({ status: 'done' });
      } finally {
        reopened.close();
      }
    } finally {
      await f.close();
    }
  },
);

it.each([
  ['before send', true, 404, 0],
  ['old evidence', true, 404, 0],
  ['successful response', true, 503, 1],
  ['lost response', true, 404, 1],
  ['before send', false, 503, 1],
] as const)(
  'checks known GitHub finding versions at the merge request (%s, edit=%s, HTTP %d)',
  async (timing, edit, status, sends) => {
    const f = await setup(daddyFixture(true));
    const { id } = f.task;
    const head = 'f'.repeat(40);
    const demo: ReviewProvider = DemoProvider.prototype;
    const create = demo.createReview;
    const draft = vi.spyOn(demo, 'createReview').mockImplementation(async function (
      this: DemoProvider,
      ...args
    ) {
      const handle = { ...(await create.apply(this, args)), id: '10', authorId: '7' };
      f.store.setSetting('demo-handle:' + handle.marker, handle);
      f.store.setSetting('demo-review:10', {
        status: 'draft',
        body: args[2],
        comments: [],
        url: f.task.ref.url,
        revision: handle.revision,
      });
      return handle;
    });
    const createNote = demo.createComment;
    const note = vi.spyOn(demo, 'createComment').mockImplementation(async function (
      this: DemoProvider,
      ...args
    ) {
      const comment = { ...(await createNote.apply(this, args)), id: '56' };
      const snapshot =
        f.store.setting<import('../src/core/types.js').ReviewSnapshot>('demo-review:10')!;
      f.store.setSetting('demo-review:10', { ...snapshot, comments: [comment] });
      return comment;
    });
    let worker: Worker | undefined;
    let reopened: Store | undefined;
    const getReview = demo.getReview;
    try {
      const { firstFinding, push } = await submitRevisionWithFinding(f, head);
      note.mockRestore();
      draft.mockRestore();
      const completeReview = async (engine: Engine, store: Store) => {
        await engine.review(id, true);
        const job = store.claim()!;
        await engine.refreshFindingEvidence(store.getTask(id), job);
        await engine.completeJob(job, {
          status: 'completed',
          checkedHead: head,
          summary: 'Checked',
          verifiedCommentIds: [firstFinding.id],
        });
        store.saveJob({ ...job, status: 'completed' });
        await engine.publish(id);
      };
      const earlier = f.store.getTask(id).feedbackReview!;
      expect(earlier.id).toBe('10');
      await completeReview(f.engine, f.store);
      expect(f.store.getTask(id).state).toBe('complete');
      const snapshot =
        f.store.setting<import('../src/core/types.js').ReviewSnapshot>('demo-review:10')!;
      let changed = false;
      let partial = false;
      let beforeListReturns: (() => Promise<void>) | undefined;
      const native = new GitHubProvider('github.com', 'fixture', async (url) => {
        if (new URL(String(url)).pathname.endsWith('/comments')) {
          const page = Response.json([
            {
              id: 56,
              body: changed ? 'Updated wording' : snapshot.comments[0].body,
              html_url: f.task.ref.url + '#discussion_r56',
            },
          ]);
          const beforeReturn = beforeListReturns;
          beforeListReturns = undefined;
          if (beforeReturn) await beforeReturn();
          return page;
        }
        if (partial) return new Response(null, { status });
        return Response.json({
          id: 10,
          user: { id: 7 },
          commit_id: earlier.revision.head,
          state: 'COMMENTED',
          body: snapshot.body,
          html_url: f.task.ref.url + '#pullrequestreview-10',
        });
      });
      vi.spyOn(demo, 'getReview').mockImplementation(function (this: DemoProvider, ...args) {
        return args[1].id === '10' ? native.getReview(...args) : getReview.apply(this, args);
      });
      await f.daddy.settings(f.group.id, { autoMerge: true });
      const inject = vi.fn(async () => {
        changed = edit;
        partial = true;
        try {
          const observed = await f.engine.broker
            .observeReview(f.store.getTask(id), earlier, f.provider)
            .catch((error: unknown) => error);
          if (status === 404) expect(observed).toMatchObject({ status: 'partial', comments: [] });
          else expect(observed).toMatchObject({ code: 'provider_503' });
        } finally {
          partial = false;
        }
      });
      const readPR = f.getPR.getMockImplementation()!;
      let reads = 0;
      f.getPR.mockImplementation(async (...args) => {
        const pr = await readPR(...args);
        if (timing === 'before send' && ++reads === 3) await inject();
        return pr;
      });
      if (timing === 'old evidence') {
        await inject();
        inject.mockClear();
        changed = false;
        beforeListReturns = inject;
      } else if (timing !== 'before send') {
        const send = f.send.getMockImplementation()!;
        f.send.mockImplementation(async (sha) => {
          await inject();
          const commit = await send(sha);
          if (timing === 'lost response') throw new Error('Merge response lost');
          return commit;
        });
      }
      await f.poll();
      expect(
        inject,
        JSON.stringify(f.store.setting('autoMerge.result:' + id)),
      ).toHaveBeenCalledOnce();
      expect(f.send).toHaveBeenCalledTimes(sends);
      if (edit) expect(f.store.getTask(id).state).not.toBe('complete');
      else expect(f.store.getTask(id).state).toBe('complete');

      reopened = new Store(join(f.dir, 'state.sqlite'));
      const engine = new Engine(reopened, () => f.provider);
      const poll = async () => {
        const key = 'autoMerge.result:' + id;
        const saved = reopened!.setting<Record<string, unknown>>(key);
        if (saved) reopened!.setSetting(key, { ...saved, checkedAt: Date.now() - 61_000 });
        await pollAutoMerge(engine, () => false);
      };
      await poll();
      expect(f.send).toHaveBeenCalledTimes(sends);
      if (edit) {
        expect(reopened.getTask(id).state).not.toBe('complete');
        if (sends) {
          expect(
            reopened.db.prepare("select status from operations where id glob 'auto-merge:*'").get(),
          ).toMatchObject({ status: 'done' });
          vi.spyOn(f.checkouts, 'prepare').mockResolvedValue(f.dir);
          f.agentRuntime.run.mockResolvedValue({
            status: 'completed',
            checkedHead: head,
            summary: 'Checked current finding',
            verifiedCommentIds: ['56'],
          });
          worker = new Worker(
            engine,
            f.checkouts,
            f.agentRuntime,
            f.agentRuntime,
            healthy,
            Infinity,
          );
          await engine.action(id, 'verify-merge');
          await worker.tick();
          await worker.waitForGroup(f.group.id);
          expect(f.agentRuntime.run.mock.calls[0][0].prompt).toContain('Updated wording');
        } else {
          await completeReview(engine, reopened);
          await poll();
        }
      }
      expect(reopened.getTask(id).state).toBe('complete');
      expect(f.send).toHaveBeenCalledExactlyOnceWith(head);
      expect(push).toHaveBeenCalledExactlyOnceWith(expect.anything(), head);
    } finally {
      vi.mocked(demo.getReview).mockRestore?.();
      note.mockRestore();
      draft.mockRestore();
      await worker?.stop();
      reopened?.close();
      await f.close();
    }
  },
);

it.each(['reconcile', 'auto-merge'] as const)(
  'rechecks findings on an externally merged PR during the final %s read',
  async (entry) => {
    const f = await setup(daddyFixture(true));
    const { id } = f.task;
    try {
      await f.daddy.settings(f.group.id, { autoMerge: true });
      f.engine.finishReviewedTask(f.store.getTask(id));
      f.setRemote({ state: 'merged', mergeCommit: 'external' });
      const reviewKey = 'demo-review:' + f.store.getTask(id).review!.id;
      const getPR = f.getPR.getMockImplementation()!;
      let reads = 0;
      let observed: unknown;
      f.getPR.mockImplementation(async (...args) => {
        const pr = await getPR(...args);
        if (++reads === 2) {
          const previous =
            f.store.setting<import('../src/core/types.js').ReviewSnapshot>(reviewKey)!;
          f.store.setSetting(reviewKey, {
            ...previous,
            comments: [
              { id: '56', body: 'Owner wording', url: f.task.ref.url + '#discussion_r56' },
            ],
          });
          observed = await readTaskReview(f);
        }
        return pr;
      });
      if (entry === 'reconcile') await f.engine.reconcile(id);
      else await f.poll();
      expect(JSON.stringify(observed)).toContain('Owner wording');
      const reopened = new Store(join(f.dir, 'state.sqlite'));
      try {
        expect(reopened.getTask(id).state).not.toBe('complete');
        const resumed = new Engine(reopened, () => f.provider);
        await resumed.reconcile(id);
        expect(reopened.getTask(id).state).not.toBe('complete');
        expect(f.send).not.toHaveBeenCalled();
      } finally {
        reopened.close();
      }
    } finally {
      await f.close();
    }
  },
);

it.each([false, true])(
  'checks earlier finding versions before native publication (edit=%s)',
  async (edit) => {
    const f = await setup(daddyFixture(true));
    const { id } = f.task;
    const publish = vi.spyOn(DemoProvider.prototype, 'publish');
    const nativeGetPR = f.getPR.getMockImplementation()!;
    try {
      const head = 'f'.repeat(40);
      const { firstFinding } = await submitRevisionWithFinding(f, head);
      await f.engine.review(id);
      const completeReview = async () => {
        const job = f.store.claim()!;
        await f.engine.refreshFindingEvidence(f.store.getTask(id), job);
        await f.engine.completeJob(job, {
          status: 'completed',
          summary: 'Checked findings',
          checkedHead: head,
          verifiedCommentIds: [firstFinding.id],
        });
        f.store.saveJob({ ...job, status: 'completed' });
        expect(f.store.getTask(id).state).toBe('awaiting_publication');
      };
      await completeReview();
      const task = f.store.getTask(id);
      const previous = task.feedbackReview!;
      const key = 'demo-review:' + previous.id;
      publish.mockClear();
      let interrupted = false;
      f.getPR.mockImplementation(async (...args) => {
        const pr = await nativeGetPR(...args);
        if (edit && !interrupted) {
          interrupted = true;
          const review = f.store.setting<import('../src/core/types.js').ReviewSnapshot>(key)!;
          f.store.setSetting(key, {
            ...review,
            comments: review.comments.map((comment) => ({ ...comment, body: 'Updated wording' })),
          });
          await f.engine.broker.observeReview(task, previous, f.provider);
        }
        return pr;
      });
      await f.engine.publish(id);
      if (edit) {
        expect(f.store.getTask(id).state).toBe('needs_input');
        expect(publish).not.toHaveBeenCalled();
        await f.engine.review(id, true);
        await completeReview();
        await f.engine.publish(id);
      }
      expect(f.store.getTask(id).state, f.store.getTask(id).reason).toBe('complete');
      expect(publish).toHaveBeenCalledOnce();
    } finally {
      publish.mockRestore();
      await f.close();
    }
  },
);

it('refreshes newly published feedback when the owner edits during reconciliation', async () => {
  const f = await setup(daddyFixture(true));
  const { id } = f.task;
  try {
    await f.engine.review(id, true);
    const job = f.store.claim()!;
    await f.engine.completeJob(job, {
      status: 'completed',
      summary: 'Checked',
      checkedHead: f.task.revision!.head,
    });
    f.store.saveJob({ ...job, status: 'completed' });
    const task = f.store.getTask(id);
    const readPR = f.getPR.getMockImplementation()!;
    let updated = false;
    f.getPR.mockImplementation(async (...args) => {
      const pr = await readPR(...args);
      if (!updated) {
        const key = 'demo-review:' + task.review!.id;
        const review = f.store.setting<import('../src/core/types.js').ReviewSnapshot>(key)!;
        if (review.status !== 'published') return pr;
        updated = true;
        f.store.setSetting(key, {
          ...review,
          comments: [{ id: '56', body: 'Owner wording', url: task.ref.url + '#discussion_r56' }],
        });
        expect(JSON.stringify(await readTaskReview(f))).toContain('Owner wording');
      }
      return pr;
    });
    await f.engine.publish(id);
    expect(updated).toBe(true);
    expect(f.store.getTask(id)).toMatchObject({
      state: 'fixing',
      feedback: { comments: [{ id: '56', body: 'Owner wording' }] },
    });
  } finally {
    await f.close();
  }
});
