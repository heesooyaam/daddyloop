import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { Engine } from '../src/core/engine.js';
import { findingKey } from '../src/core/review-recovery.js';
import { Store } from '../src/core/store.js';
import { prRef, type ReviewComment } from '../src/core/types.js';
import { DemoProvider } from '../src/providers/demo.js';
import { daddyFixture } from './daddy-fixture.js';

const command = fileURLToPath(new URL('../scripts/review-rounds.mjs', import.meta.url));
const runReport = (file: string, session: string) =>
  execFileSync(process.execPath, [command, file, session], { encoding: 'utf8', stdio: 'pipe' });
// Closing a second descriptor in the writer process can release SQLite's POSIX locks.
const readOpenDatabaseFile = (file: string) =>
  execFileSync(process.execPath, [
    '--eval',
    'process.stdout.write(require("node:fs").readFileSync(process.argv[1]))',
    file,
  ]);

async function reviewFixture(engineName: 'codex' | 'claude') {
  const f = daddyFixture(true);
  const group = f.daddy.create({ workspaceId: f.workspace.id });
  f.store.saveGroup({ ...group, daddy: { engine: engineName }, worker: { engine: engineName } });
  const task = await f.engine.create({
    ref: {
      provider: 'github',
      host: 'fixture.local',
      repo: 'test/repo',
      number: 1,
      url: 'https://fixture.local/test/repo/pull/1',
    },
    repoPath: f.dir,
    groupId: group.id,
    requirements: 'Fixture review',
    agents: { daddy: { engine: engineName }, worker: { engine: engineName } },
  });
  vi.spyOn(f.checkouts, 'prepare').mockResolvedValue(f.dir);
  const file = join(f.dir, 'state.sqlite');
  const report = () => JSON.parse(runReport(file, group.id)).open[0];
  return { ...f, task, file, report };
}

it.each([
  { advanceBase: false, waitForChecks: false, startReview: true, pauseBeforeQueue: false },
  { advanceBase: false, waitForChecks: false, startReview: true, pauseBeforeQueue: true },
  { advanceBase: false, waitForChecks: false, startReview: false, pauseBeforeQueue: true },
  { advanceBase: true, waitForChecks: false, startReview: true, pauseBeforeQueue: false },
  { advanceBase: true, waitForChecks: true, startReview: true, pauseBeforeQueue: false },
  { advanceBase: true, waitForChecks: true, startReview: true, pauseBeforeQueue: true },
  { advanceBase: true, waitForChecks: false, startReview: false, pauseBeforeQueue: false },
])(
  'counts a recovered draft across pause (base advanced: $advanceBase, waits for CI: $waitForChecks, started: $startReview, paused before queue: $pauseBeforeQueue)',
  async ({ advanceBase, waitForChecks, startReview, pauseBeforeQueue }) => {
    const f = await reviewFixture('codex');
    try {
      const ref = prRef(f.task);
      const provider = new DemoProvider(f.store);
      const record = f.store.event.bind(f.store);
      const interruption = vi.spyOn(f.store, 'event').mockImplementation((id, type, data, run) => {
        if (type === 'operation.completed') throw new Error('Lost draft receipt event');
        return record(id, type, data, run);
      });
      await expect(f.engine.review(f.task.id)).rejects.toThrow('Lost draft receipt event');
      interruption.mockRestore();
      const before = f.store.getTask(f.task.id);
      const draft = (await provider.findReview(ref, before.draftStart!.marker))!;
      if (advanceBase) {
        await provider.updateSummary(ref, draft, 'Review in progress.');
        const pr = await provider.getPR(ref);
        f.store.setSetting('demo-pr:1', {
          ...pr,
          base: 'c'.repeat(40),
          draft: false,
          checks: waitForChecks ? 'pending' : 'passing',
        });
      }
      const reopened = new Store(f.file);
      try {
        const resumed = new Engine(reopened, () => new DemoProvider(reopened));
        if (pauseBeforeQueue && !advanceBase) {
          await resumed.action(f.task.id, 'pause');
          await resumed.action(f.task.id, 'resume');
          expect(reopened.jobs(f.task.id)).toHaveLength(0);
          expect(f.report()).toMatchObject({ roundNumbers: [], fullReviews: 0, partialReviews: 0 });
        }
        await resumed.review(f.task.id, true);
      } finally {
        reopened.close();
      }
      expect(f.store.events(f.task.id).some((event) => event.type === 'operation.completed')).toBe(
        false,
      );
      const recovered = f.store.getTask(f.task.id);
      expect(recovered.review).toMatchObject({ id: draft.id, marker: draft.marker });
      expect(recovered.generation).toBe(
        before.generation + Number(advanceBase || pauseBeforeQueue),
      );
      if (!advanceBase) expect(recovered.revision).toEqual(draft.revision);
      expect(f.report().roundNumbers).toEqual([]);
      if (waitForChecks) {
        expect(f.store.getTask(f.task.id).state).toBe('awaiting_review_checks');
        expect(f.store.jobs(f.task.id)).toHaveLength(0);
        if (pauseBeforeQueue) {
          await f.engine.action(f.task.id, 'pause');
          await f.engine.action(f.task.id, 'resume');
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: 'awaiting_review_checks',
            generation: recovered.generation + 1,
            review: { id: draft.id, marker: draft.marker },
          });
          expect(f.store.jobs(f.task.id)).toHaveLength(0);
          expect(f.report()).toMatchObject({ roundNumbers: [], fullReviews: 0 });
        }
        const pr = await provider.getPR(ref);
        f.store.setSetting('demo-pr:1', { ...pr, checks: 'passing' });
        await f.engine.review(f.task.id);
      }
      if (!pauseBeforeQueue || !startReview) {
        const cancelled = f.store.claim()!;
        f.store.saveJob({ ...cancelled, status: 'cancelled', nativeReviewMarker: undefined });
      }
      expect(f.report().roundNumbers).toEqual([]);
      if (!startReview) {
        await f.engine.action(f.task.id, 'pause');
        expect(f.report()).toMatchObject({ state: 'paused', roundNumbers: [], fullReviews: 0 });
        return;
      }
      if (!pauseBeforeQueue) await f.engine.review(f.task.id, true);
      f.agentRuntime.run.mockImplementationOnce(async (input) => {
        input.onSession('codex:thread', 'review-turn');
        return { status: 'completed', checkedHead: input.task.revision!.head, summary: 'Reviewed' };
      });
      await f.worker.tick();
      await vi.waitFor(() => expect(f.store.jobs(f.task.id).at(-1)?.status).toBe('completed'));
      const job = f.store.jobs(f.task.id).at(-1)!;
      expect(job.nativeReviewMarker).toBe(f.store.getTask(f.task.id).review?.marker);
      expect(f.report()).toMatchObject({ roundNumbers: [1], fullReviews: 0 });

      f.store.saveJob({ ...job, nativeReviewMarker: undefined });
      expect(f.report()).toMatchObject({ roundNumbers: [1], fullReviews: 0, partialReviews: 0 });
      await f.engine.action(f.task.id, 'pause');
      expect(f.store.getTask(f.task.id).generation).toBe(job.generation + 1);
      expect(f.store.jobs(f.task.id).at(-1)).toMatchObject({
        id: job.id,
        generation: job.generation,
        turnId: 'review-turn',
      });
      expect(f.report()).toMatchObject({ state: 'paused', roundNumbers: [1], fullReviews: 0 });
      f.store.saveJob(job);
      f.store.db
        .prepare("DELETE FROM events WHERE task_id = ? AND type = 'operation.started'")
        .run(f.task.id);
      expect(f.report().roundNumbers).toEqual([1]);
    } finally {
      await f.close();
    }
  },
);

it.each([
  ['codex', 'review'],
  ['claude', 'review'],
  ['codex', 'fix'],
  ['claude', 'fix'],
] as const)(
  'counts a durable %s %s start before the attachment event',
  async (engineName, kind) => {
    const f = await reviewFixture(engineName);
    try {
      await f.engine.review(f.task.id);
      if (kind === 'fix') {
        const review = f.store.claim()!;
        await f.engine.broker.call(review, 'add_comment', {
          key: 'example',
          body: 'Published finding',
        });
        await f.engine.completeJob(review, {
          status: 'completed',
          checkedHead: f.task.revision!.head,
          summary: 'Reviewed',
        });
        f.store.saveJob({ ...review, status: 'completed' });
        await f.engine.publish(f.task.id);
        expect(f.report()).toMatchObject({
          fullReviews: 1,
          findingKeys: 1,
          repeatedFindingKeys: 0,
          longestFindingStreak: 1,
        });
      }

      const record = f.store.event.bind(f.store);
      const interruption = vi.spyOn(f.store, 'event');
      const count = () => {
        const row = f.report();
        return kind === 'fix' ? row.fixRuns : row.roundNumbers.length;
      };
      let threadOnlyCount: number | undefined;
      f.agentRuntime.run.mockImplementationOnce(async (input) => {
        const threadId = `${engineName}:thread`;
        if (engineName === 'codex') {
          input.onSession(threadId);
          threadOnlyCount = count();
        }
        interruption.mockImplementation((id, type, data, run) => {
          if (type === 'session.attached') throw new Error('Lost attachment event');
          return record(id, type, data, run);
        });
        input.onSession(threadId, engineName === 'codex' ? 'confirmed-turn' : undefined);
        throw new Error('The run must stop at the simulated interruption');
      });
      try {
        await f.worker.tick();
        await vi.waitFor(() => expect(f.store.jobs(f.task.id).at(-1)?.status).toBe('failed'));
      } finally {
        interruption.mockRestore();
      }
      const job = f.store.jobs(f.task.id).at(-1)!;
      expect(job).toMatchObject({ kind, error: 'Error: Lost attachment event' });
      if (engineName === 'codex') expect(threadOnlyCount).toBe(0);
      expect(count()).toBe(1);
      f.store.event(
        job.taskId,
        'session.attached',
        {
          threadId: job.threadId,
          turnId: job.turnId,
          profile: job.profile,
        },
        job.id,
      );
      expect(count()).toBe(1);
    } finally {
      await f.close();
    }
  },
);

it('reads a checkpointed snapshot without sidecars and sees committed rows in a live WAL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'daddy-wal-report-'));
  const file = join(dir, 'snapshot #?.sqlite');
  try {
    const store = new Store(file);
    const liveReport = () => JSON.parse(runReport(file, 'session')).open;
    try {
      store.db.exec(`
        INSERT INTO review_groups VALUES ('session', '{}');
        PRAGMA wal_checkpoint(TRUNCATE);
      `);
      const checkpointed = readOpenDatabaseFile(file);
      store.db.exec(`
        INSERT INTO tasks VALUES ('new', '{"groupId":"session","state":"implementing"}');
      `);
      expect(readOpenDatabaseFile(file)).toEqual(checkpointed);
      expect(statSync(file + '-wal').size).toBeGreaterThan(0);
      expect(liveReport()).toMatchObject([{ taskId: 'new' }]);

      const snapshotDir = join(dir, 'copy');
      mkdirSync(snapshotDir);
      const snapshot = join(snapshotDir, 'state.sqlite');
      writeFileSync(snapshot, checkpointed);
      writeFileSync(snapshot + '-wal', readOpenDatabaseFile(file + '-wal'));
      chmodSync(snapshot, 0o400);
      chmodSync(snapshot + '-wal', 0o400);
      chmodSync(snapshotDir, 0o555);
      try {
        expect(JSON.parse(runReport(snapshot, 'session')).open).toMatchObject([{ taskId: 'new' }]);
        expect(readdirSync(snapshotDir)).toEqual(['state.sqlite', 'state.sqlite-wal']);
      } finally {
        chmodSync(snapshotDir, 0o700);
        rmSync(snapshotDir, { recursive: true, force: true });
      }
    } finally {
      store.close();
    }
    expect(readdirSync(dir)).toEqual(['snapshot #?.sqlite']);
    expect(liveReport()).toMatchObject([{ taskId: 'new' }]);
    expect(readdirSync(dir)).toEqual(['snapshot #?.sqlite']);
    chmodSync(file, 0o400);
    chmodSync(dir, 0o555);
    expect(liveReport()).toMatchObject([{ taskId: 'new' }]);
    expect(readdirSync(dir)).toEqual(['snapshot #?.sqlite']);
  } finally {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps rollback-mode changes out of the report until commit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'daddy-rollback-report-'));
  const file = join(dir, 'state.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      PRAGMA journal_mode=DELETE;
      CREATE TABLE review_groups (id TEXT PRIMARY KEY);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, data TEXT);
      CREATE TABLE events (id INTEGER, task_id TEXT, run_id TEXT, type TEXT, data TEXT);
      CREATE TABLE jobs (id TEXT, task_id TEXT, data TEXT);
      CREATE TABLE operations (id TEXT, task_id TEXT, status TEXT, result TEXT);
      CREATE TABLE cache_spill (filler BLOB);
      INSERT INTO review_groups VALUES ('session');
      INSERT INTO tasks VALUES ('task', '{"groupId":"session","state":"queued"}');
      PRAGMA cache_size=2;
      BEGIN;
      UPDATE tasks SET data=json_set(data,'$.state','complete');
      INSERT INTO cache_spill VALUES (zeroblob(100000));
    `);
    // Prove the uncommitted page reached the main file before invoking the reader.
    expect(readOpenDatabaseFile(file).includes(Buffer.from('"state":"complete"'))).toBe(true);
    const files = readdirSync(dir);
    const pending = spawnSync(process.execPath, [command, file, 'session'], { encoding: 'utf8' });
    if (pending.status === 0) {
      expect(JSON.parse(pending.stdout)).toMatchObject({
        open: [{ taskId: 'task', state: 'queued' }],
        completed: [],
      });
    } else {
      expect(pending.status).toBe(1);
      expect(pending.stderr).toContain('database is locked');
    }
    expect(readdirSync(dir)).toEqual(files);
    db.exec('ROLLBACK');
    expect(JSON.parse(runReport(file, 'session')).open).toMatchObject([{ taskId: 'task' }]);
    db.exec("BEGIN; UPDATE tasks SET data=json_set(data,'$.state','complete'); COMMIT;");
    expect(JSON.parse(runReport(file, 'session')).completed).toMatchObject([{ taskId: 'task' }]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('counts finding keys and streaks in first full publication order', () => {
  const dir = mkdtempSync(join(tmpdir(), 'daddy-review-findings-'));
  const file = join(dir, 'fixture.sqlite');
  const expected = [];
  try {
    const store = new Store(file);
    try {
      store.db.exec("INSERT INTO review_groups VALUES ('session', '{}')");
      const task = (id: string) =>
        store.db
          .prepare('INSERT INTO tasks VALUES (?, ?)')
          .run(id, JSON.stringify({ groupId: 'session', state: 'complete' }));
      const comments = (id: string, keys: string[]) =>
        keys.map((key) => ({
          body: `PRIVATE_TEXT\n\n<!-- daddyloop:${id}:0:1:comment:${key} -->`,
        }));
      const full = (taskId: string, reviewId: string, keys?: string[]) =>
        store.event(taskId, 'review.published', {
          reviewId,
          snapshot: keys && { comments: comments(taskId, keys) },
        });
      const partial = (taskId: string, reviewId: string) =>
        store.event(taskId, 'review.findings_published', {
          reviewId,
          snapshot: { comments: comments(taskId, ['B']) },
        });
      for (const between of ['none', 'partial', 'clean', 'missing']) {
        for (const replay of ['none', 'same', 'changed']) {
          const taskId = `${between}-${replay}`;
          task(taskId);
          full(taskId, 'r1', ['A', 'A', 'B']);
          if (between === 'partial') partial(taskId, 'r3');
          if (between === 'clean') full(taskId, 'gap', []);
          if (between === 'missing') full(taskId, 'gap');
          full(taskId, 'r2', ['A', 'C']);
          if (replay !== 'none') full(taskId, 'r1', replay === 'same' ? ['A', 'A', 'B'] : ['D']);
          full(taskId, 'r3', ['A', 'B']);
          const resetsStreak = between === 'clean' || between === 'missing';
          expected.push({
            taskId,
            fullReviews: resetsStreak ? 4 : 3,
            partialReviews: 0,
            findingKeys: 6,
            repeatedFindingKeys: resetsStreak ? 1 : 2,
            longestFindingStreak: resetsStreak ? 2 : 3,
          });
        }
      }

      const streakCases = [
        { id: 'single', reviews: [['A', 'A']], counts: [1, 0, 1] },
        { id: 'different-keys', reviews: [['A'], ['A', 'B'], ['B']], counts: [4, 2, 2] },
        { id: 'key-absent', reviews: [['A'], ['B'], ['A']], counts: [3, 0, 1] },
        { id: 'earlier-maximum', reviews: [['A'], ['A'], [], ['A']], counts: [3, 1, 2] },
        { id: 'first-full-order', reviews: [['A'], ['A'], ['B']], counts: [3, 1, 2] },
      ];
      for (const { id, reviews, counts } of streakCases) {
        task(id);
        for (const [index, keys] of reviews.entries()) {
          if (id === 'first-full-order' && index === 1) partial(id, 'r3');
          full(id, `r${index + 1}`, keys);
        }
        const [findingKeys, repeatedFindingKeys, longestFindingStreak] = counts;
        expected.push({
          taskId: id,
          fullReviews: reviews.length,
          partialReviews: 0,
          findingKeys,
          repeatedFindingKeys,
          longestFindingStreak,
        });
      }

      const commentCases = [
        { body: 'PRIVATE_TEXT\n<!-- daddyloop:markers-0:2:3:comment:BODY_KEY -->\n ' },
        { body: 'PRIVATE_TEXT', marker: 'daddyloop:markers-1:0:1:comment:FALLBACK_KEY' },
        {
          body: 'PRIVATE_TEXT\n<!-- daddyloop:foreign:0:1:comment:FOREIGN_KEY -->',
          marker: 'daddyloop:markers-2:0:1:comment:FALLBACK_KEY',
        },
        { body: 'PRIVATE_TEXT\n<!-- daddyloop:markers-3:0:1:comment:invalid.key -->' },
        { body: 'PRIVATE_TEXT' },
        { body: '<!-- daddyloop:markers-5:0:1:comment:EMBEDDED_KEY -->\nPRIVATE_TEXT' },
        {
          body: '<!-- daddyloop:markers-6:0:1:comment:BODY_KEY -->',
          marker: 'daddyloop:markers-6:0:1:comment:FALLBACK_KEY',
        },
      ];
      for (const [index, fields] of commentCases.entries()) {
        const taskId = `markers-${index}`;
        task(taskId);
        const comment: ReviewComment = {
          id: 'comment',
          url: 'https://fixture.local/comment',
          location: { path: 'PRIVATE_PATH', line: 1, side: 'RIGHT' },
          ...fields,
        };
        const key = findingKey(taskId, comment);
        store.event(taskId, 'review.published', {
          reviewId: 'r1',
          snapshot: { comments: [comment] },
        });
        store.event(taskId, 'review.published', {
          reviewId: 'r2',
          snapshot: { comments: comments(taskId, key ? [key] : []) },
        });
        expected.push({
          taskId,
          fullReviews: 2,
          partialReviews: 0,
          findingKeys: key ? 2 : 0,
          repeatedFindingKeys: key ? 1 : 0,
          longestFindingStreak: key ? 2 : 0,
        });
      }
    } finally {
      store.close();
    }

    const before = readFileSync(file);
    const output = runReport(file, 'session');
    expect(JSON.parse(output).completed).toMatchObject(
      expected.sort((a, b) => a.taskId.localeCompare(b.taskId)),
    );
    expect(output).not.toMatch(
      /PRIVATE_|BODY_KEY|FALLBACK_KEY|FOREIGN_KEY|EMBEDDED_KEY|daddyloop:|"[A-D]"/,
    );
    expect(runReport(file, 'session')).toBe(output);
    expect(readFileSync(file)).toEqual(before);
    expect(readdirSync(dir)).toEqual(['fixture.sqlite']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('reports confirmed review rounds and actual fix starts from a read-only session snapshot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'daddy-review-rounds-'));
  const file = join(dir, 'fixture.sqlite');
  try {
    const store = new Store(file);
    try {
      const insert = (table: 'review_groups' | 'tasks', id: string, data: object) =>
        store.db.prepare(`INSERT INTO ${table} VALUES (?, ?)`).run(id, JSON.stringify(data));
      for (const id of ['sample', 'open-only']) insert('review_groups', id, { id });
      insert('tasks', 'done', {
        groupId: 'sample',
        state: 'complete',
        round: 7,
        summary: 'PRIVATE_TASK_SUMMARY',
      });
      insert('tasks', 'empty', { groupId: 'sample', state: 'implementing' });
      insert('tasks', 'replaced', { groupId: 'sample', state: 'reviewing', round: 2 });
      insert('tasks', 'reviewing', { groupId: 'sample', state: 'reviewing', round: 1 });
      insert('tasks', 'limit', {
        groupId: 'open-only',
        state: 'paused',
        reason: 'This task reached its review round limit',
        round: 5,
        reviewRoundLimit: 5,
      });
      store.message('done', 'author', 'user', 'PRIVATE_CONVERSATION');

      const draft = (
        taskId: string,
        round: number,
        reviewId: string,
        eventType = 'operation.completed',
      ) => {
        const marker = `daddyloop:${taskId}:0:${round}`;
        store.db
          .prepare("INSERT INTO operations VALUES (?, ?, 'done', '', ?)")
          .run(
            marker,
            taskId,
            JSON.stringify({ id: reviewId, marker, revision: { head: 'a', base: 'b' } }),
          );
        store.event(taskId, eventType, { operationId: marker });
      };
      const job = (
        taskId: string,
        kind: 'review' | 'plan' | 'fix',
        id: string,
        status = 'cancelled',
      ) => {
        const role = kind === 'review' ? 'reviewer' : 'author';
        store.db
          .prepare('INSERT INTO jobs VALUES (?, ?, ?, ?)')
          .run(id, taskId, status, JSON.stringify({ role, kind, startedAt: '2026-01-01' }));
        store.event(taskId, 'job.queued', { role, kind }, id);
      };
      const attach = (taskId: string, id: string, engine: string, turnId?: string) =>
        store.event(
          taskId,
          'session.attached',
          { profile: { engine }, threadId: `${engine}:thread`, turnId },
          id,
        );
      const full = (taskId: string, reviewId: string) =>
        store.event(taskId, 'review.published', {
          reviewId,
          snapshot: { body: 'REVIEW_TEXT' },
        });

      draft('done', 1, 'full');
      full('done', 'full');
      full('done', 'full');
      draft('done', 2, 'cancelled');
      job('done', 'review', 'review-2');
      attach('done', 'review-2', 'codex');
      store.event('done', 'runtime.text', { delta: 'PRIVATE_DRAFT' }, 'review-2');
      draft('done', 3, 'partial');
      store.event('done', 'review.findings_published', {
        reviewId: 'partial',
        snapshot: {
          comments: [{ body: '<!-- daddyloop:done:0:3:comment:PARTIAL_KEY -->' }],
        },
      });
      store.event('done', 'review.findings_published', { reviewId: 'partial' });
      job('done', 'plan', 'architect', 'completed');
      attach('done', 'architect', 'codex', 'planning-turn');
      job('done', 'fix', 'cancelled-fix');
      job('done', 'fix', 'thread-only', 'failed');
      attach('done', 'thread-only', 'codex');
      job('done', 'fix', 'actual-fix', 'failed');
      attach('done', 'actual-fix', 'codex');
      attach('done', 'actual-fix', 'codex', 'fix-turn');
      attach('done', 'actual-fix', 'codex', 'fix-turn');
      job('done', 'fix', 'claude-fix', 'running');
      attach('done', 'claude-fix', 'claude');
      attach('done', 'claude-fix', 'claude');

      draft('replaced', 1, 'superseded', 'operation.started');
      store.event('replaced', 'review.draft_archived', { reviewId: 'superseded' });
      draft('replaced', 2, 'replacement');
      job('replaced', 'review', 'replacement-review', 'running');
      attach('replaced', 'replacement-review', 'codex', 'replacement-turn');

      draft('reviewing', 1, 'in-progress', 'operation.recovered');
      job('reviewing', 'review', 'started-review', 'cancelled');
      attach('reviewing', 'started-review', 'codex', 'review-turn');
      store.event('reviewing', 'revision.changed', {
        generation: 1,
        revision: { head: 'a', base: 'c' },
      });
      job('reviewing', 'review', 'carried-review', 'running');
      attach('reviewing', 'carried-review', 'codex', 'carried-turn');
      // Equal native IDs in two tasks belong to separate review histories.
      full('limit', 'full');
      store.event('limit', 'review.limit_reached', { round: 5, limit: 5 });
    } finally {
      store.close();
    }

    chmodSync(file, 0o400);
    const before = readFileSync(file);
    const report = (session: string) =>
      execFileSync(process.execPath, [command, file, session], { encoding: 'utf8' });
    const output = report('sample');
    expect(report('sample')).toBe(output);
    expect(output).not.toMatch(/PRIVATE_|REVIEW_TEXT/);
    expect(JSON.parse(output)).toEqual({
      sessionId: 'sample',
      completed: [
        {
          taskId: 'done',
          state: 'complete',
          heldAtReviewLimit: false,
          roundNumbers: [1, 3],
          fullReviews: 1,
          partialReviews: 1,
          findingKeys: 0,
          repeatedFindingKeys: 0,
          longestFindingStreak: 0,
          fixRuns: 2,
        },
      ],
      open: [
        {
          taskId: 'empty',
          state: 'implementing',
          heldAtReviewLimit: false,
          roundNumbers: [],
          fullReviews: 0,
          partialReviews: 0,
          findingKeys: 0,
          repeatedFindingKeys: 0,
          longestFindingStreak: 0,
          fixRuns: 0,
        },
        {
          taskId: 'replaced',
          state: 'reviewing',
          heldAtReviewLimit: false,
          roundNumbers: [2],
          fullReviews: 0,
          partialReviews: 0,
          findingKeys: 0,
          repeatedFindingKeys: 0,
          longestFindingStreak: 0,
          fixRuns: 0,
        },
        {
          taskId: 'reviewing',
          state: 'reviewing',
          heldAtReviewLimit: false,
          roundNumbers: [1],
          fullReviews: 0,
          partialReviews: 0,
          findingKeys: 0,
          repeatedFindingKeys: 0,
          longestFindingStreak: 0,
          fixRuns: 0,
        },
      ],
      meanCompletedRounds: 2,
    });
    expect(JSON.parse(report('open-only'))).toEqual({
      sessionId: 'open-only',
      completed: [],
      open: [
        {
          taskId: 'limit',
          state: 'paused',
          heldAtReviewLimit: true,
          roundNumbers: [null],
          fullReviews: 1,
          partialReviews: 0,
          findingKeys: 0,
          repeatedFindingKeys: 0,
          longestFindingStreak: 0,
          fixRuns: 0,
        },
      ],
      meanCompletedRounds: null,
    });
    expect(readFileSync(file)).toEqual(before);
    expect(statSync(file).mode & 0o777).toBe(0o400);
    const missing = join(dir, 'missing.sqlite');
    const result = () =>
      execFileSync(process.execPath, [command, missing, 'sample'], { stdio: 'pipe' });
    expect(result).toThrow();
    expect(existsSync(missing)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
