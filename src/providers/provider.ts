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
  publishedEvidence?: boolean;
  publicationConfirmed?: boolean;
  onPublicationConfirmed?: () => void;
  onPublishedFindings?: (comments: ReviewComment[], matchMarkers?: boolean | 'same-kind') => void;
  knownCommentIds?: readonly string[];
}

export interface PublishedReviewRead {
  handle: ReviewHandle;
  options: ReviewReadOptions;
}

export interface ReviewProvider {
  getPR(ref: PRRef): Promise<PullRequest>;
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
  getReview(ref: PRRef, review: ReviewHandle, options?: ReviewReadOptions): Promise<ReviewSnapshot>;
  discardSupersededDraft?(
    ref: PRRef,
    review: ReviewHandle,
    snapshot: ReviewSnapshot,
    options?: ReviewReadOptions,
  ): Promise<void>;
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
  publish(ref: PRRef, review: ReviewHandle, options?: ReviewReadOptions): Promise<void>;
}
export const tag = (marker: string) => `<!-- ${marker} -->`;
export function findingMarker(marker: string, body: string | undefined) {
  const footer = body?.trimEnd().match(/<!-- [^<>\s]+:comment:[a-zA-Z0-9_-]+ -->$/)?.[0];
  return marker && footer?.startsWith(`<!-- ${marker}:comment:`) ? footer : undefined;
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

export function assertDraft(snapshot: ReviewSnapshot) {
  if (snapshot.status !== 'draft')
    throw new AppError(
      'review_not_draft',
      'This review is no longer a draft. Reconcile the task before making changes.',
    );
}
