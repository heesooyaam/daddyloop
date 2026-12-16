import { expect, it, vi } from 'vitest';
import { fixture } from './helpers.js';
import { daddyFixture } from './daddy-fixture.js';
import { ticketInput } from './planning-fixture.js';
import { DemoProvider } from '../src/providers/demo.js';
import { TicketWorkflow } from '../src/core/ticket-workflow.js';
import { TicketReader } from '../src/modules/repositories/tickets.js';
import { prRef } from '../src/core/types.js';

const savedHead = 'f'.repeat(40);

it('submits the saved commit when a PR poll overlaps fix finalization', async () => {
  const f = await fixture({ state: 'fixing' });
  try {
    f.store.enqueue(f.task, 'author', 'fix', 'Apply feedback');
    const job = f.store.claim()!;
    const pr = await f.provider.getPR(prRef(f.task));
    let unblock!: (value: typeof pr) => void;
    const read = vi.spyOn(f.provider, 'getPR').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          unblock = resolve;
        }),
    );
    const poll = f.engine.reconcile(f.task.id);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    const save = vi.fn(async () => savedHead);
    const finish = f.engine.completeJob(job, f.result(), save);
    unblock(pr);
    await Promise.all([poll, finish]);
    expect(save).toHaveBeenCalledOnce();
    expect(f.store.getTask(f.task.id)).toMatchObject({
      state: 'awaiting_push',
      pendingAuthorHead: savedHead,
    });
    f.store.saveJob({ ...job, status: 'completed' });
    await f.engine.action(f.task.id, 'pause');
    await f.engine.action(f.task.id, 'resume');
    expect(f.store.getTask(f.task.id).state).toBe('awaiting_push');
    await expect(f.engine.review(f.task.id, true)).rejects.toMatchObject({ code: 'fix_pending' });
    const push = vi.fn(async (_task, head: string) => {
      read.mockResolvedValue({ ...pr, head });
      // Git accepted the push, but the acknowledgement was lost.
      throw new Error('Connection closed');
    });
    await f.engine.submitSavedFix(f.task.id, push);
    await f.engine.submitSavedFix(f.task.id, push);
    expect(push).toHaveBeenCalledExactlyOnceWith(expect.anything(), savedHead);
    expect(f.store.getTask(f.task.id)).toMatchObject({
      state: 'queued',
      revision: { head: savedHead },
    });
    await f.engine.review(f.task.id);
    expect(f.store.getTask(f.task.id).review?.revision.head).toBe(savedHead);
  } finally {
    f.store.close();
  }
});

it('keeps a saved fix visible on PR divergence, including after another poll', async () => {
  const f = await fixture({ state: 'fixing' });
  try {
    const pr = await f.provider.getPR(prRef(f.task));
    vi.spyOn(f.provider, 'getPR').mockResolvedValue({ ...pr, base: 'c'.repeat(40) });
    await f.engine.completeJob(
      { ...f.job('author'), kind: 'fix' },
      f.result(),
      async () => savedHead,
    );
    await f.engine.reconcile(f.task.id);
    const task = f.store.getTask(f.task.id);
    expect(task).toMatchObject({
      state: 'needs_input',
      pendingAuthorHead: savedHead,
      revision: f.task.revision,
    });
    expect(task.reason).toContain(savedHead);
    const push = vi.fn();
    await f.engine.submitSavedFix(task.id, push);
    expect(push).not.toHaveBeenCalled();
  } finally {
    f.store.close();
  }
});

it('recovers the legacy no-change transition and keeps the obsolete native draft separate', async () => {
  const f = await fixture({ state: 'fixing' });
  try {
    const task = f.store.getTask(f.task.id);
    const original = task.revision!;
    const fix = f.store.enqueue(task, 'author', 'fix', 'Fix the finding');
    f.store.saveJob({ ...fix, status: 'completed' });
    f.store.event(task.id, 'author.fixes_saved', { head: savedHead }, fix.id);
    task.generation++;
    f.store.event(task.id, 'task.state', {
      state: 'queued',
      reason: 'Author made no code changes; independent verification of the decisions is next',
      generation: task.generation,
      head: original.head,
    });
    task.state = 'needs_input';
    task.feedback = {
      status: 'published',
      body: '',
      comments: [],
      url: task.ref.url,
      revision: original,
    };
    task.review = await f.provider.createReview(prRef(task), original, 'old-draft');
    f.store.saveTask(task);
    f.engine.recoverLostFixes();
    f.engine.recoverLostFixes();
    expect(f.store.events(task.id).filter((e) => e.type === 'author.fix_recovered')).toHaveLength(
      1,
    );
    const pr = await f.provider.getPR(prRef(task));
    const read = vi.spyOn(f.provider, 'getPR').mockResolvedValue(pr);
    await f.engine.submitSavedFix(task.id, async () => {
      read.mockResolvedValue({ ...pr, head: savedHead });
    });
    expect(f.store.getTask(task.id)).toMatchObject({
      state: 'needs_input',
      revision: { head: savedHead },
      review: task.review,
    });
    await expect(f.engine.review(task.id, true)).rejects.toMatchObject({ code: 'stale_draft' });
    expect((await f.provider.getReview(prRef(task), task.review)).status).toBe('draft');
  } finally {
    f.store.close();
  }
});

it('holds a confirmed fix if the PR moves again before review is queued', async () => {
  const f = await fixture({ state: 'awaiting_push', pendingAuthorHead: savedHead });
  try {
    const pr = f.task.pr!;
    const getPR = vi.spyOn(f.provider, 'getPR').mockResolvedValue(pr);
    await f.engine.submitSavedFix(f.task.id, async () => {
      getPR.mockResolvedValue({ ...pr, head: savedHead });
    });
    getPR.mockResolvedValue({ ...pr, head: 'c'.repeat(40) });
    await f.engine.review(f.task.id);
    const t = f.store.getTask(f.task.id);
    expect(t).toMatchObject({
      state: 'needs_input',
      pendingAuthorHead: savedHead,
      revision: { head: savedHead },
    });
    expect(t.reason).toContain(savedHead);
    expect(f.store.jobs(f.task.id)).toHaveLength(0);
  } finally {
    f.store.close();
  }
});

it('polls for a successfully sent head when the first provider reads lag behind Git', async () => {
  const f = await fixture({ state: 'awaiting_push', pendingAuthorHead: savedHead });
  try {
    const pr = f.task.pr!;
    const remote = vi.spyOn(f.provider, 'getPR').mockResolvedValue(pr);
    const push = vi.fn(async () => {});
    await f.engine.submitSavedFix(f.task.id, push);
    await f.engine.reconcile(f.task.id);
    await f.engine.submitSavedFix(f.task.id, push);
    expect(f.store.getTask(f.task.id).state).toBe('awaiting_push');
    expect(push).toHaveBeenCalledOnce();
    remote.mockResolvedValue({ ...pr, head: savedHead });
    await f.engine.reconcile(f.task.id);
    expect(f.store.getTask(f.task.id)).toMatchObject({
      state: 'queued',
      revision: { head: savedHead },
    });
  } finally {
    f.store.close();
  }
});

it('recovers an earlier unconfirmed push by reading the PR without resending', async () => {
  const f = await fixture({ state: 'needs_input', pendingAuthorHead: savedHead });
  try {
    const task = f.store.getTask(f.task.id);
    task.pendingFix = { revision: task.revision!, attempted: true };
    task.reason = `Submission of saved fix ${savedHead} is unconfirmed; the PR still shows ${task.revision!.head}. Inspect the outcome and resume to retry this exact commit.`;
    f.store.saveTask(task);
    f.engine.recoverLostFixes();
    expect(f.store.getTask(task.id).state).toBe('awaiting_push');
    const remote = vi.spyOn(f.provider, 'getPR').mockResolvedValue(task.pr!);
    const push = vi.fn();
    await f.engine.submitSavedFix(task.id, push);
    remote.mockResolvedValue({ ...task.pr!, head: savedHead });
    await f.engine.submitSavedFix(task.id, push);
    expect(f.store.getTask(task.id).state).toBe('queued');
    expect(push).not.toHaveBeenCalled();
  } finally {
    f.store.close();
  }
});

it('retains a worker message through push confirmation and delivers it once on the published revision', async () => {
  const f = await fixture({ state: 'awaiting_push', pendingAuthorHead: savedHead });
  try {
    const original = f.task.pr!;
    const native = vi.spyOn(f.provider, 'getPR').mockResolvedValue(original);
    await f.engine.chat(f.task.id, 'author', 'Check the empty state too', 'command-one');
    await f.engine.chat(f.task.id, 'author', 'Check the empty state too', 'command-one');
    expect(f.store.messages(f.task.id)).toHaveLength(1);
    await f.engine.deliverWorkerInstruction(f.task.id);
    expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
    await f.engine.submitSavedFix(f.task.id, async () => {
      native.mockResolvedValue({ ...original, head: savedHead });
    });
    await f.engine.review(f.task.id);
    const review = f.store.claim()!;
    await f.engine.completeJob(review, f.result({ checkedHead: savedHead }));
    f.store.saveJob({ ...review, status: 'completed' });
    await f.engine.publish(f.task.id);
    await Promise.all([
      f.engine.deliverWorkerInstruction(f.task.id),
      f.engine.deliverWorkerInstruction(f.task.id),
    ]);
    const job = f.store.claim()!;
    expect(job).toMatchObject({
      kind: 'chat',
      input: 'Check the empty state too',
      generation: f.store.getTask(f.task.id).generation,
    });
    await f.engine.completeJob(job, f.result({ checkedHead: savedHead }));
    f.store.saveJob({ ...job, status: 'completed' });
    await f.engine.deliverWorkerInstruction(f.task.id);
    expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
  } finally {
    f.store.close();
  }
});

it.each([
  [false, 'none'],
  [false, 'clean'],
  [true, 'none'],
  [true, 'clean'],
  [true, 'confirmed fix after lost response'],
])(
  'reviews the successor of a submitted ticket after pause (restart=%s, prior review=%s)',
  async (restart, priorReview) => {
    let f = daddyFixture(true);
    try {
      let provider = new DemoProvider(f.store);
      const input = ticketInput();
      const group = f.daddy.create({ workspaceId: f.workspace.id });
      const ticket = await f.engine.createTicket({ ...input, repoPath: f.dir, groupId: group.id });
      const { id } = ticket;
      await f.engine.implement(id);
      vi.spyOn(f.checkouts, 'prepare').mockResolvedValue(f.dir);
      await f.worker.tick();
      await f.worker.waitForGroup(group.id);
      const implemented = f.store.getTask(id);
      expect(implemented.state).toBe('ready_for_review');
      const implementation = implemented.pendingAuthorHead!;
      const ref = {
        ...input.ref,
        kind: undefined,
        number: 73,
        url: 'https://github.com/test/repo/pull/73',
      };
      const initial = {
        ...(await provider.getPR(ref)),
        branch: implemented.ticketRepository!.branch,
        head: implementation,
        draft: false,
      };
      f.store.setSetting('demo-pr:73', initial);
      const reader = new TicketReader(
        async (url, options) => {
          if (String(url).endsWith('/user')) return Response.json({ id: 7 });
          if (options?.method === 'POST')
            return Response.json({ number: ref.number, html_url: ref.url });
          throw Error('Unexpected request');
        },
        () => '',
        () => 'fixture-token',
      );
      vi.spyOn(f.checkouts, 'pushTicket').mockResolvedValue(undefined);
      await new TicketWorkflow(f.engine, f.checkouts, reader).submit(id);
      let previouslySubmitted = implementation;
      if (priorReview !== 'none') {
        const lostPushResponse = priorReview === 'confirmed fix after lost response';
        await f.engine.review(id);
        if (lostPushResponse) {
          const [review] = f.store.activeJobs(id);
          f.agentRuntime.run.mockImplementationOnce(async ({ task, job }) => {
            await f.engine.broker.call(job, 'add_comment', {
              key: 'queue',
              body: 'Check the final consumer',
            });
            return { status: 'completed', summary: 'Reviewed', checkedHead: task.revision!.head };
          });
          expect(review.kind).toBe('review');
        }
        await f.worker.tick();
        await f.worker.waitForGroup(group.id);
        await f.engine.publish(id);
        if (lostPushResponse) {
          const save = vi.spyOn(f.checkouts, 'commitFix').mockResolvedValue(savedHead);
          await f.worker.tick();
          await f.worker.waitForGroup(group.id);
          expect(save).toHaveBeenCalledOnce();
          const send = vi.fn(async () => {
            f.store.setSetting('demo-pr:73', { ...initial, head: savedHead });
            throw new Error('Lost response after push');
          });
          await f.engine.submitSavedFix(id, send);
          expect(send).toHaveBeenCalledOnce();
          previouslySubmitted = savedHead;
          await f.engine.review(id);
          f.agentRuntime.run.mockImplementationOnce(async ({ task }) => ({
            status: 'completed',
            summary: 'Verified the queue',
            checkedHead: task.revision!.head,
            verifiedCommentIds: task.feedback!.comments.map((comment) => comment.id),
          }));
          await f.worker.tick();
          await f.worker.waitForGroup(group.id);
          await f.engine.publish(id);
        }
        expect(f.store.getTask(id).state).toBe('complete');
      }
      await provider.advance(ref);
      const newerHead = (await provider.getPR(ref)).head;
      await f.engine.review(id, true);
      expect(f.store.getTask(id)).toMatchObject({
        state: 'reviewing',
        revision: { head: newerHead },
        pendingAuthorHead: previouslySubmitted,
      });
      expect(f.store.getTask(id).pendingFix).toBeUndefined();
      await f.engine.action(id, 'pause');
      if (restart) {
        const dir = f.dir;
        await f.close(true);
        f = daddyFixture(true, 1, dir);
        provider = new DemoProvider(f.store);
        f.engine.recoverInterruptedJobs();
        vi.spyOn(f.checkouts, 'prepare').mockResolvedValue(f.dir);
      }
      const push = vi
        .spyOn(f.checkouts, 'pushSavedFix')
        .mockRejectedValue(new Error('Non-fast-forward'));
      f.worker.autoSubmit = (taskId) => f.tickets.pushFixes(taskId);
      f.agentRuntime.run.mockClear();
      await f.engine.action(id, 'resume');
      await f.worker.tick();
      await f.worker.waitForGroup(group.id);
      expect(push).not.toHaveBeenCalled();
      await f.engine.review(id, true);
      await f.worker.tick();
      await f.worker.waitForGroup(group.id);
      expect(f.agentRuntime.run).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          job: expect.objectContaining({ kind: 'review' }),
          task: expect.objectContaining({ revision: expect.objectContaining({ head: newerHead }) }),
        }),
      );
      await f.engine.publish(id);
      expect(f.store.getTask(id)).toMatchObject({
        state: 'complete',
        revision: { head: newerHead },
      });
      expect(push).not.toHaveBeenCalled();
      expect((await provider.getPR(ref)).head).toBe(newerHead);
    } finally {
      await f.close();
    }
  },
);
