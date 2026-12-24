import { fromMarkdown } from 'mdast-util-from-markdown';
import { allRepositories } from '../modules/repositories/index.js';
import {
  AppError,
  type PRRef,
  type PullRequest,
  type ReviewHandle,
  type ReviewSnapshot,
  type ReviewComment,
  type Location,
  type Revision,
} from '../core/types.js';

export interface ReviewReadOptions {
  observeHeader?: (snapshot: ReviewSnapshot) => void;
  observeComments?: (comments: ReviewComment[], updatedAt?: Map<string, number>) => void;
  beforeCommentWrite?: (current: ReviewComment) => void;
  previousPublications?: readonly PublishedReviewRead[];
  publishedEvidence?: boolean;
  onPublicationConfirmed?: () => void;
  onPublishedFindings?: (comments: ReviewComment[], matchMarkers?: boolean | 'same-kind') => void;
  onPublishedList?: (comments: ReviewComment[], scope: 'all' | 'pr' | 'diff') => void;
  // Evidence for invalidating a prior read. It does not establish publication.
  onUnconfirmedFindings?: (findings: readonly { id: string; version: string }[]) => void;
  expectedDraftIds?: readonly string[];
  onDraftCreated?: (id: string) => void;
  knownCommentIds?: readonly string[];
}

export interface PublishedReviewRead {
  handle: ReviewHandle;
  options: ReviewReadOptions;
}

export interface ReviewPublishOptions extends ReviewReadOptions {
  beforePublish?: () => void;
  /** Report a failure known to precede every publication write. */
  onPublishPreflightFailure?: (error: unknown) => void;
}

export type PullRequestIdentity = Pick<
  PullRequest,
  | 'head'
  | 'branch'
  | 'targetBranch'
  | 'cloneUrl'
  | 'targetCloneUrl'
  | 'state'
  | 'draft'
  | 'mergeCommit'
>;

export interface ReviewProvider {
  getPR(
    ref: PRRef,
    /** Reports PR state and any established comparison before the remaining metadata is read. */
    observe?: (pr: PullRequestIdentity, revision?: Revision) => void,
  ): Promise<PullRequest>;
  reviewSteps?(
    ref: PRRef,
    pr: PullRequest,
    root: string,
    signal: AbortSignal,
  ): Promise<ReviewSteps | undefined>;
  targetAdvanced?(ref: PRRef, before: string, after: string): Promise<boolean>;
  prepareMerge?(ref: PRRef): Promise<(expectedHead: string) => Promise<string>>;
  findReview(
    ref: PRRef,
    marker: string,
    publications?: readonly PublishedReviewRead[],
  ): Promise<ReviewHandle | undefined>;
  createReview(
    ref: PRRef,
    revision: Revision,
    marker: string,
    confirmOwner?: (owner: string) => Promise<void>,
    publications?: readonly PublishedReviewRead[],
  ): Promise<ReviewHandle>;
  /** Creation with the same marker and revision atomically returns the same review. */
  readonly idempotentReviewCreation?: true;
  reviewAccount?(): Promise<string>;
  inspectReviewStart?(
    ref: PRRef,
    marker: string,
    owner: string,
    observeMatch?: (handle: ReviewHandle) => void,
    knownId?: string,
    observeCandidate?: (handle: ReviewHandle) => void,
  ): Promise<{
    match?: ReviewHandle;
    occupied: boolean;
  }>;
  postReview?(ref: PRRef, revision: Revision, marker: string, owner: string): Promise<ReviewHandle>;
  getReview(ref: PRRef, review: ReviewHandle, options?: ReviewReadOptions): Promise<ReviewSnapshot>;
  prepareDiscardSupersededDraft?(
    ref: PRRef,
    review: ReviewHandle,
    snapshot: ReviewSnapshot,
    options?: ReviewReadOptions,
  ): Promise<() => Promise<void>>;
  createComment(
    ref: PRRef,
    review: ReviewHandle,
    body: string,
    marker: string,
    location?: Location,
    options?: ReviewReadOptions,
  ): Promise<ReviewComment>;
  updateComment(
    ref: PRRef,
    review: ReviewHandle,
    id: string,
    body: string,
    current?: ReviewComment,
    options?: ReviewReadOptions,
  ): Promise<ReviewComment>;
  deleteComment(
    ref: PRRef,
    review: ReviewHandle,
    id: string,
    current?: ReviewComment,
    options?: ReviewReadOptions,
  ): Promise<void>;
  updateSummary(ref: PRRef, review: ReviewHandle, body: string): Promise<void>;
  publish(ref: PRRef, review: ReviewHandle, options?: ReviewPublishOptions): Promise<void>;
}
export const tag = (marker: string) => `<!-- ${marker} -->`;
export function findingMarker(marker: string, body: string | undefined) {
  if (!marker || !body?.includes(`<!-- ${marker}:comment:`)) return;
  const markerPattern = /^<!-- [^<>\s]+:comment:[a-zA-Z0-9_-]+ -->$/;
  let last: string | undefined;
  // Only top-level HTML comments carry identity. Markdown quotes and code can
  // contain copies of earlier findings, and later prose can follow our marker.
  for (const block of fromMarkdown(body).children) {
    for (const node of block.type === 'paragraph' ? block.children : [block]) {
      if (node.type !== 'html') continue;
      const value = node.value.trim();
      // An HTML block can include prose after its closing delimiter.
      const end = value.indexOf('-->');
      const comment = end < 0 ? '' : value.slice(0, end + 3);
      if (markerPattern.test(comment)) last = comment;
    }
  }
  if (last?.startsWith(`<!-- ${marker}:comment:`)) return last;
}
export function parsePR(url: string, provider?: string): PRRef {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new AppError('invalid_url', 'Enter a full GitHub PR or GitLab MR URL', 400);
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.search ||
    parsed.hash
  )
    throw new AppError(
      'invalid_url',
      'Use a clean HTTPS PR URL without credentials, port, query or fragment',
      400,
    );
  return allRepositories().parse(parsed, provider);
}

export interface ReviewSteps {
  head: string;
  workflow: string;
  runId: number;
  jobId: number;
  attempt: number;
  runner: string;
  container?: string;
  commands: string[];
  /** Seconds in command order, with null for a step without a usable measurement. */
  commandDurationsSeconds?: (number | null)[];
}

export function assertDraft(snapshot: ReviewSnapshot) {
  if (snapshot.status !== 'draft')
    throw new AppError(
      'review_not_draft',
      'This review is no longer a draft. Reconcile the task before making changes.',
    );
}
