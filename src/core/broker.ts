import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';
import {
  AppError,
  prRef,
  sameRevision,
  type Task,
  type Job,
  type PRRef,
  type ReviewSnapshot,
  type ReviewComment,
  type ReviewHandle,
  type PullRequest,
} from './types.js';
import type { Store } from './store.js';
import { redactCredentialPatterns, minimumRememberedSecretLength } from './security.js';
import { readReviewDecisions, reviewDecisionQuery } from './review-decisions.js';
import { Outbox } from './outbox.js';
import {
  assertConsistentReview,
  assertReviewNotDismissed,
  reviewCommentDigest,
  reviewFindingDigest,
} from './review-evidence.js';
import { sameOpenTarget, sameReviewTarget } from './pr-routing.js';
import { GitHubRetryError } from '../providers/github-quota.js';
import { assertDraft, tag, type ReviewProvider } from '../providers/provider.js';

const body = z.string().min(1).max(60000);
const schemas = {
  read_review: z.object({}).strict(),
  add_comment: z
    .object({
      key: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
      body,
      path: z.string().min(1).optional(),
      line: z.number().int().positive().optional(),
      side: z.enum(['LEFT', 'RIGHT']).default('RIGHT'),
      oldPath: z.string().optional(),
      startLine: z.number().int().positive().optional(),
    })
    .strict(),
  edit_comment: z.object({ id: z.string().min(1), body }).strict(),
  remove_comment: z
    .object({
      id: z.string().min(1),
      reason: body,
      outcome: z.enum(['withdrawn', 'deferred', 'rejected']),
    })
    .strict(),
  set_summary: z.object({ body }).strict(),
  record_decision: z
    .object({
      commentId: z.string().optional(),
      outcome: z.enum(['withdrawn', 'deferred', 'rejected', 'accepted', 'verified', 'disputed']),
      reason: body,
    })
    .strict(),
};
const descriptions: Record<keyof typeof schemas, string> = {
  read_review:
    'Read this task’s current native review and exact Markdown comments. Author access is limited to published feedback.',
  add_comment:
    'Create a native DRAFT comment. Reuse a descriptive acceptance-criterion key across rounds; preserve Markdown, code blocks, links and suggestions. Group related cases. State the trigger, expected outcome, observed failure and acceptance check. For a behavioral defect, specify what the worker’s permanent regression test must distinguish. This does not publish anything.',
  edit_comment:
    'Edit a comment belonging to the current draft review after rechecking its evidence. Preserve the full explanation and links.',
  remove_comment:
    'Withdraw a draft comment with an explicit recorded reason. Distinguish disproven problems from issues deferred by the human.',
  set_summary:
    'Update the current draft summary with covered, broken and unverified outcomes. For verified behavior cite the repository tests, commands and observations. Keep actionable findings in their native comments.',
  record_decision:
    'Persist a decision about a finding across review rounds. The author cannot verify their own fixes. Do not invent human decisions.',
};
export const dynamicTools = Object.entries(schemas).map(([name, schema]) => ({
  type: 'function',
  name,
  description: descriptions[name as keyof typeof schemas],
  inputSchema: z.toJSONSchema(schema, { target: 'draft-7' }),
}));

type ReviewObservation = {
  snapshot: ReviewSnapshot;
  version: number;
  encountered?: ReviewComment[];
  terminalState?: 'published' | 'dismissed';
};

type ReviewHeaderEvidence = {
  draftBody?: string;
  concurrentDraftBodies?: string[];
  observedAfter?: number;
  publishedBody?: string;
  supersededPublished?: string[];
  superseded?: string[];
  terminalState?: 'published' | 'dismissed';
};

type CommentEvidence = {
  comment: ReviewComment;
  superseded?: string[];
  observedAfter?: number;
  updatedAt?: number;
  latestKnownUpdate?: number;
};

function couldMaskReviewBody(recorded: string, actual: string) {
  if (recorded === actual) return true;
  if (!recorded.includes('[REDACTED]')) return false;
  const mask = '[REDACTED]';
  const fragments = recorded.split(mask);
  if (!actual.startsWith(fragments[0]) || !actual.endsWith(fragments.at(-1)!)) return false;
  // Every visible fragment must survive the historical masking in the same order.
  let visibleEnd = fragments[0].length;
  const suffixStart = actual.length - fragments.at(-1)!.length;
  for (const fragment of fragments.slice(1, -1)) {
    const next = actual.indexOf(fragment, visibleEnd);
    if (next < 0 || next + fragment.length > suffixStart) return false;
    visibleEnd = next + fragment.length;
  }
  if (visibleEnd > suffixStart) return false;
  // The old process inserted remembered masks before applying credential patterns.
  // Stop searching conservatively when the historical inputs cannot be narrowed down.
  let remaining = 4096;
  const matches = (index: number, offset: number, intermediate: string): boolean => {
    if (--remaining <= 0 || index >= 128) return true;
    if (index === fragments.length) return redactCredentialPatterns(intermediate) === recorded;
    const visible = fragments[index];
    const last = index === fragments.length - 1;
    const end = last ? actual.length - visible.length : actual.length;
    for (
      let next = last ? end : actual.indexOf(visible, offset);
      next >= offset && next <= end;
      next = last || next === end ? -1 : actual.indexOf(visible, next + 1)
    ) {
      const after = next + visible.length;
      if (
        next - offset >= minimumRememberedSecretLength &&
        matches(index + 1, after, intermediate + mask + visible)
      )
        return true;
      if (matches(index + 1, after, intermediate + actual.slice(offset, next) + visible))
        return true;
    }
    return false;
  };
  return matches(1, fragments[0].length, fragments[0]);
}

export const draftFingerprint = (s: ReviewSnapshot) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        s.authorId,
        s.revision.head,
        s.body,
        s.comments
          .map((c) => [c.id, c.body, c.location])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      ]),
    )
    .digest('hex');

export const publishContentKey = ({ marker, revision }: ReviewHandle) =>
  'review.publish-content:' + marker + ':publish:' + revision.head + ':' + revision.base;

// Match only the operation keys generated by call() and publish() for this handle.
export function isReviewWrite(review: ReviewHandle, key: string, request: string) {
  const prefix = review.marker + ':';
  if (!key.startsWith(prefix)) return false;
  const suffix = key.slice(prefix.length);
  if (suffix === 'publish')
    return (
      request ===
      createHash('sha256')
        .update(JSON.stringify({ review: review.id }))
        .digest('hex')
    );
  return (
    /^comment:[a-zA-Z0-9_-]{1,64}$/.test(suffix) ||
    /^[^:]+:(edit_comment|remove_comment|set_summary):.*:[a-f0-9]{24}$/.test(suffix)
  );
}

export class Broker {
  readonly outbox: Outbox;
  constructor(
    private store: Store,
    private provider: (ref: PRRef) => ReviewProvider,
    private observeMerge?: (task: Task, pr: PullRequest) => Promise<void>,
    private hasObservedMerge?: (task: Task) => boolean,
  ) {
    this.outbox = new Outbox(store);
  }

  async readReviewPR(task: Task, provider = this.provider(prRef(task))) {
    const pr = await provider.getPR(prRef(task));
    // Keep evidence for merge verification even when this open review must stop.
    if (task.ref.provider === 'github' && pr.state === 'merged')
      await this.observeMerge?.(task, pr);
    return pr;
  }

  assertOpenReview(task: Task) {
    if (this.hasObservedMerge?.(task))
      throw new AppError(
        'draft_changed',
        'GitHub already reported a merge. Verify the merged revision before continuing.',
      );
  }

  async ensureReview(task: Task) {
    if (task.review) return task.review;
    const marker =
      task.draftStart?.marker ?? `daddyloop:${task.id}:${task.generation}:${task.round}`;
    const provider = this.provider(prRef(task)),
      revision = task.revision!;
    const review = await this.outbox.perform(
      task.id,
      marker,
      revision,
      () => provider.createReview(prRef(task), revision, marker),
      async () => {
        const existing = await provider.findReview(prRef(task), marker);
        if (existing) return { found: true, value: { ...existing, revision } };
        if (provider.idempotentReviewCreation)
          return { found: true, value: await provider.createReview(prRef(task), revision, marker) };
        return { found: false };
      },
    );
    task.review = review;
    return review;
  }

  private reviewIdentity(task: Task, handle: ReviewHandle) {
    const ref = prRef(task);
    return [
      task.id,
      ref.provider,
      ref.host,
      ref.repo,
      ref.number,
      handle.id,
      handle.marker,
      handle.authorId,
      handle.revision.head,
    ];
  }

  private reviewObservationKey(task: Task, handle: ReviewHandle) {
    const key = 'review.observation:' + JSON.stringify(this.reviewIdentity(task, handle));
    if (task.ref.provider !== 'github') return key;
    // Older evidence used the comparison base as part of the key. Fold it into
    // the same native review before accepting a new observation or write.
    const migrationKey = 'review.identity:' + key;
    if (this.store.setting(migrationKey)) return key;
    const prefix = key.slice(0, -1) + ',';
    const migrate = () => {
      const legacy = <T>(kind: string) => {
        const start = kind + prefix;
        return this.store.db
          .prepare(
            "SELECT value FROM settings WHERE substr(key,1,?)=? AND substr(key,-1)=']' ORDER BY rowid",
          )
          .all(start.length, start)
          .map(({ value }) => JSON.parse(String(value)) as T);
      };
      const observations = legacy<ReviewObservation>('');
      const headers = legacy<ReviewHeaderEvidence>('review.header:');
      const terminalStates = [
        ...headers.map((header) => header.terminalState),
        ...observations.map((observation) => observation.terminalState),
      ];
      const terminalState = terminalStates.includes('dismissed')
        ? 'dismissed'
        : terminalStates.includes('published')
          ? 'published'
          : undefined;
      const last = observations.at(-1);
      if (last)
        this.store.setSetting(key, {
          ...last,
          terminalState,
          encountered: observations.flatMap(({ snapshot, encountered }) => [
            ...snapshot.comments,
            ...(encountered ?? []),
          ]),
        });
      if (headers.length) {
        const mergeBodies = (
          body: 'draftBody' | 'publishedBody',
          history: 'superseded' | 'supersededPublished',
        ) => {
          const old = new Set(headers.flatMap((header) => header[history] ?? []));
          const current =
            headers.findLast((header) => {
              const text = header[body];
              return text !== undefined && !old.has(reviewCommentDigest(text));
            }) ?? headers.findLast((header) => header[body] !== undefined);
          for (const header of headers) {
            const text = header[body];
            if (text !== undefined && text !== current?.[body]) old.add(reviewCommentDigest(text));
          }
          if (current?.[body] !== undefined) old.delete(reviewCommentDigest(current[body]));
          return { [body]: current?.[body], [history]: [...old] };
        };
        this.store.setSetting('review.header:' + key, {
          ...mergeBodies('draftBody', 'superseded'),
          ...mergeBodies('publishedBody', 'supersededPublished'),
          observedAfter:
            Math.max(...headers.map((header) => header.observedAfter ?? 0)) || undefined,
          terminalState,
        });
      }
      const comments = new Map<string, CommentEvidence>();
      for (const page of legacy<[string, CommentEvidence][]>('review.comments:')) {
        for (const [id, evidence] of page) {
          const known = comments.get(id);
          if (!known) {
            comments.set(id, evidence);
            continue;
          }
          const digest = reviewFindingDigest(evidence.comment);
          const knownDigest = reviewFindingDigest(known.comment);
          const old = new Set([...(known.superseded ?? []), ...(evidence.superseded ?? [])]);
          const timestamp = evidence.latestKnownUpdate ?? evidence.updatedAt;
          const knownTimestamp = known.latestKnownUpdate ?? known.updatedAt;
          const newer =
            timestamp !== undefined && knownTimestamp !== undefined && timestamp !== knownTimestamp
              ? timestamp > knownTimestamp
              : !old.has(digest);
          const current = newer ? evidence : known;
          if (knownDigest !== digest) old.add(current === evidence ? knownDigest : digest);
          old.delete(current === evidence ? digest : knownDigest);
          comments.set(id, {
            ...current,
            superseded: [...old],
            latestKnownUpdate: Math.max(timestamp ?? 0, knownTimestamp ?? 0) || undefined,
          });
        }
      }
      if (comments.size) this.store.setSetting('review.comments:' + key, [...comments]);
      this.store.setSetting(migrationKey, true);
    };
    if (this.store.db.isTransaction) migrate();
    else this.store.transaction(migrate);
    return key;
  }

  hasReviewObservation(task: Task, handle: ReviewHandle) {
    if (prRef(task).provider !== 'github') return false;
    if (this.store.setting(this.reviewObservationKey(task, handle))) return true;
    if (!handle.authorId || !handle.marker.startsWith('daddyloop:' + task.id + ':')) return false;
    // An older recovery may have saved the receipt before the event, or carried the
    // same native review to an advanced base after establishing its identity.
    const receipt = this.store.db
      .prepare(
        `SELECT op.result FROM operations op WHERE op.task_id=? AND op.id=? AND op.status='done'
       AND (
         EXISTS (SELECT 1 FROM events WHERE task_id=op.task_id
           AND type IN ('operation.recovered','operation.uncertain')
           AND json_extract(data, '$.operationId')=op.id)
         OR (SELECT SUM(CASE type WHEN 'operation.started' THEN 1 ELSE -1 END)
           FROM events WHERE task_id=op.task_id AND type IN ('operation.started','operation.refused')
           AND json_extract(data, '$.operationId')=op.id) > 1
         OR NOT EXISTS (SELECT 1 FROM events WHERE task_id=op.task_id AND type='operation.completed'
           AND json_extract(data, '$.operationId')=op.id)
       )`,
      )
      .get(task.id, handle.marker);
    if (!receipt) return false;
    const original = JSON.parse(String(receipt.result)) as ReviewHandle | null;
    return (
      original?.id === handle.id &&
      original.marker === handle.marker &&
      original.authorId === handle.authorId &&
      original.revision?.head === handle.revision.head
    );
  }

  private observationSequence(taskId: string) {
    return Number(
      this.store.db.prepare('SELECT max(id) AS seq FROM events WHERE task_id=?').get(taskId)?.seq ??
        0,
    );
  }

  checkedDraft(handle: ReviewHandle, snapshot: ReviewSnapshot): Job['checkedDraft'] {
    if (snapshot.status !== 'draft') return undefined;
    return {
      reviewId: handle.id,
      marker: handle.marker,
      authorId: snapshot.authorId,
      revision: snapshot.revision,
      bodyDigest: reviewCommentDigest(snapshot.body),
      comments: Object.fromEntries(
        snapshot.comments.map((comment) => [comment.id, reviewFindingDigest(comment)]),
      ),
    };
  }

  matchesCheckedDraft(task: Task, job: Job, snapshot: ReviewSnapshot) {
    const handle = task.review!;
    const checked = job.checkedDraft;
    return (
      checked?.reviewId === handle.id &&
      checked.marker === handle.marker &&
      snapshot.status === 'draft' &&
      checked.authorId === snapshot.authorId &&
      sameRevision(checked.revision, snapshot.revision) &&
      checked.bodyDigest === reviewCommentDigest(snapshot.body) &&
      isDeepStrictEqual(
        Object.values(checked.comments).sort(),
        snapshot.comments.map(reviewFindingDigest).sort(),
      ) &&
      this.matchesDraftObservation(task, handle, snapshot)
    );
  }

  private matchesDraftObservation(task: Task, handle: ReviewHandle, draft: ReviewSnapshot) {
    const key = this.reviewObservationKey(task, handle);
    const header = this.store.setting<ReviewHeaderEvidence>('review.header:' + key);
    const comments = new Map(
      this.store.setting<[string, CommentEvidence][]>('review.comments:' + key),
    );
    const observed = this.store.setting<ReviewObservation>(key);
    const listed = new Set(draft.comments.map((comment) => comment.id));
    const { removed } = this.deletionEvidence(task.id, handle.marker);
    return (
      !header?.terminalState &&
      !observed?.terminalState &&
      !header?.concurrentDraftBodies?.length &&
      (header?.draftBody === undefined || header.draftBody === draft.body) &&
      [...comments.keys(), ...(observed?.encountered ?? []).map((comment) => comment.id)].every(
        (id) => removed.has(id) || listed.has(id),
      ) &&
      draft.comments.every((comment) => {
        const known = comments.get(comment.id);
        return !known || reviewFindingDigest(known.comment) === reviewFindingDigest(comment);
      })
    );
  }

  assertCurrentDraftObservation(task: Task, handle: ReviewHandle, snapshot: ReviewSnapshot) {
    if (
      snapshot.status === 'draft' &&
      this.hasReviewObservation(task, handle) &&
      !this.matchesDraftObservation(task, handle, snapshot)
    )
      throw new GitHubRetryError(
        'github_read_unavailable',
        'Waiting for GitHub to confirm the observed draft contents.',
        Date.now() + 15000,
        false,
        503,
      );
  }

  readObservedReview(
    task: Task,
    handle: ReviewHandle,
    previous = task.snapshot,
    provider = this.provider(prRef(task)),
  ) {
    return this.hasReviewObservation(task, handle)
      ? this.readReviewObservation(task, handle, previous, provider)
      : provider.getReview(prRef(task), handle);
  }

  async readCurrentReview(
    task: Task,
    handle: ReviewHandle,
    previous?: ReviewSnapshot,
    provider = this.provider(prRef(task)),
  ) {
    if (!this.hasReviewObservation(task, handle)) return provider.getReview(prRef(task), handle);
    const snapshot = await this.readReviewObservation(task, handle, previous, provider);
    assertReviewNotDismissed(snapshot);
    await this.confirmReviewAccount(task, handle);
    return snapshot;
  }

  private async confirmReviewAccount(
    task: Task,
    handle: ReviewHandle,
    provider = this.provider(prRef(task)),
  ) {
    if ((await provider.reviewAccount?.()) !== handle.authorId)
      throw new AppError(
        'draft_changed',
        'Reconnect the original GitHub account to use this review.',
      );
  }

  private deletionEvidence(taskId: string, marker?: string) {
    const prefix = marker ? marker + ':' : 'daddyloop:' + taskId + ':';
    const rows = this.store.db
      .prepare(
        `SELECT op.id, op.result, (
        SELECT type FROM events WHERE task_id=op.task_id AND json_extract(data, '$.operationId')=op.id
          AND type IN ('operation.completed', 'operation.recovered')
        ORDER BY id DESC LIMIT 1
      ) AS event FROM operations op WHERE op.task_id=? AND op.status='done' AND op.id GLOB ?`,
      )
      .all(taskId, prefix + '*:remove_comment:*');
    const removed = new Set<string>();
    const suspect = new Set<string>();
    for (const row of rows) {
      const parts = String(row.id).slice(prefix.length).split(':');
      if (parts[marker ? 1 : 3] !== 'remove_comment') continue;
      const result = JSON.parse(String(row.result)) as { id?: string; confirmed?: boolean } | null;
      if (!result?.id) continue;
      if (result.confirmed || row.event === 'operation.completed') removed.add(result.id);
      else suspect.add(result.id);
    }
    for (const id of removed) suspect.delete(id);
    return { removed, suspect };
  }

  unconfirmedDeletionIds(task: Task) {
    return this.deletionEvidence(task.id).suspect;
  }

  async readReviewObservation(
    task: Task,
    handle: ReviewHandle,
    previous?: ReviewSnapshot,
    provider = this.provider(prRef(task)),
    replaySummary?: string,
    receiptOnly = false,
  ) {
    const ref = prRef(task);
    const attachment = (current: Task) =>
      JSON.stringify([
        current.generation,
        current.groupId,
        current.ref,
        current.state,
        current.revision,
        current.pr?.branch,
        current.pr?.targetBranch,
        current.pr?.cloneUrl,
        current.pr?.targetCloneUrl,
        current.review?.id,
        current.draftStart?.marker,
        current.conflictFeedbackReview?.id,
        current.previousPublishedReview?.id,
      ]);
    const pinned = this.store.getTask(task.id);
    const group = task.groupId ? this.store.getGroup(task.groupId) : undefined;
    const ensureObservationTarget = () => {
      const latest = this.store.getTask(task.id);
      const latestGroup = task.groupId ? this.store.getGroup(task.groupId) : undefined;
      if (
        latest.groupId !== task.groupId ||
        !isDeepStrictEqual(latest.ref, task.ref) ||
        latestGroup?.deletedAt ||
        latestGroup?.deletion ||
        latestGroup?.daddyState === 'archived'
      )
        throw new AppError('stale_task', 'The original review no longer belongs to this task');
      return { latest, latestGroup };
    };
    const ensureCurrent = () => {
      const { latest, latestGroup } = ensureObservationTarget();
      if (
        pinned.generation !== task.generation ||
        attachment(pinned) !== attachment(latest) ||
        latestGroup?.generation !== group?.generation ||
        (latestGroup?.daddyState === 'paused' && task.state !== 'paused')
      )
        throw new AppError('stale_task', 'The task changed while reading the original review');
      return latest;
    };
    ensureCurrent();
    const key = this.reviewObservationKey(task, handle);
    const observed = this.store.setting<ReviewObservation>(key);
    const headerKey = 'review.header:' + key;
    let initialHeader = this.store.setting<ReviewHeaderEvidence>(headerKey);
    const placeholder = 'Review in progress.\n\n' + tag(handle.marker);
    // A read can see an applied write before its receipt. Its intended text
    // cannot displace a different version already observed during that write.
    const matchesDraftWrite = (
      element: string,
      body: string,
      previous: string | undefined,
      observation?: { after: number; through: number },
    ) => {
      if (previous === undefined || previous === body) return false;
      return !!this.store.db
        .prepare(
          `SELECT 1 FROM operations op
           WHERE op.task_id=? AND op.id GLOB ? AND (? IS NOT NULL OR op.status='pending')
           AND EXISTS (
             SELECT 1 FROM events e WHERE e.id=(
               SELECT id FROM events WHERE task_id=op.task_id AND type='operation.started'
               AND json_extract(data,'$.operationId')=op.id ORDER BY id DESC LIMIT 1
             )
             AND json_extract(e.data,'$.draftWrite.element')=?
             AND json_extract(e.data,'$.draftWrite.after')=?
             AND json_extract(e.data,'$.draftWrite.before') IS ${observation ? '' : 'NOT '}?
             AND (? IS NULL OR e.id BETWEEN ? AND ?)
           ) LIMIT 1`,
        )
        .get(
          task.id,
          handle.marker + ':*',
          observation?.through ?? null,
          element,
          reviewCommentDigest(body),
          reviewCommentDigest(previous),
          observation?.through ?? null,
          observation?.after ?? null,
          observation?.through ?? null,
        );
    };
    // A validated response about this review is still evidence after the caller
    // loses access. Only the complete read may update the task or return data.
    const recordHeader = (header: ReviewSnapshot) => {
      ensureObservationTarget();
      if (header.authorId !== handle.authorId || !sameRevision(header.revision, handle.revision))
        throw new AppError('draft_changed', 'The original GitHub review changed owner or commit.');
      const current = this.store.setting<ReviewHeaderEvidence>(headerKey) ?? {};
      if (header.dismissed) current.terminalState = 'dismissed';
      else if (header.status === 'published') current.terminalState ??= 'published';
      if (header.status === 'published') {
        const last =
          current.publishedBody ??
          (observed?.snapshot.status === 'published' ? observed.snapshot.body : undefined) ??
          (previous?.status === 'published' ? previous.body : undefined) ??
          (handle.observedState === 'published' ? handle.observedBody : undefined);
        const old = new Set(current.supersededPublished);
        if (last === undefined) {
          for (const digest of current.superseded ?? []) old.add(digest);
          if (current.draftBody !== undefined) old.add(reviewCommentDigest(current.draftBody));
          old.delete(reviewCommentDigest(header.body));
        }
        if (
          !old.has(reviewCommentDigest(header.body)) &&
          !(last !== undefined && last !== placeholder && header.body === placeholder)
        ) {
          if (last !== undefined && last !== header.body) old.add(reviewCommentDigest(last));
          current.publishedBody = header.body;
          current.supersededPublished = [...old];
        } else current.publishedBody = last;
      }
      if (header.status === 'draft' && !(receiptOnly && header.body === replaySummary)) {
        const lastBody =
          current.draftBody ??
          handle.observedBody ??
          (observed?.snapshot.status === 'draft' ? observed.snapshot.body : undefined) ??
          (previous?.status === 'draft' ? previous.body : undefined);
        const old = new Set(current.superseded);
        if (
          header.body !== lastBody &&
          !matchesDraftWrite('summary', header.body, lastBody) &&
          (!old.has(reviewCommentDigest(header.body)) || header.body === replaySummary) &&
          !(lastBody !== undefined && lastBody !== placeholder && header.body === placeholder)
        ) {
          const concurrent =
            current.draftBody !== initialHeader?.draftBody ||
            !isDeepStrictEqual(current.concurrentDraftBodies, initialHeader?.concurrentDraftBodies);
          // GitHub can serve the submitted body before the PUT returns. Treat
          // that body the same way whether a GET or the receipt recorded it.
          const submitted =
            concurrent &&
            !current.concurrentDraftBodies?.length &&
            current.draftBody !== undefined &&
            current.observedAfter !== undefined &&
            matchesDraftWrite('summary', current.draftBody, initialHeader?.draftBody, {
              after: (initialHeader?.observedAfter ?? 0) + 1,
              through: current.observedAfter,
            });
          const alternatives = new Set(current.concurrentDraftBodies);
          if ((concurrent && !submitted) || alternatives.has(header.body)) {
            alternatives.add(header.body);
            current.concurrentDraftBodies = [...alternatives];
          } else {
            for (const body of alternatives) old.add(reviewCommentDigest(body));
            if (lastBody !== undefined) old.add(reviewCommentDigest(lastBody));
            old.delete(reviewCommentDigest(header.body));
            current.draftBody = header.body;
            delete current.concurrentDraftBodies;
            current.observedAfter = this.observationSequence(task.id);
            current.superseded = [...old];
          }
        } else current.draftBody = lastBody;
      }
      this.store.setSetting(headerKey, current);
    };
    if (
      handle.observedState === undefined &&
      handle.observedBody !== undefined &&
      initialHeader?.draftBody === undefined
    ) {
      recordHeader({
        status: 'draft',
        body: handle.observedBody,
        authorId: handle.authorId,
        revision: handle.revision,
        url: ref.url,
        comments: [],
      });
      initialHeader = this.store.setting<ReviewHeaderEvidence>(headerKey);
    }
    const commentsKey = 'review.comments:' + key;
    const supersededPendingComment = (comment: ReviewComment, previous?: string) => {
      const addition = comment.body.match(/<!-- (daddyloop:[^>]+:comment:[^>]+) -->/)?.[1];
      return (
        matchesDraftWrite(comment.id, comment.body, previous) ||
        (!!addition && matchesDraftWrite(addition, comment.body, previous))
      );
    };

    let headerObserved = false;
    let commentsObserved = false;
    const recordComments = (comments: ReviewComment[], updatedAt?: Map<string, number>) => {
      ensureObservationTarget();
      if (!headerObserved) return;
      commentsObserved = true;
      const saved = new Map(this.store.setting<[string, CommentEvidence][]>(commentsKey));
      const observedAfter = this.observationSequence(task.id);
      for (const comment of comments) {
        const previous = saved.get(comment.id);
        const old = new Set(previous?.superseded);
        const timestamp = updatedAt?.get(comment.id);
        const previousTimestamp = previous?.updatedAt;
        const latestKnownUpdate = previous?.latestKnownUpdate ?? previousTimestamp;
        const digest = reviewFindingDigest(comment);
        if (supersededPendingComment(comment, previous?.comment.body)) continue;
        if (
          latestKnownUpdate !== undefined &&
          timestamp !== undefined &&
          timestamp < latestKnownUpdate
        )
          continue;
        if (
          old.has(digest) &&
          !(
            timestamp !== undefined &&
            previousTimestamp !== undefined &&
            timestamp > previousTimestamp
          )
        )
          continue;
        old.delete(digest);
        if (previous && reviewFindingDigest(previous.comment) !== reviewFindingDigest(comment))
          old.add(reviewFindingDigest(previous.comment));
        saved.set(comment.id, {
          comment,
          superseded: [...old],
          latestKnownUpdate: timestamp ?? latestKnownUpdate,
          updatedAt:
            timestamp ??
            (previous && reviewFindingDigest(previous.comment) === digest
              ? previousTimestamp
              : undefined),
          observedAfter:
            previous && reviewFindingDigest(previous.comment) === reviewFindingDigest(comment)
              ? previous.observedAfter
              : observedAfter,
        });
      }
      this.store.setSetting(commentsKey, [...saved]);
    };
    const snapshot = await provider.getReview(
      ref,
      handle,
      (header) => {
        recordHeader(header);
        headerObserved = true;
      },
      recordComments,
    );
    if (!headerObserved && snapshot.authorId) {
      recordHeader(snapshot);
      headerObserved = true;
    }
    if (!commentsObserved && snapshot.authorId) recordComments(snapshot.comments);
    const observation = this.store.transaction(() => {
      const latest = ensureCurrent();
      const current = this.store.setting<typeof observed>(key);
      const snapshots = [previous, current?.snapshot] as const;
      const known = previous?.status === 'published' ? previous : (current?.snapshot ?? previous);
      if (
        snapshot.authorId &&
        (snapshot.authorId !== handle.authorId || !sameRevision(snapshot.revision, handle.revision))
      )
        throw new AppError('draft_changed', 'The original GitHub review changed owner or commit.');
      if (!snapshot.dismissed) {
        if (current?.snapshot.dismissed) assertReviewNotDismissed(current.snapshot);
        if (previous?.dismissed) assertReviewNotDismissed(previous);
      }
      const header = this.store.setting<ReviewHeaderEvidence>(headerKey);
      const terminalStates = [
        header?.terminalState,
        handle.observedState,
        current?.terminalState,
        ...[...snapshots, snapshot].map((item) =>
          item?.dismissed ? 'dismissed' : item?.status === 'published' ? 'published' : undefined,
        ),
      ];
      const terminalState = terminalStates.includes('dismissed')
        ? 'dismissed'
        : terminalStates.includes('published')
          ? 'published'
          : undefined;
      // A fulfilled removal is durable before the cached snapshot or decision is updated.
      const prefix = handle.marker + ':';
      const confirmed = this.store.db
        .prepare(
          "SELECT id, result FROM operations WHERE task_id=? AND status='done' AND id GLOB ? ORDER BY rowid",
        )
        .all(task.id, prefix + '*');
      const required = new Map<string, ReviewComment>();
      const { removed, suspect } = this.deletionEvidence(task.id, handle.marker);
      for (const prior of [previous?.comments, current?.snapshot.comments, current?.encountered])
        for (const comment of prior ?? []) required.set(comment.id, comment);
      for (const row of confirmed) {
        const [part, , ...rest] = String(row.id).slice(prefix.length).split(':');
        if (part === 'comment' && !rest.length) {
          const comment = JSON.parse(String(row.result)) as ReviewComment | null;
          if (comment?.id && typeof comment.body === 'string') required.set(comment.id, comment);
        }
      }
      for (const [id, evidence] of this.store.setting<[string, CommentEvidence][]>(commentsKey) ??
        [])
        required.set(id, evidence.comment);
      for (const id of removed) required.delete(id);
      // A partial response still confirms the IDs it contains. Retain the last
      // complete snapshot while requiring the union to be visible next time.
      let incomplete: GitHubRetryError | undefined;
      try {
        for (const prior of snapshots)
          assertConsistentReview(prior && { ...prior, comments: [] }, snapshot, placeholder);
        if (
          (snapshot.status === 'draft' &&
            (header?.concurrentDraftBodies?.length ||
              (header?.draftBody !== undefined &&
                snapshot.body !== header.draftBody &&
                !(receiptOnly && snapshot.body === replaySummary)))) ||
          (snapshot.status === 'published' &&
            header?.publishedBody !== undefined &&
            snapshot.body !== header.publishedBody) ||
          ((snapshot.status === 'published' || snapshot.status === 'draft') &&
            snapshot.comments.some((comment) => {
              const latest = required.get(comment.id);
              return (
                latest &&
                ((snapshot.status === 'published' &&
                  reviewFindingDigest(latest) !== reviewFindingDigest(comment)) ||
                  supersededPendingComment(comment, latest.body))
              );
            })) ||
          (terminalState === 'dismissed' && !snapshot.dismissed) ||
          (terminalState === 'published' &&
            snapshot.status !== 'published' &&
            !snapshot.dismissed) ||
          [...suspect].some(
            (id) => !removed.has(id) && !snapshot.comments.some((comment) => comment.id === id),
          )
        )
          throw new GitHubRetryError(
            'github_read_unavailable',
            'Waiting for GitHub to confirm the review state and known findings.',
            Date.now() + 15000,
            false,
            503,
          );
        assertConsistentReview({ ...snapshot, comments: [...required.values()] }, snapshot);
      } catch (error) {
        if (!(error instanceof GitHubRetryError)) throw error;
        incomplete = error;
      }
      const version = (current?.version ?? 0) + 1;
      const readConcurrently = current?.version !== observed?.version;
      // Another reader of the same complete draft need not make this read fail.
      // A newer comment page can still invalidate both snapshots.
      const compatibleRead =
        readConcurrently &&
        snapshot.status === 'draft' &&
        isDeepStrictEqual(current?.snapshot, snapshot) &&
        snapshot.comments.every((comment) => {
          const latest = required.get(comment.id);
          return !latest || reviewFindingDigest(latest) === reviewFindingDigest(comment);
        });
      if (incomplete || (readConcurrently && !compatibleRead)) {
        // Ignore missing reviews and stale draft states for display, keeping
        // their independently validated comment IDs for the next reconciliation.
        for (const comment of snapshot.comments)
          if (!removed.has(comment.id)) required.set(comment.id, comment);
        const baseline = current?.snapshot ?? previous ?? snapshot;
        this.store.setSetting(key, {
          snapshot: baseline,
          version,
          encountered: [...required.values()],
          terminalState,
        });
        return {
          error:
            incomplete ??
            new GitHubRetryError(
              'github_read_unavailable',
              'The original review was read concurrently. Read it again.',
              Date.now() + 15000,
              false,
              503,
            ),
        };
      }
      if (receiptOnly && snapshot.status === 'draft' && snapshot.body === replaySummary)
        return { snapshot };
      // Keep the published state for display while recording GitHub's explicit dismissal.
      const saved =
        snapshot.dismissed && known?.status === 'published'
          ? { ...snapshot, status: known.status }
          : snapshot;
      this.store.setSetting(key, { snapshot: saved, version, terminalState });
      if (snapshot.dismissed) {
        if (!latest.review || latest.review.id === handle.id) {
          latest.review = handle;
          latest.reviewAdmission = handle.id;
          latest.snapshot = saved;
          this.store.saveTask(latest);
        }
        task.snapshot = saved;
      }
      return { snapshot: saved };
    });
    if (observation.error) throw observation.error;
    return observation.snapshot;
  }

  async resolveGitHubDraft(
    task: Task,
    provider: ReviewProvider,
    beforeWrite?: (owner: string) => Promise<void>,
  ) {
    const intent = task.draftStart!;
    const { marker, revision } = intent;
    const ref = intent.ref ?? prRef(task);
    if (!provider.reviewAccount || !provider.inspectReviewStart || !provider.postReview) {
      if (!beforeWrite) {
        if (!provider.idempotentReviewCreation) return;
        const row = this.store.db
          .prepare("SELECT result FROM operations WHERE task_id=? AND id=? AND status='done'")
          .get(task.id, marker);
        if (!row?.result) return;
        const handle = JSON.parse(String(row.result)) as ReviewHandle;
        if (handle.marker !== marker || !sameRevision(handle.revision, revision))
          throw new AppError('draft_changed', 'The recorded draft belongs to another revision.');
        task.snapshot = await provider.getReview(ref, handle);
        return handle;
      }
      return this.ensureReview(task);
    }

    const owner = await provider.reviewAccount();
    if (intent.owner && intent.owner !== owner)
      throw new AppError(
        'draft_owner_changed',
        'Reconnect the original GitHub account to recover the draft.',
      );

    const operation = this.store.db
      .prepare('SELECT status, result FROM operations WHERE task_id=? AND id=?')
      .get(task.id, marker);
    const confirmed =
      operation?.status === 'done'
        ? (JSON.parse(String(operation.result)) as ReviewHandle)
        : undefined;
    const uncertain = this.outbox.writeEvidence(task.id, marker) === 'unknown';
    if (uncertain && !intent.owner)
      throw new AppError(
        'draft_owner_unknown',
        'The original GitHub account was not recorded. Inspect the existing review before continuing.',
      );
    const discoveryKey = 'review.discovery:' + marker;
    let discovered = this.store.setting<ReviewHandle>(discoveryKey);
    const candidatePrefix =
      'review.candidates:' + JSON.stringify([marker, ref, owner, revision.head]) + ':';
    const candidateKey = (id: string) => candidatePrefix + id;
    const rememberCandidate = (handle: ReviewHandle) => {
      if (handle.authorId !== owner || handle.revision.head !== revision.head) return;
      const key = candidateKey(handle.id);
      const candidates = this.store.setting<ReviewHandle[]>(key) ?? [];
      if (
        candidates.some(
          (item) =>
            item.observedState === handle.observedState &&
            item.observedBody === handle.observedBody,
        )
      )
        return;
      this.store.setSetting(key, [...candidates, handle]);
    };
    const persistObservation = (handle: ReviewHandle) => {
      if (
        handle.revision.head !== revision.head ||
        handle.authorId !== owner ||
        handle.marker !== marker ||
        (discovered && discovered.id !== handle.id)
      )
        throw new AppError('draft_changed', 'The original GitHub review changed identity.');
      const terminal = discovered?.observedState;
      if (terminal === 'dismissed' || (terminal === 'published' && !handle.observedState)) return;
      const placeholder = 'Review in progress.\n\n' + tag(marker);
      if (
        discovered?.observedBody !== undefined &&
        discovered.observedBody !== placeholder &&
        handle.observedBody === placeholder &&
        terminal === handle.observedState
      )
        return;
      const headerKey = 'review.header:' + this.reviewObservationKey(task, { ...handle, revision });
      const evidence = this.store.setting<ReviewHeaderEvidence>(headerKey) ?? {};
      if (handle.observedState === 'published' && handle.observedBody !== undefined) {
        const superseded = new Set([
          ...(evidence.supersededPublished ?? []),
          ...(evidence.superseded ?? []),
        ]);
        const digest = reviewCommentDigest(handle.observedBody);
        if (evidence.publishedBody !== undefined && superseded.has(digest)) return;
        for (const body of [discovered?.observedBody, evidence.draftBody, evidence.publishedBody]) {
          if (body !== undefined && body !== handle.observedBody)
            superseded.add(reviewCommentDigest(body));
        }
        superseded.delete(digest);
        evidence.supersededPublished = [...superseded];
        evidence.publishedBody = handle.observedBody;
      } else if (!handle.observedState && handle.observedBody !== undefined) {
        const superseded = new Set(evidence.superseded);
        const digest = reviewCommentDigest(handle.observedBody);
        const previous = evidence.draftBody ?? discovered?.observedBody;
        // An older transfer could record the original template over an observed empty body.
        if (superseded.has(digest) && !(handle.observedBody === '' && previous === placeholder))
          return;
        superseded.delete(digest);
        if (previous !== undefined && previous !== handle.observedBody) {
          superseded.add(reviewCommentDigest(previous));
          evidence.observedAfter = this.observationSequence(task.id);
        }
        evidence.superseded = [...superseded];
        evidence.draftBody = handle.observedBody;
      }
      if (handle.observedState) evidence.terminalState = handle.observedState;
      discovered = handle;
      this.store.setSetting(headerKey, evidence);
      this.store.setSetting(discoveryKey, handle);
    };
    const observeMatch = (handle: ReviewHandle, replay = false) => {
      this.store.transaction(() => {
        if (
          (!discovered || discovered.id === handle.id) &&
          handle.authorId === owner &&
          handle.revision.head === revision.head &&
          handle.marker === marker
        ) {
          const key = candidateKey(handle.id);
          for (const candidate of this.store.setting<ReviewHandle[]>(key) ?? [])
            persistObservation(candidate);
          this.store.db.prepare('DELETE FROM settings WHERE key=?').run(key);
        }
        if (!replay) persistObservation(handle);
      });
    };
    // A previous version could bind the ID while only partway through its candidates.
    if (discovered) observeMatch(discovered, true);
    const observed = confirmed
      ? undefined
      : await provider.inspectReviewStart(
          ref,
          marker,
          owner,
          observeMatch,
          discovered?.id,
          uncertain && !discovered ? rememberCandidate : undefined,
        );
    if (observed?.match) observeMatch(observed.match);
    const match = confirmed ?? discovered;
    if (!match) {
      if (uncertain)
        throw new AppError(
          'draft_lookup_pending',
          'Waiting for the original GitHub review to become visible.',
        );
      if (!beforeWrite) return;
      if (observed?.occupied)
        throw new AppError(
          'draft_occupied',
          'A different pending GitHub review occupies this account.',
        );
      await beforeWrite(owner);
    }

    // Save the native ID before reading the contents. The marker can disappear if the
    // account holder edits or submits the draft while GitHub is still serving stale lists.
    const handle = await this.outbox.perform<ReviewHandle>(
      task.id,
      marker,
      revision,
      () =>
        match
          ? Promise.resolve({ ...match, revision })
          : provider.postReview!(ref, revision, marker, owner),
      async () => (match ? { found: true, value: { ...match, revision } } : { found: false }),
      (error) =>
        error instanceof AppError &&
        [
          'provider_400',
          'provider_401',
          'provider_403',
          'provider_404',
          'provider_422',
          'provider_429',
          'draft_creation_race',
        ].includes(error.code),
    );
    if (
      handle.authorId !== owner ||
      handle.marker !== marker ||
      !sameRevision(handle.revision, revision)
    )
      throw new AppError('draft_changed', 'The original GitHub review changed identity.');
    this.store.db
      .prepare('DELETE FROM settings WHERE substr(key, 1, ?) = ?')
      .run(candidatePrefix.length, candidatePrefix);
    task.snapshot = await this.readReviewObservation(
      task,
      handle,
      confirmed ? task.snapshot : undefined,
      provider,
    );
    if (task.snapshot.dismissed) {
      task.review = handle;
      task.reviewAdmission = handle.id;
      assertReviewNotDismissed(task.snapshot);
    }
    return handle;
  }

  reconcileDraftEdits(task: Task, draft: ReviewSnapshot) {
    const review = task.review!;
    if (
      task.ref.provider !== 'github' ||
      !review.authorId ||
      draft.authorId !== review.authorId ||
      draft.status !== 'draft' ||
      draft.revision.head !== review.revision.head
    )
      return;
    const rows = this.store.pendingReviewWrites(task.id, review.marker).filter(
      (row) =>
        String(row.id)
          .slice(review.marker.length + 1)
          .split(':')[1] === 'edit_comment',
    );
    if (!rows.length) return;
    const original = this.store.db.prepare(
      "SELECT 1 FROM operations WHERE task_id=? AND status='done' AND (id GLOB ? OR id GLOB ?) AND json_extract(result,'$.id')=? AND json_extract(result,'$.body')=?",
    );
    // Legacy REST refusals have a durable event naming both the exact operation and native comment.
    const failure = this.store.db.prepare(
      "SELECT json_extract(data,'$.error') AS error FROM events WHERE task_id=? AND type='operation.uncertain' AND json_extract(data,'$.operationId')=? ORDER BY id DESC LIMIT 1",
    );
    this.store.transaction(() => {
      for (const row of rows) {
        const key = String(row.id);
        if (this.outbox.isActive(key)) continue;
        const error = failure.get(task.id, key)?.error;
        for (const comment of draft.comments) {
          const marker = comment.body.match(/\n\n<!-- daddyloop:[^>]+ -->$/)?.[0] ?? '';
          const body = marker ? comment.body.slice(0, -marker.length) : comment.body;
          const digest = createHash('sha256')
            .update(JSON.stringify({ id: comment.id, body }))
            .digest('hex');
          if (digest === row.request) {
            this.store.db
              .prepare(
                "UPDATE operations SET status='done',result=? WHERE id=? AND status='pending'",
              )
              .run(JSON.stringify(comment), key);
            this.store.event(task.id, 'operation.recovered', { operationId: key });
            break;
          }
          if (
            typeof error === 'string' &&
            error.startsWith(
              `AppError: PATCH /repos/${task.ref.repo}/pulls/comments/${comment.id}: HTTP 404 `,
            ) &&
            original.get(
              task.id,
              review.marker + ':comment:*',
              review.marker + ':*:edit_comment:*',
              comment.id,
              comment.body,
            )
          ) {
            this.store.db
              .prepare("DELETE FROM operations WHERE id=? AND status='pending'")
              .run(key);
            this.store.event(task.id, 'operation.refused', {
              operationId: key,
              error:
                'Legacy comment edit returned HTTP 404; the confirmed draft text was preserved.',
            });
            break;
          }
        }
      }
    });
  }
  readDecisions(job: Job, pinned: Task, input: unknown) {
    const task = this.store.getTask(job.taskId);
    if (
      task.id !== pinned.id ||
      pinned.generation !== job.generation ||
      task.generation !== job.generation ||
      task.state === 'paused' ||
      !sameRevision(task.revision, pinned.revision) ||
      task.pr?.mergeCommit !== pinned.pr?.mergeCommit
    )
      throw new AppError(
        'stale_run',
        'This run no longer has access to the pinned decision history',
      );
    return readReviewDecisions(this.store, pinned, job.role, reviewDecisionQuery.parse(input));
  }
  async call(
    job: Job,
    tool: string,
    input: unknown,
    callId: string = randomUUID(),
  ): Promise<unknown> {
    const task = this.store.getTask(job.taskId);
    if (task.generation !== job.generation || task.state === 'paused')
      throw new AppError('stale_run', 'This run no longer has permission to change the task');
    if (job.kind === 'plan')
      throw new AppError('role_forbidden', 'Architecture planning has no native review tools', 403);
    if (job.kind === 'verify_merge')
      throw new AppError('role_forbidden', 'Merge verification is read-only', 403);
    if (!Object.hasOwn(schemas, tool))
      throw new AppError('unknown_tool', 'Unknown review tool', 400);
    if (job.role === 'author' && !['read_review', 'record_decision'].includes(tool))
      throw new AppError('role_forbidden', 'Only the reviewer can edit review comments', 403);
    const provider = this.provider(prRef(task));
    const ref = prRef(task);
    const readOnly = tool === 'read_review';
    const writesDraft = !readOnly && tool !== 'record_decision';
    if (readOnly) schemas.read_review.parse(input);
    const readsFeedback = readOnly || tool === 'record_decision';
    const ciSource =
      readsFeedback &&
      job.kind === 'fix' &&
      job.role === 'author' &&
      sameRevision(task.ciRepairRevision, task.revision) &&
      !(task.reviewAdmission && task.snapshot?.status === 'published') &&
      task.previousPublishedReview?.id !== task.review?.id &&
      task.previousPublishedReview?.revision.head === task.revision?.head
        ? task.previousPublishedReview
        : undefined;
    const handle =
      ciSource ?? task.review ?? (readsFeedback ? task.conflictFeedbackReview : undefined);
    if (!handle) throw new AppError('review_missing', 'No native review is attached to this task');
    const original =
      ref.provider === 'github' &&
      handle.authorId &&
      (task.reviewAdmission === handle.id ||
        task.conflictFeedbackReview?.id === handle.id ||
        ciSource?.id === handle.id ||
        this.hasReviewObservation(task, handle));
    const { base, start, revisionId } = handle.revision;
    const seenKey =
      'review.observation:' +
      JSON.stringify([...this.reviewIdentity(task, handle), base, start, revisionId]) +
      ':seen:' +
      job.id;
    const seen = original
      ? (this.store.setting<ReviewSnapshot>(seenKey) ?? task.snapshot)
      : undefined;
    const updateCheckedDraft = (
      update: (draft: NonNullable<Job['checkedDraft']>) => Job['checkedDraft'],
    ) => {
      const current = job.checkedDraft;
      if (current?.reviewId === handle.id && current.marker === handle.marker)
        job.checkedDraft = update(current);
    };
    const confirmCheckedComment = (comment: ReviewComment) => {
      updateCheckedDraft((draft) => ({
        ...draft,
        comments: { ...draft.comments, [comment.id]: reviewFindingDigest(comment) },
      }));
    };
    const requireSeen = (previous: string | undefined, current: string) => {
      if (original && current !== previous)
        throw new AppError(
          'draft_changed',
          'The review changed since you read it. Read it again before editing.',
        );
    };
    const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex').slice(0, 24);
    const key = `${handle.marker}:${job.id}:${tool}:${callId}:${hash}`;
    const receipt = ['set_summary', 'edit_comment'].includes(tool)
      ? this.store.db
          .prepare(
            `SELECT result, (
              SELECT max(id) FROM events WHERE task_id=operations.task_id
              AND type='operation.started' AND json_extract(data, '$.operationId')=operations.id
            ) AS seq FROM operations WHERE task_id=? AND id=? AND status='done'`,
          )
          .get(task.id, key)
      : undefined;
    const headerKey = 'review.header:' + this.reviewObservationKey(task, handle);
    const reviewHeader = () => this.store.setting<ReviewHeaderEvidence>(headerKey);
    const header = original ? reviewHeader() : undefined;
    const followsLegacyWrite = (previous: string, commentId?: string) => {
      if (!receipt || !original || !Number(receipt.seq)) return false;
      const rows = this.store.db
        .prepare(
          `SELECT op.id, op.request, op.result, e.id AS sequence FROM operations op JOIN events e
           ON e.task_id=op.task_id AND json_extract(e.data,'$.operationId')=op.id
         WHERE op.task_id=? AND op.status='done' AND op.id GLOB ?
           AND e.type='operation.completed' ORDER BY e.id DESC`,
        )
        .all(task.id, handle.marker + ':*:' + tool + ':*');
      const relevant = commentId
        ? rows.filter((row) => JSON.parse(String(row.result))?.id === commentId)
        : rows;
      if (relevant[0]?.id !== key || !relevant[1]) return false;
      const laterReads = this.store.db
        .prepare(
          `SELECT id,run_id,type,data FROM events WHERE task_id=?
           AND type IN ('tool.started','tool.completed','tool.failed')
           AND json_extract(data,'$.tool') IN ('read_review','record_decision','add_comment','edit_comment','remove_comment','set_summary')
           ORDER BY id`,
        )
        .all(task.id);
      const reviewGet =
        'GET /repos/' + ref.repo + '/pulls/' + ref.number + '/reviews/' + handle.id + ': HTTP ';
      const jobs = new Map(this.store.jobs(task.id).map((run) => [run.id, run]));
      const pendingReads = new Map<string, number>();
      const addMarkers = new Map<string, string>();
      const readStarts = new Map<string, number>();
      const commentWrite = this.store.db.prepare(
        `SELECT 1 FROM events e
         WHERE e.task_id=? AND e.type='operation.started' AND e.id>? AND e.id<?
           AND json_extract(e.data,'$.operationId') GLOB ?
           AND json_extract(e.data,'$.operationId')<>?`,
      );
      for (const row of laterReads) {
        const {
          tool: name,
          result,
          error,
          arguments: args,
        } = JSON.parse(String(row.data)) as {
          tool: string;
          arguments?: { key?: string };
          result?: ReviewSnapshot &
            Partial<Pick<ReviewComment, 'id'> & { summaryUpdated: boolean }>;
          error?: string;
        };
        // These calls also read the draft before performing their own write.
        const readKey = JSON.stringify([row.run_id, name]);
        const pending = pendingReads.get(readKey) ?? 0;
        if (name === tool && row.type !== 'tool.started' && !pending) continue;
        if (row.type === 'tool.started') {
          const run = jobs.get(String(row.run_id));
          if (
            Number(row.id) <= Number(relevant[0].sequence) &&
            run &&
            run.generation < job.generation &&
            run.status === 'cancelled'
          )
            continue;
          pendingReads.set(readKey, pending + 1);
          if (name === 'add_comment' && args?.key && !pending)
            addMarkers.set(readKey, handle.marker + ':comment:' + args.key);
          else addMarkers.delete(readKey);
          if (!pending) readStarts.set(readKey, Number(row.id));
          continue;
        }
        if (pending === 1) pendingReads.delete(readKey);
        else if (pending > 1) pendingReads.set(readKey, pending - 1);
        // A numeric comment ID can require another GET after the write enters the outbox.
        const addMarker = addMarkers.get(readKey);
        addMarkers.delete(readKey);
        const readStart = readStarts.get(readKey);
        if (pending === 1) readStarts.delete(readKey);
        if (Number(row.id) <= Number(relevant[0].sequence)) continue;
        // The confirmed write's own completion may be recorded after its receipt.
        if (
          pending === 1 &&
          row.type === 'tool.completed' &&
          name === tool &&
          readStart !== undefined &&
          readStart < Number(receipt.seq) &&
          row.run_id === job.id &&
          (commentId
            ? result?.id === commentId && result.body === JSON.parse(String(receipt.result))?.body
            : result?.summaryUpdated)
        )
          continue;
        if (row.type === 'tool.failed') {
          if (!error?.startsWith('AppError: ' + reviewGet)) return false;
          if (
            ((name === 'edit_comment' || name === 'remove_comment') &&
              (readStart === undefined ||
                !!commentWrite.get(
                  task.id,
                  readStart,
                  row.id,
                  handle.marker + ':' + row.run_id + ':' + name + ':*',
                  key,
                ))) ||
            (name === 'add_comment' &&
              (!addMarker || this.outbox.writeEvidence(task.id, addMarker) === 'unknown'))
          )
            return false;
          continue;
        }
        // Older write tools did not return the draft they read before writing.
        if (name !== 'read_review') return false;
        const matchesPrevious = (body: string) => couldMaskReviewBody(body, previous);
        if (
          result?.status === 'draft' &&
          result.authorId === handle.authorId &&
          sameRevision(result.revision, handle.revision) &&
          (commentId
            ? result.comments.some(
                (comment) => comment.id === commentId && matchesPrevious(comment.body),
              )
            : matchesPrevious(result.body))
        )
          return false;
      }
      if (pendingReads.size) return false;
      return commentId
        ? JSON.parse(String(relevant[1].result))?.body === previous
        : relevant[1].request ===
            createHash('sha256')
              .update(JSON.stringify({ body: previous.replace('\n\n' + tag(handle.marker), '') }))
              .digest('hex');
    };
    const legacySummaryReceipt =
      !!receipt &&
      tool === 'set_summary' &&
      header?.observedAfter === undefined &&
      header?.draftBody !== undefined &&
      followsLegacyWrite(header.draftBody);
    const replaySummary =
      receipt &&
      tool === 'set_summary' &&
      (legacySummaryReceipt ||
        (header?.observedAfter !== undefined && Number(receipt.seq) > header.observedAfter))
        ? schemas.set_summary.parse(input).body + '\n\n' + tag(handle.marker)
        : undefined;
    const requireCurrentComment = (comment: ReviewComment, confirmedReplay = false) => {
      if (!original || confirmedReplay) return;
      const evidence = new Map(
        this.store.setting<[string, CommentEvidence][]>(
          'review.comments:' + this.reviewObservationKey(task, handle),
        ),
      ).get(comment.id);
      if (evidence && reviewFindingDigest(comment) !== reviewFindingDigest(evidence.comment))
        throw new AppError(
          'draft_changed',
          'GitHub returned an earlier version of this comment. Read it again before editing.',
        );
    };
    const requireSeenComment = (comment: ReviewComment) => {
      const earlier = seen?.comments.find((item) => item.id === comment.id);
      requireSeen(earlier && reviewFindingDigest(earlier), reviewFindingDigest(comment));
    };
    const runIsCurrent = () => {
      const currentTask = this.store.getTask(task.id);
      const currentGroup = task.groupId ? this.store.getGroup(task.groupId) : undefined;
      return (
        currentTask.generation === job.generation &&
        currentTask.state !== 'paused' &&
        currentGroup?.generation === job.groupGeneration &&
        currentGroup?.daddyState !== 'paused' &&
        currentGroup?.daddyState !== 'archived' &&
        !currentGroup?.deletedAt &&
        !currentGroup?.deletion
      );
    };
    let snapshot: ReviewSnapshot;
    if (original) {
      const pr = await this.readReviewPR(task, provider);
      if (
        !sameReviewTarget(task.pr, pr) ||
        !sameRevision(task.revision, pr) ||
        pr.state !== 'open' ||
        pr.draft ||
        (!sameRevision(handle.revision, pr) &&
          !(
            handle.revision.head === pr.head &&
            handle.revision.base !== pr.base &&
            (await provider.targetAdvanced?.(ref, handle.revision.base, pr.base))
          ))
      )
        throw new AppError(
          'draft_changed',
          'The original GitHub review no longer applies to this task.',
        );
      await this.confirmReviewAccount(task, handle, provider);
      const readOriginal = () =>
        this.readReviewObservation(
          task,
          handle,
          task.review?.id === handle.id ? task.snapshot : task.feedback,
          provider,
          replaySummary,
          legacySummaryReceipt,
        );
      snapshot = await readOriginal();
      assertReviewNotDismissed(snapshot);
      const latest = await this.readReviewPR(task, provider);
      await this.confirmReviewAccount(task, handle);
      if (
        !sameReviewTarget(pr, latest) ||
        !sameRevision(pr, latest) ||
        latest.state !== 'open' ||
        latest.draft ||
        !runIsCurrent()
      )
        throw new AppError(
          'draft_changed',
          'The original GitHub review no longer applies to this task.',
        );
      if (writesDraft) {
        // The owner could edit or publish while the final PR read was pending.
        // Recheck the draft before starting an outbox operation.
        snapshot = await readOriginal();
        if (!runIsCurrent() || snapshot.status !== 'draft')
          throw new AppError('draft_changed', 'The original GitHub review changed before editing.');
      }
    } else {
      snapshot = await provider.getReview(ref, handle);
      if (!readOnly) {
        const current = await this.readReviewPR(task, provider);
        if (
          current.state !== 'open' ||
          !sameRevision(current, task.revision) ||
          this.store.getTask(task.id).generation !== job.generation
        )
          throw new AppError(
            'stale_revision',
            'The PR changed during this run; start a new review before editing comments',
          );
      }
    }
    if (readOnly) {
      if (job.role === 'author' && snapshot.status !== 'published')
        throw new AppError('draft_private', 'Draft feedback has not been published', 403);
      // A read exposes owner edits but does not authorize replacing the admitted summary.
      const admitted =
        original && job.role === 'reviewer'
          ? (this.store.setting<ReviewSnapshot>(seenKey) ?? seen)
          : undefined;
      if (admitted) this.store.setSetting(seenKey, { ...snapshot, body: admitted.body });
      updateCheckedDraft((current) => {
        const checked = this.checkedDraft(handle, snapshot);
        // A summary receipt may have arrived after the GET and before the
        // final PR check. The reviewer has already received that confirmation.
        if (
          checked &&
          admitted &&
          reviewHeader()?.draftBody === admitted.body &&
          current.bodyDigest === reviewCommentDigest(admitted.body)
        )
          checked.bodyDigest = current.bodyDigest;
        return checked;
      });
      return snapshot;
    }
    if (tool === 'record_decision') {
      const data = schemas.record_decision.parse(input);
      if (job.role === 'author' && !['disputed', 'accepted'].includes(data.outcome))
        throw new AppError(
          'role_forbidden',
          'The author may accept or dispute feedback but cannot resolve it',
          403,
        );
      const currentComment = snapshot.comments.find((comment) => comment.id === data.commentId);
      const sourceComment =
        job.role === 'reviewer' &&
        job.kind === 'review' &&
        task.previousPublishedReview?.revision.head === task.revision?.head
          ? [
              task.sourcePublishedFeedback ?? task.feedback,
              ...(task.earlierPublishedFeedback ?? []),
            ]
              .filter(
                (publication) =>
                  publication?.status === 'published' &&
                  publication.revision.head === task.revision?.head,
              )
              .flatMap((publication) => publication?.comments ?? [])
              .find((comment) => comment.id === data.commentId)
          : undefined;
      if (original && data.commentId && !currentComment && !sourceComment)
        throw new AppError('comment_not_owned', 'The comment is not part of this review', 404);
      const witnessed =
        seen?.comments.find((comment) => comment.id === data.commentId) ??
        sourceComment ??
        currentComment;
      return this.store.decision(task, {
        ...data,
        ...(data.outcome === 'verified' &&
          witnessed && { commentDigest: reviewFindingDigest(witnessed) }),
      });
    }
    const assertMayEdit = () => {
      this.assertOpenReview(task);
      const current = original ? reviewHeader() : undefined;
      if (
        original &&
        (!runIsCurrent() || current?.terminalState || current?.concurrentDraftBodies?.length)
      )
        throw new AppError('draft_changed', 'The original GitHub review changed before editing.');
    };
    assertMayEdit();
    assertDraft(snapshot);
    const beforeCommentWrite = (old: ReviewComment) => (current: ReviewComment) => {
      assertMayEdit();
      requireCurrentComment(old);
      if (reviewFindingDigest(current) !== reviewFindingDigest(old))
        throw new AppError('draft_changed', 'The comment changed before editing.');
    };
    // GitHub checks the comment again if its node ID was absent from the draft read.
    const refusedCommentWrite = (error: unknown) =>
      !!original && error instanceof AppError && error.code === 'draft_changed';
    const refresh = () => this.readObservedReview(task, handle, task.snapshot, provider);
    if (tool === 'add_comment') {
      const data = schemas.add_comment.parse(input),
        marker = `${handle.marker}:comment:${data.key}`;
      if (
        data.path &&
        (!data.line || data.path.startsWith('/') || data.path.split('/').includes('..'))
      )
        throw new AppError('invalid_location', 'Supply a repository-relative path and line', 400);
      if (!data.path && data.line)
        throw new AppError('invalid_location', 'A line needs a file path', 400);
      if (data.startLine && (!data.line || data.startLine > data.line))
        throw new AppError(
          'invalid_location',
          'Start line must be at or before the anchor line',
          400,
        );
      const previous = task.feedback;
      if (
        previous?.status === 'published' &&
        previous.comments.length &&
        (task.round >= 3 ||
          previous.comments.some((c) => c.body.trimEnd().endsWith(`:comment:${data.key} -->`)))
      ) {
        const operations = this.store.db;
        const priorWrite = operations
          .prepare('SELECT 1 FROM operations WHERE task_id=? AND id=?')
          .get(task.id, marker);
        const diagnosis = operations
          .prepare(
            "SELECT 1 FROM operations WHERE task_id=? AND id GLOB ? AND status='done' LIMIT 1",
          )
          .get(task.id, `${handle.marker}:${job.id}:set_summary:*`);
        if (!priorWrite && !diagnosis)
          throw new AppError(
            'review_strategy_needed',
            'Use set_summary in this turn first. Explain the remaining acceptance criterion, what the previous fix missed, the revised approach and the check that would settle it. Then add the grouped finding.',
          );
      }
      const location =
        data.path && data.line
          ? {
              path: data.path,
              line: data.line,
              side: data.side,
              oldPath: data.oldPath,
              startLine: data.startLine,
            }
          : undefined;
      const submittedBody = data.body + '\n\n' + tag(marker);
      return this.outbox.perform<ReviewComment>(
        task.id,
        marker,
        data,
        () => provider.createComment(prRef(task), handle, data.body, marker, location),
        async () => {
          const found = (await refresh()).comments.find((c) => c.body.includes(tag(marker)));
          return found ? { found: true, value: found } : { found: false };
        },
        undefined,
        original
          ? (added) => {
              const commentsKey = 'review.comments:' + this.reviewObservationKey(task, handle);
              const comments = new Map(
                this.store.setting<[string, CommentEvidence][]>(commentsKey),
              );
              // The mutation knows the native position from its input. REST does not return oldPath.
              const written = added.location
                ? { ...added, location: { ...added.location, oldPath: undefined } }
                : added;
              const evidence = comments.get(written.id);
              const current = evidence?.comment ?? written;
              const currentDigest = reviewFindingDigest(current);
              const receiptDigest = reviewFindingDigest(written);
              const superseded = new Set(evidence?.superseded);
              // A recovered receipt can already contain the owner's edit. Keep the
              // version submitted with the operation even if it was never listed.
              superseded.add(reviewFindingDigest({ ...written, body: submittedBody }));
              superseded.add(reviewFindingDigest({ ...current, body: submittedBody }));
              superseded.add(receiptDigest);
              superseded.delete(currentDigest);
              comments.set(written.id, {
                ...evidence,
                comment: current,
                superseded: [...superseded],
                observedAfter: evidence?.observedAfter ?? this.observationSequence(task.id),
              });
              this.store.setSetting(commentsKey, [...comments]);
              if (currentDigest !== receiptDigest) return;
              confirmCheckedComment(written);
              const lastSeen = this.store.setting<ReviewSnapshot>(seenKey) ?? seen;
              if (lastSeen)
                this.store.setSetting(seenKey, {
                  ...lastSeen,
                  comments: [
                    ...lastSeen.comments.filter((comment) => comment.id !== added.id),
                    evidence?.comment ?? written,
                  ],
                });
            }
          : undefined,
        original ? { element: marker, after: reviewCommentDigest(submittedBody) } : undefined,
      );
    }
    if (tool === 'edit_comment') {
      const data = schemas.edit_comment.parse(input),
        old = snapshot.comments.find((c) => c.id === data.id);
      if (!old) throw new AppError('comment_not_owned', 'Comment is not part of this review', 404);
      const evidence = new Map(
        this.store.setting<[string, CommentEvidence][]>(
          'review.comments:' + this.reviewObservationKey(task, handle),
        ),
      ).get(old.id);
      const recorded = receipt
        ? (JSON.parse(String(receipt.result)) as ReviewComment | null)
        : undefined;
      const confirmedReplay = !!(
        recorded &&
        evidence &&
        (evidence.observedAfter !== undefined
          ? Number(receipt?.seq) > evidence.observedAfter
          : followsLegacyWrite(evidence.comment.body, old.id)) &&
        reviewFindingDigest({ ...old, ...recorded }) === reviewFindingDigest(old)
      );
      requireCurrentComment(old, confirmedReplay);
      const previous = seen?.comments.find((comment) => comment.id === data.id)?.body;
      const marker = (previous ?? old.body).match(/<!-- daddyloop:[^>]+ -->/)?.[0];
      const next = data.body + (marker ? `\n\n${marker}` : '');
      const replay =
        old.body === next &&
        !!this.store.db
          .prepare('SELECT 1 FROM operations WHERE task_id=? AND id=?')
          .get(task.id, key);
      if (original && receipt && old.body !== next)
        throw new AppError('draft_changed', 'The comment changed after the recorded edit.');
      if (!replay) requireSeenComment(old);
      else if (!confirmedReplay && original) {
        const earlier = seen?.comments.find((item) => item.id === old.id);
        if (
          !earlier ||
          reviewFindingDigest({ ...earlier, body: old.body }) !== reviewFindingDigest(old)
        )
          throw new AppError('draft_changed', 'The comment position changed since you read it.');
      }
      return this.outbox.perform<ReviewComment>(
        task.id,
        key,
        data,
        async () =>
          old.body === next
            ? old
            : provider.updateComment(
                prRef(task),
                handle,
                data.id,
                next,
                old,
                original ? beforeCommentWrite(old) : undefined,
              ),
        async () => {
          const found = (original ? snapshot : await refresh()).comments.find(
            (c) => c.id === data.id && c.body === next,
          );
          return found ? { found: true, value: found } : { found: false };
        },
        refusedCommentWrite,
        original
          ? (updated) => {
              const written = { ...old, ...updated };
              const digest = reviewFindingDigest(written);
              const commentsKey = 'review.comments:' + this.reviewObservationKey(task, handle);
              const comments = new Map(
                this.store.setting<[string, CommentEvidence][]>(commentsKey),
              );
              const current = comments.get(old.id);
              const superseded = new Set(current?.superseded);
              if (
                current &&
                reviewFindingDigest(current.comment) !== digest &&
                (reviewHeader()?.terminalState ||
                  current.observedAfter !== evidence?.observedAfter ||
                  current.updatedAt !== evidence?.updatedAt ||
                  (!confirmedReplay &&
                    reviewFindingDigest(current.comment) !== reviewFindingDigest(old)))
              ) {
                superseded.add(digest);
                comments.set(old.id, { ...current, superseded: [...superseded] });
              } else {
                superseded.add(reviewFindingDigest(old));
                superseded.delete(digest);
                comments.set(old.id, {
                  ...current,
                  comment: written,
                  superseded: [...superseded],
                  observedAfter: this.observationSequence(task.id),
                });
                confirmCheckedComment(written);
                const lastSeen = this.store.setting<ReviewSnapshot>(seenKey) ?? seen;
                if (lastSeen)
                  this.store.setSetting(seenKey, {
                    ...lastSeen,
                    comments: lastSeen.comments.map((comment) =>
                      comment.id === written.id ? written : comment,
                    ),
                  });
              }
              this.store.setSetting(commentsKey, [...comments]);
            }
          : undefined,
        original
          ? {
              element: old.id,
              before: reviewCommentDigest(old.body),
              after: reviewCommentDigest(next),
            }
          : undefined,
      );
    }
    if (tool === 'remove_comment') {
      const data = schemas.remove_comment.parse(input);
      const old = snapshot.comments.find((c) => c.id === data.id);
      if (!old)
        throw new AppError('comment_not_owned', 'Comment is not part of this draft review', 404);
      requireCurrentComment(old);
      requireSeenComment(old);
      await this.outbox.perform(
        task.id,
        key,
        data,
        async () => {
          await provider.deleteComment(
            prRef(task),
            handle,
            data.id,
            old,
            original ? beforeCommentWrite(old) : undefined,
          );
          return { id: data.id, confirmed: ref.provider === 'github' };
        },
        async () => {
          // A list can omit an existing GitHub comment. Only a confirmed native
          // deletion can create the receipt used to relax future reads.
          if (ref.provider === 'github') return { found: false };
          return {
            found: !(await refresh()).comments.some((c) => c.id === data.id),
            value: { id: data.id, confirmed: false },
          };
        },
        refusedCommentWrite,
      );
      updateCheckedDraft(({ comments, ...draft }) => {
        const { [data.id]: removed, ...remaining } = comments;
        return { ...draft, comments: remaining };
      });
      // A confirmed removal through this tool is evidence that the ID may disappear.
      this.store.transaction(() => {
        const observationKey = this.reviewObservationKey(task, handle);
        const observed = this.store.setting<{ snapshot: ReviewSnapshot; version: number }>(
          observationKey,
        );
        if (observed?.snapshot.status === 'draft') {
          observed.snapshot.comments = observed.snapshot.comments.filter((c) => c.id !== data.id);
          this.store.setSetting(observationKey, { ...observed, version: observed.version + 1 });
        }
        const current = this.store.getTask(task.id);
        if (observed && current.review?.id === handle.id && current.snapshot?.status === 'draft') {
          current.snapshot.comments = current.snapshot.comments.filter((c) => c.id !== data.id);
          this.store.saveTask(current);
        }
      });
      this.store.decision(task, {
        commentId: data.id,
        outcome: data.outcome,
        reason: data.reason,
      });
      return { removed: data.id };
    }
    const data = schemas.set_summary.parse(input);
    if (!data.body.trim())
      throw new AppError('empty_summary', 'Write the review summary before saving it.');
    const next = `${data.body}\n\n${tag(handle.marker)}`;
    const replay =
      snapshot.body === next &&
      !!this.store.db
        .prepare('SELECT 1 FROM operations WHERE task_id=? AND id=?')
        .get(task.id, key);
    if (original && receipt && snapshot.body !== next)
      throw new AppError('draft_changed', 'The summary changed after the recorded edit.');
    const beforeWrite = original ? reviewHeader() : undefined;
    const admitted = original ? (this.store.setting<ReviewSnapshot>(seenKey) ?? seen) : seen;
    const matchesReceipt =
      replaySummary === snapshot.body &&
      header?.draftBody === beforeWrite?.draftBody &&
      header?.observedAfter === beforeWrite?.observedAfter;
    if (
      original &&
      (beforeWrite?.terminalState ||
        beforeWrite?.concurrentDraftBodies?.length ||
        (beforeWrite?.draftBody !== undefined &&
          beforeWrite.draftBody !== snapshot.body &&
          !matchesReceipt) ||
        (!replay && admitted?.body !== snapshot.body))
    )
      throw new AppError('draft_changed', 'The draft summary changed during this review run.');
    await this.outbox.perform(
      task.id,
      key,
      data,
      async () => {
        await provider.updateSummary(prRef(task), handle, data.body);
        return null;
      },
      async () => {
        const s = original ? snapshot : await refresh();
        return s.body === next ? { found: true, value: null } : { found: false };
      },
      undefined,
      original
        ? () => {
            const current = reviewHeader() ?? {};
            const superseded = new Set(current.superseded);
            const written = reviewCommentDigest(next);
            // The write receipt must not replace a newer observation made while it was in flight.
            if (
              current.terminalState ||
              current.concurrentDraftBodies?.length ||
              (current.draftBody !== next &&
                (current.draftBody !== beforeWrite?.draftBody ||
                  current.observedAfter !== beforeWrite?.observedAfter))
            ) {
              if (current.draftBody !== next) {
                superseded.add(written);
                this.store.setSetting(headerKey, { ...current, superseded: [...superseded] });
              }
              return;
            }
            if (current.draftBody !== undefined)
              superseded.add(reviewCommentDigest(current.draftBody));
            superseded.delete(written);
            this.store.setSetting(headerKey, {
              ...current,
              draftBody: next,
              superseded: [...superseded],
              observedAfter: this.observationSequence(task.id),
            });
            updateCheckedDraft((draft) => ({ ...draft, bodyDigest: written }));
            const lastSeen = this.store.setting<ReviewSnapshot>(seenKey) ?? seen;
            if (lastSeen) this.store.setSetting(seenKey, { ...lastSeen, body: next });
          }
        : undefined,
      original
        ? {
            element: 'summary',
            before: reviewCommentDigest(snapshot.body),
            after: reviewCommentDigest(next),
          }
        : undefined,
    );
    return { summaryUpdated: true };
  }
  hasUnsettledDraftWrites(task: Task, draft: ReviewSnapshot, publishing = false) {
    const marker = task.review!.marker,
      publish = marker + ':publish';
    const reviewed =
      task.reviewFinished &&
      task.snapshot?.status === 'draft' &&
      task.review?.authorId &&
      task.review.authorId === draft.authorId &&
      draftFingerprint(task.snapshot) === draftFingerprint(draft);
    // An absent add is never replayed. A later confirmed summary can supersede an
    // earlier uncertain edit. Keep both operation receipts for the audit trail.
    return this.store.pendingReviewWrites(task.id, marker).some((row) => {
      const id = String(row.id);
      if (id === publish && draft.status === 'draft')
        return !publishing && this.outbox.isActive(id);
      if (this.outbox.isActive(id)) return true;
      if (!reviewed) return true;
      if (id.startsWith(marker + ':comment:'))
        return draft.comments.some((c) => c.body.includes(tag(id)));
      const suffix = '\n\n' + tag(marker);
      if (
        !String(id)
          .slice(marker.length + 1)
          .split(':')
          .includes('set_summary') ||
        !draft.body.endsWith(suffix)
      )
        return true;
      const digest = createHash('sha256')
        .update(JSON.stringify({ body: draft.body.slice(0, -suffix.length) }))
        .digest('hex');
      return !this.store.db
        .prepare(
          `
        SELECT 1 FROM operations o JOIN events e ON o.id=json_extract(e.data,'$.operationId') AND e.task_id=o.task_id
        WHERE o.task_id=? AND o.id GLOB ? AND o.status='done' AND o.request=?
          AND e.type IN ('operation.completed','operation.recovered')
          AND e.id>(SELECT MAX(id) FROM events WHERE task_id=? AND type IN ('operation.started','operation.uncertain')
            AND json_extract(data,'$.operationId')=?) LIMIT 1
      `,
        )
        .get(task.id, marker + ':*:set_summary:*', digest, task.id, id);
    });
  }
  matchesPublishedDraft(handle: ReviewHandle, snapshot?: ReviewSnapshot) {
    if (!snapshot || !sameRevision(snapshot.revision, handle.revision)) return false;
    const key =
      'review.publish-content:' +
      handle.marker +
      ':publish:' +
      handle.revision.head +
      ':' +
      handle.revision.base;
    return this.store.setting<string>(key) === draftFingerprint(snapshot);
  }

  async reconcilePublicationAfterMerge(task: Task) {
    const handle = task.review;
    if (!handle || !this.hasReviewObservation(task, handle)) return;
    const key = handle.marker + ':publish';
    if (!this.pendingPublication(task, key)) return;
    const snapshot = await this.readCurrentReview(task, handle, task.snapshot);
    if (snapshot.status === 'published' && this.matchesPublishedDraft(handle, snapshot))
      await this.confirmPendingPublication(task, handle, key);
  }

  private pendingPublication(task: Task, key: string) {
    return this.store.db
      .prepare("SELECT 1 FROM operations WHERE id=? AND task_id=? AND status='pending'")
      .get(key, task.id);
  }

  private async confirmPendingPublication(task: Task, handle: ReviewHandle, key: string) {
    if (!this.pendingPublication(task, key)) return;
    await this.outbox.perform(
      task.id,
      key,
      { review: handle.id },
      async () => null,
      async () => ({ found: true, value: null }),
    );
  }

  async publish(
    task: Task,
    verifyFindings?: (pr: PullRequest, snapshot: ReviewSnapshot) => Promise<void>,
  ): Promise<ReviewSnapshot> {
    const provider = this.provider(prRef(task));
    if (!task.review) throw new AppError('review_missing', 'No review to publish');
    const ref = prRef(task),
      handle = task.review;
    const original = this.hasReviewObservation(task, handle);
    const key = handle.marker + ':publish';
    const reviewed = task.reviewedDraft ?? task.snapshot;
    const assertMayPublish = (draft: ReviewSnapshot) => {
      this.assertOpenReview(task);
      if (!original) return;
      const latest = this.store.getTask(task.id);
      if (
        latest.generation !== task.generation ||
        latest.review?.id !== handle.id ||
        latest.state !== 'awaiting_publication' ||
        (reviewed?.status === 'draft' && draftFingerprint(reviewed) !== draftFingerprint(draft)) ||
        !this.matchesDraftObservation(task, handle, draft)
      )
        throw new AppError(
          'draft_changed',
          'The original GitHub review changed before publishing.',
        );
    };
    const read = async () => {
      const pr = await this.readReviewPR(task, provider);
      if (
        !sameOpenTarget(task.pr, pr) ||
        (original && (!sameReviewTarget(task.pr, pr) || pr.draft)) ||
        pr.head !== handle.revision.head ||
        (!verifyFindings && !sameRevision(pr, handle.revision))
      )
        throw new AppError(
          'stale_revision',
          'PR revision changed. This review cannot release feedback for the new revision.',
        );
      if (original) await this.confirmReviewAccount(task, handle, provider);
      let draft = await this.readCurrentReview(task, handle, task.snapshot, provider);
      if (verifyFindings) await verifyFindings(pr, draft);
      if (original) {
        const fresh = await this.readReviewPR(task, provider);
        await this.confirmReviewAccount(task, handle);
        if (
          !sameOpenTarget(pr, fresh) ||
          !sameReviewTarget(pr, fresh) ||
          !sameRevision(pr, fresh) ||
          fresh.draft ||
          this.store.getTask(task.id).generation !== task.generation
        )
          throw new AppError(
            'draft_changed',
            'The original GitHub review no longer applies to this task.',
          );
      }
      if (original) {
        const freshDraft = await this.readReviewObservation(task, handle, draft, provider);
        if (draftFingerprint(freshDraft) !== draftFingerprint(draft))
          throw new AppError(
            'draft_changed',
            'The original GitHub review changed before publishing.',
          );
        draft = freshDraft;
      }
      if (draft.status === 'draft') assertMayPublish(draft);
      return draft;
    };
    const draft = await read();
    if (draft.status === 'published') {
      this.assertOpenReview(task);
      await this.confirmPendingPublication(task, handle, key);
      return draft;
    }
    assertDraft(draft);
    const baselineKey = publishContentKey(handle);
    const send = async (snapshot: ReviewSnapshot) => {
      assertMayPublish(snapshot);
      await provider.publish(ref, handle);
      return null;
    };
    await this.outbox.perform(
      task.id,
      key,
      { review: handle.id },
      async () => {
        if (ref.provider === 'github') this.store.setSetting(baselineKey, draftFingerprint(draft));
        return send(draft);
      },
      async () => {
        const current = await read();
        if (current.status === 'published') return { found: true, value: null };
        if (ref.provider !== 'github') return { found: false };
        assertDraft(current);
        const latest = this.store.getTask(task.id),
          group = latest.groupId ? this.store.getGroup(latest.groupId) : undefined;
        const expected =
          this.store.setting<string>(baselineKey) ??
          (task.snapshot?.status === 'draft' &&
          sameRevision(task.snapshot.revision, handle.revision)
            ? draftFingerprint(task.snapshot)
            : undefined);
        if (
          latest.generation !== task.generation ||
          latest.state !== 'awaiting_publication' ||
          latest.review?.id !== handle.id ||
          group?.deletedAt ||
          group?.deletion ||
          group?.daddyState === 'paused' ||
          group?.daddyState === 'archived' ||
          !handle.authorId ||
          handle.authorId !== current.authorId ||
          current.revision.head !== handle.revision.head ||
          !expected ||
          expected !== draftFingerprint(current) ||
          this.hasUnsettledDraftWrites(task, current, true)
        )
          throw new AppError(
            'draft_changed',
            'The review changed before publication could be confirmed. Its contents have been preserved.',
          );
        // Submitting one review ID is a single native transition. Confirm its current state before repeating it.
        this.store.setSetting(baselineKey, expected);
        return { found: true, value: await send(current) };
      },
    );
    return this.readCurrentReview(task, handle, task.snapshot, provider);
  }
}
