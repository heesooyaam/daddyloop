import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { dynamicTools } from '../src/core/broker.js';
import { Engine } from '../src/core/engine.js';
import { checkReviewCoverage, coverageTool } from '../src/core/review-coverage.js';
import { InstructionPresets } from '../src/core/instruction-presets.js';
import { Store } from '../src/core/store.js';
import {
  publishedReviewTool,
  readPublishedReview,
  reviewDecisionTool,
} from '../src/core/review-decisions.js';
import { codexInputLimit, executionInstructions, taskSession } from '../src/runtime/agent.js';
import { prRef, type Decision, type Job, type Task } from '../src/core/types.js';
import { CodexRuntime } from '../src/modules/agents/codex/runtime.js';
import { buildContext } from '../src/runtime/context.js';
import { DemoProvider } from '../src/providers/demo.js';
import { fixture } from './helpers.js';
import { daddyFixture } from './daddy-fixture.js';
import { dequeueThroughBoundary } from './fixtures/restart-order.js';

const repeatPassingCases = 'rerun affected previously passing cases';
const verifyPassingCase = 'Independently rerun a key previously passing case';

it.each([
  { pilot: false, interrupted: false },
  { pilot: true, interrupted: false },
  { pilot: true, interrupted: true },
])(
  'delivers FIFO correction evidence with pilot=$pilot and interrupted=$interrupted',
  async ({ pilot, interrupted }) => {
    const dir = mkdtempSync(join(tmpdir(), 'daddyloop-correction-report-'));
    const path = join(dir, 'state.sqlite');
    let store = new Store(path);
    try {
      const instructions = readFileSync(
        new URL('../docs/instructions/en.md', import.meta.url),
        'utf8',
      );
      const pilotPrompt = instructions
        .split('\n')
        .find((line) => line.startsWith('> If a correction concerns'))!
        .slice(2);
      const preset = new InstructionPresets(store).save({
        name: 'Operation order pilot',
        instructions: { daddy: {}, worker: { prompt: pilotPrompt } },
      });
      const workerPrompt = 'Run the usual regression checks.';
      const reviewerPrompt = 'Verify the full contract independently.';
      const groupId = 'order-pilot-session';
      const f = await fixture({ groupId }, store);
      store.saveGroup({
        id: groupId,
        rootTaskId: f.task.id,
        title: 'FIFO corrections',
        requirements: '',
        daddy: { engine: 'codex' },
        generation: 1,
        createdAt: f.task.createdAt,
        updatedAt: f.task.createdAt,
        instructions: {
          daddy: { prompt: reviewerPrompt },
          worker: { prompt: workerPrompt },
          presets: pilot ? [{ preset, enabled: true, omit: [] }] : [],
        },
      });
      const session = (task: Task, job: Job) =>
        taskSession({
          task,
          job,
          cwd: dir,
          prompt: buildContext(store, task, job),
          signal: new AbortController().signal,
          onSession: vi.fn(),
          onEvent: vi.fn(),
          onTool: vi.fn(),
        });
      await f.engine.review(f.task.id);
      const review = store.claim()!;
      const finding = (await f.engine.broker.call(review, 'add_comment', {
        key: 'retry-order',
        body: 'Preserve FIFO after reopening the queue.',
      })) as { id: string };
      await f.engine.completeJob(review, f.result());
      store.saveJob({ ...review, status: 'completed' });
      await f.engine.publish(f.task.id);
      const fix = store.claim()!;
      expect(fix.kind).toBe('fix');
      const fixSession = session(store.getTask(f.task.id), fix);
      expect(fixSession.prompt).toContain('Preserve FIFO after reopening the queue.');
      expect(fixSession.instructions).toContain(workerPrompt);
      expect(fixSession.instructions).not.toContain(reviewerPrompt);
      expect.soft(fixSession.instructions).toContain(repeatPassingCases);
      expect.soft(fixSession.instructions).toContain('Start summary with the per-case comparison');
      expect.soft(fixSession.instructions).toContain('Leave unavailable comparisons unverified');
      expect.soft(fixSession.instructions).toContain('Compare the observable result of each case');
      expect
        .soft(fixSession.instructions)
        .toContain('Distinguish repaired failures, preserved successes and newly failing cases');
      expect
        .soft(fixSession.instructions)
        .toContain('Resolve regressions in still-required behavior before handoff');
      const twoRuns = 'Run it continuously and repeat it with a save and resume';
      expect(pilotPrompt).toContain(twoRuns);
      const hasPilotCheck = fixSession.instructions.includes(twoRuns);
      expect(hasPilotCheck).toBe(pilot);
      const evidence = [`${finding.id} — FIFO after reopening SQLite`];
      const command = 'Command: npm test -- tests/restart-order-pilot.test.ts';
      const boundary = 'Resume point: reopen SQLite after A, with B requeued and C waiting';
      if (hasPilotCheck) {
        expect(fixSession.instructions).toContain(pilotPrompt);
        const continuous = await dequeueThroughBoundary(false, false);
        const resumed = await dequeueThroughBoundary(true, false);
        evidence.push(
          command,
          boundary,
          'Expected: A, B, C',
          `Continuous: ${continuous.join(', ')}`,
          `Resumed: ${resumed.join(', ')}`,
        );
      }
      const savedHead = 'f'.repeat(40);
      const cases = await Promise.all(
        [true, false].map(async (restart) => ({
          label: restart ? 'FIFO after reopening' : 'FIFO without reopening',
          before: (await dequeueThroughBoundary(restart, restart)).join('/'),
          attempted: (
            await dequeueThroughBoundary(restart, restart ? false : 'without restart')
          ).join('/'),
          after: (await dequeueThroughBoundary(restart, false)).join('/'),
        })),
      );
      const expected = 'A/B/C';
      expect(cases.map(({ before }) => before)).toEqual(['A/C/B', expected]);
      expect(cases.map(({ attempted }) => attempted)).toEqual([expected, 'A/C/B']);
      expect(cases.map(({ after }) => after)).toEqual([expected, expected]);
      const comparison = cases
        .map(
          ({ label, before, attempted, after }) =>
            `${label}, same queue A/B/C: ${before} → ${attempted} → ${after} (${
              before !== expected ? 'fixed' : 'new failure in first attempt, then restored'
            })`,
        )
        .join('\n');
      const details = evidence.join('\n');
      const summary = `${comparison}\n${details}\n${'More check details. '.repeat(130)}`;
      const result = f.result({ summary });
      if (interrupted) {
        store.db.exec(`
          CREATE TEMP TRIGGER stop_fix_save BEFORE INSERT ON events
          WHEN NEW.type = 'author.fixes_saved'
          BEGIN SELECT RAISE(ABORT, 'Stopped before COMMIT'); END;
        `);
        await expect(f.engine.completeJob(fix, result, async () => savedHead)).rejects.toThrow(
          'Stopped before COMMIT',
        );
        store.db.exec('DROP TRIGGER stop_fix_save');
        expect(store.messageById(f.task.id, fix.id)).toBeUndefined();
        expect(store.getTask(f.task.id).pendingAuthorHead).toBeUndefined();
        expect(store.events(f.task.id)).not.toContainEqual(
          expect.objectContaining({ type: 'author.fixes_saved', runId: fix.id }),
        );
        const providerRead = new Error('Stopped before reading the PR');
        vi.spyOn(f.provider, 'getPR').mockRejectedValueOnce(providerRead);
        await expect(f.engine.completeJob(fix, result, async () => savedHead)).rejects.toBe(
          providerRead,
        );
        expect(store.events(f.task.id)).toContainEqual(
          expect.objectContaining({ type: 'author.fixes_saved', runId: fix.id }),
        );
      } else {
        await f.engine.completeJob(fix, result, async () => savedHead);
        store.saveJob({ ...fix, status: 'completed' });
      }
      store.message(f.task.id, 'author', 'agent', 'Unrelated worker chat');

      store.close();
      store = new Store(path);
      if (!pilot) {
        // A pre-upgrade save can recover the publication from its native review ID.
        store.db
          .prepare(
            "UPDATE events SET data=json_remove(data,'$.feedbackHead','$.feedbackFingerprint') WHERE task_id=? AND run_id=? AND type='author.fixes_saved'",
          )
          .run(f.task.id, fix.id);
      }
      const provider = new DemoProvider(store);
      const engine = new Engine(store, () => provider);
      if (interrupted) {
        engine.recoverInterruptedJobs();
        expect(store.getTask(f.task.id)).toMatchObject({
          state: 'awaiting_push',
          pendingAuthorHead: savedHead,
        });
      }
      await expect(engine.review(f.task.id, true)).rejects.toMatchObject({ code: 'fix_pending' });
      const pr = await provider.getPR(prRef(f.task));
      await engine.submitSavedFix(f.task.id, async () => {
        store.setSetting(`demo-pr:${f.task.ref.number}`, { ...pr, head: savedHead });
      });
      await engine.review(f.task.id);
      const task = store.getTask(f.task.id);
      const next = store.claim()!;
      expect(next.kind).toBe('review');
      expect(task.review?.revision.head).toBe(savedHead);
      const reviewer = session(task, next);
      expect(reviewer.readOnly).toBe(true);
      expect(reviewer.instructions).toContain(reviewerPrompt);
      expect(reviewer.instructions).not.toContain(workerPrompt);
      expect(reviewer.instructions).not.toContain(twoRuns);
      const context = reviewer.prompt;
      expect(context).not.toContain(twoRuns);
      expect.soft(context).toContain(verifyPassingCase);
      expect(context).toContain(`"correctionReport": ${JSON.stringify(summary.slice(0, 2400))}`);
      if (pilot) {
        expect(details.split('\n')).toEqual([
          `${finding.id} — FIFO after reopening SQLite`,
          command,
          boundary,
          'Expected: A, B, C',
          'Continuous: A, B, C',
          'Resumed: A, B, C',
        ]);
      }
      expect(context).not.toContain('Unrelated worker chat');
      const unmatched = buildContext(
        store,
        { ...task, revision: { ...task.revision!, head: pr.base } },
        next,
      );
      expect(unmatched).not.toContain('"correctionReport"');
      expect.soft(unmatched).toContain(verifyPassingCase);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it.each([3, 2968])('prepares a Codex review with %i recorded decisions', async (count) => {
  const f = await fixture();
  const dir = mkdtempSync(join(tmpdir(), 'daddyloop-review-context-'));
  try {
    const task = f.task;
    const head = task.revision!.head;
    const oldHead = 'b'.repeat(40);
    const commentId = 'published-1';
    task.feedback = {
      status: 'published',
      comments: [{ id: commentId, body: 'Published finding', url: '' }],
      revision: task.revision!,
      body: '',
      url: '',
    };
    const markdown =
      'Keep the pinned revision.\n\n```ts\ncheck(head);\n```\n[Details](https://demo.local/example)';
    f.store.transaction(() => {
      for (let i = 0; i < count - 2; i++) {
        f.store.decision(
          { ...task, revision: { ...task.revision!, head: oldHead } },
          {
            commentId,
            outcome: 'verified',
            reason: `Earlier round ${i}. ${'Synthetic review evidence. '.repeat(6)}`,
          },
        );
      }
    });
    const current = f.store.decision(task, { commentId, outcome: 'deferred', reason: markdown });
    f.store.decision(task, {
      commentId: 'draft-1',
      outcome: 'disputed',
      reason: 'Private draft rationale',
    });
    if (count > 3) task.reviewerThreadId = 'thread-fixture';
    const job = f.job();
    const trace = join(dir, 'requests.jsonl');
    const runtime = new CodexRuntime({
      executable: process.execPath,
      args: [resolve('tests/fixtures/fake-codex.mjs'), 'input-limit', trace],
      timeoutMs: 5000,
    });
    try {
      const result = await runtime.run({
        task,
        job,
        cwd: dir,
        prompt: buildContext(f.store, task, job),
        signal: new AbortController().signal,
        onEvent: () => {},
        onSession: () => {},
        onTool: async (name, args) => f.engine.broker.call(job, name, args),
      });
      expect(result.status).toBe('completed');
    } finally {
      const request = readFileSync(trace, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .find((packet) => packet.method === 'turn/start');
      const prompt = request.params.input[0].text as string;
      process.stdout.write(
        `${count} decisions: ${prompt.length} characters in turn/start input text\n`,
      );
      expect(prompt).toContain(JSON.stringify(current.reason));
      expect(prompt).toContain(current.id);
      expect(prompt).toContain(head);
    }
    expect(f.store.decisions(task.id)).toHaveLength(count);
  } finally {
    f.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps whole decisions, limits distinct entries and pages history within the job scope', async () => {
  const f = await fixture();
  try {
    const task = f.task;
    const revision = task.revision!;
    const published = { id: 'published-1', body: 'Published finding', url: '' };
    task.feedback = { status: 'published', comments: [published], revision, body: '', url: '' };
    const oldTask = { ...task, revision: { ...revision, head: 'b'.repeat(40) } };
    const historical = f.store.decision(oldTask, {
      commentId: published.id,
      outcome: 'verified',
      reason: 'Verified on the previous head',
    });
    const current = f.store.decision(task, {
      commentId: published.id,
      outcome: 'verified',
      reason: 'Verified on the pinned head',
    });
    for (let i = 0; i < 30; i++) {
      f.store.decision(task, {
        commentId: `draft-${i}`,
        outcome: 'deferred',
        reason: 'Private draft rationale. '.repeat(200),
      });
    }
    const large = f.store.decision(task, {
      commentId: 'draft-large',
      outcome: 'disputed',
      reason: '\u0000'.repeat(60_000),
    });
    f.store.decision(
      { ...task, id: 'other-task' },
      {
        commentId: published.id,
        outcome: 'verified',
        reason: 'Unrelated task',
      },
    );
    f.store.saveTask(task);

    const reviewer = f.job();
    const author = f.job('author');
    const reviewerPrompt = buildContext(f.store, task, reviewer);
    const inlineDecisions = reviewerPrompt.match(/^  "decisions": (\[\n[\s\S]*?^  \]),$/m);
    expect(inlineDecisions?.[1]).toBeDefined();
    expect(inlineDecisions![1].length).toBeLessThanOrEqual(64 * 1024);
    expect(reviewerPrompt.length).toBeLessThanOrEqual(codexInputLimit);
    expect(reviewerPrompt).toContain('"moreDecisions": true');
    expect(reviewerPrompt).toContain(current.id);
    expect(reviewerPrompt).toContain(historical.id);
    expect(reviewerPrompt).not.toContain(large.id);
    const authorPrompt = buildContext(f.store, task, author);
    expect(authorPrompt).toContain(current.id);
    expect(authorPrompt).toContain(historical.id);
    expect(authorPrompt).not.toContain('Private draft rationale');

    const history = (query: Record<string, string>) =>
      f.engine.broker.readDecisions(reviewer, task, query);
    expect(await history({ commentId: published.id, head: oldTask.revision.head })).toEqual({
      decisions: [historical],
      nextBefore: null,
    });
    const filter = { commentId: large.commentId!, head: revision.head };
    let reason = '';
    let before: string | null = null;
    do {
      const page = await history(before ? { ...filter, before } : filter);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(4096);
      expect(page.reasonOffset).toBe(reason.length);
      expect(page.decisions).toMatchObject([{ id: large.id, ...filter }]);
      reason += page.decisions[0].reason;
      before = page.nextBefore;
    } while (before);
    expect(reason).toBe(large.reason);
    const first = await history({ head: revision.head });
    expect(first).toMatchObject({
      decisions: [{ id: large.id }],
      nextBefore: expect.any(String),
      reasonOffset: 0,
    });
    expect(f.engine.broker.readDecisions(author, task, { before: first.nextBefore! })).toEqual({
      decisions: [],
      nextBefore: null,
    });
    const older = await history({ head: revision.head, before: large.id });
    expect(older).toMatchObject({
      decisions: [{ commentId: 'draft-29' }],
      nextBefore: expect.any(String),
      reasonOffset: 0,
    });
    expect(f.engine.broker.readDecisions(author, task, {})).toEqual({
      decisions: [current, historical],
      nextBefore: null,
    });
  } finally {
    f.store.close();
  }
});

it.each(['review', 'verify_merge'] as const)(
  'reads an omitted decision through Codex in %s',
  async (kind) => {
    const f = await fixture();
    const dir = mkdtempSync(join(tmpdir(), 'daddyloop-review-read-'));
    try {
      const task = f.task;
      const job = { ...f.job(), kind };
      const oldHead = 'c'.repeat(40);
      const archived = f.store.decision(
        { ...task, revision: { ...task.revision!, head: oldHead } },
        {
          commentId: 'finding',
          outcome: 'verified',
          reason: '[Artifact](https://example.invalid)',
        },
      );
      if (kind === 'review') task.reviewerThreadId = 'thread-fixture';
      else {
        task.feedback = {
          status: 'published',
          comments: [{ id: 'finding', body: 'Published artifact check', url: '' }],
          revision: task.revision!,
          body: '',
          url: '',
        };
        f.store.decision(
          { ...task, revision: { ...task.revision!, head: 'd'.repeat(40) } },
          { commentId: 'finding', outcome: 'verified', reason: 'Verified a later revision' },
        );
      }
      f.store.saveTask(task);
      const trace = join(dir, 'requests.jsonl');
      const query = { commentId: archived.commentId, head: oldHead };
      const runtime = new CodexRuntime({
        executable: process.execPath,
        args: [
          resolve('tests/fixtures/fake-codex.mjs'),
          'review-history',
          trace,
          JSON.stringify(query),
        ],
        timeoutMs: 5000,
      });
      const prompt = buildContext(f.store, task, job);
      expect(prompt).not.toContain(archived.reason);
      const result = await runtime.run({
        task,
        job,
        cwd: dir,
        prompt,
        tools: kind === 'review' ? [...dynamicTools, reviewDecisionTool] : [reviewDecisionTool],
        signal: new AbortController().signal,
        onEvent: () => {},
        onSession: () => {},
        onTool: async (name, args) => {
          expect(name).toBe(reviewDecisionTool.name);
          expect(args).toEqual(query);
          return f.engine.broker.readDecisions(job, task, args);
        },
      });
      expect(JSON.parse(result.summary)).toEqual({ decisions: [archived], nextBefore: null });
      const packets = readFileSync(trace, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const start = packets.find(
        (packet) =>
          packet.method.startsWith('thread/') &&
          ['thread/start', 'thread/resume'].includes(packet.method),
      );
      expect(start.params.config.mcp_servers.daddyloop_history.url).toMatch(
        /^http:\/\/127\.0\.0\.1:/,
      );
      if (kind === 'review') {
        expect(start.method).toBe('thread/resume');
        expect(start.params.dynamicTools).toBeUndefined();
        const handle = await f.engine.broker.ensureReview(task);
        f.store.saveTask(task);
        expect(await f.engine.broker.call(job, 'read_review', {})).toEqual(
          await f.provider.getReview(task.ref, handle!),
        );
      } else {
        expect(start.method).toBe('thread/start');
        expect(start.params.dynamicTools).toEqual([]);
        await expect(f.engine.broker.call(job, 'add_comment', {})).rejects.toMatchObject({
          code: 'role_forbidden',
        });
        await expect(f.engine.broker.call(job, 'set_summary', {})).rejects.toMatchObject({
          code: 'role_forbidden',
        });
        await expect(f.engine.broker.call(job, 'publish', {})).rejects.toMatchObject({
          code: 'role_forbidden',
        });
        f.store.saveTask({ ...task, revision: { ...task.revision!, head: oldHead } });
        expect(() => f.engine.broker.readDecisions(job, task, query)).toThrow(
          /pinned decision history/,
        );
      }
    } finally {
      f.store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it('budgets decisions against the complete text received by turn/start', async () => {
  const f = await fixture();
  const dir = mkdtempSync(join(tmpdir(), 'daddyloop-review-input-limit-'));
  try {
    const task = f.task;
    const job = f.job();
    task.feedback = {
      status: 'published',
      comments: Array.from({ length: 17 }, (_, index) => ({
        id: String(index),
        url: '',
        body: 'a'.repeat(60_000),
      })),
      revision: task.revision!,
      body: '',
      url: '',
    };
    const additions = ['The full worker-supplied instruction is part of the budget.'];
    const baseline = buildContext(f.store, task, job, additions);
    job.input += 'b'.repeat(codexInputLimit - baseline.length - 1024);
    const mandatory = buildContext(f.store, task, job, additions);
    const omitted = f.store.decision(task, {
      outcome: 'accepted',
      reason: 'c'.repeat(60_000),
    });
    const kept = f.store.decision(task, {
      outcome: 'deferred',
      reason: 'Keep [link](https://example.invalid)',
    });
    const prompt = buildContext(f.store, task, job, additions);
    expect(prompt).toContain(kept.reason);
    expect(prompt).not.toContain(omitted.id);
    expect(prompt).toContain(job.input);
    expect(prompt.endsWith(additions[0])).toBe(true);
    const runtime = new CodexRuntime({
      executable: process.execPath,
      args: [resolve('tests/fixtures/fake-codex.mjs'), 'input-limit'],
      timeoutMs: 5000,
    });
    expect(
      await runtime.run({
        task,
        job,
        cwd: dir,
        prompt,
        signal: new AbortController().signal,
        onEvent: () => {},
        onSession: () => {},
        onTool: async () => ({}),
      }),
    ).toMatchObject({ status: 'completed' });
    expect(f.engine.broker.readDecisions(job, task, {})).toEqual({
      decisions: [kept],
      nextBefore: kept.id,
    });
    process.stdout.write(
      `Near-limit turn/start: ${mandatory.length} required; ${prompt.length} with decisions\n`,
    );
  } finally {
    f.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('parses only the SQLite page during a complete filtered walk', async () => {
  const f = await fixture();
  try {
    const task = f.task;
    const head = task.revision!.head;
    const commentId = 'published-1';
    task.feedback = {
      status: 'published',
      comments: [{ id: commentId, body: '', url: '' }],
      revision: task.revision!,
      body: '',
      url: '',
    };
    f.store.saveTask(task);
    const expected: Decision[] = [];
    f.store.transaction(() => {
      for (let i = 0; i < 2968; i++) {
        expected.push(
          f.store.decision(task, {
            commentId,
            outcome: 'verified',
            reason: `Round ${i}\n\n~~~ts\ncheck();\n~~~\n[Artifact](https://example.invalid)`,
          }),
        );
      }
      f.store.decision(task, { commentId: 'draft', outcome: 'deferred', reason: 'Private draft' });
      f.store.decision(
        { ...task, id: 'other-task' },
        { commentId, outcome: 'verified', reason: 'Other task' },
      );
    });
    const author = f.job('author');
    const parse = vi.spyOn(JSON, 'parse');
    const seen: Decision[] = [];
    let before: string | undefined;
    try {
      do {
        const page = f.engine.broker.readDecisions(author, task, { commentId, head, before });
        expect(page.decisions.length).toBeLessThanOrEqual(10);
        seen.push(...page.decisions);
        before = page.nextBefore ?? undefined;
      } while (before);
      const parsedRows = parse.mock.calls.filter(([data]) => data.includes('"outcome":"verified"'));
      expect(parsedRows).toHaveLength(expected.length);
    } finally {
      parse.mockRestore();
    }
    expect(seen).toEqual(expected.toReversed());
    const privatePage = f.engine.broker.readDecisions(author, task, { head });
    expect(privatePage.decisions).toEqual(expected.slice(-10).reverse());
    const foreignId = f.store.decisions('other-task')[0].id;
    expect(f.engine.broker.readDecisions(author, task, { before: foreignId })).toEqual({
      decisions: [],
      nextBefore: null,
    });
  } finally {
    f.store.close();
  }
});

it('follows a single cursor through a mixed page of Markdown decisions', async () => {
  const f = await fixture();
  try {
    const task = f.task;
    const job = f.job();
    const commentId = 'published-1';
    const head = task.revision!.head;
    const expected = Array.from({ length: 10 }, (_, index) =>
      f.store.decision(task, {
        commentId,
        outcome: 'verified',
        reason: [
          `Decision ${index}`,
          '~~~md',
          '🧩 "\\" café\u0000'.repeat(index % 2 === 0 ? 150 : 700),
          `CONTROL_MARKER_${index}`,
          '~~~',
          '[Example](https://example.invalid)',
        ].join('\r\n'),
      }),
    ).reverse();

    const received = new Map<string, Decision>();
    let before: string | undefined;
    let pages = 0;
    do {
      expect(++pages).toBeLessThan(50);
      const page = f.engine.broker.readDecisions(job, task, { commentId, head, before });
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(4096);
      for (const decision of page.decisions) {
        const prior = received.get(decision.id)?.reason ?? '';
        expect(page.reasonOffset ?? 0).toBe(prior.length);
        received.set(decision.id, { ...decision, reason: prior + decision.reason });
      }
      before = page.nextBefore ?? undefined;
    } while (before);
    expect([...received.values()]).toEqual(expected);
  } finally {
    f.store.close();
  }
});

it('walks past a saved decision whose comment ID alone exceeds the page budget', async () => {
  const f = await fixture();
  try {
    const task = f.task;
    const job = f.job();
    await f.engine.broker.ensureReview(task);
    f.store.saveTask(task);
    const commentId = 'x'.repeat(4096);
    const expected = [];
    for (const id of ['oldest', commentId, 'newest']) {
      expected.push(
        await f.engine.broker.call(job, 'record_decision', {
          commentId: id,
          outcome: 'verified',
          reason: 'Exact Markdown: [evidence](https://example.invalid)',
        }),
      );
    }

    const received = [];
    let record = '';
    let before: string | undefined;
    let pages = 0;
    do {
      expect(++pages).toBeLessThan(10);
      const page = f.engine.broker.readDecisions(job, task, { before });
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(4096);
      received.push(...page.decisions);
      if (page.recordFragment) {
        const { id, offset, json, complete } = page.recordFragment;
        expect(offset).toBe(record.length);
        record += json;
        if (complete) {
          const decision = JSON.parse(record) as Decision;
          expect(decision.id).toBe(id);
          received.push(decision);
          record = '';
        }
      }
      before = page.nextBefore ?? undefined;
    } while (before);
    expect(record).toBe('');
    expect(received).toEqual(expected.toReversed());
  } finally {
    f.store.close();
  }
});

it.each([10, 3772, 4096])(
  'reads a long reason with a %i-character comment ID in at most 20 pages',
  async (idLength) => {
    const f = await fixture();
    try {
      const task = f.task;
      const job = f.job();
      await f.engine.broker.ensureReview(task);
      f.store.saveTask(task);
      const expected = await f.engine.broker.call(job, 'record_decision', {
        commentId: 'x'.repeat(idLength),
        outcome: 'verified',
        reason: 'a'.repeat(60_000),
      });

      let before: string | undefined;
      let pages = 0;
      let recordJson = '';
      let decision: Decision | undefined;
      let reason = '';
      do {
        expect(++pages).toBeLessThanOrEqual(20);
        const page = f.engine.broker.readDecisions(job, task, { before });
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(4096);
        if (page.recordFragment) {
          const { offset, json, complete } = page.recordFragment;
          expect(offset).toBe(recordJson.length);
          recordJson += json;
          if (complete) decision = JSON.parse(recordJson) as Decision;
        } else {
          expect(page.decisions).toHaveLength(1);
          expect(page.reasonOffset).toBe(reason.length);
          reason += page.decisions[0].reason;
          decision = { ...page.decisions[0], reason };
        }
        before = page.nextBefore ?? undefined;
      } while (before);
      expect(decision).toEqual(expected);
    } finally {
      f.store.close();
    }
  },
);

it.each([false, true])(
  'keeps a waiting draft ahead of newer work across two base updates (started: %s)',
  async (started) => {
    const f = await fixture();
    const { id, ref } = f.task;
    try {
      f.store.saveTask({ ...f.task, ref: { ...ref, provider: 'github' } });
      f.store.setSetting('demo-pr:1', { ...(await f.provider.getPR(ref)), draft: false });
      await f.engine.review(id);
      const task = f.store.getTask(id);
      const initial = f.store.claim()!;
      const review = task.review!;
      f.store.setSetting('demo-review:' + review.id, {
        ...(await f.provider.getReview(ref, review)),
        body: `Review in progress.\n\n<!-- ${review.marker} -->`,
      });
      if (started) f.store.event(id, 'runtime.execution', {}, initial.id);
      const newer = await f.engine.create({
        ref: { ...ref, number: 2, url: 'https://demo.local/pull/2' },
        repoPath: '/tmp',
        requirements: 'Review another change',
      });
      await f.engine.review(newer.id);
      for (const base of ['c'.repeat(40), 'd'.repeat(40)]) {
        f.store.setSetting('demo-pr:1', { ...task.pr, base, start: base });
        await f.engine.reconcile(id);
      }
      const [replacement] = f.store.activeJobs(id);
      expect(replacement.id).not.toBe(initial.id);
      expect(replacement.generation).toBe(task.generation + 2);
      expect(f.store.claim()?.taskId).toBe(started ? newer.id : id);
    } finally {
      f.store.close();
    }
  },
);

it.each(['correction', 'waiting for CI', 'partial', 'first review', 'draft work'])(
  'checks the current revision when a base change moves the draft: %s',
  async (scenario) => {
    const f = await fixture();
    const { id, ref } = f.task;
    try {
      f.store.saveTask({ ...f.task, ref: { ...ref, provider: 'github' } });
      f.store.setSetting('demo-pr:1', { ...(await f.provider.getPR(ref)), draft: false });
      await f.engine.review(id);
      if (scenario !== 'first review') {
        const job = f.store.claim()!;
        await f.engine.broker.call(job, 'add_comment', { key: 'setting', body: 'Check reset' });
        await f.engine.completeJob(job, f.result());
        f.store.saveJob({ ...job, status: 'completed' });
        await f.engine.publish(id);
        if (scenario === 'partial')
          f.store.event(id, 'review.findings_published', { reviewId: 'partial' });
        await f.provider.advance(ref);
        await f.run();
        await f.engine.review(id);
      }
      const task = f.store.getTask(id);
      const handle = { ...task.review!, authorId: 'reviewer' };
      f.store.saveTask({ ...task, review: handle });
      f.store.setSetting('demo-review:' + handle.id, {
        ...(await f.provider.getReview(ref, handle)),
        authorId: handle.authorId,
        body: `Review in progress.\n\n<!-- ${handle.marker} -->`,
      });
      if (scenario === 'draft work') {
        Object.assign(f.provider, { targetAdvanced: async () => true });
        await f.engine.broker.call(f.store.claim()!, 'set_summary', { body: 'In progress' });
      }
      const pr = { ...task.pr!, base: 'c'.repeat(40), start: 'c'.repeat(40) };
      const pending = scenario === 'waiting for CI';
      f.store.setSetting('demo-pr:1', { ...pr, checks: pending ? 'pending' : 'passing' });
      await f.engine.reconcile(id);
      if (pending) {
        expect(f.store.activeJobs(id)).toHaveLength(0);
        f.store.setSetting('demo-pr:1', { ...pr, checks: 'passing' });
        await f.engine.review(id);
      }
      const jobs = f.store.activeJobs(id);
      expect(jobs).toHaveLength(1);
      const [next] = jobs;
      const current = f.store.getTask(id);
      expect(current).toMatchObject({
        state: 'reviewing',
        round: task.round,
        review: { id: handle.id, revision: { base: pr.base, head: pr.head } },
        reviewFinished: false,
      });
      expect(next.generation).toBe(current.generation);
      const focused = scenario === 'correction' || pending;
      expect(next.input.includes('Check the correction on the pinned revision')).toBe(focused);
      const context = buildContext(f.store, current, next);
      if (focused) expect(context).toContain('updated base');
      else expect(next.input).toContain('full current revision');
      if (scenario === 'first review') expect(context).not.toContain(verifyPassingCase);
      else expect.soft(context).toContain(verifyPassingCase);
    } finally {
      f.store.close();
    }
  },
);

it('keeps linked task context and published findings on a correction without repeating unrelated sessions tasks', async () => {
  const f = daddyFixture();
  try {
    const group = f.daddy.create({ workspaceId: f.workspace.id });
    const task = await f.engine.create({
      ref: {
        provider: 'demo',
        host: 'demo.local',
        repo: 'test/repo',
        number: 41,
        url: 'https://demo.local/pull/41',
      },
      repoPath: f.dir,
      groupId: group.id,
      requirements: 'Fix the returned state.',
    });
    f.store.saveTask({ ...task, id: 'linked', title: 'Linked prerequisite name' });
    f.store.saveTask({ ...task, id: 'other', title: 'An unrelated backlog item' });
    task.dependsOn = ['linked'];
    const job = f.store.enqueue(task, 'reviewer', 'review', 'Review the pinned head');
    expect(buildContext(f.store, task, job)).toContain('An unrelated backlog item');
    task.feedback = {
      status: 'published',
      body: 'Published note on the previous head',
      comments: [],
      revision: task.revision!,
      url: task.ref.url,
    };
    const context = buildContext(f.store, task, job);
    expect(context).toContain('Linked prerequisite name');
    expect(context).toContain('Published note on the previous head');
    expect(context).not.toContain('An unrelated backlog item');
  } finally {
    await f.close();
  }
});

it.each(['start', 'resume'] as const)(
  'pages exact published findings in a Codex thread with earlier compaction (%s)',
  async (threadAction) => {
    const f = await fixture();
    const dir = mkdtempSync(join(tmpdir(), 'daddyloop-published-input-limit-'));
    vi.stubEnv('DADDYLOOP_CODEX_COMPACT_AT', '110000');
    try {
      const trace = join(dir, 'requests.jsonl');
      const task = f.task;
      const job = f.job();
      if (threadAction === 'resume') task.reviewerThreadId = 'thread-fixture';
      const publications = ['earlier', 'latest'].map((label) => ({
        status: 'published' as const,
        revision: task.revision!,
        body: label + ' summary',
        url: 'https://demo.local/review/' + label,
        comments: Array.from({ length: 9 }, (_, index) => ({
          id: `${label}-${index}`,
          body:
            label +
            ' [reference](https://demo.local/)\n```ts\n' +
            'x'.repeat(60_000) +
            '\n``` — 🧪\r\n',
          url: '',
        })),
      }));
      for (const publication of publications) {
        task.feedback = publication;
        expect(buildContext(f.store, task, job, [], [publication])).not.toContain(
          'publishedReviewHistory',
        );
      }
      const suffix = 'Service-supplied workspace and revision instructions.';
      const prompt = buildContext(f.store, task, job, [suffix], publications);
      expect(prompt.endsWith(suffix)).toBe(true);
      expect(prompt.length).toBeLessThanOrEqual(codexInputLimit);
      expect(prompt).toContain('publishedReviewHistory');
      const runtime = new CodexRuntime({
        executable: process.execPath,
        args: [resolve('tests/fixtures/fake-codex.mjs'), 'published-review-history', trace],
        timeoutMs: 15_000,
      });
      const result = await runtime.run({
        task,
        job,
        cwd: dir,
        prompt,
        signal: new AbortController().signal,
        tools: [publishedReviewTool, coverageTool],
        onEvent: () => {},
        onSession: () => {},
        onTool: async (name, args) => {
          if (name === coverageTool.name)
            return checkReviewCoverage(f.store, task, publications, args);
          expect(name).toBe(publishedReviewTool.name);
          return readPublishedReview(publications, args);
        },
      });
      expect(JSON.parse(result.summary)).toEqual(
        publications.flatMap((publication) =>
          publication.comments.map((comment) => ({
            id: comment.id,
            digest: createHash('sha256').update(comment.body).digest('hex'),
          })),
        ),
      );
      const packets = readFileSync(trace, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const thread = packets.find((packet) => packet.method === `thread/${threadAction}`);
      expect(thread.params.config.model_auto_compact_token_limit).toBe(110000);
      expect(thread.params.config).not.toHaveProperty('model_context_window');
      expect(thread.params.config.mcp_servers.daddyloop_history.url).toMatch(
        /^http:\/\/127\.0\.0\.1:/,
      );
      if (threadAction === 'start') expect(thread.params.dynamicTools).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      f.store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it('routes a missing behavior test to the worker and reviews its correction on the next pinned head', async () => {
  const f = await fixture();
  const session = (task: Task, job: Job) =>
    taskSession({
      task,
      job,
      cwd: '/tmp',
      signal: new AbortController().signal,
      prompt: buildContext(f.store, task, job),
      onSession: () => {},
      onEvent: () => {},
      onTool: async () => undefined,
    });
  try {
    await f.engine.review(f.task.id);
    const initial = f.store.getTask(f.task.id);
    const first = f.store.claim()!;
    const firstReview = session(initial, first);
    expect(firstReview.readOnly).toBe(true);
    expect(firstReview.instructions).toContain('missing or would also pass on the broken code');
    expect(first.input).toContain('all confirmed blockers together');
    const ticket: Task = {
      ...initial,
      ref: { ...prRef(initial), kind: 'ticket', key: 'verification' },
    };
    const plan = session(ticket, { ...first, kind: 'plan', role: 'author' });
    expect(plan.readOnly).toBe(true);
    expect.soft(executionInstructions(plan)).toContain('find every reachable source');
    expect.soft(executionInstructions(plan)).toContain('preserve it in one place');
    expect(plan.instructions).toContain('independent conditions');
    expect(plan.instructions).not.toContain('run one small table');
    const implementation = session(ticket, { ...first, kind: 'implement', role: 'author' });
    expect
      .soft(executionInstructions(implementation))
      .toContain('run one small table before first review');
    expect
      .soft(executionInstructions(firstReview))
      .toContain('independently find another source of the same outcome');
    expect.soft(firstReview.instructions).toContain('together in this review');
    const reportPlan = session(
      { ...ticket, reportOnly: true },
      { ...first, kind: 'plan', role: 'author' },
    );
    expect(reportPlan.instructions).not.toContain('find every reachable source');
    expect(reportPlan.instructions).not.toContain('independent conditions');
    // Planning and report-only work keep their existing acceptance contract.
    expect(session({ ...initial, kind: 'plan' }, first).instructions).not.toMatch(
      /another source of the same outcome|blocking native finding/,
    );
    expect(session({ ...initial, reportOnly: true }, first).instructions).not.toContain(
      'blocking native finding',
    );
    const body =
      'Telegram rejects clearing a setting before saving. Add a regression through reload. The saved profile is still unverified.';
    const added = (await f.engine.broker.call(first, 'add_comment', {
      key: 'clear-setting',
      body,
    })) as { id: string };
    await f.engine.completeJob(first, f.result());
    f.store.saveJob({ ...first, status: 'completed' });
    await f.engine.publish(initial.id);
    const fixing = f.store.getTask(initial.id);
    expect(fixing.state).toBe('fixing');
    const author = f.store.claim()!;
    const fix = session(fixing, author);
    expect(fix.readOnly).toBe(false);
    expect(fix.instructions).toContain('permanent automated regression test');
    expect.soft(executionInstructions(fix)).toContain('extend that table to other sources');
    expect.soft(fix.instructions).toContain('handoff to another run');
    expect(fix.prompt).toContain(body);
    expect(fix.instructions).toContain('rerun past the first failure');
    expect(fix.instructions).not.toContain('in the same finding');
    await f.provider.advance(prRef(fixing));
    await f.engine.completeJob(author, f.result());
    f.store.saveJob({ ...author, status: 'completed' });
    await f.engine.review(initial.id);
    const corrected = f.store.getTask(initial.id);
    const repeat = f.store.claim()!;
    expect(corrected.revision?.head).not.toBe(initial.revision?.head);
    expect(repeat.input).toContain('Check the correction on the pinned revision');
    const correction = session(corrected, repeat);
    const repositoryComparison = 'When changing a filtering, parsing or selection rule';
    const unpublishedFix = session({ ...fixing, feedback: undefined }, author);
    for (const turn of [plan, implementation, firstReview, fix, unpublishedFix, correction]) {
      expect.soft(turn.instructions).toContain(repositoryComparison);
      expect.soft(turn.instructions).toContain('code, tests or examples');
      expect.soft(turn.instructions).toContain('live data, other tasks’ history and secrets');
      expect
        .soft(turn.instructions)
        .toContain('check the requirements as usual and state the limits');
    }
    expect
      .soft(plan.instructions)
      .toContain('identify a source of inputs and the expected outcome');
    for (const turn of [implementation, fix, unpublishedFix]) {
      expect.soft(turn.instructions).toContain('run the same small sample before and after');
      expect
        .soft(turn.instructions)
        .toContain('additions, omissions and replacements even when counts agree');
      expect.soft(turn.instructions).toContain('group differences by cause');
      expect.soft(turn.instructions).toContain('check them against the requirements');
      expect
        .soft(turn.instructions)
        .toContain('fix confirmed regressions and keep a minimal distinguishing test');
    }
    for (const turn of [firstReview, correction]) {
      expect.soft(turn.instructions).toContain('independently choose a check at the same boundary');
      expect.soft(turn.instructions).toContain('include a case whose result should stay the same');
    }
    for (const turn of [
      reportPlan,
      session({ ...fixing, reportOnly: true }, author),
      session({ ...initial, kind: 'plan' }, first),
      session(fixing, { ...author, kind: 'chat' }),
      session({ ...initial, reportOnly: true }, first),
    ]) {
      expect(turn.instructions).not.toContain(repositoryComparison);
    }
    expect(plan.instructions).not.toContain('run the same small sample before and after');
    expect(firstReview.instructions).not.toContain('fix confirmed regressions');
    for (const turn of [
      plan,
      implementation,
      firstReview,
      reportPlan,
      session({ ...fixing, reportOnly: true }, author),
      session(fixing, { ...author, kind: 'chat' }),
      session({ ...fixing, feedback: { ...fixing.feedback!, status: 'draft' } }, author),
    ]) {
      expect(turn.instructions).not.toContain(repeatPassingCases);
      expect(turn.prompt).not.toContain(verifyPassingCase);
    }
    expect(correction.prompt).toContain(body);
    for (const turn of [firstReview, correction]) {
      expect(turn.instructions).toContain('in the same finding');
      expect(turn.instructions).not.toContain('rerun past the first failure');
    }
    expect
      .soft(executionInstructions(correction))
      .toContain('independently find another source of the same outcome');
    expect(correction.prompt).toContain('this fix introduced it or earlier coverage missed it');
    for (const turn of [plan, implementation, firstReview, fix, correction]) {
      expect(turn.instructions).toMatch(/edit or remove.*independent conditions/);
      expect(turn.instructions).toContain('request, application and reply');
      expect(turn.instructions).toContain('held fixed in the examples');
      expect(turn.instructions).toContain('what must stay the same');
    }
    for (const turn of [implementation, firstReview, fix, correction]) {
      expect(turn.instructions).toContain('compare the pair');
      expect(turn.instructions).toContain('one interruption at a time');
      expect(turn.instructions).toContain('all reachable combinations');
      expect(turn.instructions).toContain('extend only valid prefixes');
      expect(turn.instructions).toContain('report gaps');
    }
    expect(plan.instructions).not.toContain('extend only valid prefixes');
    for (const turn of [reportPlan, session({ ...initial, reportOnly: true }, first)]) {
      expect(turn.instructions).not.toContain('request, application and reply');
      expect(turn.instructions).not.toContain('held fixed in the examples');
    }
    for (const turn of [plan, reportPlan, session({ ...initial, reportOnly: true }, first)]) {
      expect(turn.instructions).not.toContain('compare the pair');
      expect(turn.instructions).not.toContain('one interruption at a time');
      expect(turn.instructions).not.toContain('all reachable combinations');
    }
    expect(correction.prompt).toContain(added.id);
    expect(correction.prompt).toContain('Unit tests · demo fixture');
    expect(correction.instructions).toContain('run it on the pinned revision');
    expect(fix.prompt).not.toContain('Unit tests · demo fixture');
    // The branch can move independently of the stored CI result or review draft.
    const previous = initial.pr!;
    const pr = corrected.pr!;
    const check = pr.checkDetails[0];
    for (const stale of [
      { pr: previous },
      { pr: { ...pr, base: 'another-base' } },
      { review: initial.review },
      { checksWaivedAt: corrected.updatedAt },
      { pr: { ...pr, checks: 'pending' as const } },
      ...['skipped', 'neutral', 'pending'].map((status) => ({
        pr: { ...pr, checkDetails: [check, { name: 'other', status }] },
      })),
    ]) {
      expect(session({ ...corrected, ...stale }, repeat).prompt).not.toContain(check.name);
    }
    expect(
      session(corrected, { ...repeat, nativeReviewMarker: first.nativeReviewMarker }).prompt,
    ).not.toContain(check.name);
    expect(
      session(corrected, { ...repeat, generation: repeat.generation + 1 }).prompt,
    ).not.toContain(check.name);
    const legacy = {
      ...repeat,
      input:
        'Review the complete change and verify previous published findings. Create or edit native draft comments using your review tools.',
    };
    expect(buildContext(f.store, corrected, legacy)).toContain(repeat.input);
    expect(
      buildContext(f.store, corrected, { ...repeat, input: 'Check retry after 503.' }),
    ).toContain('Check retry after 503.');

    await f.engine.completeJob(repeat, f.result({ verifiedCommentIds: [added.id] }));
    f.store.saveJob({ ...repeat, status: 'completed' });
    await f.engine.publish(initial.id);
    expect(f.store.getTask(initial.id).state).toBe('complete');
  } finally {
    f.store.close();
  }
});
