import { githubFindingLinkMatches, githubReviewIdFromUrl } from '../providers/github.js';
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
  type Revision,
  type PullRequest,
} from './types.js';
import type { Store } from './store.js';
import { findingVersion, readReviewDecisions, reviewDecisionQuery } from './review-decisions.js';
import { Outbox } from './outbox.js';
import { sameOpenTarget } from './pr-routing.js';
import {
  assertDraft,
  findingMarker,
  tag,
  type ReviewProvider,
  type ReviewReadOptions,
} from '../providers/provider.js';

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

// GitLab publishes draft notes as new notes. Their exact per-review markers survive.
export function markedDraftFingerprint(snapshot: ReviewSnapshot, marker: string) {
  if (!snapshot.authorId || !snapshot.body.endsWith(tag(marker))) return;
  const comments = new Map<string, ReviewSnapshot['comments'][number]>();
  const prefix = '<!-- ' + marker + ':comment:';
  for (const comment of snapshot.comments) {
    const start = comment.body.lastIndexOf(prefix);
    if (start < 0 || !comment.body.endsWith(' -->')) return;
    const key = comment.body.slice(start + prefix.length, -4);
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(key) || comments.has(key)) return;
    comments.set(key, comment);
  }
  return draftFingerprint({
    ...snapshot,
    comments: [...comments].map(([key, comment]) => ({ ...comment, id: key })),
  });
}

export const publishContentKey = ({ marker, revision }: ReviewHandle) =>
  'review.publish-content:' + marker + ':publish:' + revision.head + ':' + revision.base;

export function legacyDraftRemovals(store: Store, taskId: string) {
  return new Map(
    store.decisions(taskId).flatMap(({ commentId, reason, outcome }) =>
      commentId && ['withdrawn', 'deferred', 'rejected'].includes(outcome)
        ? [
            [
              createHash('sha256')
                .update(JSON.stringify({ id: commentId, reason, outcome }))
                .digest('hex'),
              commentId,
            ],
          ]
        : [],
    ),
  );
}

export type PublishedFindingObserver = (
  handle: ReviewHandle,
  comments: ReviewComment[],
  missingId?: string,
) => void;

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

interface DraftWriteBatch {
  active: Set<string>;
  written: Map<string, (draft: ReviewSnapshot) => boolean>;
  version: number;
}

export class Broker {
  private draftWrites = new Map<string, DraftWriteBatch>();
  readonly outbox: Outbox;
  constructor(
    private store: Store,
    private provider: (ref: PRRef) => ReviewProvider,
  ) {
    this.outbox = new Outbox(store);
  }

  findingCheckpoint(taskId: string): number {
    return this.store.db
      .prepare(
        `SELECT COALESCE(MAX(id), 0) AS id FROM events WHERE task_id=? AND (
          type IN ('review.findings_observed', 'review.finding_versions_observed')
          OR (type='review.draft_findings_observed' AND json_extract(data, '$.fromSnapshot') IS NOT 1)
        )`,
      )
      .get(taskId)!.id as number;
  }

  assertFindingCheckpoint(taskId: string, checkpoint: number) {
    if (this.findingCheckpoint(taskId) !== checkpoint)
      throw new AppError(
        'feedback_unconfirmed',
        'Review findings changed while checking the PR. Read the updated review before continuing.',
      );
  }

  private findingVersionsKey(task: Task, handle: ReviewHandle) {
    const ref = prRef(task);
    // GitHub preserves native review identity when the comparison base moves.
    const comparison =
      ref.provider === 'github' && handle.authorId && handle.marker
        ? [handle.revision.head]
        : [
            handle.revision.head,
            handle.revision.base,
            handle.revision.start,
            handle.revision.revisionId,
          ];
    return (
      'review.finding_versions:' +
      JSON.stringify([
        task.id,
        ref.provider,
        ref.host,
        ref.repo,
        ref.number,
        handle.id,
        handle.authorId,
        handle.marker,
        ...comparison,
      ])
    );
  }

  private trackPublishedVersions(task: Task, handle: ReviewHandle) {
    const key = this.findingVersionsKey(task, handle);
    type Versions = Record<string, string | null>;
    const read = () => this.store.setting<Versions>(key) ?? {};
    const seen = new Map(Object.entries(read()));
    let conflicted = false;
    const published = (comments: readonly ReviewComment[], body?: string) => {
      const current = new Map(Object.entries(read()));
      const byId = new Map<string, Set<string>>();
      for (const comment of comments) {
        const versions = byId.get(comment.id) ?? new Set<string>();
        versions.add(findingVersion(comment));
        byId.set(comment.id, versions);
      }
      const observed = [...byId].map(([id, versions]) => [
        'comment:' + id,
        JSON.stringify([...versions].sort()),
      ]);
      if (body !== undefined) {
        const ids = comments.map(({ id }) => id).sort();
        observed.push([
          'review',
          createHash('sha256')
            .update(JSON.stringify([body, ids]))
            .digest('hex'),
        ]);
      }
      let changed = false;
      const candidates = [];
      for (const [id, version] of observed) {
        const existing = current.get(id);
        const candidateKey = 'unconfirmed:' + id;
        const candidate = current.get(candidateKey);
        const candidateVersion = candidate && (JSON.parse(candidate) as [string, number])[0];
        // An overlapping read may have observed a different version before
        // either request could confirm publication.
        const candidateChanged =
          candidate !== seen.get(candidateKey) && (candidateVersion ?? existing) !== version;
        const concurrent = candidateChanged || (existing !== version && seen.get(id) !== existing);
        const next = concurrent ? null : version;
        conflicted ||= concurrent;
        if (existing !== next) {
          current.set(id, next);
          changed = true;
        }
        if (!concurrent) seen.set(id, version);
        if (candidate) candidates.push(candidateKey);
      }
      // Only a complete, consistent read can clear an unconfirmed version.
      // Its observation has already advanced the checkpoint.
      const resolved = body !== undefined && !conflicted && candidates.length > 0;
      if (resolved) for (const candidate of candidates) current.delete(candidate);
      if (changed)
        this.store.transaction(() => {
          this.store.setSetting(key, Object.fromEntries(current));
          this.store.event(task.id, 'review.finding_versions_observed', { reviewId: handle.id });
        });
      else if (resolved) this.store.setSetting(key, Object.fromEntries(current));
      return !conflicted;
    };
    const unconfirmed: NonNullable<ReviewReadOptions['onUnconfirmedFindings']> = (findings) => {
      const current = new Map(Object.entries(read()));
      const changes = new Map<string, string>();
      for (const { id, version } of findings) {
        if (!/^\d+$/.test(id)) continue;
        const commentKey = 'comment:' + id;
        const confirmed = current.get(commentKey);
        if (confirmed === undefined) continue;
        const candidateKey = 'unconfirmed:' + commentKey;
        const previous = current.get(candidateKey);
        const versions = JSON.stringify([version]);
        const previousVersion = previous && (JSON.parse(previous) as [string, number])[0];
        if (confirmed === versions && (!previous || previousVersion === versions)) continue;
        // Even a repeat renews an unresolved discrepancy. A full read
        // already in flight must not clear it with a contradictory page.
        if (previous !== seen.get(candidateKey) && previousVersion !== versions) conflicted = true;
        changes.set(candidateKey, versions);
      }
      if (!changes.size) return;
      const event = this.store.event(task.id, 'review.finding_versions_observed', {
        reviewId: handle.id,
      });
      for (const [id, version] of changes) {
        const candidate = JSON.stringify([version, event.id]);
        current.set(id, candidate);
        seen.set(id, candidate);
      }
      this.store.setSetting(key, Object.fromEntries(current));
    };
    return { published, unconfirmed };
  }
  private previousPublications(
    task: Task,
    current?: ReviewHandle,
    observe?: PublishedFindingObserver,
  ) {
    if (task.ref.provider !== 'gitlab' && task.ref.provider !== 'arcadia') return undefined;
    const handles = new Map<string, ReviewHandle>();
    for (const publication of this.earlierPublications(task)) {
      const handle = this.publicationHandle(task, publication);
      if (handle) handles.set(handle.id, handle);
    }
    if (task.feedbackReview) handles.set(task.feedbackReview.id, task.feedbackReview);
    return [...handles.values()]
      .filter((handle) => handle.id !== current?.id)
      .map((handle) => ({
        handle,
        options: this.reviewReadOptions(
          task,
          handle,
          {
            onPublishedList:
              observe &&
              ((comments, scope) => {
                const visible = new Set(comments.map(({ id }) => id));
                const missing = this.recordedFindings(task, handle).known.find(
                  (id) => (scope === 'all' || id.startsWith(scope + ':')) && !visible.has(id),
                );
                observe(handle, comments, missing);
              }),
          },
          false,
        ),
      }));
  }
  async ensureReview(task: Task) {
    if (task.review) return task.review;
    const marker =
      task.draftStart?.marker ?? `daddyloop:${task.id}:${task.generation}:${task.round}`;
    const provider = this.provider(prRef(task)),
      revision = task.revision!;
    const create = (replay: boolean) =>
      provider.createReview(
        prRef(task),
        revision,
        marker,
        task.draftStart
          ? async (owner) => {
              if (replay) {
                const pr = await provider.getPR(prRef(task));
                if (
                  !sameOpenTarget(task.pr, pr) ||
                  !sameRevision(revision, pr) ||
                  (pr.draft && !task.reviewLimitResume)
                )
                  throw new AppError(
                    'draft_revision_changed',
                    'The PR changed during draft recovery.',
                  );
              }
              const latest = this.store.getTask(task.id);
              const intent = latest.draftStart;
              const group = latest.groupId ? this.store.getGroup(latest.groupId) : undefined;
              if (
                !intent ||
                intent.marker !== marker ||
                latest.generation !== task.generation ||
                latest.state === 'paused' ||
                group?.deletion ||
                group?.deletedAt ||
                group?.daddyState === 'paused' ||
                group?.daddyState === 'archived'
              )
                throw new AppError('stale_task', 'The task changed during draft recovery.');
              if (intent.owner && intent.owner !== owner)
                throw new AppError(
                  'draft_owner_changed',
                  'The GitHub account changed during draft recovery.',
                );
              if (!intent.owner) {
                intent.owner = owner;
                task.draftStart!.owner = owner;
                this.store.saveTask(latest);
              }
            }
          : undefined,
        this.previousPublications(task),
      );
    const review = await this.outbox.perform(
      task.id,
      marker,
      revision,
      () => create(false),
      async () => {
        // The GitHub draft create checks all of this account's reviews before writing,
        // reuses the marked draft and refuses to touch a different pending review.
        if (task.ref.provider === 'github' && task.draftStart)
          return { found: true, value: await create(true) };
        const existing = await provider.findReview(
          prRef(task),
          marker,
          this.previousPublications(task),
        );
        if (
          task.ref.provider === 'arcadia' &&
          existing &&
          (existing.nodeId !== revision.revisionId || existing.revision.head !== revision.head)
        )
          throw new AppError(
            'diff_unavailable',
            'Arcanum has not confirmed the pinned diff for this review',
            503,
          );
        return existing ? { found: true, value: { ...existing, revision } } : { found: false };
      },
      (error) =>
        task.ref.provider === 'arcadia' &&
        error instanceof AppError &&
        error.code === 'diff_unavailable',
    );
    task.review = review;
    return review;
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
  assertReviewHistoryAccess(job: Job, pinned: Task) {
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
        'This run no longer has access to the pinned decision history or published review evidence',
      );
  }
  readDecisions(job: Job, pinned: Task, input: unknown) {
    this.assertReviewHistoryAccess(job, pinned);
    return readReviewDecisions(this.store, pinned, job.role, reviewDecisionQuery.parse(input));
  }
  // Provider writes may take effect in a different order than their responses.
  // Observe the field once all overlapping calls settle, before releasing the last receipt.
  private async observeDraftWrite<T>(
    task: Task,
    operationId: string,
    field: string,
    refresh: () => Promise<ReviewSnapshot>,
    write: () => Promise<T>,
    matches: (draft: ReviewSnapshot, result: T) => boolean,
  ): Promise<T> {
    const handle = task.review!;
    const existing = this.store.db
      .prepare('SELECT status FROM operations WHERE id=?')
      .get(operationId);
    if (existing?.status === 'done') return write();

    const key = JSON.stringify([handle.marker, field]);
    const batch = this.draftWrites.get(key) ?? {
      active: new Set<string>(),
      written: new Map<string, (draft: ReviewSnapshot) => boolean>(),
      version: 0,
    };
    if (batch.active.has(operationId)) return write();
    this.draftWrites.set(key, batch);
    batch.active.add(operationId);
    const version = ++batch.version;
    if (version > 1)
      this.store.event(task.id, 'review.write_order', { marker: handle.marker, field });
    try {
      const result = await write();
      batch.written.set(operationId, (draft) => matches(draft, result));
      return result;
    } finally {
      batch.active.delete(operationId);
      if (!batch.active.size) {
        const settledVersion = batch.version;
        let latest: string | undefined;
        if (settledVersion > 1) {
          try {
            const draft = await refresh();
            if (
              draft.status === 'draft' &&
              draft.authorId === handle.authorId &&
              sameRevision(draft.revision, handle.revision)
            )
              latest = [...batch.written].find(([_, match]) => match(draft))?.[0];
          } catch {
            // The write is already confirmed. Keep the ordering unconfirmed without retrying it.
          }
        }
        if (batch.version === settledVersion) {
          if (settledVersion > 1)
            this.store.event(task.id, 'review.write_order', {
              marker: handle.marker,
              field,
              settled: true,
              operationId: latest,
            });
          this.draftWrites.delete(key);
        }
      }
    }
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
    if (tool === 'read_review' && job.role === 'author') {
      schemas.read_review.parse(input);
      const { snapshot } = await this.readAuthorReview(task);
      if (snapshot.status !== 'published')
        throw new AppError('draft_private', 'Draft feedback has not been published', 403);
      return snapshot;
    }
    const provider = this.provider(prRef(task));
    if (!task.review)
      throw new AppError('review_missing', 'No native review is attached to this task');
    const snapshot = await this.observeReview(task, task.review, provider);
    if (tool === 'read_review') {
      schemas.read_review.parse(input);
      return snapshot;
    }
    const current = await provider.getPR(prRef(task));
    if (
      !sameOpenTarget(task.pr, current) ||
      !sameRevision(current, task.revision) ||
      this.store.getTask(task.id).generation !== job.generation
    )
      throw new AppError(
        'stale_revision',
        'The PR changed during this run; start a new review before editing comments',
      );
    if (tool === 'record_decision') {
      const data = schemas.record_decision.parse(input);
      // The latest feedback and the current draft do not contain older findings.
      // Bind their disposition to the published version pinned for this run.
      const id = data.commentId;
      if (
        job.kind === 'review' &&
        job.role === 'reviewer' &&
        id &&
        ['withdrawn', 'deferred', 'rejected'].includes(data.outcome) &&
        job.findingVersions &&
        Object.hasOwn(job.findingVersions, id)
      ) {
        const run = this.store.job(job.id);
        if (
          run?.status !== 'running' ||
          run.taskId !== task.id ||
          run.generation !== task.generation ||
          run.role !== 'reviewer' ||
          run.kind !== 'review' ||
          !run.nativeReviewMarker ||
          run.nativeReviewMarker !== task.review?.marker ||
          run.findingVersions?.[id] !== job.findingVersions[id]
        )
          throw new AppError(
            'stale_run',
            'The published finding is no longer pinned to this review.',
          );
        return this.store.decision(task, { ...data, commentVersion: job.findingVersions[id] });
      }
      if (job.role === 'author' && !['disputed', 'accepted'].includes(data.outcome))
        throw new AppError(
          'role_forbidden',
          'The author may accept or dispute feedback but cannot resolve it',
          403,
        );
      return this.store.decision(task, data);
    }
    assertDraft(snapshot);
    const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex').slice(0, 24);
    const key = `${task.review.marker}:${job.id}:${tool}:${callId}:${hash}`;
    const refresh = () => this.observeReview(task, task.review!, provider);
    const readOptions = () => this.reviewReadOptions(task, task.review!);
    if (tool === 'add_comment') {
      const data = schemas.add_comment.parse(input),
        marker = `${task.review.marker}:comment:${data.key}`;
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
          .get(task.id, `${task.review.marker}:${job.id}:set_summary:*`);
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
      return this.outbox.perform(
        task.id,
        marker,
        data,
        () =>
          provider.createComment(prRef(task), task.review!, data.body, marker, location, {
            ...readOptions(),
            onDraftCreated: (id) =>
              this.store.event(task.id, 'review.draft_comment_created', { marker, id }, job.id),
          }),
        async () => {
          const found = (await refresh()).comments.find((c) => c.body.includes(tag(marker)));
          return found ? { found: true, value: found } : { found: false };
        },
      );
    }
    if (tool === 'edit_comment') {
      const data = schemas.edit_comment.parse(input),
        old = snapshot.comments.find((c) => c.id === data.id);
      if (!old) throw new AppError('comment_not_owned', 'Comment is not part of this review', 404);
      const marker = old.body.match(/<!-- daddyloop:[^>]+ -->/)?.[0];
      const next = data.body + (marker ? `\n\n${marker}` : '');
      return this.observeDraftWrite(
        task,
        key,
        data.id,
        refresh,
        () =>
          this.outbox.perform(
            task.id,
            key,
            data,
            async () =>
              old.body === next
                ? old
                : provider.updateComment(
                    prRef(task),
                    task.review!,
                    data.id,
                    next,
                    old,
                    readOptions(),
                  ),
            async () => {
              const found = (await refresh()).comments.find(
                (c) => c.id === data.id && c.body === next,
              );
              return found ? { found: true, value: found } : { found: false };
            },
          ),
        (draft, result) =>
          !!result && draft.comments.some((c) => c.id === data.id && c.body === result.body),
      );
    }
    if (tool === 'remove_comment') {
      const data = schemas.remove_comment.parse(input);
      const old = snapshot.comments.find((c) => c.id === data.id);
      if (!old)
        throw new AppError('comment_not_owned', 'Comment is not part of this draft review', 404);
      await this.observeDraftWrite(
        task,
        key,
        data.id,
        refresh,
        async () => {
          const removal = await this.outbox.perform(
            task.id,
            key,
            data,
            async () => {
              await provider.deleteComment(prRef(task), task.review!, data.id, old, readOptions());
              return { id: data.id, confirmed: true };
            },
            // A missing list entry cannot confirm the outcome of an interrupted deletion.
            async () => ({ found: false }),
          );
          this.store.decision(task, {
            commentId: data.id,
            outcome: data.outcome,
            reason: data.reason,
          });
          return removal;
        },
        (draft) => !draft.comments.some((comment) => comment.id === data.id),
      );
      return { removed: data.id };
    }
    const data = schemas.set_summary.parse(input);
    if (!data.body.trim())
      throw new AppError('empty_summary', 'Write the review summary before saving it.');
    const matchesSummary = (draft: ReviewSnapshot) =>
      draft.body ===
      `${data.body}

${tag(task.review!.marker)}`;
    await this.observeDraftWrite(
      task,
      key,
      '',
      refresh,
      () =>
        this.outbox.perform(
          task.id,
          key,
          data,
          async () => {
            await provider.updateSummary(prRef(task), task.review!, data.body);
            return null;
          },
          async () => ({ found: matchesSummary(await refresh()), value: null }),
        ),
      matchesSummary,
    );
    return { summaryUpdated: true };
  }
  hasUnsettledDraftWrites(
    task: Task,
    draft: ReviewSnapshot,
    { publishing = false, confirmedContent = false } = {},
  ) {
    const handle = task.review!;
    const reviewed =
      !!handle.authorId &&
      handle.authorId === draft.authorId &&
      (confirmedContent ||
        (task.reviewFinished === true &&
          task.snapshot?.status === 'draft' &&
          draftFingerprint(task.snapshot) === draftFingerprint(draft)));
    return this.hasUnsettledReviewWrites(task, handle, draft, reviewed, publishing);
  }

  // The caller has already matched this publication to its accepted review evidence.
  hasUnsettledPublishedWrites(task: Task, handle: ReviewHandle, publication: ReviewSnapshot) {
    const reviewed =
      publication.status === 'published' &&
      !!handle.authorId &&
      handle.authorId === publication.authorId;
    return this.hasUnsettledReviewWrites(task, handle, publication, reviewed, false);
  }

  private hasUnsettledReviewWrites(
    task: Task,
    handle: ReviewHandle,
    draft: ReviewSnapshot,
    reviewed: boolean,
    publishing: boolean,
  ) {
    const { marker } = handle;
    const publish = marker + ':publish';
    // An absent add is never replayed. A later confirmed summary can supersede an
    // earlier uncertain edit. Keep both operation receipts for the audit trail.
    return this.store.pendingReviewWrites(task.id, marker).some((row) => {
      const id = String(row.id);
      if (id === publish && (publishing || draft.status === 'draft'))
        return !publishing && this.outbox.isActive(id);
      if (this.outbox.isActive(id)) return true;
      if (!reviewed) return true;
      if (id.startsWith(marker + ':comment:'))
        return draft.comments.some((c) => c.body.includes(tag(id)));
      // A matched published snapshot seals an inactive draft mutation. Its
      // receipt still records the uncertain outcome of that individual call.
      if (
        draft.status === 'published' &&
        /^[^:]+:(edit_comment|remove_comment):/.test(id.slice(marker.length + 1)) &&
        isReviewWrite(handle, id, String(row.request))
      )
        return false;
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

  private verifyPublishedWrite(
    task: Task,
    handle: ReviewHandle,
    publication: ReviewSnapshot,
    pending: boolean,
  ) {
    if (task.ref.provider !== 'github') return;
    const fingerprint = this.store.setting<string>(publishContentKey(handle));
    const uncertainPublication = this.store.db
      .prepare(
        `SELECT 1 FROM events WHERE task_id=? AND type IN ('operation.uncertain','operation.recovered')
        AND json_extract(data,'$.operationId')=? LIMIT 1`,
      )
      .get(task.id, handle.marker + ':publish');
    // Match the exact content when delivering an attested result or settling
    // an uncertain write, even if its Outbox receipt has already been saved.
    if (
      (pending ||
        (fingerprint !== undefined && (task.quotaReviewPublication || uncertainPublication))) &&
      ((pending && !handle.authorId) ||
        handle.authorId !== publication.authorId ||
        !sameRevision(handle.revision, publication.revision) ||
        fingerprint !== draftFingerprint(publication))
    )
      throw new AppError(
        'draft_changed',
        'The review changed before publication could be confirmed. Its contents have been preserved.',
      );
  }

  async confirmPublishedWrite(task: Task, handle: ReviewHandle, publication: ReviewSnapshot) {
    const key = handle.marker + ':publish';
    const pending = this.store
      .pendingReviewWrites(task.id, handle.marker)
      .some((row) => row.id === key);
    // The receipt settles the write. Releasing its content still requires a matching observation.
    this.verifyPublishedWrite(task, handle, publication, pending);
    if (!pending) return;
    await this.outbox.perform(
      task.id,
      key,
      { review: handle.id },
      async () => {
        throw new AppError('publication_unconfirmed', 'The recorded publication is missing.');
      },
      async () => ({ found: true, value: null }),
    );
  }

  private publications(task: Task) {
    return this.store.db
      .prepare(
        "SELECT data FROM events WHERE task_id=? AND type IN ('review.published','review.findings_published') ORDER BY id DESC",
      )
      .all(task.id)
      .map(
        (event) =>
          JSON.parse(String(event.data)) as {
            reviewId?: string;
            handle?: ReviewHandle;
            snapshot?: ReviewSnapshot;
            revision?: Revision;
            comments?: number;
          },
      );
  }

  publicationHandle(task: Task, publication: ReturnType<Broker['publications']>[number]) {
    const { reviewId, handle, snapshot } = publication;
    const revision = snapshot?.revision ?? publication.revision;
    if (!reviewId) return;
    if (handle?.id === reviewId && (!revision || sameRevision(handle.revision, revision)))
      return handle;
    const candidates = this.store.db
      .prepare(
        `SELECT result FROM operations WHERE task_id=? AND status='done'
        AND id GLOB ? AND json_extract(result,'$.id')=? AND json_extract(result,'$.marker')=id`,
      )
      .all(task.id, `daddyloop:${task.id}:*`, reviewId)
      .map(({ result }) => JSON.parse(String(result)) as ReviewHandle);
    if (!revision) return candidates.length === 1 ? candidates[0] : undefined;
    const saved = candidates.find((candidate) => sameRevision(candidate.revision, revision));
    if (saved) return saved;
    for (const { handle: observed } of this.observedPublications(task)) {
      if (observed.id === reviewId && sameRevision(observed.revision, revision)) return observed;
    }
    // GitHub fetches directly by review ID. Other providers need the native marker.
    if (task.ref.provider === 'github') return { id: reviewId, marker: '', revision };
  }

  hasUnmatchedReviewLink(task: Task, snapshot: ReviewSnapshot, id?: string) {
    if (!snapshot.url) return false;
    let url: URL;
    let expected: URL;
    try {
      url = new URL(snapshot.url);
      expected = new URL(task.ref.url);
    } catch {
      return true;
    }
    const path = (value: URL) => {
      const normalized = value.pathname.replace(/\/$/, '');
      return task.ref.provider === 'github' ? normalized.toLowerCase() : normalized;
    };
    if (
      url.origin !== expected.origin ||
      path(url) !== path(expected) ||
      url.username ||
      url.password
    )
      return true;
    if (task.ref.provider !== 'github' || !url.hash.startsWith('#pullrequestreview-')) return false;
    const linkedId = githubReviewIdFromUrl(prRef(task), snapshot.url);
    return !linkedId || !!(id && linkedId !== id);
  }

  hasRepairFeedback(task: Task) {
    const feedback = task.feedback;
    if (feedback?.status !== 'published') return false;
    return (
      !!task.feedbackReview ||
      feedback.comments.length > 0 ||
      !!githubReviewIdFromUrl(prRef(task), feedback.url) ||
      this.publications(task).some((publication) => {
        if (
          !sameRevision(publication.snapshot?.revision ?? publication.revision, feedback.revision)
        )
          return false;
        if (publication.snapshot?.comments.length || publication.comments) return true;
        const handle = this.publicationHandle(task, publication);
        return (
          !!handle &&
          (this.recordedFindings(task, handle).known.length > 0 ||
            this.expectedDraftNotes(task, handle).size > 0)
        );
      })
    );
  }

  async feedbackHandle(task: Task) {
    const feedback = task.feedback;
    if (
      feedback?.status !== 'published' ||
      this.hasUnmatchedReviewLink(task, feedback, task.feedbackReview?.id)
    )
      return;
    if (task.feedbackReview)
      return sameRevision(task.feedbackReview.revision, feedback.revision)
        ? task.feedbackReview
        : undefined;
    const linkedId = githubReviewIdFromUrl(prRef(task), feedback.url);
    const matches = (snapshot?: ReviewSnapshot) =>
      snapshot?.status === 'published' &&
      sameRevision(snapshot.revision, feedback.revision) &&
      !this.hasUnmatchedReviewLink(task, snapshot, linkedId) &&
      (!!linkedId ||
        ((feedback.comments.length > 0 || snapshot.comments.length > 0) &&
          feedback.comments.every((finding) =>
            snapshot.comments.some((comment) => comment.id === finding.id),
          )));
    const handles = new Map<string, ReviewHandle | undefined>();
    for (const publication of this.publications(task)) {
      const { reviewId, snapshot } = publication;
      if (
        !reviewId ||
        (linkedId && linkedId !== reviewId) ||
        !sameRevision(snapshot?.revision ?? publication.revision, feedback.revision)
      )
        continue;
      const handle = this.publicationHandle(task, publication);
      if (matches(snapshot) || (linkedId && !snapshot)) handles.set(reviewId, handle);
      else if (
        handle &&
        feedback.comments.length &&
        (!snapshot || snapshot.status === 'published')
      ) {
        // A later author snapshot can include findings absent at publication time.
        // Use only independently attributed IDs to read the native candidate.
        const evidence = this.recordedFindings(task, handle);
        for (const finding of feedback.comments)
          if (this.hasFindingMarker(handle, finding)) evidence.known.push(finding.id);
        const native = await this.readPublishedFindings(task, handle, evidence).catch(
          (error: unknown) => {
            if (!(error instanceof AppError) || error.code !== 'feedback_unconfirmed') throw error;
            return undefined;
          },
        );
        if (matches(native)) handles.set(reviewId, handle);
      } else if (handle && !feedback.comments.length) {
        const { known, minimumCount } = this.recordedFindings(task, handle);
        if (known.length || minimumCount || this.expectedDraftNotes(task, handle).size)
          handles.set(reviewId, handle);
      }
    }
    if (
      task.review &&
      (!linkedId || linkedId === task.review.id) &&
      sameRevision(task.review.revision, feedback.revision) &&
      matches(task.snapshot)
    )
      handles.set(task.review.id, task.review);
    if (handles.size === 1) return handles.values().next().value;
  }

  private hasFindingMarker(handle: ReviewHandle, finding: ReviewComment) {
    return !!findingMarker(handle.marker, finding.body);
  }

  private draftReceipts(task: Task, handle: ReviewHandle) {
    const notes = new Map<string, string>();
    if (!handle.marker) return notes;
    const prefix = handle.marker + ':comment:';
    const added = this.store.db
      .prepare(
        `SELECT json_extract(result,'$.id') AS id, id AS marker FROM operations
         WHERE task_id=? AND id GLOB ? AND status='done' AND json_type(result,'$.body')='text'
         UNION
         SELECT json_extract(data,'$.id'), json_extract(data,'$.marker') FROM events
         WHERE task_id=? AND type='review.draft_comment_created'
           AND json_extract(data,'$.marker') GLOB ?`,
      )
      .all(task.id, prefix + '*', task.id, prefix + '*');
    for (const { id, marker } of added)
      if (typeof id === 'string' && typeof marker === 'string') notes.set(id, tag(marker));
    if (task.ref.provider === 'github') {
      for (const id of this.githubDraftFindingIds(task, handle))
        if (!notes.has(id)) notes.set(id, '');
    }
    return notes;
  }

  private *githubDraftFindingIds(task: Task, handle: ReviewHandle) {
    const observed = this.store.db
      .prepare(
        `SELECT value AS id FROM events, json_each(events.data, '$.ids')
         WHERE task_id=? AND events.type='review.draft_findings_observed'
           AND json_extract(data,'$.reviewId')=? AND json_extract(data,'$.marker')=?
           AND json_extract(data,'$.head')=?
         UNION
         SELECT json_extract(result,'$.id') FROM operations
         WHERE task_id=? AND id GLOB ? AND status='done' AND json_type(result,'$.body')='text'`,
      )
      .all(
        task.id,
        handle.id,
        handle.marker,
        handle.revision.head,
        task.id,
        handle.marker + ':*:edit_comment:*',
      );
    for (const { id } of observed) if (typeof id === 'string' && /^\d+$/.test(id)) yield id;

    // The deployed worker could have returned a draft before this journal existed.
    // Bind that receipt to the native review by its URL or its unique summary marker.
    if (!handle.authorId) return;
    const ref = prRef(task);
    const receipts = this.store.db
      .prepare(
        `SELECT json_extract(e.data,'$.result') AS snapshot FROM events e
         JOIN jobs j ON j.id=e.run_id AND j.task_id=e.task_id
         WHERE e.task_id=? AND e.type='tool.completed'
           AND json_extract(e.data,'$.tool')='read_review'
           AND json_extract(e.data,'$.result.status')='draft'
           AND json_extract(e.data,'$.result.revision.head')=?
           AND json_extract(j.data,'$.role')='reviewer'
           AND json_extract(j.data,'$.kind') IN ('review','chat')
           AND COALESCE(json_extract(j.data,'$.nativeReviewMarker'), ?)=?`,
      )
      .all(task.id, handle.revision.head, handle.marker, handle.marker);
    for (const row of receipts) {
      const snapshot = JSON.parse(String(row.snapshot)) as ReviewSnapshot;
      if (
        snapshot.authorId !== handle.authorId ||
        this.hasUnmatchedReviewLink(task, snapshot, handle.id) ||
        (githubReviewIdFromUrl(ref, snapshot.url) !== handle.id &&
          !snapshot.body?.trimEnd().endsWith(tag(handle.marker)))
      )
        continue;
      for (const { id, url } of snapshot.comments)
        if (githubFindingLinkMatches(ref, url, id)) yield id;
    }
  }

  private expectedDraftNotes(task: Task, handle: ReviewHandle, snapshots: ReviewSnapshot[] = []) {
    const notes = this.draftReceipts(task, handle);
    for (const snapshot of snapshots)
      for (const comment of snapshot.comments) {
        const marker = findingMarker(handle.marker, comment.body);
        if (!notes.has(comment.id)) notes.set(comment.id, marker ?? '');
      }
    if (!notes.size || !handle.marker) return notes;
    const removed = this.store.db
      .prepare(
        `SELECT json_extract(o.result,'$.id') AS id, o.request FROM operations o
         WHERE o.task_id=? AND o.id GLOB ? AND o.status='done' AND (
           json_extract(o.result,'$.confirmed')=1 OR EXISTS (
             SELECT 1 FROM events e
             WHERE e.task_id=o.task_id AND e.type='operation.completed'
               AND json_extract(e.data,'$.operationId')=o.id
           )
         )`,
      )
      .all(task.id, handle.marker + ':*:remove_comment:*');
    let legacy: Map<string, string> | undefined;
    const manifest = this.store.setting<string[]>(publishContentKey(handle) + ':draft-ids');
    if (manifest) {
      const included = new Set(manifest);
      for (const id of notes.keys()) if (!included.has(id)) notes.delete(id);
    }
    for (const removal of removed) {
      const id =
        typeof removal.id === 'string'
          ? removal.id
          : (legacy ??= legacyDraftRemovals(this.store, task.id)).get(String(removal.request));
      if (id) notes.delete(id);
    }
    return notes;
  }

  hasRecordedDraftFindings(task: Task, handle: ReviewHandle) {
    const snapshot = task.snapshot;
    const drafts =
      task.review?.id === handle.id &&
      snapshot?.status === 'draft' &&
      sameRevision(snapshot.revision, handle.revision)
        ? [snapshot]
        : [];
    return this.expectedDraftNotes(task, handle, drafts).size > 0;
  }

  draftContradictsEvidence(task: Task, handle: ReviewHandle, comments: readonly ReviewComment[]) {
    const recorded = this.recordedFindings(task, handle);
    if (recorded.publicationConfirmed || recorded.known.length) return true;
    const ids = new Set(comments.map(({ id }) => id));
    return [...this.expectedDraftNotes(task, handle).keys()].some((id) => !ids.has(id));
  }

  reviewBlocksReplacement(task: Task, handle: ReviewHandle, snapshot: ReviewSnapshot) {
    if (snapshot.status === 'draft') return true;
    if (snapshot.status === 'published') return false;
    const confirmed = this.recordedFindings(task, handle).publicationConfirmed;
    if (snapshot.status === 'partial') return !(snapshot.readUnavailable && confirmed);
    return (
      snapshot.status === 'missing' &&
      task.ref.provider === 'github' &&
      !confirmed &&
      this.hasRecordedDraftFindings(task, handle)
    );
  }

  private publicationAccountsForDraft(
    task: Task,
    handle: ReviewHandle,
    native: ReviewSnapshot,
    expected: ReadonlyMap<string, string>,
  ) {
    const provider = task.ref.provider;
    if (!expected.size) return true;
    if (handle.authorId && native.authorId && handle.authorId !== native.authorId) return false;
    const { publishedMarkers } = this.recordedFindings(task, handle);
    const matched = new Set<string>();
    for (const [draftId, marker] of expected) {
      const sameKind = (id: string) =>
        provider !== 'arcadia' || id.split(':')[0] === draftId.split(':')[0];
      const recordedId = provider !== 'github' ? publishedMarkers.get(marker) : undefined;
      const mapped = recordedId && sameKind(recordedId) ? recordedId : undefined;
      const stable =
        provider === 'gitlab' ? [] : native.comments.filter(({ id }) => id === draftId);
      const exactMatches = stable.length
        ? stable
        : native.comments.filter(({ id }) => id === mapped);
      const candidates =
        mapped || exactMatches.length || provider === 'github' || !marker
          ? exactMatches
          : native.comments.filter(
              (note) => sameKind(note.id) && findingMarker(handle.marker, note.body) === marker,
            );
      if (candidates.length !== 1 || matched.has(candidates[0].id)) return false;
      matched.add(candidates[0].id);
    }
    return true;
  }

  reviewReadOptions(
    task: Task,
    handle: ReviewHandle,
    options: ReviewReadOptions = {},
    includePrevious = true,
    observePrevious?: PublishedFindingObserver,
    trackVersions = this.trackPublishedVersions(task, handle),
  ): ReviewReadOptions {
    const recorded = this.recordedFindings(task, handle);
    const expectedDraftIds = options.expectedDraftIds ?? [
      ...this.expectedDraftNotes(task, handle).keys(),
    ];
    const observedDraftIds = new Set([...expectedDraftIds, ...recorded.known]);
    const observeDraftIds =
      task.ref.provider === 'github' && handle.marker
        ? (commentIds: readonly string[], fromSnapshot = false) => {
            const candidates = [...new Set(commentIds)].filter(
              (id) => !observedDraftIds.has(id) && /^\d+$/.test(id),
            );
            if (!candidates.length) return;
            // A parallel read may already have journaled these candidates.
            // Only a new obligation should invalidate work using a checkpoint.
            const recordedIds = new Set([
              ...this.githubDraftFindingIds(task, handle),
              ...this.recordedFindings(task, handle).known,
            ]);
            const ids = candidates.filter((id) => !recordedIds.has(id));
            for (const id of candidates) observedDraftIds.add(id);
            if (!ids.length) return;
            this.store.event(task.id, 'review.draft_findings_observed', {
              reviewId: handle.id,
              marker: handle.marker,
              head: handle.revision.head,
              ids,
              ...(fromSnapshot && { fromSnapshot }),
            });
          }
        : undefined;
    const savedDraft = task.snapshot;
    if (
      observeDraftIds &&
      task.review?.id === handle.id &&
      handle.authorId &&
      savedDraft?.status === 'draft' &&
      savedDraft.authorId === handle.authorId &&
      sameRevision(savedDraft.revision, handle.revision) &&
      !this.hasUnmatchedReviewLink(task, savedDraft, handle.id)
    )
      // Earlier installations saved the inspected draft in the task. Carry
      // its IDs across round replacement even if the next list is missing.
      // Copying existing evidence into the journal cannot invalidate a check.
      observeDraftIds(
        savedDraft.comments.map(({ id }) => id),
        true,
      );
    return {
      ...options,
      expectedDraftIds,
      previousPublications: includePrevious
        ? this.previousPublications(task, handle, observePrevious)
        : undefined,
      knownCommentIds: options.knownCommentIds ?? recorded.known,
      onUnconfirmedFindings:
        observeDraftIds &&
        ((findings) =>
          this.store.transaction(() => {
            trackVersions.unconfirmed(findings);
            observeDraftIds(findings.map(({ id }) => id));
          })),
      onPublicationConfirmed: () => {
        if (this.recordedFindings(task, handle).publicationConfirmed) return;
        this.store.event(task.id, 'review.findings_observed', { handle, ids: [], confirmed: true });
      },
      onPublishedFindings: (comments: ReviewComment[], matchMarkers = true) => {
        this.rememberPublishedFindings(
          task,
          handle,
          {
            status: 'partial',
            comments,
            publishedCommentIds: comments.map(({ id }) => id),
            body: '',
            revision: handle.revision,
            url: prRef(task).url,
          },
          matchMarkers,
        );
        trackVersions.published(comments);
        options.onPublishedFindings?.(comments, matchMarkers);
      },
    };
  }

  private confirmedReviewDeletion(task: Task, handle: ReviewHandle) {
    const key = handle.marker + ':retire:' + handle.id;
    return !!this.store.db
      .prepare(
        `SELECT 1 FROM operations o WHERE o.task_id=? AND o.id=? AND o.status='done' AND (
           json_extract(o.result,'$.deleted')=1 OR EXISTS (
             SELECT 1 FROM events e WHERE e.task_id=o.task_id AND e.type='operation.completed'
               AND json_extract(e.data,'$.operationId')=o.id
           )
         )`,
      )
      .get(task.id, key);
  }

  async observeReview(
    task: Task,
    handle: ReviewHandle,
    provider = this.provider(prRef(task)),
    options: ReviewReadOptions = {},
    observePrevious?: PublishedFindingObserver,
  ) {
    const trackVersions = this.trackPublishedVersions(task, handle);
    const snapshot = await provider.getReview(
      prRef(task),
      handle,
      this.reviewReadOptions(task, handle, options, true, observePrevious, trackVersions),
    );
    this.rememberPublishedFindings(task, handle, snapshot);
    if (
      snapshot.status === 'published' &&
      sameRevision(snapshot.revision, handle.revision) &&
      !this.hasUnmatchedReviewLink(task, snapshot, handle.id) &&
      !trackVersions.published(snapshot.comments, snapshot.body)
    )
      throw new AppError(
        'feedback_unconfirmed',
        'Concurrent reads returned different published findings. Read the review again.',
      );
    // A confirmed DELETE can be replayed after a restart. A pending DELETE
    // followed by a transport 404 cannot establish what happened.
    if (
      snapshot.readUnavailable &&
      this.confirmedReviewDeletion(task, handle) &&
      !this.hasRecordedDraftFindings(task, handle) &&
      !this.recordedFindings(task, handle).publicationConfirmed
    ) {
      const { readUnavailable: _, ...result } = snapshot;
      return { ...result, status: 'missing' as const };
    }
    return snapshot;
  }

  private rememberPublishedFindings(
    task: Task,
    handle: ReviewHandle,
    snapshot: ReviewSnapshot,
    matchMarkers: boolean | 'same-kind' = true,
  ) {
    if (
      !sameRevision(snapshot.revision, handle.revision) ||
      this.hasUnmatchedReviewLink(task, snapshot, handle.id)
    )
      return;
    const published =
      snapshot.status === 'published'
        ? snapshot.comments.map(({ id }) => id)
        : snapshot.status === 'partial'
          ? snapshot.publishedCommentIds
          : undefined;
    if (!published?.length && snapshot.status !== 'published') return;
    const recorded = this.recordedFindings(task, handle);
    const known = new Set(recorded.known);
    const ids = published?.filter((id) => !known.has(id)) ?? [];
    const positive = new Set(published);
    const candidates = new Map<string, string[]>();
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    if (snapshot.status === 'partial')
      for (const { id } of snapshot.comments) {
        if (seen.has(id)) duplicates.add(id);
        seen.add(id);
      }
    const draft =
      task.review?.id === handle.id &&
      task.snapshot?.status === 'draft' &&
      sameRevision(task.snapshot.revision, handle.revision)
        ? task.snapshot
        : undefined;
    const draftKinds = new Map<string, string>();
    if (matchMarkers === 'same-kind')
      for (const [id, marker] of this.expectedDraftNotes(task, handle, draft ? [draft] : []))
        draftKinds.set(marker, id.split(':')[0]);
    for (const comment of snapshot.comments) {
      if (
        !matchMarkers ||
        task.ref.provider === 'github' ||
        !positive.has(comment.id) ||
        duplicates.has(comment.id)
      )
        continue;
      const marker = findingMarker(handle.marker, comment.body);
      if (
        marker &&
        !recorded.publishedMarkers.has(marker) &&
        (matchMarkers !== 'same-kind' || draftKinds.get(marker) === comment.id.split(':')[0])
      )
        candidates.set(marker, [...(candidates.get(marker) ?? []), comment.id]);
    }
    const receivedMarkers = new Set(
      [...this.observedPublications(task)]
        .filter(({ handle: observed }) => this.sameReviewObservation(task, observed, handle))
        .flatMap(({ publishedMarkers }) =>
          (publishedMarkers ?? []).map((pair) => JSON.stringify(pair)),
        ),
    );
    const publishedMarkers = [...candidates]
      .filter(([, matches]) => matches.length === 1)
      .map(([marker, matches]) => [marker, matches[0]])
      .filter((pair) => !receivedMarkers.has(JSON.stringify(pair)));
    const confirmed = snapshot.status === 'published' && !recorded.publicationConfirmed;
    if (ids.length || publishedMarkers.length || confirmed)
      this.store.event(task.id, 'review.findings_observed', {
        handle,
        ids,
        publishedMarkers,
        confirmed,
      });
  }

  private sameReviewObservation(task: Task, observed: ReviewHandle, handle: ReviewHandle) {
    if (observed.id !== handle.id) return false;
    // GitHub attaches a native review to the commit even when the base moves.
    return (
      sameRevision(observed.revision, handle.revision) ||
      (task.ref.provider === 'github' &&
        !!handle.marker &&
        observed.marker === handle.marker &&
        !!handle.authorId &&
        observed.authorId === handle.authorId &&
        observed.revision.head === handle.revision.head)
    );
  }

  private *observedPublications(task: Task) {
    const events = this.store.db
      .prepare("SELECT data FROM events WHERE task_id=? AND type='review.findings_observed'")
      .all(task.id);
    for (const event of events)
      yield JSON.parse(String(event.data)) as {
        handle: ReviewHandle;
        ids: string[];
        publishedMarkers?: [string, string][];
        confirmed?: boolean;
      };
    for (const job of this.store.jobs(task.id)) {
      if (job.kind !== 'review' && job.kind !== 'verify_merge') continue;
      const handles = [
        ...(job.publishedFindingReviews ?? [job.publishedFindingReview]),
        job.mergeFindingReview,
      ];
      for (const handle of handles) {
        const ids = handle && job.reviewFindingIds?.[handle.id];
        if (handle && ids?.length) yield { handle, ids };
      }
    }
  }

  earlierPublications(task: Task) {
    const publications = this.publications(task).filter((publication) => {
      if (publication.reviewId === task.review?.id) return false;
      if (publication.snapshot?.comments.length || publication.comments) return true;
      const revision = publication.snapshot?.revision ?? publication.revision;
      if (!publication.reviewId || !revision) return false;
      const handle = this.publicationHandle(task, publication) ?? {
        id: publication.reviewId,
        revision,
        marker: '',
      };
      return (
        this.recordedFindings(task, handle).known.length > 0 ||
        this.expectedDraftNotes(task, handle).size > 0
      );
    });
    for (const { handle } of this.observedPublications(task)) {
      if (
        handle.id !== task.review?.id &&
        !publications.some((publication) => publication.reviewId === handle.id)
      )
        publications.push({ reviewId: handle.id, handle, revision: handle.revision });
    }
    return publications;
  }

  recordedFindings(task: Task, handle: ReviewHandle, linkedFeedback = false) {
    const known = new Set<string>();
    let minimumCount = 0;
    let publicationConfirmed = false;
    const remember = (snapshot?: ReviewSnapshot) => {
      if (
        snapshot?.status === 'published' &&
        sameRevision(snapshot.revision, handle.revision) &&
        !this.hasUnmatchedReviewLink(task, snapshot, handle.id)
      ) {
        publicationConfirmed = true;
        for (const { id } of snapshot.comments) known.add(id);
      }
    };
    for (const publication of this.publications(task)) {
      if (publication.reviewId !== handle.id) continue;
      remember(publication.snapshot);
      // Old partial publications preserve a count without native IDs.
      if (
        !publication.snapshot &&
        sameRevision(
          publication.revision ?? this.publicationHandle(task, publication)?.revision,
          handle.revision,
        ) &&
        typeof publication.comments === 'number' &&
        Number.isSafeInteger(publication.comments)
      )
        minimumCount = Math.max(minimumCount, publication.comments);
    }
    if (task.feedbackReview?.id === handle.id || (!task.feedbackReview && linkedFeedback))
      remember(task.feedback);
    if (task.review?.id === handle.id) remember(task.snapshot);
    // GitHub keeps a comment ID when publishing its draft. An old author
    // snapshot without a review ID needs a completed write to this review.
    const receipts = new Set(
      (task.ref.provider === 'github' && handle.marker
        ? this.store.db
            .prepare(
              `SELECT json_extract(result,'$.id') AS id FROM operations
               WHERE task_id=? AND status='done' AND id GLOB ?`,
            )
            .all(task.id, handle.marker + ':comment:*')
        : []
      ).map((row) => String(row.id)),
    );
    const snapshots = this.store.db
      .prepare(
        `SELECT data FROM events WHERE task_id=? AND type='author.feedback_snapshot'
         AND json_extract(data,'$.revision.head')=?`,
      )
      .all(task.id, handle.revision.head);
    for (const row of snapshots) {
      const snapshot = JSON.parse(String(row.data)) as ReviewSnapshot & { reviewId?: string };
      if (snapshot.status !== 'published' || !sameRevision(snapshot.revision, handle.revision))
        continue;
      const linkedId = githubReviewIdFromUrl(prRef(task), snapshot.url);
      if (this.hasUnmatchedReviewLink(task, snapshot, snapshot.reviewId)) continue;
      const reviewId = snapshot.reviewId ?? linkedId;
      for (const finding of snapshot.comments) {
        if (
          reviewId === handle.id ||
          (!reviewId && (receipts.has(finding.id) || this.hasFindingMarker(handle, finding)))
        )
          known.add(finding.id);
      }
    }
    const publishedMarkers = new Map<string, string>();
    for (const {
      handle: observed,
      ids,
      publishedMarkers: markers,
      confirmed,
    } of this.observedPublications(task)) {
      if (!this.sameReviewObservation(task, observed, handle)) continue;
      for (const id of ids) known.add(id);
      publicationConfirmed ||= confirmed === true;
      for (const [marker, id] of markers ?? [])
        if (!publishedMarkers.has(marker)) publishedMarkers.set(marker, id);
    }
    if (['github', 'gitlab', 'arcadia'].includes(task.ref.provider)) {
      // Old tool receipts can be the only durable record of a publication.
      const legacy = this.store.db
        .prepare(
          `SELECT json_extract(e.data,'$.result') AS snapshot FROM events e
         JOIN jobs j ON j.id=e.run_id AND j.task_id=e.task_id
         WHERE e.task_id=? AND e.type='tool.completed'
         AND (
           (json_extract(j.data,'$.role')='reviewer' AND json_extract(j.data,'$.kind') IN ('review','chat'))
           OR (json_extract(j.data,'$.role')='author' AND json_extract(j.data,'$.kind') IN ('fix','chat'))
         )
         AND json_extract(e.data,'$.tool')='read_review'
         AND json_extract(e.data,'$.result.status') IN ('published','partial')
         AND json_extract(e.data,'$.result.revision.head')=?`,
        )
        .all(task.id, handle.revision.head);
      const candidates = new Map<string, Set<string>>();
      const ref = prRef(task);
      for (const row of legacy) {
        const snapshot = JSON.parse(String(row.snapshot)) as ReviewSnapshot;
        if (
          !sameRevision(snapshot.revision, handle.revision) ||
          this.hasUnmatchedReviewLink(task, snapshot, handle.id) ||
          (snapshot.authorId && handle.authorId && snapshot.authorId !== handle.authorId)
        )
          continue;
        const partial = snapshot.status === 'partial';
        const published = new Set(snapshot.publishedCommentIds);
        const drafts = new Set<string>();
        const notes = snapshot.comments ?? [];
        const linked =
          ref.provider === 'github' && githubReviewIdFromUrl(ref, snapshot.url) === handle.id;
        const markedSummary =
          !!handle.marker && snapshot.body?.trimEnd().endsWith(tag(handle.marker));
        if (!partial && (linked || markedSummary)) publicationConfirmed = true;
        for (const comment of notes) {
          const marker = findingMarker(handle.marker, comment.body);
          if (!marker && !markedSummary && !linked) continue;
          if (ref.provider === 'gitlab' && partial && comment.url === ref.url) {
            if (marker) drafts.add(JSON.stringify([marker, comment.id]));
            continue;
          }
          if (
            (partial && !published.has(comment.id)) ||
            !this.matchesLegacyFindingLink(ref, comment, handle)
          )
            continue;
          known.add(comment.id);
          if (!marker || ref.provider === 'github') continue;
          const ids = candidates.get(marker) ?? new Set<string>();
          ids.add(comment.id);
          candidates.set(marker, ids);
        }
        // An older writer could attach a published number to the colliding draft's marker.
        for (const [marker, id] of publishedMarkers) {
          if (
            drafts.has(JSON.stringify([marker, id])) &&
            notes.some(
              (note) =>
                note.id === id &&
                note.url === `${ref.url}#note_${id}` &&
                published.has(id) &&
                !!findingMarker(handle.marker, note.body) &&
                findingMarker(handle.marker, note.body) !== marker,
            )
          )
            publishedMarkers.delete(marker);
        }
      }
      for (const [marker, ids] of candidates)
        if (ids.size === 1 && !publishedMarkers.has(marker))
          for (const id of ids) publishedMarkers.set(marker, id);
    }
    return { known: [...known], minimumCount, publishedMarkers, publicationConfirmed };
  }

  private matchesLegacyFindingLink(ref: PRRef, comment: ReviewComment, handle: ReviewHandle) {
    if (ref.provider === 'gitlab')
      return /^\d+$/.test(comment.id) && comment.url === `${ref.url}#note_${comment.id}`;
    if (ref.provider === 'arcadia') {
      const match = /^(pr|diff):(\d+)$/.exec(comment.id);
      return (
        !!match &&
        comment.url === `${ref.url}#comment-${match[2]}` &&
        (!handle.authorId || comment.author === handle.authorId)
      );
    }
    return githubFindingLinkMatches(ref, comment.url, comment.id);
  }

  async readPublishedFindings(
    task: Task,
    handle: ReviewHandle,
    { known, minimumCount }: Pick<ReturnType<Broker['recordedFindings']>, 'known' | 'minimumCount'>,
    observePrevious?: PublishedFindingObserver,
    recheck?: { allowMissing?: boolean; confirmedComments?: readonly ReviewComment[] },
  ) {
    const expected = this.expectedDraftNotes(task, handle);
    let native = await this.observeReview(
      task,
      handle,
      undefined,
      {
        publishedEvidence: true,
        knownCommentIds: task.ref.provider === 'arcadia' ? [...known, ...expected.keys()] : known,
      },
      observePrevious,
    );
    if (recheck?.allowMissing && this.isConfirmedMissing(task, handle, native)) return native;
    // Admission may have reconstructed the original published rows from durable
    // evidence. Preserve any visible edits and keep the live merge gate strict.
    if (recheck?.confirmedComments && native.status === 'published') {
      const visible = new Set(native.comments.map(({ id }) => id));
      const observed =
        this.store.setting<Record<string, string | null>>(this.findingVersionsKey(task, handle)) ??
        {};
      native = {
        ...native,
        comments: [
          ...native.comments,
          ...recheck.confirmedComments.filter((comment) => {
            const key = 'comment:' + comment.id;
            return (
              !visible.has(comment.id) &&
              observed['unconfirmed:' + key] === undefined &&
              (observed[key] === undefined ||
                observed[key] === JSON.stringify([findingVersion(comment)]))
            );
          }),
        ],
      };
    }
    this.assertPublishedFindings(task, handle, native, { known, minimumCount });
    return native;
  }

  assertPublishedFindings(
    task: Task,
    handle: ReviewHandle,
    native: ReviewSnapshot,
    evidence?: Pick<ReturnType<Broker['recordedFindings']>, 'known' | 'minimumCount'>,
  ) {
    const recorded = this.recordedFindings(task, handle, !evidence);
    const { known = [], minimumCount = 0 } = evidence ?? {};
    const ids = new Set(native.comments.map((comment) => comment.id));
    if (
      native.status !== 'published' ||
      !sameRevision(native.revision, handle.revision) ||
      this.hasUnmatchedReviewLink(task, native, handle.id) ||
      ids.size < Math.max(minimumCount, recorded.minimumCount) ||
      [...known, ...recorded.known].some((id) => !ids.has(id)) ||
      !this.publicationAccountsForDraft(task, handle, native, this.expectedDraftNotes(task, handle))
    )
      throw new AppError(
        'feedback_unconfirmed',
        `Could not confirm the recorded findings in review ${handle.id}. Its last snapshot was preserved.`,
      );
  }

  private isConfirmedMissing(task: Task, handle: ReviewHandle, native: ReviewSnapshot) {
    return (
      native.status === 'missing' &&
      !native.readUnavailable &&
      sameRevision(native.revision, handle.revision) &&
      !this.hasUnmatchedReviewLink(task, native, handle.id)
    );
  }

  async readAuthorReview(task: Task, recheckMissing = false) {
    const repair = task.fixingMergeConflict || sameRevision(task.ciRepairRevision, task.revision);
    if (!repair) {
      const handle = task.review;
      const evidence = handle ? this.recordedFindings(task, handle) : undefined;
      const snapshot = await this.readCurrentReview(
        task,
        evidence?.known,
        undefined,
        undefined,
        recheckMissing,
      );
      if (
        snapshot.status === 'published' &&
        new Set(snapshot.comments.map(({ id }) => id)).size < (evidence?.minimumCount ?? 0)
      )
        throw new AppError(
          'feedback_unconfirmed',
          'The native review returned fewer findings than recorded. Its last snapshot was preserved.',
        );
      return { snapshot, handle };
    }
    const handle = await this.feedbackHandle(task);
    if (!handle)
      throw new AppError(
        'feedback_unconfirmed',
        'Could not identify the published review for repair. The author copy was preserved.',
      );
    const evidence = this.recordedFindings(task, handle, true);
    return { snapshot: await this.readPublishedFindings(task, handle, evidence), handle };
  }

  async readCurrentReview(
    task: Task,
    confirmedPublishedIds: readonly string[] = [],
    provider = this.provider(prRef(task)),
    observePrevious?: PublishedFindingObserver,
    recheckMissing = false,
    verifyDraftBeforePublishing = false,
  ): Promise<ReviewSnapshot> {
    const handle = task.review;
    if (!handle) throw new AppError('review_missing', 'No native review to read');
    const ref = prRef(task);
    if (!['gitlab', 'arcadia', 'github'].includes(ref.provider))
      return this.observeReview(task, handle, provider);

    // A snapshot is evidence only for its own review and revision.
    const snapshots = [
      task.snapshot,
      task.feedbackReview?.id === handle.id ? task.feedback : undefined,
    ].filter(
      (snapshot): snapshot is ReviewSnapshot =>
        !!snapshot &&
        sameRevision(snapshot.revision, handle.revision) &&
        (snapshot.status === 'draft' || snapshot.status === 'published'),
    );
    const snapshotPublished =
      snapshots.some((snapshot) => snapshot.status === 'published') ||
      this.publications(task).some(
        (publication) =>
          publication.reviewId === handle.id &&
          sameRevision(publication.snapshot?.revision ?? publication.revision, handle.revision) &&
          (publication.snapshot?.status === 'published' ||
            (!publication.snapshot && publication.comments)),
      );
    const nativeIds = new Set([
      ...confirmedPublishedIds,
      ...this.recordedFindings(task, handle).known,
    ]);
    for (const snapshot of snapshots)
      if (snapshot.status === 'published')
        for (const { id } of snapshot.comments) nativeIds.add(id);
    // Publications can supersede an earlier draft snapshot, but receipts are
    // independent evidence. A published summary alone cannot discharge them.
    const drafts = snapshotPublished ? [] : snapshots.filter(({ status }) => status === 'draft');
    const requestedIds =
      ref.provider === 'arcadia'
        ? [...nativeIds, ...this.expectedDraftNotes(task, handle, drafts).keys()]
        : [...nativeIds];
    // A known published ID does not prove that the entire draft was published.
    const native = await this.observeReview(
      task,
      handle,
      provider,
      {
        knownCommentIds: requestedIds,
      },
      observePrevious,
    );
    // A concurrent read may have recorded publication or additional IDs
    // while these responses were in flight.
    const recorded = this.recordedFindings(task, handle);
    for (const id of recorded.known) nativeIds.add(id);
    const draftNotes = this.expectedDraftNotes(task, handle, drafts);
    const hold = () => {
      throw new AppError(
        'feedback_unconfirmed',
        'Could not account for the recorded findings in the native review. Inspect the preserved snapshot before continuing.',
      );
    };
    if (recheckMissing && this.isConfirmedMissing(task, handle, native)) return native;
    if (native.status === 'partial' || native.status === 'missing') {
      if (
        native.readUnavailable ||
        recorded.publicationConfirmed ||
        nativeIds.size ||
        draftNotes.size
      )
        hold();
      return native;
    }
    const ids = new Set(native.comments.map((comment) => comment.id));
    if (native.status === 'draft') {
      if (
        snapshotPublished ||
        recorded.publicationConfirmed ||
        nativeIds.size ||
        (!verifyDraftBeforePublishing && [...draftNotes.keys()].some((id) => !ids.has(id)))
      )
        hold();
      return native;
    }
    if (
      !sameRevision(native.revision, handle.revision) ||
      (!snapshots.length && (task.state === 'awaiting_publication' || task.state === 'fixing')) ||
      [...nativeIds].some((id) => !ids.has(id))
    )
      hold();

    if (!this.publicationAccountsForDraft(task, handle, native, draftNotes)) hold();
    return native;
  }

  async publish(
    task: Task,
    verifyFindings?: (pr: PullRequest, snapshot: ReviewSnapshot) => Promise<void>,
    observePrevious?: PublishedFindingObserver,
    checkpoint?: number,
  ): Promise<ReviewSnapshot> {
    const provider = this.provider(prRef(task));
    if (!task.review) throw new AppError('review_missing', 'No review to publish');
    const ref = prRef(task),
      handle = task.review;
    const key = handle.marker + ':publish';
    const read = async () => {
      const pr = await provider.getPR(ref);
      if (
        !sameOpenTarget(task.pr, pr) ||
        pr.head !== handle.revision.head ||
        (!verifyFindings && !sameRevision(pr, handle.revision))
      )
        throw new AppError(
          'stale_revision',
          'PR revision changed. This review cannot release feedback for the new revision.',
        );
      const draft = await this.readCurrentReview(
        task,
        [],
        provider,
        observePrevious,
        false,
        ref.provider === 'github' && !!verifyFindings,
      );
      if (verifyFindings) await verifyFindings(pr, draft);
      return draft;
    };
    const draft = await read();
    if (draft.status === 'published') {
      await this.confirmPublishedWrite(task, handle, draft);
      return draft;
    }
    assertDraft(draft);
    const baselineKey = publishContentKey(handle);
    const saveBaseline = (snapshot: ReviewSnapshot) =>
      this.store.transaction(() => {
        this.store.setSetting(baselineKey, draftFingerprint(snapshot));
        // A verified full draft is the publication intent, including any
        // native removals made before the independent check.
        if (verifyFindings)
          this.store.setSetting(
            baselineKey + ':draft-ids',
            snapshot.comments.map(({ id }) => id),
          );
      });
    let preflightRefusal: unknown;
    const beforePublish = () => {
      if (checkpoint === undefined) return;
      try {
        this.assertFindingCheckpoint(task.id, checkpoint);
      } catch (error) {
        preflightRefusal = error;
        throw error;
      }
    };
    const send = async () => {
      beforePublish();
      await provider.publish(ref, handle, {
        ...this.reviewReadOptions(
          task,
          handle,
          {
            expectedDraftIds: [...this.expectedDraftNotes(task, handle, [draft]).keys()],
          },
          true,
          (previous, comments, missingId) => {
            try {
              observePrevious?.(previous, comments, missingId);
            } catch (error) {
              // The adapter is still reading the draft before sending any writes.
              preflightRefusal = error;
              throw error;
            }
          },
        ),
        beforePublish,
        onPublishPreflightFailure: (error) => {
          preflightRefusal = error;
        },
      });
      return null;
    };
    await this.outbox.perform(
      task.id,
      key,
      { review: handle.id },
      async () => {
        if (ref.provider === 'github') saveBaseline(draft);
        return send();
      },
      async () => {
        const current = await read();
        if (current.status === 'published') {
          this.verifyPublishedWrite(task, handle, current, true);
          return { found: true, value: null };
        }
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
          this.hasUnsettledDraftWrites(task, current, { publishing: true })
        )
          throw new AppError(
            'draft_changed',
            'The review changed before publication could be confirmed. Its contents have been preserved.',
          );
        // Submitting one review ID is a single native transition. Confirm its current state before repeating it.
        saveBaseline(current);
        return { found: true, value: await send() };
      },
      (error) =>
        (preflightRefusal !== undefined && error === preflightRefusal) ||
        (ref.provider === 'arcadia' &&
          error instanceof AppError &&
          error.code === 'feedback_unconfirmed'),
    );
    const published = await this.readCurrentReview(task);
    if (published.status === 'published') this.verifyPublishedWrite(task, handle, published, false);
    return published;
  }
}
