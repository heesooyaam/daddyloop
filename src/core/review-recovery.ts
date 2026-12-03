import { createHash } from 'node:crypto';
import type { Store } from './store.js';
import {
  isTicket,
  sameRevision,
  type Revision,
  type ReviewComment,
  type ReviewFixAttempt,
  type ReviewHandle,
  type ReviewRecovery,
  type ReviewSnapshot,
  type Task,
} from './types.js';

export function findingKey(taskId: string, finding: ReviewComment) {
  const marker = finding.body.match(/<!-- (daddyloop:[^\s<>]+) -->\s*$/)?.[1] ?? finding.marker;
  const match = marker?.match(/^daddyloop:([^:]+):\d+:\d+:comment:([A-Za-z0-9_-]{1,64})$/);
  return match?.[1] === taskId ? match[2] : undefined;
}

export function feedbackFingerprint(snapshot: ReviewSnapshot) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        snapshot.body,
        snapshot.authorId,
        snapshot.comments
          .map((c) => [c.id, c.body, c.location, c.resolved])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      ]),
    )
    .digest('hex');
}

export function reviewTarget(task: Task) {
  if (isTicket(task) || !task.pr) return;
  const { provider, host, repo, number } = task.ref;
  const { branch, targetBranch, cloneUrl } = task.pr;
  return createHash('sha256')
    .update(JSON.stringify([provider, host, repo, number, branch, targetBranch, cloneUrl]))
    .digest('hex');
}

function releasedFeedback(
  store: Store,
  taskId: string,
  attempt: ReviewFixAttempt,
  allowPublicationFallback = true,
) {
  const run = attempt.feedbackRevision
    ? store.db
        .prepare(
          `SELECT json_extract(data,'$.snapshot') AS data FROM events
          WHERE task_id=? AND run_id=? AND type='author.conflict_feedback'
          AND json_extract(data,'$.reviewId')=? ORDER BY id DESC LIMIT 1`,
        )
        .get(taskId, attempt.runId, attempt.reviewId ?? '')
    : store.db
        .prepare(
          `SELECT data FROM events
          WHERE task_id=? AND run_id=? AND type='author.feedback_snapshot' ORDER BY id DESC LIMIT 1`,
        )
        .get(taskId, attempt.runId);
  let row = run;
  if (!row && allowPublicationFallback && !attempt.feedbackRevision && attempt.reviewId)
    row = store.db
      .prepare(
        "SELECT json_extract(data,'$.snapshot') AS data FROM events WHERE task_id=? AND type='review.published' AND json_extract(data,'$.reviewId')=? ORDER BY id DESC LIMIT 1",
      )
      .get(taskId, attempt.reviewId);
  if (typeof row?.data !== 'string') return;
  const snapshot: ReviewSnapshot | null = JSON.parse(row.data);
  if (
    snapshot?.status === 'published' &&
    Array.isArray(snapshot.comments) &&
    sameRevision(snapshot.revision, attempt.feedbackRevision ?? attempt.before)
  )
    return snapshot;
}

interface SavedFix {
  revision: Revision;
  head: string;
  reviewId?: string;
  feedbackRevision?: Revision;
  target?: string;
  branch?: string;
  targetBranch?: string;
  conflict?: boolean;
}

// A queued repair from before conflictFeedback was stored can recover its exact publication.
export function legacyConflictFeedback(store: Store, task: Task): Task['conflictFeedback'] {
  const feedback = task.feedback;
  if (feedback?.status !== 'published' || feedback.revision.head !== task.revision?.head)
    return null;
  const target = reviewTarget(task);
  if (!target) return null;
  const row = store.db
    .prepare(
      `WITH repair AS (
        SELECT id,data FROM events WHERE task_id=? AND type='revision.changed' ORDER BY id DESC LIMIT 1
      )
      SELECT publication.id, publication.type, publication.data
      FROM repair JOIN events publication ON publication.id=(
        SELECT max(id) FROM events WHERE task_id=? AND id<repair.id
      )
      WHERE json_extract(repair.data,'$.revision.head')=?
        AND EXISTS (SELECT 1 FROM events queued WHERE queued.task_id=publication.task_id
          AND queued.id>repair.id AND queued.type='task.state'
          AND json_extract(queued.data,'$.generation')=json_extract(repair.data,'$.generation')
          AND json_extract(queued.data,'$.previousState')='awaiting_publication'
          AND json_extract(queued.data,'$.reason')='Worker assigned to resolve the GitHub merge conflict')`,
    )
    .get(task.id, task.id, feedback.revision.head);
  if (row?.type !== 'review.published') return null;
  const { reviewId, snapshot } = JSON.parse(String(row.data)) as {
    reviewId?: string;
    snapshot?: ReviewSnapshot;
  };
  if (
    !reviewId ||
    snapshot?.status !== 'published' ||
    !snapshot.comments?.length ||
    !sameRevision(snapshot.revision, feedback.revision) ||
    snapshot.url !== feedback.url ||
    feedbackFingerprint(snapshot) !== feedbackFingerprint(feedback)
  )
    return null;
  if (
    historyMoved(
      store,
      task.id,
      Number(row.id),
      Number.MAX_SAFE_INTEGER,
      feedback.revision.head,
      target,
    )
  )
    return null;
  return { reviewId, snapshot };
}

export function fullConflictReview(
  store: Store,
  task: Task,
  feedback: NonNullable<Task['conflictFeedback']>,
): ReviewHandle | undefined {
  const marker = feedback.snapshot.body.match(/<!-- (daddyloop:[^\s<>]+) -->\s*$/)?.[1];
  if (!marker?.startsWith('daddyloop:' + task.id + ':')) return;
  const published = store.db
    .prepare(
      `SELECT json_extract(data,'$.snapshot') AS snapshot FROM events
      WHERE task_id=? AND type='review.published' AND json_extract(data,'$.reviewId')=?
      ORDER BY id DESC LIMIT 1`,
    )
    .get(task.id, feedback.reviewId);
  if (typeof published?.snapshot !== 'string') return;
  const original: ReviewSnapshot | null = JSON.parse(published.snapshot);
  if (
    original?.status === 'published' &&
    sameRevision(original.revision, feedback.snapshot.revision)
  )
    return {
      id: feedback.reviewId,
      marker,
      revision: original.revision,
      authorId: original.authorId,
    };
}

// The live PR check has already succeeded. Recover the save that produced the pending head.
export function legacySavedFixReceipt(store: Store, task: Task, original: Revision, head: string) {
  if (!sameRevision(task.revision, original) || !task.pr) return;
  const row = store.db
    .prepare(
      `SELECT e.id,e.data,j.data AS job FROM events e
      LEFT JOIN jobs j ON j.task_id=e.task_id AND j.id=e.run_id
      WHERE e.task_id=? AND e.type='author.fixes_saved' ORDER BY e.id DESC LIMIT 1`,
    )
    .get(task.id);
  if (typeof row?.job !== 'string') return;
  const job = JSON.parse(row.job);
  const saved: SavedFix = JSON.parse(String(row.data));
  const target = reviewTarget(task);
  if (
    job.role === 'author' &&
    job.kind === 'fix' &&
    Number.isInteger(job.generation) &&
    job.generation <= task.generation &&
    saved.head === head &&
    sameRevision(saved.revision, original) &&
    saved.branch === task.pr.branch &&
    saved.targetBranch === task.pr.targetBranch &&
    target &&
    (saved.target === undefined || saved.target === target) &&
    !historyMoved(store, task.id, Number(row.id), Number.MAX_SAFE_INTEGER, original.head, target)
  )
    return Number(row.id);
}

function historyMoved(
  store: Store,
  taskId: string,
  after: number,
  before: number,
  head: string,
  target: string,
) {
  return store.db
    .prepare(
      `SELECT 1 FROM events WHERE task_id=? AND id>? AND id<? AND
      (type='ticket.pr_connected' OR (type='revision.changed' AND (
        json_extract(data,'$.revision.head') IS NOT ? OR
        coalesce(json_extract(data,'$.target'),?) != ?
      ))) LIMIT 1`,
    )
    .get(taskId, after, before, head, target, target);
}

function confirmedFix(
  store: Store,
  task: Task,
  receipt: SavedFix,
  savedId: number,
  generation: number,
  cursor: number,
) {
  const direct = store.db
    .prepare(
      `SELECT id FROM events WHERE task_id=? AND id>? AND id<?
      AND type='author.fix_confirmed' AND json_extract(data,'$.receiptId')=?
      AND json_extract(data,'$.revision.head')=? ORDER BY id LIMIT 1`,
    )
    .get(task.id, savedId, cursor, savedId, receipt.head);
  if (direct || receipt.target !== undefined) return direct;
  // Older receipts record a successful push and the first subsequent provider observation.
  const target = reviewTarget(task)!;
  const legacy = store.db
    .prepare(
      `SELECT observed.id, json_extract(observed.data,'$.generation') AS generation,
        (SELECT min(sent.id) FROM events sent WHERE sent.task_id=observed.task_id
          AND sent.id>? AND sent.id<observed.id AND sent.type='author.submitted'
          AND json_extract(sent.data,'$.head')=? AND json_extract(sent.data,'$.pushed')=1) AS sent
      FROM events observed WHERE observed.id=(
        SELECT min(id) FROM events WHERE task_id=? AND type='revision.changed' AND id>? AND id<?
      ) AND json_extract(observed.data,'$.revision.head')=?
        AND coalesce(json_extract(observed.data,'$.target'),?)=?`,
    )
    .get(savedId, receipt.head, task.id, savedId, cursor, receipt.head, target, target);
  if (typeof legacy?.sent !== 'number' || typeof legacy.generation !== 'number') return;
  const gap = legacy.generation - generation - 1;
  if (gap === 0) return legacy;
  if (gap < 0) return;
  // Only paused and resumed submissions explain a generation gap in the old journal.
  const pauses = store.db
    .prepare(
      `SELECT count(DISTINCT json_extract(p.data,'$.generation')) AS count
      FROM events p JOIN events r ON r.task_id=p.task_id AND r.id>p.id AND r.id<?
        AND r.type='task.state' AND json_extract(r.data,'$.state')='awaiting_push'
        AND json_extract(r.data,'$.previousState')='paused'
        AND json_extract(r.data,'$.generation')=json_extract(p.data,'$.generation')
        AND json_extract(r.data,'$.head')=?
      WHERE p.task_id=? AND p.id>? AND p.type='task.state'
        AND json_extract(p.data,'$.state')='paused'
        AND json_extract(p.data,'$.previousState')='awaiting_push'
        AND json_extract(p.data,'$.head')=?
        AND json_extract(p.data,'$.generation')>? AND json_extract(p.data,'$.generation')<?`,
    )
    .get(
      legacy.sent,
      receipt.revision.head,
      task.id,
      savedId,
      receipt.revision.head,
      generation,
      legacy.generation,
    );
  if (pauses?.count === gap) return legacy;
}

/** Follow confirmed saves back to two corrections. Conflict resolution can connect them. */
export function repeatedReviewFindings(
  store: Store,
  task: Task,
  snapshot: ReviewSnapshot,
  conflictReview?: ReviewHandle,
): Omit<ReviewRecovery, 'runId'> | undefined {
  const review = conflictReview ?? task.review;
  if (
    task.kind !== 'code' ||
    task.reportOnly ||
    isTicket(task) ||
    task.partialReview ||
    !review ||
    !task.pr ||
    snapshot.status !== 'published' ||
    !sameRevision(snapshot.revision, review.revision) ||
    (conflictReview
      ? snapshot.revision.head !== task.revision?.head
      : task.fixingMergeConflict || !sameRevision(snapshot.revision, task.revision))
  )
    return;
  const last = task.reviewRecovery;
  // The worker consumes the whole publication and the accepted plan. Re-entering
  // with the same evidence must not elect a different subset of its findings.
  if (
    last &&
    last.reviewId === review.id &&
    sameRevision(last.revision, snapshot.revision) &&
    last.branch === task.pr.branch &&
    last.targetBranch === task.pr.targetBranch &&
    last.fingerprint === feedbackFingerprint(snapshot)
  )
    return;
  let keys = [
    ...new Set(
      snapshot.comments.map((c) => findingKey(task.id, c)).filter((k): k is string => !!k),
    ),
  ];
  const attempts: ReviewFixAttempt[] = [];
  let head = snapshot.revision.head;
  let cursor = Number.MAX_SAFE_INTEGER;
  const seen = new Set([head]);
  const recentHeads = new Set([head]);
  const target = reviewTarget(task)!;
  const saved = store.db
    .prepare(`SELECT e.id,e.data,e.run_id,json_extract(j.data,'$.generation') AS generation FROM events e JOIN jobs j ON j.id=e.run_id AND j.task_id=e.task_id
    WHERE e.task_id=? AND e.id<? AND e.type='author.fixes_saved' AND json_extract(e.data,'$.head')=?
    AND json_extract(e.data,'$.revision.head')!=? AND json_extract(j.data,'$.kind')='fix' AND json_extract(j.data,'$.role')='author'
    ORDER BY e.id DESC LIMIT 1`);
  while (keys.length && attempts.length < 2) {
    const row = saved.get(task.id, cursor, head, head);
    if (!row) return;
    const receipt: SavedFix = JSON.parse(String(row.data));
    if (seen.has(receipt.revision.head)) return;
    if (
      receipt.target !== undefined
        ? receipt.target !== target
        : receipt.targetBranch !== task.pr.targetBranch || receipt.branch !== task.pr.branch
    )
      return;
    const confirmed = confirmedFix(
      store,
      task,
      receipt,
      Number(row.id),
      Number(row.generation),
      cursor,
    );
    if (!confirmed) return;
    if (historyMoved(store, task.id, Number(confirmed.id), cursor, receipt.head, target)) return;
    const attempt: ReviewFixAttempt = {
      runId: String(row.run_id),
      before: receipt.revision,
      after: receipt.head,
      reviewId: receipt.reviewId,
      ...(receipt.feedbackRevision && { feedbackRevision: receipt.feedbackRevision }),
    };
    if (!receipt.conflict || receipt.feedbackRevision) {
      const prior = releasedFeedback(store, task.id, attempt, receipt.target === undefined);
      if (!prior || (receipt.conflict && prior.revision.head !== receipt.revision.head)) return;
      const earlier = new Set(prior.comments.map((c) => findingKey(task.id, c)));
      keys = keys.filter((k) => earlier.has(k));
      attempts.push(attempt);
    }
    if (attempts.length <= 1) recentHeads.add(attempt.before.head);
    seen.add(attempt.before.head);
    head = attempt.before.head;
    cursor = Number(row.id);
  }
  if (attempts.length !== 2) return;
  if (
    last &&
    last.branch === task.pr.branch &&
    last.targetBranch === task.pr.targetBranch &&
    recentHeads.has(last.revision.head)
  )
    keys = keys.filter((k) => !last.criteria.includes(k));
  if (!keys.length) return;
  return {
    reviewId: review.id,
    revision: snapshot.revision,
    branch: task.pr.branch,
    targetBranch: task.pr.targetBranch,
    fingerprint: feedbackFingerprint(snapshot),
    criteria: keys.sort(),
    attempts: attempts.reverse(),
  };
}

/** Recover a previously completed handoff on stores affected by repeated planning. */
export function completedArchitectPlan(store: Store, task: Task, recovery: ReviewRecovery) {
  const row = store.db
    .prepare(
      `
    SELECT p.data AS receipt, q.data AS request, m.data AS message, p.run_id AS runId
    FROM events p
    JOIN jobs j ON j.id=p.run_id AND j.task_id=p.task_id AND j.status='completed'
    JOIN jobs original ON original.id=? AND original.task_id=p.task_id
    JOIN events q ON q.run_id=j.id AND q.task_id=p.task_id AND q.type='review.architect_requested'
    JOIN messages m ON m.id=j.id AND m.task_id=p.task_id
    WHERE p.task_id=? AND p.type='review.architect_planned'
      AND json_extract(j.data,'$.kind')='plan'
      AND json_extract(j.data,'$.generation')=json_extract(original.data,'$.generation')
      AND json_extract(p.data,'$.reviewId')=? AND json_extract(p.data,'$.criteria')=?
      AND NOT EXISTS (SELECT 1 FROM messages n WHERE n.task_id=p.task_id AND n.rowid>m.rowid
        AND json_extract(n.data,'$.sender')='user')
    ORDER BY p.id DESC LIMIT 1
  `,
    )
    .get(recovery.runId, task.id, recovery.reviewId, JSON.stringify(recovery.criteria));
  if (!row) return;
  const receipt = JSON.parse(String(row.receipt));
  const request = JSON.parse(String(row.request));
  const message = JSON.parse(String(row.message));
  if (
    !sameRevision(receipt.revision, recovery.revision) ||
    request.reviewId !== recovery.reviewId ||
    !sameRevision(request.revision, recovery.revision) ||
    JSON.stringify(request.attempts) !== JSON.stringify(recovery.attempts) ||
    message.role !== 'author' ||
    message.sender !== 'agent' ||
    message.runId !== row.runId ||
    typeof message.text !== 'string' ||
    !message.text.trim()
  )
    return;
  if (receipt.fingerprint !== undefined) {
    if (receipt.fingerprint !== recovery.fingerprint) return;
  } else {
    // Old receipts predate fingerprints. Require the original published snapshot,
    // the same worker commit edges and the original job generation as evidence.
    const publication = store.db
      .prepare(
        `SELECT json_extract(data,'$.snapshot') AS snapshot
      FROM events WHERE task_id=? AND type='review.published' AND json_extract(data,'$.reviewId')=?
      ORDER BY id DESC LIMIT 1`,
      )
      .get(task.id, recovery.reviewId);
    if (typeof publication?.snapshot !== 'string') return;
    const published: ReviewSnapshot = JSON.parse(publication.snapshot);
    if (
      published.status !== 'published' ||
      !sameRevision(published.revision, recovery.revision) ||
      feedbackFingerprint(published) !== recovery.fingerprint
    )
      return;
  }
  return { runId: String(row.runId), text: message.text.trim() as string };
}

export function recoveryEvidence(store: Store, task: Task, recovery: ReviewRecovery) {
  // Keep all source references in the journal. Share a compact sample per revision in this turn.
  const excerptSize = Math.min(
    740,
    Math.floor(2100 / Math.max(1, Math.min(recovery.criteria.length, 8))),
  );
  const findings = (snapshot: ReviewSnapshot | undefined) =>
    snapshot?.comments
      .flatMap((c) => {
        const key = findingKey(task.id, c);
        return key && recovery.criteria.includes(key)
          ? [{ key, id: c.id, url: c.url, body: c.body.slice(0, excerptSize) }]
          : [];
      })
      .slice(0, 8);
  return {
    criteria: recovery.criteria,
    fixes: recovery.attempts.map((a) => {
      const review = releasedFeedback(store, task.id, a);
      return {
        from: a.before.head,
        to: a.after,
        review: review?.url,
        findings: findings(review),
        workerReport: store.messageById(task.id, a.runId)?.text.slice(0, 1200),
      };
    }),
    current: {
      revision: recovery.revision,
      review: task.feedback?.url,
      summary: task.feedback?.body.slice(0, 1000),
      findings: findings(task.feedback),
    },
  };
}

/** Send only relevant excerpts from other visible plans, never sibling review/agent conversations. */
export function relatedArchitecturePlans(task: Task, siblings: Task[]) {
  const own = [
    task.requirements,
    task.source?.body,
    task.planning?.result?.text,
    ...(task.feedback?.status === 'published'
      ? task.feedback.comments.map((c) => c.location?.path + ' ' + c.body)
      : []),
  ].join(' ');
  const names = new Set(
    own.match(/(?:[\w@.-]+\/)+[\w.-]+\.[a-z]{1,8}\b|\b[A-Z]\w+\.[a-z]\w+/g) ?? [],
  );
  const candidates = siblings.flatMap((other) => {
    if (
      other.id === task.id ||
      other.state === 'complete' ||
      other.ref.host !== task.ref.host ||
      other.ref.repo !== task.ref.repo ||
      other.workspaceId !== task.workspaceId
    )
      return [];
    const linked =
      task.dependsOn?.includes(other.id) ||
      other.dependsOn?.includes(task.id) ||
      task.parentTaskId === other.id ||
      other.parentTaskId === task.id;
    const plan = other.reviewRecovery?.plan ?? other.planning?.result?.text ?? other.requirements;
    const hits = [...names].filter((n) => plan.includes(n));
    if (!linked && !hits.length) return [];
    const lines = plan.split('\n').filter((l) => hits.some((n) => l.includes(n)));
    return [
      {
        id: other.id,
        title: other.title,
        shared: hits.slice(0, 5),
        excerpt: (lines.length ? lines.join('\n') : plan).slice(0, 640),
        score: (linked ? 100 : 0) + hits.length,
      },
    ];
  });
  return candidates
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, 3)
    .map(({ score, ...plan }) => plan);
}
