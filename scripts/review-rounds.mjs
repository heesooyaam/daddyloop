import { DatabaseSync } from 'node:sqlite';
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function hasConfirmedStart({ turnId, engine, threadId }) {
  // Codex attaches a thread before turn/start confirms the turn.
  return Boolean(turnId || (engine === 'claude' && threadId));
}

// Keep in sync with findingKey in src/core/review-recovery.ts.
function findingKey(taskId, comment) {
  const marker = comment.body.match(/<!-- (daddyloop:[^\s<>]+) -->\s*$/)?.[1] ?? comment.marker;
  const match = marker?.match(/^daddyloop:([^:]+):\d+:\d+:comment:([A-Za-z0-9_-]{1,64})$/);
  return match?.[1] === taskId ? match[2] : undefined;
}

function countTask(taskId, events, creations, jobs) {
  const publications = new Map();
  let findingKeys = 0;
  let repeatedFindingKeys = 0;
  let longestFindingStreak = 0;
  let previousStreaks = new Map();
  const taskJobs = jobs.all(taskId);
  const jobsById = new Map(taskJobs.map((job) => [job.id, job]));
  const startedRuns = new Set(taskJobs.filter(hasConfirmedStart).map((job) => job.id));
  const reviewsByRun = new Map();
  const draftsByMarker = new Map();
  const numbersByReview = new Map();
  for (const { marker, reviewId, head, base } of creations.iterate(taskId)) {
    const match = /^daddyloop:([^:]+):(\d+):(\d+)$/.exec(marker);
    if (!match || match[1] !== taskId || typeof reviewId !== 'string' || !reviewId) continue;
    const draft = { reviewId, generation: Number(match[2]), round: Number(match[3]), head, base };
    draftsByMarker.set(marker, draft);
    if (!numbersByReview.has(reviewId)) numbersByReview.set(reviewId, draft);
  }

  // Older jobs lack a review marker. Replay the queue against the draft journal for those jobs.
  let activeDraft;
  let pendingDraft;
  let baseAdvance;
  for (const event of events.iterate(taskId)) {
    switch (event.type) {
      case 'operation.started': {
        const draft = draftsByMarker.get(event.operationId);
        if (draft) {
          if (activeDraft?.reviewId !== draft.reviewId) activeDraft = undefined;
          pendingDraft = draft;
          baseAdvance = undefined;
        }
        break;
      }
      case 'operation.completed':
      case 'operation.recovered': {
        const draft = draftsByMarker.get(event.operationId);
        if (draft && pendingDraft?.reviewId === draft.reviewId) pendingDraft = undefined;
        if (draft && !publications.has(draft.reviewId)) activeDraft = draft;
        break;
      }
      case 'revision.changed': {
        baseAdvance = undefined;
        if (activeDraft?.head && activeDraft.head !== event.revisionHead) activeDraft = undefined;
        if (pendingDraft?.head && pendingDraft.head !== event.revisionHead)
          pendingDraft = undefined;
        if (
          pendingDraft?.head &&
          pendingDraft?.base &&
          event.revisionHead === pendingDraft.head &&
          event.revisionBase &&
          event.revisionBase !== pendingDraft.base
        )
          baseAdvance = event.generation;
        break;
      }
      case 'task.state': {
        const afterBaseAdvance = event.generation === baseAdvance;
        baseAdvance = undefined;
        if (!pendingDraft?.head || event.head !== pendingDraft.head) break;

        // A done receipt can be reused after a pause has advanced the task's generation.
        const resumed =
          event.state === 'reviewing' &&
          event.reason === `Independent review, round ${pendingDraft.round}`;
        const carried =
          afterBaseAdvance &&
          ((event.state === 'reviewing' &&
            event.reason === 'The target branch advanced. Reviewing the updated change.') ||
            (event.state === 'awaiting_review_checks' &&
              event.reason === 'Waiting for CI results before review'));
        if (resumed || carried) {
          activeDraft = pendingDraft;
          pendingDraft = undefined;
        }
        break;
      }
      case 'job.queued': {
        const job = jobsById.get(event.runId);
        if (job?.kind !== 'review' || job.role !== 'reviewer') break;
        if (pendingDraft && pendingDraft.generation === job.generation) {
          activeDraft = pendingDraft;
          pendingDraft = undefined;
        }
        if (activeDraft) reviewsByRun.set(job.id, activeDraft.reviewId);
        break;
      }
      case 'session.attached':
        if (hasConfirmedStart(event)) startedRuns.add(event.runId);
        break;
      case 'review.published':
      case 'review.findings_published':
        if (typeof event.reviewId !== 'string' || !event.reviewId) break;
        if (publications.get(event.reviewId) !== 'review.published') {
          publications.set(event.reviewId, event.type);
          if (event.type === 'review.published') {
            const streaks = new Map();
            for (const comment of JSON.parse(event.publishedComments ?? '[]')) {
              const key = findingKey(taskId, comment);
              if (key === undefined || streaks.has(key)) continue;
              const previousLength = previousStreaks.get(key) ?? 0;
              if (previousLength > 0) repeatedFindingKeys++;
              const length = previousLength + 1;
              streaks.set(key, length);
              longestFindingStreak = Math.max(longestFindingStreak, length);
            }
            findingKeys += streaks.size;
            previousStreaks = streaks;
          }
        }
      // Publication also ends the active draft.
      case 'review.draft_archived':
        if (activeDraft?.reviewId === event.reviewId) activeDraft = undefined;
        if (pendingDraft?.reviewId === event.reviewId) pendingDraft = undefined;
        break;
    }
  }

  const startedReviews = new Set(publications.keys());
  let fixRuns = 0;
  for (const runId of startedRuns) {
    const job = jobsById.get(runId);
    if (job?.kind === 'fix' && job.role === 'author') fixRuns++;
    if (job?.kind === 'review' && job.role === 'reviewer') {
      const reviewId = job.nativeReviewMarker
        ? draftsByMarker.get(job.nativeReviewMarker)?.reviewId
        : reviewsByRun.get(runId);
      if (reviewId) startedReviews.add(reviewId);
    }
  }

  const numberedRounds = [];
  let unknownRounds = 0;
  for (const reviewId of startedReviews) {
    const number = numbersByReview.get(reviewId);
    if (number) numberedRounds.push(number);
    else unknownRounds++;
  }
  numberedRounds.sort((a, b) => a.generation - b.generation || a.round - b.round);
  const fullReviews = [...publications.values()].filter(
    (type) => type === 'review.published',
  ).length;
  return {
    roundNumbers: [...numberedRounds.map(({ round }) => round), ...Array(unknownRounds).fill(null)],
    fullReviews,
    partialReviews: publications.size - fullReviews,
    findingKeys,
    repeatedFindingKeys,
    longestFindingStreak,
    fixRuns,
  };
}

function readReport(path, sessionId) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN');
    if (!db.prepare('SELECT 1 FROM review_groups WHERE id = ?').get(sessionId))
      throw new Error('Session ID not found');
    const tasks = db.prepare(`
      SELECT id AS taskId, json_extract(data, '$.state') AS state,
        coalesce(json_extract(data, '$.state') = 'paused'
          AND json_extract(data, '$.reason') = 'This task reached its review round limit'
          AND json_extract(data, '$.round') >= json_extract(data, '$.reviewRoundLimit'),
          0) AS heldAtReviewLimit
      FROM tasks WHERE json_extract(data, '$.groupId') = ? ORDER BY id
    `);
    const creations = db.prepare(`
      SELECT id AS marker, json_extract(result, '$.id') AS reviewId,
        json_extract(result, '$.revision.head') AS head,
        json_extract(result, '$.revision.base') AS base
      FROM operations WHERE task_id = ? AND status = 'done' AND id GLOB 'daddyloop:*'
      ORDER BY rowid
    `);
    const events = db.prepare(`
      SELECT e.run_id AS runId, e.type,
        json_extract(e.data, '$.operationId') AS operationId,
        json_extract(e.data, '$.reviewId') AS reviewId,
        CASE WHEN e.type = 'review.published'
          THEN json_extract(e.data, '$.snapshot.comments') END AS publishedComments,
        json_extract(e.data, '$.generation') AS generation,
        json_extract(e.data, '$.revision.head') AS revisionHead,
        json_extract(e.data, '$.revision.base') AS revisionBase,
        json_extract(e.data, '$.head') AS head,
        json_extract(e.data, '$.state') AS state,
        json_extract(e.data, '$.reason') AS reason,
        json_extract(e.data, '$.turnId') AS turnId,
        json_extract(e.data, '$.threadId') AS threadId,
        json_extract(e.data, '$.profile.engine') AS engine
      FROM events e
      WHERE e.task_id = ? AND e.type IN (
        'operation.started', 'operation.completed', 'operation.recovered', 'job.queued', 'session.attached',
        'review.published', 'review.findings_published', 'review.draft_archived',
        'revision.changed', 'task.state'
      ) ORDER BY e.id
    `);
    const jobs = db.prepare(`
      SELECT id,
        json_extract(data, '$.kind') AS kind,
        json_extract(data, '$.role') AS role,
        json_extract(data, '$.generation') AS generation,
        json_extract(data, '$.nativeReviewMarker') AS nativeReviewMarker,
        json_extract(data, '$.turnId') AS turnId,
        json_extract(data, '$.threadId') AS threadId,
        json_extract(data, '$.profile.engine') AS engine
      FROM jobs WHERE task_id = ?
    `);

    const completed = [];
    const open = [];
    for (const { taskId, state, heldAtReviewLimit } of tasks.iterate(sessionId)) {
      const row = {
        taskId,
        state,
        heldAtReviewLimit: Boolean(heldAtReviewLimit),
        ...countTask(taskId, events, creations, jobs),
      };
      (state === 'complete' ? completed : open).push(row);
    }
    const total = completed.reduce((sum, task) => sum + task.roundNumbers.length, 0);
    return {
      sessionId,
      completed,
      open,
      meanCompletedRounds: completed.length ? total / completed.length : null,
    };
  } finally {
    db.close();
  }
}

function usesWal(file) {
  const db = openSync(file, 'r');
  try {
    // SQLite header bytes 18 and 19 are the write and read format versions.
    const formats = Buffer.alloc(2);
    return (
      readSync(db, formats, 0, formats.length, 18) === 2 && formats[0] === 2 && formats[1] === 2
    );
  } finally {
    closeSync(db);
  }
}

function fileStamp(file) {
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeNs}`;
}

function reportFromFile(path, sessionId) {
  const file = realpathSync(path);
  const fileBefore = fileStamp(file);
  const shm = file + '-shm';
  const journal = file + '-journal';
  if (existsSync(shm) || existsSync(journal) || !usesWal(file)) return readReport(file, sessionId);

  // Give SQLite a private directory for rebuilding a missing WAL index.
  const wal = file + '-wal';
  const walBefore = fileStamp(wal);
  const dir = mkdtempSync(join(tmpdir(), 'daddy-review-snapshot-'));
  try {
    const copy = join(dir, 'snapshot.sqlite');
    copyFileSync(file, copy, constants.COPYFILE_FICLONE);
    if (walBefore) copyFileSync(wal, copy + '-wal', constants.COPYFILE_FICLONE);
    if (
      existsSync(shm) ||
      existsSync(journal) ||
      fileBefore !== fileStamp(file) ||
      walBefore !== fileStamp(wal)
    )
      throw new Error('The SQLite snapshot changed while copying. Run the report again.');
    return readReport(copy, sessionId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const [path, sessionId] = process.argv.slice(2);
if (!path || !sessionId || process.argv.length !== 4) {
  console.error('Usage: node scripts/review-rounds.mjs <sqlite> <session-id>');
  process.exitCode = 1;
} else {
  try {
    console.log(JSON.stringify(reportFromFile(path, sessionId), null, 2));
  } catch (error) {
    console.error(`review-rounds: ${error.message}`);
    process.exitCode = 1;
  }
}
