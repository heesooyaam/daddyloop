import {
  feedbackRecheckReason,
  targetDivergenceRecheckReason,
  conflictTimeoutRetryReason,
  staleConflictPreparationReason,
  unconfirmedFix,
} from './pr-routing.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { tag, type ReviewProvider } from '../providers/provider.js';
import { draftFingerprint, publishContentKey } from './broker.js';
import { matchesRecordedReplyText as matchesReplyText } from './security.js';
import type { Store } from './store.js';
import { codexQuotaFailure } from './agent-quota.js';
import {
  isTicket,
  requestsHumanInput,
  prRef,
  type PullRequest,
  sameRevision,
  type AgentResult,
  type Revision,
  type ReviewComment,
  type Job,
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

export function publishedFixFeedback(task: Task, job: Job) {
  if (job.kind !== 'fix') return;
  const feedback =
    task.fixingMergeConflict && task.conflictFeedback !== undefined
      ? task.conflictFeedback?.snapshot
      : task.feedback;
  if (feedback?.status === 'published') return feedback;
}

export function feedbackFingerprint(snapshot: ReviewSnapshot, includeSummary = true) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        includeSummary ? snapshot.body : undefined,
        snapshot.authorId,
        snapshot.comments
          .map((c) => [c.id, c.body, c.location, c.resolved])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      ]),
    )
    .digest('hex');
}

export function publishedFeedbackForFingerprint(
  task: Task,
  snapshot: ReviewSnapshot,
  fingerprint: string,
): ReviewSnapshot | undefined {
  if (feedbackFingerprint(snapshot) === fingerprint) return snapshot;
  const handle = task.review;
  // The older adapters already scoped published notes to the handle's owner.
  // Check that binding before comparing the snapshot in their stored format.
  if (
    (task.ref.provider === 'gitlab' || task.ref.provider === 'arcadia') &&
    handle?.authorId &&
    snapshot.authorId === handle.authorId &&
    snapshot.status === 'published' &&
    sameRevision(snapshot.revision, handle.revision) &&
    snapshot.body.includes(tag(handle.marker))
  ) {
    const legacy = { ...snapshot, authorId: undefined };
    if (feedbackFingerprint(legacy) === fingerprint) return legacy;
  }
}

export function reviewTarget(task: Task) {
  if (isTicket(task) || !task.pr) return;
  const { provider, host, repo, number } = task.ref;
  const { branch, targetBranch, cloneUrl } = task.pr;
  return createHash('sha256')
    .update(JSON.stringify([provider, host, repo, number, branch, targetBranch, cloneUrl]))
    .digest('hex');
}

export function historicalPublicationChangeKey(
  task: Task,
  pr: PullRequest,
  handle: ReviewHandle,
  snapshot: ReviewSnapshot,
) {
  return (
    'repair.historical-publication:' +
    JSON.stringify([
      task.id,
      prRef(task),
      pr.branch,
      pr.targetBranch,
      pr.targetCloneUrl,
      handle.id,
      handle.revision,
      feedbackFingerprint(snapshot),
    ])
  );
}

// A missing ID can be an incomplete response. Only explicit changes can
// invalidate the archived reference across subsequent reads.
export async function readHistoricalPublication(
  store: Store,
  task: Task,
  pr: PullRequest,
  provider: ReviewProvider,
  handle: ReviewHandle,
  original: ReviewSnapshot,
) {
  const key = historicalPublicationChangeKey(task, pr, handle, original);
  if (store.setting(key) === true) return;
  // Record the need for a full read even if the CI repair is skipped on retry.
  store.setSetting(key, 'incomplete');
  if (provider.reviewAccount && (await provider.reviewAccount()) !== handle.authorId) return;

  const originalComments = new Map(original.comments.map((comment) => [comment.id, comment]));
  const matchesIdentity = (snapshot: ReviewSnapshot) =>
    snapshot.authorId === handle.authorId && sameRevision(snapshot.revision, handle.revision);
  const observeHeader = (snapshot: ReviewSnapshot) => {
    if (!matchesIdentity(snapshot)) return false;
    const published = snapshot.status === 'published';
    if (snapshot.dismissed || (published && snapshot.body !== original.body))
      store.setSetting(key, true);
    return published;
  };
  const observeComments = (comments: ReviewComment[]) => {
    if (
      comments.some((comment) => {
        const before = originalComments.get(comment.id);
        return (
          !before ||
          before.body !== comment.body ||
          !isDeepStrictEqual(before.location, comment.location) ||
          before.resolved !== comment.resolved
        );
      })
    )
      store.setSetting(key, true);
  };
  let published = false;
  const snapshot = await provider.getReview(prRef(task), handle, {
    observeHeader: (header) => {
      published = observeHeader(header);
    },
    observeComments: (comments) => {
      if (published) observeComments(comments);
    },
  });
  if (!observeHeader(snapshot)) return;
  observeComments(snapshot.comments);
  if (store.setting(key) === true) return;
  const seen = new Set(snapshot.comments.map((comment) => comment.id));
  const incomplete = original.comments.some(({ id }) => !seen.has(id));
  if (provider.reviewAccount && (await provider.reviewAccount()) !== handle.authorId) return;
  if (incomplete || store.setting(key) === true) return;
  if (store.setting(key) === 'incomplete') store.setSetting(key, false);
  return snapshot;
}

export function savedCorrectionPublication(
  store: Store,
  task: Task,
  feedback: ReviewSnapshot,
  conflictOnly = false,
) {
  if (!savedCorrectionRun(store, { ...task, feedback }, true, conflictOnly)) return;
  return identifyPublishedFeedback(store, task, feedback);
}

// Identify the native publication for validation. A matching ID alone
// does not authorize handing its findings to a worker.
export function identifyPublishedFeedback(store: Store, task: Task, feedback: ReviewSnapshot) {
  const fingerprint = feedbackFingerprint(feedback);
  const matches = (snapshot?: ReviewSnapshot) =>
    snapshot?.status === 'published' &&
    sameRevision(snapshot.revision, feedback.revision) &&
    feedbackFingerprint(snapshot) === fingerprint;
  const ids = new Set<string>();
  const archive = 'review.archive:' + task.id + ':';
  for (const row of store.db
    .prepare(
      "SELECT data FROM events WHERE task_id=? AND type IN ('review.published','review.findings_published')",
    )
    .all(task.id)) {
    const publication = JSON.parse(String(row.data)) as {
      reviewId?: string;
      snapshot?: ReviewSnapshot;
      revision?: ReviewFixAttempt['before'];
    };
    if (
      publication.reviewId &&
      (matches(publication.snapshot) ||
        (sameRevision(publication.revision, feedback.revision) &&
          matches(store.setting<ReviewSnapshot>(archive + publication.reviewId))))
    )
      ids.add(publication.reviewId);
  }
  // A review published externally before worker admission may only have
  // the archived snapshot and the original creation receipt.
  for (const row of store.db
    .prepare("SELECT id,result FROM operations WHERE task_id=? AND status='done' AND id GLOB ?")
    .all(task.id, 'daddyloop:' + task.id + ':*')) {
    const handle = JSON.parse(String(row.result)) as ReviewHandle | null;
    if (
      handle?.id &&
      handle.marker === row.id &&
      handle.authorId === feedback.authorId &&
      sameRevision(handle.revision, feedback.revision) &&
      matches(store.setting<ReviewSnapshot>(archive + handle.id))
    )
      ids.add(handle.id);
  }
  if (ids.size === 1)
    return {
      id: [...ids][0]!,
      marker: '',
      revision: feedback.revision,
      authorId: feedback.authorId,
    };
}

export function savedCorrectionRun(
  store: Store,
  task: Task,
  includeConfirmedAncestor = false,
  conflictOnly = false,
) {
  const { feedback, revision, pr } = task;
  if (feedback?.status !== 'published' || !revision || !pr) return;
  const fingerprint = feedbackFingerprint(feedback);
  const publishedFeedback = feedback;
  const reviewed = publishedFeedback.revision;
  const { branch, targetBranch } = pr;
  const saves = store.db.prepare(
    `SELECT id,run_id,data FROM events WHERE task_id=? AND type='author.fixes_saved'
     AND json_extract(data,'$.head')=? AND json_extract(data,'$.revision.head')!=?
     AND (json_extract(data,'$.branch') IS NULL OR json_extract(data,'$.branch')=?)
     AND (json_extract(data,'$.targetBranch') IS NULL OR json_extract(data,'$.targetBranch')=?)
     AND id>? AND id<?
     ORDER BY id DESC`,
  );
  const priorPublication = store.db.prepare(
    `SELECT id,type,data FROM events WHERE task_id=? AND id<?
     AND type IN ('review.published','review.findings_published')
     ORDER BY id DESC LIMIT 1`,
  );
  const includedSave = store.db.prepare(
    `SELECT saved.id,saved.run_id,saved.data FROM events included
     JOIN events saved ON saved.id=json_extract(included.data,'$.receipt')
       AND saved.task_id=included.task_id AND saved.type='author.fixes_saved'
       AND json_extract(saved.data,'$.head')=json_extract(included.data,'$.saved')
       AND json_extract(saved.data,'$.revision.head')!=json_extract(saved.data,'$.head')
     WHERE included.task_id=? AND included.type='author.confirmed_fix_included'
       AND json_extract(included.data,'$.head')=?
       AND json_extract(saved.data,'$.branch')=? AND json_extract(saved.data,'$.targetBranch')=?
       AND saved.id>? AND saved.id<included.id AND included.id<?
     ORDER BY included.id DESC LIMIT 1`,
  );
  const candidates = (head: string, after = 0, before = Number.MAX_SAFE_INTEGER) =>
    saves.all(task.id, head, head, branch, targetBranch, after, before);
  type SavedReceipt = ReturnType<typeof candidates>[number];
  function matchesPublication(receipt: SavedReceipt): boolean {
    let edge = receipt;
    while (typeof edge.run_id === 'string') {
      const saved = JSON.parse(String(edge.data)) as {
        revision: ReviewFixAttempt['before'];
        reviewId?: string;
        feedbackHead?: string | null;
        feedbackRevision?: Revision;
        target?: string;
        feedbackFingerprint?: string;
        branch?: string;
        targetBranch?: string;
        conflict?: boolean;
      };
      if (saved.target !== undefined && saved.target !== reviewTarget(task)) return false;
      if (typeof saved.feedbackHead === 'string') {
        if (
          saved.feedbackHead !== reviewed.head ||
          (saved.feedbackRevision && !sameRevision(saved.feedbackRevision, reviewed)) ||
          saved.feedbackFingerprint !== fingerprint
        )
          return false;
        if (!conflictOnly || saved.conflict) return true;
      }

      const eventId = Number(edge.id);
      // A pure conflict repair can report its merge to the next reviewer.
      // It cannot claim to have resolved findings from a different review.
      if (saved.feedbackHead === null) {
        if (!saved.conflict) return false;
        if (saved.revision.head === reviewed.head) {
          const publication = priorPublication.get(task.id, eventId);
          if (publication?.type !== 'review.published' || typeof publication.data !== 'string')
            return false;
          const { snapshot } = JSON.parse(publication.data) as { snapshot?: ReviewSnapshot };
          return (
            snapshot?.status === 'published' &&
            !snapshot.comments.length &&
            sameRevision(snapshot.revision, reviewed) &&
            feedbackFingerprint(snapshot) === fingerprint
          );
        }
      }
      if (saved.revision.head === reviewed.head) {
        if (conflictOnly && !saved.conflict) return false;
        const published =
          releasedFeedback(
            store,
            task.id,
            {
              runId: edge.run_id,
              before: saved.revision,
              reviewId: saved.reviewId,
              feedbackRevision: saved.feedbackRevision,
            },
            true,
            eventId,
          ) ??
          (saved.conflict &&
          !saved.reviewId &&
          saved.branch === branch &&
          saved.targetBranch === targetBranch
            ? legacyCorrectionConflictFeedback(
                store,
                task.id,
                edge.run_id,
                saved.revision,
                publishedFeedback,
                eventId,
                priorPublication.get(task.id, eventId),
              )
            : undefined);
        return (
          !!published &&
          sameRevision(published.revision, reviewed) &&
          feedbackFingerprint(published) === fingerprint
        );
      }
      // Old CI repairs did not record the feedback they inherited. Follow a
      // saved predecessor only within the same branch and publication interval.
      if (saved.reviewId || saved.branch !== branch || saved.targetBranch !== targetBranch)
        return false;
      const publication = priorPublication.get(task.id, eventId);
      const after = Number(publication?.id ?? 0);
      const [direct] = candidates(saved.revision.head, after, eventId);
      const predecessor =
        direct ??
        includedSave.get(task.id, saved.revision.head, branch, targetBranch, after, eventId);
      if (!predecessor) return false;
      edge = predecessor;
    }
    return false;
  }
  for (const receipt of candidates(revision.head)) {
    if (typeof receipt.run_id === 'string' && matchesPublication(receipt)) return receipt.run_id;
  }
  if (includeConfirmedAncestor) {
    const publication = priorPublication.get(task.id, Number.MAX_SAFE_INTEGER);
    const predecessor = includedSave.get(
      task.id,
      revision.head,
      branch,
      targetBranch,
      Number(publication?.id ?? 0),
      Number.MAX_SAFE_INTEGER,
    );
    if (typeof predecessor?.run_id === 'string' && matchesPublication(predecessor))
      return predecessor.run_id;
  }
}

function legacyCorrectionConflictFeedback(
  store: Store,
  taskId: string,
  runId: string,
  revision: ReviewFixAttempt['before'],
  feedback: ReviewSnapshot,
  saveEventId: number,
  publication?: { id?: unknown; type?: unknown; data?: unknown },
) {
  if (typeof publication?.data !== 'string') return;
  const publishedAt = Number(publication.id);
  const published = JSON.parse(publication.data) as {
    snapshot?: ReviewSnapshot;
    reviewId?: string;
    revision?: ReviewFixAttempt['before'];
    comments?: number;
  };
  if (!published.reviewId) return;
  const snapshot = publication.type === 'review.published' ? published.snapshot : feedback;
  if (snapshot?.status !== 'published' || !snapshot.comments.length) return;
  if (
    publication.type === 'review.findings_published' &&
    (!sameRevision(published.revision, snapshot.revision) ||
      published.comments !== snapshot.comments.length ||
      !confirmedPartialContent(store, taskId, published.reviewId, snapshot, publishedAt))
  )
    return;

  // Follow the assignment while it still belongs to this publication and
  // source head. Preparing a newer target does not replace the source review.
  const history = store.db
    .prepare(
      `SELECT id,at,type,run_id,data FROM events WHERE task_id=? AND id>? AND id<?
     AND type IN ('revision.changed','task.state','job.queued','conflict.timeout_retry',
       'message.created','job.completed','job.failed','job.cancelled','author.feedback_snapshot','author.conflict_checkpoint')
     ORDER BY id`,
    )
    .iterate(taskId, publishedAt, saveEventId);
  const savedAt = store.db.prepare('SELECT at FROM events WHERE id=?').get(saveEventId)?.at;
  let state = 'awaiting_publication';
  let pinned = snapshot.revision;
  let pendingPin: { revision: ReviewFixAttempt['before']; generation: number } | undefined;
  let conflict = false;
  let needsCheckpoint = false;
  const queuedFixes = new Map<string, number>();
  const latestFixAttempt = new Map<string, string>();
  const queuedChats = new Map<string, number>();
  const seenQueuedRuns = new Set<string>();
  const jobRecord = store.db.prepare('SELECT data FROM jobs WHERE task_id=? AND id=?');
  const lastFailure = store.db.prepare(
    "SELECT id FROM events WHERE task_id=? AND run_id=? AND type='job.failed' AND id>? AND id<? ORDER BY id DESC LIMIT 1",
  );
  const nextTransition = store.db.prepare(
    "SELECT id FROM events WHERE task_id=? AND type='task.state' AND id>? AND id<? ORDER BY id LIMIT 1",
  );
  const lastQueue = store.db.prepare(
    "SELECT id FROM events WHERE task_id=? AND run_id=? AND type='job.queued' AND id>? AND id<? ORDER BY id DESC LIMIT 1",
  );
  const lastClaim = store.db.prepare(
    `SELECT id FROM events WHERE task_id=? AND run_id=? AND type='job.chat_claimed' AND id>? AND id<?
     AND json_extract(data,'$.generation')=? ORDER BY id DESC LIMIT 1`,
  );
  const chatActivity = store.db.prepare(
    `SELECT id,at,type FROM events WHERE task_id=? AND run_id=? AND id>? AND id<?
     AND type IN ('session.attached','runtime.item','runtime.text','runtime.diagnostic',
       'runtime.error','runtime.usage','runtime.result','runtime.permission_requested',
       'tool.started','tool.completed','tool.failed')
     ORDER BY id DESC`,
  );
  const chatMessage = store.db.prepare(
    `SELECT id,at FROM events WHERE task_id=? AND run_id=? AND id>? AND id<?
     AND type='message.created' AND json_extract(data,'$.messageId')=run_id ORDER BY id DESC LIMIT 1`,
  );
  const readJob = (id: string) => {
    const row = jobRecord.get(taskId, id);
    if (typeof row?.data === 'string') return JSON.parse(row.data) as Job;
  };
  let ordinaryRun: string | undefined;
  let admitted = false;
  let taskGeneration: number | undefined;
  let pausedGeneration: number | undefined;
  let pauseEvent: number | undefined;
  let taskReason: string | undefined;
  let pausedReason: string | undefined;
  let restoringFix = false;
  let latestFix: string | undefined;
  const timedOutRevisions: ReviewFixAttempt['before'][] = [];
  let restoredMerge: string | undefined;
  let timeout: { previous: string; replacement?: string } | undefined;
  let lastChatReply: string | undefined;
  let lastQueuedRun: string | undefined;
  let chatInput:
    | {
        chat?: string;
        fix: string;
        reason: string;
        at: string;
        stateEvent: number;
        confirmed: boolean;
        question?: boolean;
        awaitingResumedReply?: boolean;
        requiresRecordedReply?: boolean;
      }
    | undefined;
  let pausedChatInput: typeof chatInput;
  let resumedChatId: string | undefined;
  const cancelledFixes = new Set<string>();
  const carriedReplies = new Map<
    string,
    NonNullable<ReturnType<Store['recordedAgentReply']>> & { saved: AgentResult }
  >();
  const fixGenerationMatches = () =>
    !latestFix || queuedFixes.get(latestFix) === readJob(latestFix)?.generation;
  const assignedFixCanRun = () =>
    state === 'fixing' || (state === 'needs_input' && chatInput?.confirmed);
  const chatRanAt = (job: Job, at: string) =>
    job.kind === 'chat' &&
    job.generation === taskGeneration &&
    queuedChats.get(job.id) === taskGeneration &&
    job.startedAt &&
    job.startedAt <= at &&
    (!job.finishedAt || job.finishedAt >= at);
  const failureInAttempt = (job: Job, stateEvent: number) => {
    const terminal = lastFailure.get(taskId, job.id, publishedAt, saveEventId);
    if (!terminal || Number(terminal.id) <= stateEvent) return;
    const attempt = lastQueue.get(taskId, job.id, publishedAt, Number(terminal.id));
    if (!attempt || Number(attempt.id) >= stateEvent) return;
    const claimed = lastClaim.get(taskId, job.id, Number(attempt.id), saveEventId, job.generation);
    const claimId = Math.max(Number(claimed?.id ?? 0), job.chatClaimEventId ?? 0);
    if (claimId > Number(attempt.id)) {
      // The claimed run must also have ended in this transition's interval.
      // An exchanged failure pair may otherwise attest a different transition.
      const next = nextTransition.get(taskId, stateEvent, Number(terminal.id));
      return claimId < stateEvent && !next
        ? { terminalId: terminal.id, observedStart: true }
        : undefined;
    }
    // A replay of deferredResult never starts a model turn during this attempt.
    if (job.deferredResult)
      return {
        terminalId: terminal.id,
        observedStart: false,
        deferredRead: !!lastQueue.get(taskId, job.id, publishedAt, Number(attempt.id)),
      };
    // Older rows can retain a turn ID from before a lost requeue event.
    // Activity after the transition (even beyond its alleged terminal event)
    // rules out that candidate instead of lending it an earlier turn's start.
    const activity = chatActivity.all(taskId, job.id, Number(attempt.id), saveEventId);
    if (activity.some(({ id }) => Number(id) >= stateEvent)) return;
    // A retained queue event may belong to an earlier retry. Only work
    // strictly after the recorded start can distinguish attempts without a claim.
    const currentActivity = activity.filter(
      ({ at }) => job.startedAt && String(at) > job.startedAt,
    );
    return {
      terminalId: terminal.id,
      observedStart: currentActivity.some(({ type }) => type !== 'session.attached'),
      attachmentOnly: currentActivity.some(({ type }) => type === 'session.attached'),
    };
  };
  const failedChatAt = (at: string, reason: string, stateEvent: number) => {
    const observed: string[] = [];
    const possible: { id: string; attachmentOnly?: boolean; deferredRead?: boolean }[] = [];
    for (const id of queuedChats.keys()) {
      const job = readJob(id);
      if (job?.status !== 'failed' || job.error !== reason || !chatRanAt(job, at)) continue;
      const attempt = failureInAttempt(job, stateEvent);
      if (!attempt) continue;
      if (attempt.observedStart) observed.push(id);
      else possible.push({ id, ...attempt });
    }
    // At equal timestamps, a deferred PR read can have no model activity in
    // this attempt. Prefer the run that actually recorded work before the state.
    if (!observed.length) {
      // An attachment alone can predate an unrecorded requeue. It only
      // distinguishes this failure from retries known to be PR reads.
      const attached = possible.filter((candidate) => candidate.attachmentOnly);
      if (
        attached.length === 1 &&
        possible.every((candidate) => candidate.attachmentOnly || candidate.deferredRead)
      )
        return attached[0].id;
    }
    const candidates = observed.length ? observed : possible.map(({ id }) => id);
    return candidates.length === 1 ? candidates[0] : undefined;
  };
  const sameReply = (saved: AgentResult, reply: { result: AgentResult; structured: boolean }) =>
    saved.checkedHead === reply.result.checkedHead &&
    saved.status === reply.result.status &&
    matchesReplyText(saved.summary, reply.result.summary, reply.structured) &&
    matchesReplyText(saved.question ?? '', reply.result.question ?? '', reply.structured);
  const acceptedReply = (id: string, before: number) =>
    store.recordedAgentReply(taskId, id, before) ?? carriedReplies.get(id);
  const transferDeferredReply = (previous: Job, next: string, before: number) => {
    const saved = previous.deferredResult;
    const source = saved && acceptedReply(previous.id, before);
    if (source && sameReply(saved, source)) carriedReplies.set(next, { ...source, saved });
  };
  const replyFor = (id: string, before: number, reason?: string) => {
    const source = acceptedReply(id, before);
    if (!source) return;
    const carried = carriedReplies.get(id);
    const job = readJob(id);
    if (!job || job.generation !== queuedChats.get(id)) return;
    const delivered = store.recordedDelivery(job, before, publishedAt);
    if (!delivered)
      return carried || store.replyPredatesAttempt(job, source, before) ? undefined : source;
    if (!delivered.result || store.replyPredatesAttempt(job, delivered, before)) return;
    if (carried || source.structured)
      return sameReply(carried?.saved ?? source.result, delivered) ? delivered : undefined;
    if (
      source.result.status !== delivered.result.status ||
      source.result.checkedHead !== delivered.result.checkedHead
    )
      return;
    const message = store.messageById(taskId, id);
    if (
      !message ||
      !matchesReplyText(message.text, source.result.summary, source.structured) ||
      !matchesReplyText(message.text, delivered.result.summary, delivered.structured)
    )
      return;
    const acceptedQuestion = source.result.question ?? '';
    const deliveredQuestion = delivered.result.question ?? '';
    if (
      acceptedQuestion === deliveredQuestion ||
      (reason !== undefined &&
        matchesReplyText(reason, acceptedQuestion, source.structured) &&
        matchesReplyText(reason, deliveredQuestion, delivered.structured))
    )
      return delivered;
  };
  const recordedChatReply = (input: NonNullable<typeof chatInput>, job: Job) => {
    if (!chatRanAt(job, input.at)) return;
    const message = store.messageById(taskId, job.id);
    if (message?.sender !== 'agent' || message.runId !== job.id || message.role !== job.role)
      return;
    const reply = replyFor(job.id, input.stateEvent, input.reason);
    const result = reply?.result;
    if (
      result &&
      (result.status === 'incomplete' || result.status === 'needs_input') &&
      result.checkedHead === pinned.head &&
      matchesReplyText(input.reason, result.question || result.summary, reply.structured) &&
      matchesReplyText(message.text, result.summary, reply.structured)
    )
      return result;
  };
  const confirmRecordedCompletion = (input: NonNullable<typeof chatInput>) => {
    const job = input.chat && readJob(input.chat);
    if (
      !job ||
      job.status !== 'completed' ||
      !job.finishedAt ||
      typeof savedAt !== 'string' ||
      job.finishedAt > savedAt
    )
      return;
    const result = recordedChatReply(input, job);
    if (result) {
      input.confirmed = true;
      input.question = requestsHumanInput(result);
    }
  };
  const interruptedChatReply = (input: NonNullable<typeof chatInput>) => {
    const job = input.chat && readJob(input.chat);
    return job && job.status === 'cancelled' && recordedChatReply(input, job);
  };
  const confirmResumedCompletion = (before: number, at: unknown) => {
    if (!chatInput?.awaitingResumedReply || !chatInput.chat) return;
    const job = readJob(chatInput.chat);
    if (
      job?.kind !== 'chat' ||
      job.status !== 'completed' ||
      job.generation !== taskGeneration ||
      queuedChats.get(job.id) !== taskGeneration ||
      !job.startedAt ||
      !job.finishedAt ||
      typeof at !== 'string' ||
      job.finishedAt > at
    )
      return;
    const receipt = chatMessage.get(taskId, job.id, chatInput.stateEvent, before);
    if (!receipt || job.startedAt > String(receipt.at) || job.finishedAt < String(receipt.at))
      return;
    const message = store.messageById(taskId, job.id);
    const reply = replyFor(job.id, Number(receipt.id));
    const result = reply?.result;
    if (
      message?.sender === 'agent' &&
      message.role === job.role &&
      message.runId === job.id &&
      reply &&
      result?.status === 'completed' &&
      result.checkedHead === pinned.head &&
      matchesReplyText(message.text, result.summary, reply.structured)
    ) {
      chatInput.confirmed = true;
      chatInput.awaitingResumedReply = false;
    }
  };
  const rememberTimeout = () => {
    if (!timedOutRevisions.some((revision) => sameRevision(revision, pinned)))
      timedOutRevisions.push(pinned);
  };
  const fingerprint = feedbackFingerprint(snapshot);
  for (const event of history) {
    const data = JSON.parse(String(event.data));
    if (timeout && event.type !== (timeout.replacement ? 'conflict.timeout_retry' : 'job.queued'))
      return;
    if (event.type === 'task.state' || (event.type === 'job.queued' && data.replaces))
      confirmResumedCompletion(Number(event.id), event.at);
    const precedingChatReply = lastChatReply;
    lastChatReply = undefined;
    switch (event.type) {
      case 'revision.changed': {
        if (pendingPin || restoredMerge || data.revision?.head !== snapshot.revision.head) return;
        if (conflict && (!fixGenerationMatches() || data.generation !== (taskGeneration ?? -1) + 1))
          return;
        // A failed preparation can return to an earlier, proven timed-out merge.
        const previous = latestFix && readJob(latestFix);
        if (
          conflict &&
          previous &&
          previous.status === 'failed' &&
          previous.startedAt &&
          previous.generation === taskGeneration &&
          latestFix &&
          queuedFixes.get(latestFix) === taskGeneration
        ) {
          if (
            state === 'needs_input' &&
            previous.errorCode === 'workspace_diverged' &&
            timedOutRevisions.some((revision) => sameRevision(revision, data.revision)) &&
            !sameRevision(pinned, data.revision)
          )
            restoredMerge = latestFix;
        }
        pendingPin = data;
        queuedFixes.clear();
        latestFixAttempt.clear();
        queuedChats.clear();
        chatInput = undefined;
        pausedChatInput = undefined;
        resumedChatId = undefined;
        latestFix = undefined;
        ordinaryRun = undefined;
        break;
      }
      case 'task.state': {
        if (data.head && data.head !== snapshot.revision.head) return;
        // A resumed job's row can reflect a later replacement. The pause and
        // requeue prove this generation. Compare the row when the job leaves it.
        if (
          conflict &&
          !restoringFix &&
          (data.state === 'paused' ||
            (data.state === 'needs_input' &&
              !(
                (assignedFixCanRun() || chatInput?.awaitingResumedReply) &&
                data.previousState === state &&
                data.generation === taskGeneration
              ))) &&
          !fixGenerationMatches()
        )
          return;
        const resumedFix = restoringFix;
        restoringFix = false;
        if (resumedFix) {
          if (data.generation !== pausedGeneration) return;
          if (pausedChatInput) {
            if (data.state !== 'needs_input' || data.reason !== pausedReason || !latestFix) return;
            const awaitingResumedReply = !pausedChatInput.confirmed;
            if (awaitingResumedReply && !resumedChatId) return;
            chatInput = {
              ...pausedChatInput,
              chat: awaitingResumedReply ? resumedChatId : pausedChatInput.chat,
              fix: latestFix,
              awaitingResumedReply,
            };
          } else if (data.state !== 'fixing') return;
          pausedChatInput = undefined;
          resumedChatId = undefined;
        } else {
          if (data.state === 'paused') {
            pausedReason = taskReason;
            pauseEvent = Number(event.id);
          }
          // Session resume can requeue the fix while restoring the chat's input request.
          pausedChatInput =
            data.state === 'paused' &&
            state === 'needs_input' &&
            chatInput &&
            (chatInput.confirmed ||
              (data.reason === 'Paused with the session' &&
                (chatInput.awaitingResumedReply || interruptedChatReply(chatInput))))
              ? chatInput
              : undefined;
          const outcomeChat =
            data.state === 'needs_input'
              ? (precedingChatReply ??
                failedChatAt(String(event.at), data.reason, Number(event.id)))
              : undefined;
          const resumedChatReply =
            chatInput?.awaitingResumedReply && outcomeChat === chatInput.chat;
          const unrelatedOutcome =
            chatInput?.awaitingResumedReply && data.state === 'needs_input' && !resumedChatReply;
          const nextChatInput =
            conflict &&
            data.state === 'needs_input' &&
            (assignedFixCanRun() || resumedChatReply) &&
            data.previousState === state &&
            data.generation === taskGeneration &&
            latestFix
              ? {
                  chat: outcomeChat,
                  fix: latestFix,
                  reason: data.reason,
                  at: String(event.at),
                  stateEvent: Number(event.id),
                  confirmed: false,
                  requiresRecordedReply: resumedChatReply,
                }
              : undefined;
          // Startup can restore inputRequest from the last queued run, repeating the
          // state event after that run has already finished and its answer was recorded.
          const restoredQuestion =
            nextChatInput &&
            !nextChatInput.chat &&
            chatInput?.question &&
            chatInput.chat === lastQueuedRun &&
            chatInput.reason === nextChatInput.reason &&
            chatInput.fix === nextChatInput.fix;
          if (!restoredQuestion && !unrelatedOutcome) {
            chatInput = nextChatInput;
            if (chatInput) confirmRecordedCompletion(chatInput);
          }
        }
        taskReason = data.reason;
        if (data.state === 'fixing') {
          if (
            data.reason ===
            'Continuing conflict resolution in the saved worker copy after a timeout'
          ) {
            if (pendingPin && restoredMerge) {
              if (pendingPin.generation !== data.generation) return;
              pinned = pendingPin.revision;
              pendingPin = undefined;
              timeout = { previous: restoredMerge };
            } else if (!resumedFix) {
              if (
                !conflict ||
                pendingPin ||
                !latestFix ||
                data.generation !== taskGeneration ||
                !fixGenerationMatches()
              )
                return;
              timeout = { previous: latestFix };
            }
          } else if (data.reason === 'Worker assigned to resolve the GitHub merge conflict') {
            restoredMerge = undefined;
            if (pendingPin) {
              if (pendingPin.generation !== data.generation) return;
              pinned = pendingPin.revision;
              pendingPin = undefined;
              if (!conflict && state !== 'awaiting_publication') {
                if (!admitted) return;
                needsCheckpoint = true;
              }
            } else if (!conflict) return;
            conflict = true;
          } else if (pendingPin || conflict) return;
        } else if (pendingPin || (data.state !== 'paused' && data.state !== 'needs_input')) return;
        state = data.state;
        taskGeneration = data.generation;
        pausedGeneration = state === 'paused' ? data.generation : undefined;
        break;
      }
      case 'job.queued': {
        if (typeof event.run_id === 'string') {
          // A deferred run keeps its row and place in the creation order.
          if (seenQueuedRuns.has(event.run_id) && !data.replaces) break;
          seenQueuedRuns.add(event.run_id);
          lastQueuedRun = event.run_id;
        }
        const chat = data.kind === 'chat';
        const fix = data.kind === 'fix' && data.role === 'author';
        if (!chat && !fix) break;
        if (typeof event.run_id !== 'string') {
          if (fix) return;
          break;
        }
        const job = readJob(event.run_id);
        let replaced = false;
        const replacingRestoredChat =
          chat && chatInput?.awaitingResumedReply && chatInput.chat === data.replaces;
        const replacingAssignedFix =
          fix && chatInput?.awaitingResumedReply && chatInput.fix === data.replaces;
        if (
          (assignedFixCanRun() ||
            (chat && chatInput?.awaitingResumedReply) ||
            replacingAssignedFix) &&
          typeof data.replaces === 'string'
        ) {
          // Reconfiguring an active turn moves the queued fixes in the same transaction.
          const previous = readJob(data.replaces);
          if (
            previous?.status === 'cancelled' &&
            previous.startedAt &&
            previous.role === data.role &&
            previous.kind === data.kind &&
            job?.role === previous.role &&
            job.kind === previous.kind &&
            (!replacingRestoredChat || job.input === previous.input) &&
            job.firstAttemptId === (previous.firstAttemptId ?? previous.id) &&
            job.generation > previous.generation &&
            taskGeneration === previous.generation &&
            (chat ? queuedChats : queuedFixes).get(previous.id) === previous.generation
          ) {
            // The replacement can itself move later. Its generation here comes
            // from the interrupted run, whose generation stopped changing.
            const generation = previous.generation + 1;
            for (const queue of [queuedFixes, queuedChats])
              for (const [id, queuedGeneration] of queue) {
                if (id !== previous.id && queuedGeneration === previous.generation)
                  queue.set(id, generation);
              }
            taskGeneration = generation;
            replaced = true;
          }
        }
        if (chat) {
          if (replaced && replacingRestoredChat && chatInput) {
            const previous = readJob(data.replaces);
            if (previous) transferDeferredReply(previous, event.run_id, Number(event.id));
            chatInput.chat = event.run_id;
          }
          if (state === 'paused' && pausedChatInput && !pausedChatInput.confirmed) {
            const previous = pausedChatInput.chat && readJob(pausedChatInput.chat);
            if (
              previous &&
              previous.status === 'cancelled' &&
              job?.kind === 'chat' &&
              job.role === previous.role &&
              job.input === previous.input &&
              job.firstAttemptId === (previous.firstAttemptId ?? previous.id) &&
              typeof pausedGeneration === 'number' &&
              queuedChats.get(previous.id) === pausedGeneration - 1
            ) {
              resumedChatId = job.id;
              if (pauseEvent !== undefined) transferDeferredReply(previous, job.id, pauseEvent);
            }
          }
          if (typeof taskGeneration === 'number') queuedChats.set(event.run_id, taskGeneration);
          break;
        }
        if (pendingPin || job?.role !== 'author' || job.kind !== 'fix') return;
        if (timeout) {
          // The scheduler journals the queue entry before the timeout link.
          if (!job.timeoutRetry || data.replaces) return;
          timeout.replacement = event.run_id;
          break;
        }
        if (job.timeoutRetry && !job.firstAttemptId) return;
        const firstAttempt = job.firstAttemptId ?? job.id;
        if (state === 'paused') {
          // Session resume carries the last attempt into the pause's generation.
          // Its firstAttemptId still identifies the original job after further pauses.
          const previousId = latestFixAttempt.get(firstAttempt);
          const previous = previousId && readJob(previousId);
          if (
            typeof pausedGeneration !== 'number' ||
            !previousId ||
            queuedFixes.get(previousId) !== pausedGeneration - 1 ||
            !previous ||
            previous.status !== 'cancelled' ||
            previous.generation !== pausedGeneration - 1 ||
            (pausedChatInput && previousId !== pausedChatInput.fix)
          )
            return;
          restoringFix = true;
        } else if (
          (!assignedFixCanRun() && !(replacingAssignedFix && replaced)) ||
          (job.firstAttemptId && !replaced)
        )
          return;
        if (typeof taskGeneration !== 'number') return;
        queuedFixes.set(event.run_id, taskGeneration);
        if (chatInput && replaced && chatInput.fix === data.replaces) chatInput.fix = event.run_id;
        latestFix = event.run_id;
        latestFixAttempt.set(firstAttempt, event.run_id);
        if (!conflict) {
          ordinaryRun = event.run_id;
          admitted = false;
        }
        break;
      }
      case 'conflict.timeout_retry': {
        if (
          !timeout?.replacement ||
          event.run_id !== timeout.replacement ||
          data.previousRun !== timeout.previous ||
          taskGeneration === undefined
        )
          return;
        const previous = readJob(timeout.previous);
        if (
          previous?.role !== 'author' ||
          previous.kind !== 'fix' ||
          !previous.startedAt ||
          previous.status !== 'failed' ||
          (restoredMerge
            ? previous.errorCode !== 'workspace_diverged' ||
              previous.generation !== taskGeneration - 1
            : previous.errorCode !== 'run_timeout' ||
              previous.generation !== taskGeneration ||
              queuedFixes.get(timeout.previous) !== taskGeneration)
        )
          return;
        // The retry and the failed job are committed together. Worker may stop
        // before writing the separate job.failed event.
        if (!restoredMerge) rememberTimeout();
        queuedFixes.set(timeout.replacement, taskGeneration);
        latestFixAttempt.set(timeout.replacement, timeout.replacement);
        latestFix = timeout.replacement;
        timeout = undefined;
        restoredMerge = undefined;
        break;
      }
      case 'message.created': {
        if (
          typeof event.run_id === 'string' &&
          data.messageId === event.run_id &&
          queuedChats.has(event.run_id)
        ) {
          const message = store.messageById(taskId, event.run_id);
          if (message?.sender === 'agent' && message.runId === event.run_id)
            lastChatReply = event.run_id;
        }
        break;
      }
      case 'job.completed':
      case 'job.failed': {
        if (typeof event.run_id !== 'string') break;
        const job = readJob(event.run_id);
        if (
          event.type === 'job.failed' &&
          conflict &&
          job?.kind === 'fix' &&
          job.status === 'failed' &&
          job.errorCode === 'run_timeout' &&
          job.startedAt &&
          queuedFixes.get(job.id) === job.generation
        )
          rememberTimeout();
        if (!chatInput || chatInput.confirmed || !job) break;
        if (
          chatInput.awaitingResumedReply &&
          event.type === 'job.completed' &&
          job.id === chatInput.chat
        ) {
          confirmResumedCompletion(Number(event.id), event.at);
          break;
        }
        if (!chatRanAt(job, chatInput.at)) break;
        const completed =
          event.type === 'job.completed'
            ? event.run_id === chatInput.chat &&
              job.status === 'completed' &&
              (chatInput.requiresRecordedReply || acceptedReply(job.id, chatInput.stateEvent)
                ? !!job.finishedAt &&
                  job.finishedAt <= String(event.at) &&
                  !!recordedChatReply(chatInput, job)
                : true)
            : event.run_id === chatInput.chat &&
              job.status === 'failed' &&
              data.error === chatInput.reason &&
              job.error === data.error &&
              // Engine and Worker can both journal a failure. The terminal
              // receipt identifies its ordered transition even at equal times.
              failureInAttempt(job, chatInput.stateEvent)?.terminalId === event.id;
        if (completed) chatInput.confirmed = true;
        break;
      }
      case 'job.cancelled': {
        if (typeof event.run_id === 'string' && data.kind === 'fix')
          cancelledFixes.add(event.run_id);
        break;
      }
      case 'author.feedback_snapshot':
        if (!conflict && event.run_id === ordinaryRun)
          admitted =
            data.status === 'published' &&
            sameRevision(data.revision, snapshot.revision) &&
            feedbackFingerprint(data) === fingerprint;
        break;
      case 'author.conflict_checkpoint':
        if (conflict && queuedFixes.size && data.head && sameRevision(data.revision, pinned))
          needsCheckpoint = false;
        break;
    }
  }
  confirmResumedCompletion(saveEventId, savedAt);
  const savedGeneration = queuedFixes.get(runId);
  if (
    (state === 'fixing' ||
      (state === 'needs_input' && chatInput?.confirmed && chatInput.fix === runId)) &&
    conflict &&
    !timeout &&
    !restoredMerge &&
    !cancelledFixes.has(runId) &&
    !needsCheckpoint &&
    !pendingPin &&
    savedGeneration !== undefined &&
    readJob(runId)?.generation === savedGeneration &&
    sameRevision(pinned, revision)
  )
    return snapshot;
}

function confirmedPartialContent(
  store: Store,
  taskId: string,
  reviewId: string,
  snapshot: ReviewSnapshot,
  publishedAt: number,
) {
  const operation = store.db
    .prepare(
      `SELECT result FROM operations WHERE task_id=? AND status='done'
     AND id=json_extract(result,'$.marker') AND json_extract(result,'$.id')=?`,
    )
    .get(taskId, reviewId);
  if (typeof operation?.result !== 'string') return false;
  const handle = JSON.parse(operation.result) as ReviewHandle;
  if (
    !handle.authorId ||
    handle.authorId !== snapshot.authorId ||
    handle.revision.head !== snapshot.revision.head ||
    store.setting<string>(publishContentKey({ ...handle, revision: snapshot.revision })) !==
      draftFingerprint(snapshot)
  )
    return false;
  const confirmed = store.db.prepare(
    `SELECT 1 FROM operations o JOIN events e ON e.task_id=o.task_id
     AND json_extract(e.data,'$.operationId')=o.id
     WHERE o.task_id=? AND o.status='done' AND (o.id GLOB ? OR o.id GLOB ?)
       AND json_extract(o.result,'$.id')=? AND json_extract(o.result,'$.body')=?
       AND e.type IN ('operation.completed','operation.recovered') AND e.id<? LIMIT 1`,
  );
  return snapshot.comments.every(({ id, body }) =>
    confirmed.get(
      taskId,
      handle.marker + ':comment:*',
      handle.marker + ':*:edit_comment:*',
      id,
      body,
      publishedAt,
    ),
  );
}

function releasedFeedback(
  store: Store,
  taskId: string,
  attempt: Pick<ReviewFixAttempt, 'runId' | 'before' | 'reviewId' | 'feedbackRevision'>,
  allowPublicationFallback = true,
  beforeEvent = Number.MAX_SAFE_INTEGER,
) {
  const run = store.db
    .prepare(
      `SELECT CASE type WHEN 'author.conflict_feedback' THEN json_extract(data,'$.snapshot')
        ELSE data END AS data FROM events
      WHERE task_id=? AND run_id=? AND id<? AND (
        type='author.feedback_snapshot' OR (
          type='author.conflict_feedback' AND json_extract(data,'$.reviewId')=?
        )
      ) ORDER BY id DESC LIMIT 1`,
    )
    .get(
      taskId,
      attempt.runId,
      beforeEvent,
      attempt.feedbackRevision ? (attempt.reviewId ?? '') : '',
    );
  let row = run;
  if (!row && allowPublicationFallback && !attempt.feedbackRevision && attempt.reviewId)
    row = store.db
      .prepare(
        "SELECT json_extract(data,'$.snapshot') AS data FROM events WHERE task_id=? AND type='review.published' AND json_extract(data,'$.reviewId')=? AND id<? ORDER BY id DESC LIMIT 1",
      )
      .get(taskId, attempt.reviewId, beforeEvent);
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
  resultRunId?: string;
  reviewId?: string;
  feedbackRevision?: Revision;
  target?: string;
  branch?: string;
  targetBranch?: string;
  conflict?: boolean;
  feedbackHead?: string | null;
  feedbackFingerprint?: string;
}

interface RepairEvent {
  id: number;
  type: string;
  data: string;
}

export function legacyConflictFeedback(store: Store, task: Task): Task['conflictFeedback'] {
  const feedback = task.feedback;
  const target = reviewTarget(task);
  if (!target || feedback?.status !== 'published' || feedback.revision.head !== task.revision?.head)
    return null;
  const publication = legacyRepairPublication(store, task);
  if (!publication || publication.type !== 'review.published') return null;
  const { reviewId, snapshot } = JSON.parse(publication.data) as {
    reviewId?: string;
    snapshot?: ReviewSnapshot;
  };
  if (
    !reviewId ||
    snapshot?.status !== 'published' ||
    !snapshot.comments?.length ||
    !sameRevision(snapshot.revision, feedback.revision) ||
    snapshot.url !== feedback.url ||
    feedbackFingerprint(snapshot) !== feedbackFingerprint(feedback) ||
    historyMoved(
      store,
      task.id,
      publication.id,
      Number.MAX_SAFE_INTEGER,
      feedback.revision.head,
      target,
    )
  )
    return null;
  return { reviewId, snapshot };
}

function legacyRepairPublication(store: Store, task: Task): RepairEvent | undefined {
  const revisions = store.db.prepare(`SELECT id,type,data FROM events
    WHERE task_id=? AND type='revision.changed' AND id<? ORDER BY id DESC LIMIT 1`);
  const preceding = store.db.prepare(`SELECT id,type,data FROM events
    WHERE task_id=? AND id<? ORDER BY id DESC LIMIT 1`);
  const preparationState = store.db.prepare(`SELECT data FROM events
    WHERE task_id=? AND id>? AND type='task.state' ORDER BY id LIMIT 1`);
  let cursor = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const row = revisions.get(task.id, cursor) as RepairEvent | undefined;
    if (!row) return;
    const { revision, generation } = JSON.parse(row.data);
    if (revision?.head !== task.revision?.head) return;
    const state = preparationState.get(task.id, row.id);
    if (typeof state?.data !== 'string') return;
    const queued = JSON.parse(state.data);
    if (
      queued.generation !== generation ||
      queued.reason !== 'Worker assigned to resolve the GitHub merge conflict'
    )
      return;
    if (queued.previousState === 'awaiting_publication')
      return preceding.get(task.id, row.id) as RepairEvent | undefined;

    const checkpoint = store.db
      .prepare(
        `SELECT data FROM events
      WHERE task_id=? AND id>? AND id<? AND type='author.conflict_checkpoint'
      ORDER BY id LIMIT 1`,
      )
      .get(task.id, row.id, cursor);
    if (typeof checkpoint?.data === 'string') {
      const saved = JSON.parse(checkpoint.data);
      if (
        !task.conflictCheckpoint ||
        saved.head !== task.conflictCheckpoint ||
        !sameRevision(saved.revision, revision)
      )
        return;
      const admission = store.db
        .prepare(
          `SELECT admitted.id,admitted.data FROM events admitted
        JOIN jobs j ON j.task_id=admitted.task_id AND j.id=admitted.run_id
        WHERE admitted.task_id=? AND admitted.type='author.feedback_snapshot' AND admitted.id<?
          AND json_extract(j.data,'$.role')='author' AND json_extract(j.data,'$.kind')='fix'
          AND json_extract(j.data,'$.generation')=?
          AND j.id=(
            SELECT q.run_id FROM events q WHERE q.task_id=admitted.task_id AND q.type='job.queued'
              AND q.id<? AND json_extract(q.data,'$.role')='author'
              AND json_extract(q.data,'$.kind')='fix' ORDER BY q.id DESC LIMIT 1
          ) ORDER BY admitted.id DESC LIMIT 1`,
        )
        .get(task.id, row.id, generation - 1, row.id);
      if (typeof admission?.data !== 'string' || !task.feedback) return;
      const admitted: ReviewSnapshot = JSON.parse(admission.data);
      if (
        admitted.status !== 'published' ||
        !sameRevision(admitted.revision, task.feedback.revision) ||
        feedbackFingerprint(admitted) !== feedbackFingerprint(task.feedback)
      )
        return;
      return store.db
        .prepare(
          `SELECT id,type,data FROM events WHERE task_id=? AND id<?
        AND type IN ('review.published','review.findings_published') ORDER BY id DESC LIMIT 1`,
        )
        .get(task.id, admission.id) as RepairEvent | undefined;
    }

    // Only a failed preparation of the same source can lead back to an earlier assignment.
    if (queued.previousState !== 'needs_input') return;
    const previous = legacyPreparationFailure(store, task, row.id, generation - 1);
    if (!previous || previous.head !== revision.head) return;
    cursor = row.id;
  }
}

function legacyPreparationFailure(store: Store, task: Task, until: number, generation: number) {
  const priorState = store.db.prepare(`SELECT id,data FROM events WHERE task_id=? AND id<?
    AND type='task.state' ORDER BY id DESC LIMIT 1`);
  let cursor = until;
  for (;;) {
    const row = priorState.get(task.id, cursor);
    if (typeof row?.data !== 'string') return;
    const state = JSON.parse(row.data);
    if (
      state.generation !== generation ||
      state.state !== 'needs_input' ||
      !staleConflictPreparationReason(state.reason)
    )
      return;
    if (state.previousState === 'fixing') return { ...state, id: Number(row.id) };
    if (state.previousState !== undefined || state.head !== undefined || !task.groupId) return;

    const pause = priorState.get(task.id, row.id);
    if (typeof pause?.data !== 'string') return;
    const paused = JSON.parse(pause.data);
    if (
      paused.state !== 'paused' ||
      paused.reason !== 'Paused with the session' ||
      paused.generation !== generation ||
      !sessionPauseRestored(store, task.groupId, Number(pause.id), Number(row.id), cursor)
    )
      return;
    cursor = Number(pause.id);
    generation--;
  }
}

export function conflictReviewHandle(
  store: Store,
  task: Task,
  feedback: NonNullable<Task['conflictFeedback']>,
): { review: ReviewHandle; complete: boolean } | undefined {
  const { snapshot, reviewId } = feedback;
  const published = store.db
    .prepare(
      `SELECT type,data FROM events WHERE task_id=?
    AND type IN ('review.published','review.findings_published')
    AND json_extract(data,'$.reviewId')=? ORDER BY id DESC LIMIT 1`,
    )
    .get(task.id, reviewId);
  if (typeof published?.data !== 'string') return;
  const evidence = JSON.parse(published.data);
  const complete = published.type === 'review.published';
  const revision = complete ? evidence.snapshot?.revision : evidence.revision;
  if (snapshot.status !== 'published' || !sameRevision(snapshot.revision, revision)) return;
  const reviewMarker = (body: string | undefined) =>
    body?.match(/<!-- (daddyloop:[^\s<>]+) -->\s*$/)?.[1];
  const marker =
    feedback.marker || reviewMarker(complete ? evidence.snapshot?.body : snapshot.body);
  const markerOwner =
    task.ref.provider === 'github' && marker
      ? store.db
          .prepare(
            `SELECT json_extract(result,'$.id') AS id FROM operations
             WHERE task_id=? AND id=? AND status='done' AND json_extract(result,'$.marker')=id`,
          )
          .get(task.id, marker)?.id
      : undefined;
  const ownMarker =
    marker?.startsWith('daddyloop:' + task.id + ':') &&
    (markerOwner === undefined || markerOwner === reviewId)
      ? marker
      : '';
  const keyedFinding =
    complete && snapshot.comments.find((comment) => findingKey(task.id, comment));
  const findingMarker = keyedFinding && (reviewMarker(keyedFinding.body) ?? keyedFinding.marker);
  // Only a publication tied to this saved ID and revision establishes completeness.
  // Read a markerless snapshot by native ID and recover the original marker from its findings.
  return {
    review: {
      id: reviewId,
      marker: ownMarker || (findingMarker ? findingMarker.split(':comment:')[0] : ''),
      revision,
      authorId: snapshot.authorId,
    },
    complete,
  };
}

export function legacyRemovalIds(store: Store, taskId: string) {
  return new Map(
    store.decisions(taskId).flatMap(({ commentId, reason, outcome }) =>
      commentId && ['withdrawn', 'deferred', 'rejected'].includes(outcome)
        ? [
            [
              createHash('sha256')
                .update(JSON.stringify({ id: commentId, reason, outcome }))
                .digest('hex'),
              commentId,
            ] as const,
          ]
        : [],
    ),
  );
}

function confirmedPartialComments(
  store: Store,
  taskId: string,
  marker: string,
  publicationId: number,
  count: unknown,
  snapshot: ReviewSnapshot,
  fingerprint: string | undefined,
) {
  if (typeof count !== 'number' || count <= 0) return;
  const expectedCount = count;
  if (!fingerprint) return;
  if (snapshot.comments.length === count && draftFingerprint(snapshot) === fingerprint)
    return snapshot.comments;

  // A finished write can survive a restart before its completion event. The
  // publication fingerprint decides which of the recorded versions was sent.
  const writes = store.db
    .prepare(
      `SELECT o.id,o.request,o.result,min(CASE WHEN e.type='operation.started' THEN e.id END) AS first,
      max(CASE WHEN e.type IN ('operation.completed','operation.recovered') THEN e.id END) AS finished
      FROM operations o LEFT JOIN events e
      ON e.task_id=o.task_id AND json_extract(e.data,'$.operationId')=o.id
      AND e.type IN ('operation.started','operation.completed','operation.recovered')
      WHERE o.task_id=? AND o.status='done' AND (e.id<? OR e.id IS NULL)
      AND (o.id GLOB ? OR o.id GLOB ? OR o.id GLOB ?)
      GROUP BY o.id
      ORDER BY coalesce(max(CASE WHEN e.type IN ('operation.completed','operation.recovered')
        THEN e.id END), min(e.id))`,
    )
    .all(
      taskId,
      publicationId,
      marker + ':comment:*',
      marker + ':*:edit_comment:*',
      marker + ':*:remove_comment:*',
    );
  function editions(ordered: typeof writes) {
    const versions = new Map<string, ReviewComment[]>();
    let removed: ReturnType<typeof legacyRemovalIds> | undefined;
    for (const write of ordered) {
      const comment = JSON.parse(String(write.result)) as ReviewComment | null;
      const [scope, tool] = String(write.id)
        .slice(marker.length + 1)
        .split(':');
      if (scope !== 'comment' && tool === 'remove_comment') {
        if (write.first === null && write.finished === null) continue;
        removed ??= legacyRemovalIds(store, taskId);
        const id = comment?.id ?? removed.get(String(write.request));
        if (!id) return;
        versions.delete(id);
      } else {
        if (typeof comment?.id !== 'string' || typeof comment.body !== 'string') return;
        const candidates = versions.get(comment.id) ?? [];
        const earlier = candidates.findIndex(
          (candidate) =>
            candidate.body === comment.body &&
            JSON.stringify(candidate.location) === JSON.stringify(comment.location),
        );
        if (earlier !== -1) candidates.splice(earlier, 1);
        candidates.push(comment);
        versions.set(comment.id, candidates);
      }
    }

    return [...versions.values()];
  }
  const candidates = editions(writes) ?? [];
  const startedOrder = [...writes].sort((a, b) => Number(a.first) - Number(b.first));
  // Provider writes and response delivery can complete in different orders.
  const completed = candidates.map((choices) => choices.at(-1)!);
  const started = editions(startedOrder)?.map((choices) => choices.at(-1)!);
  const matches = (comments: ReviewComment[]) =>
    draftFingerprint({ ...snapshot, comments }) === fingerprint;
  // Recover the published fingerprint before the caller overlays fresh texts.
  const missingCount = expectedCount - snapshot.comments.length;
  const visible = new Set(snapshot.comments.map(({ id }) => id));
  const missing = candidates.filter((versions) => !visible.has(versions[0].id));
  if (
    missingCount >= 0 &&
    missing.length >= missingCount &&
    visible.size === snapshot.comments.length
  ) {
    let budget = 2048;
    const supplement = (present: ReviewComment[]) => {
      const indices = Array.from({ length: missingCount }, (_, index) => index);
      while (budget > 0) {
        const choices = indices.map((index) => missing[index]);
        const versions = choices.map(() => 0);
        while (budget-- > 0) {
          const restored = [
            ...present,
            ...choices.map((editions, index) => editions[versions[index]]),
          ];
          if (matches(restored)) return restored;
          let edition = 0;
          while (edition < choices.length) {
            versions[edition] = (versions[edition] + 1) % choices[edition].length;
            if (versions[edition] > 0) break;
            edition++;
          }
          if (edition === choices.length) break;
        }
        let position = indices.length - 1;
        while (position >= 0 && indices[position] === missing.length - indices.length + position)
          position--;
        if (position < 0) break;
        indices[position]++;
        for (let next = position + 1; next < indices.length; next++)
          indices[next] = indices[next - 1] + 1;
      }
    };
    const editionsById = new Map(candidates.map((versions) => [versions[0].id, versions]));
    const present = [...snapshot.comments];
    const changed = present.flatMap((comment, index) => {
      const known = editionsById.get(comment.id);
      if (!known) return [];
      const alternatives = known.filter(
        (version) =>
          version.body !== comment.body ||
          JSON.stringify(version.location) !== JSON.stringify(comment.location),
      );
      return alternatives.length
        ? [{ index, alternatives, recorded: alternatives.length !== known.length }]
        : [];
    });
    // Preserve native editions as candidates even when they are absent from the journal.
    // First explore differences to the journal. Only then substitute matching editions.
    changed.sort((a, b) => Number(a.recorded) - Number(b.recorded));
    const restore = (start: number, replacements: number): ReviewComment[] | undefined => {
      if (budget <= 0) return;
      if (!replacements) return supplement(present);
      for (let index = start; index <= changed.length - replacements && budget > 0; index++) {
        const { index: slot, alternatives } = changed[index];
        for (const version of alternatives) {
          present[slot] = version;
          const restored = restore(index + 1, replacements - 1);
          if (restored) return restored;
        }
        present[slot] = snapshot.comments[slot];
      }
    };
    const differing = changed.findIndex(({ recorded }) => recorded);
    const preferred = differing === -1 ? changed.length : differing;
    // Search editions absent from the journal before spending the budget on
    // old versions of comments whose live text already matches a recorded edit.
    const matching = changed.splice(preferred);
    for (let count = 0; count <= preferred && budget > 0; count++) {
      const restored = restore(0, count);
      if (restored) return restored;
    }
    changed.push(...matching);
    for (let count = 1; count <= changed.length && budget > 0; count++) {
      const restored = restore(0, count);
      if (restored) return restored;
    }
  }
  if (completed.length === expectedCount && matches(completed)) return completed;
  if (started?.length === expectedCount) {
    if (matches(started)) return started;
  }
  if (completed.length === expectedCount) {
    // An edition can be last if no write for that ID began after it completed.
    const writesById = new Map<
      string,
      { first: number; finished: number; comment: ReviewComment }[]
    >();
    for (const write of writes) {
      if (
        String(write.id)
          .slice(marker.length + 1)
          .split(':')[1] !== 'edit_comment'
      )
        continue;
      const comment = JSON.parse(String(write.result)) as ReviewComment;
      if (!comment) continue;
      const entries = writesById.get(comment.id) ?? [];
      entries.push({
        first: Number(write.first),
        finished: Number(write.finished ?? Infinity),
        comment,
      });
      writesById.set(comment.id, entries);
    }
    const choices = completed.flatMap((comment, index) => {
      const entries = writesById.get(comment.id);
      if (!entries) return [];
      const latestStart = entries.reduce((latest, entry) => Math.max(latest, entry.first), 0);
      const alternatives = entries
        .filter((entry) => entry.finished >= latestStart)
        .map((entry) => entry.comment)
        .filter(
          (entry) =>
            entry.body !== comment.body ||
            JSON.stringify(entry.location) !== JSON.stringify(comment.location),
        );
      return alternatives.length ? [{ index, versions: [comment, ...alternatives] }] : [];
    });
    const selection = [...completed];
    const indexes = choices.map(() => 0);
    for (let attempt = 0; attempt < 2048; attempt++) {
      let place = 0;
      while (place < choices.length) {
        const { index, versions } = choices[place];
        indexes[place] = (indexes[place] + 1) % versions.length;
        selection[index] = versions[indexes[place]];
        if (indexes[place] > 0) break;
        place++;
      }
      if (place === choices.length) break;
      if (matches(selection)) return selection;
    }
  }
  if (candidates.length < expectedCount) return;
  if (candidates.length > 100) return;
  let budget = 2048;
  const selected: ReviewComment[] = [];
  function find(index: number): ReviewComment[] | undefined {
    if (--budget < 0 || selected.length + candidates.length - index < expectedCount) return;
    if (selected.length === expectedCount)
      return draftFingerprint({ ...snapshot, comments: selected }) === fingerprint
        ? [...selected]
        : undefined;
    for (const candidate of candidates[index]) {
      selected.push(candidate);
      const match = find(index + 1);
      selected.pop();
      if (match || budget < 0) return match;
    }
    return find(index + 1);
  }
  return find(0);
}

// The queued transition pins which publication preceded the recheck. An old
// reconcile may have dropped its handle or overwritten all of its comments.
export async function recordedRecheckPublication(
  store: Store,
  task: Task,
  jobId: string,
  readReview: (review: ReviewHandle) => Promise<ReviewSnapshot>,
) {
  const snapshot = task.feedback;
  const target = reviewTarget(task);
  if (!target || snapshot?.status !== 'published') return;
  const queued = store.db
    .prepare(
      `SELECT id,json_extract(data,'$.generation') AS generation
    FROM events WHERE task_id=? AND type='task.state'
    AND json_extract(data,'$.state')='queued' AND json_extract(data,'$.head')=?
    AND json_extract(data,'$.reason') IN (?, ?) ORDER BY id DESC LIMIT 1`,
    )
    .get(task.id, snapshot.revision.head, feedbackRecheckReason, targetDivergenceRecheckReason);
  if (!queued) return;
  const revision = store.db
    .prepare(
      `SELECT id FROM events WHERE task_id=? AND type='revision.changed' AND id<?
    AND json_extract(data,'$.generation')=? AND json_extract(data,'$.revision.head')=? AND json_extract(data,'$.target')=?
    ORDER BY id DESC LIMIT 1`,
    )
    .get(task.id, queued.id, queued.generation, snapshot.revision.head, target);
  if (!revision) return;

  const observedPublications = store.db
    .prepare(
      `SELECT id,type,data FROM events WHERE task_id=? AND id<?
    AND type IN ('review.published','review.findings_published')
    AND coalesce(json_extract(data,'$.snapshot.revision.head'),json_extract(data,'$.revision.head'))=?
    ORDER BY id DESC`,
    )
    .all(task.id, revision.id, snapshot.revision.head);
  const publications = observedPublications.filter(
    (event) =>
      !historyMoved(
        store,
        task.id,
        Number(event.id),
        Number.MAX_SAFE_INTEGER,
        snapshot.revision.head,
        target,
      ),
  );
  const reviewOperation = store.db.prepare(
    `SELECT id FROM operations WHERE task_id=? AND status='done' AND json_extract(result,'$.id')=?
    AND json_extract(result,'$.revision.head')=? AND json_extract(result,'$.marker')=id`,
  );
  const source = store.db
    .prepare(
      `SELECT data FROM events WHERE task_id=? AND type='review.recheck_source' AND id>? AND id<?
    AND json_extract(data,'$.generation')=? AND json_extract(data,'$.target')=?
    ORDER BY id DESC LIMIT 1`,
    )
    .get(task.id, revision.id, queued.id, queued.generation, target);
  const sourceReview =
    source && (JSON.parse(String(source.data)).review as ReviewHandle | undefined);
  // Legacy admission could have rewritten the cached handle and feedback before
  // parking a queued reviewer. A wait before enqueueing any reviewer cannot.
  const legacyWait =
    !sourceReview &&
    store.db
      .prepare(
        `SELECT 1 FROM events waiting JOIN events job ON job.id=(
        SELECT queuedJob.id FROM events queuedJob
        WHERE queuedJob.task_id=waiting.task_id AND queuedJob.id>? AND queuedJob.id<waiting.id
        AND queuedJob.type='job.queued' AND json_extract(queuedJob.data,'$.kind')='review'
        AND coalesce(json_extract(queuedJob.data,'$.role'),'reviewer')='reviewer'
        ORDER BY queuedJob.id DESC LIMIT 1
      )
      WHERE waiting.task_id=? AND waiting.type='task.state' AND waiting.id>?
      AND json_extract(waiting.data,'$.state')='awaiting_review_checks'
      AND coalesce(json_extract(waiting.data,'$.previousState'),'reviewing') NOT IN ('awaiting_review_checks','paused','needs_input')
      AND json_extract(waiting.data,'$.head')=?
      AND NOT EXISTS (
        SELECT 1 FROM events held WHERE held.task_id=waiting.task_id
        AND held.id=waiting.id-1 AND held.type='review.checks_before_feedback'
        AND held.run_id=job.run_id
        AND json_extract(held.data,'$.generation')=json_extract(waiting.data,'$.generation')
        AND json_extract(held.data,'$.target')=?
      ) LIMIT 1`,
      )
      .get(queued.id, task.id, queued.id, snapshot.revision.head, target);
  const priorReviewer = store.db
    .prepare(
      `SELECT 1 FROM events event JOIN jobs job ON job.id=event.run_id
      WHERE event.task_id=? AND event.type IN ('job.queued','review.retry_without_receipt') AND event.id>?
      AND json_extract(job.data,'$.kind')='review'
      AND json_extract(job.data,'$.role')='reviewer'
      AND (
        event.type='review.retry_without_receipt' OR
        (json_extract(event.data,'$.error') IS NOT NULL
          AND coalesce(json_extract(event.data,'$.beforeFeedbackAdmission'),0)=0) OR (
          event.run_id<>? AND json_extract(job.data,'$.startedAt') IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM events retry WHERE retry.task_id=event.task_id AND retry.run_id=event.run_id
            AND retry.type='job.queued'
            AND json_extract(retry.data,'$.reviewClaimId')=json_extract(job.data,'$.reviewClaimId')
            AND json_extract(retry.data,'$.beforeFeedbackAdmission')=1
          )
          AND NOT EXISTS (
            SELECT 1 FROM events claim WHERE claim.task_id=event.task_id AND claim.run_id=event.run_id
            AND claim.type='review.job_claimed' AND claim.id=json_extract(job.data,'$.reviewClaimId')
            AND json_extract(claim.data,'$.tracksFeedbackAdmission')=1
            AND NOT EXISTS (
              SELECT 1 FROM events admission WHERE admission.task_id=claim.task_id AND admission.run_id=claim.run_id
              AND admission.type='review.feedback_cache_written'
              AND json_extract(admission.data,'$.reviewClaimId')=claim.id
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM events held WHERE held.task_id=event.task_id AND held.run_id=event.run_id
            AND held.type='review.checks_before_feedback' AND held.id>event.id
          )
        )
      ) LIMIT 1`,
    )
    .get(task.id, queued.id, jobId);
  const legacyRetry =
    priorReviewer &&
    store.db
      .prepare(
        `SELECT e.id,e.data,j.data AS job FROM events e JOIN jobs j ON j.id=e.run_id AND j.task_id=e.task_id
        WHERE e.task_id=? AND e.id>? AND e.type='review.retry_without_receipt'
        AND json_extract(e.data,'$.legacy')=1
        AND NOT EXISTS (
          SELECT 1 FROM events retry WHERE retry.task_id=e.task_id AND retry.id>?
          AND retry.type='job.queued' AND json_extract(retry.data,'$.error') IS NOT NULL
          AND coalesce(json_extract(retry.data,'$.beforeFeedbackAdmission'),0)=0
        ) ORDER BY e.id DESC LIMIT 1`,
      )
      .get(task.id, queued.id, queued.id);
  const unknownLegacyRetry =
    legacyRetry &&
    (JSON.parse(String(legacyRetry.job)).id === jobId ||
      feedbackReceiptContinues(
        store,
        task,
        Number(legacyRetry.id),
        JSON.parse(String(legacyRetry.data)).generation,
      ));
  const receipt = store.db
    .prepare(
      `SELECT e.id,e.data FROM events e WHERE e.task_id=?
      AND e.type IN ('review.checks_after_feedback','review.feedback_admitted') AND e.id>?
      AND json_extract(e.data,'$.target')=?
      AND NOT EXISTS (
        SELECT 1 FROM events later WHERE later.task_id=e.task_id AND later.id>e.id
        AND later.type IN ('revision.changed','review.published','review.findings_published','ticket.pr_connected')
      )
      ORDER BY e.id DESC LIMIT 1`,
    )
    .get(task.id, queued.id, target);
  const proof =
    receipt &&
    (JSON.parse(String(receipt.data)) as {
      generation: number;
      selectionVerified?: boolean;
      publicationEvidence?: boolean;
      recheckEventId?: number;
      review: ReviewHandle;
      comments: ReviewComment[];
    });
  const proved =
    proof && feedbackReceiptContinues(store, task, Number(receipt?.id), proof.generation)
      ? {
          ...proof,
          publicationEvidence:
            proof.publicationEvidence === true &&
            proof.recheckEventId === Number(queued.id) &&
            sameRevision(proof.review.revision, snapshot.revision),
        }
      : undefined;
  const savedMarker = snapshot.body.match(/<!-- (daddyloop:[^\s<>]+) -->\s*$/)?.[1];
  const savedReviewId = snapshot.url.match(/#pullrequestreview-(\d+)$/)?.[1];
  const matches = new Map<
    string,
    {
      review: ReviewHandle;
      comments?: ReviewComment[];
      recoverComments?: (snapshot: ReviewSnapshot) => ReviewComment[] | undefined;
      count?: number;
      recheckEventId: number;
    }
  >();
  const markerMatches = new Set<string>();
  const sends = store.db
    .prepare(
      `WITH attempts AS (
        SELECT json_extract(data,'$.operationId') AS id,
          max(CASE WHEN type='operation.started' THEN id END) AS started,
          max(CASE WHEN type IN ('operation.completed','operation.recovered') THEN id END) AS completed,
          max(CASE WHEN type='operation.refused' THEN id END) AS refused
        FROM events WHERE task_id=$task AND events.id<$cutoff
          AND json_extract(data,'$.operationId') GLOB $pattern
          AND type IN ('operation.started','operation.completed','operation.recovered','operation.refused')
        GROUP BY json_extract(data,'$.operationId')
      ), ids AS (
        SELECT id FROM attempts
        UNION SELECT id FROM operations WHERE task_id=$task AND id GLOB $pattern AND status='done'
        UNION SELECT id || ':publish' FROM operations WHERE task_id=$task AND status='done'
          AND json_extract(result,'$.marker')=id
      )
      SELECT ids.id,sent.request,creation.result,
        CASE WHEN attempts.started>coalesce(attempts.refused,0) THEN attempts.started
          WHEN attempts.completed>coalesce(attempts.refused,0) THEN attempts.completed END AS firstEvent,
        attempts.completed
      FROM ids LEFT JOIN attempts ON attempts.id=ids.id
      LEFT JOIN operations sent ON sent.task_id=$task AND sent.id=ids.id AND sent.status='done'
      LEFT JOIN operations creation ON creation.task_id=$task
        AND ids.id=creation.id || ':publish' AND creation.status='done'`,
    )
    .all({ task: task.id, pattern: 'daddyloop:' + task.id + ':*:publish', cutoff: revision.id });
  const knownPublicationIds = new Set(
    publications.map((event) => JSON.parse(String(event.data)).reviewId),
  );
  const observedPublicationIds = new Set(
    observedPublications.map((event) => JSON.parse(String(event.data)).reviewId),
  );
  const recoveredPublications = new Map<
    string,
    { review: ReviewHandle; cutoff: number; confirmed: boolean }
  >();
  let unresolvedSend = false;
  for (const send of sends) {
    const marker = String(send.id).slice(0, -':publish'.length);
    const fingerprint = store.setting<string>(
      'review.publish-content:' +
        send.id +
        ':' +
        snapshot.revision.head +
        ':' +
        snapshot.revision.base,
    );
    if (
      send.firstEvent !== null &&
      historyMoved(
        store,
        task.id,
        Number(send.firstEvent),
        Number.MAX_SAFE_INTEGER,
        snapshot.revision.head,
        target,
      )
    )
      continue;
    const handle =
      typeof send.result === 'string' ? (JSON.parse(send.result) as ReviewHandle) : undefined;
    if (!handle) {
      // A digest for this revision still identifies a competing send when its create row was lost.
      const linked = [...knownPublicationIds].some(
        (id) =>
          send.request ===
          createHash('sha256')
            .update(JSON.stringify({ review: id }))
            .digest('hex'),
      );
      unresolvedSend ||= !!fingerprint && !linked;
      continue;
    }
    if (
      handle.marker !== marker ||
      !sameRevision(handle.revision, snapshot.revision) ||
      (send.request !== null &&
        send.request !==
          createHash('sha256')
            .update(JSON.stringify({ review: handle.id }))
            .digest('hex'))
    )
      continue;
    if (observedPublicationIds.has(handle.id) && !knownPublicationIds.has(handle.id)) continue;
    if (!knownPublicationIds.has(handle.id)) {
      if (!fingerprint && send.firstEvent === null && send.request === null) continue;
      if (!fingerprint) {
        unresolvedSend = true;
        continue;
      }
      recoveredPublications.set(handle.id, {
        review: handle,
        cutoff: Number(send.firstEvent ?? revision.id),
        confirmed: send.request !== null || send.completed !== null,
      });
      publications.push({
        id: revision.id,
        type: 'review.findings_published',
        data: JSON.stringify({ reviewId: handle.id, revision: handle.revision }),
      });
    }
  }
  const commentWritten = store.db.prepare(
    "SELECT 1 FROM operations WHERE task_id=? AND id GLOB ? AND status='done' AND json_extract(result,'$.id')=?",
  );
  const removedDraftIds = new Set<string>();
  const unresolvedOwners = new Set<string>();
  const commentOwners = new Map<string, Set<string>>();
  const originalHandle =
    !legacyWait &&
    !priorReviewer &&
    !proved &&
    sameRevision(task.feedbackRecheckReview?.revision, snapshot.revision)
      ? task.feedbackRecheckReview?.id
      : undefined;
  const directConflict = !!(savedReviewId && originalHandle && savedReviewId !== originalHandle);
  const readSourceId =
    sourceReview?.id ??
    (proved?.publicationEvidence ? proved.review.id : undefined) ??
    (!directConflict && (!proved || proved.publicationEvidence)
      ? (savedReviewId ?? originalHandle)
      : undefined);
  const unknownOwners = new Set<string>();
  const removals = legacyRemovalIds(store, task.id);
  for (const publication of publications) {
    const evidence = JSON.parse(String(publication.data));
    const recorded = evidence.snapshot as ReviewSnapshot | undefined;
    const recovered = recoveredPublications.get(evidence.reviewId);
    const marker =
      recovered?.review.marker ??
      reviewOperation.get(task.id, evidence.reviewId, snapshot.revision.head)?.id;
    if (typeof marker !== 'string' || !marker.startsWith('daddyloop:' + task.id + ':')) continue;
    for (const removed of store.db
      .prepare(
        `SELECT o.result,o.request,min(e.id) AS eventId FROM operations o LEFT JOIN events e
        ON e.task_id=o.task_id AND json_extract(e.data,'$.operationId')=o.id
          AND e.type IN ('operation.started','operation.completed','operation.recovered')
        WHERE o.task_id=? AND o.id GLOB ? AND o.status='done'
        GROUP BY o.id HAVING eventId IS NULL OR eventId<?`,
      )
      .all(task.id, marker + ':*:remove_comment:*', recovered?.cutoff ?? Number(publication.id))) {
      const confirmedId = removals.get(String(removed.request));
      const id = (JSON.parse(String(removed.result)) as { id?: string } | null)?.id ?? confirmedId;
      if (
        id &&
        (removed.eventId !== null || (recorded?.status === 'published' && confirmedId === id)) &&
        !recorded?.comments.some((comment) => comment.id === id)
      )
        removedDraftIds.add(id);
    }
  }
  for (const publication of publications) {
    const evidence = JSON.parse(String(publication.data));
    const reviewId: unknown = evidence.reviewId;
    if (typeof reviewId !== 'string' || matches.has(reviewId)) continue;

    const recorded = evidence.snapshot as ReviewSnapshot | undefined;
    if (!sameRevision(recorded?.revision ?? evidence.revision, snapshot.revision)) continue;
    const recovered = recoveredPublications.get(reviewId);
    const publicationId = recovered?.cutoff ?? Number(publication.id);
    const marker =
      recovered?.review.marker ??
      reviewOperation.get(task.id, reviewId, snapshot.revision.head)?.id;
    const ownMarker = typeof marker === 'string' && marker.startsWith('daddyloop:' + task.id + ':');
    const fingerprint =
      ownMarker && publication.type === 'review.findings_published'
        ? store.setting<string>(
            'review.publish-content:' +
              marker +
              ':publish:' +
              snapshot.revision.head +
              ':' +
              snapshot.revision.base,
          )
        : undefined;
    const recoverComments =
      ownMarker && publication.type === 'review.findings_published'
        ? (candidate: ReviewSnapshot) => {
            if (!recovered)
              return confirmedPartialComments(
                store,
                task.id,
                marker,
                publicationId,
                evidence.comments,
                candidate,
                fingerprint,
              );
            const recordedIds = store.db
              .prepare(
                `SELECT DISTINCT json_extract(result,'$.id') AS id FROM operations
                WHERE task_id=? AND status='done' AND (id GLOB ? OR id GLOB ?)`,
              )
              .all(task.id, marker + ':comment:*', marker + ':*:edit_comment:*');
            const maximum = new Set([
              ...recordedIds.flatMap(({ id }) => (typeof id === 'string' ? [id] : [])),
              ...candidate.comments.map(({ id }) => id),
            ]).size;
            for (let count = maximum; count >= Math.max(1, candidate.comments.length); count--) {
              const comments = confirmedPartialComments(
                store,
                task.id,
                marker,
                publicationId,
                count,
                candidate,
                fingerprint,
              );
              if (comments) return comments;
            }
          }
        : undefined;
    let comments =
      recorded?.status === 'published' ? recorded.comments : recoverComments?.(snapshot);
    const binding = recovered
      ? { review: recovered.review }
      : conflictReviewHandle(store, task, {
          reviewId,
          // A cached summary can contain a marker copied from another review.
          // On GitHub a publication row can bind the original ID without it.
          snapshot:
            !ownMarker && !recorded && task.ref.provider === 'github'
              ? { ...snapshot, body: '' }
              : snapshot,
          marker: ownMarker ? marker : undefined,
        });
    if (binding) {
      if (
        recoverComments &&
        (!comments || recovered) &&
        (!readSourceId || readSourceId === reviewId)
      ) {
        const native = await readReview(binding.review);
        if (native.status === 'draft' && recovered && !recovered.confirmed) continue;
        if (
          native.status === 'published' &&
          sameRevision(native.revision, binding.review.revision)
        ) {
          const visible = new Set(native.comments.map(({ id }) => id));
          comments ??=
            recoverComments(native) ??
            recoverComments({
              ...native,
              comments: [
                ...native.comments,
                ...snapshot.comments.filter(
                  ({ id }) => !visible.has(id) && !removedDraftIds.has(id),
                ),
              ],
            });
          if (
            !comments &&
            snapshot.comments.some(
              ({ id }) =>
                !removedDraftIds.has(id) &&
                (native.comments.some((comment) => comment.id === id) ||
                  recovered ||
                  (ownMarker && commentWritten.get(task.id, marker + ':comment:*', id))),
            )
          )
            unresolvedOwners.add(reviewId);
          else if (!comments && !recorded) unknownOwners.add(reviewId);
        } else if (recovered || snapshot.comments.length) {
          unresolvedOwners.add(reviewId);
          if (recovered) comments = undefined;
        }
      }
      if (recovered && !comments) {
        if (!readSourceId || readSourceId === reviewId) unresolvedSend = true;
        continue;
      }
      if (
        savedMarker &&
        (ownMarker
          ? marker === savedMarker
          : recorded?.body.match(/<!-- (daddyloop:[^\s<>]+) -->\s*$/)?.[1] === savedMarker)
      )
        markerMatches.add(reviewId);
      const publishedIds = new Set(comments?.map(({ id }) => id));
      for (const { id } of snapshot.comments) {
        if (!publishedIds.has(id)) continue;
        const owners = commentOwners.get(id) ?? new Set<string>();
        owners.add(reviewId);
        commentOwners.set(id, owners);
      }
      matches.set(reviewId, {
        review: binding.review,
        recheckEventId: Number(queued.id),
        comments,
        recoverComments,
        count:
          publication.type === 'review.findings_published' && typeof evidence.comments === 'number'
            ? evidence.comments
            : undefined,
      });
    }
  }
  const remembered = task.feedbackRecheckReview;
  const directId = directConflict
    ? undefined
    : (savedReviewId ??
      (remembered && sameRevision(remembered.revision, snapshot.revision)
        ? remembered.id
        : undefined));
  const independent = matches.size === 1 ? matches.values().next().value : undefined;
  const soleSource =
    independent &&
    !unresolvedSend &&
    (!directId || directId === independent.review.id) &&
    (!savedMarker?.startsWith('daddyloop:' + task.id + ':') ||
      markerMatches.has(independent.review.id))
      ? independent
      : undefined;
  if (
    soleSource &&
    !soleSource.comments &&
    soleSource.recoverComments &&
    (unknownLegacyRetry ||
      (proved &&
        !proved.selectionVerified &&
        !sourceReview &&
        proved.review.id === soleSource.review.id &&
        sameRevision(proved.review.revision, soleSource.review.revision)))
  ) {
    const native = await readReview(soleSource.review);
    if (native.status === 'published' && sameRevision(native.revision, soleSource.review.revision))
      soleSource.comments = soleSource.recoverComments(native);
  }
  // An original native link identifies its publication even when another send is unresolved.
  if (savedReviewId && !directConflict && !sourceReview && !proved && !legacyWait && !priorReviewer)
    return matches.get(savedReviewId) ?? ({ ambiguous: true } as const);
  if (unresolvedSend && !sourceReview && !proved?.publicationEvidence)
    return { ambiguous: true } as const;
  if (
    proved &&
    !proved.publicationEvidence &&
    !sourceReview &&
    (!soleSource?.comments ||
      soleSource.review.id !== proved.review.id ||
      !sameRevision(soleSource.review.revision, proved.review.revision))
  )
    return { ambiguous: true } as const;
  const pinned =
    sourceReview ?? (proved && (proved.publicationEvidence ? proved.review : soleSource?.review));
  if (pinned) {
    const confirmed = sameRevision(pinned.revision, snapshot.revision)
      ? matches.get(pinned.id)
      : undefined;
    if (!confirmed) return { ambiguous: true } as const;
    return {
      ...confirmed,
      review: pinned,
      comments:
        proved?.review.id === pinned.id &&
        sameRevision(proved.review.revision, pinned.revision) &&
        (proved.publicationEvidence || sourceReview)
          ? proved.comments
          : confirmed.comments,
    };
  }
  // A native link still excludes all other IDs when its publication record is lost.
  if (directId && !matches.has(directId)) return { ambiguous: true } as const;
  if (!legacyWait && !priorReviewer) {
    if (directId) return matches.get(directId);
    const compatible = (id: string) =>
      [...commentOwners.values()].every((owners) => owners.has(id));
    const owners = [...matches.keys()].filter(
      (id) =>
        commentOwners.size > 0 &&
        compatible(id) &&
        snapshot.comments.every(({ id }) => commentOwners.has(id) || removedDraftIds.has(id)),
    );
    if (unresolvedOwners.size) return { ambiguous: true } as const;
    if (owners.length === 1) return matches.get(owners[0]);
    if (unknownOwners.size || directConflict) return { ambiguous: true } as const;
    if (savedMarker?.startsWith('daddyloop:' + task.id + ':')) {
      const byMarker = store.db
        .prepare(
          `SELECT json_extract(result,'$.id') AS id FROM operations
        WHERE task_id=? AND id=? AND status='done' AND json_extract(result,'$.marker')=id`,
        )
        .get(task.id, savedMarker);
      if (typeof byMarker?.id === 'string' && !matches.has(byMarker.id))
        return { ambiguous: true } as const;
      const matching = [...markerMatches].filter(compatible);
      if (matching.length === 1) return matches.get(matching[0]);
      return { ambiguous: true } as const;
    }
  }
  if (unknownLegacyRetry && !legacyWait && soleSource?.comments) return soleSource;
  if (matches.size === 1 && !legacyWait && !priorReviewer) return matches.values().next().value;
  if (matches.size || legacyWait || priorReviewer) return { ambiguous: true } as const;
}

export function profileGenerationContinues(
  type: unknown,
  data: {
    replaces?: unknown;
    previousGeneration?: unknown;
    generation?: unknown;
    role?: unknown;
    groupId?: unknown;
  },
  generation: number,
) {
  if (
    type === 'agents.updated' &&
    data.previousGeneration === undefined &&
    data.generation === undefined
  ) {
    // Older setters advanced the task only for a task-scoped profile.
    return data.role === 'author' || (data.role === 'reviewer' && data.groupId === undefined);
  }
  return (
    (type === 'agents.updated' || (type === 'job.queued' && typeof data.replaces === 'string')) &&
    data.previousGeneration === generation &&
    data.generation === generation + 1
  );
}

// A receipt is scoped to the current recheck and an unbroken generation history.
function feedbackReceiptContinues(store: Store, task: Task, after: number, generation: number) {
  if (generation === task.generation) return true;
  if (generation > task.generation) return false;
  const transitions = store.db
    .prepare(
      `SELECT e.id,e.type,e.data,j.data AS job FROM events e
    LEFT JOIN jobs j ON j.id=e.run_id AND j.task_id=e.task_id
    WHERE e.task_id=? AND e.id>? AND e.type IN ('task.state','job.interrupted','agents.updated','job.queued')
    ORDER BY e.id`,
    )
    .all(task.id, after)
    .map((row) => ({
      id: Number(row.id),
      type: row.type,
      data: JSON.parse(String(row.data)),
      job: typeof row.job === 'string' ? (JSON.parse(row.job) as Job) : undefined,
    }));
  const restoredQuestions = store.db
    .prepare(
      `SELECT data FROM events WHERE task_id=? AND id>?
      AND type='review.question_restored' AND json_extract(data,'$.target')=?`,
    )
    .all(task.id, after, reviewTarget(task) ?? '')
    .map((row) => JSON.parse(String(row.data)));
  const restoredInterruptions = new Set<number>(
    restoredQuestions.flatMap((data) => data.interruptions ?? []),
  );
  const restoredQueues = new Set<number>(
    restoredQuestions.flatMap((data) => data.restartQueues ?? []),
  );
  let interruptedWhileWaiting = false;
  for (const [index, event] of transitions.entries()) {
    const { data } = event;
    if (event.type !== 'task.state') {
      if (
        profileGenerationContinues(event.type, data, generation) ||
        (event.type === 'job.queued' &&
          restoredQueues.has(event.id) &&
          event.job?.kind === 'chat' &&
          event.job.errorCode === 'server_restarted' &&
          event.job.generation === generation) ||
        (event.type === 'job.interrupted' &&
          typeof data.preservedRequest === 'string' &&
          event.job?.kind === 'chat' &&
          event.job.errorCode === 'server_restarted' &&
          event.job.generation === generation &&
          data.previousGeneration === generation &&
          data.generation === generation + 1)
      )
        generation++;
      continue;
    }
    if (data.generation === generation) {
      if (data.state !== 'needs_input' || data.previousState !== undefined)
        interruptedWhileWaiting = false;
      continue;
    }
    const next = transitions[index + 1];
    if (data.generation !== generation + 1 || !next) return false;
    const waitingChat: boolean =
      next.type === 'job.interrupted' &&
      next.job?.kind === 'chat' &&
      (data.previousState === 'awaiting_review_checks' ||
        (interruptedWhileWaiting && data.previousState === 'needs_input'));
    const restarted: boolean =
      data.state === 'needs_input' &&
      next.type === 'job.interrupted' &&
      ((data.previousState === 'reviewing' && next.job?.kind === 'review') ||
        waitingChat ||
        (next.job?.kind === 'chat' &&
          data.previousState === 'needs_input' &&
          restoredInterruptions.has(next.id))) &&
      next.job?.generation === generation &&
      next.job.errorCode === 'server_restarted';
    let restoredGeneration = data.generation;
    const restored = transitions.slice(index + 1).find((event) => {
      if (event.type === 'task.state') return true;
      if (profileGenerationContinues(event.type, event.data, restoredGeneration))
        restoredGeneration++;
      return false;
    });
    const resumed =
      data.state === 'paused' &&
      (data.previousState === 'awaiting_review_checks' ||
        data.previousState === 'reviewing' ||
        (interruptedWhileWaiting && data.previousState === 'needs_input') ||
        (data.previousState === 'needs_input' &&
          typeof data.inputRunId === 'string' &&
          data.head === task.revision?.head &&
          restored?.data.state === 'needs_input' &&
          restored.data.previousState === 'paused' &&
          restored.data.head === data.head &&
          restored.data.generation === restoredGeneration &&
          restored.data.inputRunId === data.inputRunId) ||
        (data.reason === 'Paused with the session' &&
          restored !== undefined &&
          restored.data.generation === data.generation &&
          restored.data.state !== 'paused' &&
          task.groupId &&
          sessionPauseRestored(
            store,
            task.groupId,
            event.id,
            restored.id,
            Number.MAX_SAFE_INTEGER,
          )));
    if (!restarted && !resumed) return false;
    if (restarted) interruptedWhileWaiting = waitingChat;
    generation++;
  }
  return generation === task.generation;
}

// A restart can leave an older database with needs_input in both state fields.
export function canResumeInterruptedReviewWait(store: Store, task: Task) {
  const target = reviewTarget(task);
  if (!target || !task.reviewAfterChecks || !task.feedbackRecheck || task.inputRequest)
    return false;
  const held = store.db
    .prepare(
      `SELECT held.id, json_extract(held.data,'$.generation') AS generation
      FROM events held WHERE held.task_id=? AND held.type='review.checks_after_feedback'
      AND json_extract(held.data,'$.target')=?
      AND NOT EXISTS (SELECT 1 FROM events later WHERE later.task_id=held.task_id
        AND later.id>held.id AND later.type IN ('revision.changed','review.published','review.findings_published','ticket.pr_connected'))
      ORDER BY held.id DESC LIMIT 1`,
    )
    .get(task.id, target);
  return !!held && feedbackReceiptContinues(store, task, Number(held.id), Number(held.generation));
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

/** Older assignments recorded their pinned revision and any checkpoint in the task journal. */
export function obsoleteConflictPins(store: Store, task: Task) {
  const target = reviewTarget(task);
  if (!target || task.ref.provider !== 'github' || !task.revision) return [];
  const pins: NonNullable<Task['obsoleteConflict']>[] = [];
  if (task.obsoleteConflict) pins.push(task.obsoleteConflict);
  const rows = store.db
    .prepare(
      `SELECT r.id,r.type,r.data FROM events r WHERE r.task_id=?
    AND r.type IN ('author.conflict_preparing','revision.changed')
    AND json_extract(r.data,'$.revision.head')=?
    AND coalesce(json_extract(r.data,'$.target'),?)=?
    ORDER BY r.id DESC`,
    )
    .all(task.id, task.revision.head, target, target);
  // Discard the history before a change of source or target, then replay
  // assignments in order so a checkpoint follows only a documented retry.
  const contiguous = [];
  for (const row of rows) {
    if (
      historyMoved(
        store,
        task.id,
        Number(row.id),
        Number.MAX_SAFE_INTEGER,
        task.revision.head,
        target,
      )
    )
      break;
    contiguous.push(row);
  }
  let previous: { id: number; generation: number; checkpoint?: string } | undefined;
  const reconstructed: typeof pins = [];
  for (const row of contiguous.reverse()) {
    const {
      revision,
      checkpoint: preparedFrom,
      generation,
    } = JSON.parse(String(row.data)) as NonNullable<Task['obsoleteConflict']> & {
      generation: number;
    };
    if (row.type === 'author.conflict_preparing') {
      reconstructed.unshift({ revision, checkpoint: preparedFrom });
      continue;
    }
    const queued = store.db
      .prepare(
        `SELECT data FROM events WHERE task_id=? AND id>?
      AND type='task.state' ORDER BY id LIMIT 1`,
      )
      .get(task.id, row.id);
    const assignment = queued && JSON.parse(String(queued.data));
    if (
      assignment?.generation !== generation ||
      assignment.reason !== 'Worker assigned to resolve the GitHub merge conflict'
    ) {
      previous = undefined;
      continue;
    }
    const checkpoint = store.db
      .prepare(
        `SELECT json_extract(data,'$.head') AS head FROM events
      WHERE task_id=? AND type='author.conflict_checkpoint' AND id>?
      AND id<coalesce((SELECT min(id) FROM events WHERE task_id=? AND type='revision.changed' AND id>?),?)
      AND json_extract(data,'$.revision.head')=? AND json_extract(data,'$.revision.base')=?`,
      )
      .get(task.id, row.id, task.id, row.id, Number.MAX_SAFE_INTEGER, revision.head, revision.base);
    let firstParent = typeof checkpoint?.head === 'string' ? checkpoint.head : undefined;
    if (!firstParent && previous?.checkpoint && assignment.previousState === 'needs_input') {
      const stopped = legacyPreparationFailure(store, task, Number(row.id), generation - 1);
      if (
        stopped?.head === revision.head &&
        documentedConflictAttempt(store, task, previous, stopped, Number(row.id))
      )
        firstParent = previous.checkpoint;
    }
    previous = { id: Number(row.id), generation, checkpoint: firstParent };
    reconstructed.unshift({ revision, checkpoint: firstParent });
  }
  pins.push(...reconstructed);
  return pins;
}

// Track timeout continuations within a generation and persist the attempt's
// identity across either form of pause.
function documentedConflictAttempt(
  store: Store,
  task: Task,
  assignment: { id: number; generation: number },
  stopped: { id: number; generation: number; reason: string },
  nextPin: number,
) {
  if (stopped.generation < assignment.generation) return false;
  const failed = store.db
    .prepare(
      `SELECT j.data FROM events e JOIN jobs j
    ON j.task_id=e.task_id AND j.id=e.run_id
    WHERE e.task_id=? AND e.id>? AND e.id<? AND e.type='job.failed'
    AND json_extract(e.data,'$.error')=?
    AND json_extract(j.data,'$.generation')=? AND json_extract(j.data,'$.kind')='fix'
    AND json_extract(j.data,'$.role')='author' ORDER BY e.id LIMIT 1`,
    )
    .get(task.id, stopped.id, nextPin, stopped.reason, stopped.generation);
  if (typeof failed?.data !== 'string') return false;
  const retry: Job = JSON.parse(failed.data);

  const queued = store.db.prepare(
    `SELECT j.data FROM events e JOIN jobs j ON j.task_id=e.task_id AND j.id=e.run_id
    WHERE e.task_id=? AND e.id>? AND e.id<? AND e.type='job.queued'
    AND json_extract(j.data,'$.generation')>=?
    AND json_extract(j.data,'$.kind')='fix' AND json_extract(j.data,'$.role')='author'
    AND json_extract(e.data,'$.error') IS NULL
    GROUP BY j.id ORDER BY min(e.id)`,
  );
  const states = store.db
    .prepare(
      `SELECT id,at,data FROM events WHERE task_id=? AND id>? AND id<?
    AND type='task.state' AND json_extract(data,'$.generation')>?
    AND json_extract(data,'$.generation')<=?
    AND NOT (json_extract(data,'$.state') IS 'fixing'
      AND json_extract(data,'$.previousState') IS 'fixing'
      AND json_extract(data,'$.reason') IS ?)
    ORDER BY id`,
    )
    .all(
      task.id,
      assignment.id,
      stopped.id,
      assignment.generation,
      stopped.generation,
      conflictTimeoutRetryReason,
    )
    .map((row) => ({ ...JSON.parse(String(row.data)), id: Number(row.id), at: String(row.at) }));
  const profileChanges = store.db
    .prepare(
      `SELECT e.id,e.at,e.data,old.data AS previous,new.data AS replacement
    FROM events e
    JOIN jobs old ON old.task_id=e.task_id AND old.id=json_extract(e.data,'$.replaces')
    JOIN jobs new ON new.task_id=e.task_id AND new.id=e.run_id
    WHERE e.task_id=? AND e.type='job.queued' AND e.id>? AND e.id<?
    AND old.status='cancelled' AND old.id<>new.id`,
    )
    .all(task.id, assignment.id, stopped.id)
    .map((row) => ({
      id: Number(row.id),
      profileChange: {
        at: String(row.at),
        evidence: JSON.parse(String(row.data)),
        previous: JSON.parse(String(row.previous)) as Job,
        replacement: JSON.parse(String(row.replacement)) as Job,
      },
    }));
  const transitions = [...states, ...profileChanges].sort((a, b) => a.id - b.id);

  const jobsBetween = (after: number, before: number, generation: number) =>
    queued
      .all(task.id, after, before, generation)
      .map((row) => JSON.parse(String(row.data)) as Job);
  const timeoutLink = store.db.prepare(
    `SELECT 1 FROM events WHERE task_id=? AND run_id=? AND type='conflict.timeout_retry'
    AND json_extract(data,'$.previousRun')=? AND id>? AND id<?`,
  );
  const latestContinuation = (after: number, before: number, generation: number, carried?: Job) => {
    const queuedHere = jobsBetween(after, before, generation);
    const [first, ...retries] = carried ? [carried, ...queuedHere] : queuedHere;
    if (!first) return;
    let current = first;
    for (const replacement of retries) {
      if (
        current.errorCode !== 'run_timeout' ||
        !replacement.timeoutRetry ||
        !timeoutLink.get(task.id, replacement.id, current.id, after, before)
      )
        return;
      current = replacement;
    }
    return { first, current };
  };
  const original = latestContinuation(
    assignment.id,
    transitions[0]?.id ?? stopped.id,
    assignment.generation,
  );
  if (!original || original.first.timeoutRetry) return false;

  const lastQueueState = store.db.prepare(
    `SELECT type,at,json_extract(data,'$.error') AS error FROM events
    WHERE task_id=? AND run_id=? AND id<?
    AND type IN ('job.queued','job.completed','job.cancelled','job.failed')
    ORDER BY id DESC LIMIT 1`,
  );
  const queuedAtProfileChange = (job: Job, eventId: number, at: string) => {
    if (!job.firstStartedAt || job.firstStartedAt >= at) return true;
    const state = lastQueueState.get(task.id, job.id, eventId);
    return (
      state?.type === 'job.queued' &&
      typeof state.error === 'string' &&
      typeof state.at === 'string' &&
      state.at >= job.firstStartedAt
    );
  };

  let current = original.current;
  let restoredBeforeFirstRun: string | undefined;
  let generation = assignment.generation;
  for (let index = 0; index < transitions.length; index++) {
    const paused = transitions[index];
    if (paused.profileChange) {
      const { at, evidence, previous, replacement } = paused.profileChange;
      const next = generation + 1;
      if (
        previous.generation !== generation ||
        replacement.generation < next ||
        previous.role !== replacement.role ||
        previous.kind !== replacement.kind ||
        replacement.firstAttemptId !== (previous.firstAttemptId ?? previous.id) ||
        (evidence.previousGeneration !== undefined && evidence.previousGeneration !== generation) ||
        (evidence.generation !== undefined && evidence.generation !== next)
      )
        return false;
      const end = transitions[index + 1]?.id ?? stopped.id;
      let continuation;
      if (previous.kind === 'fix' && previous.id === current.id) {
        continuation = latestContinuation(paused.id - 1, end, next);
        if (continuation?.first.id !== replacement.id) return false;
      } else if (
        previous.kind === 'chat' &&
        current.generation >= next &&
        (Array.isArray(evidence.carried)
          ? evidence.carried.includes(current.id)
          : (restoredBeforeFirstRun === current.id &&
              (!current.startedAt || current.startedAt >= at)) ||
            queuedAtProfileChange(current, paused.id, at))
      ) {
        // Older profile changes updated the queued fix row in place.
        continuation = latestContinuation(paused.id, end, next, current);
      } else return false;
      if (!continuation) return false;
      current = continuation.current;
      generation = next;
      continue;
    }
    const resumed = transitions[++index];
    if (
      paused.state !== 'paused' ||
      paused.generation !== generation + 1 ||
      resumed?.state !== 'fixing' ||
      resumed.generation !== paused.generation
    )
      return false;
    const end = transitions[index + 1]?.id ?? stopped.id;
    generation = resumed.generation;
    const head = task.revision?.head;
    if (
      paused.previousState === 'fixing' &&
      paused.head === head &&
      resumed.previousState === 'paused' &&
      resumed.head === head &&
      resumed.reason === 'Worker assigned to resolve the GitHub merge conflict'
    ) {
      const resumedAttempt = latestContinuation(resumed.id, end, resumed.generation);
      if (
        !resumedAttempt ||
        resumedAttempt.first.firstAttemptId ||
        resumedAttempt.first.timeoutRetry
      )
        return false;
      current = resumedAttempt.current;
    } else {
      if (
        paused.reason !== 'Paused with the session' ||
        !task.groupId ||
        !sessionPauseRestored(store, task.groupId, paused.id, resumed.id, stopped.id)
      )
        return false;
      const [replacement, other] = jobsBetween(paused.id, resumed.id, resumed.generation);
      if (
        !replacement ||
        other ||
        replacement.firstAttemptId !== (current.firstAttemptId ?? current.id)
      )
        return false;
      const continuation = latestContinuation(paused.id, end, resumed.generation);
      if (!continuation) return false;
      if (
        replacement.id === continuation.current.id &&
        (!replacement.startedAt || replacement.startedAt >= String(resumed.at ?? ''))
      ) {
        restoredBeforeFirstRun = replacement.id;
      }
      current = continuation.current;
    }
  }
  return current.id === retry.id && generation === stopped.generation;
}

// A legacy boolean has no pin. Recover the one written with the recheck request.
export function restoreFeedbackRecheck(store: Store, task: Task) {
  if (task.feedbackRecheck !== true) return;
  const target = reviewTarget(task);
  const request = store.db
    .prepare(
      `SELECT id, data FROM events WHERE task_id=?
    AND type='task.state' AND json_extract(data,'$.state')='queued'
    AND json_extract(data,'$.reason')=? AND json_type(data,'$.head')='text'
    ORDER BY id DESC LIMIT 1`,
    )
    .get(task.id, feedbackRecheckReason);
  if (!request || !target) {
    delete task.feedbackRecheck;
    return;
  }
  const { head, generation } = JSON.parse(String(request.data));
  const pin = store.db
    .prepare(
      `SELECT id, data FROM events WHERE task_id=? AND id<?
    AND type='revision.changed' AND json_extract(data,'$.generation')=?
    ORDER BY id DESC LIMIT 1`,
    )
    .get(task.id, request.id, generation);
  const recorded: { revision?: Revision; target?: string } | undefined =
    pin && JSON.parse(String(pin.data));
  const revision = recorded?.revision;
  task.feedbackRecheck =
    revision &&
    (recorded?.target === undefined || recorded.target === target) &&
    revision.head === head &&
    head === task.revision?.head &&
    !historyMoved(store, task.id, Number(pin?.id), Number.MAX_SAFE_INTEGER, head, target)
      ? revision
      : undefined;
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
  // The provider may still return the old head after a successful push.
  const states = store.db
    .prepare(
      `SELECT id,data FROM events WHERE task_id=? AND id>? AND id<?
    AND type='task.state' ORDER BY id`,
    )
    .all(task.id, savedId, legacy.id)
    .map((row) => ({
      id: Number(row.id),
      ...JSON.parse(String(row.data)),
    }));
  const pauses = new Set<number>();
  const restoredWaits = new Set<number>();
  for (const [index, paused] of states.entries()) {
    const resumed = states[index + 1];
    if (
      paused.state !== 'paused' ||
      paused.generation <= generation ||
      paused.generation >= legacy.generation
    )
      continue;
    const previous = states[index - 1];
    const timedOut =
      previous?.state === 'needs_input' &&
      (previous.head === receipt.revision.head || restoredWaits.has(previous.id)) &&
      previous.generation === paused.generation - 1 &&
      previous.id > Number(legacy.sent) &&
      previous.reason === unconfirmedFix(receipt.head, receipt.revision.head);
    if (
      task.groupId &&
      paused.reason === 'Paused with the session' &&
      (previous?.state === 'awaiting_push' || timedOut) &&
      previous.generation === paused.generation - 1 &&
      resumed?.generation === paused.generation &&
      resumed.state === previous.state &&
      resumed.reason === previous.reason &&
      sessionPauseRestored(store, task.groupId, paused.id, resumed.id, Number(legacy.id))
    ) {
      pauses.add(paused.generation);
      restoredWaits.add(resumed.id);
      continue;
    }
    const waitingForThisFix =
      paused.previousState === 'awaiting_push' ||
      (paused.previousState === 'needs_input' && timedOut);
    if (
      !resumed &&
      waitingForThisFix &&
      paused.head === receipt.revision.head &&
      paused.generation + 1 === legacy.generation &&
      Number(legacy.sent) < paused.id
    ) {
      // Resume may confirm the saved head directly and log queued after revision.changed.
      const nextState = store.db
        .prepare(
          `SELECT data FROM events WHERE task_id=? AND id>? AND id<?
        AND type='task.state' ORDER BY id LIMIT 1`,
        )
        .get(task.id, legacy.id, cursor);
      const confirmed = nextState && JSON.parse(String(nextState.data));
      if (
        confirmed?.previousState === 'paused' &&
        confirmed.state === 'queued' &&
        confirmed.generation === legacy.generation &&
        confirmed.head === receipt.head &&
        confirmed.reason === 'New revision is ready for review'
      )
        pauses.add(paused.generation);
      continue;
    }
    if (resumed?.state !== 'awaiting_push' || paused.generation !== resumed.generation) continue;
    if (
      waitingForThisFix &&
      resumed.previousState === 'paused' &&
      paused.head === receipt.revision.head &&
      resumed.head === receipt.revision.head
    ) {
      pauses.add(paused.generation);
    }
  }
  if (pauses.size === gap) return legacy;
}

export function sessionPauseRestored(
  store: Store,
  groupId: string,
  paused: number,
  restored: number,
  observed: number,
) {
  const [start, end] = store.db
    .prepare(
      `SELECT id,type FROM events WHERE task_id=? AND id>? AND id<?
    AND type IN ('daddy.paused','daddy.resumed') ORDER BY id LIMIT 2`,
    )
    .all(groupId, paused, observed);
  return (
    start?.type === 'daddy.paused' &&
    end?.type === 'daddy.resumed' &&
    Number(start.id) < restored &&
    restored < Number(end.id)
  );
}

export const ciFixReason = 'Worker assigned to fix failing CI';
export const answeredFixReason = 'Continuing the fix with the answer from the session';

// A job's firstAttemptId identifies its family, not the preceding handoff.
function* fixPredecessors(store: Store, task: Task, job: Job, head: string, before: number) {
  const isFix = (candidate: Job) =>
    candidate.taskId === task.id &&
    candidate.groupId === task.groupId &&
    candidate.kind === 'fix' &&
    candidate.role === 'author';
  if (!isFix(job)) return;
  const jobs = store.jobs(task.id);
  const queue = store.db.prepare(
    `SELECT id,data FROM events WHERE task_id=? AND run_id=? AND type='job.queued'
     AND json_extract(data,'$.role')='author' AND json_extract(data,'$.kind')='fix'
     ORDER BY id LIMIT 1`,
  );
  const taskResume = store.db.prepare(
    `SELECT id,data FROM events WHERE task_id=? AND type='task.state'
     AND json_extract(data,'$.state')='fixing' AND json_extract(data,'$.previousState')='paused'
     AND json_extract(data,'$.generation')=? AND json_extract(data,'$.head')=?
     ORDER BY id LIMIT 2`,
  );
  const start = (candidate: Job) => {
    const queued = queue.get(task.id, candidate.id);
    if (queued)
      return {
        id: Number(queued.id),
        assignment: JSON.parse(String(queued.data)) as {
          replaces?: string;
          generation?: number;
          previousGeneration?: number;
        },
      };
    // resume_task copies a cancelled quota retry without emitting job.queued.
    // A later job.queued from a failed delivery is unrelated to this handoff.
    if (!candidate.firstAttemptId || !candidate.quotaStoppedAt) return;
    const [resume, ambiguous] = taskResume.all(task.id, candidate.generation, head);
    if (resume && !ambiguous) return { id: Number(resume.id), restore: resume };
  };
  const quotaResume = store.db.prepare(
    `SELECT id,data FROM events WHERE task_id=? AND run_id=? AND type='job.quota_resumed'
     AND id>? AND id<? ORDER BY id LIMIT 2`,
  );
  const states = (order: 'ASC' | 'DESC', compare: '<' | '>') =>
    store.db.prepare(
      `SELECT id,data,run_id FROM events WHERE task_id=? AND type='task.state' AND id${compare}?
       ORDER BY id ${order} LIMIT 1`,
    );
  const previousState = states('DESC', '<');
  const nextState = states('ASC', '>');
  const profileUpdates = store.db.prepare(
    `SELECT data FROM events WHERE task_id=? AND type='agents.updated'
     AND id>? AND id<? ORDER BY id`,
  );
  // An idle worker profile change preserves the pending question or paused retry.
  const workerProfileContinues = (
    after: number,
    before: number,
    generation: number,
    expected: number,
  ) => {
    if (!Number.isInteger(generation) || generation > expected) return false;
    for (const row of profileUpdates.iterate(task.id, after, before)) {
      const data = JSON.parse(String(row.data));
      if (
        task.groupId &&
        data.role === 'reviewer' &&
        data.groupId === task.groupId &&
        data.previousGeneration === generation &&
        data.generation === generation
      )
        continue;
      if (
        data.role !== 'author' ||
        data.groupId !== undefined ||
        data.generation !== generation + 1 ||
        !profileGenerationContinues('agents.updated', data, generation)
      )
        return false;
      generation++;
    }
    return generation === expected;
  };
  const sessionRestored = (paused: number, restored: number, observed: number) =>
    !!task.groupId && sessionPauseRestored(store, task.groupId, paused, restored, observed);
  const questionBefore = (continuation: number, generation: number) => {
    let request = previousState.get(task.id, continuation);
    let restoredReason: string | undefined;
    while (request) {
      const question = JSON.parse(String(request.data));
      const inputRunId: unknown = question.inputRunId;
      if (
        question.state !== 'needs_input' ||
        !workerProfileContinues(
          Number(request.id),
          continuation,
          question.generation,
          generation,
        ) ||
        (restoredReason !== undefined && question.reason !== restoredReason)
      )
        return;
      if (
        question.previousState === 'fixing' &&
        question.head === head &&
        typeof inputRunId === 'string' &&
        request.run_id === inputRunId
      )
        return { id: Number(request.id), runId: inputRunId, generation: question.generation };

      // Session restoration keeps the question on the task. Its state event
      // records the restoration, while the original question still names the run.
      if (
        question.previousState !== undefined ||
        question.head !== undefined ||
        inputRunId !== undefined ||
        request.run_id != null ||
        typeof question.reason !== 'string'
      )
        return;
      const pause = previousState.get(task.id, Number(request.id));
      if (!pause) return;
      const paused = JSON.parse(String(pause.data));
      if (
        paused.state !== 'paused' ||
        paused.reason !== 'Paused with the session' ||
        paused.generation !== question.generation ||
        !sessionRestored(Number(pause.id), Number(request.id), continuation)
      )
        return;
      restoredReason = question.reason;
      generation = paused.generation - 1;
      continuation = Number(pause.id);
      request = previousState.get(task.id, continuation);
    }
  };
  const target = reviewTarget(task)!;
  let current = job;
  while (true) {
    const entry = start(current);
    if (!entry || entry.id >= before) return;
    const { id: started, assignment } = entry;
    const [retry, duplicateRetry] = assignment
      ? quotaResume.all(task.id, current.id, started, before)
      : [];
    if (duplicateRetry) return;
    const sameFix = (candidate: Job) =>
      isFix(candidate) && (candidate.firstAttemptId ?? candidate.id) === current.firstAttemptId;

    let previous: Job | undefined;
    let boundary = started;
    if (assignment?.replaces) {
      previous = jobs.find(
        (candidate) => candidate.id === assignment.replaces && sameFix(candidate),
      );
      if (
        !previous ||
        previous.status !== 'cancelled' ||
        previous.input !== current.input ||
        previous.generation !== assignment.previousGeneration ||
        current.generation !== assignment.generation ||
        current.generation !== previous.generation + 1
      )
        return;
    } else if (retry) {
      const { previousRun } = JSON.parse(String(retry.data));
      previous = jobs.find((candidate) => candidate.id === previousRun && sameFix(candidate));
      if (
        !previous ||
        !codexQuotaFailure(previous) ||
        current.quotaStoppedAt !== (previous.finishedAt ?? previous.createdAt) ||
        previous.generation > current.generation
      )
        return;
    } else if (assignment && !current.firstAttemptId) {
      const continuation = previousState.get(task.id, started);
      if (!continuation) return;
      const resumed = JSON.parse(String(continuation.data));
      if (
        resumed.state !== 'fixing' ||
        resumed.previousState !== 'needs_input' ||
        resumed.reason !== answeredFixReason ||
        resumed.head !== head ||
        resumed.generation !== current.generation
      )
        return;
      const request = questionBefore(Number(continuation.id), current.generation);
      if (!request) return;
      previous = jobs.find((candidate) => candidate.id === request.runId && isFix(candidate));
      if (previous?.status !== 'completed' || previous.generation !== request.generation) return;
      boundary = request.id;
    } else {
      // A session queues inside the pause interval. An individual task records
      // the restore state with the same quota retry fields on the copied job.
      const pause = previousState.get(task.id, started);
      const resume = entry.restore ?? nextState.get(task.id, started);
      if (!pause || !resume || Number(resume.id) >= before) return;
      const paused = JSON.parse(String(pause.data));
      const resumed = JSON.parse(String(resume.data));
      const prior = previousState.get(task.id, Number(pause.id));
      const running = prior && JSON.parse(String(prior.data));
      if (
        paused.state !== 'paused' ||
        resumed.state !== 'fixing' ||
        resumed.generation !== current.generation ||
        running?.state !== resumed.state ||
        running.reason !== resumed.reason ||
        !(running.generation < current.generation) ||
        (running.head !== undefined && running.head !== head) ||
        (entry.restore
          ? paused.previousState !== 'fixing' ||
            paused.head !== head ||
            !workerProfileContinues(
              Number(pause.id),
              Number(resume.id),
              paused.generation,
              resumed.generation,
            )
          : paused.reason !== 'Paused with the session' ||
            paused.generation !== current.generation ||
            !sessionRestored(Number(pause.id), Number(resume.id), before))
      )
        return;
      const [cancelled, ambiguous] = jobs.filter(
        (candidate) =>
          sameFix(candidate) &&
          candidate.generation + 1 === paused.generation &&
          candidate.status === 'cancelled' &&
          candidate.input === current.input &&
          (!entry.restore ||
            (candidate.quotaStoppedAt === current.quotaStoppedAt &&
              candidate.createdAt === current.createdAt)),
      );
      if (!cancelled || ambiguous) return;
      previous = cancelled;
      boundary = Number(pause.id);
    }
    const priorStart = start(previous);
    if (
      !priorStart ||
      priorStart.id >= boundary ||
      historyMoved(store, task.id, priorStart.id, before, head, target)
    )
      return;
    before = boundary;
    yield { job: previous, before };
    current = previous;
  }
}

function resumedFixFeedback(
  store: Store,
  task: Task,
  attempt: ReviewFixAttempt,
  receipt: SavedFix,
  saved: number,
) {
  if (receipt.conflict || !receipt.reviewId || !receipt.feedbackFingerprint) return;
  const job = store.job(attempt.runId);
  if (!job) return;
  const predecessors = fixPredecessors(store, task, job, attempt.before.head, saved);
  const first = predecessors.next();
  if (first.done) return;
  const pending = first.value.job;
  if (
    pending?.deferredResult?.status !== 'completed' ||
    pending.deferredResult.checkedHead !== attempt.before.head ||
    !pending.deferredResultRunId
  )
    return;
  // The result can have been generated by any confirmed predecessor before
  // the first pause that carried it forward.
  for (const source of [first.value, ...predecessors]) {
    if (source.job.id !== pending.deferredResultRunId) continue;
    const row = store.db
      .prepare(
        `SELECT data FROM events WHERE task_id=? AND run_id=? AND id<?
       AND type='author.feedback_snapshot' AND json_extract(data,'$.reviewId')=?
       ORDER BY id DESC LIMIT 1`,
      )
      .get(task.id, source.job.id, source.before, receipt.reviewId);
    if (typeof row?.data !== 'string') return;
    const snapshot: ReviewSnapshot = JSON.parse(row.data);
    if (
      snapshot.status === 'published' &&
      sameRevision(snapshot.revision, attempt.feedbackRevision ?? attempt.before) &&
      snapshot.revision.head === receipt.feedbackHead &&
      feedbackFingerprint(snapshot) === receipt.feedbackFingerprint
    )
      return snapshot;
    return;
  }
}

// Require the scheduler's actual CI assignment and the provider observation
// after its push. Missing feedback by itself says nothing about the job.
function confirmedCIRepair(
  store: Store,
  task: Task,
  attempt: ReviewFixAttempt,
  saved: number,
  before: number,
  followHandoffs: boolean,
) {
  const taskId = task.id;
  const completed = store.job(attempt.runId);
  if (
    completed?.taskId !== taskId ||
    completed.kind !== 'fix' ||
    completed.role !== 'author' ||
    completed.status !== 'completed'
  )
    return false;
  const original =
    !followHandoffs && completed.quotaStoppedAt && completed.firstAttemptId
      ? store.job(completed.firstAttemptId)
      : undefined;
  // The quota retry has its own save and push, but its assignment belongs to the original run.
  const assigned =
    original?.taskId === taskId &&
    original.kind === 'fix' &&
    original.role === 'author' &&
    codexQuotaFailure(original)
      ? original
      : completed;
  const assignment = store.db.prepare(
    `SELECT s.data, json_extract(j.data,'$.generation') AS generation
       FROM jobs j JOIN events q ON q.run_id=j.id AND q.task_id=j.task_id
       JOIN events s ON s.id=(SELECT max(id) FROM events WHERE task_id=j.task_id AND id<q.id)
       WHERE j.task_id=? AND j.id=?
         AND q.type='job.queued' AND q.id<? AND s.type='task.state'
         AND (?=0 OR (
           json_extract(q.data,'$.role')='author' AND json_extract(q.data,'$.kind')='fix'
         ))
       ORDER BY q.id LIMIT 1`,
  );
  const hasAssignment = (job: Job, beforeEvent: number) => {
    const row = assignment.get(taskId, job.id, beforeEvent, Number(followHandoffs));
    if (!row) return false;
    const state = JSON.parse(String(row.data));
    return (
      state.state === 'fixing' &&
      state.reason === ciFixReason &&
      state.head === attempt.before.head &&
      state.generation === row.generation
    );
  };
  if (
    !hasAssignment(assigned, saved) &&
    !(
      followHandoffs &&
      [...fixPredecessors(store, task, completed, attempt.before.head, saved)].some(
        ({ job, before }) => hasAssignment(job, before),
      )
    )
  )
    return false;
  const changes = store.db.prepare(
    `SELECT type,data FROM events WHERE task_id=? AND id>? AND id<?
     AND type IN ('author.submitted','revision.changed','ticket.pr_connected','author.fixes_saved')
     ORDER BY id`,
  );
  let pushed = false;
  let confirmed = false;
  for (const row of changes.iterate(taskId, saved, before)) {
    const data = JSON.parse(String(row.data));
    if (row.type === 'author.submitted' && data.head === attempt.after && data.pushed === true)
      pushed = true;
    else if (row.type === 'revision.changed' && pushed && data.revision?.head === attempt.after)
      confirmed = true;
    else return false;
  }
  return confirmed;
}

/** Walk back to two real corrections through confirmed changes to the same PR. */
export function repeatedReviewFindings(
  store: Store,
  task: Task,
  snapshot: ReviewSnapshot,
  conflictReview?: ReviewHandle,
): Omit<ReviewRecovery, 'runId'> | undefined {
  if (task.partialReview) return;
  return confirmedReviewFixes(store, task, snapshot, 2, conflictReview);
}

export function previousReviewFix(store: Store, task: Task, job: Job, feedback?: ReviewSnapshot) {
  if (
    job.kind !== 'fix' ||
    job.role !== 'author' ||
    job.taskId !== task.id ||
    job.generation !== task.generation ||
    !feedback ||
    sameRevision(task.ciRepairRevision, task.revision)
  )
    return;
  const evidence = confirmedReviewFixes(store, task, feedback, 1);
  if (evidence) {
    const [attempt] = evidence.attempts;
    return { criteria: evidence.criteria, from: attempt.before.head, to: attempt.after };
  }
}

// Follow only saves confirmed on this PR and target. A change outside the
// recorded chain ends the history, even if an old commit reappears later.
function* confirmedFixHistory(store: Store, task: Task, headAtReview: string, after = 0) {
  const { pr } = task;
  const target = reviewTarget(task);
  if (!pr || !target) return;
  let head = headAtReview;
  let cursor = Number.MAX_SAFE_INTEGER;
  const seen = new Set([head]);
  const saved = store.db
    .prepare(`SELECT e.id,e.data,e.run_id,j.status,json_extract(j.data,'$.generation') AS generation FROM events e JOIN jobs j ON j.id=e.run_id AND j.task_id=e.task_id
    WHERE e.task_id=? AND e.id>? AND e.id<? AND e.type='author.fixes_saved' AND json_extract(e.data,'$.head')=?
    AND json_extract(e.data,'$.revision.head')!=? AND json_extract(j.data,'$.kind')='fix' AND json_extract(j.data,'$.role')='author'
    ORDER BY e.id DESC LIMIT 1`);
  while (true) {
    let row = saved.get(task.id, after, cursor, head, head);
    if (!row && task.ref.provider === 'github') {
      // retireIncludedFix verified ancestry and reread the PR. Follow its exact
      // receipt, keeping the extra push out of the worker's diff and attempt count.
      const inclusion = store.db
        .prepare(
          `SELECT id, json_extract(data,'$.receipt') AS receipt, json_extract(data,'$.saved') AS saved
           FROM events WHERE task_id=? AND id>? AND id<? AND type='author.confirmed_fix_included'
             AND json_extract(data,'$.head')=? ORDER BY id DESC LIMIT 1`,
        )
        .get(task.id, after, cursor, head);
      if (
        !inclusion ||
        typeof inclusion.saved !== 'string' ||
        seen.has(inclusion.saved) ||
        historyMoved(store, task.id, Number(inclusion.id), cursor, head, target)
      )
        return;
      cursor = Number(inclusion.id);
      head = inclusion.saved;
      seen.add(head);
      row = saved.get(task.id, after, cursor, head, head);
      if (row?.id !== inclusion.receipt || row?.status !== 'completed') return;
      // A publication before the extra push already judged the worker's commit.
      // Do not attribute a later regression to that same correction.
      if (
        store.db
          .prepare(
            `SELECT 1 FROM events WHERE task_id=? AND id>? AND id<?
             AND type IN ('review.published','review.findings_published') LIMIT 1`,
          )
          .get(task.id, row.id, cursor)
      )
        return;
    }
    if (!row) return;
    const receipt: SavedFix = JSON.parse(String(row.data));
    if (seen.has(receipt.revision.head)) return;
    if (
      receipt.target !== undefined
        ? receipt.target !== target
        : receipt.targetBranch !== pr.targetBranch || receipt.branch !== pr.branch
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
    const attempt = reviewFixAttempt(receipt, String(row.run_id));
    yield { receipt, attempt, savedId: Number(row.id), cursor };
    seen.add(attempt.before.head);
    head = attempt.before.head;
    cursor = Number(row.id);
  }
}

function reviewFixAttempt(receipt: SavedFix, runId: string): ReviewFixAttempt {
  return {
    runId,
    before: receipt.revision,
    after: receipt.head,
    reviewId: receipt.reviewId,
    ...(receipt.feedbackRevision && { feedbackRevision: receipt.feedbackRevision }),
  };
}

function fixReceivedPublishedFindings(
  store: Store,
  task: Task,
  receipt: SavedFix,
  attempt: ReviewFixAttempt,
  savedId: number,
) {
  const feedback =
    releasedFeedback(
      store,
      task.id,
      { ...attempt, runId: receipt.resultRunId ?? attempt.runId },
      false,
      savedId,
    ) ?? resumedFixFeedback(store, task, attempt, receipt, savedId);
  return (
    !!feedback?.comments.length &&
    receipt.feedbackHead === feedback.revision.head &&
    receipt.feedbackFingerprint === feedbackFingerprint(feedback)
  );
}

// Use the journal to select review instructions even if the native publication
// has since changed. This does not supply the publication or report.
export function confirmedCorrectionForReview(
  store: Store,
  task: Task,
): { start?: string } | undefined {
  const target = reviewTarget(task);
  if (!task.revision || !target) return;
  // Both searches are for the current review cycle. Even a confirmed chain of
  // commits cannot carry a previous cycle's correction into this review.
  const boundary = store.db
    .prepare(
      `SELECT coalesce(max(id),0) AS id FROM events WHERE task_id=$task AND
        (type IN ('ticket.pr_connected','review.published') OR
         (type='revision.changed' AND json_extract(data,'$.target')!=$target))`,
    )
    .get({ task: task.id, target });
  const after = Number(boundary!.id);
  for (const { receipt, attempt, savedId } of confirmedFixHistory(
    store,
    task,
    task.revision.head,
    after,
  )) {
    if (fixReceivedPublishedFindings(store, task, receipt, attempt, savedId))
      return { start: attempt.before.head };
  }

  // A no-change CI repair can clear the pending head before the branch moves.
  // The confirmed fix still calls for a comparison in the current review cycle,
  // but the comparison needs a confirmed chain to name the starting commit.
  const rows = store.db
    .prepare(
      `SELECT saved.id,saved.data,saved.run_id
      FROM events confirmed JOIN events saved
        ON saved.id=json_extract(confirmed.data,'$.receiptId') AND saved.task_id=confirmed.task_id
      WHERE confirmed.task_id=$task AND confirmed.type='author.fix_confirmed'
        AND saved.type='author.fixes_saved' AND saved.id<confirmed.id
        AND json_extract(saved.data,'$.target')=$target
        AND json_extract(saved.data,'$.head')=json_extract(confirmed.data,'$.revision.head')
        AND json_extract(saved.data,'$.head')!=json_extract(saved.data,'$.revision.head')
        AND saved.id>$after
      ORDER BY confirmed.id DESC`,
    )
    .all({ task: task.id, target, after });
  for (const row of rows) {
    const receipt: SavedFix = JSON.parse(String(row.data));
    if (
      fixReceivedPublishedFindings(
        store,
        task,
        receipt,
        reviewFixAttempt(receipt, String(row.run_id)),
        Number(row.id),
      )
    )
      return {};
  }
}

function confirmedReviewFixes(
  store: Store,
  task: Task,
  snapshot: ReviewSnapshot,
  depth: 1 | 2,
  conflictReview?: ReviewHandle,
): Omit<ReviewRecovery, 'runId'> | undefined {
  const review = conflictReview ?? task.review;
  if (
    task.kind !== 'code' ||
    task.reportOnly ||
    isTicket(task) ||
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
    publishedFeedbackForFingerprint(task, snapshot, last.fingerprint)
  )
    return;
  let keys = [
    ...new Set(
      snapshot.comments.map((c) => findingKey(task.id, c)).filter((k): k is string => !!k),
    ),
  ];
  if (!keys.length) return;
  const attempts: ReviewFixAttempt[] = [];
  const recentHeads = new Set([snapshot.revision.head]);
  for (const { receipt, attempt, savedId, cursor } of confirmedFixHistory(
    store,
    task,
    snapshot.revision.head,
  )) {
    if (!receipt.conflict || receipt.feedbackRevision) {
      const prior =
        releasedFeedback(store, task.id, attempt, receipt.target === undefined) ??
        (depth === 1 ? resumedFixFeedback(store, task, attempt, receipt, savedId) : undefined);
      if (prior) {
        if (receipt.conflict && prior.revision.head !== receipt.revision.head) return;
        const earlier = new Set(prior.comments.map((c) => findingKey(task.id, c)));
        keys = keys.filter((k) => earlier.has(k));
        attempts.push(attempt);
      } else if (
        receipt.conflict ||
        receipt.reviewId ||
        receipt.branch !== task.pr.branch ||
        receipt.targetBranch !== task.pr.targetBranch ||
        !confirmedCIRepair(store, task, attempt, savedId, cursor, depth === 1)
      )
        return;
    }
    if (!keys.length) return;
    if (attempts.length <= 1) recentHeads.add(attempt.before.head);
    if (attempts.length === depth) break;
  }
  if (attempts.length !== depth) return;
  if (
    depth === 2 &&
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

/** A former worker cancelled a pending plan on a base-only change before calling the model. */
export function cancelledReviewPlan(store: Store, task: Task) {
  const feedback = task.feedback;
  if (
    task.ref.provider !== 'github' ||
    task.ref.kind === 'ticket' ||
    task.review ||
    task.reviewRecovery ||
    task.draftStart ||
    task.pendingFix ||
    task.fixingMergeConflict ||
    task.ciRepairRevision ||
    !task.pr ||
    feedback?.status !== 'published' ||
    !task.revision ||
    task.revision.head !== feedback.revision.head ||
    task.revision.base === feedback.revision.base
  )
    return;
  const marker = `daddyloop:${task.id}:${task.generation - 1}:${task.round}`;
  const row = store.db
    .prepare(
      `
    SELECT o.result, j.id, q.data FROM operations o
    JOIN jobs j ON j.task_id=o.task_id
    JOIN events q ON q.task_id=j.task_id AND q.run_id=j.id AND q.type='review.architect_requested'
    WHERE o.id=? AND o.task_id=? AND o.status='done'
      AND j.rowid=(SELECT max(rowid) FROM jobs WHERE task_id=o.task_id)
      AND j.status='cancelled' AND json_extract(j.data,'$.kind')='plan'
      AND json_extract(j.data,'$.generation')=?
      AND EXISTS (SELECT 1 FROM events p WHERE p.task_id=o.task_id AND p.id<q.id
        AND p.type='review.published' AND json_extract(p.data,'$.reviewId')=json_extract(q.data,'$.reviewId')
        AND json_extract(p.data,'$.snapshot.revision.head')=?)
      AND EXISTS (SELECT 1 FROM events r WHERE r.task_id=o.task_id AND r.id>q.id
        AND r.type='revision.changed' AND json_extract(r.data,'$.generation')=?
        AND json_extract(r.data,'$.revision.head')=?)
      AND NOT EXISTS (SELECT 1 FROM events e WHERE e.task_id=o.task_id AND e.run_id=j.id
        AND e.type IN ('runtime.execution','session.attached','review.architect_planned'))
  `,
    )
    .get(
      marker,
      task.id,
      task.generation - 1,
      feedback.revision.head,
      task.generation,
      task.revision.head,
    );
  if (typeof row?.result !== 'string' || typeof row.id !== 'string') return;
  const review = JSON.parse(row.result) as ReviewHandle | null;
  const requested = JSON.parse(String(row.data)) as ReviewRecovery;
  if (
    review?.marker !== marker ||
    review.id !== requested.reviewId ||
    !sameRevision(review.revision, requested.revision) ||
    !sameRevision(review.revision, feedback.revision) ||
    requested.fingerprint !== feedbackFingerprint(feedback)
  )
    return;
  const restored = {
    ...task,
    revision: review.revision,
    review,
    snapshot: feedback,
    reviewFinished: true,
  };
  const evidence = repeatedReviewFindings(store, restored, feedback);
  if (
    !evidence ||
    JSON.stringify(evidence.attempts) !== JSON.stringify(requested.attempts) ||
    !Array.isArray(requested.criteria) ||
    !requested.criteria.length ||
    !requested.criteria.every((key) => evidence.criteria.includes(key))
  )
    return;
  return {
    ...restored,
    reviewRecovery: { ...evidence, criteria: requested.criteria, runId: row.id },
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

// A past plan is evidence of a failed strategy, never approval for the new head.
function earlierStrategy(
  store: Store,
  task: Task,
  attempt: ReviewFixAttempt,
  review: ReviewSnapshot,
  criteria: string[],
) {
  if (!attempt.reviewId) return;
  // The acceptance receipt was committed with the plan and worker assignment even
  // on versions that could leave the architect job cancelled or failed on restart.
  const row = store.db
    .prepare(
      `SELECT p.run_id, p.data FROM events p
       JOIN jobs j ON j.id=p.run_id AND j.task_id=p.task_id
       JOIN events saved ON saved.task_id=p.task_id AND saved.run_id=?
         AND saved.type='author.fixes_saved' AND saved.id>p.id
       WHERE p.task_id=? AND p.type='review.architect_planned'
         AND json_extract(j.data,'$.kind')='plan'
         AND json_extract(p.data,'$.reviewId')=?
         AND json_extract(p.data,'$.fingerprint')=?
       ORDER BY p.id DESC LIMIT 1`,
    )
    .get(attempt.runId, task.id, attempt.reviewId, feedbackFingerprint(review));
  if (typeof row?.run_id !== 'string') return;
  const receipt = JSON.parse(String(row.data)) as Pick<ReviewRecovery, 'revision' | 'criteria'>;
  if (!sameRevision(receipt.revision, review.revision) || !Array.isArray(receipt.criteria)) return;
  const repeated = criteria.filter((key) => receipt.criteria.includes(key));
  if (!repeated.length) return;
  const plan = store.messageById(task.id, row.run_id);
  if (plan?.runId === row.run_id && plan.role === 'author' && plan.sender === 'agent')
    return { criteria: repeated.slice(0, 8), text: plan.text.slice(0, 1200) };
}

export function recoveryEvidence(
  store: Store,
  task: Task,
  recovery: ReviewRecovery,
  feedback = task.feedback,
) {
  const attempts = recovery.attempts.map((attempt) => ({
    attempt,
    review: releasedFeedback(store, task.id, attempt),
  }));
  // The cooldown decides which criteria can trigger a paid plan. Other criteria
  // can still be failing in the same three publications and belong in that plan.
  const keys = (snapshot?: ReviewSnapshot) =>
    new Set(snapshot?.comments.map((comment) => findingKey(task.id, comment)));
  const previous = attempts.map(({ review }) => keys(review));
  const current = keys(feedback);
  const alsoRecurring =
    previous.length === 2 && recovery.criteria.every((key) => current.has(key))
      ? [...current].filter(
          (key): key is string =>
            !!key && !recovery.criteria.includes(key) && previous.every((set) => set.has(key)),
        )
      : [];
  const sample = [...recovery.criteria, ...alsoRecurring].slice(0, 8);
  // Keep all source references in the journal. Share a compact sample per revision in this turn.
  const excerptSize = Math.min(740, Math.floor(2100 / Math.max(1, sample.length)));
  const findings = (snapshot: ReviewSnapshot | undefined) =>
    sample.flatMap((key) => {
      const comment = snapshot?.comments.find((c) => findingKey(task.id, c) === key);
      return comment
        ? [{ key, id: comment.id, url: comment.url, body: comment.body.slice(0, excerptSize) }]
        : [];
    });
  return {
    criteria: recovery.criteria,
    alsoRecurring: alsoRecurring.length ? alsoRecurring.slice(0, 8) : undefined,
    fixes: attempts.map(({ attempt: a, review }) => {
      return {
        from: a.before.head,
        to: a.after,
        review: review?.url,
        findings: findings(review),
        previousStrategy: review && earlierStrategy(store, task, a, review, sample),
        workerReport: store.messageById(task.id, a.runId)?.text.slice(0, 1200),
      };
    }),
    current: {
      revision: recovery.revision,
      review: feedback?.url,
      summary: feedback?.body.slice(0, 1000),
      findings: findings(feedback),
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
