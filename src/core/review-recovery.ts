import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ReviewProvider } from '../providers/provider.js';
import { draftFingerprint, publishContentKey } from './broker.js';
import { matchesRecordedReplyText as matchesReplyText } from './security.js';
import type { Store } from './store.js';
import {
  requestsHumanInput,
  prRef,
  type PullRequest,
  sameRevision,
  type AgentResult,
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
  const snapshot = await provider.getReview(
    prRef(task),
    handle,
    (header) => {
      published = observeHeader(header);
    },
    (comments) => {
      if (published) observeComments(comments);
    },
  );
  if (!observeHeader(snapshot)) return;
  observeComments(snapshot.comments);
  if (store.setting(key) === true) return;
  const seen = new Set(snapshot.comments.map((comment) => comment.id));
  const incomplete = original.comments.some(({ id }) => !seen.has(id));
  // Keep the omission from the matching publication even if the final
  // account check fails. Only an authenticated full read can clear it.
  if (incomplete) store.setSetting(key, 'incomplete');
  if (provider.reviewAccount && (await provider.reviewAccount()) !== handle.authorId) return;
  if (incomplete || store.setting(key) === true) return;
  if (store.setting(key) === 'incomplete') store.setSetting(key, false);
  return snapshot;
}

export function savedCorrectionPublication(store: Store, task: Task, feedback: ReviewSnapshot) {
  if (!savedCorrectionRun(store, { ...task, feedback }, true)) return;
  return identifyPublishedFeedback(store, task, feedback);
}

// Negative evidence refers to the native publication, even if a later author
// did not receive it. Positive handoff still requires a saved correction.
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

export function savedCorrectionRun(store: Store, task: Task, includeConfirmedAncestor = false) {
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
        feedbackFingerprint?: string;
        branch?: string;
        targetBranch?: string;
        conflict?: boolean;
      };
      if (saved.feedbackHead !== undefined)
        return saved.feedbackHead === reviewed.head && saved.feedbackFingerprint === fingerprint;

      const eventId = Number(edge.id);
      if (saved.revision.head === reviewed.head) {
        const published =
          releasedFeedback(
            store,
            task.id,
            { runId: edge.run_id, before: saved.revision, reviewId: saved.reviewId },
            eventId,
          ) ??
          (saved.conflict &&
          !saved.reviewId &&
          saved.branch === branch &&
          saved.targetBranch === targetBranch
            ? legacyConflictFeedback(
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

function legacyConflictFeedback(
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
  attempt: Pick<ReviewFixAttempt, 'runId' | 'before' | 'reviewId'>,
  beforeEvent = Number.MAX_SAFE_INTEGER,
) {
  // The author reads the published native snapshot at admission, including in pre-upgrade stores.
  let row = store.db
    .prepare(
      "SELECT data FROM events WHERE task_id=? AND run_id=? AND type='author.feedback_snapshot' AND id<? ORDER BY id DESC LIMIT 1",
    )
    .get(taskId, attempt.runId, beforeEvent);
  if (!row && attempt.reviewId)
    row = store.db
      .prepare(
        "SELECT json_extract(data,'$.snapshot') AS data FROM events WHERE task_id=? AND type='review.published' AND json_extract(data,'$.reviewId')=? AND id<? ORDER BY id DESC LIMIT 1",
      )
      .get(taskId, attempt.reviewId, beforeEvent);
  if (typeof row?.data !== 'string') return;
  const snapshot: ReviewSnapshot = JSON.parse(row.data);
  if (snapshot.status === 'published' && sameRevision(snapshot.revision, attempt.before))
    return snapshot;
}

export const ciFixReason = 'Worker assigned to fix failing CI';

// Require the scheduler's actual CI assignment and the provider observation
// after its push. Missing feedback by itself says nothing about the job.
function confirmedCIRepair(
  store: Store,
  taskId: string,
  attempt: ReviewFixAttempt,
  saved: number,
  before: number,
) {
  const assignment = store.db
    .prepare(
      `SELECT s.data, json_extract(j.data,'$.generation') AS generation
       FROM jobs j JOIN events q ON q.run_id=j.id AND q.task_id=j.task_id
       JOIN events s ON s.id=(SELECT max(id) FROM events WHERE task_id=j.task_id AND id<q.id)
       WHERE j.task_id=? AND j.id=? AND j.status='completed' AND json_extract(j.data,'$.role')='author'
         AND q.type='job.queued' AND q.id<? AND s.type='task.state'`,
    )
    .get(taskId, attempt.runId, saved);
  if (!assignment) return false;
  const state = JSON.parse(String(assignment.data));
  if (
    state.state !== 'fixing' ||
    state.reason !== ciFixReason ||
    state.head !== attempt.before.head ||
    state.generation !== assignment.generation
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

/** Walk back to two real corrections, crossing only confirmed intermediate CI repairs. */
export function repeatedReviewFindings(
  store: Store,
  task: Task,
  snapshot: ReviewSnapshot,
): Omit<ReviewRecovery, 'runId'> | undefined {
  if (
    task.kind !== 'code' ||
    task.reportOnly ||
    !task.review ||
    !task.pr ||
    task.fixingMergeConflict ||
    snapshot.status !== 'published' ||
    !sameRevision(snapshot.revision, task.revision) ||
    !sameRevision(snapshot.revision, task.review.revision)
  )
    return;
  const last = task.reviewRecovery;
  // The worker consumes the whole publication and the accepted plan. Re-entering
  // with the same evidence must not elect a different subset of its findings.
  if (
    last &&
    last.reviewId === task.review.id &&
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
  let next = snapshot.revision;
  let cursor = Number.MAX_SAFE_INTEGER;
  const seen = new Set([next.head]);
  const saved = store.db
    .prepare(`SELECT e.id,e.data,e.run_id FROM events e JOIN jobs j ON j.id=e.run_id AND j.task_id=e.task_id
    WHERE e.task_id=? AND e.id<? AND e.type='author.fixes_saved' AND json_extract(e.data,'$.head')=?
    AND json_extract(e.data,'$.revision.head')!=? AND json_extract(j.data,'$.kind')='fix'
    ORDER BY e.id DESC LIMIT 1`);
  while (keys.length && attempts.length < 2) {
    const row = saved.get(task.id, cursor, next.head, next.head);
    if (!row) return;
    const receipt = JSON.parse(String(row.data)) as {
      revision: ReviewFixAttempt['before'];
      head: string;
      reviewId?: string;
      branch?: string;
      targetBranch?: string;
      conflict?: boolean;
    };
    if (receipt.conflict || seen.has(receipt.revision.head)) return;
    if (
      receipt.targetBranch !== undefined
        ? receipt.targetBranch !== task.pr.targetBranch || receipt.branch !== task.pr.branch
        : receipt.revision.base !== next.base
    )
      return;
    const attempt: ReviewFixAttempt = {
      runId: String(row.run_id),
      before: receipt.revision,
      after: receipt.head,
      reviewId: receipt.reviewId,
    };
    const prior = releasedFeedback(store, task.id, attempt, Number(row.id));
    if (prior) {
      const earlier = new Set(prior.comments.map((c) => findingKey(task.id, c)));
      keys = keys.filter((k) => earlier.has(k));
      attempts.push(attempt);
    } else if (
      receipt.reviewId ||
      receipt.branch !== task.pr.branch ||
      receipt.targetBranch !== task.pr.targetBranch ||
      !confirmedCIRepair(store, task.id, attempt, Number(row.id), cursor)
    )
      return;
    seen.add(attempt.before.head);
    next = attempt.before;
    cursor = Number(row.id);
  }
  if (attempts.length !== 2) return;
  if (
    last &&
    last.branch === task.pr.branch &&
    last.targetBranch === task.pr.targetBranch &&
    (last.revision.head === snapshot.revision.head ||
      last.revision.head === attempts[0].before.head)
  )
    keys = keys.filter((k) => !last.criteria.includes(k));
  if (!keys.length) return;
  return {
    reviewId: task.review.id,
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
  const row = store.db
    .prepare(
      `SELECT p.run_id, p.data FROM events p
       JOIN jobs j ON j.id=p.run_id AND j.task_id=p.task_id
       JOIN events saved ON saved.task_id=p.task_id AND saved.run_id=?
         AND saved.type='author.fixes_saved' AND saved.id>p.id
       WHERE p.task_id=? AND p.type='review.architect_planned'
         AND j.status='completed' AND json_extract(j.data,'$.kind')='plan'
         AND json_extract(p.data,'$.reviewId')=?
         AND json_extract(p.data,'$.fingerprint')=?
       ORDER BY p.id DESC LIMIT 1`,
    )
    .get(attempt.runId, task.id, attempt.reviewId, feedbackFingerprint(review));
  if (typeof row?.run_id !== 'string') return;
  const receipt = JSON.parse(String(row.data)) as Pick<ReviewRecovery, 'revision' | 'criteria'>;
  if (!sameRevision(receipt.revision, attempt.before) || !Array.isArray(receipt.criteria)) return;
  const repeated = criteria.filter((key) => receipt.criteria.includes(key));
  if (!repeated.length) return;
  const plan = store.messageById(task.id, row.run_id);
  if (plan?.runId === row.run_id && plan.role === 'author' && plan.sender === 'agent')
    return { criteria: repeated.slice(0, 8), text: plan.text.slice(0, 1200) };
}

export function recoveryEvidence(store: Store, task: Task, recovery: ReviewRecovery) {
  const attempts = recovery.attempts.map((attempt) => ({
    attempt,
    review: releasedFeedback(store, task.id, attempt),
  }));
  // The cooldown decides which criteria can trigger a paid plan. Other criteria
  // can still be failing in the same three publications and belong in that plan.
  const keys = (snapshot?: ReviewSnapshot) =>
    new Set(snapshot?.comments.map((comment) => findingKey(task.id, comment)));
  const previous = attempts.map(({ review }) => keys(review));
  const current = keys(task.feedback);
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
