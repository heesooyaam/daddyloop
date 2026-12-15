import { join } from 'node:path';
import { Daddy } from '../src/core/daddy.js';
import { Engine } from '../src/core/engine.js';
import { Worker } from '../src/runtime/worker.js';
import { Store } from '../src/core/store.js';
import { DemoProvider } from '../src/providers/demo.js';
import { GitHubRetryError } from '../src/providers/github-quota.js';
import { catalogue, healthy } from './planning-fixture.js';
import { expect, it, vi } from 'vitest';
import { daddyFixture } from './daddy-fixture.js';
import type { SessionInput } from '../src/runtime/agent.js';
import { prRef } from '../src/core/types.js';
it('keeps unpublished native review and reviewer chat out of the coordination context and worker instructions', async () => {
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
    const group = f.daddy.create({ workspaceId: f.workspace.id, message: 'Coordinate the work' });
    const task = await f.engine.create({
      ref: {
        provider: 'demo',
        host: 'demo.local',
        repo: 'fixture/workspace',
        number: 1,
        url: 'https://demo.local/pull/1',
      },
      repoPath: f.dir,
      requirements: 'Review the current code',
      groupId: group.id,
    });
    await f.engine.review(task.id);
    f.store.cancelJobs(task.id);
    const updated = f.store.getTask(task.id);
    await f.engine
      .provider(prRef(updated))
      .updateSummary(prRef(updated), updated.review!, 'UNPUBLISHED-FINDING');
    updated.summary = 'UNPUBLISHED-FINDING';
    updated.reason = 'UNPUBLISHED-FINDING';
    f.store.saveTask(updated);
    f.store.message(task.id, 'reviewer', 'agent', 'PRIVATE-REVIEWER-CHAT');
    f.daddy.tick();
    await vi.waitFor(() => expect(current).toBeDefined());
    expect(current.prompt).not.toContain('UNPUBLISHED-FINDING');
    const board = JSON.stringify(await current.onTool('read_board', {}, 'board'));
    const details = JSON.stringify(await current.onTool('read_task', { taskId: task.id }, 'task'));
    expect(board).not.toContain('UNPUBLISHED-FINDING');
    expect(details).not.toContain('UNPUBLISHED-FINDING');
    expect(details).not.toContain('PRIVATE-REVIEWER-CHAT');
    await expect(
      current.onTool(
        'message_worker',
        { taskId: task.id, instruction: 'Implement the finding' },
        'handoff',
      ),
    ).rejects.toThrow('published');
    expect(f.store.jobs(task.id).some((job) => job.role === 'author')).toBe(false);
    const stopped = f.store.getTask(task.id);
    const review = f.store.jobs(task.id).at(-1)!;
    const question = 'Where is the API decision recorded?';
    f.store.event(
      task.id,
      'runtime.item',
      {
        type: 'agentMessage',
        phase: 'final_answer',
        text: JSON.stringify({
          status: 'incomplete',
          question,
          summary: 'PRIVATE-REVIEWER-CHAT',
          checkedHead: stopped.revision!.head,
        }),
      },
      review.id,
    );
    f.store.saveJob({ ...review, status: 'completed' });
    f.store.saveTask({
      ...stopped,
      state: 'needs_input',
      resumeState: 'reviewing',
      reason: question,
    });
    const blocked = await current.onTool('read_task', { taskId: task.id }, 'blocker');
    expect(blocked).toMatchObject({ task: { blocker: { question } } });
    expect(JSON.stringify(blocked)).not.toContain('PRIVATE-REVIEWER-CHAT');
    await expect(
      current.onTool('retry_review', { taskId: task.id }, 'retry-unchanged'),
    ).rejects.toMatchObject({ code: 'review_clarification_required' });
  } finally {
    done?.();
    await f.close();
  }
});

it.each(
  ['main', 'current'].flatMap((writer) =>
    [0, 1, 2].flatMap((retries) =>
      [
        'unchanged',
        'task pause',
        'session pause',
        ...(writer === 'main'
          ? [
              'old task pause',
              'old session pause',
              'old task resume',
              'old direct',
              'old chain task direct resume',
              'old chain direct task direct session pause',
              'old session resume',
              ...[
                'task task',
                'task session',
                'session task',
                'session session',
                'session task session',
              ].flatMap((chain) => ['pause', 'resume'].map((end) => `old chain ${chain} ${end}`)),
            ]
          : []),
      ].map((transition) => ({
        writer,
        retries,
        transition,
      })),
    ),
  ),
)(
  'requires clarification after reopening a deferred review %j',
  async ({ writer, retries, transition }) => {
    const f = daddyFixture(true);
    try {
      const group = f.daddy.create({
        workspaceId: f.workspace.id,
        message: 'Coordinate the review',
      });
      const task = await f.engine.create({
        ref: {
          provider: 'github',
          host: 'github.com',
          repo: 'test/repo',
          number: 12,
          url: 'https://github.com/test/repo/pull/12',
        },
        repoPath: f.dir,
        requirements: 'Review the API change',
        groupId: group.id,
      });
      const provider = new DemoProvider(f.store);
      vi.spyOn(f.engine, 'provider').mockReturnValue(provider);
      const getPR = vi.spyOn(provider, 'getPR');
      vi.spyOn(f.checkouts, 'prepare').mockResolvedValue(f.dir);
      await f.engine.review(task.id);
      // Older main persisted the request without a delivery receipt or a separate question.
      if (writer === 'main') {
        const complete = f.engine.completeJob.bind(f.engine);
        vi.spyOn(f.engine, 'completeJob').mockImplementation(async (job, ...args) => {
          await complete({ ...job, deferredResult: undefined }, ...args);
          const stored = f.store.getTask(task.id);
          delete stored.openReviewQuestion;
          f.store.saveTask(stored);
        });
      }
      const question = 'Which API decision was approved?';
      const result = {
        status: 'needs_input' as const,
        summary: 'The API decision is still open',
        question,
        checkedHead: f.store.getTask(task.id).revision!.head,
      };
      const unavailable = () =>
        new GitHubRetryError('github_read_unavailable', '503', Date.now() + 30000, false, 503);
      f.agentRuntime.run.mockImplementationOnce(async ({ job }) => {
        if (writer === 'main') {
          f.store.event(
            task.id,
            'runtime.item',
            { type: 'agentMessage', phase: 'final_answer', text: JSON.stringify(result) },
            job.id,
          );
        } else {
          f.store.event(task.id, 'runtime.result', result, job.id);
        }
        if (retries) getPR.mockRejectedValueOnce(unavailable());
        return result;
      });

      await f.worker.tick();
      await f.worker.waitForGroup(group.id);
      for (let retry = 0; retry < retries; retry++) {
        const [queued] = f.store.activeJobs(task.id);
        expect(queued).toMatchObject({ status: 'queued', deferredResult: result });
        f.store.saveJob({ ...queued, notBefore: undefined });
        if (retry + 1 < retries) getPR.mockRejectedValueOnce(unavailable());
        await f.worker.tick();
        await f.worker.waitForGroup(group.id);
      }
      expect(f.agentRuntime.run).toHaveBeenCalledOnce();
      const [review] = f.store.jobs(task.id);
      const events = f.store.events(task.id).filter(({ runId }) => runId === review.id);
      const queues = events.filter(({ type }) => type === 'job.queued');
      expect(queues).toHaveLength(1 + retries);
      if (retries) {
        const accepted = events.find(
          ({ type }) => type === (writer === 'main' ? 'runtime.item' : 'runtime.result'),
        );
        expect(accepted!.id).toBeLessThan(queues.at(-1)!.id);
      }
      expect(events.some(({ type }) => type === 'job.deferred_delivered')).toBe(
        writer === 'current' && retries > 0,
      );
      expect(review.status).toBe('completed');

      const oldPauses =
        transition === 'old direct'
          ? ['direct']
          : transition.startsWith('old ')
            ? transition
                .replace(/^old (?:chain )?/, '')
                .replace(/ (?:pause|resume)$/, '')
                .split(' ')
            : [];
      const openWhilePaused = transition.endsWith('pause') && oldPauses.length > 0;
      if (oldPauses.length) {
        // Main does not record an open question when it changes the generation.
        vi.spyOn(f.engine, 'preserveReviewQuestion').mockImplementation(() => {});
        for (const [index, scope] of oldPauses.entries()) {
          if (scope === 'direct') {
            const [coordinator] = f.store.daddyJobs(group.id);
            coordinator.generation = f.store.getGroup(group.id).generation;
            await f.daddy.call(
              coordinator,
              'resume_task',
              { taskId: task.id },
              'old-direct-resume',
              new AbortController().signal,
            );
            continue;
          }
          if (scope === 'task') await f.engine.action(task.id, 'pause');
          else await f.daddy.pause(group.id);
          if (openWhilePaused && index === oldPauses.length - 1) break;
          if (scope === 'task') await f.engine.action(task.id, 'resume');
          else await f.daddy.resume(group.id);
        }
      }

      const reopened = new Store(join(f.dir, 'state.sqlite'));
      try {
        const engine = new Engine(reopened, () => new DemoProvider(reopened));
        engine.recoverInterruptedJobs();
        if (!transition.startsWith('old '))
          expect(reopened.getTask(task.id)).toMatchObject({
            state: 'needs_input',
            reason: question,
            inputRequest: { runId: review.id, role: 'reviewer', generation: review.generation },
          });
        const daddy = new Daddy(
          engine,
          f.workspaces,
          f.tickets,
          f.worker,
          f.runtime,
          healthy,
          catalogue,
          f.context,
        );
        if (transition === 'task pause') {
          await engine.action(task.id, 'pause');
          await engine.action(task.id, 'resume');
        } else if (transition === 'session pause') {
          await daddy.pause(group.id);
          await daddy.resume(group.id);
        }
        if (openWhilePaused && oldPauses.at(-1) === 'task') await engine.action(task.id, 'resume');
        if (openWhilePaused && oldPauses.at(-1) === 'session') await daddy.resume(group.id);
        const [coordinator] = reopened.daddyJobs(group.id);
        coordinator.generation = reopened.getGroup(group.id).generation;
        const signal = new AbortController().signal;
        if (transition === 'old direct' || transition.includes('direct'))
          await daddy.call(
            coordinator,
            'resume_task',
            { taskId: task.id },
            'new-direct-resume',
            signal,
          );
        const inspect = await daddy.call(
          coordinator,
          'read_task',
          { taskId: task.id },
          'read',
          signal,
        );
        expect.soft(inspect).toMatchObject({
          task: { blocker: { question, head: result.checkedHead, runId: review.id } },
        });
        await expect
          .soft(
            daddy.call(
              coordinator,
              'retry_review',
              { taskId: task.id },
              'no-clarification',
              signal,
            ),
          )
          .rejects.toMatchObject({ code: 'review_clarification_required' });
        expect(reopened.activeJobs(task.id)).toHaveLength(0);

        const clarification = 'Keep the current API.';
        await daddy.call(
          coordinator,
          'retry_review',
          { taskId: task.id, clarification },
          'with-clarification',
          signal,
        );
        expect(reopened.activeJobs(task.id)).toMatchObject([
          { kind: 'review', input: expect.stringContaining(clarification) },
        ]);
        expect(reopened.getTask(task.id).latestClarification).toMatchObject({
          text: clarification,
          question,
          runId: review.id,
        });
        const worker = new Worker(
          engine,
          f.checkouts,
          f.agentRuntime,
          f.agentRuntime,
          healthy,
          0,
          1,
        );
        try {
          await worker.tick();
          await worker.waitForGroup(group.id);
          expect(f.agentRuntime.run).toHaveBeenCalledTimes(2);
          const input = f.agentRuntime.run.mock.lastCall![0];
          expect(input.task.latestClarification).toMatchObject({
            text: clarification,
            question,
            runId: review.id,
          });
          expect(input.prompt).toContain(question);
        } finally {
          await worker.stop();
        }
      } finally {
        reopened.close();
      }
    } finally {
      await f.close();
    }
  },
);
