import { DatabaseSync } from 'node:sqlite';

function countTask(taskId, events, creations) {
  const startedReviews = new Set();
  const publications = new Map();
  const fixRuns = new Set();
  const reviewsByRun = new Map();
  const draftsByMarker = new Map();
  const numbersByReview = new Map();
  for (const { marker, reviewId } of creations.iterate(taskId)) {
    const match = /^daddyloop:([^:]+):(\d+):(\d+)$/.exec(marker);
    if (!match || match[1] !== taskId || typeof reviewId !== 'string' || !reviewId) continue;
    const [, , generation, round] = match;
    draftsByMarker.set(marker, reviewId);
    if (!numbersByReview.has(reviewId))
      numbersByReview.set(reviewId, { generation: Number(generation), round: Number(round) });
  }

  let activeReview;
  for (const event of events.iterate(taskId)) {
    switch (event.type) {
      case 'operation.completed':
      case 'operation.recovered': {
        const reviewId = draftsByMarker.get(event.operationId);
        if (reviewId && !publications.has(reviewId)) activeReview = reviewId;
        break;
      }
      case 'job.queued':
        // Bind before admission so a later draft cannot relabel a previous run.
        if (event.kind === 'review' && event.role === 'reviewer' && activeReview)
          reviewsByRun.set(event.runId, activeReview);
        break;
      case 'session.attached': {
        // Codex also attaches the thread before turn/start confirms the turn.
        const started = event.turnId || (event.engine === 'claude' && event.threadId);
        if (!started) break;
        if (event.kind === 'fix' && event.role === 'author') fixRuns.add(event.runId);
        const reviewId = reviewsByRun.get(event.runId);
        if (reviewId) startedReviews.add(reviewId);
        break;
      }
      case 'review.published':
      case 'review.findings_published':
        if (typeof event.reviewId !== 'string' || !event.reviewId) break;
        if (publications.get(event.reviewId) !== 'review.published')
          publications.set(event.reviewId, event.type);
        startedReviews.add(event.reviewId);
        if (activeReview === event.reviewId) activeReview = undefined;
        break;
      case 'review.draft_archived':
        if (activeReview === event.reviewId) activeReview = undefined;
        break;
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
    fixRuns: fixRuns.size,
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
        json_extract(e.data, '$.profile.engine') AS engine,
        json_extract(j.data, '$.kind') AS kind,
        json_extract(j.data, '$.role') AS role
      FROM events e LEFT JOIN jobs j ON j.id = e.run_id AND j.task_id = e.task_id
      WHERE e.task_id = ? AND e.type IN (
        'operation.completed', 'operation.recovered', 'job.queued', 'session.attached',
        'review.published', 'review.findings_published', 'review.draft_archived'
      ) ORDER BY e.id
    `);

    const completed = [];
    const open = [];
    for (const { taskId, state, heldAtReviewLimit } of tasks.iterate(sessionId)) {
      const row = {
        taskId,
        state,
        heldAtReviewLimit: Boolean(heldAtReviewLimit),
        ...countTask(taskId, events, creations),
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

const [path, sessionId] = process.argv.slice(2);
if (!path || !sessionId || process.argv.length !== 4) {
  console.error('Usage: node scripts/review-rounds.mjs <sqlite> <session-id>');
  process.exitCode = 1;
} else {
  try {
    console.log(JSON.stringify(readReport(path, sessionId), null, 2));
  } catch (error) {
    console.error(`review-rounds: ${error.message}`);
    process.exitCode = 1;
  }
}
