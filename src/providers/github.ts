import { GitHubQuota, GitHubRetryError } from './github-quota.js';
import { githubReviewSteps } from './github-review-steps.js';
import type { Store } from '../core/store.js';
import type {
  PRRef,
  PullRequest,
  ReviewHandle,
  Revision,
  ReviewSnapshot,
  ReviewComment,
  Location,
} from '../core/types.js';
import { AppError } from '../core/types.js';
import { findingVersion } from '../core/review-decisions.js';
import {
  type PullRequestIdentity,
  type ReviewReadOptions,
  type ReviewPublishOptions,
  type ReviewProvider,
  tag,
} from './provider.js';
import { ProviderHttp, type Fetch } from './http.js';

function githubPullRequestUrl(ref: PRRef, value: string | undefined) {
  if (ref.provider !== 'github' || !value) return;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return;
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.host.toLowerCase() !== ref.host.toLowerCase() ||
    url.pathname.toLowerCase() !== `/${ref.repo.toLowerCase()}/pull/${ref.number}`
  )
    return;
  return url;
}

export function githubReviewIdFromUrl(ref: PRRef, value: string | undefined) {
  const url = githubPullRequestUrl(ref, value);
  return url && /^#pullrequestreview-([1-9][0-9]*)$/.exec(url.hash)?.[1];
}

export function githubFindingLinkMatches(ref: PRRef, value: string, id: string) {
  const url = githubPullRequestUrl(ref, value);
  return !!url && /^\d+$/.test(id) && (!url.hash || url.hash === `#discussion_r${id}`);
}

type GHReview = {
  id: number;
  node_id: string;
  body: string;
  state: string;
  commit_id: string;
  html_url: string;
  user: { id: number };
  submitted_at?: string;
};
type GHComment = {
  id: number;
  node_id?: string;
  body: string;
  html_url: string;
  path?: string;
  line?: number;
  original_line?: number;
  start_line?: number | null;
  original_start_line?: number | null;
  updated_at?: string;
  side?: 'LEFT' | 'RIGHT';
  user?: { login: string };
};
const path = (ref: PRRef) => `/repos/${ref.repo}/pulls/${ref.number}`;
const comment = (c: GHComment): ReviewComment => ({
  id: String(c.id),
  nodeId: c.node_id,
  body: c.body,
  url: c.html_url,
  author: c.user?.login,
  ...(c.path && (c.line || c.original_line)
    ? {
        location: {
          path: c.path,
          line: c.line ?? c.original_line!,
          startLine: (c.line ? c.start_line : c.original_start_line) ?? undefined,
          side: c.side ?? 'RIGHT',
        },
      }
    : {}),
});
function matchesReview(review: ReviewHandle, value: GHReview) {
  return (
    String(value.id) === review.id &&
    value.commit_id === review.revision.head &&
    (!review.authorId || String(value.user.id) === review.authorId)
  );
}

function reviewReadUnavailable(error: unknown) {
  return error instanceof AppError && error.code === 'provider_404';
}

export class GitHubProvider implements ReviewProvider {
  readonly http: ProviderHttp;
  constructor(host: string, token: string, fetcher?: Fetch, store?: Store) {
    this.http = new ProviderHttp(
      host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`,
      {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'daddyloop/0.1',
      },
      fetcher,
      store ? new GitHubQuota(store, host) : undefined,
    );
  }
  reviewSteps(ref: PRRef, pr: PullRequest, root: string, signal: AbortSignal) {
    return githubReviewSteps(this.http, ref, pr, root, signal);
  }
  async getPR(
    ref: PRRef,
    observe?: (pr: PullRequestIdentity, revision?: Revision) => void,
  ): Promise<PullRequest> {
    const pr = await this.http.request<{
      title: string;
      body: string;
      head: { sha: string; ref: string; repo: { clone_url: string } | null };
      base: { sha: string; ref: string; repo?: { clone_url: string } };
      state: string;
      merged: boolean;
      draft: boolean;
      mergeable: boolean | null;
      mergeable_state?: string;
      merge_commit_sha?: string;
    }>('GET', path(ref));
    const identity: PullRequestIdentity = {
      head: pr.head.sha,
      branch: pr.head.ref,
      targetBranch: pr.base.ref,
      cloneUrl: pr.head.repo?.clone_url ?? '',
      targetCloneUrl: pr.base.repo?.clone_url,
      state: pr.merged ? 'merged' : pr.state === 'open' ? 'open' : 'closed',
      draft: pr.draft,
      mergeCommit: pr.merged ? pr.merge_commit_sha : undefined,
    };
    observe?.(
      identity,
      pr.merged ? { head: identity.head, base: pr.base.sha, start: pr.base.sha } : undefined,
    );
    const [status, checks, base] = await Promise.all([
      this.http.request<{
        statuses: { context: string; state: string; target_url?: string }[];
      }>('GET', `/repos/${ref.repo}/commits/${pr.head.sha}/status?per_page=100`),
      this.getChecks(ref, pr.head.sha),
      pr.state === 'open' && !pr.merged
        ? this.targetHead(ref, pr.base.ref).then((base) => {
            observe?.(identity, { head: identity.head, base, start: base });
            return base;
          })
        : pr.base.sha,
    ]);
    // The combined status endpoint only exposes one page of contexts. Read all statuses
    // and keep the latest status per context, including reruns of previously failed jobs.
    const statuses =
      status.statuses.length < 100
        ? status.statuses
        : await this.http.pages<{
            context: string;
            state: string;
            target_url?: string;
          }>(`/repos/${ref.repo}/commits/${pr.head.sha}/statuses`);
    const latest = new Map<string, { name: string; status: string; url?: string }>();
    for (const item of statuses)
      if (!latest.has(`status:${item.context}`))
        latest.set(`status:${item.context}`, {
          name: item.context,
          status: item.state,
          url: item.target_url,
        });
    for (const item of checks) {
      const key = `check:${item.check_suite?.id ?? ''}:${item.name}`;
      if (!latest.has(key))
        latest.set(key, {
          name: item.name,
          status: item.status === 'completed' ? (item.conclusion ?? 'failure') : 'pending',
          url: item.html_url,
        });
    }
    const details = [...latest.values()];
    const passing = new Set(['success', 'neutral', 'skipped']);
    const pending = new Set(['pending', 'queued', 'in_progress', 'waiting', 'requested']);
    return {
      ...identity,
      mergeable: pr.mergeable == null ? null : pr.mergeable && pr.mergeable_state === 'clean',
      mergeConflict: pr.mergeable === false && pr.mergeable_state === 'dirty',
      base,
      start: base,
      title: pr.title,
      body: pr.body ?? '',
      checkDetails: details,
      checks: !details.length
        ? 'missing'
        : details.some((c) => !passing.has(c.status) && !pending.has(c.status))
          ? 'failing'
          : details.some((c) => pending.has(c.status))
            ? 'pending'
            : 'passing',
    };
  }
  private async targetHead(ref: PRRef, branch: string) {
    // pulls/{number}.base.sha can remain at the PR creation commit after the branch advances.
    const name = branch.split('/').map(encodeURIComponent).join('/');
    const value = await this.http.request<{ ref: string; object: { type: string; sha: string } }>(
      'GET',
      `/repos/${ref.repo}/git/ref/heads/${name}`,
    );
    if (
      value.ref !== 'refs/heads/' + branch ||
      value.object?.type !== 'commit' ||
      !/^[a-f0-9]{40,64}$/.test(value.object.sha)
    )
      throw new AppError('invalid_target_ref', 'GitHub did not confirm the target branch commit');
    return value.object.sha;
  }
  async targetAdvanced(ref: PRRef, before: string, after: string) {
    if (![before, after].every((sha) => /^[a-f0-9]{40,64}$/.test(sha))) return false;
    const comparison = await this.http.request<{
      status: string;
      merge_base_commit: { sha: string };
    }>('GET', `/repos/${ref.repo}/compare/${before}...${after}?per_page=1`);
    return comparison.status === 'ahead' && comparison.merge_base_commit?.sha === before;
  }
  async prepareMerge(ref: PRRef) {
    const repo = await this.http.request<{
      allow_squash_merge: boolean;
      allow_merge_commit: boolean;
      allow_rebase_merge: boolean;
    }>('GET', `/repos/${ref.repo}`);
    const method = repo.allow_squash_merge
      ? 'squash'
      : repo.allow_merge_commit
        ? 'merge'
        : repo.allow_rebase_merge
          ? 'rebase'
          : undefined;
    if (!method)
      throw new AppError(
        'merge_method_missing',
        'No merge method is available for this repository',
      );
    return async (expectedHead: string) => {
      let result: { merged: boolean; sha: string };
      try {
        result = await this.http.request<typeof result>('PUT', `${path(ref)}/merge`, {
          sha: expectedHead,
          merge_method: method,
        });
      } catch (error) {
        if (error instanceof GitHubRetryError) throw error;
        if (error instanceof AppError)
          throw new AppError(
            error.code,
            'GitHub did not confirm the merge request',
            error.statusCode,
          );
        throw error;
      }
      if (!result.merged || !result.sha)
        throw new AppError('merge_unconfirmed', 'GitHub has not confirmed the merge');
      return result.sha;
    };
  }
  private async getChecks(ref: PRRef, head: string) {
    const result: {
      check_suite?: { id: number };
      name: string;
      status: string;
      conclusion: string | null;
      html_url?: string;
    }[] = [];
    for (let page = 1; page <= 100; page++) {
      const value = await this.http.request<{
        total_count: number;
        check_runs: typeof result;
      }>(
        'GET',
        `/repos/${ref.repo}/commits/${head}/check-runs?filter=latest&per_page=100&page=${page}`,
      );
      result.push(...value.check_runs);
      if (value.check_runs.length < 100) return result;
    }
    throw new AppError('pagination_limit', 'Too many check runs', 502);
  }
  private async ownReviews(ref: PRRef) {
    const [list, user] = await Promise.all([
      this.http.pages<GHReview>(`${path(ref)}/reviews`),
      this.http.request<{ id: number }>('GET', '/user'),
    ]);
    return { owner: user.id, reviews: list.filter((r) => r.user.id === user.id) };
  }
  async findReview(ref: PRRef, marker: string) {
    const { reviews } = await this.ownReviews(ref);
    const review = reviews.find((r) => (r.body ?? '').trimEnd().endsWith(tag(marker)));
    return review ? this.handle(review, marker) : undefined;
  }
  private handle(review: GHReview, marker: string, revision?: Revision): ReviewHandle {
    return {
      id: String(review.id),
      nodeId: review.node_id,
      marker,
      revision: revision ?? { head: review.commit_id, base: '', start: '' },
      authorId: String(review.user.id),
    };
  }
  async reviewAccount() {
    const user = await this.http.request<{ id: number }>('GET', '/user');
    if (!Number.isSafeInteger(user?.id) || user.id <= 0)
      throw new AppError('provider_shape', 'GitHub did not confirm the current account ID', 502);
    return String(user.id);
  }
  async inspectReviewStart(
    ref: PRRef,
    marker: string,
    owner: string,
    observeMatch?: (handle: ReviewHandle) => void,
    knownId?: string,
    observeCandidate?: (handle: ReviewHandle) => void,
  ) {
    let match: ReviewHandle | undefined;
    let occupied = false;
    const observed = (review: GHReview): ReviewHandle => {
      const observedState =
        review.state === 'PENDING'
          ? undefined
          : review.state === 'DISMISSED'
            ? 'dismissed'
            : 'published';
      return { ...this.handle(review, marker), observedState, observedBody: review.body };
    };
    await this.http.pages<GHReview>(`${path(ref)}/reviews`, (page) => {
      for (const review of page) {
        if (String(review.user?.id) !== owner) continue;
        occupied ||= review.state === 'PENDING';
        const id = String(review.id);
        if (id !== (knownId ?? match?.id) && !(review.body ?? '').trimEnd().endsWith(tag(marker))) {
          observeCandidate?.(observed(review));
          continue;
        }
        if (match && match.id !== id)
          throw new AppError(
            'draft_changed',
            'Multiple GitHub reviews carry the same draft marker.',
          );
        match = observed(review);
        observeMatch?.(match);
      }
    });
    return { match, occupied };
  }
  async createReview(
    ref: PRRef,
    revision: Revision,
    marker: string,
    confirmOwner?: (owner: string) => Promise<void>,
  ) {
    const owner = await this.reviewAccount().catch((error: unknown) => {
      if (error instanceof GitHubRetryError) throw error.beforeWrite();
      throw error;
    });
    const { match, occupied } = await this.inspectReviewStart(ref, marker, owner);
    await confirmOwner?.(owner);
    if (match) {
      const snapshot = await this.getReview(ref, match);
      if (
        snapshot.status !== 'draft' ||
        snapshot.revision.head !== revision.head ||
        snapshot.authorId !== owner ||
        snapshot.body !== `Review in progress.\n\n${tag(marker)}` ||
        snapshot.comments.length
      )
        throw new AppError(
          'draft_changed',
          'The marked review changed. Its contents were preserved.',
        );
      return { ...match, revision };
    }
    if (occupied)
      throw new AppError(
        'draft_occupied',
        'A different pending GitHub review occupies this account.',
      );
    return this.postReview(ref, revision, marker, owner);
  }
  async postReview(ref: PRRef, revision: Revision, marker: string, owner: string) {
    // This POST creates only a draft. GitHub enforces one pending review per account and PR.
    let review: GHReview;
    try {
      review = await this.http.request<GHReview>('POST', `${path(ref)}/reviews`, {
        commit_id: revision.head,
        body: `Review in progress.\n\n${tag(marker)}`,
      });
    } catch (error) {
      if (
        error instanceof AppError &&
        error.code === 'provider_422' &&
        /one pending review/i.test(error.message)
      )
        throw new AppError(
          'draft_creation_race',
          'GitHub has a pending review that is not visible in the review list yet.',
        );
      throw error;
    }
    if (
      String(review?.user?.id) !== owner ||
      !review?.id ||
      review.state !== 'PENDING' ||
      review.commit_id !== revision.head ||
      !(review.body ?? '').trimEnd().endsWith(tag(marker))
    )
      throw new AppError('draft_create_unconfirmed', 'GitHub did not confirm the requested draft.');
    return this.handle(review, marker, revision);
  }
  async getReview(
    ref: PRRef,
    review: ReviewHandle,
    options?: ReviewReadOptions,
  ): Promise<ReviewSnapshot> {
    try {
      const { observeHeader, observeComments } = options ?? {};
      const url = `${path(ref)}/reviews/${review.id}`;
      const tracked = !!(observeHeader || observeComments);
      const details = tracked ? undefined : await this.reviewDetails(ref, review, options);
      const value = details?.[0] ?? (await this.http.request<GHReview>('GET', url));
      if (!value || String(value.id) !== review.id)
        throw new AppError('provider_shape', 'GitHub returned an unexpected review ID', 502);
      if (!tracked && !matchesReview(review, value))
        return {
          status: 'partial',
          body: '',
          comments: [],
          url: ref.url,
          revision: { ...review.revision, head: value.commit_id },
        };
      const header: ReviewSnapshot = {
        status:
          value.state === 'PENDING'
            ? 'draft'
            : value.state === 'DISMISSED'
              ? 'missing'
              : 'published',
        ...(value.state === 'DISMISSED' ? { dismissed: true as const } : {}),
        body: value.body ?? '',
        authorId: String(value.user.id),
        comments: [],
        url: value.html_url ?? ref.url,
        revision: { ...review.revision, head: value.commit_id },
      };
      observeHeader?.(header);
      const matches = matchesReview(review, value);
      const published = matches && header.status === 'published';
      if (tracked && published) options?.onPublicationConfirmed?.();
      const comments =
        details?.[1] ??
        (await this.http.pages<GHComment>(url + '/comments', (page) => {
          const findings = page.map(comment);
          observeComments?.(
            findings,
            new Map(
              page.flatMap((item) => {
                const time = Date.parse(item.updated_at ?? '');
                return Number.isFinite(time) ? [[String(item.id), time] as const] : [];
              }),
            ),
          );
          if (published) options?.onPublishedFindings?.(findings);
          else if (matches && review.authorId && value.state === 'PENDING')
            options?.onUnconfirmedFindings?.(
              findings.map((item) => ({ id: item.id, version: findingVersion(item) })),
            );
        }));
      const findings = comments.map(comment);
      if (tracked && published) {
        options?.onPublishedList?.(findings, 'all');
      }
      return { ...header, comments: findings };
    } catch (error) {
      if (reviewReadUnavailable(error))
        return {
          status: 'partial',
          readUnavailable: true,
          body: '',
          comments: [],
          url: ref.url,
          revision: review.revision,
        };
      throw error;
    }
  }
  private async reviewDetails(ref: PRRef, review: ReviewHandle, options?: ReviewReadOptions) {
    const url = `${path(ref)}/reviews/${review.id}`;
    const isPublished = (value: GHReview) =>
      matchesReview(review, value) && value.state !== 'PENDING' && value.state !== 'DISMISSED';
    const earlyFindings: ReviewComment[][] = [];
    const observeUnconfirmed = (comments: ReviewComment[]) => {
      options?.onUnconfirmedFindings?.(
        comments.map((item) => ({ id: item.id, version: findingVersion(item) })),
      );
    };
    let reviewMetadata: GHReview | undefined;
    const metadata = this.http.request<GHReview>('GET', url).then((value) => {
      if (isPublished(value)) {
        options?.onPublicationConfirmed?.();
        // The list can already have supplied evidence even if the next page fails.
        for (const comments of earlyFindings) options?.onPublishedFindings?.(comments);
      }
      earlyFindings.length = 0;
      reviewMetadata = value;
      return value;
    });
    const [reviewResult, commentResult] = await Promise.allSettled([
      metadata,
      this.http.pages<GHComment>(
        url + '/comments',
        (options?.onPublishedFindings || options?.onUnconfirmedFindings) &&
          ((items) => {
            const comments = items.map(comment);
            if (!reviewMetadata) {
              // A page can invalidate a previous read before publication is established.
              earlyFindings.push(comments);
              observeUnconfirmed(comments);
            } else if (isPublished(reviewMetadata)) options?.onPublishedFindings?.(comments);
            else if (
              reviewMetadata.state === 'PENDING' &&
              review.authorId &&
              matchesReview(review, reviewMetadata)
            )
              observeUnconfirmed(comments);
          }),
      ),
    ]);
    // Retain provider backoff if the other endpoint also returned 404.
    if (commentResult.status === 'rejected' && !reviewReadUnavailable(commentResult.reason))
      throw commentResult.reason;
    if (reviewResult.status === 'rejected') throw reviewResult.reason;
    if (commentResult.status === 'rejected') throw commentResult.reason;
    return [reviewResult.value, commentResult.value] as const;
  }
  async discardSupersededDraft(ref: PRRef, review: ReviewHandle, snapshot: ReviewSnapshot) {
    await (
      await this.prepareDiscardSupersededDraft(ref, review, snapshot)
    )();
  }

  async prepareDiscardSupersededDraft(
    ref: PRRef,
    review: ReviewHandle,
    snapshot: ReviewSnapshot,
    options?: ReviewReadOptions,
  ) {
    const url = `${path(ref)}/reviews/${review.id}`;
    const [reviewResult, userResult] = await Promise.allSettled([
      this.reviewDetails(ref, review, options),
      this.http.request<{ id: number }>('GET', '/user'),
    ]);
    // Keep a retry deadline even when the other read failed with a 404.
    for (const result of [reviewResult, userResult])
      if (result.status === 'rejected' && !reviewReadUnavailable(result.reason))
        throw result.reason;
    if (reviewResult.status === 'rejected' || userResult.status === 'rejected')
      throw new AppError('draft_read_unavailable', 'Could not confirm the old GitHub draft.');
    const [value, comments] = reviewResult.value;
    const user = userResult.value;
    if (
      value.state !== 'PENDING' ||
      String(user.id) !== review.authorId ||
      value.user.id !== user.id ||
      !matchesReview(review, value) ||
      value.body !== snapshot.body ||
      !value.body.endsWith(tag(review.marker)) ||
      comments.length
    )
      throw new AppError(
        'draft_changed',
        'The old draft changed. Inspect it before replacing the review.',
      );
    return () => this.http.request<void>('DELETE', url);
  }
  private async mutation<T>(query: string, input: object): Promise<T> {
    const base = this.http.baseUrl.replace(/\/api\/v3$/, '/api');
    const http = new ProviderHttp(base, this.http.headers, this.http.fetcher, this.http.quota);
    const value = await http.request<{ data?: T; errors?: { message: string }[] }>(
      'POST',
      '/graphql',
      { query, variables: { input } },
    );
    if (value.errors?.length || !value.data)
      throw new AppError(
        'github_graphql',
        value.errors?.map((e) => e.message).join('; ') || 'GitHub returned no mutation result',
        502,
      );
    return value.data;
  }
  private async draftComment(
    ref: PRRef,
    review: ReviewHandle,
    id: string,
    current?: ReviewComment,
    options?: ReviewReadOptions,
  ) {
    if (current?.id === id && current.nodeId) return current;
    const draft = await this.getReview(ref, review, options);
    const item = draft.status === 'draft' && draft.comments.find((c) => c.id === id);
    if (!item || !item.nodeId)
      throw new AppError(
        'draft_changed',
        'The comment is no longer available in the pending GitHub review',
        409,
      );
    return item;
  }
  async createComment(
    ref: PRRef,
    review: ReviewHandle,
    body: string,
    marker: string,
    location?: Location,
  ) {
    if (!location)
      throw new AppError(
        'location_required',
        'GitHub inline comments require a diff location. Put general observations in the review summary.',
        400,
      );
    const query = `mutation($input:AddPullRequestReviewThreadInput!){addPullRequestReviewThread(input:$input){thread{comments(first:1){nodes{id databaseId body url}}}}}`;
    const data = await this.mutation<{
      addPullRequestReviewThread: {
        thread: {
          comments: { nodes: { id: string; databaseId: number; body: string; url: string }[] };
        };
      };
    }>(query, {
      pullRequestReviewId: review.nodeId,
      path: location.path,
      line: location.line,
      side: location.side,
      body: `${body}\n\n${tag(marker)}`,
      ...(location.startLine ? { startLine: location.startLine, startSide: location.side } : {}),
    });
    const item = data.addPullRequestReviewThread.thread.comments.nodes[0];
    return {
      id: String(item.databaseId),
      nodeId: item.id,
      body: item.body,
      url: item.url || ref.url,
      location,
      marker,
    };
  }
  async updateComment(
    ref: PRRef,
    review: ReviewHandle,
    id: string,
    body: string,
    current?: ReviewComment,
    options?: ReviewReadOptions,
  ) {
    const item = await this.draftComment(ref, review, id, current, options);
    options?.beforeCommentWrite?.(item);
    const result = await this.mutation<{
      updatePullRequestReviewComment: {
        pullRequestReviewComment: { id: string; body: string; url: string };
      };
    }>(
      'mutation($input:UpdatePullRequestReviewCommentInput!){updatePullRequestReviewComment(input:$input){pullRequestReviewComment{id body url}}}',
      { pullRequestReviewCommentId: item.nodeId, body },
    );
    const updated = result.updatePullRequestReviewComment?.pullRequestReviewComment;
    if (updated?.id !== item.nodeId || updated?.body !== body)
      throw new AppError(
        'unconfirmed_comment_edit',
        'GitHub did not confirm the requested draft comment text',
        502,
      );
    return { ...item, body: updated.body, url: updated.url };
  }
  async deleteComment(
    ref: PRRef,
    review: ReviewHandle,
    id: string,
    current?: ReviewComment,
    options?: ReviewReadOptions,
  ) {
    const item = await this.draftComment(ref, review, id, current, options);
    options?.beforeCommentWrite?.(item);
    const result = await this.mutation<{
      deletePullRequestReviewComment: { clientMutationId: string };
    }>(
      'mutation($input:DeletePullRequestReviewCommentInput!){deletePullRequestReviewComment(input:$input){clientMutationId}}',
      { id: item.nodeId, clientMutationId: item.nodeId },
    );
    if (result.deletePullRequestReviewComment?.clientMutationId !== item.nodeId)
      throw new AppError(
        'unconfirmed_comment_removal',
        'GitHub did not confirm the draft comment removal',
        502,
      );
  }
  async updateSummary(ref: PRRef, review: ReviewHandle, body: string) {
    await this.http.request('PUT', `${path(ref)}/reviews/${review.id}`, {
      body: `${body}\n\n${tag(review.marker)}`,
    });
  }
  async publish(ref: PRRef, review: ReviewHandle, options?: ReviewPublishOptions) {
    options?.beforePublish?.();
    await this.http.request('POST', `${path(ref)}/reviews/${review.id}/events`, {
      event: 'COMMENT',
    });
  }
}
