import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { Store } from '../src/core/store.js';

const command = fileURLToPath(new URL('../scripts/review-rounds.mjs', import.meta.url));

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
      insert('tasks', 'reviewing', { groupId: 'sample', state: 'reviewing', round: 1 });
      insert('tasks', 'limit', {
        groupId: 'open-only',
        state: 'paused',
        reason: 'This task reached its review round limit',
        round: 5,
        reviewRoundLimit: 5,
      });
      store.message('done', 'author', 'user', 'PRIVATE_CONVERSATION');

      const draft = (taskId: string, round: number, reviewId: string, recovered = false) => {
        const marker = `daddyloop:${taskId}:0:${round}`;
        store.db
          .prepare("INSERT INTO operations VALUES (?, ?, 'done', '', ?)")
          .run(marker, taskId, JSON.stringify({ id: reviewId, marker }));
        store.event(taskId, recovered ? 'operation.recovered' : 'operation.completed', {
          operationId: marker,
        });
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
      store.event('done', 'review.findings_published', { reviewId: 'partial' });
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

      draft('reviewing', 1, 'in-progress', true);
      job('reviewing', 'review', 'started-review', 'cancelled');
      attach('reviewing', 'started-review', 'codex', 'review-turn');
      store.event('reviewing', 'revision.changed', { generation: 1 });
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
          fixRuns: 0,
        },
        {
          taskId: 'reviewing',
          state: 'reviewing',
          heldAtReviewLimit: false,
          roundNumbers: [1],
          fullReviews: 0,
          partialReviews: 0,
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
