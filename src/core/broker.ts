import { isDeepStrictEqual } from 'node:util';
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
import { redactCredentialPatterns, minimumRememberedSecretLength } from './security.js';
import {
  assertConsistentReview,
  assertReviewNotDismissed,
  reviewCommentDigest,
  reviewFindingDigest,
} from './review-evidence.js';
import { draftBlocksReview, sameOpenTarget, sameReviewTarget } from './pr-routing.js';
import { GitHubRetryError } from '../providers/github-quota.js';
import { findingVersion, readReviewDecisions, reviewDecisionQuery } from './review-decisions.js';
import { Outbox } from './outbox.js';
import {
  assertDraft,
  findingMarker,
  tag,
  type PullRequestIdentity,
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

interface ReviewWriteAdmission {
  pr?: PullRequest;
  revision?: Revision;
  owner?: string;
  invalidated: boolean;
  ownerEvidence: Set<string>;
  revisionEvidence: Revision[];
}

export class Broker {
  private draftWrites = new Map<string, DraftWriteBatch>();
  readonly outbox: Outbox;
  private draftReceiptVersions = new WeakMap<Job, number>();
  private overlappingDraftReads = new WeakMap<GitHubRetryError, { job: Job; version: number }>();
  private reviewWriteAdmissions = new Map<string, Set<ReviewWriteAdmission>>();
  private reviewPRReads = new Map<
    string,
    {
      pending: number;
      sequence: number;
      drafts: Map<string, number>;
    }
  >();
  constructor(
    private store: Store,
    private provider: (ref: PRRef) => ReviewProvider,
    private observeMerge?: (task: Task, pr: PullRequest) => Promise<void>,
    private hasObservedMerge?: (task: Task) => boolean,
  ) {
    this.outbox = new Outbox(store);
  }

  private reviewTargetKey(task: Task, pr: PullRequestIdentity) {
    const { host, repo, number } = prRef(task);
    return JSON.stringify([
      task.id,
      host,
      repo,
      number,
      pr.head,
      pr.branch,
      pr.targetBranch,
      pr.cloneUrl,
      pr.targetCloneUrl,
    ]);
  }

  private reviewReadinessKey(task: Task, pr: PullRequestIdentity) {
    return 'review.readiness:' + this.reviewTargetKey(task, pr);
  }

  private reviewWriteKey(task: Task) {
    const { host, repo, number } = prRef(task);
    return JSON.stringify([task.id, host, repo, number]);
  }

  private async withReviewWriteAdmission<T>(
    task: Task,
    revision: Revision | undefined,
    perform: (check: () => void, admission: ReviewWriteAdmission) => Promise<T>,
  ) {
    const admission: ReviewWriteAdmission = {
      pr: task.pr,
      revision,
      owner: task.review?.authorId ?? task.draftStart?.owner,
      invalidated: false,
      ownerEvidence: new Set(),
      revisionEvidence: [],
    };
    if (task.ref.provider !== 'github') return perform(() => {}, admission);
    const key = this.reviewWriteKey(task);
    const admissions = this.reviewWriteAdmissions.get(key) ?? new Set();
    this.reviewWriteAdmissions.set(key, admissions);
    admissions.add(admission);
    try {
      return await perform(() => {
        if (
          admission.invalidated ||
          (admission.owner && [...admission.ownerEvidence].some((id) => id !== admission.owner)) ||
          (admission.revision &&
            admission.revisionEvidence.some((value) => !sameRevision(value, admission.revision)))
        )
          throw new AppError('draft_changed', 'The PR or GitHub account changed before writing.');
      }, admission);
    } finally {
      admissions.delete(admission);
      if (!admissions.size) this.reviewWriteAdmissions.delete(key);
    }
  }

  private observeReviewPRIdentity(task: Task, pr: PullRequestIdentity, revision?: Revision) {
    for (const admission of this.reviewWriteAdmissions.get(this.reviewWriteKey(task)) ?? []) {
      if (revision && !admission.revision) admission.revisionEvidence.push(revision);
      if (
        pr.state !== 'open' ||
        this.draftBlocksReview(task, pr, admission.pr) ||
        (admission.pr && !sameReviewTarget(admission.pr, pr)) ||
        (admission.revision && admission.revision.head !== pr.head) ||
        (revision && admission.revision && !sameRevision(admission.revision, revision))
      )
        admission.invalidated = true;
    }
  }

  private reviewMergeKey(task: Task) {
    // A merge permanently closes this PR, even if a different head or target was merged.
    return 'review.merge:' + this.reviewWriteKey(task);
  }

  observedMerge(task: Task) {
    return task.ref.provider === 'github' && task.pr
      ? this.store.setting<PullRequestIdentity>(this.reviewMergeKey(task))
      : undefined;
  }

  private reviewMergeBasesKey(task: Task, pr: PullRequestIdentity) {
    return 'review.merge.bases:' + this.reviewTargetKey(task, pr);
  }

  private mergeBaseObservations(task: Task, pr: PullRequestIdentity) {
    const key = this.reviewMergeBasesKey(task, pr);
    return this.store.setting<{ base: string; mergeCommit?: string }[]>(key) ?? [];
  }

  observedMergeBases(task: Task, pr: PullRequestIdentity) {
    return [
      ...new Set(
        this.mergeBaseObservations(task, pr)
          .filter((entry) => !entry.mergeCommit || entry.mergeCommit === pr.mergeCommit)
          .map((entry) => entry.base),
      ),
    ];
  }

  async readReviewAccount(task: Task, provider = this.provider(prRef(task))) {
    const owner = await provider.reviewAccount?.();
    if (task.ref.provider === 'github' && owner !== undefined) {
      for (const admission of this.reviewWriteAdmissions.get(this.reviewWriteKey(task)) ?? []) {
        admission.ownerEvidence.add(owner);
      }
    }
    return owner;
  }

  private observeReviewReadiness(
    task: Task,
    key: string,
    pr: PullRequestIdentity,
    returnedToDraft: boolean,
    complete = false,
  ) {
    const status = returnedToDraft ? 'draft' : pr.draft ? 'draft' : 'ready';
    const previous = this.store.setting<'ready' | 'draft'>(key);
    // A raw ready response is evidence for detecting a later draft. Clearing a
    // write stop also requires the rest of the PR read to succeed.
    if (previous === 'draft' && status === 'ready' && !complete) return;
    const pinnedReady =
      task.pr?.state === 'open' &&
      task.pr.draft === false &&
      task.pr.head === pr.head &&
      sameReviewTarget(task.pr, pr);
    // Keep readiness evidence beyond the last status shown in task.pr.
    if (previous !== status && (previous || !pr.draft || pinnedReady))
      this.store.setSetting(key, status);
  }

  draftBlocksReview(
    task: Task,
    pr: PullRequestIdentity,
    previous: Pick<PullRequest, 'draft'> | undefined = task.pr,
  ) {
    return draftBlocksReview(
      previous,
      pr,
      task.ref.provider === 'github' &&
        this.store.setting(this.reviewReadinessKey(task, pr)) !== undefined,
    );
  }

  private assertReviewWritable(task: Task) {
    this.assertOpenReview(task);
    const pr = task.pr;
    if (
      task.ref.provider === 'github' &&
      pr &&
      this.store.setting(this.reviewReadinessKey(task, pr)) === 'draft'
    )
      throw new AppError(
        'draft_changed',
        'The PR returned to draft. Mark it ready for review before writing.',
      );
  }

  async readReviewPR(
    task: Task,
    provider = this.provider(prRef(task)),
    options?: { deferMerge: boolean },
  ) {
    const ref = prRef(task);
    if (ref.provider !== 'github') return provider.getPR(ref);
    const reads = this.reviewPRReads.get(task.id) ?? {
      pending: 0,
      sequence: 0,
      drafts: new Map<string, number>(),
    };
    this.reviewPRReads.set(task.id, reads);
    reads.pending++;
    const started = ++reads.sequence;
    const sawNewerDraft = (key: string) => (reads.drafts.get(key) ?? 0) > started;
    let observed = false;
    const observe = (pr: PullRequestIdentity, revision?: Revision) => {
      if (revision && pr.state !== 'merged') {
        this.observeReviewPRIdentity(task, pr, revision);
        return;
      }
      observed = true;
      if (pr.state === 'merged' && !pr.draft) {
        this.store.transaction(() => {
          const prior = this.observedMerge(task);
          if (
            !prior ||
            (!prior.mergeCommit &&
              pr.mergeCommit &&
              prior.head === pr.head &&
              sameReviewTarget(prior, pr))
          )
            this.store.setSetting(this.reviewMergeKey(task), pr);
          // Retain every base before CI can fail, including a newer base seen
          // while another read is still processing an older response.
          if (revision?.base) {
            const observations = this.mergeBaseObservations(task, pr);
            if (
              !observations.some(
                (entry) => entry.base === revision.base && entry.mergeCommit === pr.mergeCommit,
              )
            )
              this.store.setSetting(this.reviewMergeBasesKey(task, pr), [
                ...observations,
                { base: revision.base, mergeCommit: pr.mergeCommit },
              ]);
          }
        });
      }
      if (pr.state === 'open' && pr.draft !== undefined) {
        const key = this.reviewReadinessKey(task, pr);
        if (pr.draft) reads.drafts.set(key, ++reads.sequence);
        // Record the PR response even if reading CI or the target ref fails.
        this.observeReviewReadiness(task, key, pr, !pr.draft && sawNewerDraft(key));
      }
      this.observeReviewPRIdentity(task, pr);
    };
    try {
      const pr = await provider.getPR(ref, observe);
      if (!observed) observe(pr);
      this.observeReviewPRIdentity(task, pr, pr);
      if (pr.state === 'merged' && !options?.deferMerge) await this.observeMerge?.(task, pr);
      if (pr.state !== 'open' || pr.draft !== false) return pr;
      const key = this.reviewReadinessKey(task, pr);
      // A ready reply cannot undo a draft observation that arrived during
      // its request. A new read started after that observation can clear it.
      if (sawNewerDraft(key)) return { ...pr, draft: true };
      this.observeReviewReadiness(task, key, pr, false, true);
      return pr;
    } finally {
      if (--reads.pending === 0) this.reviewPRReads.delete(task.id);
    }
  }

  assertOpenReview(task: Task) {
    if (this.hasObservedMerge?.(task))
      throw new AppError(
        'draft_changed',
        'GitHub already reported a merge. Verify the merged revision before continuing.',
      );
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
    const review = await this.outbox.perform(
      task.id,
      marker,
      revision,
      () =>
        provider.createReview(
          prRef(task),
          revision,
          marker,
          undefined,
          this.previousPublications(task),
        ),
      async () => {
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
        if (existing) return { found: true, value: { ...existing, revision } };
        if (provider.idempotentReviewCreation)
          return { found: true, value: await provider.createReview(prRef(task), revision, marker) };
        return { found: false };
      },
      (error) =>
        task.ref.provider === 'arcadia' &&
        error instanceof AppError &&
        error.code === 'diff_unavailable',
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
        return (
          !removed.has(comment.id) &&
          (!known || reviewFindingDigest(known.comment) === reviewFindingDigest(comment))
        );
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
      : this.observeReview(task, handle, provider);
  }

  async readAttachedReview(
    task: Task,
    handle: ReviewHandle,
    previous?: ReviewSnapshot,
    provider = this.provider(prRef(task)),
  ) {
    if (!this.hasReviewObservation(task, handle)) return this.observeReview(task, handle, provider);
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
    if ((await this.readReviewAccount(task, provider)) !== handle.authorId)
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
    options: ReviewReadOptions = {},
    concurrentRead?: {
      retry?: () => boolean;
      failed: (error: GitHubRetryError) => void;
    },
  ): Promise<ReviewSnapshot> {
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
    const snapshot = await provider.getReview(ref, handle, {
      ...options,
      observeHeader: (header) => {
        recordHeader(header);
        headerObserved = true;
        options.observeHeader?.(header);
      },
      observeComments: (comments, updatedAt) => {
        recordComments(comments, updatedAt);
        options.observeComments?.(comments, updatedAt);
      },
    });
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
          (snapshot.status === 'draft' && snapshot.comments.some(({ id }) => removed.has(id))) ||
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
        // SQLite omits undefined optional fields, including a single line's startLine.
        isDeepStrictEqual(current?.snapshot, JSON.parse(JSON.stringify(snapshot))) &&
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
    if (observation.error) {
      // The current run may have changed the draft between reading its header
      // and its comments. Reconcile only the read against the same journal.
      if (snapshot.status === 'draft' && concurrentRead) {
        if (concurrentRead.retry?.())
          return this.readReviewObservation(
            task,
            handle,
            previous,
            provider,
            replaySummary,
            receiptOnly,
            options,
            { failed: concurrentRead.failed },
          );
        concurrentRead.failed(observation.error);
      }
      if (options.publishedEvidence && snapshot.status === 'published')
        throw new AppError(
          'feedback_unconfirmed',
          'The native review omitted or returned conflicting versions of known published findings.',
        );
      throw observation.error;
    }
    return observation.snapshot;
  }

  async resolveGitHubDraft(
    task: Task,
    provider: ReviewProvider,
    beforeWrite?: (owner: string) => Promise<void>,
  ) {
    return this.withReviewWriteAdmission(task, task.draftStart!.revision, (check, admission) =>
      this.resolveDraft(task, provider, check, admission, beforeWrite),
    );
  }

  private async resolveDraft(
    task: Task,
    provider: ReviewProvider,
    check: () => void,
    admission: ReviewWriteAdmission,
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
        task.snapshot = await this.observeReview(task, handle, provider);
        return handle;
      }
      return this.ensureReview(task);
    }

    const owner = (await this.readReviewAccount(task, provider))!;
    admission.owner = owner;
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
      () => {
        if (match) return Promise.resolve({ ...match, revision });
        this.assertReviewWritable(task);
        check();
        return provider.postReview!(ref, revision, marker, owner);
      },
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
          'draft_changed',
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
  canReconcileDraftReads(job: Job, errors: GitHubRetryError[]) {
    const version = this.draftReceiptVersions.get(job) ?? 0;
    return (
      !!job.checkedDraft &&
      errors.every((error) => {
        const read = this.overlappingDraftReads.get(error);
        return read?.job === job && read.version < version;
      })
    );
  }

  async reconcileDraftReads(job: Job) {
    // An internal reread cannot credit the reviewer with unseen owner edits.
    const snapshot = (await this.call(job, 'read_review', {}, undefined, true)) as ReviewSnapshot;
    const task = this.store.getTask(job.taskId);
    return (
      !!task.review &&
      task.generation === job.generation &&
      this.matchesCheckedDraft(task, job, snapshot) &&
      !this.hasUnsettledDraftWrites(task, snapshot)
    );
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
    reconcileOnly = false,
  ): Promise<unknown> {
    const task = this.store.getTask(job.taskId);
    if (!['set_summary', 'add_comment', 'edit_comment', 'remove_comment'].includes(tool))
      return this.callReviewTool(task, job, tool, input, callId, reconcileOnly, () => {});
    return this.withReviewWriteAdmission(task, task.revision, (check) =>
      this.callReviewTool(task, job, tool, input, callId, reconcileOnly, check),
    );
  }

  private async callReviewTool(
    task: Task,
    job: Job,
    tool: string,
    input: unknown,
    callId: string,
    reconcileOnly: boolean,
    check: () => void,
  ): Promise<unknown> {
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
    const original =
      ref.provider === 'github' &&
      handle?.authorId &&
      (task.reviewAdmission === handle.id ||
        (task.conflictFeedbackReview?.id === handle.id && !!provider.reviewAccount) ||
        ciSource?.id === handle.id ||
        this.hasReviewObservation(task, handle));
    if (readOnly && job.role === 'author' && !original) {
      const { snapshot } = await this.readAuthorReview(task);
      if (snapshot.status !== 'published')
        throw new AppError('draft_private', 'Draft feedback has not been published', 403);
      return snapshot;
    }
    if (!handle) throw new AppError('review_missing', 'No native review is attached to this task');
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
    const draftReceiptVersion = () => this.draftReceiptVersions.get(job) ?? 0;
    const noteDraftReceipt = (newlyConfirmed: boolean) => {
      if (newlyConfirmed) this.draftReceiptVersions.set(job, draftReceiptVersion() + 1);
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
      const reconciliation = reconcileOnly ? job.reconcileDraftReads : undefined;
      if (
        !sameReviewTarget(task.pr, pr) ||
        !sameRevision(task.revision, pr) ||
        (reconciliation &&
          (!sameReviewTarget(reconciliation, pr) ||
            !sameRevision(reconciliation, pr) ||
            this.draftBlocksReview(task, pr, reconciliation))) ||
        pr.state !== 'open' ||
        this.draftBlocksReview(task, pr) ||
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
      const readOriginal = () => {
        const version = draftReceiptVersion();
        return this.readReviewObservation(
          task,
          handle,
          this.attachedSnapshot(task, handle),
          provider,
          replaySummary,
          legacySummaryReceipt,
          undefined,
          readOnly && job.role === 'reviewer' && !reconcileOnly
            ? {
                retry: () => runIsCurrent() && draftReceiptVersion() !== version,
                failed: (error) => this.overlappingDraftReads.set(error, { job, version }),
              }
            : undefined,
        );
      };
      const confirmTarget = async () => {
        const latest = await this.readReviewPR(task, provider);
        await this.confirmReviewAccount(task, handle);
        if (
          !sameReviewTarget(pr, latest) ||
          !sameRevision(pr, latest) ||
          latest.state !== 'open' ||
          this.draftBlocksReview(task, latest, pr) ||
          !runIsCurrent()
        )
          throw new AppError(
            'draft_changed',
            'The original GitHub review no longer applies to this task.',
          );
      };
      const readAndConfirmTarget = async () => {
        const draft = await readOriginal();
        assertReviewNotDismissed(draft);
        await confirmTarget();
        return draft;
      };
      const version = draftReceiptVersion();
      snapshot = await readAndConfirmTarget();
      if (
        readOnly &&
        snapshot.status === 'draft' &&
        draftReceiptVersion() !== version &&
        !isDeepStrictEqual(
          job.checkedDraft?.comments,
          this.checkedDraft(handle, snapshot)?.comments,
        )
      ) {
        // A comment receipt can also arrive after the complete GET while we
        // are checking the PR. Do not replace the proven list with that older view.
        snapshot = await readAndConfirmTarget();
        this.assertCurrentDraftObservation(task, handle, snapshot);
      }
      if (writesDraft) {
        // The owner could edit or publish while the final PR read was pending.
        // Recheck the draft before starting an outbox operation.
        snapshot = await readOriginal();
        if (!runIsCurrent() || snapshot.status !== 'draft')
          throw new AppError('draft_changed', 'The original GitHub review changed before editing.');
      }
    } else {
      snapshot = await this.observeReview(task, handle, provider);
      if (!readOnly) {
        const current = await this.readReviewPR(task, provider);
        if (
          !sameOpenTarget(task.pr, current) ||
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
      if (reconcileOnly) return snapshot;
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
          witnessed && {
            commentDigest: reviewFindingDigest(witnessed),
            commentVersion: findingVersion(witnessed),
          }),
      });
    }
    const assertMayEdit = () => {
      this.assertReviewWritable(task);
      check();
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
        () => {
          assertMayEdit();
          return provider.createComment(prRef(task), handle, data.body, marker, location, {
            ...this.reviewReadOptions(task, handle),
            onDraftCreated: (id) =>
              this.store.event(task.id, 'review.draft_comment_created', { marker, id }, job.id),
          });
        },
        async () => {
          const found = (await refresh()).comments.find((c) => c.body.includes(tag(marker)));
          return found ? { found: true, value: found } : { found: false };
        },
        refusedCommentWrite,
        original
          ? (added, newlyConfirmed) => {
              noteDraftReceipt(newlyConfirmed);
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
      return this.observeDraftWrite(
        task,
        key,
        data.id,
        refresh,
        () =>
          this.outbox.perform<ReviewComment>(
            task.id,
            key,
            data,
            async () => {
              if (old.body === next) return old;
              assertMayEdit();
              return provider.updateComment(prRef(task), handle, data.id, next, old, {
                ...this.reviewReadOptions(task, handle),
                beforeCommentWrite: original ? beforeCommentWrite(old) : undefined,
              });
            },
            async () => {
              const found = (original ? snapshot : await refresh()).comments.find(
                (c) => c.id === data.id && c.body === next,
              );
              return found ? { found: true, value: found } : { found: false };
            },
            refusedCommentWrite,
            original
              ? (updated, newlyConfirmed) => {
                  noteDraftReceipt(newlyConfirmed && (old.body !== next || replay));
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
          ),
        (draft, result) => draft.comments.some((c) => c.id === data.id && c.body === result.body),
      );
    }
    if (tool === 'remove_comment') {
      const data = schemas.remove_comment.parse(input);
      const old = snapshot.comments.find((c) => c.id === data.id);
      if (!old)
        throw new AppError('comment_not_owned', 'Comment is not part of this draft review', 404);
      requireCurrentComment(old);
      requireSeenComment(old);
      await this.observeDraftWrite(
        task,
        key,
        data.id,
        refresh,
        async () => {
          await this.outbox.perform(
            task.id,
            key,
            data,
            async () => {
              assertMayEdit();
              await provider.deleteComment(prRef(task), handle, data.id, old, {
                ...this.reviewReadOptions(task, handle),
                beforeCommentWrite: original ? beforeCommentWrite(old) : undefined,
              });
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
            original ? (_, newlyConfirmed) => noteDraftReceipt(newlyConfirmed) : undefined,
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
              observed.snapshot.comments = observed.snapshot.comments.filter(
                (c) => c.id !== data.id,
              );
              this.store.setSetting(observationKey, { ...observed, version: observed.version + 1 });
            }
            const current = this.store.getTask(task.id);
            if (
              observed &&
              current.review?.id === handle.id &&
              current.snapshot?.status === 'draft'
            ) {
              current.snapshot.comments = current.snapshot.comments.filter((c) => c.id !== data.id);
              this.store.saveTask(current);
            }
          });
          this.store.decision(task, {
            commentId: data.id,
            outcome: data.outcome,
            reason: data.reason,
          });
        },
        (draft) => !draft.comments.some((comment) => comment.id === data.id),
      );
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
            assertMayEdit();
            await provider.updateSummary(prRef(task), handle, data.body);
            return null;
          },
          async () => {
            const s = original ? snapshot : await refresh();
            return s.body === next ? { found: true, value: null } : { found: false };
          },
          refusedCommentWrite,
          original
            ? (_, newlyConfirmed) => {
                noteDraftReceipt(newlyConfirmed);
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
        ),
      (draft) => draft.body === next,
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
  matchesPublishedDraft(handle: ReviewHandle, snapshot?: ReviewSnapshot) {
    if (!snapshot || !sameRevision(snapshot.revision, handle.revision)) return false;
    return this.store.setting<string>(publishContentKey(handle)) === draftFingerprint(snapshot);
  }

  async reconcilePublicationAfterMerge(task: Task, observed?: ReviewSnapshot) {
    const handle = task.review;
    if (!handle || !this.hasReviewObservation(task, handle)) return;
    const key = handle.marker + ':publish';
    if (!this.pendingPublication(task, key)) return;
    const snapshot = observed ?? (await this.readAttachedReview(task, handle, task.snapshot));
    if (snapshot.status === 'published' && this.matchesPublishedDraft(handle, snapshot))
      await this.confirmPublishedWrite(task, handle, snapshot);
  }

  private pendingPublication(task: Task, key: string) {
    return this.store.db
      .prepare("SELECT 1 FROM operations WHERE id=? AND task_id=? AND status='pending'")
      .get(key, task.id);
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
    const pending = !!this.pendingPublication(task, key);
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

  private attachedSnapshot(task: Task, handle: ReviewHandle) {
    if (task.review?.id === handle.id) return task.snapshot;
    if (task.feedbackReview?.id === handle.id) return task.feedback;
  }

  async observeReview(
    task: Task,
    handle: ReviewHandle,
    provider = this.provider(prRef(task)),
    options: ReviewReadOptions = {},
    observePrevious?: PublishedFindingObserver,
  ) {
    const trackVersions = this.trackPublishedVersions(task, handle);
    const readOptions = this.reviewReadOptions(
      task,
      handle,
      options,
      true,
      observePrevious,
      trackVersions,
    );
    const snapshot = this.hasReviewObservation(task, handle)
      ? await this.readReviewObservation(
          task,
          handle,
          this.attachedSnapshot(task, handle),
          provider,
          undefined,
          false,
          readOptions,
        )
      : await provider.getReview(prRef(task), handle, readOptions);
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
      if (handle && this.hasReviewObservation(task, handle))
        await this.confirmReviewAccount(task, handle);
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
    return this.withReviewWriteAdmission(task, undefined, (check, admission) =>
      this.publishReview(task, check, admission, verifyFindings, observePrevious, checkpoint),
    );
  }

  private async publishReview(
    task: Task,
    check: () => void,
    admission: ReviewWriteAdmission,
    verifyFindings?: (pr: PullRequest, snapshot: ReviewSnapshot) => Promise<void>,
    observePrevious?: PublishedFindingObserver,
    checkpoint?: number,
  ): Promise<ReviewSnapshot> {
    const provider = this.provider(prRef(task));
    if (!task.review) throw new AppError('review_missing', 'No review to publish');
    const ref = prRef(task),
      handle = task.review;
    const original = this.hasReviewObservation(task, handle);
    const key = handle.marker + ':publish';
    const reviewed = task.reviewedDraft ?? task.snapshot;
    const assertMayPublish = (draft: ReviewSnapshot) => {
      this.assertReviewWritable(task);
      check();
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
        (original && (!sameReviewTarget(task.pr, pr) || this.draftBlocksReview(task, pr))) ||
        pr.head !== handle.revision.head ||
        (!verifyFindings && !sameRevision(pr, handle.revision))
      )
        throw new AppError(
          'stale_revision',
          'PR revision changed. This review cannot release feedback for the new revision.',
        );
      admission.revision ??= pr;
      if (original) await this.confirmReviewAccount(task, handle, provider);
      let draft = original
        ? await this.readAttachedReview(task, handle, task.snapshot, provider)
        : await this.readCurrentReview(
            task,
            [],
            provider,
            observePrevious,
            false,
            ref.provider === 'github' && !!verifyFindings,
          );
      if (verifyFindings) await verifyFindings(pr, draft);
      if (original) {
        const fresh = await this.readReviewPR(task, provider);
        await this.confirmReviewAccount(task, handle);
        if (
          !sameOpenTarget(pr, fresh) ||
          !sameReviewTarget(pr, fresh) ||
          !sameRevision(pr, fresh) ||
          this.draftBlocksReview(task, fresh, pr) ||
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
    const beforePublish = (snapshot: ReviewSnapshot) => {
      try {
        assertMayPublish(snapshot);
        if (checkpoint !== undefined) this.assertFindingCheckpoint(task.id, checkpoint);
      } catch (error) {
        preflightRefusal = error;
        throw error;
      }
    };
    const send = async (snapshot: ReviewSnapshot) => {
      beforePublish(snapshot);
      await provider.publish(ref, handle, {
        ...this.reviewReadOptions(
          task,
          handle,
          {
            expectedDraftIds: [...this.expectedDraftNotes(task, handle, [snapshot]).keys()],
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
        beforePublish: () => beforePublish(snapshot),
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
        return send(draft);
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
        return { found: true, value: await send(current) };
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
