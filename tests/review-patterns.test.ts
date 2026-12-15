import { expect, it } from 'vitest';
import type { ReviewSnapshot } from '../src/core/types.js';
import { buildContext } from '../src/runtime/context.js';
import { fixture } from './helpers.js';

it('shows which criteria returned on different commits without forwarding older review text', async () => {
  const f = await fixture();
  try {
    const { task, store } = f;
    const feedback = (head: string, keys: string[], text: string): ReviewSnapshot => ({
      revision: { ...task.revision!, head },
      status: 'published',
      body: text,
      url: task.ref.url + '#review-' + head,
      comments: keys.map((key) => ({
        id: head + '-' + key,
        body: `${text}\n\n<!-- daddyloop:${task.id}:1:2:comment:${key} -->`,
        url: task.ref.url,
      })),
    });
    const old = feedback('b'.repeat(40), ['ordering', 'ownership'], 'Earlier reproduction');
    const next = feedback('c'.repeat(40), ['ordering'], 'Second reproduction');
    const current = feedback('d'.repeat(40), ['ordering', 'ownership', 'other'], 'Visible example');
    for (const [index, snapshot] of [old, next, next, current].entries())
      store.event(task.id, 'review.published', { reviewId: String(index), snapshot });
    task.feedback = current;
    task.round = 4;
    for (const kind of ['plan', 'fix', 'review'] as const) {
      const job = { ...f.job(kind === 'review' ? 'reviewer' : 'author'), kind };
      const prompt = buildContext(store, task, job);
      expect(prompt).toContain('"ordering":3');
      expect(prompt).toContain('"ownership":2');
      expect(prompt).not.toContain('"other":1');
      expect(prompt).not.toContain('Earlier reproduction');
      expect(prompt).not.toContain('Second reproduction');
      expect(buildContext(store, task, { ...job, generation: job.generation + 1 })).not.toContain(
        '"ordering":3',
      );
    }
    expect(store.activeJobs(task.id)).toHaveLength(0);
  } finally {
    f.store.close();
  }
});

it('does not infer recurrence from a replay, another PR, or an unconfirmed snapshot', async () => {
  const f = await fixture();
  try {
    const { task, store } = f;
    const current: ReviewSnapshot = {
      revision: task.revision!,
      status: 'published',
      body: 'Observed',
      url: task.ref.url,
      comments: [
        {
          id: 'one',
          body: 'Observed',
          marker: `daddyloop:${task.id}:1:2:comment:ordering`,
          url: task.ref.url,
        },
      ],
    };
    task.feedback = current;
    task.round = 3;
    const earlier = { ...current, revision: { ...current.revision, head: 'c'.repeat(40) } };
    for (const snapshot of [
      { ...earlier, url: 'https://demo.local/pull/2' },
      { ...earlier, status: 'draft' },
      {
        ...earlier,
        comments: [{ ...current.comments[0], marker: 'daddyloop:another:1:1:comment:ordering' }],
      },
      current,
    ]) {
      store.event(task.id, 'review.published', { reviewId: 'old', snapshot });
      store.event(task.id, 'review.published', { reviewId: 'current', snapshot: current });
      expect(buildContext(store, task, f.job())).not.toContain('"ordering":2');
    }
    store.event(task.id, 'review.published', { reviewId: 'old', snapshot: earlier });
    store.event(task.id, 'review.published', { reviewId: 'current', snapshot: current });
    expect(buildContext(store, task, f.job())).toContain('"ordering":2');
    task.feedback = { ...current, body: 'Edited after publication' };
    expect(buildContext(store, task, f.job())).not.toContain('"ordering":2');
  } finally {
    f.store.close();
  }
});
