import { expect, it, vi } from 'vitest';
import { checkReviewCoverage, coverageTool } from '../src/core/review-coverage.js';
import { findingVersion } from '../src/core/review-decisions.js';
import { type DaddyJob, type ReviewSnapshot } from '../src/core/types.js';
import { taskSession } from '../src/runtime/agent.js';
import { translate } from '../src/i18n/index.js';
import { daddyFixture } from './daddy-fixture.js';
import { fixture } from './helpers.js';

it.each([
  'manual retry',
  'edited finding',
  'recorded decision',
  'edit during verification',
] as const)(
  'checks 53 findings across 15 publications and stops blind retries until %s',
  async (change) => {
    const f = daddyFixture();
    try {
      const group = f.daddy.create({ workspaceId: f.workspace.id });
      const ref = {
        provider: 'demo',
        host: 'demo.local',
        repo: 'test/repo',
        number: 215,
        url: 'https://demo.local/pull/215',
      };
      const task = await f.engine.create({
        ref,
        groupId: group.id,
        repoPath: f.dir,
        requirements: 'Verify all fixes.',
      });
      const ids = Array.from({ length: 53 }, (_, index) => String(1000 + index));
      for (let i = 0; i < 15; i++) {
        const revision = { ...task.revision!, head: (i + 1).toString(16).repeat(40) };
        const handle = { id: 'review-' + i, revision, marker: 'old-' + i };
        const snapshot: ReviewSnapshot = {
          status: 'published',
          revision,
          body: 'Published',
          url: ref.url,
          comments: ids
            .slice(Math.floor((i * 51) / 14), i === 14 ? 53 : Math.floor(((i + 1) * 51) / 14))
            .map((id) => ({ id, body: 'Finding ' + id, url: ref.url })),
        };
        f.store.setSetting('demo-review:' + handle.id, snapshot);
        f.store.event(task.id, 'review.published', { reviewId: handle.id, handle, snapshot });
        f.engine.setFeedback(task, snapshot, handle);
      }
      f.store.saveTask(task);
      vi.spyOn(f.checkouts, 'prepare').mockResolvedValue(f.dir);
      const latest = ids.slice(-2);
      const inspect = vi.fn();
      let reply = latest;
      f.agentRuntime.run.mockImplementation(async (input) => {
        const preview = await input.onTool(coverageTool.name, { verifiedCommentIds: latest });
        const full = await input.onTool(coverageTool.name, { verifiedCommentIds: ids });
        const { missing } = preview as ReturnType<typeof checkReviewCoverage>;
        const [publication, comment] = missing.find(([, , id]) => id === ids[1])!;
        const source = (await input.onTool('read_published_review', { publication, comment })) as {
          json: string;
        };
        inspect(
          input.prompt,
          taskSession(input).instructions,
          preview,
          full,
          JSON.parse(source.json).id,
        );
        if (change === 'edit during verification' && reply === ids) {
          const old = f.store.setting<ReviewSnapshot>('demo-review:review-0')!;
          old.comments[0].body = 'Changed after preview';
          f.store.setSetting('demo-review:review-0', old);
        }
        return {
          status: 'completed',
          summary: 'No further findings.',
          checkedHead: input.task.revision!.head,
          verifiedCommentIds: reply,
        };
      });
      const current = () => f.store.getTask(task.id);
      const tick = async () => {
        await f.worker.tick();
        await f.worker.waitForGroup(group.id);
      };
      let attempts = 0;
      const retry = async (trigger: DaddyJob['trigger'], name = 'retry_review') => {
        const job: DaddyJob = {
          id: 'coordinator-' + ++attempts,
          groupId: group.id,
          generation: group.generation,
          profile: group.daddy,
          trigger,
          input: 'Resume this review',
          status: 'running',
          createdAt: group.createdAt,
        };
        return f.daddy.call(
          job,
          name,
          { taskId: task.id },
          'retry-' + attempts,
          new AbortController().signal,
        );
      };
      await f.engine.review(task.id);
      const handle = current().review;
      await tick();
      expect(inspect).toHaveBeenCalledWith(
        expect.stringContaining('"missingCount": 53'),
        expect.stringContaining('check_review_coverage'),
        expect.objectContaining({ total: 53, missingCount: 51 }),
        expect.objectContaining({ total: 53, missingCount: 0, missing: [] }),
        ids[1],
      );
      expect(current().state).toBe('needs_input');
      expect(translate('ru', current().reason)).toContain('51 из 53');
      expect(f.engine.coordinationBlocker(current())).toMatchObject({
        missingCount: 51,
        repeated: false,
      });
      expect(f.store.decisions(task.id)).toHaveLength(0);
      await retry('worker');
      await tick();
      expect(f.engine.coordinationBlocker(current())).toMatchObject({
        missingCount: 51,
        repeated: true,
      });
      for (const action of ['retry_review', 'resume_task'])
        await expect(retry('worker', action)).rejects.toMatchObject({
          code: 'review_coverage_repeated',
        });
      expect(f.store.activeJobs(task.id)).toHaveLength(0);
      expect(current()).toMatchObject({ round: 1, state: 'needs_input', review: handle });
      expect(f.agentRuntime.run).toHaveBeenCalledTimes(2);
      if (change === 'edited finding') {
        const old = f.store.setting<ReviewSnapshot>('demo-review:review-0')!;
        old.comments[0].body = 'Updated by the owner';
        f.store.setSetting('demo-review:review-0', old);
      } else if (change === 'recorded decision') {
        const old = f.store.setting<ReviewSnapshot>('demo-review:review-0')!;
        f.store.decision(current(), {
          commentId: ids[0],
          commentVersion: findingVersion(old.comments[0]),
          outcome: 'deferred',
          reason: 'Tracked separately.',
        });
      }
      reply = change === 'recorded decision' ? ids.slice(1) : ids;
      await retry(
        change === 'manual retry' || change === 'edit during verification' ? 'user' : 'worker',
      );
      await tick();
      if (change === 'edit during verification') {
        expect(current().state).toBe('needs_input');
        expect(f.store.decisions(task.id)).toHaveLength(0);
        return;
      }
      expect(current()).toMatchObject({ round: 1, state: 'awaiting_publication', review: handle });
      expect(f.store.decisions(task.id)).toHaveLength(53);
    } finally {
      await f.close();
    }
  },
);

it('pages the unanswered findings and only credits matching decisions', async () => {
  const f = await fixture();
  try {
    const comments = Array.from({ length: 300 }, (_, i) => ({
      id: 'comment-' + i,
      body: 'original',
      url: '',
    }));
    const snapshot: ReviewSnapshot = {
      status: 'published',
      revision: f.task.revision!,
      body: 'Published',
      url: '',
      comments,
    };
    f.store.decision(f.task, {
      commentId: comments[0].id,
      commentVersion: findingVersion(comments[0]),
      outcome: 'verified',
      reason: 'checked',
    });
    f.store.decision(f.task, {
      commentId: comments[1].id,
      commentVersion: findingVersion(comments[1]),
      outcome: 'deferred',
      reason: 'tracked',
    });
    f.store.decision(
      { ...f.task, revision: { ...f.task.revision!, base: 'prior' } },
      {
        commentId: comments[2].id,
        commentVersion: findingVersion(comments[2]),
        outcome: 'verified',
        reason: 'old base',
      },
    );
    comments[1].body = 'edited';
    const actual = [];
    let offset: number | null = 0;
    do {
      const page = checkReviewCoverage(f.store, f.task, [snapshot], {
        offset,
        verifiedCommentIds: ['other', 'other'],
      });
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(4096);
      expect(page.missingCount).toBe(299);
      actual.push(...page.missing.map(([, , id]) => id));
      offset = page.nextOffset;
    } while (offset !== null);
    expect(actual).toEqual(comments.slice(1).map((c) => c.id));
  } finally {
    f.store.close();
  }
});
