import { DatabaseSync } from 'node:sqlite';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function hasConfirmedStart({ turnId, engine, threadId }) {
  // Codex attaches a thread before turn/start confirms the turn.
  return Boolean(turnId || (engine === 'claude' && threadId));
}

function countTask(taskId, events, creations, jobs) {
  const publications = new Map();
  const taskJobs = jobs.all(taskId);
  const jobsById = new Map(taskJobs.map((job) => [job.id, job]));
  const startedRuns = new Set(taskJobs.filter(hasConfirmedStart).map((job) => job.id));
  const reviewsByRun = new Map();
  const draftsByMarker = new Map();
  const numbersByReview = new Map();
  for (const { marker, reviewId } of creations.iterate(taskId)) {
    const match = /^daddyloop:([^:]+):(\d+):(\d+)$/.exec(marker);
    if (!match || match[1] !== taskId || typeof reviewId !== 'string' || !reviewId) continue;
    const draft = { reviewId, generation: Number(match[2]), round: Number(match[3]) };
    draftsByMarker.set(marker, draft);
    if (!numbersByReview.has(reviewId)) numbersByReview.set(reviewId, draft);
  }

  // Older jobs lack a review marker. Replay the queue against the draft journal for those jobs.
  let activeReview;
  let pendingDraft;
  for (const event of events.iterate(taskId)) {
    switch (event.type) {
      case 'operation.started': {
        const draft = draftsByMarker.get(event.operationId);
        if (draft) pendingDraft = draft;
        break;
      }
      case 'operation.completed':
      case 'operation.recovered': {
        const reviewId = draftsByMarker.get(event.operationId)?.reviewId;
        if (reviewId && pendingDraft?.reviewId === reviewId) pendingDraft = undefined;
        if (reviewId && !publications.has(reviewId)) activeReview = reviewId;
        break;
      }
      case 'job.queued': {
        const job = jobsById.get(event.runId);
        if (job?.kind !== 'review' || job.role !== 'reviewer') break;
        // A done operation can lack its completion event after a restart.
        if (pendingDraft && pendingDraft.generation === job.generation) {
          activeReview = pendingDraft.reviewId;
          pendingDraft = undefined;
        }
        if (activeReview) reviewsByRun.set(job.id, activeReview);
        break;
      }
      case 'session.attached':
        if (hasConfirmedStart(event)) startedRuns.add(event.runId);
        break;
      case 'review.published':
      case 'review.findings_published':
        if (typeof event.reviewId !== 'string' || !event.reviewId) break;
        if (publications.get(event.reviewId) !== 'review.published')
          publications.set(event.reviewId, event.type);
      // Publication also ends the active draft.
      case 'review.draft_archived':
        if (activeReview === event.reviewId) activeReview = undefined;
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
      SELECT id AS marker, json_extract(result, '$.id') AS reviewId
      FROM operations WHERE task_id = ? AND status = 'done' AND id GLOB 'daddyloop:*'
      ORDER BY rowid
    `);
    const events = db.prepare(`
      SELECT e.run_id AS runId, e.type,
        json_extract(e.data, '$.operationId') AS operationId,
        json_extract(e.data, '$.reviewId') AS reviewId,
        json_extract(e.data, '$.turnId') AS turnId,
        json_extract(e.data, '$.threadId') AS threadId,
        json_extract(e.data, '$.profile.engine') AS engine
      FROM events e
      WHERE e.task_id = ? AND e.type IN (
        'operation.started', 'operation.completed', 'operation.recovered', 'job.queued', 'session.attached',
        'review.published', 'review.findings_published', 'review.draft_archived'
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

function reportFromFile(path, sessionId) {
  const file = realpathSync(path);
  const hasSidecars = () => existsSync(file + '-wal') || existsSync(file + '-shm');
  const before = statSync(file, { bigint: true });
  if (hasSidecars()) return readReport(file, sessionId);

  // A checkpointed WAL database would otherwise need writable sidecar files.
  const snapshot = pathToFileURL(file);
  snapshot.searchParams.set('immutable', '1');
  const report = readReport(snapshot, sessionId);
  const sidecarsAppeared = hasSidecars();
  const after = statSync(file, { bigint: true });
  if (sidecarsAppeared || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs)
    throw new Error('The SQLite snapshot changed during reading. Run the report again.');
  return report;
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
