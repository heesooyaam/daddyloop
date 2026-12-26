import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../src/core/store.js';
import { Worker } from '../src/runtime/worker.js';
import { taskSession } from '../src/runtime/agent.js';
import { Workspaces, git } from '../src/runtime/workspaces.js';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { fixture } from './helpers.js';
import { Engine } from '../src/core/engine.js';
import { Daddy } from '../src/core/daddy.js';
import { WorkspaceRegistry } from '../src/core/workspace-registry.js';
import { TicketWorkflow } from '../src/core/ticket-workflow.js';
import { catalogue } from './planning-fixture.js';
import { GitHubProvider } from '../src/providers/github.js';
import { GitHubQuota, GitHubRetryError } from '../src/providers/github-quota.js';
import { GitLabProvider } from '../src/providers/gitlab.js';
import { ArcadiaProvider } from '../src/providers/arcadia.js';
import { ArcBridge } from '../src/integrations/arcadia.js';
import { tag } from '../src/providers/provider.js';
import { CodexRuntime } from '../src/modules/agents/codex/runtime.js';
import { pollAutoMerge } from '../src/core/auto-merge.js';
import { AppError, prRef } from '../src/core/types.js';
import { activityStatus } from '../src/core/task-activity.js';
import { redactEvent, rememberSecret } from '../src/core/security.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ClaudeRuntime } from '../src/modules/agents/claude/runtime.js';
import type { ClaudeQuery } from '../src/modules/agents/claude/connection.js';

function pendingResponse<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function reviewFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'daddyloop-draft-'));
  const db = join(dir, 'tasks.db');
  let activeDb = db;
  let store = new Store(activeDb);
  const f = await fixture({}, store);
  const task = store.getTask(f.task.id);
  task.ref = {
    provider: 'github',
    host: 'github.com',
    repo: 'test/repo',
    number: 38,
    url: 'https://github.com/test/repo/pull/38',
  };
  const remote = { ...(await f.provider.getPR(prRef(task))), draft: false };
  task.pr = remote;
  task.state = 'queued';
  store.saveTask(task);
  type Native = {
    id: number;
    user: { id: number };
    commit_id: string;
    html_url?: string;
    state: string;
    body: string;
  };
  const reviews: Native[] = [];
  const posts: string[] = [];
  const comments: {
    id: number;
    node_id?: string;
    body: string;
    html_url: string;
    path?: string;
    line?: number;
    updated_at?: string;
    side?: string;
    start_line?: number;
  }[] = [];
  const secondComments: typeof comments = [];
  const thirdComments: typeof comments = [];
  const writeAttempts: string[] = [];
  const options = {
    hidden: true,
    pageTwo: false,
    readFailure: false,
    directReadFailure: false,
    failNextReviewPage: false,
    nextPageReview: undefined as Native | undefined,
    failThirdReviewPage: false,
    failBeforeMarkedPage: false,
    intermediatePageReview: undefined as Native | undefined,
    terminalFirstPage: false,
    directState: undefined as string | undefined,
    directBody: undefined as string | undefined,
    directComments: undefined as typeof comments | undefined,
    commentsStatus: 200,
    directReadFailures: 0,
    laterCommentsStatus: 200,
    planDirectory: undefined as string | undefined,
    incompleteComments: false,
    missing: undefined as 'review' | 'comments' | undefined,
    firstPostStatus: 502,
    firstPostAccepted: true,
    secondPostStatus: 200,
    secondPostAccepted: true,
    loseAddition: false,
    publication: undefined as 'accepted' | 'not accepted' | undefined,
    owner: 12,
    failAccountAfterOriginalComments: false,
    onOriginalComments: undefined as (() => void) | undefined,
    failPRFollowUp: undefined as string | undefined,
    comparisonBase: undefined as string | undefined,
  };
  let failAccount = false;
  const github = new GitHubProvider('github.com', 'test', async (url, init) => {
    const endpoint = new URL(String(url));
    const { pathname } = endpoint;
    if (init?.method !== 'GET') writeAttempts.push(init?.method ?? 'GET');
    if (options.failPRFollowUp && pathname.includes(options.failPRFollowUp))
      return new Response(null, { status: 503 });
    if (pathname === '/repos/test/repo/pulls/38')
      return Response.json({
        title: remote.title,
        body: remote.body,
        draft: remote.draft,
        state: remote.state === 'merged' ? 'closed' : remote.state,
        merged: remote.state === 'merged',
        merge_commit_sha: remote.mergeCommit,
        head: { sha: remote.head, ref: remote.branch, repo: { clone_url: remote.cloneUrl } },
        base: {
          sha: remote.base,
          ref: remote.targetBranch,
          repo: { clone_url: remote.targetCloneUrl },
        },
      });
    if (pathname.includes('/compare/') && options.comparisonBase)
      return Response.json({ status: 'ahead', merge_base_commit: { sha: options.comparisonBase } });
    if (pathname.endsWith('/status'))
      return Response.json({ statuses: [{ context: 'CI', state: 'success' }] });
    if (pathname.endsWith('/check-runs')) return Response.json({ check_runs: [] });
    if (pathname.includes('/git/ref/heads/'))
      return Response.json({
        ref: 'refs/heads/' + remote.targetBranch,
        object: { type: 'commit', sha: remote.base },
      });
    if (pathname.endsWith('/user')) {
      if (failAccount) {
        failAccount = false;
        return new Response(null, { status: 503 });
      }
      return Response.json({ id: options.owner });
    }
    if (/\/reviews\/\d+$/.test(pathname) && init?.method === 'GET') {
      if (options.directReadFailures > 0) {
        options.directReadFailures--;
        return new Response(null, { status: 503 });
      }
      if (options.directReadFailure) return new Response(null, { status: 503 });
      const review = reviews.find((review) => pathname.endsWith('/' + review.id));
      return review && options.missing !== 'review'
        ? Response.json({
            ...review,
            state: options.directState ?? review.state,
            body: options.directBody ?? review.body,
          })
        : new Response(null, { status: 404 });
    }
    if (pathname.endsWith('/comments')) {
      if (options.missing === 'comments') return new Response(null, { status: 404 });
      if (options.commentsStatus !== 200)
        return new Response(null, { status: options.commentsStatus });
      const entries = pathname.endsWith('/100/comments')
        ? [{ id: 700, body: 'Unrelated publication', html_url: task.ref.url }]
        : pathname.endsWith('/123/comments')
          ? options.incompleteComments
            ? []
            : (options.directComments ?? comments)
          : pathname.endsWith('/124/comments')
            ? secondComments
            : pathname.endsWith('/125/comments')
              ? thirdComments
              : [];
      const start = (Number(endpoint.searchParams.get('page') ?? 1) - 1) * 100;
      if (start && options.laterCommentsStatus !== 200)
        return new Response(null, { status: options.laterCommentsStatus });
      if (pathname.endsWith('/123/comments')) options.onOriginalComments?.();
      if (pathname.endsWith('/123/comments') && options.failAccountAfterOriginalComments) {
        options.failAccountAfterOriginalComments = false;
        failAccount = true;
      }
      return Response.json(entries.slice(start, start + 100));
    }
    if (init?.method === 'GET' && pathname.endsWith('/reviews')) {
      if (options.readFailure) return new Response(null, { status: 503 });
      if (options.hidden) return Response.json([]);
      if (options.nextPageReview) {
        const page = endpoint.searchParams.get('page');
        const filler = Array.from({ length: 99 }, (_, index) => ({
          ...reviews[0],
          id: 1000 + index,
          body: 'Other review',
        }));
        if (page === '3') {
          if (options.intermediatePageReview) return Response.json([reviews[0]]);
          return new Response(null, { status: 503 });
        }
        if (page === '2' && options.failBeforeMarkedPage)
          return new Response(null, { status: 503 });
        if (page === '2' && options.intermediatePageReview)
          return Response.json([options.intermediatePageReview, ...filler]);
        const first = options.terminalFirstPage ? options.nextPageReview : reviews[0];
        const second = options.terminalFirstPage ? reviews[0] : options.nextPageReview;
        if (page === '2')
          return Response.json(options.failThirdReviewPage ? [second, ...filler] : [second]);
        return Response.json([...filler, first]);
      }
      if (options.failNextReviewPage) {
        if (endpoint.searchParams.get('page') === '2') return new Response(null, { status: 503 });
        return Response.json([
          reviews[0],
          ...Array.from({ length: 99 }, (_, index) => ({
            ...reviews[0],
            id: 1000 + index,
            body: 'Other review',
          })),
        ]);
      }
      if (options.pageTwo && endpoint.searchParams.get('page') === '1')
        return Response.json(
          Array.from({ length: 100 }, (_, i) => ({
            ...reviews[0],
            id: 1000 + i,
            body: 'Earlier review',
            state: 'COMMENTED',
          })),
        );
      return Response.json(reviews);
    }
    if (/\/reviews\/\d+$/.test(pathname) && init?.method === 'PUT') {
      const review = reviews.find((review) => pathname.endsWith('/' + review.id))!;
      review.body = JSON.parse(String(init.body)).body;
      return Response.json(review);
    }
    if (/\/reviews\/\d+\/events$/.test(pathname) && init?.method === 'POST') {
      const review = reviews.find((review) => pathname.endsWith('/' + review.id + '/events'))!;
      if (options.publication !== 'not accepted') review.state = 'COMMENTED';
      if (options.publication) {
        options.publication = undefined;
        return new Response('Lost publication response', { status: 502 });
      }
      return Response.json(review);
    }
    if (pathname === '/graphql' && init?.method === 'POST') {
      const {
        query,
        variables: { input },
      } = JSON.parse(String(init.body));
      const comment = comments.find(
        (item) => item.node_id === (input.pullRequestReviewCommentId ?? input.id),
      );
      if (query.includes('updatePullRequestReviewComment') && comment) {
        comment.body = input.body;
        return Response.json({
          data: {
            updatePullRequestReviewComment: {
              pullRequestReviewComment: {
                id: comment.node_id,
                body: comment.body,
                url: comment.html_url,
              },
            },
          },
        });
      }
      if (query.includes('deletePullRequestReviewComment') && comment) {
        comments.splice(comments.indexOf(comment), 1);
        return Response.json({
          data: {
            deletePullRequestReviewComment: {
              clientMutationId: input.clientMutationId,
            },
          },
        });
      }
      if (query.includes('addPullRequestReviewThread')) {
        const node = { id: 'PRRC_457', databaseId: 457, body: input.body, url: task.ref.url };
        comments.push({
          id: 457,
          node_id: node.id,
          body: node.body,
          html_url: node.url,
          path: input.path,
          line: input.line,
          side: input.side,
          start_line: input.startLine,
        });
        if (options.loseAddition) {
          options.loseAddition = false;
          return new Response('Lost addition response', { status: 502 });
        }
        return Response.json({
          data: {
            addPullRequestReviewThread: {
              thread: { comments: { nodes: [node] } },
            },
          },
        });
      }
    }
    if (init?.method === 'POST' && pathname.endsWith('/reviews')) {
      const body = JSON.parse(String(init.body));
      posts.push(body.body);
      const review = {
        id: 123 + reviews.length,
        node_id: 'PRR_' + (123 + reviews.length),
        user: { id: options.owner },
        commit_id: body.commit_id,
        state: 'PENDING',
        body: body.body,
      };
      if (posts.length === 1 ? options.firstPostAccepted : options.secondPostAccepted)
        reviews.push(review);
      if (posts.length === 1 && options.firstPostStatus === 201)
        return Response.json(review, { status: 201 });
      if (posts.length === 1)
        return new Response('Create failed', { status: options.firstPostStatus });
      if (options.secondPostStatus !== 200)
        return new Response('Create failed', { status: options.secondPostStatus });
      return Response.json(review);
    }
    throw Error(`Unexpected native request ${init?.method} ${pathname}`);
  });
  let quotaEnabled = false;
  Object.defineProperty(github.http, 'quota', {
    get: () => (quotaEnabled ? new GitHubQuota(store, 'github.com') : undefined),
  });
  vi.spyOn(github, 'getPR').mockImplementation(async () => {
    github.http.quota?.check('GET');
    return { ...remote };
  });
  vi.spyOn(github, 'targetAdvanced').mockResolvedValue(true);
  let engine = new Engine(store, () => github);
  return {
    task,
    remote,
    reviews,
    comments,
    secondComments,
    thirdComments,
    posts,
    writeAttempts,
    options,
    github,
    get store() {
      return store;
    },
    get engine() {
      return engine;
    },
    enableQuota() {
      quotaEnabled = true;
    },
    expireReadBackoff() {
      store.setSetting('github.read-backoff:github.com', { until: 0, delay: 15000 });
      const [job] = store.activeJobs(task.id);
      store.saveJob({ ...job, notBefore: undefined });
    },
    enableAutoMerge() {
      const current = store.getTask(task.id);
      current.groupId = 'auto-merge';
      store.saveGroup({
        id: current.groupId,
        title: 'Test',
        requirements: '',
        rootTaskId: task.id,
        daddy: engine.defaultAgents().daddy,
        generation: 1,
        createdAt: current.createdAt,
        updatedAt: current.updatedAt,
        workspace: {
          id: 'test',
          name: 'Test',
          repoPath: '/tmp',
          scope: '',
          vcs: 'git',
          provider: 'github',
          host: 'github.com',
          repo: 'test/repo',
          createdAt: current.createdAt,
          updatedAt: current.updatedAt,
        },
      });
      store.saveTask(current);
      store.setSetting('autoMerge.session:' + current.groupId, true);
    },
    due() {
      const saved = store.getTask(task.id);
      expect(saved.state).toBe('queued');
      const pending = saved.mergeVerificationRequest ?? saved.draftStart!;
      expect(pending.retryAt).toBeGreaterThan(Date.now());
      expect(activityStatus({ task: saved })).toMatch(/retry at/);
      pending.retryAt = Date.now() - 1;
      store.saveTask(saved);
    },
    async usePlanWorkspace() {
      const plan = join(dir, 'plan');
      mkdirSync(plan);
      await git(['init', '-q'], plan);
      const commit = (title: string) =>
        git(
          [
            '-c',
            'user.name=Fixture',
            '-c',
            'user.email=fixture@localhost',
            'commit',
            '--allow-empty',
            '-m',
            title,
          ],
          plan,
        );
      await commit('Base');
      const base = await git(['rev-parse', 'HEAD'], plan);
      writeFileSync(join(plan, 'plan.md'), '# Fixture plan\nReview the original findings.\n');
      await git(['add', 'plan.md'], plan);
      await commit('Plan');
      const head = await git(['rev-parse', 'HEAD'], plan);
      Object.assign(remote, { head, base, start: base });
      const saved = store.getTask(task.id);
      store.saveTask({
        ...saved,
        kind: 'plan',
        revision: { head, base, start: base },
        pr: { ...remote },
      });
      options.planDirectory = plan;
    },
    capture() {
      const path = join(dir, 'interrupted.db');
      store.db.prepare('VACUUM INTO ?').run(path);
      return path;
    },
    restart(path = activeDb) {
      store.close();
      activeDb = path;
      store = new Store(activeDb);
      engine = new Engine(store, () => github);
      engine.recoverInterruptedJobs();
    },
    close() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function reviewer(f: Awaited<ReturnType<typeof reviewFixture>>, engine = f.engine) {
  const workspaces = new Workspaces('/tmp');
  const prepare = vi
    .spyOn(workspaces, 'prepare')
    .mockResolvedValue(f.options.planDirectory ?? '/tmp');
  const prepareConflict = vi.spyOn(workspaces, 'prepareConflict').mockResolvedValue(undefined);
  const runtime = {
    run: vi.fn<ConstructorParameters<typeof Worker>[2]['run']>(async () => ({
      status: 'incomplete' as const,
      summary: 'Offline reviewer',
      checkedHead: f.remote.head,
      verifiedCommentIds: [],
      disputedCommentIds: [],
    })),
  };
  const resources = {
    memoryAvailableGiB: 30,
    memoryTotalGiB: 90,
    diskAvailableGiB: 180,
    diskUsedPercent: 77,
    ok: true,
    reasons: [] as string[],
  };
  const worker = new Worker(engine, workspaces, runtime, runtime, () => resources, 0);
  return { worker, workspaces, prepare, prepareConflict, resources, run: runtime.run };
}

it.each([
  [201, 'draft without findings'],
  [502, 'draft'],
  [502, 'ready'],
  [502, 'before admission'],
  [502, 'before edit'],
  [502, 'before publication'],
] as const)(
  'reviews an unchanged draft PR without ignoring a transition to draft (%i, %s)',
  async (status, mode) => {
    const f = await reviewFixture();
    const { id } = f.task;
    f.remote.draft = mode.startsWith('draft');
    f.store.saveTask({ ...f.task, pr: { ...f.remote } });
    f.options.firstPostStatus = status;
    f.options.hidden = status === 502;
    try {
      await f.engine.review(id);
      if (status === 502) {
        f.restart();
        f.options.hidden = false;
        f.due();
        await f.engine.review(id);
      }
      expect(f.posts).toHaveLength(1);
      if (mode === 'before admission') f.remote.draft = true;
      const { worker, run } = reviewer(f);
      run.mockImplementationOnce(async ({ onTool }) => {
        if (mode === 'before edit') f.remote.draft = true;
        await onTool('set_summary', { body: 'Reviewed' }, 'summary');
        if (mode !== 'draft without findings')
          await onTool(
            'add_comment',
            { key: 'queue', body: 'Fix the queue', path: 'a.ts', line: 4 },
            'note',
          );
        return { status: 'completed', checkedHead: f.remote.head, summary: 'Reviewed' };
      });
      try {
        await worker.tick();
        await vi.waitFor(() =>
          expect(f.store.activeJobs(id).some((j) => j.status === 'running')).toBe(false),
        );
      } finally {
        await worker.stop();
      }
      expect(run).toHaveBeenCalledTimes(mode === 'before admission' ? 0 : 1);
      if (mode === 'before admission' || mode === 'before edit') {
        expect(f.writeAttempts).toEqual(['POST']);
        expect(f.store.getTask(id).state).toBe('needs_input');
        return;
      }
      expect(f.store.getTask(id).state).toBe('awaiting_publication');
      if (mode === 'before publication') {
        f.remote.draft = true;
        await expect(f.engine.publish(id)).rejects.toMatchObject({ code: 'draft_changed' });
        expect(f.reviews[0].state).toBe('PENDING');
        expect(f.writeAttempts).toEqual(['POST', 'PUT', 'POST']);
        expect(f.store.activeJobs(id)).toHaveLength(0);
        return;
      }
      await f.engine.publish(id);
      expect(f.posts).toHaveLength(1);
      expect(f.reviews[0]).toMatchObject({ id: 123, state: 'COMMENTED' });
      if (mode === 'draft without findings') {
        expect(f.store.getTask(id)).toMatchObject({
          state: 'complete',
          pr: { draft: true, state: 'open' },
        });
        return;
      }
      expect(f.store.getTask(id).feedback?.comments.map(({ id }) => id)).toEqual(['457']);
      expect(f.store.activeJobs(id)).toMatchObject([{ kind: 'fix' }]);
    } finally {
      f.close();
    }
  },
);

it.each(
  [201, 502].flatMap((status) =>
    ['still draft', 'still ready', 'poll', 'refuse then poll'].map((mode) => ({ status, mode })),
  ),
)('preserves readiness before scheduled publication ($status, $mode)', async ({ status, mode }) => {
  const f = await reviewFixture();
  const { id } = f.task;
  const blocked = mode === 'poll' || mode === 'refuse then poll';
  f.remote.draft = mode === 'still draft';
  f.store.saveTask({ ...f.task, pr: { ...f.remote } });
  f.options.firstPostStatus = status;
  f.options.hidden = status === 502;
  try {
    await f.engine.review(id);
    if (status === 502) {
      f.restart();
      f.options.hidden = false;
      f.options.pageTwo = true;
      f.due();
      await f.engine.review(id);
    }
    const initial = reviewer(f);
    initial.run.mockImplementationOnce(async ({ onTool }) => {
      await onTool('set_summary', { body: 'Reviewed' });
      await onTool('add_comment', {
        key: 'note',
        body: 'Human **readable**',
        path: 'a.ts',
        line: 4,
      });
      return { status: 'completed', checkedHead: f.remote.head, summary: 'Reviewed' };
    });
    try {
      await initial.worker.tick();
      await vi.waitFor(() => expect(f.store.getTask(id).state).toBe('awaiting_publication'));
    } finally {
      await initial.worker.stop();
    }
    if (blocked) f.remote.draft = true;
    if (mode === 'refuse then poll')
      await expect(f.engine.publish(id)).rejects.toMatchObject({ code: 'draft_changed' });
    f.restart();
    const next = reviewer(f);
    try {
      await next.worker.tick();
      // Advance the polling interval independently of the task publication interval.
      await f.engine.reconcile(id);
      await next.worker.tick();
    } finally {
      await next.worker.stop();
    }
    expect(f.posts).toHaveLength(1);
    expect(initial.run).toHaveBeenCalledTimes(1);
    expect(f.store.getTask(id).review?.id).toBe('123');
    expect(f.comments[0]).toMatchObject({
      id: 457,
      body: expect.stringContaining('Human **readable**'),
    });
    expect(f.writeAttempts).toEqual(['POST', 'PUT', 'POST', ...(blocked ? [] : ['POST'])]);
    expect(f.reviews[0].state).toBe(blocked ? 'PENDING' : 'COMMENTED');
    if (!blocked)
      expect(f.store.getTask(id).feedback?.comments.map(({ id }) => id)).toEqual(['457']);
    else expect(next.run.mock.calls.every(([input]) => input.job.kind !== 'fix')).toBe(true);
  } finally {
    f.close();
  }
});

it.each(
  ['/status', '/check-runs', '/git/ref/heads/'].flatMap((endpoint) =>
    (endpoint === '/git/ref/heads/'
      ? ['remains draft', 'remains ready', 'returns to draft']
      : ['remains draft', 'remains ready', 'returns to draft', 'merged', 'merged after push']
    ).flatMap((state) => ['poll', 'publish'].map((consumer) => ({ endpoint, state, consumer }))),
  ),
)(
  'retains a PR response after a failed follow-up ($endpoint, $state, $consumer)',
  async ({ endpoint, state, consumer }) => {
    const f = await reviewFixture();
    const { id } = f.task;
    f.remote.draft = true;
    f.store.saveTask({ ...f.task, pr: { ...f.remote } });
    try {
      await f.engine.review(id);
      f.restart();
      f.options.hidden = false;
      f.options.pageTwo = true;
      f.due();
      await f.engine.review(id);
      const first = reviewer(f);
      first.run.mockImplementationOnce(async ({ onTool }) => {
        await onTool('set_summary', { body: 'Reviewed' });
        await onTool('add_comment', {
          key: 'note',
          body: 'Original **note**',
          path: 'a.ts',
          line: 4,
        });
        return { status: 'completed', checkedHead: f.remote.head, summary: 'Reviewed' };
      });
      try {
        await first.worker.tick();
        await vi.waitFor(() => expect(f.store.getTask(id).state).toBe('awaiting_publication'));
      } finally {
        await first.worker.stop();
      }
      vi.mocked(f.github.getPR).mockRestore();
      const original = { ...f.remote };
      f.remote.draft = state === 'remains draft';
      if (state === 'merged after push') f.remote.head = 'e'.repeat(40);
      if (state.startsWith('merged'))
        Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
      f.options.failPRFollowUp = endpoint;
      await f.engine.publish(id);
      expect(f.store.getTask(id).publicationRetry).toBeDefined();
      f.options.failPRFollowUp = undefined;
      const blocked = state === 'returns to draft' || state.startsWith('merged');
      Object.assign(f.remote, original, { mergeCommit: undefined });
      f.remote.draft = state === 'remains draft' || state === 'returns to draft';
      f.restart();
      const pending = f.store.getTask(id);
      f.store.saveTask({
        ...pending,
        publicationRetry: { ...pending.publicationRetry!, retryAt: 0 },
      });
      const next = reviewer(f);
      try {
        if (consumer === 'publish' && blocked)
          await expect.soft(f.engine.publish(id)).rejects.toMatchObject({ code: 'draft_changed' });
        else if (consumer === 'publish') await f.engine.publish(id);
        // A refused explicit publish must also remain blocked during polling.
        await next.worker.tick();
      } finally {
        await next.worker.stop();
      }
      expect(f.posts).toHaveLength(1);
      expect(f.store.getTask(id).review?.id).toBe('123');
      expect(f.comments[0]).toMatchObject({
        id: 457,
        body: expect.stringContaining('Original **note**'),
      });
      expect.soft(f.writeAttempts).toEqual(['POST', 'PUT', 'POST', ...(blocked ? [] : ['POST'])]);
      expect.soft(f.reviews[0].state).toBe(blocked ? 'PENDING' : 'COMMENTED');
      expect(f.store.getTask(id).feedback?.comments.map(({ id }) => id)).toEqual(
        blocked ? undefined : ['457'],
      );
    } finally {
      f.close();
    }
  },
);

it.each(['same', 'target', 'account'])(
  'rechecks the write admission at the final publish callback (%s)',
  async (change) => {
    const f = await reviewFixture();
    const { id } = f.task;
    const arrived = pendingResponse<void>();
    const release = pendingResponse<void>();
    try {
      await f.engine.review(id);
      f.restart();
      f.options.hidden = false;
      f.options.pageTwo = true;
      f.due();
      await f.engine.review(id);
      const review = reviewer(f);
      review.run.mockImplementationOnce(async ({ onTool }) => {
        await onTool('add_comment', {
          key: 'note',
          body: 'Original **note**',
          path: 'a.ts',
          line: 4,
        });
        return { status: 'completed', checkedHead: f.remote.head, summary: 'Reviewed' };
      });
      try {
        await review.worker.tick();
        await vi.waitFor(() => expect(f.store.getTask(id).state).toBe('awaiting_publication'));
      } finally {
        await review.worker.stop();
      }
      vi.mocked(f.github.getPR).mockRestore();
      const nativePublish = f.github.publish.bind(f.github);
      vi.spyOn(f.github, 'publish').mockImplementationOnce(async (...args) => {
        arrived.resolve();
        await release.promise;
        return nativePublish(...args);
      });
      const publish = f.engine.publish(id).catch((error: unknown) => error);
      try {
        await Promise.race([
          arrived.promise,
          publish.then((value) => {
            throw new Error('Publication missed the final write barrier', { cause: value });
          }),
        ]);
        const task = f.store.getTask(id);
        const account = f.options.owner;
        const target = f.remote.targetBranch;
        if (change === 'target') f.remote.targetBranch = 'release';
        if (change === 'account') f.options.owner++;
        await f.engine.broker.readReviewPR(task);
        await f.engine.broker.readReviewAccount(task);
        f.remote.targetBranch = target;
        f.options.owner = account;
        release.resolve();
        const result = await publish;
        if (change !== 'same') {
          expect.soft(result).toMatchObject({ code: 'draft_changed' });
          expect.soft(f.reviews[0]).toMatchObject({ id: 123, state: 'PENDING' });
          expect.soft(f.writeAttempts).toEqual(['POST', 'POST']);
        }
      } finally {
        release.resolve();
        await publish;
      }
      f.restart();
      if (change !== 'same') await f.engine.publish(id);
      const next = reviewer(f);
      try {
        await next.worker.tick();
        await vi.waitFor(() => expect(next.run).toHaveBeenCalledTimes(1));
      } finally {
        await next.worker.stop();
      }
      expect(f.posts).toHaveLength(1);
      expect(f.writeAttempts).toEqual(['POST', 'POST', 'POST']);
      expect(f.reviews[0]).toMatchObject({ id: 123, state: 'COMMENTED' });
      expect(next.run.mock.calls[0][0]).toMatchObject({
        job: { kind: 'fix' },
        task: {
          feedback: {
            comments: [{ id: '457', body: expect.stringContaining('Original **note**') }],
          },
        },
      });
    } finally {
      f.close();
    }
  },
);

it.each(
  (['set_summary', 'add_comment', 'edit_comment', 'remove_comment'] as const).flatMap((tool) =>
    ['draft', 'same', 'merged', 'target', 'account', 'head', 'base', 'early base', 'closed'].map(
      (change) => ({
        tool,
        change,
      }),
    ),
  ),
)(
  'uses the PR response before the CI reply when guarding $tool ($change)',
  async ({ tool, change }) => {
    const sawReady = change === 'draft';
    const blocked = change !== 'same';
    const f = await reviewFixture();
    const { id } = f.task;
    const note = { key: 'note', body: 'Original **text**', path: 'a.ts', line: 4 };
    f.remote.draft = true;
    f.store.saveTask({ ...f.task, pr: { ...f.remote } });
    f.options.firstPostStatus = 201;
    f.options.hidden = false;
    vi.mocked(f.github.getPR).mockRestore();
    try {
      await f.engine.review(id);
      const review = reviewer(f);
      const exercised = pendingResponse<void>();
      const outcome = exercised.promise.catch((error: unknown) => error);
      review.run.mockImplementationOnce(async ({ onTool }) => {
        if (tool !== 'add_comment') await onTool('add_comment', note);
        if (change !== 'same' && change !== 'draft') {
          const arrived = pendingResponse<void>();
          const release = pendingResponse<void>();
          const request = f.github.http.request.bind(f.github.http);
          let reads = 0;
          const spy = vi.spyOn(f.github.http, 'request').mockImplementation(async (...args) => {
            const response = await request(...args);
            const endpoint = change === 'account' ? '/reviews/123/comments' : '/reviews/123';
            if (args[0] === 'GET' && args[1].split('?')[0].endsWith(endpoint) && ++reads === 2) {
              arrived.resolve();
              await release.promise;
            }
            return response;
          });
          const inputs = {
            set_summary: { body: 'Final' },
            add_comment: { ...note, key: 'second', body: 'Second' },
            edit_comment: { id: '457', body: 'Edited' },
            remove_comment: { id: '457', outcome: 'withdrawn', reason: 'Corrected' },
          };
          const write = Promise.resolve(onTool(tool, inputs[tool], 'before-change')).catch(
            (error: unknown) => error,
          );
          try {
            await Promise.race([
              arrived.promise,
              write.then(() => {
                throw new Error('Write missed the final review-read barrier');
              }),
            ]);
            if (change === 'merged')
              Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
            if (change === 'target') f.remote.targetBranch = 'release';
            if (change === 'account') f.options.owner++;
            if (change === 'head') f.remote.head = 'e'.repeat(40);
            if (change === 'base' || change === 'early base') f.remote.base = 'e'.repeat(40);
            if (change === 'closed') f.remote.state = 'closed';
            const ciArrived = pendingResponse<void>();
            const releaseCI = pendingResponse<void>();
            const readPR = spy.getMockImplementation()!;
            const waitForCI = change === 'merged' || change === 'early base';
            if (waitForCI)
              spy.mockImplementation(async (...args) => {
                if (args[1].includes('/status?')) {
                  if (change === 'merged') ciArrived.resolve();
                  await releaseCI.promise;
                }
                const value = await readPR(...args);
                if (change === 'early base' && args[1].includes('/git/ref/heads/'))
                  setImmediate(() => ciArrived.resolve());
                return value;
              });
            const read = Promise.resolve(onTool('read_review', {})).catch(
              (error: unknown) => error,
            );
            try {
              if (waitForCI) await ciArrived.promise;
              else expect(await read).toMatchObject({ code: 'draft_changed' });
              release.resolve();
              expect.soft(await write).toMatchObject({ code: 'draft_changed' });
            } finally {
              releaseCI.resolve();
              await read;
            }
            exercised.resolve();
            return {
              status: 'needs_input',
              question: 'Does the original review still apply?',
              checkedHead: f.task.revision!.head,
              summary: 'Stopped',
            };
          } catch (error) {
            exercised.reject(error as Error);
            throw error;
          } finally {
            release.resolve();
            await write;
            spy.mockRestore();
          }
        }
        f.remote.draft = !sawReady;
        const request = f.github.http.request.bind(f.github.http);
        const arrived = pendingResponse<void>();
        const release = pendingResponse<void>();
        let held = false;
        const spy = vi.spyOn(f.github.http, 'request').mockImplementation(async (...args) => {
          if (!held && args[1].includes('/status?')) {
            held = true;
            arrived.resolve();
            await release.promise;
          }
          return request(...args);
        });
        const read = onTool('read_review', {}).catch((error: unknown) => error);
        try {
          await Promise.race([
            arrived.promise,
            read.then((result) => {
              throw new Error('Review read did not reach CI', { cause: result });
            }),
          ]);
          f.remote.draft = true;
          const inputs = {
            set_summary: { body: 'Final' },
            add_comment: { ...note, key: 'second', body: 'Second' },
            edit_comment: { id: '457', body: 'Edited' },
            remove_comment: { id: '457', outcome: 'withdrawn', reason: 'Corrected' },
          };
          const write = onTool(tool, inputs[tool], 'during-ci-read');
          if (sawReady) await expect.soft(write).rejects.toMatchObject({ code: 'draft_changed' });
          else await write;
          exercised.resolve();
        } catch (error) {
          exercised.reject(error as Error);
        } finally {
          release.resolve();
          await read;
          spy.mockRestore();
        }
        return { status: 'completed', checkedHead: f.remote.head, summary: 'Reviewed' };
      });
      try {
        await review.worker.tick();
        const error = await outcome;
        if (error) throw error;
        await vi.waitFor(() =>
          expect(f.store.activeJobs(id).some((j) => j.status === 'running')).toBe(false),
        );
      } finally {
        await review.worker.stop();
      }
      f.restart();
      const worker = reviewer(f);
      try {
        await worker.worker.tick();
      } finally {
        await worker.worker.stop();
      }
      expect(f.posts).toHaveLength(1);
      expect(f.store.getTask(id).review?.id).toBe('123');
      if (blocked) {
        // A later poll can independently validate advancement of the same target.
        const publishedAfterAdvance =
          (change === 'base' || change === 'early base') && tool !== 'add_comment';
        expect.soft(f.reviews[0].state).toBe(publishedAfterAdvance ? 'COMMENTED' : 'PENDING');
        expect
          .soft(f.comments)
          .toMatchObject(
            tool === 'add_comment' ? [] : [{ id: 457, body: expect.stringContaining(note.body) }],
          );
        expect(f.writeAttempts).toEqual([
          'POST',
          ...(tool === 'add_comment' ? [] : ['POST']),
          ...(publishedAfterAdvance ? ['POST'] : []),
        ]);
      } else {
        expect(f.reviews[0].state).toBe('COMMENTED');
        expect(f.writeAttempts).toEqual([
          'POST',
          ...(tool === 'add_comment' ? [] : ['POST']),
          tool === 'set_summary' ? 'PUT' : 'POST',
          'POST',
        ]);
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  { change: 'ready', refused: false },
  { change: 'same', refused: false },
  { change: 'merged', refused: false },
  { change: 'same', refused: true },
  { change: 'merged', refused: true },
  { change: 'merged after retarget', refused: true },
])(
  'uses the PR response before failed CI when retrying creation ($change, refused=$refused)',
  async ({ change, refused }) => {
    const blocked = change !== 'same';
    const f = await reviewFixture();
    const { id } = f.task;
    f.remote.draft = true;
    f.store.saveTask({ ...f.task, pr: { ...f.remote } });
    f.options.firstPostStatus = refused ? 422 : 201;
    f.options.firstPostAccepted = !refused;
    f.options.hidden = false;
    vi.mocked(f.github.getPR).mockRestore();
    try {
      if (refused) {
        await expect(f.engine.review(id)).rejects.toMatchObject({ code: 'provider_422' });
        await f.engine.action(id, 'resume');
      }
      const baseline = Number(refused);
      const target = f.remote.targetBranch;
      const inspect = f.github.inspectReviewStart.bind(f.github);
      vi.spyOn(f.github, 'inspectReviewStart').mockImplementationOnce(async (...args) => {
        const result = await inspect(...args);
        f.remote.draft = change === 'same';
        if (change === 'merged after retarget') f.remote.targetBranch = 'release';
        if (change.startsWith('merged'))
          Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
        f.options.failPRFollowUp = '/status';
        return result;
      });
      await f.engine.review(id);
      expect(f.posts).toHaveLength(baseline);
      f.remote.targetBranch = target;
      f.remote.state = 'open';
      f.remote.draft = true;
      f.options.failPRFollowUp = undefined;
      f.restart();
      f.due();
      const next = reviewer(f);
      next.run.mockResolvedValue({
        status: 'completed',
        checkedHead: f.remote.head,
        summary: 'Reviewed',
      });
      try {
        await next.worker.tick();
        if (!blocked) await vi.waitFor(() => expect(next.run).toHaveBeenCalledTimes(1));
      } finally {
        await next.worker.stop();
      }
      expect.soft(next.run).toHaveBeenCalledTimes(blocked ? 0 : 1);
      expect.soft(f.posts).toHaveLength(baseline + (blocked ? 0 : 1));
      expect(f.store.getTask(id).review?.id).toBe(blocked ? undefined : '123');
    } finally {
      f.close();
    }
  },
);

it('waits for a complete ready PR read before lifting a draft write stop', async () => {
  const f = await reviewFixture();
  const id = f.task.id;
  f.options.firstPostStatus = 201;
  f.options.hidden = false;
  vi.mocked(f.github.getPR).mockRestore();
  try {
    await f.engine.review(id);
    const review = reviewer(f);
    const exercised = pendingResponse<void>();
    const outcome = exercised.promise.catch((error: unknown) => error);
    review.run.mockImplementationOnce(async ({ onTool }) => {
      const request = f.github.http.request.bind(f.github.http);
      const arrived = pendingResponse<void>();
      const release = pendingResponse<void>();
      let nativeReads = 0;
      const spy = vi.spyOn(f.github.http, 'request').mockImplementation(async (...args) => {
        const response = await request(...args);
        if (args[0] === 'GET' && args[1].endsWith('/reviews/123') && ++nativeReads === 2) {
          arrived.resolve();
          await release.promise;
        }
        return response;
      });
      const summary = onTool('set_summary', { body: 'Reviewed' }, 'first');
      const settled = summary.catch((error: unknown) => error);
      try {
        await Promise.race([
          arrived.promise,
          settled.then((result) => {
            throw new Error('Summary did not reach its last draft read', { cause: result });
          }),
        ]);
        f.remote.draft = true;
        await f.engine.broker.readReviewPR(f.store.getTask(id));
        f.remote.draft = false;
        f.options.failPRFollowUp = '/status';
        await expect(f.engine.broker.readReviewPR(f.store.getTask(id))).rejects.toMatchObject({
          code: 'provider_503',
        });
        f.options.failPRFollowUp = undefined;
        release.resolve();
        expect(await settled).toMatchObject({ code: 'draft_changed' });
        expect(f.writeAttempts).toEqual(['POST']);
        await onTool('set_summary', { body: 'Reviewed' }, 'first');
        exercised.resolve();
      } catch (error) {
        exercised.reject(error as Error);
      } finally {
        release.resolve();
        await settled;
        spy.mockRestore();
      }
      return { status: 'completed', checkedHead: f.remote.head, summary: 'Reviewed' };
    });
    try {
      await review.worker.tick();
      const error = await outcome;
      if (error) throw error;
      await vi.waitFor(() =>
        expect(f.store.activeJobs(id).some((j) => j.status === 'running')).toBe(false),
      );
    } finally {
      await review.worker.stop();
    }
    await f.engine.publish(id);
    expect(f.reviews[0]).toMatchObject({
      id: 123,
      state: 'COMMENTED',
      body: expect.stringContaining('Reviewed'),
    });
    expect(f.writeAttempts).toEqual(['POST', 'PUT', 'POST']);
  } finally {
    f.close();
  }
});

it.each(['set_summary', 'add_comment', 'edit_comment', 'remove_comment'] as const)(
  'stops %s after the reviewer observed readiness on an initially draft PR',
  async (tool) => {
    const f = await reviewFixture();
    const { id } = f.task;
    const observed = pendingResponse<unknown>();
    const outcome = observed.promise.catch((error: unknown) => error);
    const note = { key: 'note', body: 'Original **text**', path: 'a.ts', line: 4 };
    f.remote.draft = true;
    f.store.saveTask({ ...f.task, pr: { ...f.remote } });
    f.options.firstPostStatus = 201;
    f.options.hidden = false;
    try {
      await f.engine.review(id);
      const review = reviewer(f);
      review.run.mockImplementationOnce(async ({ onTool }) => {
        await onTool('add_comment', note);
        f.remote.draft = false;
        await onTool('read_review', {});
        expect(f.store.getTask(id).pr?.draft).toBe(true);
        f.remote.draft = true;
        const inputs = {
          set_summary: { body: 'Denied' },
          add_comment: { ...note, key: 'denied' },
          edit_comment: { id: '457', body: 'Denied' },
          remove_comment: { id: '457', outcome: 'withdrawn', reason: 'Corrected' },
        };
        try {
          observed.resolve(await onTool(tool, inputs[tool], 'after-return-to-draft'));
        } catch (error) {
          observed.reject(error as Error);
        }
        return { status: 'completed', checkedHead: f.remote.head, summary: 'Reviewed' };
      });
      try {
        await review.worker.tick();
        await outcome;
        await vi.waitFor(() =>
          expect(f.store.activeJobs(id).some((j) => j.status === 'running')).toBe(false),
        );
      } finally {
        await review.worker.stop();
      }
      f.restart();
      expect(f.store.getTask(id).review?.id).toBe('123');
      expect(f.reviews[0].state).toBe('PENDING');
      expect(f.comments.map(({ id, body }) => [id, body.split('\n')[0]])).toEqual([
        [457, note.body],
      ]);
      expect(f.writeAttempts).toEqual(['POST', 'POST']);
      expect(await outcome).toMatchObject({ code: 'draft_changed' });
    } finally {
      f.close();
    }
  },
);

it('stops creation when a ready PR observation arrives between draft checks', async () => {
  const f = await reviewFixture();
  const { id } = f.task;
  f.remote.draft = true;
  f.store.saveTask({ ...f.task, pr: { ...f.remote } });
  f.options.firstPostStatus = 201;
  f.options.hidden = false;
  try {
    const inspect = f.github.inspectReviewStart.bind(f.github);
    vi.spyOn(f.github, 'inspectReviewStart').mockImplementationOnce(async (...args) => {
      const result = await inspect(...args);
      f.remote.draft = false;
      await expect(f.engine.broker.readReviewPR(f.store.getTask(id))).resolves.toMatchObject({
        draft: false,
      });
      f.remote.draft = true;
      return result;
    });
    await f.engine.review(id);
    f.restart();
    f.due();
    const next = reviewer(f);
    try {
      await next.worker.tick();
    } finally {
      await next.worker.stop();
    }
    expect(f.store.getTask(id).state).toBe('needs_input');
    expect(next.run).not.toHaveBeenCalled();
    expect(f.posts).toHaveLength(0);
    expect(f.writeAttempts).toEqual([]);
  } finally {
    f.close();
  }
});

it('stops creation when a newer draft read beats the delayed ready response', async () => {
  const f = await reviewFixture();
  const { id } = f.task;
  f.remote.draft = true;
  f.store.saveTask({ ...f.task, pr: { ...f.remote } });
  f.options.firstPostStatus = 201;
  f.options.hidden = false;
  const arrived = pendingResponse<void>();
  const release = pendingResponse<void>();
  try {
    const readPR = vi.mocked(f.github.getPR).getMockImplementation()!;
    const inspect = f.github.inspectReviewStart.bind(f.github);
    vi.spyOn(f.github, 'inspectReviewStart').mockImplementationOnce(async (...args) => {
      const result = await inspect(...args);
      f.remote.draft = false;
      vi.mocked(f.github.getPR).mockImplementationOnce(async (...ref) => {
        const captured = await readPR(...ref);
        arrived.resolve();
        await release.promise;
        return captured;
      });
      return result;
    });
    const creation = f.engine.review(id);
    try {
      await Promise.race([
        arrived.promise,
        creation.then(() => {
          throw new Error('Creation never reached the final PR read');
        }),
      ]);
      f.remote.draft = true;
      await expect(f.engine.broker.readReviewPR(f.store.getTask(id))).resolves.toMatchObject({
        draft: true,
      });
    } finally {
      release.resolve();
      await creation;
    }
    expect(f.posts).toHaveLength(0);
    f.restart();
    f.remote.draft = false;
    f.due();
    await f.engine.review(id);
    expect(f.posts).toHaveLength(1);
    expect(f.store.getTask(id).review?.id).toBe('123');
  } finally {
    f.close();
  }
});

async function prepareTwoPublications(f: Awaited<ReturnType<typeof reviewFixture>>) {
  await holdEarlyPublication(f);
  await f.engine.review(f.task.id, true);
  f.reviews[1].state = 'COMMENTED';
  f.secondComments.push({ id: 700, body: 'Second **note**', html_url: f.task.ref.url });
  const wait = reviewer(f);
  try {
    await wait.worker.tick();
    await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
    expect(wait.run).not.toHaveBeenCalled();
  } finally {
    await wait.worker.stop();
  }
  await f.engine.review(f.task.id, true);
  expect(f.store.getTask(f.task.id).review?.id).toBe('125');
}

it.each(['during recovery', 'during workspace preparation'] as const)(
  'holds the recovered GitHub draft for CI %s',
  async (timing) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      const intent = f.store.getTask(f.task.id).draftStart!;
      f.options.hidden = false;
      f.due();
      const before = reviewer(f);
      const savedTurn = {
        input: 'Continue the original recovered review after CI',
        freshContextRetry: true,
        timeoutRetry: true,
      };
      if (timing === 'during recovery') f.remote.checks = 'pending';
      else {
        await f.engine.review(f.task.id);
        const [job] = f.store.activeJobs(f.task.id);
        f.store.saveJob({ ...job, ...savedTurn });
        before.prepare.mockImplementationOnce(async () => {
          f.remote.checks = 'pending';
          return '/tmp';
        });
      }
      try {
        await before.worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id)).toMatchObject({ state: 'awaiting_review_checks' }),
        );
        expect(before.run).not.toHaveBeenCalled();
        expect(f.writeAttempts).toEqual(['POST']);
        const held = f.store.getTask(f.task.id);
        if (timing === 'during recovery')
          expect(held.draftStart).toMatchObject({ marker: intent.marker });
        else {
          expect.soft(held.reviewAfterChecks).toEqual(savedTurn);
          expect(held.review).toMatchObject({ id: '123', marker: intent.marker });
        }
      } finally {
        await before.worker.stop();
      }
      f.restart();
      f.remote.checks = 'passing';
      const after = reviewer(f);
      try {
        await after.worker.tick();
        await vi.waitFor(() => expect(after.run).toHaveBeenCalledTimes(1));
        expect(after.run.mock.calls[0][0]).toMatchObject({
          job: { kind: 'review' },
          task: { round: 1, review: { id: '123', marker: intent.marker } },
        });
        if (timing === 'during workspace preparation')
          expect(after.run.mock.calls[0][0].job).toMatchObject(savedTurn);
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await after.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

async function holdEarlyPublication(f: Awaited<ReturnType<typeof reviewFixture>>) {
  await f.engine.review(f.task.id);
  f.options.hidden = false;
  f.reviews[0].state = 'COMMENTED';
  f.comments.push({ id: 456, body: '**Original finding**', html_url: f.task.ref.url });
  f.due();
  await f.engine.review(f.task.id);
  expect(f.store.getTask(f.task.id)).toMatchObject({
    state: 'needs_input',
    reviewAdmission: '123',
  });
}

it.each([
  ['stop', 'passing'],
  ['stop', '503'],
  ['pause', 'passing'],
  ['pause', '503'],
  ['continue', 'passing'],
] as const)(
  'preserves recovered draft work during initial PR read (%s, %s)',
  async (mode, reply) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const [job] = f.store.activeJobs(f.task.id);
      expect(job.kind).toBe('review');
      f.restart();

      const started = pendingResponse<void>();
      const response = pendingResponse<typeof f.remote>();
      vi.mocked(f.github.getPR).mockImplementationOnce(() => {
        started.resolve();
        return response.promise;
      });
      const first = reviewer(f);
      try {
        await first.worker.tick();
        await started.promise;
        const interrupted =
          mode === 'stop'
            ? first.worker.stop()
            : mode === 'pause'
              ? f.engine.action(f.task.id, 'pause')
              : undefined;
        if (reply === '503')
          response.reject(new AppError('provider_503', 'Initial PR read failed'));
        else response.resolve({ ...f.remote });
        await interrupted;
        if (mode === 'continue') {
          await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
          expect(first.run.mock.calls[0][0].task.review?.id).toBe('123');
          return;
        }
      } finally {
        await first.worker.stop();
      }
      expect(first.run).not.toHaveBeenCalled();
      f.restart();
      expect(f.store.getTask(f.task.id).reviewAdmission).toBe('123');
      if (mode === 'pause') await f.engine.action(f.task.id, 'resume');
      else expect(f.store.activeJobs(f.task.id)).toMatchObject([{ id: job.id, status: 'queued' }]);

      const next = reviewer(f);
      try {
        await next.worker.tick();
        await vi.waitFor(() => expect(next.run).toHaveBeenCalledOnce());
        expect(next.run.mock.calls[0][0].task.review?.id).toBe('123');
        expect(next.run.mock.calls[0][0].signal.aborted).toBe(false);
        expect(f.posts).toHaveLength(1);
      } finally {
        await next.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  { mode: 'stop', entry: 'verify', moves: true, recovered: false },
  { mode: 'stop', entry: 'verify', moves: true, recovered: true },
  { mode: 'stop', entry: 'verify', moves: true, recovered: true, retryDraft: true },
  { mode: 'pause', entry: 'retry', moves: true, recovered: true, retryDraft: true },
  { mode: 'stop', entry: 'retry', moves: false, recovered: true, retryDraft: true },
  { mode: 'pause', entry: 'retry', moves: true, recovered: false },
  { mode: 'stop', entry: 'retry', moves: true, recovered: false },
  { mode: 'pause', entry: 'verify', moves: false, recovered: false },
  { mode: 'stop', entry: 'verify', moves: false, recovered: false },
  {
    mode: 'stop',
    entry: 'verify',
    moves: true,
    recovered: true,
    retryDraft: true,
    prRead: 2,
  },
  {
    mode: 'none',
    entry: 'retry',
    moves: true,
    recovered: true,
    retryDraft: true,
    prRead: 2,
  },
  {
    mode: 'none',
    entry: 'retry',
    moves: false,
    recovered: true,
    retryDraft: true,
    prRead: 2,
  },
  {
    mode: 'none',
    entry: 'retry',
    moves: true,
    recovered: true,
    retryDraft: true,
    prRead: 3,
  },
] as const)(
  'retains the merge base read during interruption %j',
  async ({ mode, entry, moves, recovered, ...options }) => {
    const f = await reviewFixture();
    try {
      if (recovered) {
        await f.engine.review(f.task.id);
        f.options.hidden = false;
        f.due();
        await f.engine.review(f.task.id);
        expect(f.store.activeJobs(f.task.id)).toMatchObject([{ kind: 'review' }]);
      } else {
        await holdEarlyPublication(f);
      }
      if ('retryDraft' in options) {
        const first = reviewer(f);
        try {
          await first.worker.tick();
          await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
        } finally {
          await first.worker.stop();
        }
        await f.engine.review(f.task.id, true);
        expect(f.store.getTask(f.task.id).reviewAdmission).toBeUndefined();
      }
      const base = f.remote.base;
      const advanced = 'c'.repeat(40);
      const merged = {
        state: 'merged' as const,
        mergeCommit: 'f'.repeat(40),
        checks: 'passing' as const,
      };
      if (!recovered) Object.assign(f.remote, merged);
      vi.mocked(f.github.targetAdvanced).mockImplementation(
        async (_ref, from, to) => from === base && to === advanced,
      );
      const verify = () =>
        entry === 'retry'
          ? f.engine.review(f.task.id, true)
          : f.engine.action(f.task.id, 'verify-merge');
      if (!recovered) await verify();
      f.restart();

      const started = pendingResponse<void>();
      const response = pendingResponse<typeof f.remote>();
      const getPR = vi.mocked(f.github.getPR);
      const prRead = 'prRead' in options ? (options.prRead ?? 1) : 1;
      for (let read = 1; read < prRead; read++)
        getPR.mockImplementationOnce(getPR.getMockImplementation()!);
      getPR.mockImplementationOnce(() => {
        started.resolve();
        return response.promise;
      });
      const first = reviewer(f);
      try {
        await first.worker.tick();
        await started.promise;
        if (recovered) {
          f.reviews[0].state = 'COMMENTED';
          f.comments.push({ id: 456, body: '**Original finding**', html_url: f.task.ref.url });
        }
        const interruption =
          mode === 'stop'
            ? first.worker.stop()
            : mode === 'pause'
              ? f.engine.action(f.task.id, 'pause')
              : undefined;
        await Promise.resolve();
        response.resolve(
          moves
            ? { ...f.remote, ...merged, base: advanced, start: advanced }
            : { ...f.remote, ...(prRead > 1 && merged) },
        );
        await interruption;
        if (mode === 'none')
          await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
      } finally {
        await first.worker.stop();
      }
      f.restart();
      if (recovered) {
        Object.assign(f.remote, merged);
        if (mode === 'pause') await f.engine.action(f.task.id, 'resume');
        // Let the recovered review discover that the PR was merged before explicitly retrying.
        const held = reviewer(f);
        try {
          await held.worker.tick();
          await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
          expect(held.run).not.toHaveBeenCalled();
        } finally {
          await held.worker.stop();
        }
      } else {
        expect(first.run).not.toHaveBeenCalled();
      }
      let pausedOnOldBase = false;
      if (mode === 'pause') {
        try {
          await f.engine.action(f.task.id, 'resume');
        } catch (error) {
          expect(error).toMatchObject({ code: 'merge_unconfirmed' });
          expect(moves).toBe(true);
          pausedOnOldBase = true;
        }
      }
      const next = reviewer(f);
      next.run.mockResolvedValue({
        status: 'completed',
        summary: 'Verified external merge',
        checkedHead: f.remote.head,
        verifiedCommentIds: ['456'],
      });
      try {
        if (!pausedOnOldBase) {
          if (!f.store.activeJobs(f.task.id).length) await verify();
          await next.worker.tick();
        }
        if (moves) {
          await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
          expect(next.run).not.toHaveBeenCalled();
          expect(f.store.getTask(f.task.id).state).not.toBe('complete');
          Object.assign(f.remote, { base: advanced, start: advanced });
          if (pausedOnOldBase) await f.engine.action(f.task.id, 'resume');
          else await verify();
          await next.worker.tick();
        }
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: 'complete',
            verifiedMerge: { base: moves ? advanced : base },
          }),
        );
        expect(next.run).toHaveBeenCalledOnce();
        expect(next.run.mock.calls[0][0].task.revision?.base).toBe(moves ? advanced : base);
        expect(first.run).not.toHaveBeenCalled();
        expect(f.posts).toHaveLength(1);
      } finally {
        await next.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['read_review', 1, 'verify-merge', true],
  ['read_review', 2, 'retry', true],
  ['set_summary', 1, 'retry', true],
  ['set_summary', 2, 'verify-merge', true],
  ['set_summary', 2, 'retry', false],
  ['publish', 2, 'verify-merge', true],
  ['publication sources', 1, 'verify-merge', true],
  ['report', 1, 'verify-merge', true],
] as const)(
  'retains the merge base observed by %s on PR read %i via %s (advanced=%s)',
  async (tool, read, entry, moves) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const review = reviewer(f);
      try {
        await review.worker.tick();
        await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
      } finally {
        await review.worker.stop();
      }
      await f.engine.review(f.task.id, true);
      f.restart();

      const base = f.remote.base;
      const advanced = 'c'.repeat(40);
      const merged = {
        state: 'merged' as const,
        mergeCommit: 'f'.repeat(40),
        checks: 'passing' as const,
      };
      vi.mocked(f.github.targetAdvanced).mockImplementation(
        async (_ref, from, to) => from === base && to === advanced,
      );
      const publishing = tool === 'publish' || tool === 'publication sources';
      const publishNatively = () => {
        f.reviews[0].state = 'COMMENTED';
        f.comments.push({ id: 456, body: '**Original finding**', html_url: f.task.ref.url });
      };
      let observed = false;
      const observeMerge = () => {
        const getPR = vi.mocked(f.github.getPR);
        if (read === 2) getPR.mockImplementationOnce(getPR.getMockImplementation()!);
        getPR.mockImplementationOnce(async () => {
          observed = true;
          if (publishing || tool === 'report') publishNatively();
          return {
            ...f.remote,
            ...merged,
            ...(moves && { base: advanced, start: advanced }),
          };
        });
      };
      const analyzing = reviewer(f);
      const outcome = pendingResponse<unknown>();
      const isTool = tool === 'set_summary' || tool === 'read_review';
      analyzing.run.mockImplementationOnce(async (input) => {
        if (publishing)
          return { status: 'completed', checkedHead: f.remote.head, summary: 'Reviewed' };
        observeMerge();
        if (isTool) {
          const args = tool === 'set_summary' ? { body: 'Reviewed' } : {};
          try {
            outcome.resolve(await input.onTool(tool, args, 'observe-merge'));
          } catch (error) {
            outcome.reject(error as Error);
          }
          publishNatively();
        }
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'PR merged' };
      });
      const rejected = isTool
        ? expect(outcome.promise).rejects.toMatchObject({ code: 'draft_changed' })
        : undefined;
      try {
        await analyzing.worker.tick();
        await rejected;
        await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
      } finally {
        await analyzing.worker.stop();
      }
      if (publishing) {
        expect(f.store.getTask(f.task.id).state).toBe('awaiting_publication');
        if (tool === 'publish') {
          const broker = f.engine.broker;
          const publish = broker.publish.bind(broker);
          vi.spyOn(broker, 'publish').mockImplementationOnce(async (...args) => {
            observeMerge();
            return publish(...args);
          });
        } else observeMerge();
        await expect(f.engine.publish(f.task.id)).rejects.toMatchObject({ code: 'draft_changed' });
      }
      expect(observed).toBe(true);

      f.restart();
      Object.assign(f.remote, merged);
      const verify = () =>
        entry === 'retry'
          ? f.engine.review(f.task.id, true)
          : f.engine.action(f.task.id, 'verify-merge');
      const next = reviewer(f);
      next.run.mockResolvedValue({
        status: 'completed',
        checkedHead: f.remote.head,
        summary: 'Verified external merge',
        verifiedCommentIds: ['456'],
      });
      try {
        await verify();
        await next.worker.tick();
        if (moves) {
          await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
          expect(next.run).not.toHaveBeenCalled();
          expect(f.store.getTask(f.task.id).state).not.toBe('complete');
          Object.assign(f.remote, { base: advanced, start: advanced });
          await verify();
          await next.worker.tick();
        }
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: 'complete',
            verifiedMerge: { base: moves ? advanced : base },
          }),
        );
        expect(next.run).toHaveBeenCalledOnce();
        expect(next.run.mock.calls[0][0].task.revision?.base).toBe(moves ? advanced : base);
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await next.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['passing', 'pending', 'missing', 'failing', 'conflict'] as const)(
  'requires explicit retry for a publication while the recovered review waits for CI (%s)',
  async (checks) => {
    const f = await reviewFixture();
    try {
      f.enableAutoMerge();
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      const before = reviewer(f);
      before.prepare.mockImplementationOnce(async () => {
        f.remote.checks = 'pending';
        return '/tmp';
      });
      try {
        await before.worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id).state).toBe('awaiting_review_checks'),
        );
        expect(before.run).not.toHaveBeenCalled();
      } finally {
        await before.worker.stop();
      }
      f.reviews[0].state = 'COMMENTED';
      f.comments.push({ id: 456, body: '**Published manually**', html_url: f.task.ref.url });
      f.remote.checks = checks === 'conflict' ? 'passing' : checks;
      f.remote.mergeConflict = checks === 'conflict';
      f.restart();
      const after = reviewer(f);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
      const poll = () => {
        // A tick in the same millisecond does not poll, even with pollMs set to zero.
        clock.mockReturnValue(Date.now() + 1);
        return after.worker.tick();
      };
      try {
        if (checks === 'passing') {
          vi.mocked(f.github.getPR).mockRejectedValueOnce(
            new AppError('provider_503', 'PR read failed'),
          );
          await poll();
          expect(f.store.getTask(f.task.id)).toMatchObject({ state: 'awaiting_review_checks' });
          const reads = vi.mocked(f.github.getPR).mock.calls.length;
          await after.worker.tick();
          expect(f.github.getPR).toHaveBeenCalledTimes(reads);
          f.options.missing = 'comments';
          await poll();
          expect(f.store.getTask(f.task.id)).toMatchObject({ state: 'awaiting_review_checks' });
          expect(f.store.getTask(f.task.id).mergeVerificationRequest).toBeUndefined();
          f.options.missing = undefined;
        }
        await poll();
        const held = f.store.getTask(f.task.id);
        expect(held).toMatchObject({
          state: 'needs_input',
          round: 1,
          review: { id: '123' },
          snapshot: {
            status: 'published',
            comments: [{ id: '456', body: '**Published manually**' }],
          },
        });
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
        expect(after.run).not.toHaveBeenCalled();
        expect(f.writeAttempts).toEqual(['POST']);

        f.remote.checks = 'passing';
        f.remote.mergeConflict = false;
        await f.engine.review(f.task.id, true);
        await after.worker.tick();
        await vi.waitFor(() => expect(after.run).toHaveBeenCalledTimes(1));
        expect(after.run.mock.calls[0][0].task).toMatchObject({ round: 2, review: { id: '124' } });
        expect(f.writeAttempts).toEqual(['POST', 'POST']);
      } finally {
        clock.mockRestore();
        await after.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['on discovery', 'after parking'] as const)(
  'exposes red CI for the unchanged recovered draft %s',
  async (timing) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      if (timing === 'after parking') {
        const before = reviewer(f);
        before.prepare.mockImplementationOnce(async () => {
          f.remote.checks = 'pending';
          return '/tmp';
        });
        try {
          await before.worker.tick();
          await vi.waitFor(() =>
            expect(f.store.getTask(f.task.id).state).toBe('awaiting_review_checks'),
          );
        } finally {
          await before.worker.stop();
        }
      }
      f.remote.checks = 'failing';
      f.restart();
      const after = reviewer(f);
      try {
        await after.worker.tick();
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'needs_input',
          round: 1,
          review: { id: '123' },
          reason: expect.stringContaining('Resolve the failing checks'),
        });
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
        expect(f.writeAttempts).toEqual(['POST']);
        f.remote.checks = 'passing';
        await f.engine.review(f.task.id, true);
        await after.worker.tick();
        await vi.waitFor(() => expect(after.run).toHaveBeenCalledTimes(1));
        expect(after.run.mock.calls[0][0].task).toMatchObject({ round: 1, review: { id: '123' } });
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await after.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['before binding', 'confirmed'],
  ['before binding', 'unconfirmed'],
  ['before launch', 'confirmed'],
  ['before launch', 'unconfirmed'],
  ['before launch', 'retargeted during confirmation'],
] as const)(
  'preserves the recovered review while reconciling a saved fix %s (%s)',
  async (timing, receipt) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      if (timing === 'before launch') await f.engine.review(f.task.id);

      const task = f.store.getTask(f.task.id);
      const saved = '9'.repeat(40);
      const author = f.store.enqueue(task, 'author', 'fix', 'Earlier correction');
      f.store.saveJob({ ...author, status: 'completed' });
      f.store.event(
        task.id,
        'author.fixes_saved',
        {
          revision: { ...task.revision, head: '8'.repeat(40) },
          head: saved,
          branch: f.remote.branch,
          targetBranch: f.remote.targetBranch,
        },
        author.id,
      );
      f.store.event(task.id, 'author.submitted', { head: saved, pushed: true });
      if (receipt !== 'unconfirmed')
        f.store.event(task.id, 'revision.changed', { revision: { ...task.revision, head: saved } });
      f.store.saveTask({ ...task, pendingAuthorHead: saved });
      f.restart();
      if (receipt === 'retargeted during confirmation')
        vi.mocked(f.github.targetAdvanced).mockImplementationOnce(async () => {
          f.remote.targetBranch = 'release';
          return true;
        });

      const { worker, run } = reviewer(f);
      try {
        await worker.tick();
        if (receipt === 'retargeted during confirmation') {
          await vi.waitFor(() => expect(f.store.getTask(task.id).state).toBe('needs_input'));
          expect(run).not.toHaveBeenCalled();
        } else {
          await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
          expect(run.mock.calls[0][0].task).toMatchObject({ round: 1, review: { id: '123' } });
        }
        const current = f.store.getTask(task.id);
        expect(current.pendingAuthorHead).toBe(receipt === 'confirmed' ? undefined : saved);
        expect(
          f.store.events(task.id).filter((event) => event.type === 'author.confirmed_fix_included'),
        ).toHaveLength(receipt === 'confirmed' ? 1 : 0);
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['passing', 'pending', 'missing', 'failing'] as const)(
  'reserves the final review round only when CI admits the successor (%s)',
  async (checks) => {
    const f = await reviewFixture();
    try {
      await holdEarlyPublication(f);
      const task = f.store.getTask(f.task.id);
      f.store.saveTask({ ...task, reviewRoundLimit: 2 });
      f.remote.checks = checks;
      const clarification = 'Owner rollout checklist';
      await f.engine.review(task.id, true, clarification);
      if (checks !== 'passing') {
        expect.soft(f.store.getTask(task.id).round).toBe(1);
        expect(f.writeAttempts).toEqual(['POST']);
      }
      f.remote.checks = 'passing';
      f.restart();
      const { worker, run } = reviewer(f);
      try {
        await vi.waitFor(async () => {
          await worker.tick();
          expect(run).toHaveBeenCalledTimes(1);
        });
        expect(run.mock.calls[0][0]).toMatchObject({
          job: { kind: 'review' },
          task: {
            round: 2,
            reviewRoundLimit: 2,
            review: { id: '124' },
            latestClarification: { text: clarification },
          },
        });
        expect(f.writeAttempts).toEqual(['POST', 'POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['immediate', 'after a 503'] as const)(
  'retains authorized retry and clarification at the review limit (%s)',
  async (timing) => {
    const f = await reviewFixture();
    try {
      await holdEarlyPublication(f);
      const task = f.store.getTask(f.task.id);
      f.store.saveTask({ ...task, reviewRoundLimit: 1 });
      if (timing === 'after a 503')
        vi.mocked(f.github.getPR).mockRejectedValueOnce(
          new AppError('provider_503', 'First read failed'),
        );
      const clarification = 'Owner rollout checklist';
      await f.engine.review(task.id, true, clarification);
      if (timing === 'after a 503') {
        f.due();
        await f.engine.review(task.id);
      }
      expect(f.store.getTask(task.id)).toMatchObject({
        state: 'paused',
        round: 1,
        review: { id: '123' },
      });
      expect
        .soft(f.store.getTask(task.id).mergeVerificationRequest)
        .toMatchObject({ kind: 'retry', clarification });
      f.restart();
      f.store.saveTask({ ...f.store.getTask(task.id), reviewRoundLimit: 2 });
      await f.engine.action(task.id, 'resume');
      const { worker, run } = reviewer(f);
      try {
        await worker.tick();
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
        expect(run.mock.calls[0][0]).toMatchObject({
          job: { kind: 'review' },
          task: { round: 2, review: { id: '124' }, latestClarification: { text: clarification } },
        });
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['edited', 'immediate'],
  ['unavailable', 'immediate'],
  ['edited', 'deferred'],
  ['unavailable', 'deferred'],
] as const)(
  'rechecks recovered published findings before the CI worker (%s, %s)',
  async (condition, timing) => {
    const f = await reviewFixture();
    try {
      await holdEarlyPublication(f);
      f.remote.checks = 'failing';
      if (timing === 'deferred')
        vi.mocked(f.github.getPR).mockRejectedValueOnce(
          new AppError('provider_503', 'First read failed'),
        );
      await f.engine.review(f.task.id, true);
      if (timing === 'deferred') {
        f.due();
        await f.engine.review(f.task.id);
      }
      expect(f.store.activeJobs(f.task.id)).toMatchObject([{ kind: 'fix' }]);
      f.comments[0].body = 'Fresh **requirement**';
      if (condition === 'unavailable') f.options.missing = 'comments';
      const { worker, run } = reviewer(f);
      try {
        await worker.tick();
        if (condition === 'unavailable') {
          await vi.waitFor(() =>
            expect(f.store.activeJobs(f.task.id)).toMatchObject([
              { kind: 'fix', status: 'queued', notBefore: expect.any(String) },
            ]),
          );
          expect(run).not.toHaveBeenCalled();
          const [job] = f.store.activeJobs(f.task.id);
          f.store.saveJob({ ...job, notBefore: undefined });
          f.options.missing = undefined;
          await worker.tick();
        }
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
        const input = run.mock.calls[0][0];
        expect(input.task.feedback?.comments).toMatchObject([
          { id: '456', body: 'Fresh **requirement**' },
        ]);
        expect(input.prompt).toContain('Fresh **requirement**');
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['merge request', 'missing'],
  ['merge admission', 'replaced'],
  ['merge request', 'pending'],
  ['open retry', 'missing'],
  ['CI repair', 'replaced'],
  ['conflict repair', 'missing'],
  ['CI poll', 'pending'],
] as const)(
  'preserves known publication across %s with a successful but %s response',
  async (phase, response) => {
    const f = await reviewFixture();
    try {
      if (phase === 'conflict repair') f.enableAutoMerge();
      await holdEarlyPublication(f);
      const merged = phase.startsWith('merge');
      if (merged) {
        f.remote.state = 'merged';
        f.remote.mergeCommit = 'f'.repeat(40);
      }
      if (phase === 'CI repair') f.remote.checks = 'failing';
      if (phase === 'CI poll') f.remote.checks = 'pending';
      if (phase === 'conflict repair') f.remote.mergeConflict = true;
      const request = () =>
        merged ? f.engine.action(f.task.id, 'verify-merge') : f.engine.review(f.task.id, true);
      const queuedFirst = ['merge admission', 'CI repair', 'conflict repair', 'CI poll'].includes(
        phase,
      );
      if (queuedFirst) await request();

      const original = f.comments[0];
      f.comments.splice(0, 1, ...(response === 'replaced' ? [{ ...original, id: 789 }] : []));
      if (response === 'pending') f.reviews[0].state = 'PENDING';
      if (!queuedFirst) await request();
      f.restart();
      const { worker, run } = reviewer(f);
      try {
        if (merged)
          run.mockResolvedValue({
            status: 'completed',
            checkedHead: f.remote.head,
            summary: 'Checked',
            verifiedCommentIds: [],
          });
        await worker.tick();
        await vi.waitFor(() => {
          const task = f.store.getTask(f.task.id);
          const jobs = f.store.activeJobs(f.task.id);
          expect(
            task.state !== 'complete' &&
              (task.state === 'queued' ||
                jobs.some((job) => job.status === 'queued' && job.notBefore)),
          ).toBe(true);
        });
        expect(run).not.toHaveBeenCalled();
        const held = f.store.getTask(f.task.id);
        const saved = phase === 'conflict repair' ? held.feedback : held.snapshot;
        expect(saved).toMatchObject({
          status: 'published',
          comments: [{ id: '456', body: original.body }],
        });
        expect(f.writeAttempts).toEqual(['POST']);

        f.reviews[0].state = 'COMMENTED';
        const restored = [
          {
            ...original,
            body: 'Restored **current** Markdown',
          },
        ];
        if (response === 'replaced') restored.push({ ...original, id: 789 });
        f.comments.splice(0, f.comments.length, ...restored);
        if (phase === 'CI poll') f.remote.checks = 'passing';
        const [pending] = f.store.activeJobs(f.task.id);
        if (pending?.notBefore) f.store.saveJob({ ...pending, notBefore: undefined });
        else f.due();
        await worker.tick();
        if (phase === 'conflict repair') {
          await vi.waitFor(() =>
            expect(f.store.getTask(f.task.id)).toMatchObject({
              state: 'queued',
              feedbackRecheckReview: { id: '123' },
            }),
          );
          expect(run).not.toHaveBeenCalled();
          expect(f.writeAttempts).toEqual(['POST']);
          await worker.tick();
        }
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
        const input = run.mock.calls[0][0];
        if (phase === 'conflict repair') expect(input.job.kind).toBe('review');
        expect(merged ? input.task.snapshot : input.task.feedback).toMatchObject({
          comments: restored.map(({ id, body }) => ({ id: String(id), body })),
        });
        if (merged)
          await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['immediate', 'deferred'] as const)(
  'retains clarification after a CI fix is saved and submitted (%s)',
  async (timing) => {
    const f = await reviewFixture();
    try {
      await holdEarlyPublication(f);
      const task = f.store.getTask(f.task.id);
      f.store.saveTask({ ...task, latestClarification: { text: 'Superseded checklist' } });
      f.remote.checks = 'failing';
      if (timing === 'deferred')
        vi.mocked(f.github.getPR).mockRejectedValueOnce(
          new AppError('provider_503', 'PR read failed'),
        );
      const clarification = 'Owner rollout checklist';
      await f.engine.review(task.id, true, clarification);
      if (timing === 'deferred') f.due();
      const ci = reviewer(f);
      const head = 'e'.repeat(40);
      vi.spyOn(ci.workspaces, 'commitFix').mockResolvedValue(head);
      ci.run.mockResolvedValue({
        status: 'completed',
        checkedHead: f.remote.head,
        summary: 'Fixed CI',
      });
      try {
        await ci.worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(task.id)).toMatchObject({
            state: 'awaiting_push',
            pendingAuthorHead: head,
          }),
        );
        expect.soft(ci.run.mock.calls[0][0].task.latestClarification?.text).toBe(clarification);
      } finally {
        await ci.worker.stop();
      }
      f.restart();
      await f.engine.submitSavedFix(task.id, async (_task, saved) => {
        expect(saved).toBe(head);
        Object.assign(f.remote, { head, checks: 'passing' });
      });
      f.restart();
      const next = reviewer(f);
      try {
        await next.worker.tick();
        await vi.waitFor(() => expect(next.run).toHaveBeenCalledTimes(1));
        expect(next.run.mock.calls[0][0]).toMatchObject({
          job: { kind: 'review' },
          task: {
            revision: { head },
            review: { id: '124' },
            latestClarification: { text: clarification },
            feedback: { comments: [{ id: '456' }] },
          },
        });
        expect(next.run.mock.calls[0][0].prompt).toContain(clarification);
        expect(f.writeAttempts).toEqual(['POST', 'POST']);
      } finally {
        await next.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['first staged read', 'before POST'] as const)(
  'releases an unsent last round when red CI appears at %s',
  async (timing) => {
    const f = await reviewFixture();
    try {
      await holdEarlyPublication(f);
      const task = f.store.getTask(f.task.id);
      f.store.saveTask({ ...task, reviewRoundLimit: 2 });
      let stagedReads = 0;
      vi.mocked(f.github.getPR).mockImplementation(async () => {
        if (
          f.store.getTask(task.id).draftStart &&
          ++stagedReads >= (timing === 'first staged read' ? 1 : 2)
        )
          f.remote.checks = 'failing';
        return { ...f.remote };
      });
      await f.engine.review(task.id, true, 'Owner rollout checklist');
      if (f.store.getTask(task.id).state === 'queued') {
        f.due();
        await f.engine.review(task.id);
      }
      expect.soft(f.store.getTask(task.id)).toMatchObject({ state: 'fixing', round: 1 });
      expect(f.writeAttempts).toEqual(['POST']);
      vi.mocked(f.github.getPR).mockImplementation(async () => ({ ...f.remote }));
      f.remote.checks = 'passing';
      f.restart();
      const { worker, run } = reviewer(f);
      try {
        await vi.waitFor(async () => {
          await worker.tick();
          expect(run).toHaveBeenCalledTimes(1);
        });
        expect(run.mock.calls[0][0]).toMatchObject({
          job: { kind: 'review' },
          task: {
            round: 2,
            reviewRoundLimit: 2,
            review: { id: '124' },
            latestClarification: { text: 'Owner rollout checklist' },
          },
        });
        expect(f.writeAttempts).toEqual(['POST', 'POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  'before retry',
  'during pending CI',
  'during missing CI after 503',
  'retargeted',
] as const)('takes an authorized retry to external merge verification %s', async (timing) => {
  const f = await reviewFixture();
  try {
    await holdEarlyPublication(f);
    const merge = () =>
      Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40), checks: 'passing' });
    if (timing === 'before retry') merge();
    else f.remote.checks = timing === 'during missing CI after 503' ? 'missing' : 'pending';
    if (timing === 'during missing CI after 503')
      vi.mocked(f.github.getPR).mockRejectedValueOnce(
        new AppError('provider_503', 'First read failed'),
      );
    const clarification = 'Verify rollout';
    await f.engine.review(f.task.id, true, clarification);
    if (timing !== 'before retry') {
      if (timing === 'during missing CI after 503') {
        f.due();
        await f.engine.review(f.task.id);
      }
      expect(f.store.getTask(f.task.id).state).toBe('awaiting_review_checks');
      merge();
      if (timing === 'retargeted') f.remote.targetBranch = 'release';
    }
    f.restart();
    const { worker, run } = reviewer(f);
    try {
      await worker.tick();
      if (timing === 'retargeted') {
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'needs_input',
          review: { id: '123' },
        });
        expect(run).not.toHaveBeenCalled();
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
      } else {
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
        expect(run.mock.calls[0][0]).toMatchObject({
          job: { kind: 'verify_merge' },
          task: { review: { id: '123' }, latestClarification: { text: clarification } },
        });
      }
      expect(f.writeAttempts).toEqual(['POST']);
    } finally {
      await worker.stop();
    }
  } finally {
    f.close();
  }
});

it.each(['passing', 'pending', 'missing', 'failing'] as const)(
  'rechecks the CI failure after preparing the worktree (%s)',
  async (checks) => {
    const f = await reviewFixture();
    try {
      await holdEarlyPublication(f);
      f.remote.checks = 'failing';
      f.remote.checkDetails = [{ name: 'Old failure', status: 'failure' }];
      await f.engine.review(f.task.id, true, 'Owner rollout checklist');
      const { worker, prepare, run } = reviewer(f);
      prepare.mockImplementationOnce(async () => {
        f.remote.checks = checks;
        f.remote.checkDetails =
          checks === 'failing' ? [{ name: 'Current failure', status: 'failure' }] : [];
        return '/tmp';
      });
      try {
        await worker.tick();
        if (checks === 'failing') {
          await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
          expect(run.mock.calls[0][0].prompt).toContain('Current failure');
          expect(run.mock.calls[0][0].prompt).not.toContain('Old failure');
        } else {
          await vi.waitFor(() =>
            expect(f.store.getTask(f.task.id)).toMatchObject({
              state: 'awaiting_review_checks',
              pr: { checks },
            }),
          );
          expect(run).not.toHaveBeenCalled();
          if (checks === 'passing') {
            await vi.waitFor(async () => {
              await worker.tick();
              expect(run).toHaveBeenCalledTimes(1);
            });
            expect(run.mock.calls[0][0]).toMatchObject({
              job: { kind: 'review' },
              task: { latestClarification: { text: 'Owner rollout checklist' } },
            });
          }
        }
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['published', 'verify-merge', 'unbound'],
  ['published', 'retry', 'unbound'],
  ['published', 'open', 'unbound'],
  ['draft', 'verify-merge', 'unbound'],
  ['draft', 'open', 'unbound'],
  ['draft', 'verify-merge', 'bound'],
  ['draft', 'open', 'bound'],
] as const)(
  'preserves a %s observation on the original review (%s, %s)',
  async (status, route, binding) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      if (status === 'published') f.reviews[0].state = 'COMMENTED';
      f.comments.push({ id: 456, body: '**Known note**', html_url: f.task.ref.url });
      f.due();
      if (binding === 'unbound')
        vi.mocked(f.github.getPR)
          .mockResolvedValueOnce({ ...f.remote })
          .mockRejectedValueOnce(new AppError('provider_503', 'The last PR read failed'));
      await f.engine.review(f.task.id);
      expect(f.store.getTask(f.task.id)).toMatchObject({
        state: binding === 'unbound' ? 'queued' : 'needs_input',
        snapshot: { status, comments: [{ id: '456' }] },
      });
      expect(f.store.getTask(f.task.id).review?.id).toBe(binding === 'unbound' ? undefined : '123');
      f.restart();
      if (binding === 'unbound') f.due();
      if (route !== 'open')
        Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
      f.options.incompleteComments = true;
      if (route === 'verify-merge') await f.engine.action(f.task.id, 'verify-merge');
      else await f.engine.review(f.task.id, true);
      const waitingJob = binding === 'bound' && route !== 'open';
      expect(f.store.getTask(f.task.id)).toMatchObject({
        state: waitingJob ? 'reviewing' : 'queued',
        snapshot: { status, comments: [{ id: '456', body: '**Known note**' }] },
      });
      if (waitingJob)
        expect(f.store.activeJobs(f.task.id)).toMatchObject([
          { kind: 'verify_merge', status: 'queued', notBefore: expect.any(String) },
        ]);
      else expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
      f.restart();
      if (!waitingJob) f.due();
      f.options.incompleteComments = false;
      f.comments[0].body = '**Current note**';
      if (route === 'open') {
        await f.engine.review(f.task.id);
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'needs_input',
          review: { id: '123' },
          snapshot: { comments: [{ id: '456', body: '**Current note**' }] },
        });
      } else if (status === 'published') {
        const { worker, run } = reviewer(f);
        run.mockResolvedValue({
          status: 'completed',
          checkedHead: f.remote.head,
          summary: 'Checked',
          verifiedCommentIds: [],
        });
        try {
          await worker.tick();
          await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
          expect(run).toHaveBeenCalledTimes(1);
          expect(run.mock.calls[0][0].task.snapshot?.comments).toMatchObject([
            { id: '456', body: '**Current note**' },
          ]);
        } finally {
          await worker.stop();
        }
      }
      expect(f.writeAttempts).toEqual(['POST']);
    } finally {
      f.close();
    }
  },
);

it.each(['draft recovery', 'external merge'] as const)(
  'keeps an observation across an interrupted control GET during %s',
  async (route) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.reviews[0].state = 'COMMENTED';
      f.comments.push({ id: 456, body: 'Original **note**', html_url: f.task.ref.url });
      f.due();
      const merge = () => Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
      if (route === 'external merge') merge();
      let captured: string | undefined;
      vi.mocked(f.github.getPR)
        .mockResolvedValueOnce({ ...f.remote })
        .mockImplementationOnce(async () => {
          captured = f.capture();
          throw new AppError('provider_503', 'Control GET did not return before restart');
        });
      if (route === 'external merge') await f.engine.action(f.task.id, 'verify-merge');
      else await f.engine.review(f.task.id);
      expect(captured).toBeDefined();
      f.restart(captured);
      merge();
      f.options.incompleteComments = true;
      await f.engine.action(f.task.id, 'verify-merge');
      expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
      f.due();
      f.options.incompleteComments = false;
      f.comments[0].body = 'Fresh **note**';
      await f.engine.action(f.task.id, 'verify-merge');
      const { worker, run } = reviewer(f);
      run.mockResolvedValue({
        status: 'completed',
        summary: 'Checked the merge',
        checkedHead: f.remote.head,
        verifiedCommentIds: [],
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
        expect(run).toHaveBeenCalledTimes(1);
        expect(run.mock.calls[0][0].task.snapshot?.comments).toMatchObject([
          { id: '456', body: 'Fresh **note**' },
        ]);
      } finally {
        await worker.stop();
      }
      expect(f.writeAttempts).toEqual(['POST']);
    } finally {
      f.close();
    }
  },
);

it('keeps owner edits observed before the control GET at reviewer admission', async () => {
  const f = await reviewFixture();
  try {
    await f.engine.review(f.task.id);
    f.options.hidden = false;
    f.due();
    await f.engine.review(f.task.id);
    const placeholder = f.reviews[0].body;
    f.reviews[0].body = 'Owner **edits**\n\n' + placeholder;
    let observed = false;
    let captured: string | undefined;
    const read = f.github.getReview.bind(f.github);
    vi.spyOn(f.github, 'getReview').mockImplementation(async (...args) => {
      const snapshot = await read(...args);
      observed = true;
      return snapshot;
    });
    vi.mocked(f.github.getPR).mockImplementation(async () => {
      if (observed && !captured) {
        captured = f.capture();
        throw new AppError('provider_503', 'Interrupted after reading owner edits');
      }
      return { ...f.remote };
    });
    const initial = reviewer(f);
    try {
      await initial.worker.tick();
      await vi.waitFor(() => expect(captured).toBeDefined());
      expect(initial.run).not.toHaveBeenCalled();
    } finally {
      await initial.worker.stop();
    }
    f.restart(captured);
    const [queued] = f.store.activeJobs(f.task.id);
    f.store.saveJob({ ...queued, notBefore: undefined });
    f.reviews[0].body = placeholder;
    const retry = reviewer(f);
    try {
      await retry.worker.tick();
      await vi.waitFor(() =>
        expect(f.store.activeJobs(f.task.id)).toMatchObject([
          { kind: 'review', status: 'queued', notBefore: expect.any(String) },
        ]),
      );
      expect(retry.run).not.toHaveBeenCalled();
      expect(f.store.getTask(f.task.id).snapshot?.body).toContain('Owner **edits**');
      f.reviews[0].body = 'Current owner **edits**\n\n' + placeholder;
      const [deferred] = f.store.activeJobs(f.task.id);
      f.store.saveJob({ ...deferred, notBefore: undefined });
      await retry.worker.tick();
      await vi.waitFor(() =>
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'needs_input',
          snapshot: { body: expect.stringContaining('Current owner **edits**') },
        }),
      );
      expect(retry.run).not.toHaveBeenCalled();
    } finally {
      await retry.worker.stop();
    }
  } finally {
    f.close();
  }
});

it.each(['unbound', 'bound', 'unchanged'] as const)(
  'compares recovered draft Markdown before admitting the reviewer (%s)',
  async (binding) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      const placeholder = f.reviews[0].body;
      f.options.hidden = false;
      if (binding !== 'unchanged') f.reviews[0].body = 'Owner **rollout notes**\n\n' + placeholder;
      f.due();
      if (binding === 'unbound')
        vi.mocked(f.github.getPR)
          .mockResolvedValueOnce({ ...f.remote })
          .mockRejectedValueOnce(new AppError('provider_503', 'Control GET failed'));
      await f.engine.review(f.task.id);
      f.restart();
      if (binding === 'unbound') f.due();
      f.reviews[0].body = placeholder;
      if (binding !== 'unchanged') await f.engine.review(f.task.id, true);
      const { worker, run } = reviewer(f);
      try {
        await worker.tick();
        if (binding === 'unchanged') await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
        else {
          expect(run).not.toHaveBeenCalled();
          expect(f.store.getTask(f.task.id).snapshot?.body).toContain('Owner **rollout notes**');
        }
      } finally {
        await worker.stop();
      }
      expect(f.writeAttempts).toEqual(['POST']);
    } finally {
      f.close();
    }
  },
);

it.each(['open', 'merged'] as const)(
  'preserves the first complete dismissed original review on an %s PR',
  async (state) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.reviews[0].state = 'DISMISSED';
      f.reviews[0].body = 'Owner **summary**\n\n' + f.reviews[0].body;
      f.comments.push({ id: 456, body: 'Owner **note**', html_url: f.task.ref.url });
      f.due();
      if (state === 'merged') {
        Object.assign(f.remote, { state, mergeCommit: 'f'.repeat(40) });
        await f.engine.action(f.task.id, 'verify-merge');
      } else await f.engine.review(f.task.id, true);
      f.restart();
      expect(f.store.getTask(f.task.id)).toMatchObject({
        state: 'needs_input',
        reason: expect.stringContaining('dismissed the original review'),
        review: { id: '123' },
        snapshot: {
          dismissed: true,
          body: expect.stringContaining('Owner **summary**'),
          comments: [{ id: '456', body: 'Owner **note**' }],
        },
      });
      expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
    } finally {
      f.close();
    }
  },
);

it('keeps a known publication when completing a reviewer chat reads an incomplete list', async () => {
  const f = await reviewFixture();
  try {
    await holdEarlyPublication(f);
    await f.engine.chat(f.task.id, 'reviewer', 'Explain the original finding');
    const { worker, run } = reviewer(f);
    run.mockImplementationOnce(async (input) => {
      expect(input.job.kind).toBe('chat');
      f.options.incompleteComments = true;
      return { status: 'completed', checkedHead: f.remote.head, summary: 'Explained the finding' };
    });
    try {
      await worker.tick();
      await vi.waitFor(() =>
        expect(f.store.activeJobs(f.task.id)).toMatchObject([
          { kind: 'chat', status: 'queued', notBefore: expect.any(String) },
        ]),
      );
      expect(f.store.getTask(f.task.id).snapshot?.comments).toMatchObject([{ id: '456' }]);
      const [pending] = f.store.activeJobs(f.task.id);
      f.store.saveJob({ ...pending, notBefore: undefined });
      f.options.incompleteComments = false;
      f.comments[0].body = '**Fresh note**';
      await worker.tick();
      await vi.waitFor(() =>
        expect(f.store.getTask(f.task.id).snapshot?.comments).toMatchObject([
          { id: '456', body: '**Fresh note**' },
        ]),
      );
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      await worker.stop();
    }
  } finally {
    f.close();
  }
});

it('checks known findings again when the CI agent reads the review', async () => {
  const f = await reviewFixture();
  try {
    await holdEarlyPublication(f);
    f.remote.checks = 'failing';
    await f.engine.review(f.task.id, true);
    const { worker, run } = reviewer(f);
    run.mockImplementationOnce(async (input) => {
      expect(input.task.feedback?.comments).toMatchObject([{ id: '456' }]);
      f.options.incompleteComments = true;
      await expect(input.onTool('read_review', {}, 'incomplete')).rejects.toMatchObject({
        code: 'github_read_unavailable',
      });
      f.options.incompleteComments = false;
      f.comments[0].body = '**Fresh note**';
      expect(await input.onTool('read_review', {}, 'complete')).toMatchObject({
        comments: [{ id: '456', body: '**Fresh note**' }],
      });
      return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Checked the tool' };
    });
    try {
      await worker.tick();
      await vi.waitFor(() =>
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'needs_input',
          reason: 'Checked the tool',
        }),
      );
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      await worker.stop();
    }
  } finally {
    f.close();
  }
});

it.each(['reviewer chat', 'CI worker'] as const)(
  'retains a new finding first observed through read_review by the %s',
  async (role) => {
    const f = await reviewFixture();
    try {
      await holdEarlyPublication(f);
      if (role === 'reviewer chat')
        await f.engine.chat(f.task.id, 'reviewer', 'Explain the original review');
      else {
        f.remote.checks = 'failing';
        await f.engine.review(f.task.id, true);
      }
      const first = reviewer(f);
      let readBoth = false;
      first.run.mockImplementationOnce(async (input) => {
        f.comments.push({ id: 789, body: 'New **finding**', html_url: f.task.ref.url });
        expect(await input.onTool('read_review', {}, 'full')).toMatchObject({
          comments: [{ id: '456' }, { id: '789' }],
        });
        f.comments.pop();
        if (role === 'CI worker')
          await expect(input.onTool('read_review', {}, 'partial')).rejects.toMatchObject({
            code: 'github_read_unavailable',
          });
        readBoth = true;
        return { status: 'completed', summary: 'Read both findings', checkedHead: f.remote.head };
      });
      try {
        await first.worker.tick();
        await vi.waitFor(() => expect(readBoth).toBe(true));
        await vi.waitFor(() => expect(f.store.jobs(f.task.id).at(-1)?.status).not.toBe('running'));
      } finally {
        await first.worker.stop();
      }
      f.restart();
      // The chat may be parked after its final read. Finish that same job on a complete response.
      const parked = f.store.activeJobs(f.task.id)[0];
      if (role === 'reviewer chat') {
        expect(parked).toMatchObject({ kind: 'chat', notBefore: expect.any(String) });
        f.comments.push({ id: 789, body: 'Latest **finding**', html_url: f.task.ref.url });
        f.store.saveJob({ ...parked, notBefore: undefined });
        const chat = reviewer(f);
        try {
          await chat.worker.tick();
          await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
        } finally {
          await chat.worker.stop();
        }
        f.comments.pop();
      }
      Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40), checks: 'passing' });
      await f.engine.action(f.task.id, 'verify-merge');
      const verify = reviewer(f);
      verify.run.mockResolvedValue({
        status: 'completed',
        checkedHead: f.remote.head,
        summary: 'Checked only one',
        verifiedCommentIds: ['456'],
      });
      try {
        await verify.worker.tick();
        expect(verify.run).not.toHaveBeenCalled();
        f.comments.push({ id: 789, body: 'Latest **finding**', html_url: f.task.ref.url });
        const queued = f.store.activeJobs(f.task.id)[0];
        f.store.saveJob({ ...queued, notBefore: undefined });
        await verify.worker.tick();
        await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
        expect(verify.run).toHaveBeenCalledTimes(1);
        expect(verify.run.mock.calls[0][0].task.snapshot?.comments).toMatchObject([
          { id: '456' },
          { id: '789', body: 'Latest **finding**' },
        ]);
      } finally {
        await verify.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['CI worker', 'reviewer chat', 'conflict repair', 'first reviewer'] as const)(
  'checks original publication applicability inside read_review for the %s',
  async (role) => {
    const f = await reviewFixture();
    try {
      if (role === 'conflict repair') f.enableAutoMerge();
      if (role === 'first reviewer') {
        await f.engine.review(f.task.id);
        f.options.hidden = false;
        f.due();
        await f.engine.review(f.task.id);
      } else await holdEarlyPublication(f);
      if (role === 'reviewer chat')
        await f.engine.chat(f.task.id, 'reviewer', 'Explain the original review');
      else if (role !== 'first reviewer') {
        if (role === 'CI worker') f.remote.checks = 'failing';
        else Object.assign(f.remote, { mergeConflict: true, mergeable: false });
        await f.engine.review(f.task.id, true);
      }
      const { worker, run } = reviewer(f);
      let checked = false;
      run.mockImplementationOnce(async (input) => {
        if (role === 'first reviewer')
          f.comments.push({ id: 456, body: 'Owner **note**', html_url: f.task.ref.url });
        expect(await input.onTool('read_review', {}, 'original')).toMatchObject({
          status: role === 'first reviewer' ? 'draft' : 'published',
          comments: [{ id: '456' }],
        });
        f.options.incompleteComments = true;
        await expect(input.onTool('read_review', {}, 'partial')).rejects.toMatchObject({
          code: 'github_read_unavailable',
        });
        f.options.incompleteComments = false;
        expect(await input.onTool('read_review', {}, 'restored')).toMatchObject({
          comments: [{ id: '456' }],
        });
        const { targetBranch } = f.remote;
        f.remote.targetBranch = 'release';
        await expect(input.onTool('read_review', {}, 'retargeted')).rejects.toMatchObject({
          code: 'draft_changed',
        });
        f.remote.targetBranch = targetBranch;
        f.options.owner = 77;
        await expect(input.onTool('read_review', {}, 'different-account')).rejects.toMatchObject({
          code: 'draft_changed',
        });
        f.options.owner = 12;
        f.reviews[0].user.id = 77;
        await expect(input.onTool('read_review', {}, 'different-owner')).rejects.toMatchObject({
          code: 'draft_changed',
        });
        f.reviews[0].user.id = 12;
        const { commit_id } = f.reviews[0];
        f.reviews[0].commit_id = 'e'.repeat(40);
        await expect(input.onTool('read_review', {}, 'different-commit')).rejects.toMatchObject({
          code: 'draft_changed',
        });
        f.reviews[0].commit_id = commit_id;
        checked = true;
        return { status: 'incomplete', summary: 'Checked tool access', checkedHead: f.remote.head };
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(checked).toBe(true));
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['refused', 'verify-merge'],
  ['uncertain', 'retry'],
  ['accepted', 'open'],
] as const)(
  'passes the original publication to the agent after a %s successor POST (%s)',
  async (outcome, route) => {
    const f = await reviewFixture();
    try {
      await holdEarlyPublication(f);
      f.options.secondPostAccepted = outcome !== 'refused';
      f.options.secondPostStatus =
        outcome === 'refused' ? 422 : outcome === 'uncertain' ? 502 : 200;
      const retry = f.engine.review(f.task.id, true, 'Owner **checklist**');
      if (outcome === 'refused')
        await expect(retry).rejects.toMatchObject({ code: 'provider_422' });
      else await retry;
      f.restart();
      f.comments[0].body = 'Fresh **source finding**';
      if (route !== 'open') {
        Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
        if (route === 'verify-merge') await f.engine.action(f.task.id, 'verify-merge');
        else await f.engine.review(f.task.id, true);
      }
      const { worker, run } = reviewer(f);
      run.mockResolvedValue({
        status: 'completed',
        summary: 'Did not verify the original finding',
        checkedHead: f.remote.head,
        verifiedCommentIds: [],
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
        const input = run.mock.calls[0][0];
        expect(input.task.review?.id).toBe(route === 'open' ? '124' : '123');
        expect(input.prompt).toContain('Owner **checklist**');
        expect(
          (route === 'open' ? input.task.feedback : input.task.snapshot)?.comments,
        ).toMatchObject([{ id: '456', body: 'Fresh **source finding**' }]);
        if (route !== 'open')
          await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
        expect(f.writeAttempts).toEqual(['POST', 'POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['verify-merge', 'bound'],
  ['retry', 'bound'],
  ['verify-merge', 'unbound'],
] as const)(
  'requires fresh original findings with an accepted successor (%s, %s)',
  async (route, binding) => {
    const f = await reviewFixture();
    try {
      await holdEarlyPublication(f);
      f.reviews[0].html_url = f.task.ref.url + '#pullrequestreview-123';
      if (binding === 'unbound') {
        const read = f.github.getReview.bind(f.github);
        vi.spyOn(f.github, 'getReview').mockImplementation(async (...args) => {
          const snapshot = await read(...args);
          if (args[1].id === '124' && f.remote.state === 'open')
            vi.mocked(f.github.getPR).mockRejectedValueOnce(
              new AppError('provider_503', 'Control read failed'),
            );
          return snapshot;
        });
      }
      await f.engine.review(f.task.id, true, 'Verify the owner checklist');
      if (binding === 'bound')
        expect(f.store.getTask(f.task.id)).toMatchObject({ review: { id: '124' } });
      else expect(f.store.getTask(f.task.id).draftStart).toBeDefined();
      f.restart();
      if (binding === 'unbound') f.due();
      Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
      f.comments[0].body = 'Updated **source finding**';
      f.comments.push({ id: 789, body: 'Another **source finding**', html_url: f.task.ref.url });
      const { worker, run } = reviewer(f);
      run.mockResolvedValue({
        status: 'completed',
        checkedHead: f.remote.head,
        summary: 'Only checked one comment',
        verifiedCommentIds: ['456'],
      });
      try {
        if (binding === 'bound') {
          await worker.tick();
          await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
          expect(run).not.toHaveBeenCalled();
        }
        if (route === 'verify-merge') await f.engine.action(f.task.id, route);
        else await f.engine.review(f.task.id, true);
        await worker.tick();
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
        expect(run.mock.calls[0][0].prompt).toContain('#pullrequestreview-123');
        expect(run.mock.calls[0][0].prompt).toContain('Updated **source finding**');
        expect(run.mock.calls[0][0].task.feedback?.comments).toMatchObject([
          { id: '456' },
          { id: '789' },
        ]);
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: 'needs_input',
            reason: expect.stringContaining('not verified all'),
          }),
        );
        expect(f.writeAttempts).toEqual(['POST', 'POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['before successor', 'after refused successor'] as const)(
  'passes fresh publication to the CI worker %s',
  async (timing) => {
    const f = await reviewFixture();
    try {
      await holdEarlyPublication(f);
      if (timing === 'after refused successor') {
        f.options.secondPostStatus = 422;
        f.options.secondPostAccepted = false;
        await expect(f.engine.review(f.task.id, true)).rejects.toMatchObject({
          code: 'provider_422',
        });
      }
      f.remote.checks = 'failing';
      await f.engine.review(f.task.id, true, 'Owner **rollout**');
      f.restart();
      f.comments[0].body = 'Updated **source finding**';
      f.comments.push({ id: 789, body: 'Another **source finding**', html_url: f.task.ref.url });
      const { worker, run } = reviewer(f);
      let observed: unknown;
      let decision: unknown;
      run.mockImplementationOnce(async (input) => {
        observed = await input.onTool('read_review', {}, 'published-for-ci');
        decision = await input.onTool(
          'record_decision',
          {
            commentId: '456',
            outcome: 'accepted',
            reason: 'Repair this check',
          },
          'accepted-for-ci',
        );
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Investigated CI' };
      });
      try {
        await worker.tick();
        await vi.waitFor(() =>
          expect(observed).toMatchObject({
            status: 'published',
            comments: [{ id: '456', body: 'Updated **source finding**' }, { id: '789' }],
          }),
        );
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
        await vi.waitFor(() =>
          expect(decision).toMatchObject({ commentId: '456', outcome: 'accepted' }),
        );
        expect(f.store.decisions(f.task.id)).toMatchObject([
          { commentId: '456', outcome: 'accepted' },
        ]);
        const input = run.mock.calls[0][0];
        expect(input.job.kind).toBe('fix');
        expect(input.prompt).toContain('Owner **rollout**');
        expect(input.prompt).toContain('Updated **source finding**');
        expect(input.task.feedback?.comments).toMatchObject([{ id: '456' }, { id: '789' }]);
        expect(f.posts).toHaveLength(timing === 'before successor' ? 1 : 2);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['review', 'same'],
  ['review', 'during preparation'],
  ['review', 'during read'],
  ['conflict', 'same'],
  ['conflict', 'during preparation'],
  ['conflict', 'during read'],
  ['CI', 'same'],
  ['CI', 'during read'],
] as const)('checks original account before launching %s (%s)', async (kind, timing) => {
  const f = await reviewFixture();
  try {
    if (kind === 'review') {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
    } else {
      if (kind === 'conflict') f.enableAutoMerge();
      await holdEarlyPublication(f);
      if (kind === 'conflict') Object.assign(f.remote, { mergeConflict: true, mergeable: false });
      else f.remote.checks = 'failing';
      await f.engine.review(f.task.id, true);
    }
    const { worker, run, prepare } = reviewer(f);
    if (timing === 'during preparation')
      prepare.mockImplementationOnce(async () => {
        f.options.owner = 77;
        return '/tmp';
      });
    if (timing === 'during read') {
      const read = f.github.getReview.bind(f.github);
      vi.spyOn(f.github, 'getReview').mockImplementationOnce(async (...args) => {
        const observation = await read(...args);
        f.options.owner = 77;
        return observation;
      });
    }
    try {
      await worker.tick();
      if (timing === 'same') await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      else {
        await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
        expect(run).not.toHaveBeenCalled();
        const saved = f.store.getTask(f.task.id);
        expect(saved.review?.id ?? saved.conflictFeedbackReview?.id).toBe('123');
      }
    } finally {
      await worker.stop();
    }
  } finally {
    f.close();
  }
});

it.each(['original', 'retargeted', 'account changed'] as const)(
  'checks the recovered review before a tool write (%s)',
  async (change) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const { worker, run } = reviewer(f);
      const initialBody = f.reviews[0].body;
      let outcomes: PromiseSettledResult<unknown>[] | undefined;
      run.mockImplementationOnce(async (input) => {
        f.comments.push({ id: 456, body: 'Owner **note**', html_url: f.task.ref.url });
        await input.onTool('read_review', {}, 'first-read');
        if (change === 'retargeted') f.remote.targetBranch = 'release';
        if (change === 'account changed') f.options.owner = 77;
        outcomes = [
          await Promise.resolve(input.onTool('read_review', {}, 'second-read')).then(
            (value) => ({ status: 'fulfilled' as const, value }),
            (reason) => ({ status: 'rejected' as const, reason }),
          ),
          ...(await Promise.allSettled([
            input.onTool('set_summary', { body: 'Reviewed the fixture' }, 'summary'),
          ])),
        ];
        return {
          status: 'incomplete',
          checkedHead: f.remote.head,
          summary: 'Checked tool admission',
        };
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(outcomes).toBeDefined());
        for (const result of outcomes!)
          expect(result.status).toBe(change === 'original' ? 'fulfilled' : 'rejected');
        expect(f.writeAttempts).toEqual(change === 'original' ? ['POST', 'PUT'] : ['POST']);
        expect(f.reviews[0].body).toContain(
          change === 'original' ? 'Reviewed the fixture' : initialBody,
        );
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['completion', 'publication'] as const)(
  'preserves tool observations when a later list is incomplete at %s',
  async (phase) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const { worker, run } = reviewer(f);
      run.mockImplementationOnce(async (input) => {
        f.comments.push({ id: 456, body: 'Owner **noted**', html_url: f.task.ref.url });
        expect(await input.onTool('read_review', {}, 'known')).toMatchObject({
          comments: [{ id: '456' }],
        });
        f.options.incompleteComments = phase === 'completion';
        return { status: 'completed', checkedHead: f.remote.head, summary: 'Reviewed' };
      });
      try {
        await worker.tick();
        if (phase === 'completion') {
          await vi.waitFor(() =>
            expect(f.store.activeJobs(f.task.id)).toMatchObject([
              { kind: 'review', status: 'queued', notBefore: expect.any(String) },
            ]),
          );
          expect(f.writeAttempts).toEqual(['POST']);
          const [job] = f.store.activeJobs(f.task.id);
          f.options.incompleteComments = false;
          f.store.saveJob({ ...job, notBefore: undefined });
          await worker.tick();
        }
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id).state, f.store.getTask(f.task.id).reason).toBe(
            'awaiting_publication',
          ),
        );
        if (phase === 'publication') {
          f.options.incompleteComments = true;
          await f.engine.publish(f.task.id);
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: 'awaiting_publication',
            snapshot: { comments: [{ id: '456' }] },
            publicationRetry: expect.any(Object),
          });
          expect(f.writeAttempts).toEqual(['POST']);
          f.options.incompleteComments = false;
          const task = f.store.getTask(f.task.id);
          task.publicationRetry!.retryAt = 0;
          f.store.saveTask(task);
        }
        await f.engine.publish(f.task.id);
        expect(f.store.getTask(f.task.id).feedback?.comments).toMatchObject([
          { id: '456', body: 'Owner **noted**' },
        ]);
        expect(f.writeAttempts).toEqual(['POST', 'POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['unconfirmed', 'receipt only', 'after tool returns'] as const)(
  'reconciles an observed comment removal after reopening SQLite (%s)',
  async (phase) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const { worker, run } = reviewer(f);
      let captured: string | undefined;
      let running: Parameters<typeof f.engine.broker.call>[0] | undefined;
      vi.spyOn(f.github, 'deleteComment').mockImplementation(async () => {
        f.comments.pop();
      });
      const event = f.store.event.bind(f.store);
      vi.spyOn(f.store, 'event').mockImplementation((id, type, data, runId) => {
        if (
          phase === 'receipt only' &&
          type === 'operation.completed' &&
          String((data as { operationId: string }).operationId).includes(':remove_comment:')
        )
          captured = f.capture();
        return event(id, type, data, runId);
      });
      run.mockImplementationOnce(async (input) => {
        running = input.job;
        f.comments.push({ id: 456, body: 'Observed **note**', html_url: f.task.ref.url });
        expect(await input.onTool('read_review', {}, 'before-removal')).toMatchObject({
          comments: [{ id: '456' }],
        });
        if (phase === 'unconfirmed') f.options.incompleteComments = true;
        else
          await input.onTool(
            'remove_comment',
            { id: '456', reason: 'Obsolete', outcome: 'withdrawn' },
            'remove',
          );
        if (phase !== 'receipt only') captured = f.capture();
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Paused the fixture' };
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(captured).toBeDefined());
      } finally {
        await worker.stop();
      }
      f.restart(captured);
      const resumed = f.store.getTask(f.task.id);
      const read = f.engine.broker.call(
        { ...running!, generation: resumed.generation },
        'read_review',
        {},
      );
      if (phase === 'unconfirmed')
        await expect(read).rejects.toMatchObject({ code: 'github_read_unavailable' });
      else await expect(read).resolves.toMatchObject({ comments: [] });
      expect(f.writeAttempts).toEqual(['POST']);
    } finally {
      f.close();
    }
  },
);

it.each(['manual publication', 'add receipt', 'alternating lists'] as const)(
  'retains known GitHub IDs across independent observations (%s)',
  async (kind) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const old = { id: 456, body: 'Known **finding**', html_url: f.task.ref.url };
      const newer = { id: 789, body: 'New **finding**', html_url: f.task.ref.url };
      vi.spyOn(f.github, 'createComment').mockImplementation(
        async (_ref, _review, body, marker) => {
          f.comments.push({
            ...old,
            body,
            node_id: 'fixture-node',
            path: 'example.ts',
            line: 1,
            side: 'RIGHT',
          });
          return {
            id: '456',
            nodeId: 'fixture-node',
            body,
            marker,
            url: old.html_url,
            location: { path: 'example.ts', line: 1, side: 'RIGHT' },
          };
        },
      );
      const { worker, run } = reviewer(f);
      run.mockImplementationOnce(async (input) => {
        if (kind === 'add receipt') {
          expect(
            await input.onTool('add_comment', { key: 'known', body: old.body }, 'add'),
          ).toMatchObject({ id: '456' });
          f.options.incompleteComments = true;
        } else {
          f.comments.push(old);
          await input.onTool('read_review', {}, 'known');
          if (kind === 'alternating lists') {
            f.comments.splice(0, 1, newer);
            await expect(input.onTool('read_review', {}, 'missing-old')).rejects.toMatchObject({
              code: 'github_read_unavailable',
            });
            f.comments.splice(0, 1, old);
            await expect(input.onTool('read_review', {}, 'missing-new')).rejects.toMatchObject({
              code: 'github_read_unavailable',
            });
            f.comments.push(newer);
            expect(await input.onTool('read_review', {}, 'both')).toMatchObject({
              comments: [{ id: '456' }, { id: '789' }],
            });
          }
        }
        return { status: 'completed', checkedHead: f.remote.head, summary: 'Reviewed' };
      });
      try {
        await worker.tick();
        if (kind === 'add receipt') {
          await vi.waitFor(() =>
            expect(f.store.activeJobs(f.task.id)).toMatchObject([
              { kind: 'review', status: 'queued', notBefore: expect.any(String) },
            ]),
          );
          expect(f.writeAttempts).toEqual(['POST']);
          f.options.incompleteComments = false;
          const [job] = f.store.activeJobs(f.task.id);
          f.store.saveJob({ ...job, notBefore: undefined });
          await worker.tick();
        }
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id).state).toBe('awaiting_publication'),
        );
      } finally {
        await worker.stop();
      }
      f.restart();
      if (kind === 'manual publication') {
        f.reviews[0].state = 'COMMENTED';
        f.options.incompleteComments = true;
        await expect(f.engine.reconcile(f.task.id)).rejects.toMatchObject({
          code: 'github_read_unavailable',
        });
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'awaiting_publication',
          snapshot: { comments: [{ id: '456' }] },
        });
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
        f.options.incompleteComments = false;
        await f.engine.reconcile(f.task.id);
      } else {
        await f.engine.publish(f.task.id);
      }
      const author = reviewer(f);
      try {
        await author.worker.tick();
        await vi.waitFor(() => expect(author.run).toHaveBeenCalledTimes(1));
        expect(author.run.mock.calls[0][0].task.feedback?.comments.map(({ id }) => id)).toEqual(
          kind === 'alternating lists' ? ['456', '789'] : ['456'],
        );
      } finally {
        await author.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['complete lookup', 'incomplete lookup'] as const)(
  'keeps a lost GitHub delete response uncertain after a %s',
  async (kind) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const { worker, run } = reviewer(f);
      const remove = vi
        .spyOn(f.github, 'deleteComment')
        .mockRejectedValueOnce(
          new AppError('provider_unreachable', 'Connection interrupted before deleting'),
        );
      let checked = false;
      run.mockImplementationOnce(async (input) => {
        f.comments.push({ id: 456, body: 'Known **note**', html_url: f.task.ref.url });
        await input.onTool('read_review', {}, 'known');
        const args = { id: '456', outcome: 'withdrawn', reason: 'Obsolete' };
        await expect(input.onTool('remove_comment', args, 'same-call')).rejects.toMatchObject({
          code: 'provider_unreachable',
        });
        if (kind === 'incomplete lookup') {
          const read = f.github.getReview.bind(f.github);
          vi.spyOn(f.github, 'getReview')
            .mockImplementationOnce((...args) => read(...args))
            .mockImplementationOnce((...args) => read(...args))
            .mockImplementationOnce(async (...args) => ({
              ...(await read(...args)),
              comments: [],
            }));
        }
        await expect(input.onTool('remove_comment', args, 'same-call')).rejects.toMatchObject({
          code: 'ambiguous_write',
        });
        if (kind === 'incomplete lookup') vi.mocked(f.github.getReview).mockReset();
        await expect(input.onTool('read_review', {}, 'confirmed-present')).resolves.toMatchObject({
          comments: [{ id: '456' }],
        });
        checked = true;
        return {
          status: 'incomplete',
          checkedHead: f.remote.head,
          summary: 'Removal still uncertain',
        };
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(checked).toBe(true));
        expect(remove).toHaveBeenCalledOnce();
        expect(f.store.decisions(f.task.id)).toEqual([]);
        expect(
          f.store.db
            .prepare("SELECT status FROM operations WHERE id GLOB '*:remove_comment:*'")
            .get(),
        ).toEqual({ status: 'pending' });
        expect(f.comments).toMatchObject([{ id: 456 }]);
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['set_summary', 'same'],
  ['set_summary', 'edited'],
  ['set_summary', 'unrelated'],
  ['edit_comment', 'same'],
  ['edit_comment', 'edited'],
  ['edit_comment', 'unrelated'],
  ['remove_comment', 'same'],
  ['remove_comment', 'edited'],
  ['remove_comment', 'unrelated'],
] as const)('protects owner edits to the element of %s (%s)', async (tool, change) => {
  const f = await reviewFixture();
  try {
    await f.engine.review(f.task.id);
    f.options.hidden = false;
    f.due();
    await f.engine.review(f.task.id);
    const { worker, run } = reviewer(f);
    const edit = vi
      .spyOn(f.github, 'updateComment')
      .mockImplementation(async (_ref, _handle, id, body) => {
        f.comments[0].body = body;
        return { id, body, url: f.task.ref.url };
      });
    const remove = vi.spyOn(f.github, 'deleteComment').mockImplementation(async () => {
      f.comments.pop();
    });
    let checked = false;
    run.mockImplementationOnce(async (input) => {
      f.comments.push({ id: 456, body: 'Old **comment**', html_url: f.task.ref.url });
      await input.onTool('read_review', {}, 'baseline');
      const changedSummary =
        (tool === 'set_summary' && change === 'edited') ||
        (tool !== 'set_summary' && change === 'unrelated');
      const changedComment = change !== 'same' && !changedSummary;
      if (changedSummary)
        f.reviews[0].body = 'New **owner note**\n\n' + f.posts[0].split('\n\n')[1];
      if (changedComment) f.comments[0].body = 'New **owner comment**';
      const args =
        tool === 'set_summary'
          ? { body: 'Reviewed' }
          : tool === 'edit_comment'
            ? { id: '456', body: 'Revised' }
            : { id: '456', outcome: 'withdrawn', reason: 'Obsolete' };
      const write = input.onTool(tool, args, 'write');
      if (change === 'edited') {
        await expect(write).rejects.toMatchObject({ code: 'draft_changed' });
        expect(f.writeAttempts).toEqual(['POST']);
        expect(edit).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        expect(changedSummary ? f.reviews[0].body : f.comments[0].body).toContain('New **owner');
        await input.onTool('read_review', {}, 'refresh');
        const refreshedWrite = input.onTool(tool, args, 'after-refresh');
        if (changedSummary)
          await expect(refreshedWrite).rejects.toMatchObject({ code: 'draft_changed' });
        else await refreshedWrite;
      } else await write;
      if (tool === 'set_summary') {
        expect(f.reviews[0].body).toContain(changedSummary ? 'New **owner note**' : 'Reviewed');
        if (changedSummary) expect(f.writeAttempts).toEqual(['POST']);
      } else if (tool === 'edit_comment') expect(edit).toHaveBeenCalledOnce();
      else expect(remove).toHaveBeenCalledOnce();
      if (change === 'unrelated')
        expect(changedSummary ? f.reviews[0].body : f.comments[0].body).toContain('New **owner');
      checked = true;
      return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Checked owner changes' };
    });
    try {
      await worker.tick();
      await vi.waitFor(() => expect(checked).toBe(true));
    } finally {
      await worker.stop();
    }
  } finally {
    f.close();
  }
});

it.each([
  ['first', 2, 'edited', true],
  ['retry', 2, 'edited', true],
  ['retry', 2, 'published', true],
  ['first', 2, 'edited', false],
  ['retry', 2, 'published', false],
  ['retry', 1, 'edited', false],
  ['retry', 2, 'unchanged', true],
  ['retry', 2, 'unavailable', false],
] as const)(
  'preserves the owner summary during %s run PR read %i (%s, parallel read=%s)',
  async (round, read, change, concurrent) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      if (round === 'retry') {
        const first = reviewer(f);
        try {
          await first.worker.tick();
          await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
        } finally {
          await first.worker.stop();
        }
        await f.engine.review(f.task.id, true);
        f.restart();
      }
      const entered = pendingResponse<void>();
      const fetched = pendingResponse<typeof f.remote>();
      const verdict = pendingResponse<unknown>();
      const { worker, run } = reviewer(f);
      run.mockImplementationOnce(async (input) => {
        const original = await input.onTool('read_review', {}, 'baseline');
        const getPR = vi.mocked(f.github.getPR);
        if (read === 2) getPR.mockImplementationOnce(getPR.getMockImplementation()!);
        getPR.mockImplementationOnce(() => {
          entered.resolve();
          return fetched.promise;
        });
        const write = input.onTool('set_summary', { body: 'New summary' }, 'summary');
        const settle = async () => {
          if (change !== 'unavailable') return write;
          try {
            await expect(write).rejects.toMatchObject({ code: 'provider_503' });
            expect(f.writeAttempts).toEqual(['POST']);
            expect(
              f.store.db
                .prepare("SELECT id FROM operations WHERE task_id=? AND id GLOB '*:set_summary:*'")
                .get(f.task.id),
            ).toBeUndefined();
          } finally {
            f.options.directReadFailure = false;
          }
          return input.onTool('set_summary', { body: 'New summary' }, 'summary');
        };
        settle().then(verdict.resolve, verdict.reject);
        try {
          await entered.promise;
          if (change === 'unavailable') f.options.directReadFailure = true;
          if (change === 'edited' || change === 'published')
            f.reviews[0].body = 'Human **Markdown**\n\n' + f.posts[0].split('\n\n')[1];
          if (change === 'published') f.reviews[0].state = 'COMMENTED';
          if (concurrent) {
            const read = await input.onTool('read_review', {}, 'parallel');
            expect(read).toMatchObject({
              body:
                change === 'unchanged' ? (original as { body: string }).body : f.reviews[0].body,
              status: change === 'published' ? 'published' : 'draft',
            });
          }
        } catch (error) {
          verdict.reject(error as Error);
        } finally {
          fetched.resolve({ ...f.remote });
        }
        await verdict.promise.catch(() => {});
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Checked summary' };
      });
      const accepted = change === 'unchanged' || change === 'unavailable';
      const asserted = accepted
        ? expect(verdict.promise).resolves.toEqual({ summaryUpdated: true })
        : expect(verdict.promise).rejects.toMatchObject({ code: 'draft_changed' });
      try {
        await worker.tick();
        await asserted;
        expect(f.writeAttempts).toEqual(accepted ? ['POST', 'PUT'] : ['POST']);
        expect(f.reviews[0].body).toContain(accepted ? 'New summary' : 'Human **Markdown**');
        expect(f.store.getTask(f.task.id).review?.id).toBe('123');
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['verify-merge', ['700'], 'current'],
  ['retry', ['700'], 'current'],
  ['verify-merge', ['456', '700'], 'current'],
  ['verify-merge', ['700'], 'legacy'],
  ['retry', ['700'], 'legacy'],
  ['open', ['700'], 'current'],
  ['open', ['700'], 'legacy'],
  ['open', ['456', '700'], 'legacy'],
] as const)(
  'checks both earlier publications on the same head (%s, %j)',
  async (route, verified, format) => {
    const f = await reviewFixture();
    try {
      await holdEarlyPublication(f);
      await f.engine.review(f.task.id, true);
      expect(f.store.getTask(f.task.id).review?.id).toBe('124');
      f.reviews[1].state = 'COMMENTED';
      f.secondComments.push({ id: 700, body: 'Second **note**', html_url: f.task.ref.url });
      const before = reviewer(f);
      try {
        await before.worker.tick();
        await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
        expect(before.run).not.toHaveBeenCalled();
      } finally {
        await before.worker.stop();
      }
      await f.engine.review(f.task.id, true);
      expect(f.store.getTask(f.task.id).review?.id).toBe('125');
      if (format === 'legacy') {
        const saved = f.store.getTask(f.task.id);
        delete saved.earlierPublishedReviews;
        delete saved.earlierPublishedFeedback;
        f.store.saveTask(saved);
      }
      f.restart();
      f.comments[0].body = 'Updated first **note**';
      if (route !== 'open')
        Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
      const { worker, run } = reviewer(f);
      run.mockResolvedValue({
        status: 'completed',
        checkedHead: f.remote.head,
        summary: 'Checked the merge',
        verifiedCommentIds: [...verified],
      });
      try {
        if (route !== 'open') {
          await worker.tick();
          await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
          if (route === 'verify-merge') await f.engine.action(f.task.id, route);
          else await f.engine.review(f.task.id, true);
        }
        await worker.tick();
        if (route === 'open' && verified.length === 2) {
          await vi.waitFor(() =>
            expect(f.store.getTask(f.task.id).state).toBe('awaiting_publication'),
          );
          await f.engine.publish(f.task.id);
        }
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id).state).toBe(
            verified.length === 2 ? 'complete' : 'needs_input',
          ),
        );
        expect(run).toHaveBeenCalledTimes(1);
        expect(run.mock.calls[0][0].prompt).toContain('Updated first **note**');
        expect(run.mock.calls[0][0].prompt).toContain('Second **note**');
        expect(f.writeAttempts).toEqual(
          route === 'open' && verified.length === 2
            ? ['POST', 'POST', 'POST', 'POST']
            : ['POST', 'POST', 'POST'],
        );
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  { route: 'open', omitFinding: false },
  { route: 'merged with successor', omitFinding: false },
  { route: 'merged before successor', omitFinding: false },
  { route: 'merged before successor', omitFinding: true },
] as const)(
  'starts Codex and reads full source Markdown in pages ($route, omitted=$omitFinding)',
  async ({ route, omitFinding }) => {
    const f = await reviewFixture();
    try {
      await holdEarlyPublication(f);
      const body = 'Long **finding** ' + 'x'.repeat(35000);
      const merged = route !== 'open';
      const successor = route !== 'merged before successor';
      for (let id = 1000; id < (successor ? 1015 : 1031); id++)
        f.comments.push({ id, body, html_url: f.task.ref.url });
      f.comments[0].body = body + ' **first source**';
      if (successor) {
        await f.engine.review(f.task.id, true);
        for (let id = 2000; id < 2016; id++)
          f.secondComments.push({
            id,
            body: body + ' **second source**',
            html_url: f.task.ref.url,
          });
        f.reviews[1].state = 'COMMENTED';
        const wait = reviewer(f);
        try {
          await wait.worker.tick();
          await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
        } finally {
          await wait.worker.stop();
        }
        await f.engine.review(f.task.id, true);
      }
      f.restart();
      if (merged) Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
      const { worker, run } = reviewer(f);
      let response: string | undefined;
      const expected = (successor ? [f.comments, f.secondComments] : [f.comments]).flatMap(
        (notes, index) =>
          notes.map((comment) => ({
            publication: index + 1,
            commentId: String(comment.id),
            digest: createHash('sha256').update(comment.body).digest('hex'),
          })),
      );
      let omit = omitFinding;
      run.mockImplementation(async (input) => {
        const checkViaMcp = route !== 'merged with successor';
        const runtime = new CodexRuntime({
          executable: process.execPath,
          args: [
            resolve('tests/fixtures/fake-codex.mjs'),
            checkViaMcp ? 'input-limit-sources' : 'input-limit',
            '',
            JSON.stringify(expected),
            'check-coverage',
          ],
          timeoutMs: 12000,
        });
        // Open reviews can reuse a Codex thread that predates the source-reading tool.
        const result = await runtime.run(
          merged
            ? input
            : {
                ...input,
                job: { ...input.job, threadId: 'earlier-thread' },
              },
        );
        if (!checkViaMcp) {
          for (const { publication, commentId, digest } of expected) {
            const hash = createHash('sha256');
            let offset: number | null = 0;
            while (offset !== null) {
              const page = (await input.onTool('read_source_review', {
                publication,
                commentId,
                offset,
              })) as {
                markdown: string;
                nextOffset: number | null;
              };
              hash.update(page.markdown);
              offset = page.nextOffset;
            }
            expect(hash.digest('hex')).toBe(digest);
          }
        }
        response = result.summary;
        expect(input.prompt.length).toBeLessThan(1048576);
        expect(input.tools?.map(({ name }) => name)).toEqual(
          expect.arrayContaining(['read_source_review', 'check_review_coverage']),
        );
        expect(input.prompt).toContain('"reviewCoverage"');
        expect(input.prompt).toContain('"sourceReviews"');
        for (const { commentId } of expected) expect(input.prompt).toContain(commentId);
        return {
          ...result,
          verifiedCommentIds: expected.slice(omit ? 1 : 0).map(({ commentId }) => commentId),
        };
      });
      try {
        if (merged && successor) {
          await worker.tick();
          await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
        }
        if (merged) await f.engine.action(f.task.id, 'verify-merge');
        await worker.tick();
        if (omitFinding) {
          await vi.waitFor(
            () =>
              expect(f.store.getTask(f.task.id).reason).toContain(
                'Reviewer has not verified all previously published findings. Missing 1 of ',
              ),
            { timeout: 12500 },
          );
          expect(f.store.getTask(f.task.id).state).toBe('needs_input');
          expect(run).toHaveBeenCalledTimes(1);
          omit = false;
          await f.engine.action(f.task.id, 'verify-merge');
          await worker.tick();
        }
        await vi.waitFor(
          () =>
            expect(f.store.getTask(f.task.id).state).toBe(
              merged ? 'complete' : 'awaiting_publication',
            ),
          {
            timeout: 12500,
          },
        );
        expect(response).toBe('Verified callback ordering');
        expect(run).toHaveBeenCalledTimes(omitFinding ? 2 : 1);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['COMMENTED', 'DISMISSED', 'PENDING'] as const)(
  'honors the state from the paginated recovery match before starting (%s)',
  async (state) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.options.pageTwo = true;
      f.reviews[0].state = state;
      f.due();
      const native = f.github.getReview.bind(f.github);
      vi.spyOn(f.github, 'getReview').mockImplementation(async (...args) => ({
        ...(await native(...args)),
        status: 'draft',
        dismissed: undefined,
      }));
      await f.engine.review(f.task.id);
      f.restart();
      const { worker, run } = reviewer(f);
      try {
        await worker.tick();
        if (state === 'PENDING') {
          await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
          expect(run.mock.calls[0][0].task.review?.id).toBe('123');
        } else {
          expect(run).not.toHaveBeenCalled();
          expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
          expect(f.store.getTask(f.task.id)).toMatchObject({ state: 'queued', round: 1 });
        }
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['complete', 'incomplete'] as const)(
  'keeps observed publication ahead of a stale draft when a %s response arrives',
  async (kind) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const { worker, run } = reviewer(f);
      let checked = false;
      run.mockImplementationOnce(async (input) => {
        f.comments.push({ id: 456, body: 'Owner **note**', html_url: f.task.ref.url });
        await input.onTool('read_review', {}, 'draft');
        f.reviews[0].state = 'COMMENTED';
        f.options.incompleteComments = kind === 'incomplete';
        const publication = input.onTool('read_review', {}, 'published');
        if (kind === 'incomplete')
          await expect(publication).rejects.toMatchObject({ code: 'github_read_unavailable' });
        else await expect(publication).resolves.toMatchObject({ status: 'published' });
        f.reviews[0].state = 'PENDING';
        f.options.incompleteComments = false;
        await expect(
          input.onTool('set_summary', { body: 'Cannot replace this' }, 'stale-draft'),
        ).rejects.toMatchObject({ code: 'github_read_unavailable' });
        checked = true;
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Waiting' };
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(checked).toBe(true));
        expect(f.writeAttempts).toEqual(['POST']);
        expect(f.reviews[0].body).toBe(f.posts[0]);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['completed', 'recovered'] as const)(
  'honors only confirmed legacy GitHub deletion during publication (%s)',
  async (event) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const { worker, run } = reviewer(f);
      let operationId: string | undefined;
      run.mockImplementationOnce(async (input) => {
        f.comments.push({ id: 456, body: 'Owner **note**', html_url: f.task.ref.url });
        await input.onTool('read_review', {}, 'known');
        operationId =
          input.task.review!.marker + ':' + input.job.id + ':remove_comment:legacy:hash';
        return { status: 'completed', checkedHead: f.remote.head, summary: 'Finished' };
      });
      try {
        await worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id).state).toBe('awaiting_publication'),
        );
      } finally {
        await worker.stop();
      }
      // Older versions removed the ID from both saved snapshots even when
      // their only evidence was a temporarily empty list.
      const task = f.store.getTask(f.task.id);
      task.snapshot!.comments = [];
      delete task.reviewedDraft;
      f.store.saveTask(task);
      const observation = f.store.db
        .prepare(
          "SELECT key FROM settings WHERE key GLOB 'review.observation:*' AND key NOT GLOB '*:seen:*'",
        )
        .get()!;
      f.store.setSetting(String(observation.key), { snapshot: task.snapshot, version: 2 });
      f.store.db
        .prepare("INSERT INTO operations VALUES(?,?, 'done', '', ?)")
        .run(operationId!, task.id, '{"id":"456"}');
      if (event === 'recovered') f.store.event(task.id, 'operation.uncertain', { operationId });
      f.store.event(task.id, 'operation.' + event, { operationId });
      f.store.decision(task, { commentId: '456', outcome: 'withdrawn', reason: 'Obsolete' });
      if (event === 'completed') f.comments.pop();
      else f.options.incompleteComments = true;
      f.restart();
      await f.engine.publish(task.id);
      if (event === 'completed') {
        expect(f.store.getTask(task.id).state).toBe('complete');
        expect(f.writeAttempts).toEqual(['POST', 'POST']);
      } else {
        expect(f.store.getTask(task.id)).toMatchObject({
          state: 'awaiting_publication',
          publicationRetry: expect.any(Object),
        });
        expect(f.writeAttempts).toEqual(['POST']);
        expect(f.comments).toMatchObject([{ id: 456 }]);
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['set_summary', 'applied'],
  ['set_summary', 'owner edit'],
  ['edit_comment', 'applied'],
  ['edit_comment', 'owner edit'],
] as const)(
  'reconciles a lost %s response (%s) without replaying the write',
  async (tool, remote) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const { worker, run } = reviewer(f);
      const failed = new AppError('provider_unreachable', 'Response lost');
      const write =
        tool === 'set_summary'
          ? vi
              .spyOn(f.github, 'updateSummary')
              .mockImplementationOnce(async (_ref, handle, body) => {
                f.reviews[0].body =
                  (remote === 'applied' ? body : 'New **owner note**') +
                  '\n\n' +
                  tag(handle.marker);
                throw failed;
              })
          : vi
              .spyOn(f.github, 'updateComment')
              .mockImplementationOnce(async (_ref, _handle, _id, body) => {
                f.comments[0].body = remote === 'applied' ? body : 'New **owner note**';
                throw failed;
              });
      let checked = false;
      run.mockImplementationOnce(async (input) => {
        f.comments.push({ id: 456, body: 'Original **note**', html_url: f.task.ref.url });
        await input.onTool('read_review', {}, 'known');
        const args = tool === 'set_summary' ? { body: 'Checked' } : { id: '456', body: 'Checked' };
        await expect(input.onTool(tool, args, 'same-call')).rejects.toBe(failed);
        const after = input.onTool(tool, args, 'same-call');
        if (remote === 'applied') await expect(after).resolves.toBeDefined();
        else await expect(after).rejects.toMatchObject({ code: 'draft_changed' });
        checked = true;
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Checked replay' };
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(checked).toBe(true));
        expect(write).toHaveBeenCalledOnce();
        expect(
          f.store.db
            .prepare('SELECT status FROM operations WHERE id GLOB ?')
            .get('*:' + tool + ':*'),
        ).toEqual({ status: remote === 'applied' ? 'done' : 'pending' });
        expect(tool === 'set_summary' ? f.reviews[0].body : f.comments[0].body).toContain(
          remote === 'applied' ? 'Checked' : 'New **owner note**',
        );
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  'unchanged',
  'before report',
  'before service publication',
  'before manual publication',
] as const)(
  'refreshes both original publications before completing an open review (%s)',
  async (phase) => {
    const f = await reviewFixture();
    try {
      await holdEarlyPublication(f);
      await f.engine.review(f.task.id, true);
      f.reviews[1].state = 'COMMENTED';
      f.secondComments.push({ id: 700, body: 'Second **note**', html_url: f.task.ref.url });
      const wait = reviewer(f);
      try {
        await wait.worker.tick();
        await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
      } finally {
        await wait.worker.stop();
      }
      await f.engine.review(f.task.id, true);
      const addNewNote = () =>
        f.comments.push({ id: 789, body: 'Late **source note**', html_url: f.task.ref.url });
      const { worker, run } = reviewer(f);
      run.mockImplementationOnce(async () => {
        if (phase === 'before report') addNewNote();
        return {
          status: 'completed',
          checkedHead: f.remote.head,
          summary: 'Verified',
          verifiedCommentIds: ['456', '700'],
        };
      });
      try {
        await worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: phase === 'before report' ? 'needs_input' : 'awaiting_publication',
          }),
        );
      } finally {
        await worker.stop();
      }
      if (phase !== 'before report') {
        f.restart();
        if (phase !== 'unchanged') addNewNote();
        if (phase === 'before manual publication') {
          f.reviews[2].state = 'COMMENTED';
          await f.engine.reconcile(f.task.id);
        } else await f.engine.publish(f.task.id);
      }
      if (phase === 'unchanged') expect(f.store.getTask(f.task.id).state).toBe('complete');
      else {
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'needs_input',
          earlierPublishedFeedback: [
            { comments: [{ id: '456' }, { id: '789', body: 'Late **source note**' }] },
          ],
        });
        expect(f.writeAttempts).toEqual(['POST', 'POST', 'POST']);
        await f.engine.review(f.task.id, true);
        const next = reviewer(f);
        try {
          await next.worker.tick();
          await vi.waitFor(() => expect(next.run).toHaveBeenCalledTimes(1));
          expect(next.run.mock.calls[0][0].prompt).toContain('Late **source note**');
        } finally {
          await next.worker.stop();
        }
      }
    } finally {
      f.close();
    }
  },
);

it('records decisions for applicable publications and the current draft', async () => {
  const f = await reviewFixture();
  try {
    await holdEarlyPublication(f);
    await f.engine.review(f.task.id, true);
    f.reviews[1].state = 'COMMENTED';
    f.secondComments.push({ id: 700, body: 'Second **note**', html_url: f.task.ref.url });
    const wait = reviewer(f);
    try {
      await wait.worker.tick();
      await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
    } finally {
      await wait.worker.stop();
    }
    await f.engine.review(f.task.id, true);
    f.restart();
    const { worker, run } = reviewer(f);
    let checked = false;
    run.mockImplementationOnce(async (input) => {
      f.thirdComments.push({ id: 800, body: 'Current note', html_url: f.task.ref.url });
      for (const id of ['456', '700', '800']) {
        const result = await input.onTool(
          'record_decision',
          {
            commentId: id,
            outcome: 'verified',
            reason: 'Reviewed scope',
          },
          'decision-' + id,
        );
        expect(result).toMatchObject({ commentId: id });
      }
      await expect(
        input.onTool(
          'record_decision',
          {
            commentId: '999',
            outcome: 'verified',
            reason: 'Outside scope',
          },
          'out-of-scope',
        ),
      ).rejects.toMatchObject({ code: 'comment_not_owned' });
      checked = true;
      return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Checked decisions' };
    });
    try {
      await worker.tick();
      await vi.waitFor(() => expect(checked).toBe(true));
      expect(f.store.decisions(f.task.id).map(({ commentId }) => commentId)).toEqual([
        '456',
        '700',
        '800',
      ]);
    } finally {
      await worker.stop();
    }
  } finally {
    f.close();
  }
});

it.each(['published header', 'listed owner summary'] as const)(
  'preserves review evidence before the first launch after a %s',
  async (kind) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.options.pageTwo = true;
      if (kind === 'published header') {
        f.options.directState = 'COMMENTED';
        f.options.commentsStatus = 503;
      } else {
        f.options.directBody = f.posts[0];
        f.reviews[0].body =
          'Owner added **condition**\n\n' + tag(f.store.getTask(f.task.id).draftStart!.marker);
      }
      f.due();
      await f.engine.review(f.task.id);
      f.restart();
      f.options.directState = 'PENDING';
      f.options.commentsStatus = 200;
      const { worker, run } = reviewer(f);
      try {
        await worker.tick();
        if (f.store.getTask(f.task.id).draftStart) {
          f.due();
          await worker.tick();
        }
        expect(run).not.toHaveBeenCalled();
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([503, 404, 'owner edit'] as const)(
  'retains a successful review header independently of the comments endpoint (%s)',
  async (response) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const { worker, run } = reviewer(f);
      let checked = false;
      run.mockImplementationOnce(async (input) => {
        f.comments.push({ id: 456, body: 'Known note', html_url: f.task.ref.url });
        await input.onTool('read_review', {}, 'first');
        if (response === 'owner edit') {
          f.reviews[0].body = 'Owner added **condition**\n\n' + tag(input.task.review!.marker);
          f.options.incompleteComments = true;
        } else {
          f.options.directState = 'COMMENTED';
          f.options.commentsStatus = response;
        }
        await expect(input.onTool('read_review', {}, 'header-only')).rejects.toBeDefined();
        f.options.directState = 'PENDING';
        f.options.directBody = f.posts[0];
        f.options.commentsStatus = 200;
        f.options.incompleteComments = false;
        await expect(
          input.onTool('set_summary', { body: 'Reviewed' }, 'cannot-replace'),
        ).rejects.toMatchObject({ code: 'github_read_unavailable' });
        checked = true;
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Kept the original' };
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(checked).toBe(true));
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['report', 'manual publication', 'service publication', 'same account'] as const)(
  'requires the active account when reviewing and publishing the original ID (%s)',
  async (change) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const { worker, run } = reviewer(f);
      run.mockImplementationOnce(async (input) => {
        await input.onTool('read_review', {}, 'draft');
        if (change === 'report') f.options.owner = 77;
        return { status: 'completed', checkedHead: f.remote.head, summary: 'Reviewed' };
      });
      try {
        await worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id).state).toBe(
            change === 'report' ? 'needs_input' : 'awaiting_publication',
          ),
        );
      } finally {
        await worker.stop();
      }
      f.restart();
      if (change !== 'same account') f.options.owner = 77;
      if (change === 'service publication')
        await expect(f.engine.publish(f.task.id)).rejects.toMatchObject({ code: 'draft_changed' });
      else {
        f.reviews[0].state = 'COMMENTED';
        if (change === 'same account') await f.engine.reconcile(f.task.id);
        else
          await expect(f.engine.reconcile(f.task.id)).rejects.toMatchObject({
            code: 'draft_changed',
          });
      }
      const saved = f.store.getTask(f.task.id);
      expect(saved.review?.id).toBe('123');
      if (change === 'same account') expect(saved.state).toBe('complete');
      else expect(saved.state).not.toBe('complete');
      expect(f.writeAttempts).toEqual(['POST']);
    } finally {
      f.close();
    }
  },
);

it.each([
  ['visible', 'recovered', undefined],
  ['temporarily hidden', 'recovered', undefined],
  ['visible', 'no receipt', undefined],
  ['absent', 'completed', undefined],
  ['visible', 'recovered', 'retry'],
  ['visible', 'recovered', 'verify-merge'],
  ['visible', 'recovered', 'poll'],
  ['temporarily hidden', 'recovered', 'verify-merge'],
  ['absent', 'completed', 'verify-merge'],
] as const)(
  'does not waive a merged finding on a false removal receipt (%s, %s)',
  async (visibility, receipt, afterReview) => {
    const f = await reviewFixture();
    try {
      if (!afterReview) await holdEarlyPublication(f);
      else {
        await f.engine.review(f.task.id);
        f.options.hidden = false;
        f.due();
        await f.engine.review(f.task.id);
        const first = reviewer(f);
        first.run.mockResolvedValue({
          status: 'completed',
          checkedHead: f.remote.head,
          summary: 'Reviewed',
        });
        try {
          await first.worker.tick();
          await vi.waitFor(() =>
            expect(f.store.getTask(f.task.id).state).toBe('awaiting_publication'),
          );
          expect(first.run).toHaveBeenCalledTimes(1);
        } finally {
          await first.worker.stop();
        }
        expect(f.store.getTask(f.task.id).reviewAdmission).toBeUndefined();
        f.comments.push({ id: 456, body: '**Original finding**', html_url: f.task.ref.url });
        f.reviews[0].state = 'COMMENTED';
      }
      const task = f.store.getTask(f.task.id);
      // Simulate the legacy snapshot after the old tool pruned the comment.
      if (receipt !== 'no receipt') {
        const marker = task.review!.marker;
        const operationId = marker + ':old-job:remove_comment:legacy:hash';
        f.store.db
          .prepare("INSERT INTO operations VALUES (?,?,'done','',?)")
          .run(operationId, task.id, '{"id":"456"}');
        f.store.event(task.id, 'operation.' + receipt, { operationId });
        f.store.decision(task, { commentId: '456', outcome: 'withdrawn', reason: 'Obsolete' });
        task.snapshot!.comments = [];
        const saved = f.store.db
          .prepare("SELECT key FROM settings WHERE key GLOB 'review.observation:*'")
          .get()!;
        f.store.setSetting(String(saved.key), { snapshot: task.snapshot, version: 3 });
        f.store.saveTask(task);
      }
      if (receipt === 'completed') f.comments.pop();
      f.restart();
      f.options.incompleteComments = visibility === 'temporarily hidden';
      if (afterReview === 'poll') await f.engine.reconcile(task.id);
      Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
      if (afterReview) await f.engine.reconcile(task.id);
      if (afterReview === 'retry') await f.engine.review(task.id, true);
      else await f.engine.action(task.id, 'verify-merge');
      const { worker, run } = reviewer(f);
      run.mockResolvedValue({
        status: 'completed',
        checkedHead: f.remote.head,
        summary: 'Checked no findings',
        verifiedCommentIds: [],
      });
      try {
        await worker.tick();
        if (visibility === 'temporarily hidden') {
          expect(run).not.toHaveBeenCalled();
          expect(f.store.getTask(task.id).state).not.toBe('complete');
          const [pending] = f.store.activeJobs(task.id);
          f.store.saveJob({ ...pending, notBefore: undefined });
          f.options.incompleteComments = false;
          await worker.tick();
        }
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
        await vi.waitFor(() =>
          expect(f.store.getTask(task.id).state).toBe(
            receipt === 'completed' ? 'complete' : 'needs_input',
          ),
        );
        if (receipt !== 'completed')
          expect(run.mock.calls[0][0].task.snapshot?.comments).toMatchObject([{ id: '456' }]);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['unchanged', 'text'],
  ['open', 'text'],
  ['merged', 'text'],
  ['open', 'position'],
  ['merged', 'position'],
] as const)(
  'binds verified decisions to the source Markdown seen by the reviewer (%s)',
  async (route, change) => {
    const f = await reviewFixture();
    try {
      await prepareTwoPublications(f);
      Object.assign(f.comments[0], { path: 'app.ts', line: 15 });
      const first = reviewer(f);
      first.run.mockImplementationOnce(async (input) => {
        if (route !== 'unchanged') {
          if (change === 'position')
            Object.assign(f.comments[0], { line: null, original_line: 99 });
          else f.comments[0].body = 'Updated **owner note**';
        }
        expect(
          await input.onTool(
            'record_decision',
            {
              commentId: '456',
              outcome: 'verified',
              reason: 'Reviewed the source',
            },
            'decision',
          ),
        ).toMatchObject({ commentId: '456' });
        return {
          status: 'completed',
          checkedHead: f.remote.head,
          summary: 'First review',
          verifiedCommentIds: ['700'],
        };
      });
      try {
        await first.worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id).state).toBe(
            route === 'unchanged' ? 'awaiting_publication' : 'needs_input',
          ),
        );
      } finally {
        await first.worker.stop();
      }
      f.restart();
      if (route === 'unchanged') {
        await f.engine.publish(f.task.id);
        expect(f.store.getTask(f.task.id).state).toBe('complete');
      } else {
        if (route === 'merged') {
          Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
          await f.engine.action(f.task.id, 'verify-merge');
        } else await f.engine.review(f.task.id, true);
        const next = reviewer(f);
        next.run.mockResolvedValue({
          status: 'completed',
          checkedHead: f.remote.head,
          summary: 'Only verified 700',
          verifiedCommentIds: ['700'],
        });
        try {
          await next.worker.tick();
          await vi.waitFor(() => expect(next.run).toHaveBeenCalledTimes(1));
          await vi.waitFor(() =>
            expect(f.store.getTask(f.task.id)).toMatchObject({
              state: 'needs_input',
              reason: expect.stringContaining('not verified all'),
            }),
          );
          expect(next.run.mock.calls[0][0].prompt).toContain(
            change === 'position' ? '"line": 99' : 'Updated **owner note**',
          );
        } finally {
          await next.worker.stop();
        }
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['clean', 'ready'],
  ['clean', 'wait'],
  ['findings', 'ready'],
  ['findings', 'wait'],
  ['clean', 'legacy unchanged'],
  ['clean', 'legacy extra offset after 503'],
  ['clean', 'legacy failed offset after 503'],
  ['clean', 'legacy concurrent error first after 503'],
  ['findings', 'legacy concurrent error first after 503'],
  ['clean', 'legacy concurrent success first after 503'],
  ['findings', 'legacy concurrent success first after 503'],
  ['findings', 'legacy failed offset after 503'],
  ['clean', 'legacy parallel paginated duplicate overlap after 503'],
  ['clean', 'legacy parallel paginated duplicate sequential after 503'],
  ['findings', 'legacy parallel paginated duplicate overlap after 503'],
  ['findings', 'legacy parallel paginated duplicate sequential after 503'],
  ['clean', 'legacy parallel invalid arguments error first after 503'],
  ['clean', 'legacy parallel invalid arguments success first after 503'],
  ['clean', 'legacy parallel invalid arguments sequential after 503'],
  ['findings', 'legacy parallel invalid arguments error first after 503'],
  ['findings', 'legacy parallel invalid arguments success first after 503'],
  ['findings', 'legacy parallel invalid arguments sequential after 503'],
  ['clean', 'legacy parallel range error first with 456 after 503'],
  ['clean', 'legacy parallel range success first with 456 after 503'],
  ['findings', 'legacy parallel range error first with 456 after 503'],
  ['findings', 'legacy parallel range success first with 456 after 503'],
  ['clean', 'legacy parallel range error first after 503'],
  ['findings', 'legacy parallel range error first after 503'],
  ['clean', 'legacy parallel range success first after 503'],
  ['findings', 'legacy parallel range success first after 503'],
  ['clean', 'legacy parallel full and suffix after 503'],
  ['findings', 'legacy parallel full and suffix after 503'],
  ['clean', 'legacy parallel suffix only after 503'],
  ['clean', 'legacy parallel same offset after 503'],
  ['findings', 'legacy parallel same offset after 503'],
  ['clean', 'legacy parallel offsets after 503'],
  ['findings', 'legacy parallel offsets after 503'],
  ['clean', 'legacy overlapping paginated after 503'],
  ['findings', 'legacy extra offset after 503'],
  ['clean', 'legacy paginated after 503'],
  ['clean', 'legacy incomplete pages after 503'],
  ['clean', 'legacy masked after 503'],
  ['findings', 'legacy masked after 503'],
  ['clean', 'legacy unchanged after 503'],
  ['findings', 'legacy unchanged after 503'],
  ['clean', 'legacy changed after 503'],
  ['clean', 'legacy contaminated before upgrade'],
  ['clean', 'legacy reverted'],
] as const)(
  'continues a published %s review with the same sources after mergeability (%s)',
  async (result, timing) => {
    const f = await reviewFixture();
    try {
      f.enableAutoMerge();
      f.remote.mergeable = true;
      await prepareTwoPublications(f);
      const legacy = timing.startsWith('legacy');
      const original = f.secondComments[0].body;
      if (legacy) f.secondComments[0].body = 'Checked second **version**';
      if (timing.includes('paginated') || timing.includes('incomplete pages'))
        f.secondComments[0].body = 'Checked second **version** '.repeat(610);
      if (timing.includes('masked')) f.secondComments[0].body = 'Example api_key: DEMO_ONLY';
      const review = reviewer(f);
      review.run.mockImplementationOnce(async (input) => {
        if (legacy && timing !== 'legacy changed after 503' && timing !== 'legacy reverted') {
          if (timing.includes('concurrent')) {
            const success = { publication: 1, commentId: '456', offset: 0 };
            const failure = { publication: 2, commentId: '700', offset: 999999 };
            for (const args of [success, failure])
              input.onEvent('tool.started', { tool: 'read_source_review', arguments: args });
            const result = await input.onTool('read_source_review', success);
            await expect(input.onTool('read_source_review', failure)).rejects.toMatchObject({
              code: 'review_source_missing',
            });
            const reportSuccess = () =>
              input.onEvent('tool.completed', { tool: 'read_source_review', result });
            if (timing.includes('success first')) reportSuccess();
            input.onEvent('tool.failed', {
              tool: 'read_source_review',
              error: 'Offset unavailable',
            });
            if (timing.includes('error first')) reportSuccess();
          }
          for (const [publication, commentId] of [
            [1, '456'],
            [2, '700'],
          ] as const) {
            const requests: { publication: number; commentId?: string; offset?: number }[] = [
              { publication },
              { publication, commentId },
            ];
            if (publication === 2 && timing.includes('extra offset'))
              requests.push({ publication, commentId, offset: 7 });
            if (publication === 2 && timing.includes('paginated') && !timing.includes('duplicate'))
              requests.push({
                publication,
                commentId,
                offset: timing.includes('overlapping') ? 15999 : 16000,
              });
            if (publication === 2 && timing.includes('failed offset')) {
              const args = { publication, commentId, offset: 999999 };
              input.onEvent('tool.started', { tool: 'read_source_review', arguments: args });
              await expect(input.onTool('read_source_review', args)).rejects.toMatchObject({
                code: 'review_source_missing',
              });
              input.onEvent('tool.failed', {
                tool: 'read_source_review',
                error: 'Offset unavailable',
              });
            }
            if (
              publication === 2 &&
              /parallel (same offset|full and suffix|suffix only|range|paginated duplicate|invalid arguments)/.test(
                timing,
              )
            )
              requests.pop();
            for (const args of requests) {
              input.onEvent('tool.started', { tool: 'read_source_review', arguments: args });
              const result = await input.onTool('read_source_review', args);
              input.onEvent('tool.completed', { tool: 'read_source_review', result });
            }
            if (publication === 2 && timing.includes('invalid arguments')) {
              const args = { publication, commentId, offset: 0 };
              const invalid = { ...args, limit: 32 };
              const start = (inputArgs: typeof args) =>
                input.onEvent('tool.started', { tool: 'read_source_review', arguments: inputArgs });
              const fail = async () => {
                await input.onTool('read_source_review', invalid).then(
                  () => expect.unreachable('Unknown field must fail'),
                  (error) => {
                    expect(String(error)).toContain('limit');
                    input.onEvent('tool.failed', {
                      tool: 'read_source_review',
                      error: String(error),
                    });
                  },
                );
              };
              const complete = async () => {
                const result = await input.onTool('read_source_review', args);
                input.onEvent('tool.completed', { tool: 'read_source_review', result });
              };
              start(invalid);
              const sequential = timing.includes('sequential');
              if (!sequential) start(args);
              if (timing.includes('success first')) {
                await complete();
                await fail();
              } else {
                await fail();
                if (sequential) start(args);
                await complete();
              }
            } else if (publication === 2 && timing.includes('paginated duplicate')) {
              const args = { publication, commentId, offset: 0 };
              const rest = { ...args, offset: 16000 };
              const start = (arguments_: typeof args) =>
                input.onEvent('tool.started', {
                  tool: 'read_source_review',
                  arguments: arguments_,
                });
              const complete = async (arguments_: typeof args) => {
                const result = await input.onTool('read_source_review', arguments_);
                input.onEvent('tool.completed', { tool: 'read_source_review', result });
              };
              start(args);
              start(args);
              await complete(args);
              if (timing.includes('overlap')) start(rest);
              await complete(args);
              if (!timing.includes('overlap')) start(rest);
              await complete(rest);
            } else if (publication === 2 && timing.includes('parallel range')) {
              const args = { publication, commentId, offset: 0 };
              const invalid = { ...args, offset: 999999 };
              const other = { publication: 1, commentId: '456', offset: 0 };
              const concurrent = timing.includes('with 456');
              for (const request of concurrent ? [other, args, invalid] : [args, invalid])
                input.onEvent('tool.started', { tool: 'read_source_review', arguments: request });
              const result = await input.onTool('read_source_review', args);
              const success = () =>
                input.onEvent('tool.completed', { tool: 'read_source_review', result });
              if (timing.includes('success first')) success();
              await input.onTool('read_source_review', invalid).then(
                () => expect.unreachable('The range is invalid'),
                (error) => {
                  expect(error).toMatchObject({ code: 'review_source_missing' });
                  input.onEvent('tool.failed', {
                    tool: 'read_source_review',
                    error: String(error),
                  });
                },
              );
              if (timing.includes('error first')) success();
              if (concurrent) {
                const earlier = await input.onTool('read_source_review', other);
                input.onEvent('tool.completed', { tool: 'read_source_review', result: earlier });
              }
            } else if (publication === 2 && timing.includes('parallel')) {
              await Promise.all(
                (timing.includes('same offset')
                  ? [0, 0]
                  : timing.includes('full and suffix')
                    ? [0, 1]
                    : timing.includes('suffix only')
                      ? [1]
                      : [1, 2]
                ).map(async (offset) => {
                  const args = { publication, commentId, offset };
                  input.onEvent('tool.started', { tool: 'read_source_review', arguments: args });
                  const result = await input.onTool('read_source_review', args);
                  input.onEvent('tool.completed', { tool: 'read_source_review', result });
                }),
              );
            }
          }
        }
        if (result === 'findings') {
          f.thirdComments.push({ id: 800, body: 'Later fix', html_url: f.task.ref.url });
          await input.onTool('read_review', {}, 'findings');
        }
        return {
          status: 'completed',
          checkedHead: f.remote.head,
          summary: 'Verified both sources',
          verifiedCommentIds: ['456', '700'],
        };
      });
      try {
        await review.worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id).state, f.store.getTask(f.task.id).reason).toBe(
            'awaiting_publication',
          ),
        );
      } finally {
        await review.worker.stop();
      }
      f.remote.mergeable = timing === 'ready' ? true : null;
      await f.engine.publish(f.task.id);
      if (timing !== 'ready') {
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'awaiting_publication',
          feedback: { status: 'published' },
        });
        if (legacy) {
          const saved = f.store.getTask(f.task.id);
          if (
            [
              'legacy unchanged',
              'legacy unchanged after 503',
              'legacy contaminated before upgrade',
            ].includes(timing) ||
            /extra offset|parallel|failed offset|concurrent|paginated|incomplete pages|masked/.test(
              timing,
            )
          )
            delete saved.sourcePublishedFeedback;
          delete saved.reviewedDraft;
          f.store.saveTask(saved);
          f.store.db.prepare("DELETE FROM settings WHERE key GLOB 'review.comments:*'").run();
        }
        f.restart();
        if (timing === 'legacy reverted') f.secondComments[0].body = original;
        if (timing.includes('masked')) f.secondComments[0].body = 'Example api_key: [REDACTED]';
        f.remote.mergeable = true;
        if (
          timing === 'legacy changed after 503' ||
          timing === 'legacy contaminated before upgrade'
        )
          f.secondComments[0].body = 'Updated **condition**';
        if (timing === 'legacy contaminated before upgrade') {
          const saved = f.store.getTask(f.task.id);
          // Simulate the old interrupted poll which overwrote its mutable observation.
          await f.engine.broker.readReviewObservation(saved, saved.previousPublishedReview!);
          f.store.db.prepare("DELETE FROM settings WHERE key GLOB 'review.comments:*'").run();
          f.restart();
        }
        if (timing.endsWith('503')) {
          const read = f.github.getReview.bind(f.github);
          const failure = vi.spyOn(f.github, 'getReview').mockImplementation(async (...args) => {
            if (args[1].id === '123') throw new AppError('provider_503', 'Comments unavailable');
            return read(...args);
          });
          await expect(f.engine.reconcile(f.task.id)).rejects.toMatchObject({
            code: 'provider_503',
          });
          failure.mockRestore();
          f.restart();
        }
        await f.engine.reconcile(f.task.id);
      }
      expect(f.store.getTask(f.task.id).state, f.store.getTask(f.task.id).reason).toBe(
        [
          'legacy reverted',
          'legacy changed after 503',
          'legacy contaminated before upgrade',
        ].includes(timing) || /incomplete pages|masked|suffix only/.test(timing)
          ? 'needs_input'
          : result === 'clean'
            ? 'awaiting_merge'
            : 'fixing',
      );
      if (timing.includes('masked') || timing.includes('incomplete pages'))
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
      if (result === 'findings' && !timing.includes('masked')) {
        expect(f.store.activeJobs(f.task.id)).toMatchObject([{ kind: 'fix' }]);
        const author = reviewer(f);
        try {
          await author.worker.tick();
          await vi.waitFor(() => expect(author.run).toHaveBeenCalledTimes(1));
          expect(author.run.mock.calls[0][0].prompt).toContain('Later fix');
        } finally {
          await author.worker.stop();
        }
      }
      if (timing === 'legacy changed after 503' || timing === 'legacy reverted') {
        await f.engine.review(f.task.id, true);
        const next = reviewer(f);
        try {
          await next.worker.tick();
          await vi.waitFor(() => expect(next.run).toHaveBeenCalledTimes(1));
          expect(next.run.mock.calls[0][0].prompt).toContain(
            timing === 'legacy reverted' ? original : 'Updated **condition**',
          );
        } finally {
          await next.worker.stop();
        }
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['CI passing', 'unchanged'],
  ['CI passing', 'changed'],
  ['waive-checks', 'unchanged'],
  ['waive-checks', 'changed'],
  ['approve-plan', 'unchanged'],
  ['approve-plan', 'changed'],
  ['CI passing', 'current'],
  ['CI passing', 'CI fails during read'],
  ['approve-plan', 'CI fails during read'],
  ['CI passing', 'direct retry'],
  ['CI passing', 'direct retry advanced'],
  ['CI passing', 'direct retry clarify archive'],
  ['CI passing', 'direct retry clarify same archive'],
  ['CI passing', 'direct retry clarify intent'],
  ['approve-plan', 'direct retry clarify archive'],
  ['approve-plan', 'direct retry clarify intent'],
  ['approve-plan', 'direct retry advanced'],
  ['CI passing', 'direct retry after reconcile'],
  ['approve-plan', 'direct retry after reconcile'],
  ['CI passing', 'direct retry ordinary after reconcile'],
  ['CI passing', 'direct retry rewritten'],
  ['CI passing', 'direct retry verified'],
  ['approve-plan', 'direct retry'],
  ['waive-checks', 'current'],
  ['approve-plan', 'current'],
  ['CI passing', 'single'],
  ['waive-checks', 'single'],
  ['approve-plan', 'single'],
  ['waive-checks', 'account'],
  ['waive-checks', 'target'],
  ['approve-plan', 'account'],
  ['approve-plan', 'target'],
  ['CI passing', 'legacy after poll'],
  ['waive-checks', 'legacy after poll'],
  ['approve-plan', 'legacy after poll'],
  ['CI passing', 'retarget during read'],
  ['waive-checks', 'retarget during read'],
  ['approve-plan', 'retarget during read'],
  ['approve-plan', 'merged with note'],
  ['approve-plan', 'closed with note'],
  ['approve-plan', 'merged account'],
  ['approve-plan', 'merged unchanged'],
] as const)(
  'checks original publications after publishing and waiting for %s (%s)',
  async (gate, scope) => {
    const f = await reviewFixture();
    try {
      if (gate === 'approve-plan') await f.usePlanWorkspace();
      const single =
        scope !== 'unchanged' &&
        scope !== 'changed' &&
        scope !== 'current' &&
        !scope.startsWith('direct retry');
      if (single) {
        await f.engine.review(f.task.id);
        f.options.hidden = false;
        f.due();
        await f.engine.review(f.task.id);
      } else await prepareTwoPublications(f);
      const review = reviewer(f);
      review.run.mockResolvedValue({
        status: 'completed',
        checkedHead: f.remote.head,
        summary: 'Verified both',
        verifiedCommentIds: ['456', '700'],
      });
      try {
        await review.worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id).state).toBe('awaiting_publication'),
        );
      } finally {
        await review.worker.stop();
      }
      if (gate !== 'approve-plan') f.remote.checks = 'missing';
      await f.engine.publish(f.task.id);
      expect(f.store.getTask(f.task.id).state).toBe(
        gate === 'approve-plan' ? 'awaiting_plan_approval' : 'awaiting_checks',
      );
      f.restart();
      if (
        [
          'single',
          'current',
          'direct retry',
          'direct retry advanced',
          'direct retry clarify archive',
          'direct retry clarify same archive',
          'direct retry clarify intent',
          'direct retry after reconcile',
          'direct retry ordinary after reconcile',
          'direct retry rewritten',
          'direct retry verified',
          'changed',
          'legacy after poll',
          'merged with note',
          'closed with note',
        ].includes(scope)
      )
        (scope === 'current' || scope.startsWith('direct retry')
          ? f.thirdComments
          : f.comments
        ).push({
          id: 789,
          body: 'Late **source note**',
          html_url: f.task.ref.url,
        });
      if (scope === 'legacy after poll') {
        const saved = f.store.getTask(f.task.id);
        delete saved.reviewedDraft;
        saved.snapshot!.comments.push({
          id: '789',
          body: 'Late **source note**',
          url: f.task.ref.url,
        });
        f.store.saveTask(saved);
        f.restart();
      }
      if (scope.startsWith('merged'))
        Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
      if (scope === 'closed with note') f.remote.state = 'closed';
      if (scope === 'merged account') f.options.owner = 77;
      if (scope === 'retarget during read') {
        const read = f.github.getReview.bind(f.github);
        vi.spyOn(f.github, 'getReview').mockImplementationOnce(async (...args) => {
          const snapshot = await read(...args);
          f.remote.targetBranch = 'release';
          return snapshot;
        });
      }
      if (scope === 'CI fails during read') {
        const read = f.github.getReview.bind(f.github);
        vi.spyOn(f.github, 'getReview').mockImplementationOnce(async (...args) => {
          const snapshot = await read(...args);
          f.remote.checks = 'failing';
          return snapshot;
        });
      }
      const rejected = [
        'account',
        'target',
        'retarget during read',
        'merged account',
        'closed with note',
      ].includes(scope);
      if (scope === 'account') f.options.owner = 77;
      if (scope === 'target') f.remote.targetBranch = 'release';
      if (scope.startsWith('direct retry')) {
        expect(f.store.getTask(f.task.id).reviewFinished).toBe(true);
      } else if (gate === 'CI passing') {
        f.remote.checks = 'passing';
        if (rejected)
          await expect(f.engine.reconcile(f.task.id)).rejects.toMatchObject({
            code: 'draft_changed',
          });
        else await f.engine.reconcile(f.task.id);
      } else if (rejected)
        await expect(f.engine.action(f.task.id, gate, 'Owner confirmed')).rejects.toMatchObject({
          code: scope === 'closed with note' ? 'stale_plan' : 'draft_changed',
        });
      else await f.engine.action(f.task.id, gate, 'Owner confirmed');
      const saved = f.store.getTask(f.task.id);
      if (scope === 'CI fails during read') {
        expect(saved).toMatchObject({ state: 'awaiting_checks', pr: { checks: 'failing' } });
        expect(saved.approvedAt).toBeUndefined();
        return;
      }
      if (rejected) {
        expect(saved.state).not.toBe('complete');
        return;
      }
      if (!scope.startsWith('direct retry'))
        expect(saved.state, saved.reason).toBe(
          ['unchanged', 'merged unchanged'].includes(scope) ? 'complete' : 'needs_input',
        );
      if (scope === 'current' || scope === 'single')
        expect(saved.snapshot?.comments).toMatchObject([{ id: '789' }]);
      if (scope === 'current' || scope.startsWith('direct retry')) {
        f.remote.checks = 'passing';
        if (
          scope === 'direct retry advanced' ||
          (scope.startsWith('direct retry clarify') && !scope.includes('same')) ||
          scope.endsWith('after reconcile') ||
          scope === 'direct retry rewritten'
        ) {
          const plan = f.options.planDirectory;
          const base = plan
            ? await git(
                [
                  '-c',
                  'user.name=Fixture',
                  '-c',
                  'user.email=fixture@localhost',
                  'commit-tree',
                  f.remote.base + '^{tree}',
                  '-p',
                  f.remote.base,
                  '-m',
                  'Advance target',
                ],
                plan,
              )
            : 'e'.repeat(40);
          f.remote.base = f.remote.start = base;
        }
        if (scope === 'direct retry rewritten')
          vi.mocked(f.github.targetAdvanced).mockResolvedValue(false);
        if (scope.endsWith('after reconcile')) {
          await f.engine.reconcile(f.task.id);
          f.restart();
        }
        const clarification = scope.startsWith('direct retry clarify')
          ? 'Verify the offline archive before accepting.'
          : undefined;
        if (clarification) {
          const interrupted = new Error('Stopped at successor handoff');
          if (scope.endsWith('archive')) {
            const transaction = f.store.transaction.bind(f.store);
            vi.spyOn(f.store, 'transaction').mockImplementation((fn) => {
              const result = transaction(fn);
              const saved = f.store.getTask(f.task.id);
              if (!saved.review && !saved.draftStart && saved.previousPublishedReview?.id === '125')
                throw interrupted;
              return result;
            });
          } else {
            const save = f.store.saveTask.bind(f.store);
            vi.spyOn(f.store, 'saveTask').mockImplementation((task) => {
              save(task);
              if (task.draftStart && task.previousPublishedReview?.id === '125') throw interrupted;
            });
          }
          await expect(f.engine.review(f.task.id, true, clarification)).rejects.toBe(interrupted);
          expect(f.posts).toHaveLength(3);
          f.restart();
          await f.engine.review(f.task.id);
          expect(f.posts).toHaveLength(4);
        } else await f.engine.review(f.task.id, scope !== 'direct retry ordinary after reconcile');
        if (scope === 'direct retry rewritten') {
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: 'needs_input',
            review: { id: '125' },
          });
          expect(f.posts).toHaveLength(3);
          return;
        }
        const next = reviewer(f);
        next.run.mockImplementationOnce(async (input) => {
          expect(input.prompt).toContain('Late **source note**');
          if (clarification) expect(input.prompt).toContain(clarification);
          const publications = input.task.earlierPublishedFeedback?.length ?? 0;
          expect(
            await input.onTool('read_source_review', {
              publication: publications + 1,
              commentId: '789',
            }),
          ).toMatchObject({ markdown: 'Late **source note**' });
          return {
            status: 'completed',
            checkedHead: f.remote.head,
            summary: 'Only checked the two earlier findings',
            verifiedCommentIds:
              scope === 'direct retry verified' ? ['456', '700', '789'] : ['456', '700'],
          };
        });
        try {
          await vi.waitFor(async () => {
            await next.worker.tick();
            expect(f.store.getTask(f.task.id)).toMatchObject(
              scope === 'direct retry verified'
                ? { state: 'complete' }
                : { state: 'needs_input', reason: expect.stringContaining('not verified all') },
            );
          });
        } finally {
          await next.worker.stop();
        }
      }
      if (scope === 'changed')
        expect(saved.earlierPublishedFeedback?.[0]?.comments).toMatchObject([
          { id: '456' },
          { id: '789' },
        ]);
    } finally {
      f.close();
    }
  },
);

it.each([
  ['same base', 'continuous'],
  ['same base', 'archive'],
  ['same base', 'intent'],
  ['advanced base', 'continuous'],
  ['advanced base', 'archive'],
  ['advanced base', 'intent'],
] as const)(
  'preserves the published question and its answer for the successor (%s, %s)',
  async (base, checkpoint) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const question = 'Should I validate the cold archive or only the warm cache?';
      const answer = 'The first one.';
      const first = reviewer(f);
      first.run.mockImplementationOnce(async (input) => {
        await input.onTool('read_review', {}, 'review');
        await input.onTool(
          'set_summary',
          { body: 'Need to confirm which archive to check' },
          'summary',
        );
        return {
          status: 'needs_input',
          checkedHead: f.remote.head,
          summary: 'Need clarification',
          question,
        };
      });
      try {
        await first.worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id)).toMatchObject({ state: 'awaiting_publication' }),
        );
      } finally {
        await first.worker.stop();
      }
      await f.engine.publish(f.task.id);
      expect(f.store.getTask(f.task.id).openReviewQuestion?.text).toBe(question);
      if (base === 'advanced base') f.remote.base = f.remote.start = 'e'.repeat(40);
      if (checkpoint === 'continuous') await f.engine.review(f.task.id, true, answer);
      else {
        const interrupted = new Error('Stopped at successor handoff');
        if (checkpoint === 'archive') {
          const transaction = f.store.transaction.bind(f.store);
          vi.spyOn(f.store, 'transaction').mockImplementation((fn) => {
            const result = transaction(fn);
            const saved = f.store.getTask(f.task.id);
            if (!saved.review && !saved.draftStart && saved.previousPublishedReview?.id === '123')
              throw interrupted;
            return result;
          });
        } else {
          const save = f.store.saveTask.bind(f.store);
          vi.spyOn(f.store, 'saveTask').mockImplementation((task) => {
            save(task);
            if (task.draftStart && task.previousPublishedReview?.id === '123') throw interrupted;
          });
        }
        await expect(f.engine.review(f.task.id, true, answer)).rejects.toBe(interrupted);
        expect(f.posts).toHaveLength(1);
        f.restart();
        await f.engine.review(f.task.id);
      }
      const next = reviewer(f);
      try {
        await next.worker.tick();
        await vi.waitFor(() => expect(next.run).toHaveBeenCalledTimes(1));
        const input = next.run.mock.calls[0][0];
        expect(input.task.review?.id).toBe('124');
        expect(input.prompt).toContain(question);
        expect(input.prompt).toContain(answer);
        expect(f.store.getTask(f.task.id).latestClarification).toMatchObject({
          text: answer,
          question,
        });
        expect(f.posts).toHaveLength(2);
      } finally {
        await next.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['empty draft', 'claude', undefined, undefined, 'before answer'],
  ['empty draft', 'codex', undefined, undefined, 'before answer'],
  ['empty draft', 'claude', undefined, undefined, 'direct resume'],
  ['published summary', 'codex', 'author', 'question', 'direct resume'],
  ['published summary', 'codex', 'author', 'question', 'before answer'],
  ['published summary', 'codex', 'author', 'retry delivery question', 'before answer'],
  ['empty draft', 'claude', 'reviewer', 'retry delivery incomplete', 'before answer'],
  ['published summary', 'claude', 'reviewer', 'question', 'before answer'],
  ['empty draft', 'claude', 'author', 'error', 'before answer'],
  ['published summary', 'codex', 'reviewer', 'deferred question', 'after answer'],
  ['empty draft', 'claude', 'reviewer', 'deferred question', 'after answer'],
  ['empty draft', 'claude', 'reviewer', 'deferred question'],
  ['empty draft', 'codex', 'author', 'error'],
  ['empty draft', 'codex', 'author', 'question'],
  ['empty draft', 'codex', 'reviewer', 'error'],
  ['empty draft', 'codex', 'reviewer', 'question'],
  ['empty draft', 'claude', 'author', 'error'],
  ['empty draft', 'claude', 'author', 'question'],
  ['empty draft', 'claude', 'reviewer', 'error'],
  ['empty draft', 'claude', 'reviewer', 'question'],
  ['empty draft', 'claude', 'author', 'legacy error'],
  ['empty draft', 'codex', 'author'],
  ['empty draft', 'codex', 'reviewer'],
  ['empty draft', 'claude', 'author'],
  ['empty draft', 'claude', 'reviewer'],
  ['legacy empty draft', 'claude'],
  ['masked empty draft', 'claude'],
  ['empty draft', 'codex'],
  ['published summary', 'codex'],
  ['empty draft', 'claude'],
  ['published summary', 'claude'],
] as const)(
  'binds identical retry answers to the question of the current reviewer (%s, %s, %s, %s, %s)',
  async (state, engine, chatRole?, outcome?, pause?) => {
    const f = await reviewFixture();
    try {
      f.enableAutoMerge();
      const session = f.store.getGroup('auto-merge');
      f.store.saveGroup({ ...session, orchestrated: true, daddyState: 'active' });
      f.store.setSetting('autoMerge.session:' + session.id, false);
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const oldQuestion = 'Should I validate the cold archive or only the warm cache?';
      const question =
        state === 'masked empty draft'
          ? 'Should I check ROTATED_QUESTION_FIXTURE or normalized data?'
          : 'Should I check the original or normalized data?';
      const chatQuestion = 'Should I check cold or warm storage?';
      const visibleQuestion = outcome?.endsWith('question')
        ? chatQuestion
        : question.replace('ROTATED_QUESTION_FIXTURE', '[REDACTED]');
      const answer = 'The first one.';
      let questionRun: string | undefined;
      const pauseAndResume = async () => {
        await f.engine.action(f.task.id, 'pause');
        f.restart();
        await f.engine.action(f.task.id, 'resume');
      };
      for (const [currentQuestion, publish] of [
        [oldQuestion, true],
        [question, state === 'published summary'],
      ] as const) {
        const current = reviewer(f);
        current.run.mockImplementationOnce(async (input) => {
          if (publish) {
            await input.onTool('read_review', {}, 'review');
            await input.onTool('set_summary', { body: 'Need clarification' }, 'summary');
          }
          const result = {
            status: 'needs_input' as const,
            checkedHead: f.remote.head,
            summary: 'Need clarification',
            question: currentQuestion,
          };
          if (engine === 'claude') {
            const connect: ClaudeQuery = () => {
              const messages = (async function* () {
                yield {
                  type: 'result',
                  subtype: 'success',
                  is_error: false,
                  session_id: 'fixture-review',
                  structured_output: { ...result, verifiedCommentIds: [], disputedCommentIds: [] },
                  modelUsage: {},
                };
              })();
              return Object.assign(messages, { close() {} }) as unknown as ReturnType<ClaudeQuery>;
            };
            return new ClaudeRuntime({ connect }).runSession({
              ...taskSession(input),
              readPaths: [],
              workspaceRoot: input.cwd,
              processScope: {
                cacheDir: input.processScope?.cacheDir ?? input.cwd,
                env: { ...input.processScope?.env, ANTHROPIC_API_KEY: 'synthetic-local-sdk' },
              },
              profile: { engine: 'claude', model: 'sonnet', effort: 'medium' },
            });
          }
          input.onEvent('runtime.item', {
            type: 'agentMessage',
            phase: 'final_answer',
            text: JSON.stringify(result),
          });
          return result;
        });
        try {
          await current.worker.tick();
          await vi.waitFor(() =>
            expect(f.store.getTask(f.task.id).state, f.store.getTask(f.task.id).reason).toBe(
              publish ? 'awaiting_publication' : 'needs_input',
            ),
          );
        } finally {
          await current.worker.stop();
        }
        if (publish) await f.engine.publish(f.task.id);
        const completed = f.store.getTask(f.task.id);
        if (currentQuestion === question) questionRun = completed.inputRequest?.runId;
        if (!publish && engine === 'claude') expect(completed.reason).toBe(currentQuestion);
        else expect(f.engine.coordinationBlocker(completed)?.question).toBe(currentQuestion);
        if (currentQuestion === question && state === 'legacy empty draft') {
          delete completed.openReviewQuestion;
          f.store.saveTask(completed);
        }
        f.restart();
        if (currentQuestion === question) {
          if (state === 'masked empty draft') rememberSecret('ROTATED_QUESTION_FIXTURE');
          if (chatRole) {
            const chat = reviewer(f);
            chat.run.mockResolvedValue({
              status: 'completed',
              checkedHead: f.remote.head,
              summary: 'Progress only',
            });
            if (outcome?.endsWith('error'))
              chat.run.mockRejectedValue(new Error('Progress unavailable'));
            if (outcome?.endsWith('question'))
              chat.run.mockImplementation(async (input) => {
                const result = {
                  status: 'needs_input' as const,
                  checkedHead: f.remote.head,
                  summary: 'Storage needs clarification',
                  question: chatQuestion,
                };
                input.onEvent('runtime.item', {
                  type: 'agentMessage',
                  phase: 'final_answer',
                  text: JSON.stringify(result),
                });
                return result;
              });
            const retryDelivery = outcome?.startsWith('retry delivery');
            if (outcome?.startsWith('retry delivery')) {
              const respond = chat.run.getMockImplementation()!;
              chat.run.mockImplementationOnce(async (input) => {
                const result = await respond(input);
                vi.mocked(f.github.getPR).mockRejectedValueOnce(
                  new GitHubRetryError(
                    'github_read_unavailable',
                    '503',
                    Date.now() + 30000,
                    false,
                    503,
                  ),
                );
                return outcome.endsWith('question')
                  ? result
                  : { ...result, status: 'incomplete', question: undefined };
              });
            }
            await f.engine.chat(f.task.id, chatRole, 'Report progress only.');
            try {
              await chat.worker.tick();
              if (retryDelivery) {
                const deferred = await vi.waitFor(() => {
                  const [job] = f.store.activeJobs(f.task.id);
                  expect(job).toMatchObject({
                    kind: 'chat',
                    status: 'queued',
                    deferredResult: { checkedHead: f.remote.head },
                    errorCode: 'github_read_unavailable',
                  });
                  return job;
                });
                f.store.saveJob({ ...deferred, notBefore: undefined });
                await chat.worker.tick();
              }
              await vi.waitFor(() => {
                expect(chat.run).toHaveBeenCalledTimes(1);
                expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
              });
            } finally {
              await chat.worker.stop();
            }
            const chatJob = f.store.jobs(f.task.id).at(-1)!;
            expect(chatJob).toMatchObject({
              kind: 'chat',
              status: outcome?.endsWith('error') ? 'failed' : 'completed',
            });
            if (outcome?.endsWith('question')) questionRun = chatJob.id;
            if (outcome === 'legacy error') {
              const saved = f.store.getTask(f.task.id);
              delete saved.inputRequest;
              delete saved.openReviewQuestion?.runId;
              saved.resumeState = 'needs_input';
              saved.reason = 'Error: Progress unavailable';
              f.store.saveTask(saved);
            }
            f.restart();
          }
          if (pause === 'before answer') await pauseAndResume();
          if (pause === 'direct resume') {
            await f.engine.action(f.task.id, 'resume');
            f.restart();
          }
          const local = reviewer(f);
          const daddy = new Daddy(
            f.engine,
            new WorkspaceRegistry(f.store, ['/tmp']),
            new TicketWorkflow(f.engine, local.workspaces),
            local.worker,
            { runSession: vi.fn() },
            () => local.resources,
            catalogue,
          );
          const job = {
            id: 'coordinator',
            groupId: session.id,
            generation: session.generation,
            trigger: 'user' as const,
            input: 'Check the review',
            status: 'running' as const,
            profile: session.daddy,
            createdAt: session.createdAt,
          };
          const signal = new AbortController().signal;
          const taskId = f.task.id;
          const blocker = await daddy.call(job, 'read_task', { taskId }, 'read', signal);
          expect(blocker).toMatchObject({
            task: { blocker: { question: visibleQuestion } },
          });
          await expect(
            daddy.call(job, 'retry_review', { taskId }, 'without-answer', signal),
          ).rejects.toMatchObject({ code: 'review_clarification_required' });
          expect(f.store.activeJobs(taskId)).toHaveLength(0);
          if (outcome || pause)
            expect(blocker).toMatchObject({ task: { blocker: { runId: questionRun } } });
          if (outcome === 'deferred question')
            vi.mocked(f.github.getPR).mockRejectedValueOnce(
              new AppError('provider_503', 'PR temporarily unavailable'),
            );
          await daddy.call(
            job,
            'retry_review',
            { taskId, clarification: answer },
            'with-answer',
            signal,
          );
          if (outcome === 'deferred question') {
            if (pause === 'after answer') {
              await pauseAndResume();
              expect(
                f.engine.coordinationBlocker(f.store.getTask(taskId))?.question,
              ).toBeUndefined();
            }
            f.restart();
            f.due();
            await f.engine.review(f.task.id);
          }
        } else await f.engine.review(f.task.id, true, answer);
      }
      const next = reviewer(f);
      try {
        await next.worker.tick();
        await vi.waitFor(() => expect(next.run).toHaveBeenCalledTimes(1));
        const input = next.run.mock.calls[0][0];
        expect(input.prompt).toContain(visibleQuestion);
        expect(input.prompt).toContain(answer);
        expect(input.task.latestClarification).toMatchObject({
          text: answer,
          question: visibleQuestion,
        });
        if (outcome || pause) expect(input.task.latestClarification?.runId).toBe(questionRun);
        expect(input.task.review?.id).toBe(state.endsWith('empty draft') ? '124' : '125');
      } finally {
        await next.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['123', 'owner edit'],
  ['124', 'owner edit'],
  ['124', 'published'],
  ['123', 'unchanged'],
  ['123', 'owner edit', 'final PR'],
  ['123', 'published', 'final PR'],
  ['123', 'owner edit', 'read tool'],
  ['124', 'unavailable'],
] as const)(
  'checks a retried draft after refreshing publication %s (%s, %s)',
  async (source, change, timing?) => {
    const f = await reviewFixture();
    try {
      await prepareTwoPublications(f);
      const first = reviewer(f);
      try {
        await first.worker.tick();
        await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
        expect(first.run).toHaveBeenCalledOnce();
      } finally {
        await first.worker.stop();
      }
      f.restart();
      await f.engine.review(f.task.id, true);
      f.restart();
      expect(f.store.getTask(f.task.id).reviewAdmission).toBeUndefined();

      const read = f.github.getReview.bind(f.github);
      let refreshed = false;
      let failed = false;
      let readsAfterSource = 0;
      const changeDraft = () => {
        if (change === 'owner edit') f.reviews[2].body = 'Human summary\n\n' + f.reviews[2].body;
        if (change === 'published') f.reviews[2].state = 'COMMENTED';
      };
      const getPR = vi.mocked(f.github.getPR).getMockImplementation()!;
      vi.mocked(f.github.getPR).mockImplementation(async (...args) => {
        if (timing === 'final PR' && refreshed && ++readsAfterSource === 2) {
          failed = true;
          changeDraft();
        }
        return getPR(...args);
      });
      vi.spyOn(f.github, 'getReview').mockImplementation(async (...args) => {
        if (args[1].id === '125' && refreshed && change === 'unavailable' && !failed) {
          failed = true;
          throw new GitHubRetryError(
            'github_read_unavailable',
            'Final draft read unavailable',
            Date.now() + 15000,
            false,
            503,
          );
        }
        const snapshot = await read(...args);
        if (args[1].id === source && !refreshed) {
          refreshed = true;
          if (!timing) changeDraft();
        }
        return snapshot;
      });
      const next = reviewer(f);
      next.run.mockImplementation(async (input) => {
        if (timing === 'read tool') {
          changeDraft();
          expect(await input.onTool('read_review', {})).toMatchObject({
            body: expect.stringContaining('Human summary'),
          });
        }
        await input.onTool('set_summary', { body: 'Reviewed the sources' });
        return {
          status: 'completed',
          checkedHead: f.remote.head,
          summary: 'Reviewed the sources',
          verifiedCommentIds: ['456', '700'],
        };
      });
      try {
        await next.worker.tick();
        if (change === 'unavailable') {
          await vi.waitFor(() =>
            expect(f.store.activeJobs(f.task.id)).toMatchObject([
              { status: 'queued', errorCode: 'github_read_unavailable' },
            ]),
          );
          expect(next.run).not.toHaveBeenCalled();
          const [job] = f.store.activeJobs(f.task.id);
          f.store.saveJob({ ...job, notBefore: undefined });
          await next.worker.tick();
        }
        await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
        expect(refreshed).toBe(true);
        const ready = change === 'unchanged' || change === 'unavailable';
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: ready ? 'awaiting_publication' : 'needs_input',
          review: { id: '125' },
        });
        if (ready) expect(next.run).toHaveBeenCalledOnce();
        else {
          expect(next.run).toHaveBeenCalledTimes(timing === 'read tool' ? 1 : 0);
          expect(f.writeAttempts).toEqual(['POST', 'POST', 'POST']);
          if (change === 'owner edit') expect(f.reviews[2].body).toContain('Human summary');
        }
      } finally {
        await next.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['unchanged', 'owner edit', 'draft read unavailable', 'PR read unavailable'] as const)(
  'checks the current draft after refreshing live publications (%s)',
  async (change) => {
    const f = await reviewFixture();
    try {
      await prepareTwoPublications(f);
      f.restart();
      const read = f.github.getReview.bind(f.github);
      let refreshed = false;
      let interrupted = false;
      let readsAfterSource = 0;
      const getPR = vi.mocked(f.github.getPR).getMockImplementation()!;
      vi.mocked(f.github.getPR).mockImplementation(async (...args) => {
        if (change === 'PR read unavailable' && refreshed && ++readsAfterSource === 2) {
          interrupted = true;
          throw new AppError('provider_503', 'Final PR read failed');
        }
        return getPR(...args);
      });
      vi.spyOn(f.github, 'getReview').mockImplementation(async (...args) => {
        const snapshot = await read(...args);
        if (
          args[1].id === '125' &&
          refreshed &&
          change === 'draft read unavailable' &&
          !interrupted
        ) {
          interrupted = true;
          throw new AppError('provider_503', 'Final draft read failed');
        }
        if (args[1].id === '123' && !refreshed) {
          refreshed = true;
          if (change === 'owner edit') f.reviews[2].body = 'Owner summary\n\n' + f.reviews[2].body;
        }
        return snapshot;
      });
      const { worker, run } = reviewer(f);
      run.mockImplementationOnce(async (input) => {
        await input.onTool('set_summary', { body: 'Reviewed the sources' });
        return {
          status: 'completed',
          checkedHead: f.remote.head,
          summary: 'Reviewed the sources',
          verifiedCommentIds: ['456', '700'],
        };
      });
      try {
        await worker.tick();
        if (change.endsWith('unavailable')) {
          await vi.waitFor(() =>
            expect(f.store.activeJobs(f.task.id)).toMatchObject([
              { status: 'queued', errorCode: 'github_read_unavailable' },
            ]),
          );
          expect(interrupted).toBe(true);
          expect(run).not.toHaveBeenCalled();
          expect(f.writeAttempts).toEqual(['POST', 'POST', 'POST']);
          expect(f.store.getTask(f.task.id).reviewAdmission).toBe('125');
          const [job] = f.store.activeJobs(f.task.id);
          f.store.saveJob({ ...job, notBefore: undefined });
          await worker.tick();
        }
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: change === 'owner edit' ? 'needs_input' : 'awaiting_publication',
            review: { id: '125' },
          }),
        );
        expect(refreshed).toBe(true);
        if (change === 'owner edit') {
          expect(run).not.toHaveBeenCalled();
          expect(f.reviews[2].body).toContain('Owner summary');
          expect(f.writeAttempts).toEqual(['POST', 'POST', 'POST']);
        } else {
          expect(run).toHaveBeenCalledOnce();
        }
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['initial', 'retry'] as const)(
  'refreshes source Markdown after workspace preparation for the %s open reviewer',
  async (timing) => {
    const f = await reviewFixture();
    try {
      await prepareTwoPublications(f);
      if (timing === 'retry') {
        const first = reviewer(f);
        try {
          await first.worker.tick();
          await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
        } finally {
          await first.worker.stop();
        }
        f.restart();
        await f.engine.review(f.task.id, true);
      }
      const { worker, prepare, run } = reviewer(f);
      prepare.mockImplementationOnce(async () => {
        f.comments[0].body = 'Fresh **source Markdown**';
        return '/tmp';
      });
      let received: unknown;
      run.mockImplementationOnce(async (input) => {
        received = await input.onTool(
          'read_source_review',
          { publication: 1, commentId: '456' },
          'source',
        );
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Checked the input' };
      });
      try {
        await worker.tick();
        await vi.waitFor(() =>
          expect(received).toMatchObject({ markdown: 'Fresh **source Markdown**' }),
        );
        expect(run.mock.calls[0][0].prompt).toContain('Fresh **source Markdown**');
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['service publication', 'manual publication', 'CI'] as const)(
  'starts the author with long recovered feedback after %s',
  async (phase) => {
    const f = await reviewFixture();
    try {
      const addLong = () => {
        for (let id = 1000; id < 1032; id++)
          f.comments.push({
            id,
            body: 'Known **finding** ' + 'x'.repeat(35000),
            html_url: f.task.ref.url,
          });
      };
      if (phase === 'CI') {
        await holdEarlyPublication(f);
        addLong();
        f.remote.checks = 'failing';
        await f.engine.review(f.task.id, true);
      } else {
        await f.engine.review(f.task.id);
        f.options.hidden = false;
        f.due();
        await f.engine.review(f.task.id);
        const review = reviewer(f);
        review.run.mockImplementationOnce(async ({ onTool }) => {
          addLong();
          await onTool('read_review', {}, 'findings');
          return { status: 'completed', checkedHead: f.remote.head, summary: 'Reviewed' };
        });
        try {
          await review.worker.tick();
          await vi.waitFor(() =>
            expect(f.store.getTask(f.task.id).state).toBe('awaiting_publication'),
          );
        } finally {
          await review.worker.stop();
        }
        if (phase === 'service publication') await f.engine.publish(f.task.id);
        else {
          f.reviews[0].state = 'COMMENTED';
          await f.engine.reconcile(f.task.id);
        }
      }
      f.restart();
      const { worker, run } = reviewer(f);
      let verified = false;
      run.mockImplementationOnce(async (input) => {
        const expected = f.comments.map(({ id, body }) => ({
          publication: 1,
          commentId: String(id),
          digest: createHash('sha256').update(body).digest('hex'),
        }));
        const runtime = new CodexRuntime({
          executable: process.execPath,
          args: [
            resolve('tests/fixtures/fake-codex.mjs'),
            'input-limit-sources',
            '',
            JSON.stringify(expected),
          ],
          timeoutMs: 12000,
        });
        const result = await runtime.run(input);
        expect(result.summary).toBe('Verified callback ordering');
        expect(input.job.kind).toBe('fix');
        expect(input.prompt.length).toBeLessThan(1048576);
        verified = true;
        return { ...result, status: 'incomplete' };
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(verified).toBe(true), { timeout: 12500 });
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['open', 'long'],
  ['merged', 'long'],
  ['open', 'short'],
] as const)(
  'starts Codex with a paginated source index on a %s PR (%s paths)',
  async (route, length) => {
    const f = await reviewFixture();
    try {
      await holdEarlyPublication(f);
      const path = length === 'long' ? 'folder/'.repeat(112) + 'example.ts' : 'example.ts';
      Object.assign(f.comments[0], { body: 'Short **note**', line: 1, path });
      for (let line = 2; line <= 1250; line++)
        f.comments.push({
          id: 5000 + line,
          body: 'Short **note**',
          line,
          path,
          html_url: f.task.ref.url,
        });
      if (route === 'merged') {
        Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
        await f.engine.action(f.task.id, 'verify-merge');
      } else await f.engine.review(f.task.id, true);
      const { worker, run } = reviewer(f);
      let verified = false;
      run.mockImplementationOnce(async (input) => {
        const expected = [f.comments[0], f.comments[624], f.comments.at(-1)!].map(
          ({ id, body }) => ({
            publication: 1,
            commentId: String(id),
            digest: createHash('sha256').update(body).digest('hex'),
          }),
        );
        const runtime = new CodexRuntime({
          executable: process.execPath,
          args: [
            resolve('tests/fixtures/fake-codex.mjs'),
            'input-limit-sources',
            '',
            JSON.stringify(expected),
          ],
          timeoutMs: 12000,
        });
        const result = await runtime.run(input);
        expect(result.summary).toBe('Verified callback ordering');
        expect(input.prompt.length).toBeLessThan(1048576);
        if (length === 'long') {
          const entries: unknown[] = [];
          let offset: number | null = 0;
          while (offset !== null) {
            const page = (await input.onTool(
              'read_source_review',
              { publication: 1, list: true, offset },
              'list',
            )) as { comments: unknown[]; nextOffset: number | null };
            entries.push(...page.comments);
            offset = page.nextOffset;
          }
          expect(entries).toEqual(
            f.comments.map(({ id, line, path }) => ({
              id: String(id),
              location: { line, path, side: 'RIGHT' },
            })),
          );
        } else {
          expect(input.prompt).toContain('"id": "6250"');
          expect(input.prompt).toContain('"line": 1250');
        }
        verified = true;
        return { ...result, status: 'incomplete' };
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(verified).toBe(true), { timeout: 12500 });
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

async function failProviderCommentLookup(
  f: Awaited<ReturnType<typeof reviewFixture>>,
  job: Parameters<Engine['broker']['call']>[0],
  tool: 'edit_comment' | 'remove_comment',
  beganBeforeReceipt = false,
) {
  const args =
    tool === 'edit_comment'
      ? { id: '789', body: 'Edit neighboring finding' }
      : { id: '789', reason: 'Remove neighboring finding', outcome: 'withdrawn' };
  const read = f.github.getReview.bind(f.github);
  const reads = vi
    .spyOn(f.github, 'getReview')
    .mockImplementationOnce((...params) => read(...params))
    .mockImplementationOnce(async (...params) => {
      const snapshot = await read(...params);
      f.options.directReadFailure = true;
      return snapshot;
    });
  if (!beganBeforeReceipt)
    f.store.event(f.task.id, 'tool.started', { tool, arguments: args }, job.id);
  try {
    await f.engine.broker.call(job, tool, args, 'neighbor').then(
      () => expect.unreachable('The provider lookup should fail'),
      (error) => {
        expect(error).toMatchObject({ code: 'provider_503' });
        f.store.event(f.task.id, 'tool.failed', { tool, error: String(error) }, job.id);
      },
    );
    expect(
      f.store.db
        .prepare("SELECT 1 FROM operations WHERE id GLOB ? AND status='pending'")
        .get('*:' + tool + ':neighbor:*'),
    ).toBeDefined();
  } finally {
    reads.mockRestore();
    f.options.directReadFailure = false;
  }
}
async function failParallelFirstLookups(
  f: Awaited<ReturnType<typeof reviewFixture>>,
  job: Parameters<Engine['broker']['call']>[0],
) {
  const calls = ['789', '790'].map((id) => ({ id, body: 'Would write' }));
  for (const args of calls)
    f.store.event(f.task.id, 'tool.started', { tool: 'edit_comment', arguments: args }, job.id);
  f.options.directReadFailure = true;
  try {
    await Promise.all(
      calls.map(async (args) => {
        await f.engine.broker.call(job, 'edit_comment', args, 'first-' + args.id).then(
          () => expect.unreachable('The first GET should fail'),
          (error) => {
            expect(error).toMatchObject({ code: 'provider_503' });
            f.store.event(
              f.task.id,
              'tool.failed',
              { tool: 'edit_comment', error: String(error) },
              job.id,
            );
          },
        );
      }),
    );
  } finally {
    f.options.directReadFailure = false;
  }
}

it.each([
  'receipt',
  'saved header',
  'legacy receipt',
  'legacy cancelled read',
  'legacy cancelled completed read',
  'legacy owner edit',
  'legacy masked owner edit',
  'legacy failed owner edit',
  'legacy interrupted owner edit',
  'legacy interrupted failed owner edit',
  'legacy owner edit other tool',
  'legacy owner edit decision',
  'legacy owner edit second lookup fails',
  'legacy failure before GET header',
  'legacy fresh add failure before GET header',
  'legacy remove failure before GET header',
  'legacy cross tool failure before GET header',
  'legacy rotated owner edit',
  'legacy compound masked owner edit',
  'legacy ordered masked owner edit',
  'legacy owner edit lookup before receipt edit_comment',
  'legacy two failures before GET header',
  'legacy owner edit lookup edit_comment',
  'legacy owner edit lookup remove_comment',
  'legacy failed masked owner edit',
] as const)(
  'replays the confirmed A B A summary after restarting at the %s',
  async (checkpoint) => {
    const f = await reviewFixture();
    const textB =
      checkpoint === 'legacy ordered masked owner edit'
        ? 'Archive HISTORICAL_ONLY_api_key: x and api_key: y'
        : checkpoint === 'legacy compound masked owner edit'
          ? 'Archive (ONLY_OLD) api_key: x'
          : checkpoint === 'legacy rotated owner edit'
            ? 'Historical SAMPLE_ROTATED_HEADER'
            : checkpoint.includes('masked owner edit')
              ? 'Example api_key: DEMO_ONLY'
              : 'Summary B';
    const textA = 'Summary A';
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const { worker, run } = reviewer(f);
      let file: string | undefined;
      let job: Parameters<typeof f.engine.broker.call>[0] | undefined;
      let beforeReceipt: { key: string; value: string } | undefined;
      const event = f.store.event.bind(f.store);
      vi.spyOn(f.store, 'event').mockImplementation((id, type, data, runId) => {
        if (
          checkpoint.includes('lookup before receipt') &&
          type === 'operation.completed' &&
          String((data as { operationId: string }).operationId).includes(':third:')
        )
          event(
            id,
            'tool.started',
            {
              tool: 'edit_comment',
              arguments: { id: '789', body: 'Edit neighboring finding' },
            },
            job!.id,
          );
        if (
          checkpoint.startsWith('legacy') &&
          type === 'operation.started' &&
          String((data as { operationId: string }).operationId).includes(':set_summary:third:')
        )
          beforeReceipt = f.store.db
            .prepare("SELECT key,value FROM settings WHERE key GLOB 'review.header:*'")
            .get() as typeof beforeReceipt;
        const result = event(id, type, data, runId);
        if (
          checkpoint !== 'saved header' &&
          type === 'operation.completed' &&
          String((data as { operationId: string }).operationId).includes(':set_summary:third:')
        ) {
          file = f.capture();
          // Recreate the legacy on-disk cut, when the receipt and its evidence were separate writes.
          if (beforeReceipt) {
            const legacy = new Store(file);
            try {
              legacy.db
                .prepare('UPDATE settings SET value=? WHERE key=?')
                .run(beforeReceipt.value, beforeReceipt.key);
            } finally {
              legacy.close();
            }
          }
        }
        return result;
      });
      run.mockImplementationOnce(async (input) => {
        job = input.job;
        if (checkpoint.startsWith('legacy cancelled')) {
          const cancelled = {
            ...job,
            id: 'previous-review',
            generation: job.generation - 1,
            status: 'cancelled' as const,
          };
          f.store.saveJob(cancelled);
          f.store.event(
            f.task.id,
            'tool.started',
            { tool: 'read_review', arguments: {} },
            cancelled.id,
          );
          if (checkpoint.includes('completed')) {
            const result = await input.onTool('read_review', {}, 'previous-read');
            f.store.event(
              f.task.id,
              'tool.completed',
              { tool: 'read_review', result },
              cancelled.id,
            );
          }
        }
        if (checkpoint.includes('owner edit lookup'))
          f.comments.push({ id: 789, body: 'Neighbor', html_url: f.task.ref.url });
        await input.onTool('read_review', {}, 'read');
        for (const [call, text] of [
          ['first', textA],
          ['second', textB],
          ['third', textA],
        ])
          await input.onTool('set_summary', { body: text }, call);
        if (checkpoint === 'saved header') file = f.capture();
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Checked journal' };
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(file).toBeDefined());
      } finally {
        await worker.stop();
      }
      f.restart(file);
      if (checkpoint.includes('owner edit')) {
        const saved = f.store.getTask(f.task.id);
        const replayJob = { ...job!, generation: saved.generation };
        f.reviews[0].body = textB + '\n\n' + tag(saved.review!.marker);
        if (checkpoint === 'legacy compound masked owner edit') rememberSecret('ONLY_OLD');
        if (checkpoint === 'legacy ordered masked owner edit')
          rememberSecret('HISTORICAL_ONLY_api_key');
        if (checkpoint.includes('owner edit lookup')) {
          await failProviderCommentLookup(
            f,
            replayJob,
            checkpoint.endsWith('edit_comment') ? 'edit_comment' : 'remove_comment',
            checkpoint.includes('lookup before receipt'),
          );
        } else if (checkpoint.endsWith('decision')) {
          const args = { outcome: 'accepted', reason: 'Reviewed the finding' };
          f.store.event(
            saved.id,
            'tool.started',
            { tool: 'record_decision', arguments: args },
            replayJob.id,
          );
          const result = await f.engine.broker.call(replayJob, 'record_decision', args, 'decision');
          f.store.event(
            saved.id,
            'tool.completed',
            { tool: 'record_decision', result },
            replayJob.id,
          );
        } else if (checkpoint.endsWith('second lookup fails')) {
          const args = {
            key: 'other-note',
            body: 'Other finding',
            path: 'app.ts',
            line: 1,
            side: 'RIGHT',
          };
          f.store.db
            .prepare('INSERT INTO operations VALUES (?,?,?,?,NULL)')
            .run(
              saved.review!.marker + ':comment:' + args.key,
              saved.id,
              'pending',
              createHash('sha256').update(JSON.stringify(args)).digest('hex'),
            );
          f.store.event(
            saved.id,
            'tool.started',
            { tool: 'add_comment', arguments: args },
            replayJob.id,
          );
          const read = f.github.getReview.bind(f.github);
          const firstRead = vi
            .spyOn(f.github, 'getReview')
            .mockImplementationOnce(async (...params) => {
              const snapshot = await read(...params);
              f.options.directReadFailure = true;
              return snapshot;
            });
          await f.engine.broker.call(replayJob, 'add_comment', args, 'other-write').then(
            () => expect.unreachable('The second GET should fail'),
            (error) => {
              expect(error).toMatchObject({ code: 'provider_503' });
              f.store.event(
                saved.id,
                'tool.failed',
                { tool: 'add_comment', error: String(error) },
                replayJob.id,
              );
            },
          );
          f.options.directReadFailure = false;
          firstRead.mockRestore();
        } else if (checkpoint.endsWith('other tool')) {
          f.store.event(
            saved.id,
            'tool.started',
            { tool: 'add_comment', arguments: {} },
            replayJob.id,
          );
          vi.spyOn(f.github, 'createComment').mockImplementationOnce(
            async (_ref, _handle, body, marker, location) => {
              const markdown = body + '\n\n' + tag(marker);
              f.comments.push({ id: 789, body: markdown, html_url: f.task.ref.url });
              return {
                id: '789',
                nodeId: 'finding-789',
                body: markdown,
                url: f.task.ref.url,
                location: location!,
                marker,
              };
            },
          );
          const result = await f.engine.broker.call(
            replayJob,
            'add_comment',
            { key: 'other-note', body: 'Other finding', path: 'app.ts', line: 1 },
            'other-write',
          );
          f.store.event(saved.id, 'tool.completed', { tool: 'add_comment', result }, replayJob.id);
        } else {
          f.store.event(
            saved.id,
            'tool.started',
            { tool: 'read_review', arguments: {} },
            replayJob.id,
          );
          if (checkpoint.includes('failed')) {
            f.options.commentsStatus = 503;
            await expect(
              f.engine.broker.call(replayJob, 'read_review', {}, 'owner-read'),
            ).rejects.toMatchObject({ code: 'provider_503' });
            if (!checkpoint.includes('interrupted'))
              f.store.event(
                saved.id,
                'tool.failed',
                { tool: 'read_review', error: 'Page unavailable' },
                replayJob.id,
              );
            f.options.commentsStatus = 200;
          } else {
            const result = await f.engine.broker.call(replayJob, 'read_review', {}, 'owner-read');
            if (!checkpoint.includes('interrupted'))
              f.store.event(
                saved.id,
                'tool.completed',
                redactEvent({ tool: 'read_review', result }),
                replayJob.id,
              );
          }
        }
      }
      if (checkpoint === 'legacy two failures before GET header') {
        const saved = f.store.getTask(f.task.id);
        await failParallelFirstLookups(f, { ...job!, generation: saved.generation });
      }
      if (checkpoint.endsWith('failure before GET header')) {
        const saved = f.store.getTask(f.task.id);
        const replayJob = { ...job!, generation: saved.generation };
        const tool = checkpoint.includes('cross tool')
          ? 'edit_comment'
          : checkpoint.includes('remove failure')
            ? 'remove_comment'
            : checkpoint.includes('fresh add')
              ? 'add_comment'
              : 'read_review';
        const args =
          tool === 'add_comment'
            ? { key: 'fresh-finding', body: 'Finding', path: 'app.ts', line: 1 }
            : tool === 'edit_comment'
              ? { body: 'Would write', id: '456' }
              : tool === 'remove_comment'
                ? { id: '456', reason: 'Remove finding', outcome: 'withdrawn' }
                : {};
        f.store.event(saved.id, 'tool.started', { tool, arguments: args }, replayJob.id);
        f.options.directReadFailure = true;
        await f.engine.broker.call(replayJob, tool, args, 'no-header').catch((error) => {
          expect(error).toMatchObject({ code: 'provider_503' });
          f.store.event(saved.id, 'tool.failed', { tool, error: String(error) }, replayJob.id);
        });
        f.options.directReadFailure = false;
      }
      if (checkpoint === 'legacy rotated owner edit') {
        f.restart();
        rememberSecret('SAMPLE_ROTATED_HEADER');
      }
      if (checkpoint.startsWith('legacy'))
        f.store.db.exec(
          "UPDATE settings SET value=json_remove(value,'$.observedAfter') WHERE key GLOB 'review.header:*'",
        );
      const task = f.store.getTask(f.task.id);
      if (checkpoint.includes('owner edit')) {
        const replayJob = { ...job!, generation: task.generation };
        f.options.directBody = textA + '\n\n' + tag(task.review!.marker);
        await expect(
          f.engine.broker.call(replayJob, 'set_summary', { body: textA }, 'third'),
        ).rejects.toMatchObject({ code: 'github_read_unavailable' });
        await expect(
          f.engine.broker.call(replayJob, 'set_summary', { body: 'Summary C' }, 'fourth'),
        ).rejects.toMatchObject({ code: 'github_read_unavailable' });
        expect(f.reviews[0].body).toContain(textB);
        expect(f.writeAttempts).toEqual(['POST', 'PUT', 'PUT', 'PUT']);
        return;
      }
      await expect(
        f.engine.broker.call(
          { ...job!, generation: task.generation },
          'set_summary',
          { body: textA },
          'third',
        ),
      ).resolves.toEqual({ summaryUpdated: true });
      expect(f.writeAttempts).toEqual(['POST', 'PUT', 'PUT', 'PUT']);
      const replayJob = { ...job!, generation: task.generation };
      await expect(
        f.engine.broker.call(replayJob, 'read_review', {}, 'after'),
      ).resolves.toMatchObject({ body: expect.stringContaining(textA) });
      await expect(
        f.engine.broker.call(replayJob, 'set_summary', { body: 'Summary C' }, 'fourth'),
      ).resolves.toEqual({ summaryUpdated: true });
      expect(f.reviews[0].body).toContain('Summary C');
    } finally {
      f.close();
    }
  },
);

it.each([
  'receipt',
  'saved comment',
  'legacy receipt',
  'legacy cancelled read',
  'legacy cancelled completed read',
  'legacy owner edit',
  'legacy masked owner edit',
  'legacy failed owner edit',
  'legacy interrupted owner edit',
  'legacy interrupted failed owner edit',
  'legacy owner edit other tool',
  'legacy owner edit decision',
  'legacy owner edit second lookup fails',
  'legacy failure before GET header',
  'legacy fresh add failure before GET header',
  'legacy cross tool failure before GET header',
  'legacy rotated owner edit',
  'legacy compound masked owner edit',
  'legacy ordered masked owner edit',
  'legacy owner edit lookup before receipt edit_comment',
  'legacy two failures before GET header',
  'legacy owner edit lookup edit_comment',
  'legacy owner edit lookup remove_comment',
  'legacy failed masked owner edit',
  'legacy masked replay',
  'legacy masked replay with 60 repeats',
  'legacy masked replay with 6 repeats',
  'legacy masked replay with empty previous value',
  'legacy masked replay with short previous value',
  'legacy masked owner edit both plausible',
] as const)(
  'replays the confirmed A B A comment edit after restarting at the %s',
  async (checkpoint) => {
    const f = await reviewFixture();
    const textB = checkpoint.includes(' repeats')
      ? 'Archive ' + 'x, '.repeat(checkpoint.includes('60 repeats') ? 60 : 6) + 'x.'
      : checkpoint === 'legacy ordered masked owner edit'
        ? 'Archive HISTORICAL_ONLY_api_key: x and api_key: y'
        : checkpoint === 'legacy compound masked owner edit'
          ? 'Archive (ONLY_OLD) api_key: x'
          : checkpoint === 'legacy rotated owner edit'
            ? 'Historical SAMPLE_ROTATED_COMMENT'
            : checkpoint.endsWith('both plausible')
              ? 'Archive (OWNER_SAMPLE)'
              : checkpoint.includes('masked owner edit')
                ? 'Example api_key: DEMO_ONLY'
                : checkpoint.includes('empty previous')
                  ? 'Archive ()'
                  : checkpoint.includes('short previous')
                    ? 'Archive (x)'
                    : 'B';
    const textA = checkpoint.includes(' repeats')
      ? 'Archive ' + 'DEMO_ONLY, '.repeat(5) + 'DEMO_ONLY visible DEMO_ONLY.'
      : checkpoint.startsWith('legacy masked replay') || checkpoint.endsWith('both plausible')
        ? 'Archive (DEMO_ONLY)'
        : 'A';
    if (textA.startsWith('Archive')) rememberSecret('DEMO_ONLY');
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const { worker, run } = reviewer(f);
      const nativeUpdate = f.github.updateComment.bind(f.github);
      const update = vi
        .spyOn(f.github, 'updateComment')
        .mockImplementation(async (_ref, _handle, id, body) => {
          if (id === '789') return nativeUpdate(_ref, _handle, id, body);
          f.comments[0].body = body;
          return { id, body, url: f.task.ref.url };
        });
      let file: string | undefined;
      let job: Parameters<typeof f.engine.broker.call>[0] | undefined;
      let beforeReceipt: { key: string; value: string } | undefined;
      const event = f.store.event.bind(f.store);
      vi.spyOn(f.store, 'event').mockImplementation((id, type, data, runId) => {
        if (
          checkpoint.includes('lookup before receipt') &&
          type === 'operation.completed' &&
          String((data as { operationId: string }).operationId).includes(':third:')
        )
          event(
            id,
            'tool.started',
            {
              tool: 'edit_comment',
              arguments: { id: '789', body: 'Edit neighboring finding' },
            },
            job!.id,
          );
        if (
          checkpoint.startsWith('legacy') &&
          type === 'operation.started' &&
          String((data as { operationId: string }).operationId).includes(':edit_comment:third:')
        )
          beforeReceipt = f.store.db
            .prepare("SELECT key,value FROM settings WHERE key GLOB 'review.comments:*'")
            .get() as typeof beforeReceipt;
        const result = event(id, type, data, runId);
        if (
          checkpoint !== 'saved comment' &&
          type === 'operation.completed' &&
          String((data as { operationId: string }).operationId).includes(':edit_comment:third:')
        ) {
          file = f.capture();
          // Recreate the legacy on-disk cut, when the receipt and its evidence were separate writes.
          if (beforeReceipt) {
            const legacy = new Store(file);
            try {
              legacy.db
                .prepare('UPDATE settings SET value=? WHERE key=?')
                .run(beforeReceipt.value, beforeReceipt.key);
            } finally {
              legacy.close();
            }
          }
        }
        return result;
      });
      run.mockImplementationOnce(async (input) => {
        job = input.job;
        if (checkpoint.startsWith('legacy cancelled')) {
          const cancelled = {
            ...job,
            id: 'previous-review',
            generation: job.generation - 1,
            status: 'cancelled' as const,
          };
          f.store.saveJob(cancelled);
          f.store.event(
            f.task.id,
            'tool.started',
            { tool: 'read_review', arguments: {} },
            cancelled.id,
          );
          if (checkpoint.includes('completed')) {
            const result = await input.onTool('read_review', {}, 'previous-read');
            f.store.event(
              f.task.id,
              'tool.completed',
              { tool: 'read_review', result },
              cancelled.id,
            );
          }
        }
        f.comments.push({ id: 456, body: 'Original', html_url: f.task.ref.url });
        if (checkpoint.includes('owner edit lookup'))
          f.comments.push({ id: 789, body: 'Neighbor', html_url: f.task.ref.url });
        await input.onTool('read_review', {}, 'read');
        for (const [call, body] of [
          ['first', textA],
          ['second', textB],
          ['third', textA],
        ])
          await input.onTool('edit_comment', { id: '456', body }, call);
        if (checkpoint === 'saved comment') file = f.capture();
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Checked journal' };
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(file).toBeDefined());
      } finally {
        await worker.stop();
      }
      f.restart(file);
      if (checkpoint.includes('owner edit') || checkpoint.startsWith('legacy masked replay')) {
        const saved = f.store.getTask(f.task.id);
        const replayJob = { ...job!, generation: saved.generation };
        f.comments[0].body = checkpoint.includes('owner edit') ? textB : textA;
        if (checkpoint === 'legacy compound masked owner edit') rememberSecret('ONLY_OLD');
        if (checkpoint === 'legacy ordered masked owner edit')
          rememberSecret('HISTORICAL_ONLY_api_key');
        if (checkpoint.includes('owner edit lookup')) {
          await failProviderCommentLookup(
            f,
            replayJob,
            checkpoint.endsWith('edit_comment') ? 'edit_comment' : 'remove_comment',
            checkpoint.includes('lookup before receipt'),
          );
        } else if (checkpoint.endsWith('decision')) {
          const args = { outcome: 'accepted', reason: 'Reviewed the finding', commentId: '456' };
          f.store.event(
            saved.id,
            'tool.started',
            { tool: 'record_decision', arguments: args },
            replayJob.id,
          );
          const result = await f.engine.broker.call(replayJob, 'record_decision', args, 'decision');
          f.store.event(
            saved.id,
            'tool.completed',
            { tool: 'record_decision', result },
            replayJob.id,
          );
        } else if (checkpoint.endsWith('second lookup fails')) {
          const args = {
            key: 'other-note',
            body: 'Other finding',
            path: 'app.ts',
            line: 1,
            side: 'RIGHT',
          };
          f.store.db
            .prepare('INSERT INTO operations VALUES (?,?,?,?,NULL)')
            .run(
              saved.review!.marker + ':comment:' + args.key,
              saved.id,
              'pending',
              createHash('sha256').update(JSON.stringify(args)).digest('hex'),
            );
          f.store.event(
            saved.id,
            'tool.started',
            { tool: 'add_comment', arguments: args },
            replayJob.id,
          );
          const read = f.github.getReview.bind(f.github);
          const firstRead = vi
            .spyOn(f.github, 'getReview')
            .mockImplementationOnce(async (...params) => {
              const snapshot = await read(...params);
              f.options.directReadFailure = true;
              return snapshot;
            });
          await f.engine.broker.call(replayJob, 'add_comment', args, 'other-write').then(
            () => expect.unreachable('The second GET should fail'),
            (error) => {
              expect(error).toMatchObject({ code: 'provider_503' });
              f.store.event(
                saved.id,
                'tool.failed',
                { tool: 'add_comment', error: String(error) },
                replayJob.id,
              );
            },
          );
          f.options.directReadFailure = false;
          firstRead.mockRestore();
        } else if (checkpoint.endsWith('other tool')) {
          f.store.event(
            saved.id,
            'tool.started',
            { tool: 'set_summary', arguments: {} },
            replayJob.id,
          );
          await f.engine.broker.call(
            replayJob,
            'set_summary',
            { body: 'Observed the draft' },
            'other-write',
          );
          f.store.event(
            saved.id,
            'tool.completed',
            { tool: 'set_summary', result: { summaryUpdated: true } },
            replayJob.id,
          );
        } else {
          f.store.event(
            saved.id,
            'tool.started',
            { tool: 'read_review', arguments: {} },
            replayJob.id,
          );
          if (checkpoint.includes('failed')) {
            f.comments.push(
              ...Array.from({ length: 99 }, (_, index) => ({
                id: 1000 + index,
                body: 'Other finding',
                html_url: f.task.ref.url,
              })),
            );
            f.options.laterCommentsStatus = 503;
            await expect(
              f.engine.broker.call(replayJob, 'read_review', {}, 'owner-read'),
            ).rejects.toMatchObject({ code: 'provider_503' });
            if (!checkpoint.includes('interrupted'))
              f.store.event(
                saved.id,
                'tool.failed',
                { tool: 'read_review', error: 'Page unavailable' },
                replayJob.id,
              );
            f.options.laterCommentsStatus = 200;
          } else {
            const result = await f.engine.broker.call(replayJob, 'read_review', {}, 'owner-read');
            if (!checkpoint.includes('interrupted'))
              f.store.event(
                saved.id,
                'tool.completed',
                checkpoint.endsWith('both plausible')
                  ? {
                      tool: 'read_review',
                      result: {
                        ...(result as object),
                        comments: [{ id: '456', body: 'Archive ([REDACTED])' }],
                      },
                    }
                  : redactEvent({ tool: 'read_review', result }),
                replayJob.id,
              );
          }
        }
      }
      if (checkpoint === 'legacy two failures before GET header') {
        const saved = f.store.getTask(f.task.id);
        await failParallelFirstLookups(f, { ...job!, generation: saved.generation });
      }
      if (checkpoint.endsWith('failure before GET header')) {
        const saved = f.store.getTask(f.task.id);
        const replayJob = { ...job!, generation: saved.generation };
        const tool = checkpoint.includes('cross tool')
          ? 'set_summary'
          : checkpoint.includes('fresh add')
            ? 'add_comment'
            : 'read_review';
        const args =
          tool === 'add_comment'
            ? { key: 'fresh-finding', body: 'Finding', path: 'app.ts', line: 1 }
            : tool === 'set_summary'
              ? { body: 'Would write' }
              : {};
        f.store.event(saved.id, 'tool.started', { tool, arguments: args }, replayJob.id);
        f.options.directReadFailure = true;
        await f.engine.broker.call(replayJob, tool, args, 'no-header').catch((error) => {
          expect(error).toMatchObject({ code: 'provider_503' });
          f.store.event(saved.id, 'tool.failed', { tool, error: String(error) }, replayJob.id);
        });
        f.options.directReadFailure = false;
      }
      if (checkpoint === 'legacy rotated owner edit') {
        f.restart();
        rememberSecret('SAMPLE_ROTATED_COMMENT');
      }
      if (checkpoint.startsWith('legacy'))
        f.store.db.exec(
          "UPDATE settings SET value=json_remove(value,'$[0][1].observedAfter') WHERE key GLOB 'review.comments:*'",
        );
      const task = f.store.getTask(f.task.id);
      if (checkpoint.includes('owner edit')) {
        const replayJob = { ...job!, generation: task.generation };
        const read = f.github.getReview.bind(f.github);
        vi.spyOn(f.github, 'getReview').mockImplementation(async (...args) => {
          f.comments[0].body = textA;
          try {
            return await read(...args);
          } finally {
            f.comments[0].body = textB;
          }
        });
        await expect(
          f.engine.broker.call(replayJob, 'edit_comment', { id: '456', body: textA }, 'third'),
        ).rejects.toMatchObject({ code: 'draft_changed' });
        await f.engine.broker.call(replayJob, 'read_review', {}, 'after');
        await expect(
          f.engine.broker.call(replayJob, 'edit_comment', { id: '456', body: 'C' }, 'fourth'),
        ).rejects.toMatchObject({ code: 'draft_changed' });
        expect(f.comments[0].body).toBe(textB);
        expect(update.mock.calls.filter((call) => call[2] === '456')).toHaveLength(3);
        return;
      }
      await expect(
        f.engine.broker.call(
          { ...job!, generation: task.generation },
          'edit_comment',
          { id: '456', body: textA },
          'third',
        ),
      ).resolves.toMatchObject({ id: '456', body: textA });
      expect(update).toHaveBeenCalledTimes(3);
      const replayJob = { ...job!, generation: task.generation };
      await expect(
        f.engine.broker.call(replayJob, 'read_review', {}, 'after'),
      ).resolves.toMatchObject({ comments: [{ id: '456', body: textA }] });
      await expect(
        f.engine.broker.call(replayJob, 'edit_comment', { id: '456', body: 'C' }, 'fourth'),
      ).resolves.toMatchObject({ id: '456', body: 'C' });
      expect(update).toHaveBeenCalledTimes(4);
    } finally {
      f.close();
    }
  },
);

it.each([
  'before',
  'stale before',
  'after',
  'before receipt survives restart',
  'before operation.completed',
  'at operation.completed',
] as const)(
  'does not let a summary receipt supersede an owner observation %s the PUT response',
  async (timing) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const { worker, run } = reviewer(f);
      let file: string | undefined;
      let job: Parameters<typeof f.engine.broker.call>[0] | undefined;
      const event = f.store.event.bind(f.store);
      if (timing.endsWith('operation.completed')) {
        vi.spyOn(f.store, 'event').mockImplementation((...args) => {
          if (
            args[1] === 'operation.completed' &&
            String((args[2] as { operationId?: string }).operationId).includes(':set_summary:')
          ) {
            if (timing === 'before operation.completed') file = f.capture();
            const result = event(...args);
            if (timing === 'at operation.completed') file = f.capture();
            return result;
          }
          return event(...args);
        });
      }
      const sent = pendingResponse<void>();
      const response = pendingResponse<void>();
      if (timing !== 'after') {
        const update = f.github.updateSummary.bind(f.github);
        vi.spyOn(f.github, 'updateSummary').mockImplementationOnce(async (...args) => {
          await update(...args);
          sent.resolve();
          await response.promise;
        });
      }
      run.mockImplementationOnce(async (input) => {
        job = input.job;
        await input.onTool('read_review', {}, 'read');
        const write = input.onTool('set_summary', { body: 'A' }, 'first');
        if (timing !== 'after') await sent.promise;
        else await write;
        try {
          f.reviews[0].body = 'Owner **B**\n\n' + tag(input.task.review!.marker);
          await input.onTool('read_review', {}, 'owner');
          if (timing === 'before receipt survives restart') file = f.capture();
          if (timing === 'stale before') {
            f.options.directBody = 'A\n\n' + tag(input.task.review!.marker);
            await input.onTool('read_review', {}, 'replica').catch((error: unknown) => {
              expect(error).toMatchObject({ code: 'github_read_unavailable' });
            });
          }
        } finally {
          response.resolve();
        }
        await write;
        if (!file) file = f.capture();
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Checked owner note' };
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(file).toBeDefined());
      } finally {
        await worker.stop();
      }
      f.restart(file);
      const task = f.store.getTask(f.task.id);
      f.options.directBody = 'A\n\n' + tag(task.review!.marker);
      for (const [body, key] of [
        ['A', 'first'],
        ['C', 'third'],
      ])
        await expect(
          f.engine.broker.call(
            { ...job!, generation: task.generation },
            'set_summary',
            { body },
            key,
          ),
        ).rejects.toMatchObject({ code: 'github_read_unavailable' });
      expect(f.writeAttempts).toEqual(['POST', 'PUT']);
      expect(f.reviews[0].body).toContain('Owner **B**');
    } finally {
      f.close();
    }
  },
);

const summaryConsumers = ['set_summary', 'worker publication', 'direct publication'] as const;
const summaryHandoffCases = [
  { order: 'before', steps: ['start coordinator', 'coordinator', 'receipt'] },
  { order: 'across', steps: ['start coordinator', 'receipt', 'coordinator'] },
  { order: 'after', steps: ['receipt', 'start coordinator', 'coordinator'] },
  {
    order: 'both reads before receipt',
    steps: ['start reviewer', 'start coordinator', 'reviewer', 'coordinator', 'receipt'],
  },
  {
    order: 'reviewer finishes after receipt',
    steps: ['start reviewer', 'start coordinator', 'receipt', 'reviewer', 'coordinator'],
  },
  {
    order: 'coordinator finishes first',
    steps: ['start reviewer', 'start coordinator', 'coordinator', 'reviewer', 'receipt'],
  },
  {
    order: 'comment read fails after the coordinator receives the header',
    steps: ['start reviewer', 'start coordinator', 'reviewer', 'coordinator', 'receipt'],
    failComments: true,
  },
].flatMap((schedule) =>
  [false, true].flatMap((ownerEdit) =>
    summaryConsumers.map((consumer) => ({
      ...schedule,
      ownerEdit,
      consumer,
      bothReadOwnerEdits: false,
      receiptDuringSourceCheck: false,
    })),
  ),
);
summaryHandoffCases.push(
  ...(['worker publication', 'direct publication'] as const).map((consumer) => ({
    order: 'two different owner edits in overlapping reads',
    steps: ['start reviewer', 'start coordinator', 'reviewer', 'coordinator', 'receipt'],
    bothReadOwnerEdits: true,
    receiptDuringSourceCheck: false,
    ownerEdit: true,
    consumer,
  })),
  ...(['worker publication', 'direct publication'] as const).map((consumer) => ({
    order: 'receipt during the final PR check of read_review',
    steps: ['start reviewer', 'reviewer', 'receipt', 'start coordinator', 'coordinator'],
    bothReadOwnerEdits: false,
    receiptDuringSourceCheck: true,
    ownerEdit: false,
    consumer,
  })),
);
it.each(summaryHandoffCases)(
  'preserves a summary observation across a receipt ($order, owner edit=$ownerEdit, $consumer)',
  async ({
    steps,
    failComments,
    ownerEdit,
    consumer,
    bothReadOwnerEdits,
    receiptDuringSourceCheck,
  }) => {
    const f = await reviewFixture();
    try {
      f.enableAutoMerge();
      const group = f.store.getGroup('auto-merge');
      f.store.saveGroup({ ...group, orchestrated: true, daddyState: 'active' });
      f.store.setSetting('autoMerge.session:' + group.id, false);
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const review = reviewer(f);
      const daddy = new Daddy(
        f.engine,
        new WorkspaceRegistry(f.store, ['/tmp']),
        new TicketWorkflow(f.engine, review.workspaces),
        review.worker,
        { runSession: vi.fn() },
        () => review.resources,
        catalogue,
      );
      const sent = pendingResponse<void>();
      const receipt = pendingResponse<void>();
      const finished = pendingResponse<void>();
      const update = f.github.updateSummary.bind(f.github);
      vi.spyOn(f.github, 'updateSummary').mockImplementationOnce(async (...args) => {
        await update(...args);
        sent.resolve();
        await receipt.promise;
      });
      const coordinator = {
        id: 'coordinator',
        groupId: group.id,
        generation: group.generation,
        trigger: 'user' as const,
        input: 'Check the review',
        status: 'running' as const,
        profile: group.daddy,
        createdAt: group.createdAt,
      };
      review.run.mockImplementationOnce(async ({ onTool }) => {
        const template = f.reviews[0].body;
        const write = onTool('set_summary', { body: 'A' });
        try {
          await Promise.race([sent.promise, write]);
          const textA = f.reviews[0].body;
          const textB = textA.replace(/^A/, 'Human **B**');
          const ownerBody = bothReadOwnerEdits ? textA.replace(/^A/, 'Human **newer**') : textB;
          type PendingRead = {
            arrived: ReturnType<typeof pendingResponse<void>>;
            release: ReturnType<typeof pendingResponse<void>>;
          };
          const reads = new Map<string, PendingRead & { result: Promise<unknown> }>();
          const prCheck = { arrived: pendingResponse<void>(), release: pendingResponse<void>() };
          let nextRead: PendingRead | undefined;
          const get = f.github.http.request.bind(f.github.http);
          const spy = vi.spyOn(f.github.http, 'request').mockImplementation(async (...args) => {
            const result = await get(...args);
            if (nextRead && args[0] === 'GET' && args[1].endsWith('/reviews/123')) {
              const pending = nextRead;
              nextRead = undefined;
              pending.arrived.resolve();
              await pending.release.promise;
            }
            return result;
          });

          try {
            for (const step of steps) {
              if (step === 'receipt') {
                receipt.resolve();
                await write;
                if (receiptDuringSourceCheck) {
                  prCheck.release.resolve();
                  expect(await reads.get('reviewer')!.result).toMatchObject({ body: template });
                }
              } else if (step.startsWith('start ')) {
                const reader = step.slice('start '.length);
                if (reader === 'reviewer' && bothReadOwnerEdits) f.reviews[0].body = textB;
                if (reader === 'coordinator' && ownerEdit) f.reviews[0].body = ownerBody;
                if (reader === 'reviewer' && receiptDuringSourceCheck)
                  f.options.directBody = template;
                const pending = {
                  arrived: pendingResponse<void>(),
                  release: pendingResponse<void>(),
                };
                nextRead = pending;
                const read =
                  reader === 'reviewer'
                    ? onTool('read_review', {}, 'reviewer-read')
                    : daddy.call(
                        coordinator,
                        'read_task',
                        { taskId: f.task.id },
                        'coordinator-read',
                        new AbortController().signal,
                      );
                const result = read.catch((error: unknown) => error);
                reads.set(reader, { ...pending, result });
                await Promise.race([
                  pending.arrived.promise,
                  result.then(() => {
                    throw new Error(`${reader} did not read the draft header`);
                  }),
                ]);
                f.options.directBody = undefined;
              } else {
                const pending = reads.get(step)!;
                if (step === 'reviewer' && receiptDuringSourceCheck) {
                  const getPR = vi.mocked(f.github.getPR);
                  const readPR = getPR.getMockImplementation()!;
                  getPR.mockImplementationOnce(async (...args) => {
                    prCheck.arrived.resolve();
                    await prCheck.release.promise;
                    return readPR(...args);
                  });
                  pending.release.resolve();
                  await Promise.race([
                    prCheck.arrived.promise,
                    pending.result.then((result) => {
                      throw new Error('Review read did not reach the final PR check', {
                        cause: result,
                      });
                    }),
                  ]);
                  continue;
                }
                if (step === 'coordinator' && failComments) f.options.commentsStatus = 503;
                pending.release.resolve();
                const result = await pending.result;
                f.options.commentsStatus = 200;
                if (step === 'coordinator') {
                  expect(JSON.stringify(result)).not.toContain('Human **B**');
                  expect(JSON.stringify(result)).not.toContain('Human **newer**');
                  if (failComments) expect(result).toBeInstanceOf(Error);
                  if (!(result instanceof Error))
                    expect(result).toMatchObject({
                      task: { review: { status: 'private_review' } },
                    });
                }
              }
            }
          } finally {
            receipt.resolve();
            prCheck.release.resolve();
            for (const pending of reads.values()) pending.release.resolve();
            await Promise.allSettled([write, ...[...reads.values()].map(({ result }) => result)]);
            spy.mockRestore();
          }

          if (ownerEdit) {
            f.options.directBody = bothReadOwnerEdits ? textB : textA;
            // Another read of the same replica must leave the owner's evidence intact.
            await daddy
              .call(
                coordinator,
                'read_task',
                { taskId: f.task.id },
                'replica-read',
                new AbortController().signal,
              )
              .catch(() => undefined);
          }
          if (consumer === 'set_summary') {
            const updateSummary = () => onTool('set_summary', { body: 'C' }, 'second');
            for (let attempt = 0; attempt < 2; attempt++) {
              if (ownerEdit)
                await expect(updateSummary()).rejects.toMatchObject({
                  code: 'github_read_unavailable',
                });
              else await expect(updateSummary()).resolves.toEqual({ summaryUpdated: true });
            }
          }
          finished.resolve();
        } catch (error) {
          finished.reject(error as Error);
        } finally {
          receipt.resolve();
        }
        return {
          status: consumer === 'set_summary' ? 'incomplete' : 'completed',
          checkedHead: f.remote.head,
          summary: 'Reviewed',
        };
      });
      const result = finished.promise.catch((error: unknown) => error);
      try {
        await review.worker.tick();
        const error = await result;
        if (error) throw error;
        await vi.waitFor(() =>
          expect(f.store.activeJobs(f.task.id).some((job) => job.status === 'running')).toBe(false),
        );
      } finally {
        await review.worker.stop();
      }
      f.restart();
      if (consumer !== 'set_summary') {
        const next = reviewer(f);
        const due = () => {
          for (const queued of f.store.activeJobs(f.task.id))
            if (queued.status === 'queued')
              f.store.saveJob({ ...queued, notBefore: new Date(0).toISOString() });
        };
        try {
          if (consumer === 'direct publication')
            await f.engine
              .publish(f.task.id)
              .catch((error: unknown) =>
                expect(error).toMatchObject({ code: 'publication_unavailable' }),
              );
          else {
            due();
            await next.worker.tick();
          }
          due();
          await next.worker.tick();
        } finally {
          await next.worker.stop();
        }
        expect(f.reviews[0].state).toBe(ownerEdit ? 'PENDING' : 'COMMENTED');
      }
      expect(f.posts).toHaveLength(1);
      expect(f.store.getTask(f.task.id).review?.id).toBe('123');
      expect(f.writeAttempts).toEqual([
        'POST',
        'PUT',
        ...(ownerEdit ? [] : [consumer === 'set_summary' ? 'PUT' : 'POST']),
      ]);
      if (ownerEdit)
        expect(f.reviews[0].body).toContain(bothReadOwnerEdits ? 'Human **newer**' : 'Human **B**');
    } finally {
      f.close();
    }
  },
);

// a/A and b/B are request/response pairs. p confirms the already applied edit.
it.each([
  ['a b B p A', 'worker', false, false],
  ['a b A B p', 'direct', false, false],
  ['p a A b B', 'worker', false, false],
  ['a b B p A', 'direct', true, false],
  ['p a b A B', 'summary', false, false],
  ['p a b A B', 'summary', false, true],
] as const)(
  'settles overlapping native finding reads before handoff (%s, %s, range=%s, owner edit=%s)',
  async (order, consumer, range, ownerEdit) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.restart();
      f.options.hidden = false;
      f.options.pageTwo = true;
      f.due();
      await f.engine.review(f.task.id);
      const review = reviewer(f);
      const applied = pendingResponse<void>();
      const receipt = pendingResponse<void>();
      const update = f.github.updateComment.bind(f.github);
      vi.spyOn(f.github, 'updateComment').mockImplementationOnce(async (...args) => {
        const response = await update(...args);
        applied.resolve();
        await receipt.promise;
        return response;
      });
      const toolResults: unknown[] = [];
      const execution = pendingResponse<void>();
      const rerun = () => ({
        status: 'completed' as const,
        checkedHead: f.remote.head,
        summary: 'Reviewed',
      });
      review.run.mockImplementationOnce(async ({ onTool }) => {
        try {
          await onTool('set_summary', { body: 'Reviewed' });
          await onTool('add_comment', {
            key: 'note',
            body: 'Original',
            path: 'a.ts',
            line: 4,
            ...(range ? { startLine: 3 } : {}),
          });
          await onTool('read_review', {}, 'baseline');
          const write = onTool('edit_comment', { id: '457', body: 'A' }).catch(
            (error: unknown) => error,
          );
          await Promise.race([
            applied.promise,
            write.then((result) => {
              throw new Error('Expected to apply the edit', { cause: result });
            }),
          ]);
          Object.assign(f.comments[0], { user: { login: 'reviewer' } });
          const original = { ...f.comments[0] };
          const steps = ['a', 'b'].map(() => ({
            arrived: pendingResponse<void>(),
            release: pendingResponse<void>(),
          }));
          let next: (typeof steps)[number] | undefined;
          const request = f.github.http.request.bind(f.github.http);
          const pause = vi.spyOn(f.github.http, 'request').mockImplementation(async (...args) => {
            const result = await request(...args);
            if (
              next &&
              args[0] === 'GET' &&
              args[1].split('?')[0].endsWith('/reviews/123/comments')
            ) {
              const pending = next;
              next = undefined;
              pending.arrived.resolve();
              await pending.release.promise;
            }
            return result;
          });
          const reads: Promise<unknown>[] = [];
          try {
            for (const step of order.split(' ')) {
              if (step === 'a' || step === 'b') {
                const index = step === 'a' ? 0 : 1;
                if (index && ownerEdit)
                  f.comments[0].body = original.body.replace(/^A/, 'Human **B**');
                next = steps[index];
                const read =
                  index && consumer === 'summary'
                    ? onTool('set_summary', { body: 'Final' }, 'final')
                    : onTool('read_review', {}, step);
                reads[index] = read.catch((error: unknown) => error);
                await Promise.race([
                  steps[index].arrived.promise,
                  reads[index].then((result) => {
                    throw new Error('Expected to reach the comments GET', { cause: result });
                  }),
                ]);
              } else if (step === 'p') {
                receipt.resolve();
                toolResults.push(await write);
              } else {
                const index = step === 'A' ? 0 : 1;
                steps[index].release.resolve();
                toolResults.push(await reads[index]);
              }
            }
          } finally {
            receipt.resolve();
            steps.forEach(({ release }) => release.resolve());
            await Promise.allSettled([write, ...reads]);
            pause.mockRestore();
          }
          if (ownerEdit) {
            f.options.directComments = [original];
            await expect
              .soft(onTool('edit_comment', { id: '457', body: 'C' }, 'owner-retry'))
              .rejects.toMatchObject({ code: 'draft_changed' });
          }
          execution.resolve();
        } catch (error) {
          execution.reject(error as Error);
        }
        return rerun();
      });
      review.run.mockImplementation(async ({ job }) =>
        job.kind === 'review' ? rerun() : { ...rerun(), status: 'incomplete' },
      );
      const outcome = execution.promise.catch((error: unknown) => error);
      try {
        await review.worker.tick();
        const failure = await outcome;
        if (failure) throw failure;
        await vi.waitFor(() =>
          expect(f.store.activeJobs(f.task.id).some((job) => job.status === 'running')).toBe(false),
        );
      } finally {
        await review.worker.stop();
      }
      if (consumer === 'worker') f.restart();
      const next = reviewer(f);
      next.run.mockImplementation(async ({ job }) =>
        job.kind === 'review' ? rerun() : { ...rerun(), status: 'incomplete' },
      );
      try {
        // Follow a spurious retry through completion as well as the normal publication.
        for (let attempt = 0; attempt < 3; attempt++) {
          const task = f.store.getTask(f.task.id);
          if (consumer === 'direct' && task.state === 'awaiting_publication')
            await f.engine.publish(f.task.id);
          for (const job of f.store.activeJobs(f.task.id))
            if (job.status === 'queued') f.store.saveJob({ ...job, notBefore: undefined });
          await next.worker.tick();
          await vi.waitFor(() =>
            expect(f.store.activeJobs(f.task.id).some((job) => job.status === 'running')).toBe(
              false,
            ),
          );
        }
      } finally {
        await next.worker.stop();
      }
      const invocations = [...review.run.mock.calls, ...next.run.mock.calls].map(
        ([input]) => input,
      );
      expect(f.posts).toHaveLength(1);
      expect(f.store.getTask(f.task.id).review?.id).toBe('123');
      if (ownerEdit) {
        expect(f.reviews[0].state).toBe('PENDING');
        expect(f.comments[0].body).toContain('Human **B**');
        expect(f.writeAttempts).toEqual(['POST', 'PUT', 'POST', 'POST']);
        expect(toolResults.some((result) => result instanceof AppError)).toBe(true);
      } else {
        expect(f.reviews[0].state).toBe('COMMENTED');
        expect(invocations.filter(({ job }) => job.kind === 'fix')).toMatchObject([
          {
            task: {
              feedback: {
                comments: [
                  {
                    id: '457',
                    body: f.comments[0].body,
                    location: {
                      path: 'a.ts',
                      line: 4,
                      side: 'RIGHT',
                      ...(range ? { startLine: 3 } : {}),
                    },
                  },
                ],
              },
            },
          },
        ]);
        expect.soft(invocations.filter(({ job }) => job.kind === 'review')).toHaveLength(1);
        expect.soft(toolResults.filter((result) => result instanceof Error)).toEqual([]);
        expect(f.writeAttempts).toEqual([
          'POST',
          'PUT',
          'POST',
          'POST',
          ...(consumer === 'summary' ? ['PUT'] : []),
          'POST',
        ]);
      }
    } finally {
      f.close();
    }
  },
);

it.each(['visible', 'missing after retry read'] as const)(
  'preserves an observed draft finding before retiring a draft for failing CI (%s)',
  async (visibility) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const review = reviewer(f);
      review.run.mockImplementationOnce(async (input) => {
        f.comments.push({ id: 456, body: 'Owner finding', html_url: f.task.ref.url });
        await input.onTool('read_review', {}, 'findings');
        return { status: 'incomplete', summary: 'Stopped', checkedHead: f.remote.head };
      });
      try {
        await review.worker.tick();
        await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
      } finally {
        await review.worker.stop();
      }
      f.restart();
      f.remote.checks = 'failing';
      const remove = vi.spyOn(f.github, 'discardSupersededDraft').mockResolvedValue(undefined);
      const read = f.github.getReview.bind(f.github);
      if (visibility !== 'visible') {
        vi.spyOn(f.github, 'getReview').mockImplementationOnce(async (...args) => {
          const snapshot = await read(...args);
          f.options.incompleteComments = true;
          return snapshot;
        });
      }
      try {
        await f.engine.review(f.task.id, true);
      } catch (error) {
        expect(error).toMatchObject({ code: 'github_read_unavailable' });
      }
      expect(remove).not.toHaveBeenCalled();
      expect(f.store.getTask(f.task.id).review?.id).toBe('123');
      expect(f.comments).toMatchObject([{ id: 456, body: 'Owner finding' }]);
    } finally {
      f.close();
    }
  },
);

it.each([
  ...(['add', 'edit', 'remove', 'summary'] as const).flatMap((action) =>
    (['sequential', 'header', 'comments', 'final PR', 'late receipt', 'equal receipt'] as const)
      .filter((order) => order !== 'final PR' || action !== 'summary')
      .filter((order) => order !== 'equal receipt' || action === 'summary')
      .flatMap((order) =>
        (order === 'late receipt' || order === 'equal receipt' ? [false, true] : [false]).map(
          (direct) => ({ action, order, direct, deferred: false }),
        ),
      ),
  ),
  ...(['add', 'edit', 'remove', 'summary'] as const).flatMap((action) =>
    [1, 2].map((failures) => ({
      action,
      order: 'late receipt' as const,
      direct: false,
      deferred: false,
      failures,
    })),
  ),
  {
    action: 'summary',
    order: 'equal receipt',
    direct: true,
    deferred: false,
    failures: 2,
  } as const,
  {
    action: 'add',
    order: 'late receipt',
    direct: false,
    deferred: false,
    failures: 1,
    nativeResult: 'late owner edit',
  } as const,
  { action: 'add', order: 'late receipt', direct: false, deferred: true } as const,
  ...(['add', 'edit', 'remove', 'summary'] as const).flatMap((action) =>
    [false, true].map((reread) => ({
      action,
      order: (action === 'summary' ? 'equal receipt' : 'late receipt') as
        'equal receipt' | 'late receipt',
      direct: false,
      deferred: false,
      failures: 1,
      pause: true,
      reread,
    })),
  ),
  {
    action: 'add',
    order: 'late receipt',
    direct: false,
    deferred: false,
    failures: 1,
    pause: true,
    reread: true,
    nativeResult: 'late owner edit',
  } as const,
  { action: 'summary', order: 'equal receipt', direct: true, deferred: true } as const,
  ...(['add', 'edit', 'remove', 'summary'] as const).flatMap((action) =>
    (['task', 'session', 'resource'] as const).flatMap((nativePause) =>
      [false, true].map((reread) => ({
        action,
        order: 'sequential' as const,
        nativePause,
        reread,
        direct: false,
        deferred: false,
        nativeResult: 'unchanged',
      })),
    ),
  ),
  ...(['add', 'edit', 'remove', 'summary'] as const).flatMap((action) =>
    (['codex', 'claude'] as const).flatMap((adapter) =>
      (
        [
          'session before disk recovery',
          'task before disk recovery',
          'session after disk recovery',
        ] as const
      ).map((overlap) => ({
        action,
        adapter,
        overlap,
        order: 'sequential' as const,
        nativePause: 'resource' as const,
        reread: true,
        direct: false,
        deferred: false,
        nativeResult: 'unchanged',
      })),
    ),
  ),
  {
    action: 'add',
    adapter: 'claude',
    overlap: 'session before disk recovery',
    order: 'sequential',
    nativePause: 'resource',
    reread: false,
    direct: false,
    deferred: false,
    nativeResult: 'owner edit',
  } as const,
  {
    action: 'edit',
    adapter: 'codex',
    overlap: 'two session pauses before disk recovery',
    order: 'sequential',
    nativePause: 'resource',
    reread: false,
    direct: false,
    deferred: false,
    nativeResult: 'unchanged',
  } as const,
  ...(['unchanged', 'owner edit'] as const).map((nativeResult) => ({
    action: 'add' as const,
    adapter: 'codex' as const,
    overlap: 'session before disk recovery',
    order: 'sequential' as const,
    nativePause: 'resource' as const,
    reread: true,
    direct: false,
    deferred: false,
    nativeResult,
    missingPauseEvent: true,
  })),
  ...(['unchanged', 'owner edit'] as const).map((nativeResult) => ({
    action: 'add' as const,
    order: 'sequential' as const,
    nativePause: 'session' as const,
    adapter: 'claude' as const,
    reread: true,
    direct: false,
    deferred: false,
    nativeResult,
  })),
  {
    action: 'add',
    order: 'sequential',
    nativePause: 'session',
    reread: true,
    direct: false,
    deferred: false,
    nativeResult: 'owner edit',
  } as const,
  {
    action: 'add',
    order: 'sequential',
    direct: false,
    deferred: true,
    pause: true,
    nativeResult: 'unchanged',
  } as const,
  ...(['unchanged', 'owner edit'] as const).map((nativeResult) => ({
    action: 'add' as const,
    order: 'header' as const,
    direct: false,
    deferred: false,
    nativeResult,
  })),
])(
  'settles an overlapping confirmed reviewer write before handoff ($action, $order, direct=$direct, deferred=$deferred, native=$nativeResult, failures=$failures, pause=$pause, reread=$reread, nativePause=$nativePause, adapter=$adapter, overlap=$overlap, missingPauseEvent=$missingPauseEvent)',
  async (scenario) => {
    const { action, order, direct, deferred } = scenario;
    const nativeResult = 'nativeResult' in scenario ? String(scenario.nativeResult) : undefined;
    const failures = 'failures' in scenario ? Number(scenario.failures) : 0;
    const ownerEdit = nativeResult === 'owner edit' || nativeResult === 'late owner edit';
    const nativePause = 'nativePause' in scenario ? String(scenario.nativePause) : undefined;
    const overlap = 'overlap' in scenario ? String(scenario.overlap) : undefined;
    const nativeReady = pendingResponse<void>();
    const nativeReturn = pendingResponse<void>();
    const claude = 'adapter' in scenario && scenario.adapter === 'claude';
    const useCodex = nativeResult && !failures && !claude;
    const f = await reviewFixture();
    const { id } = f.task;
    const note = { key: 'note', body: 'Original', path: 'a.ts', line: 4, side: 'RIGHT' };
    const report = () => ({
      status: 'completed' as const,
      checkedHead: f.remote.head,
      summary: 'Reviewed',
    });
    const result = pendingResponse<unknown>();
    const outcome = result.promise.catch((error: unknown) => error);
    try {
      if (nativePause === 'session' || overlap) {
        f.enableAutoMerge();
        const group = f.store.getGroup('auto-merge');
        f.store.saveGroup({
          ...group,
          orchestrated: true,
          daddyState: 'active',
          daddy: claude ? { engine: 'claude', model: 'sonnet', effort: 'medium' } : group.daddy,
        });
        f.store.setSetting('autoMerge.session:' + group.id, false);
      }
      await f.engine.review(id);
      f.restart();
      f.options.hidden = false;
      f.options.pageTwo = true;
      f.due();
      await f.engine.review(id);
      const first = reviewer(f);
      const session = (worker = first.worker) =>
        new Daddy(
          f.engine,
          new WorkspaceRegistry(f.store, ['/tmp']),
          new TicketWorkflow(f.engine, first.workspaces),
          worker,
          { runSession: vi.fn() },
          () => first.resources,
          catalogue,
        );
      const exercise = async (
        onTool: (name: string, args: Record<string, unknown>) => Promise<unknown>,
      ) => {
        try {
          await onTool('set_summary', { body: 'Initial' });
          if (action !== 'add') await onTool('add_comment', note);
          const write = () => {
            switch (action) {
              case 'add':
                return onTool('add_comment', { ...note, body: 'New **note**' });
              case 'edit':
                return onTool('edit_comment', { id: '457', body: 'Edited **note**' });
              case 'remove':
                return onTool('remove_comment', {
                  id: '457',
                  outcome: 'withdrawn',
                  reason: 'Corrected',
                });
              case 'summary':
                return onTool('set_summary', { body: 'Final **summary**' });
            }
          };
          if (order === 'sequential') {
            await write();
            result.resolve(
              nativePause && 'reread' in scenario && !scenario.reread
                ? undefined
                : await onTool('read_review', {}),
            );
          } else {
            const arrived = pendingResponse<void>();
            const release = pendingResponse<void>();
            // GraphQL mutations use their own HTTP instance.
            const http = Object.getPrototypeOf(f.github.http) as typeof f.github.http;
            const request = http.request;
            let held = false;
            const path = '/reviews/123' + (order === 'comments' ? '/comments' : '');
            const hold = async () => {
              held = true;
              arrived.resolve();
              await release.promise;
            };
            let prReads = 0;
            const readPR = vi.mocked(f.github.getPR).getMockImplementation()!;
            vi.mocked(f.github.getPR).mockImplementation(async (...args) => {
              const response = await readPR(...args);
              if (order === 'final PR' && !held && ++prReads === 2) await hold();
              return response;
            });
            const applied = pendingResponse<void>();
            const receipt = pendingResponse<void>();
            const holdReceipt = order === 'late receipt' || order === 'equal receipt';
            const spy = vi.spyOn(http, 'request').mockImplementation(async function (
              this: typeof http,
              ...args
            ) {
              const response = await request.apply(this, args);
              if (holdReceipt && (args[0] === 'PUT' || args[1].endsWith('/graphql'))) {
                applied.resolve();
                await receipt.promise;
              }
              if (
                order !== 'final PR' &&
                !held &&
                args[0] === 'GET' &&
                args[1].split('?')[0].endsWith(path)
              )
                await hold();
              return response;
            });
            const read = onTool('read_review', {}).catch((error: unknown) => error);
            try {
              await Promise.race([
                arrived.promise,
                read.then((value) => {
                  throw new Error('Review read did not reach the barrier', { cause: value });
                }),
              ]);
              if (holdReceipt) {
                const writing = write();
                try {
                  await Promise.race([applied.promise, writing]);
                  if (order === 'equal receipt')
                    expect(await onTool('read_review', {})).toMatchObject({
                      body: expect.stringContaining('Final **summary**'),
                    });
                  else {
                    release.resolve();
                    const response = await read;
                    if (action !== 'summary') expect(response).toBeInstanceOf(Error);
                  }
                } finally {
                  receipt.resolve();
                  await writing;
                }
              } else await write();
            } finally {
              release.resolve();
              const value = await read;
              spy.mockRestore();
              vi.mocked(f.github.getPR).mockImplementation(readPR);
              result.resolve(value);
            }
          }
        } catch (error) {
          result.reject(error as Error);
          throw error;
        }
      };
      let nativeCheckpoint: string | undefined;
      first.run.mockImplementationOnce(async (input) => {
        if (useCodex) {
          expect(input.job.profile?.engine).toBe('codex');
          await exercise((name, args) => input.onTool(name, args));
          const adapter = new CodexRuntime({
            executable: process.execPath,
            args: [
              resolve('tests/fixtures/fake-codex.mjs'),
              'reply-json',
              JSON.stringify({
                ...report(),
                question: null,
                verifiedCommentIds: [],
                disputedCommentIds: [],
              }),
            ],
            timeoutMs: 5000,
          });
          const accepted = await adapter.run({
            ...input,
            tools: [],
            onEvent(type, data) {
              input.onEvent(type, data);
              if (type === 'runtime.result') {
                expect(f.engine.hasAcceptedNativeResult(input.job)).toBe(true);
                if (nativePause) nativeReady.resolve();
                else if (!deferred) nativeCheckpoint = f.capture();
              }
            },
          });
          if (nativePause) await nativeReturn.promise;
          return accepted;
        }
        const connect: ClaudeQuery = ({ options }) => {
          const messages = (async function* () {
            const server = options?.mcpServers?.daddyloop;
            if (!server || !('instance' in server))
              throw new Error('Review tools are not available over MCP');
            const client = new Client({ name: 'review-fixture', version: '1' });
            const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
            try {
              await Promise.all([
                server.instance.connect(serverTransport),
                client.connect(clientTransport),
              ]);
              const call = async (name: string, args: Record<string, unknown>) => {
                const reply = await client.callTool({ name, arguments: args });
                const text = (reply.content as { text: string }[])[0].text;
                if (reply.isError) throw new Error(text);
                return JSON.parse(text);
              };
              await exercise(call);
              if ('reread' in scenario && scenario.reread)
                expect(await call('read_review', {})).toMatchObject({
                  comments: action === 'remove' ? [] : [{ id: '457' }],
                });
            } finally {
              await client.close();
            }
            if (failures) f.enableQuota();
            f.options.directReadFailures = failures;
            yield {
              type: 'result',
              subtype: 'success',
              is_error: false,
              session_id: 'review-fixture',
              structured_output: {
                ...report(),
                question: null,
                verifiedCommentIds: [],
                disputedCommentIds: [],
              },
              modelUsage: {},
            };
          })();
          return Object.assign(messages, { close() {} }) as unknown as ReturnType<ClaudeQuery>;
        };
        const accepted = await new ClaudeRuntime({ connect }).runSession({
          ...taskSession(input),
          readPaths: [],
          workspaceRoot: input.cwd,
          processScope: {
            cacheDir: input.processScope?.cacheDir ?? input.cwd,
            env: { ...input.processScope?.env, ANTHROPIC_API_KEY: 'synthetic-local-sdk' },
          },
          profile: { engine: 'claude', model: 'sonnet', effort: 'medium' },
        });
        if (nativePause) {
          nativeReady.resolve();
          await nativeReturn.promise;
        }
        return accepted;
      });
      const readPR = vi.mocked(f.github.getPR).getMockImplementation()!;
      let deliveryInterrupted = false;
      if (deferred)
        vi.mocked(f.github.getPR).mockImplementation(async (...args) => {
          if (!deliveryInterrupted && f.store.activeJobs(id).some((job) => job.deferredResult)) {
            deliveryInterrupted = true;
            throw new GitHubRetryError(
              'github_read_unavailable',
              '503 while delivering the completed review',
              Date.now() + 1000,
              false,
              503,
            );
          }
          return readPR(...args);
        });
      try {
        await first.worker.tick();
        await outcome;
        if (nativePause) {
          await nativeReady.promise;
          try {
            if (nativePause === 'task') await f.engine.action(id, 'pause');
            else if (nativePause === 'session') await session().pause('auto-merge');
            else {
              Object.assign(first.resources, { ok: false, reasons: ['Disk low'] });
              if ('missingPauseEvent' in scenario) {
                const failure = new Error('Stopped before recording the resource pause event');
                const record = f.store.event.bind(f.store);
                const pauseEvent = vi.spyOn(f.store, 'event').mockImplementation((...args) => {
                  if (args[1] === 'resource.pause') throw failure;
                  return record(...args);
                });
                try {
                  await expect(first.worker.tick()).rejects.toBe(failure);
                  expect(f.store.events(id).some((event) => event.type === 'resource.pause')).toBe(
                    false,
                  );
                } finally {
                  pauseEvent.mockRestore();
                }
              } else await first.worker.tick();
            }
            expect(f.store.activeJobs(id)).toHaveLength(0);
          } finally {
            nativeReturn.resolve();
          }
        }
        await vi.waitFor(() =>
          expect(f.store.activeJobs(id).some((j) => j.status === 'running')).toBe(false),
        );
      } finally {
        nativeReturn.resolve();
        await first.worker.stop();
      }
      if (deferred) {
        expect(deliveryInterrupted).toBe(true);
        expect(f.store.activeJobs(id)).toMatchObject([
          { status: 'queued', deferredResult: report(), checkedDraft: { reviewId: '123' } },
        ]);
        expect(f.reviews[0]).toMatchObject({ id: 123, state: 'PENDING' });
        vi.mocked(f.github.getPR).mockImplementation(readPR);
      }
      if (nativePause) {
        f.restart();
      } else if (useCodex && !deferred) {
        expect(nativeCheckpoint).toBeDefined();
        const checkpoint = new Store(nativeCheckpoint!);
        try {
          const [job] = checkpoint.activeJobs(id);
          // Keep the accepted event and checked draft to exercise journal recovery.
          checkpoint.saveJob({ ...job, deferredResult: undefined, deferredResultRunId: undefined });
        } finally {
          checkpoint.close();
        }
        f.restart(nativeCheckpoint);
        expect(f.store.activeJobs(id)).toMatchObject([
          { status: 'queued', deferredResult: report(), checkedDraft: { reviewId: '123' } },
        ]);
      } else if (!direct || deferred) f.restart();
      if ('pause' in scenario) {
        const [saved] = f.store.activeJobs(id);
        expect(saved).toMatchObject({
          status: 'queued',
          deferredResult: report(),
          checkedDraft: { reviewId: '123' },
        });
        if ('reread' in scenario && scenario.reread)
          expect(saved.reconcileDraftReads).toBeUndefined();
        await f.engine.action(id, 'pause');
        f.restart();
        await f.engine.action(id, 'resume');
      }
      if (ownerEdit) f.comments[0].body = 'Owner **note**';
      if (overlap === 'task before disk recovery') {
        await f.engine.action(id, 'pause');
        f.restart();
        await f.engine.action(id, 'resume');
      } else if (overlap) {
        const recoverDisk = async () => {
          Object.assign(first.resources, { ok: true, reasons: [] });
          const daddy = session(reviewer(f).worker);
          daddy.tick();
          await daddy.stop();
        };
        if (overlap === 'session after disk recovery') await recoverDisk();
        const pauses = overlap === 'two session pauses before disk recovery' ? 2 : 1;
        for (let pause = 0; pause < pauses; pause++) {
          await session(reviewer(f).worker).pause('auto-merge');
          f.restart();
          await session(reviewer(f).worker).resume('auto-merge');
        }
        if (overlap !== 'session after disk recovery') await recoverDisk();
      }
      if (overlap && ownerEdit)
        expect
          .soft(f.store.activeJobs(id))
          .toMatchObject([{ deferredResult: report(), checkedDraft: { reviewId: '123' } }]);
      const next = reviewer(f);
      if (nativePause === 'session') await session(next.worker).resume('auto-merge');
      else if (nativePause && !overlap) await f.engine.action(id, 'resume');
      next.run.mockImplementation(async ({ job }) =>
        job.kind === 'review' ? report() : { ...report(), status: 'incomplete' },
      );
      try {
        for (let attempt = 0; attempt < 5; attempt++) {
          if (failures && f.store.activeJobs(id).some((job) => job.status === 'queued'))
            f.expireReadBackoff();
          if (direct && f.store.getTask(id).state === 'awaiting_publication')
            await f.engine.publish(id);
          for (const job of f.store.activeJobs(id))
            if (job.status === 'queued') f.store.saveJob({ ...job, notBefore: undefined });
          await next.worker.tick();
          await vi.waitFor(() =>
            expect(f.store.activeJobs(id).some((j) => j.status === 'running')).toBe(false),
          );
        }
      } finally {
        await next.worker.stop();
      }
      expect(f.options.directReadFailures).toBe(0);
      expect(f.posts).toHaveLength(1);
      expect(
        f.reviews[0],
        JSON.stringify({ reason: f.store.getTask(id).reason, outcome: String(await outcome) }),
      ).toMatchObject({ id: 123, state: ownerEdit ? 'PENDING' : 'COMMENTED' });
      expect(f.writeAttempts).toEqual([
        'POST',
        'PUT',
        'POST',
        ...(action === 'add' ? [] : [action === 'summary' ? 'PUT' : 'POST']),
        ...(ownerEdit ? [] : ['POST']),
      ]);
      if (ownerEdit) {
        expect(f.comments).toMatchObject([{ id: 457, body: 'Owner **note**' }]);
        expect(next.run).not.toHaveBeenCalled();
        return;
      }
      const comments =
        action === 'remove'
          ? []
          : [
              {
                id: '457',
                body: expect.stringContaining(
                  action === 'add'
                    ? 'New **note**'
                    : action === 'edit'
                      ? 'Edited **note**'
                      : 'Original',
                ),
              },
            ];
      if (action === 'summary') expect(f.reviews[0].body).toContain('Final **summary**');
      if (action !== 'remove') {
        expect(next.run.mock.calls.filter(([input]) => input.job.kind === 'fix')).toMatchObject([
          [{ task: { feedback: { comments } } }],
        ]);
      } else {
        expect(f.comments).toEqual([]);
        expect(next.run.mock.calls.filter(([input]) => input.job.kind === 'fix')).toEqual([]);
      }
      expect
        .soft(next.run.mock.calls.filter(([input]) => input.job.kind === 'review'))
        .toHaveLength(0);
      if (
        (!nativePause || ('reread' in scenario && scenario.reread)) &&
        order !== 'late receipt' &&
        order !== 'equal receipt'
      )
        expect(await outcome).toMatchObject({
          comments,
          body: expect.stringContaining(action === 'summary' ? 'Final **summary**' : 'Initial'),
        });
    } finally {
      f.close();
    }
  },
);

it.each([
  ['current', 'draft'],
  ['current', 1],
  ['current', 2],
  ['current', 3],
  ['legacy', 'draft'],
  ['legacy', 1],
  ['legacy', 2],
  ['legacy', 3],
  ['legacy missing pending', 'draft'],
  ['legacy missing pending', 1],
  ['legacy missing pending', 2],
  ['legacy missing pending', 3],
  ['legacy started event only', 'draft'],
  ['legacy started event only', 1],
  ['legacy started event only', 2],
  ['legacy started event only', 3],
  ['legacy before recovered event', 'draft'],
  ['legacy before recovered event', 1],
  ['legacy before recovered event', 2],
  ['legacy before recovered event', 3],
  ['legacy advanced base', 'draft'],
  ['legacy advanced base', 1],
  ['legacy advanced base', 2],
  ['legacy advanced base', 3],
] as const)(
  'preserves the original CI draft and supplies any observed publication (%s, %s)',
  async (storage, publishAt) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const review = reviewer(f);
      try {
        await review.worker.tick();
        await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
      } finally {
        await review.worker.stop();
      }
      if (storage.startsWith('legacy')) {
        const saved = f.store.getTask(f.task.id);
        const handle = saved.review!;
        expect(f.store.events(f.task.id)).toContainEqual(
          expect.objectContaining({
            type: 'operation.recovered',
            data: { operationId: handle.marker },
          }),
        );
        if (storage === 'legacy before recovered event')
          f.store.db
            .prepare(
              "DELETE FROM events WHERE task_id=? AND type='operation.recovered' AND json_extract(data,'$.operationId')=?",
            )
            .run(saved.id, handle.marker);
        if (storage === 'legacy started event only') {
          f.store.db
            .prepare(
              "DELETE FROM events WHERE task_id=? AND type IN ('operation.recovered','operation.uncertain') AND json_extract(data,'$.operationId')=?",
            )
            .run(saved.id, handle.marker);
          expect(
            f.store.db
              .prepare(
                "SELECT type FROM events WHERE task_id=? AND json_extract(data,'$.operationId')=?",
              )
              .all(saved.id, handle.marker),
          ).toEqual([{ type: 'operation.started' }]);
        }
        if (storage === 'legacy missing pending') {
          f.store.db
            .prepare(
              "DELETE FROM events WHERE task_id=? AND type IN ('operation.recovered','operation.uncertain') AND json_extract(data,'$.operationId')=?",
            )
            .run(saved.id, handle.marker);
          f.store.event(saved.id, 'operation.started', { operationId: handle.marker });
          f.store.event(saved.id, 'operation.completed', { operationId: handle.marker });
        }
        if (storage === 'legacy advanced base') {
          f.remote.base = f.remote.start = 'e'.repeat(40);
          const revision = { ...handle.revision, base: f.remote.base, start: f.remote.start };
          saved.review = { ...handle, revision };
          saved.snapshot = { ...saved.snapshot!, revision };
          saved.revision = revision;
          saved.pr = { ...f.remote };
          f.store.saveTask(saved);
        }
        f.store.db.exec(
          "DELETE FROM settings WHERE key GLOB 'review.observation:*' OR key GLOB 'review.header:*' OR key GLOB 'review.comments:*'",
        );
      }
      f.restart();
      f.remote.checks = 'failing';
      const note = { id: 456, body: 'Owner **finding**', html_url: f.task.ref.url };
      const remove = vi.spyOn(f.github, 'discardSupersededDraft').mockImplementation(async () => {
        f.comments.push(note);
        f.reviews.splice(0, 1);
        f.comments.splice(0);
      });
      const read = f.github.getReview.bind(f.github);
      let reads = 0;
      vi.spyOn(f.github, 'getReview').mockImplementation(async (...args) => {
        if (++reads === publishAt) {
          f.reviews[0].state = 'COMMENTED';
          f.comments.push(note);
        }
        return read(...args);
      });
      await f.engine.review(f.task.id, true);
      expect(remove).not.toHaveBeenCalled();
      expect(f.reviews[0]?.id).toBe(123);
      if (publishAt === 'draft') {
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'needs_input',
          review: { id: '123' },
        });
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
        return;
      }
      f.restart();
      const author = reviewer(f);
      let received = false;
      author.run.mockImplementationOnce(async (input) => {
        expect(input.prompt).toContain(note.body);
        expect(
          await input.onTool('read_source_review', { publication: 1, commentId: '456' }),
        ).toMatchObject({ markdown: note.body });
        received = true;
        return {
          status: 'incomplete',
          checkedHead: f.remote.head,
          summary: 'Read original finding',
        };
      });
      try {
        await author.worker.tick();
        await vi.waitFor(() => expect(received).toBe(true));
      } finally {
        await author.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['edit_comment', 'remove_comment'] as const)(
  'checks the seen comment position before %s',
  async (tool) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const write =
        tool === 'edit_comment'
          ? vi
              .spyOn(f.github, 'updateComment')
              .mockImplementation(async (_ref, _handle, id, body) => ({
                id,
                body,
                url: f.task.ref.url,
              }))
          : vi.spyOn(f.github, 'deleteComment').mockResolvedValue(undefined);
      const { worker, run } = reviewer(f);
      let checked = false;
      run.mockImplementationOnce(async (input) => {
        f.comments.push({
          id: 456,
          body: 'Same Markdown',
          path: 'app.ts',
          line: 15,
          html_url: f.task.ref.url,
        });
        await input.onTool('read_review', {}, 'old');
        Object.assign(f.comments[0], { line: null, original_line: 99 });
        const args =
          tool === 'edit_comment'
            ? { id: '456', body: 'Edit' }
            : { id: '456', outcome: 'withdrawn', reason: 'Old' };
        await expect(input.onTool(tool, args, 'stale')).rejects.toMatchObject({
          code: 'draft_changed',
        });
        expect(write).not.toHaveBeenCalled();
        await input.onTool('read_review', {}, 'fresh');
        await input.onTool(tool, args, 'new');
        checked = true;
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Checked location' };
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(checked).toBe(true));
        expect(write).toHaveBeenCalledTimes(1);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['edit_comment', 'remove_comment'] as const)(
  'preserves a comment edit witnessed in a partial response before %s',
  async (tool) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const { worker, run } = reviewer(f);
      let file: string | undefined;
      let job: Parameters<typeof f.engine.broker.call>[0] | undefined;
      const entries = [
        { id: 456, body: 'Old **note**', html_url: f.task.ref.url },
        { id: 700, body: 'Other note', html_url: f.task.ref.url },
      ];
      run.mockImplementationOnce(async (input) => {
        job = input.job;
        f.comments.push(...entries);
        await input.onTool('read_review', {}, 'read');
        f.comments.splice(0, 2, { ...entries[0], body: 'New **owner note**' });
        await expect(input.onTool('read_review', {}, 'partial')).rejects.toMatchObject({
          code: 'github_read_unavailable',
        });
        file = f.capture();
        return {
          status: 'incomplete',
          checkedHead: f.remote.head,
          summary: 'Observed partial list',
        };
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(file).toBeDefined());
      } finally {
        await worker.stop();
      }
      f.restart(file);
      f.comments.splice(0, 1, ...entries);
      const update = vi
        .spyOn(f.github, 'updateComment')
        .mockRejectedValue(new Error('Unexpected edit'));
      const remove = vi
        .spyOn(f.github, 'deleteComment')
        .mockRejectedValue(new Error('Unexpected deletion'));
      const task = f.store.getTask(f.task.id);
      const args =
        tool === 'edit_comment'
          ? { id: '456', body: 'Replacement' }
          : { id: '456', outcome: 'withdrawn', reason: 'Old note' };
      await expect(
        f.engine.broker.call({ ...job!, generation: task.generation }, tool, args, 'stale'),
      ).rejects.toMatchObject({ code: 'draft_changed' });
      expect(update).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  },
);

it.each(['open', 'merged'] as const)(
  'retains the first GitHub comment page when the next page fails (%s)',
  async (route) => {
    const f = await reviewFixture();
    try {
      await holdEarlyPublication(f);
      const id = f.task.id;
      await f.engine.chat(id, 'reviewer', 'Read the source');
      const first = reviewer(f);
      let checked = false;
      const extra = Array.from({ length: 99 }, (_, index) => ({
        id: index + 789,
        body: 'New note',
        html_url: f.task.ref.url,
      }));
      first.run.mockImplementationOnce(async (input) => {
        f.comments.push(...extra);
        f.options.laterCommentsStatus = 503;
        await expect(input.onTool('read_review', {}, 'observe')).rejects.toBeDefined();
        checked = true;
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Read the first page' };
      });
      try {
        await first.worker.tick();
        await vi.waitFor(() => expect(checked).toBe(true));
      } finally {
        await first.worker.stop();
      }
      f.restart();
      f.options.laterCommentsStatus = 200;
      f.comments.splice(1);
      if (route === 'merged')
        Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
      await f.engine.review(id, true);
      expect(f.writeAttempts).toEqual(['POST']);
      const pendingRead = f.store.activeJobs(id);
      if (pendingRead.length)
        expect(pendingRead).toMatchObject([
          { kind: 'verify_merge', notBefore: expect.any(String) },
        ]);
      else expect(f.store.getTask(id).state).toBe('queued');
      const next = reviewer(f);
      try {
        await next.worker.tick();
        expect(next.run).not.toHaveBeenCalled();
        f.comments.push(...extra);
        const [pending] = f.store.activeJobs(id);
        if (pending) f.store.saveJob({ ...pending, notBefore: undefined });
        else f.due();
        await next.worker.tick();
        await vi.waitFor(() => expect(next.run).toHaveBeenCalledTimes(1));
        const input = next.run.mock.calls[0][0];
        expect(
          (route === 'merged' ? input.task.snapshot : input.task.feedback)?.comments,
        ).toHaveLength(100);
      } finally {
        await next.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  [200, 'summary', 'CI'],
  [503, 'summary', 'CI'],
  [200, 'comment', 'CI'],
  [200, 'undated change', 'review'],
  [200, 'older unknown text', 'review'],
  [200, 'older unknown text', 'CI'],
  [200, 'older unknown text', 'merge'],
  [200, 'undated change', 'CI'],
  [200, 'undated change', 'merge'],
  [200, 'reverted', 'review'],
  [200, 'reverted', 'merge'],
  [200, 'reverted', 'CI'],
  [200, 'comment', 'review'],
  [200, 'comment', 'merge'],
  [503, 'comment', 'CI'],
  [503, 'comment', 'review'],
  [503, 'comment', 'merge'],
] as const)(
  'keeps the edited published Markdown after comments HTTP %s (%s, %s)',
  async (response, field, role) => {
    const f = await reviewFixture();
    try {
      await holdEarlyPublication(f);
      const id = f.task.id;
      await f.engine.chat(id, 'reviewer', 'Read the source');
      const first = reviewer(f);
      let checked = false;
      const previous = { ...f.comments[0] };
      const sibling = { id: 700, body: 'Other note', html_url: f.task.ref.url };
      if (field !== 'summary') {
        previous.updated_at =
          field === 'older unknown text' ? '2026-01-05T00:00:00Z' : '2026-01-01T00:00:00Z';
        f.comments[0].updated_at = previous.updated_at;
        f.comments.push(sibling);
      }
      const expectedMarkdown = field === 'reverted' ? previous.body : 'Owner added **condition**';
      first.run.mockImplementationOnce(async (input) => {
        if (field === 'summary') {
          f.reviews[0].body = 'Owner added **condition**\n\n' + tag(input.task.review!.marker);
          f.options.commentsStatus = response;
        } else {
          f.comments[0].body = previous.body;
          await input.onTool('read_review', {}, 'complete');
          f.comments[0].body = 'Owner added **condition**';
          f.comments[0].updated_at = ['undated change', 'older unknown text'].includes(field)
            ? undefined
            : '2026-01-04T00:00:00Z';
          if (response === 503) f.comments.pop();
        }
        const read = input.onTool('read_review', {}, 'observe');
        if (response === 200)
          await expect(read).resolves.toMatchObject({ body: f.reviews[0].body });
        else await expect(read).rejects.toBeDefined();
        checked = true;
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Read the header' };
      });
      try {
        await first.worker.tick();
        await vi.waitFor(() => expect(checked).toBe(true));
      } finally {
        await first.worker.stop();
      }
      f.restart();
      f.options.commentsStatus = 200;
      if (field === 'summary') f.options.directBody = f.posts[0];
      else f.comments.splice(0, f.comments.length, previous, sibling);
      if (field === 'reverted') f.comments[0].updated_at = '2026-01-05T00:00:00Z';
      if (field === 'undated change') f.comments[0].updated_at = '2026-01-03T00:00:00Z';
      if (field === 'older unknown text') {
        f.comments[0].updated_at = '2026-01-03T00:00:00Z';
        f.comments[0].body = 'Unseen old text';
      }
      if (role === 'CI') f.remote.checks = 'failing';
      if (role === 'merge')
        Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
      await f.engine.review(id, true);
      const pending = f.store.activeJobs(id);
      if (pending.length && field !== 'reverted')
        expect(pending).toMatchObject([{ kind: 'verify_merge', notBefore: expect.any(String) }]);
      f.options.directBody = undefined;
      if (field === 'comment' || field === 'undated change' || field === 'older unknown text')
        f.comments[0].body = 'Owner added **condition**';
      if (pending.length) f.store.saveJob({ ...pending[0], notBefore: undefined });
      else if (field !== 'reverted') f.due();
      const next = reviewer(f);
      let readSource = false;
      next.run.mockImplementationOnce(async (input) => {
        if (field !== 'summary')
          expect(
            await input.onTool('read_source_review', { publication: 1, commentId: '456' }),
          ).toMatchObject({ markdown: expectedMarkdown });
        readSource = true;
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Read the source' };
      });
      try {
        await next.worker.tick();
        await vi.waitFor(() => expect(next.run).toHaveBeenCalledTimes(1));
        expect(next.run.mock.calls[0][0].prompt).toContain(expectedMarkdown);
        await vi.waitFor(() => expect(readSource).toBe(true));
      } finally {
        await next.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  'published',
  'comment',
  'pending',
  'failing',
  'unchanged',
  'pending during read',
  'failing during read',
  'head during read',
  'target during read',
] as const)(
  'readmits the current draft and required checks on retry after preparation (%s)',
  async (change) => {
    const f = await reviewFixture();
    try {
      if (!change.endsWith('during read')) await prepareTwoPublications(f);
      else {
        await f.engine.review(f.task.id);
        f.options.hidden = false;
        f.due();
        await f.engine.review(f.task.id);
      }
      const first = reviewer(f);
      try {
        await first.worker.tick();
        await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
      } finally {
        await first.worker.stop();
      }
      await f.engine.review(f.task.id, true);
      const next = reviewer(f);
      if (change.endsWith('during read')) {
        const read = f.github.getReview.bind(f.github);
        vi.spyOn(f.github, 'getReview').mockImplementationOnce(async (...args) => {
          const snapshot = await read(...args);
          if (change === 'pending during read') f.remote.checks = 'pending';
          if (change === 'failing during read') f.remote.checks = 'failing';
          if (change === 'head during read') f.remote.head = 'e'.repeat(40);
          if (change === 'target during read') f.remote.targetBranch = 'release';
          return snapshot;
        });
      }
      next.prepare.mockImplementationOnce(async () => {
        if (change === 'published') f.reviews[2].state = 'COMMENTED';
        if (change === 'pending' || change === 'failing') f.remote.checks = change;
        if (change === 'comment')
          f.thirdComments.push({ id: 800, body: 'Owner note', html_url: f.task.ref.url });
        return '/tmp';
      });
      try {
        await next.worker.tick();
        if (change === 'unchanged')
          await vi.waitFor(() => expect(next.run).toHaveBeenCalledTimes(1));
        else {
          await vi.waitFor(() =>
            expect(f.store.getTask(f.task.id).state).toBe(
              ['pending', 'failing', 'pending during read', 'failing during read'].includes(change)
                ? 'awaiting_review_checks'
                : 'needs_input',
            ),
          );
          expect(next.run).not.toHaveBeenCalled();
          if (change === 'comment')
            expect(f.store.getTask(f.task.id).snapshot?.comments).toMatchObject([
              { id: '800', body: 'Owner note' },
            ]);
        }
      } finally {
        await next.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  'unchanged',
  'source note',
  'account',
  'external merge',
  'advanced',
  'rewritten',
  'external CI',
  'external CI unknown SHA',
  'external CI second ancestry fails poll',
  'external CI second ancestry fails reconcile',
  'external CI second ancestry fails after pause reconcile',
  ...(['poll', 'reconcile', 'retry', 'verify'] as const).flatMap((entry) =>
    (['no later base', 'later base unconfirmed', 'later base confirmed'] as const).map(
      (order) => `external CI second ancestry fails with ${order} ${entry}` as const,
    ),
  ),
  'external CI second ancestry fails with later base unconfirmed paused reconcile',
  ...(['poll', 'reconcile', 'retry', 'verify'] as const).flatMap(
    (entry) =>
      [
        `external CI ancestry fails with later base unconfirmed twice ${entry}`,
        `external CI second ancestry fails with later base reversed ${entry}`,
      ] as const,
  ),
  ...(['poll', 'reconcile', 'retry', 'verify'] as const).map(
    (entry) => `external CI base on second read ${entry}` as const,
  ),
  ...[0, 3, 4, 5, 6].flatMap((read) =>
    ['verify', 'retry'].map((entry) => `external CI base on verification read ${read} ${entry}`),
  ),
  'external CI saved B ancestry fails poll',
  'external CI saved B ancestry fails reconcile',
  'external CI saved B ancestry fails retry',
  'external CI saved B ancestry fails verify',
  'external CI legacy SHA first ancestry fails reconcile',
  'external CI legacy SHA last ancestry fails reconcile',
  'external CI ancestry fails poll',
  'external CI ancestry fails after pause poll',
  'external CI ancestry fails reconcile',
  'external CI ancestry fails retry',
  'external CI ancestry fails verify',
  'external CI SHA within poll',
  'external CI merged after prepare with comments',
  'external CI merged after prepare with 503',
  'external CI merged after prepare at source recheck',
  'external CI SHA before earlier 503 poll',
  'external CI SHA before earlier 503 reconcile',
  'external CI comments fail poll',
  'external CI comments fail reconcile',
  'external CI SHA within advanced retry',
  'external CI SHA within advanced verify',
  'external CI SHA within reconcile',
  'external CI advance retry',
  'external CI advance unknown SHA retry',
  'external CI advance unknown SHA verify',
  'external CI advance unknown SHA poll',
  'external CI advance unknown SHA reconcile',
  'external CI advance verify',
  'external CI advance poll',
  'external CI advance reconcile',
  'missing note',
  'missing page',
] as const)(
  'checks the approved publication sources on the final auto-merge poll (%s)',
  async (change) => {
    const f = await reviewFixture();
    try {
      f.enableAutoMerge();
      f.remote.mergeable = true;
      if (
        [
          'external merge',
          'advanced',
          'rewritten',
          'external CI',
          'external CI unknown SHA',
          'missing note',
          'missing page',
        ].includes(change) ||
        (change.startsWith('external CI') && !change.includes('SHA before earlier'))
      ) {
        await f.engine.review(f.task.id);
        f.options.hidden = false;
        f.due();
        await f.engine.review(f.task.id);
      } else await prepareTwoPublications(f);
      const review = reviewer(f);
      review.run.mockResolvedValue({
        status: 'completed',
        checkedHead: f.remote.head,
        summary: 'Verified sources',
        verifiedCommentIds: ['456', '700'],
      });
      try {
        await review.worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id).state).toBe('awaiting_publication'),
        );
      } finally {
        await review.worker.stop();
      }
      await f.engine.publish(f.task.id);
      expect(f.store.getTask(f.task.id).state).toBe('awaiting_merge');
      f.restart();
      if (change === 'account') f.options.owner = 77;
      if (change === 'source note' || change === 'external merge')
        f.comments.push({ id: 789, body: 'Later note', html_url: f.task.ref.url });
      if (change === 'external merge')
        Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
      if (change === 'advanced' || change === 'rewritten' || change.startsWith('external CI'))
        Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
      if (change === 'advanced' || change === 'rewritten')
        f.remote.base = f.remote.start = 'e'.repeat(40);
      if (change === 'rewritten') vi.mocked(f.github.targetAdvanced).mockResolvedValue(false);
      if (change.includes('unknown SHA') || change.includes('SHA within'))
        f.remote.mergeCommit = undefined;
      if (
        change.startsWith('external CI') &&
        !/after prepare|SHA before earlier|ancestry fails|base on second read/.test(change)
      ) {
        const read = f.github.getReview.bind(f.github);
        vi.spyOn(f.github, 'getReview').mockImplementationOnce(async (...args) => {
          const snapshot = await read(...args);
          f.remote.checks = 'pending';
          if (change.includes('SHA within')) f.remote.mergeCommit = 'f'.repeat(40);
          return snapshot;
        });
      }
      if (change === 'missing note' || change === 'missing page') {
        const count = change === 'missing note' ? 1 : 100;
        f.comments.push(
          ...Array.from({ length: count }, (_, i) => ({
            id: 789 + i,
            body: 'Later note',
            html_url: f.task.ref.url,
          })),
        );
        if (change === 'missing page') f.options.laterCommentsStatus = 503;
        else {
          const read = f.github.getReview.bind(f.github);
          vi.spyOn(f.github, 'getReview').mockImplementationOnce(async (...args) => {
            const snapshot = await read(...args);
            f.options.incompleteComments = true;
            return snapshot;
          });
        }
      }
      const send = vi.fn(async () => 'f'.repeat(40));
      vi.spyOn(f.github, 'prepareMerge').mockResolvedValue(send);
      if (change.includes('base on verification read')) {
        const task = f.store.getTask(f.task.id);
        task.policy.requireChecks = false;
        f.store.saveTask(task);
        const original = { ...f.remote, checks: 'passing' as const };
        const advanced = { ...original, base: 'c'.repeat(40), start: 'c'.repeat(40) };
        const position = Number(change.split(' ').at(-2));
        let reads = 0;
        vi.mocked(f.github.getPR).mockImplementation(async () =>
          ++reads === position ? { ...advanced } : { ...f.remote },
        );
        Object.assign(f.remote, original);
        vi.mocked(f.github.targetAdvanced).mockImplementation(
          async (_ref, from, to) => from === original.base && to === advanced.base,
        );
        const runVerification = async (base?: string) => {
          const verification = reviewer(f);
          verification.run.mockResolvedValue({
            status: 'completed',
            checkedHead: original.head,
            summary: 'Verified external merge',
          });
          try {
            await verification.worker.tick();
            await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
            if (base) {
              expect(verification.run.mock.calls[0]?.[0].task.revision?.base).toBe(base);
              expect(f.store.getTask(f.task.id)).toMatchObject({
                state: 'complete',
                verifiedMerge: { base },
              });
            }
          } finally {
            await verification.worker.stop();
          }
        };
        await f.engine.action(f.task.id, 'verify-merge');
        await runVerification(position === 0 ? original.base : undefined);
        if (!position) return;
        expect(reads).toBeGreaterThanOrEqual(position);
        expect(f.store.getTask(f.task.id).state).not.toBe('complete');
        f.restart();
        const retry = () =>
          change.endsWith('retry')
            ? f.engine.review(f.task.id, true)
            : f.engine.action(f.task.id, 'verify-merge');
        await retry();
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
        expect(f.store.getTask(f.task.id).state).not.toBe('complete');
        Object.assign(f.remote, advanced);
        await retry();
        await runVerification(advanced.base);
        expect(send).not.toHaveBeenCalled();
        return;
      }
      if (change.includes('base on second read')) {
        const original = { ...f.remote, checks: 'passing' as const };
        const advanced = { ...original, base: 'c'.repeat(40), start: 'c'.repeat(40) };
        const read = f.github.getReview.bind(f.github);
        vi.spyOn(f.github, 'getReview').mockImplementationOnce(async (...args) => {
          const snapshot = await read(...args);
          Object.assign(f.remote, advanced);
          return snapshot;
        });
        await expect(f.engine.reconcile(f.task.id)).rejects.toMatchObject({
          code: 'draft_changed',
        });
        f.restart();
        Object.assign(f.remote, original);
        vi.mocked(f.github.targetAdvanced).mockImplementation(
          async (_ref, from, to) => from === original.base && to === advanced.base,
        );
        if (change.endsWith('retry')) await f.engine.review(f.task.id, true);
        else if (change.endsWith('verify')) await f.engine.action(f.task.id, 'verify-merge');
        else if (change.endsWith('reconcile')) await f.engine.reconcile(f.task.id);
        else await pollAutoMerge(f.engine, () => false);
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
        expect(f.store.getTask(f.task.id).state).toBe('awaiting_merge');
        Object.assign(f.remote, advanced);
        await f.engine.reconcile(f.task.id);
        const verification = reviewer(f);
        verification.run.mockResolvedValue({
          status: 'completed',
          checkedHead: advanced.head,
          summary: 'Verified advanced merge',
        });
        try {
          await verification.worker.tick();
          await vi.waitFor(() =>
            expect(f.store.getTask(f.task.id).verifiedMerge?.base).toBe(advanced.base),
          );
          expect(verification.run.mock.calls[0][0].task.revision?.base).toBe(advanced.base);
        } finally {
          await verification.worker.stop();
        }
        expect(send).not.toHaveBeenCalled();
        return;
      }
      if (change.includes('ancestry fails')) {
        const original = { ...f.remote, state: 'open' as const, mergeCommit: undefined };
        if (change.includes('saved B')) {
          f.remote.checks = 'pending';
          await f.engine.reconcile(f.task.id);
          expect(f.store.getTask(f.task.id).pr).toMatchObject({
            state: 'merged',
            mergeCommit: 'f'.repeat(40),
          });
          f.remote.checks = 'passing';
        }
        f.remote.base = f.remote.start = 'e'.repeat(40);
        const compare = vi.mocked(f.github.targetAdvanced).mockClear();
        const order = [
          original.base,
          ...(change.includes('reversed') ? ['c', 'e'] : ['e', 'c']).map((sha) => sha.repeat(40)),
        ];
        compare.mockImplementation(
          async (_ref, from, to) => order.indexOf(from) < order.indexOf(to),
        );
        if (change.includes('legacy SHA')) {
          const base = { ...f.remote };
          const first = change.includes('SHA first');
          f.store.setSetting('merge.observed:' + f.task.id + ':1', {
            ...base,
            mergeCommit: first ? base.mergeCommit : undefined,
          });
          f.store.setSetting('merge.observed:' + f.task.id + ':2', {
            ...base,
            mergeCommit: first ? undefined : base.mergeCommit,
          });
          f.restart();
          f.remote.mergeCommit = 'd'.repeat(40);
          await f.engine.review(f.task.id, true);
          expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
          expect(f.store.getTask(f.task.id).state).toBe('awaiting_merge');
          f.remote.mergeCommit = 'f'.repeat(40);
        }
        const second = change.includes('second ancestry');
        if (second) compare.mockResolvedValueOnce(true);
        compare.mockRejectedValueOnce(new AppError('provider_503', 'Unavailable comparison'));
        f.store.setSetting('autoMerge.result:' + f.task.id, null);
        const request = change.endsWith('retry')
          ? 'retry'
          : change.endsWith('verify')
            ? 'verify'
            : undefined;
        const assertDeferredRequest = () => {
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: 'queued',
            mergeVerificationRequest: { kind: request },
          });
          expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
        };
        if (change.endsWith('poll')) await pollAutoMerge(f.engine, () => false);
        else if (request) {
          if (request === 'retry') await f.engine.review(f.task.id, true);
          else await f.engine.action(f.task.id, 'verify-merge');
          assertDeferredRequest();
        } else {
          await expect(f.engine.reconcile(f.task.id)).rejects.toMatchObject({
            code: 'provider_503',
          });
        }
        expect(compare).toHaveBeenCalledTimes(second ? 2 : 1);
        f.restart();
        Object.assign(f.remote, original);
        if (change.includes('after pause')) {
          await f.engine.action(f.task.id, 'pause');
          f.restart();
          await f.engine.action(f.task.id, 'resume');
        }
        const runEntry = async () => {
          f.store.setSetting('autoMerge.result:' + f.task.id, null);
          if (request) {
            const pending = f.store.getTask(f.task.id);
            pending.mergeVerificationRequest!.retryAt = 0;
            f.store.saveTask(pending);
            await f.engine.review(f.task.id);
          } else if (change.endsWith('reconcile')) await f.engine.reconcile(f.task.id);
          else await pollAutoMerge(f.engine, () => false);
        };
        const shiftedAgain = change.includes('with later base');
        if (shiftedAgain) {
          Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
          f.remote.base = f.remote.start = 'c'.repeat(40);
          if (change.includes('later base confirmed')) compare.mockResolvedValueOnce(true);
          compare.mockRejectedValueOnce(new AppError('provider_503', 'Unavailable comparison'));
          if (change.endsWith('poll')) await runEntry();
          else if (request) {
            await runEntry();
            assertDeferredRequest();
          } else await expect(runEntry()).rejects.toMatchObject({ code: 'provider_503' });
          f.restart();
          f.remote.base = f.remote.start = 'e'.repeat(40);
          if (change.includes('paused')) {
            await f.engine.action(f.task.id, 'pause');
            f.restart();
            await f.engine.action(f.task.id, 'resume');
          }
          await runEntry();
          if (!change.includes('reversed')) {
            expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
            expect(f.store.getTask(f.task.id).state).toBe(request ? 'queued' : 'awaiting_merge');
            Object.assign(f.remote, original);
          }
        }
        if (change.includes('reversed')) {
          expect(f.store.activeJobs(f.task.id)).toMatchObject([{ kind: 'verify_merge' }]);
        } else if (!change.includes('after pause') || second) {
          Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
          await runEntry();
          expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
          expect(f.store.getTask(f.task.id).state).toBe(request ? 'queued' : 'awaiting_merge');
          Object.assign(f.remote, original);
        }
        const reversed = change.includes('reversed');
        const expectedBase = (shiftedAgain && !reversed ? 'c' : 'e').repeat(40);
        if (!reversed) {
          f.store.setSetting('autoMerge.result:' + f.task.id, null);
          await pollAutoMerge(f.engine, () => false);
          expect(send).not.toHaveBeenCalled();
          expect(f.store.getTask(f.task.id).state).toBe(request ? 'queued' : 'awaiting_merge');
          Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
          f.remote.base = f.remote.start = expectedBase;
          if (request) await runEntry();
          else await f.engine.reconcile(f.task.id);
        }
        expect(f.store.activeJobs(f.task.id)).toMatchObject([{ kind: 'verify_merge' }]);
        const verification = reviewer(f);
        verification.run.mockResolvedValue({
          status: 'completed',
          checkedHead: f.remote.head,
          summary: 'Verified the advanced merge',
        });
        try {
          await verification.worker.tick();
          await vi.waitFor(() =>
            expect(f.store.getTask(f.task.id)).toMatchObject({
              state: 'complete',
              verifiedMerge: { base: expectedBase, mergeCommit: 'f'.repeat(40) },
            }),
          );
          expect(verification.run).toHaveBeenCalledTimes(1);
          expect(verification.run.mock.calls[0][0].task.revision?.base).toBe(expectedBase);
        } finally {
          await verification.worker.stop();
        }
        expect(send).not.toHaveBeenCalled();
        return;
      }
      if (change.includes('comments fail')) {
        f.options.commentsStatus = 503;
        if (change.endsWith('reconcile'))
          await expect(f.engine.reconcile(f.task.id)).rejects.toMatchObject({
            code: 'provider_503',
          });
        else await pollAutoMerge(f.engine, () => false);
        f.restart();
        f.options.commentsStatus = 200;
        Object.assign(f.remote, { state: 'open', mergeCommit: undefined, checks: 'passing' });
        f.store.setSetting('autoMerge.result:' + f.task.id, null);
        await pollAutoMerge(f.engine, () => false);
        expect(send).not.toHaveBeenCalled();
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'awaiting_merge',
          pr: { state: 'merged', mergeCommit: 'f'.repeat(40) },
        });
        Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
        await f.engine.reconcile(f.task.id);
        expect(f.store.getTask(f.task.id).state).toBe('complete');
        return;
      }
      if (change.includes('after prepare')) {
        Object.assign(f.remote, { state: 'open', mergeCommit: undefined });
        vi.mocked(f.github.prepareMerge).mockImplementationOnce(async () => {
          const pr = vi.mocked(f.github.getPR);
          if (change.endsWith('source recheck')) pr.mockResolvedValueOnce({ ...f.remote });
          pr.mockResolvedValueOnce({
            ...f.remote,
            state: 'merged',
            checks: 'pending',
            mergeCommit: 'f'.repeat(40),
          });
          if (change.endsWith('503')) f.options.commentsStatus = 503;
          return send;
        });
        await pollAutoMerge(f.engine, () => false);
        f.restart();
        f.options.commentsStatus = 200;
        f.store.setSetting('autoMerge.result:' + f.task.id, null);
        await pollAutoMerge(f.engine, () => false);
        expect(send).not.toHaveBeenCalled();
        expect(f.store.getTask(f.task.id).pr).toMatchObject({
          state: 'merged',
          mergeCommit: 'f'.repeat(40),
        });
        Object.assign(f.remote, {
          state: 'merged',
          mergeCommit: 'f'.repeat(40),
          checks: 'passing',
        });
        await f.engine.reconcile(f.task.id);
        expect(f.store.getTask(f.task.id).state).toBe('complete');
        return;
      }
      if (change.includes('SHA before earlier')) {
        f.remote.mergeCommit = undefined;
        const read = f.github.getReview.bind(f.github);
        const failure = vi.spyOn(f.github, 'getReview').mockImplementation(async (...args) => {
          if (args[1].id === '123')
            throw new AppError('provider_503', 'Earlier comments unavailable');
          const snapshot = await read(...args);
          if (args[1].id === '124') f.remote.mergeCommit = 'f'.repeat(40);
          return snapshot;
        });
        if (change.endsWith('reconcile'))
          await expect(f.engine.reconcile(f.task.id)).rejects.toMatchObject({
            code: 'provider_503',
          });
        else await pollAutoMerge(f.engine, () => false);
        failure.mockRestore();
        f.restart();
        f.remote.mergeCommit = 'd'.repeat(40);
        await f.engine.reconcile(f.task.id);
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'awaiting_merge',
          pr: { state: 'merged', mergeCommit: 'f'.repeat(40) },
        });
        f.remote.mergeCommit = 'f'.repeat(40);
        await f.engine.reconcile(f.task.id);
        expect(f.store.getTask(f.task.id).state).toBe('complete');
        expect(send).not.toHaveBeenCalled();
        return;
      }
      if (change.includes('SHA within advanced')) {
        f.remote.base = f.remote.start = 'e'.repeat(40);
        if (change.endsWith('retry')) await f.engine.review(f.task.id, true);
        else await f.engine.action(f.task.id, 'verify-merge');
        f.restart();
        expect(f.store.getTask(f.task.id).pr).toMatchObject({
          state: 'merged',
          mergeCommit: 'f'.repeat(40),
          base: f.remote.base,
        });
        expect(send).not.toHaveBeenCalled();
        const verifier = reviewer(f);
        try {
          await verifier.worker.tick();
          await vi.waitFor(() => expect(verifier.run).toHaveBeenCalledTimes(1));
          const input = verifier.run.mock.calls[0][0];
          expect(input.job.kind).toBe('verify_merge');
          expect(input.task.pr?.mergeCommit).toBe(f.remote.mergeCommit);
          expect(input.task.revision?.base).toBe(f.remote.base);
          expect(input.task.review?.id).toBe('123');
        } finally {
          await verifier.worker.stop();
        }
        expect(f.posts).toHaveLength(1);
        return;
      }
      if (change === 'external CI SHA within reconcile') await f.engine.reconcile(f.task.id);
      else await pollAutoMerge(f.engine, () => false);
      if (change.includes('SHA within')) {
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'awaiting_merge',
          pr: { state: 'merged', mergeCommit: 'f'.repeat(40), checks: 'pending' },
        });
        f.restart();
        Object.assign(f.remote, { state: 'open', mergeCommit: undefined, checks: 'passing' });
        await pollAutoMerge(f.engine, () => false);
        await f.engine.reconcile(f.task.id);
        await f.engine.review(f.task.id, true);
        expect(f.store.getTask(f.task.id).pr).toMatchObject({
          state: 'merged',
          mergeCommit: 'f'.repeat(40),
        });
        expect(send).not.toHaveBeenCalled();
        expect(f.posts).toHaveLength(1);
        Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
        await f.engine.reconcile(f.task.id);
        expect(f.store.getTask(f.task.id).state).toBe('complete');
        return;
      }
      if (change === 'missing note' || change === 'missing page') {
        f.restart();
        f.store.setSetting('autoMerge.result:' + f.task.id, null);
        f.options.laterCommentsStatus = 200;
        f.options.incompleteComments = true;
        await pollAutoMerge(f.engine, () => false);
      }
      if (change.startsWith('external CI advance')) {
        expect(f.store.getTask(f.task.id).pr).toMatchObject({
          state: 'merged',
          checks: 'pending',
          ...(change.includes('unknown SHA') ? {} : { mergeCommit: 'f'.repeat(40) }),
        });
        if (change.includes('unknown SHA'))
          expect(f.store.getTask(f.task.id).pr?.mergeCommit).toBeUndefined();
        f.restart();
        Object.assign(f.remote, {
          checks: 'passing',
          base: 'e'.repeat(40),
          start: 'e'.repeat(40),
          mergeCommit: 'f'.repeat(40),
        });
        if (change.endsWith('retry')) await f.engine.review(f.task.id, true);
        else if (change.endsWith('verify')) await f.engine.action(f.task.id, 'verify-merge');
        else if (change.endsWith('poll')) await pollAutoMerge(f.engine, () => false);
        else await f.engine.reconcile(f.task.id);
      }
      if (change === 'advanced' || change.startsWith('external CI advance')) {
        expect(f.store.activeJobs(f.task.id)).toMatchObject([{ kind: 'verify_merge' }]);
        const verifier = reviewer(f);
        try {
          await verifier.worker.tick();
          await vi.waitFor(() => expect(verifier.run).toHaveBeenCalledTimes(1));
          const input = verifier.run.mock.calls[0][0];
          expect(input.job.kind).toBe('verify_merge');
          expect(input.task.revision?.base).toBe(f.remote.base);
          expect(input.task.review?.id).toBe('123');
        } finally {
          await verifier.worker.stop();
        }
      }
      if (change === 'external CI') {
        const mergeCommit = f.remote.mergeCommit;
        expect(f.store.getTask(f.task.id).pr).toMatchObject({ checks: 'pending', state: 'merged' });
        f.restart();
        f.remote.checks = 'passing';
        for (const conflict of [
          { state: 'open' as const, mergeCommit: undefined },
          { state: 'merged' as const, mergeCommit: 'd'.repeat(40) },
        ]) {
          Object.assign(f.remote, conflict);
          f.store.setSetting('autoMerge.result:' + f.task.id, null);
          await pollAutoMerge(f.engine, () => false);
          await f.engine.reconcile(f.task.id);
          await f.engine.action(f.task.id, 'verify-merge');
          if (conflict.state === 'open') {
            await f.engine.review(f.task.id, true);
            expect(f.posts).toHaveLength(1);
            expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
          }
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: 'awaiting_merge',
            pr: { state: 'merged', mergeCommit },
          });
        }
        Object.assign(f.remote, { state: 'merged', mergeCommit });
        f.store.setSetting('autoMerge.result:' + f.task.id, null);
        await pollAutoMerge(f.engine, () => false);
        expect(f.store.getTask(f.task.id).state).toBe('complete');
      }
      if (change === 'external CI unknown SHA') {
        expect(f.store.getTask(f.task.id).pr).toMatchObject({ state: 'merged', checks: 'pending' });
        f.restart();
        Object.assign(f.remote, { checks: 'passing', mergeCommit: 'f'.repeat(40) });
        await f.engine.reconcile(f.task.id);
        expect(f.store.getTask(f.task.id).pr?.mergeCommit).toBe(f.remote.mergeCommit);
      }
      expect(send).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0);
      if (['unchanged', 'external CI', 'external CI unknown SHA'].includes(change))
        expect(f.store.getTask(f.task.id).state).toBe('complete');
      else expect(f.store.getTask(f.task.id).state).not.toBe('complete');
    } finally {
      f.close();
    }
  },
);

it.each(['review', 'merge', 'CI'] as const)(
  'keeps the original source comment range in the list and the individual response (%s)',
  async (role) => {
    const f = await reviewFixture();
    try {
      await holdEarlyPublication(f);
      Object.assign(f.comments[0], { path: 'app.ts', line: 15, start_line: 10, side: 'RIGHT' });
      f.comments.push({
        id: 457,
        body: f.comments[0].body,
        html_url: f.task.ref.url,
        path: 'app.ts',
        line: 15,
      });
      if (role === 'merge') {
        Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
        await f.engine.action(f.task.id, 'verify-merge');
      } else {
        if (role === 'CI') f.remote.checks = 'failing';
        await f.engine.review(f.task.id, true);
      }
      const { worker, run } = reviewer(f);
      let checked = false;
      run.mockImplementationOnce(async (input) => {
        const list = await input.onTool(
          'read_source_review',
          { publication: 1, list: true },
          'list',
        );
        expect(list).toMatchObject({
          comments: [
            { id: '456', location: { line: 15, startLine: 10, side: 'RIGHT' } },
            { id: '457', location: { line: 15 } },
          ],
        });
        const range = await input.onTool(
          'read_source_review',
          { publication: 1, commentId: '456' },
          'range',
        );
        expect(range).toMatchObject({ location: { line: 15, startLine: 10 } });
        const single = await input.onTool(
          'read_source_review',
          { publication: 1, commentId: '457' },
          'line',
        );
        expect(single).toMatchObject({ location: { path: 'app.ts', line: 15, side: 'RIGHT' } });
        expect(single).not.toMatchObject({ location: { startLine: expect.anything() } });
        expect(input.prompt).toContain('"startLine": 10');
        checked = true;
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Checked positions' };
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(checked).toBe(true));
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['conflict', 'full'],
  ['conflict', 'incomplete'],
  ['conflict', 'different account'],
  ['ordinary', 'full'],
  ['ordinary', 'incomplete'],
  ['ordinary', 'different account'],
] as const)(
  'keeps published findings at the %s worker after a %s response',
  async (kind, response) => {
    const f = await reviewFixture();
    try {
      if (kind === 'conflict') f.enableAutoMerge();
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const review = reviewer(f);
      review.run.mockImplementationOnce(async (input) => {
        f.comments.push({ id: 456, body: 'Confirmed **finding**', html_url: f.task.ref.url });
        await input.onTool('read_review', {}, 'observed-finding');
        return { status: 'completed', checkedHead: f.remote.head, summary: 'Reviewed' };
      });
      try {
        await review.worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id).state).toBe('awaiting_publication'),
        );
      } finally {
        await review.worker.stop();
      }
      f.reviews[0].state = 'COMMENTED';
      if (kind === 'conflict') Object.assign(f.remote, { mergeConflict: true, mergeable: false });
      await f.engine.reconcile(f.task.id);
      expect(f.store.getTask(f.task.id).feedback?.comments).toMatchObject([{ id: '456' }]);
      f.restart();
      const fix = reviewer(f);
      if (response !== 'full')
        fix.prepare.mockImplementationOnce(async () => {
          if (response === 'different account') f.options.owner = 77;
          else f.options.incompleteComments = true;
          return '/tmp';
        });
      try {
        await fix.worker.tick();
        if (response === 'different account') {
          await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
          expect(fix.run).not.toHaveBeenCalled();
          expect(f.store.getTask(f.task.id).feedback?.comments).toMatchObject([{ id: '456' }]);
          return;
        }
        if (response === 'incomplete') {
          await vi.waitFor(() =>
            expect(f.store.activeJobs(f.task.id)).toMatchObject([
              { kind: 'fix', status: 'queued', notBefore: expect.any(String) },
            ]),
          );
          expect(fix.run).not.toHaveBeenCalled();
          expect(f.store.getTask(f.task.id).feedback?.comments).toMatchObject([{ id: '456' }]);
          const [job] = f.store.activeJobs(f.task.id);
          f.store.saveJob({ ...job, notBefore: undefined });
          f.options.incompleteComments = false;
          await fix.worker.tick();
        }
        await vi.waitFor(() => expect(fix.run).toHaveBeenCalledTimes(1));
        expect(fix.run.mock.calls[0][0].prompt).toContain('Confirmed **finding**');
      } finally {
        await fix.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['open retry', 'verify merge', 'queued CI'] as const)(
  'holds a confirmed dismissed review for inspection (%s)',
  async (route) => {
    const f = await reviewFixture();
    try {
      await holdEarlyPublication(f);
      if (route === 'queued CI') {
        f.remote.checks = 'failing';
        await f.engine.review(f.task.id, true);
      }
      f.reviews[0].state = 'DISMISSED';
      if (route === 'verify merge')
        Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
      f.restart();
      const { worker, run } = reviewer(f);
      try {
        if (route === 'verify merge') await f.engine.action(f.task.id, 'verify-merge');
        else if (route === 'open retry') await f.engine.review(f.task.id, true);
        await worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: 'needs_input',
            reason: expect.stringContaining('dismissed the original review'),
            review: { id: '123' },
            snapshot: { status: 'published', comments: [{ id: '456' }] },
          }),
        );
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
        expect(run).not.toHaveBeenCalled();
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['pending', 'original'],
  ['failing', 'original'],
  ['failing', 'changed'],
  ['fixed and pushed', 'original'],
  ['fixed and pushed', 'changed'],
] as const)(
  'retains the refused attempt at the review limit through %s CI with %s account',
  async (checks, account) => {
    const f = await reviewFixture();
    try {
      f.options.firstPostStatus = 422;
      f.options.firstPostAccepted = false;
      const task = f.store.getTask(f.task.id);
      f.store.saveTask({ ...task, reviewRoundLimit: 1 });
      await expect(f.engine.review(task.id)).rejects.toMatchObject({ code: 'provider_422' });
      const intent = f.store.getTask(task.id).draftStart!;
      const clarification = 'Inspect the rollout checks';
      f.remote.checks = checks === 'fixed and pushed' ? 'failing' : checks;
      await f.engine.review(task.id, true, clarification);
      expect
        .soft(f.store.getTask(task.id).draftStart)
        .toMatchObject({ marker: intent.marker, owner: '12' });
      if (checks === 'fixed and pushed') {
        const ci = reviewer(f);
        const head = 'e'.repeat(40);
        vi.spyOn(ci.workspaces, 'commitFix').mockResolvedValue(head);
        ci.run.mockResolvedValue({
          status: 'completed',
          summary: 'Fixed CI',
          checkedHead: f.remote.head,
        });
        try {
          await ci.worker.tick();
          await vi.waitFor(() =>
            expect(f.store.getTask(task.id)).toMatchObject({
              state: 'awaiting_push',
              pendingAuthorHead: head,
            }),
          );
          expect.soft(ci.run.mock.calls[0][0].prompt).toContain(clarification);
        } finally {
          await ci.worker.stop();
        }
        f.restart();
        await f.engine.submitSavedFix(task.id, async (_task, saved) => {
          expect(saved).toBe(head);
          f.remote.head = head;
        });
      }
      f.remote.checks = 'passing';
      if (account === 'changed') f.options.owner = 77;
      f.restart();
      const { worker, run } = reviewer(f);
      try {
        if (account === 'changed') {
          await vi.waitFor(async () => {
            await worker.tick();
            expect(f.store.getTask(task.id)).toMatchObject({
              state: 'needs_input',
              reason: expect.stringContaining('original GitHub account'),
            });
          });
          expect(f.writeAttempts).toEqual(['POST']);
          expect(run).not.toHaveBeenCalled();
        } else {
          await vi.waitFor(async () => {
            await worker.tick();
            expect(run).toHaveBeenCalledTimes(1);
          });
          expect(run.mock.calls[0][0].task).toMatchObject({
            round: 1,
            review: { id: '123', revision: { head: f.remote.head } },
            latestClarification: { text: clarification },
          });
          expect(run.mock.calls[0][0].prompt).toContain(clarification);
          if (checks === 'fixed and pushed') expect(f.posts[1]).not.toBe(f.posts[0]);
          else expect(f.posts).toEqual([f.posts[0], f.posts[0]]);
          expect(f.writeAttempts).toEqual(['POST', 'POST']);
        }
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  'before staging',
  'staged pending',
  'staged missing',
  'before CI worker',
  'during CI preparation',
  'during CI publication read',
  'retargeted during CI publication read',
  'legacy staged pending',
  'staged red CI',
  'retargeted',
] as const)(
  'follows external merge using the original publication and saved retry %s',
  async (timing) => {
    const f = await reviewFixture();
    try {
      await holdEarlyPublication(f);
      const clarification = 'Verify rollout';
      const duringPrep = timing === 'during CI preparation';
      const duringRead = timing.endsWith('during CI publication read');
      const retargeted = timing.startsWith('retargeted');
      const merge = () =>
        Object.assign(f.remote, {
          state: 'merged',
          mergeCommit: 'f'.repeat(40),
          checks: 'passing',
        });
      const afterStaging = timing.includes('staged') || timing === 'retargeted';
      if (afterStaging) {
        vi.mocked(f.github.getPR).mockImplementation(async () => ({
          ...f.remote,
          checks:
            f.remote.state === 'open' && f.store.getTask(f.task.id).draftStart
              ? timing === 'staged missing'
                ? 'missing'
                : timing === 'staged red CI'
                  ? 'failing'
                  : 'pending'
              : f.remote.checks,
        }));
      } else f.remote.checks = timing === 'before staging' ? 'pending' : 'failing';
      await f.engine.review(f.task.id, true, clarification);
      if (timing === 'legacy staged pending') {
        const legacy = f.store.getTask(f.task.id);
        delete legacy.previousPublishedReview;
        delete legacy.draftStart!.previousPublishedReview;
        f.store.saveTask(legacy);
      }
      f.comments[0].body = '**New Markdown after waiting**';
      if (!duringPrep && !duringRead) merge();
      if (duringRead) {
        const read = f.github.getReview.bind(f.github);
        vi.spyOn(f.github, 'getReview').mockImplementationOnce(async (...args) => {
          const publication = await read(...args);
          merge();
          if (retargeted) f.remote.targetBranch = 'release';
          return publication;
        });
      }
      if (timing === 'retargeted') f.remote.targetBranch = 'release';
      f.restart();
      const { worker, prepare, run } = reviewer(f);
      if (duringPrep)
        prepare.mockImplementationOnce(async () => {
          merge();
          return '/tmp';
        });
      try {
        if (retargeted) {
          await worker.tick();
          await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
          expect(run).not.toHaveBeenCalled();
          const saved = f.store.getTask(f.task.id);
          expect((saved.snapshot ?? saved.feedback)?.comments).toMatchObject([{ id: '456' }]);
        } else {
          await vi.waitFor(async () => {
            await worker.tick();
            expect(run).toHaveBeenCalledTimes(1);
          });
          expect(run.mock.calls[0][0]).toMatchObject({
            job: { kind: 'verify_merge' },
            task: {
              review: { id: '123' },
              latestClarification: { text: clarification },
              snapshot: { comments: [{ id: '456', body: '**New Markdown after waiting**' }] },
            },
          });
        }
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  'placeholder',
  'previous owner text',
  'stale list',
  'multiple draft summaries',
  'restored draft summary',
  'published without marker',
  'empty publication before direct read',
  'dismissed without marker',
] as const)(
  'waits for the published summary found in the review list before launching the CI author (%s)',
  async (stale) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      const empty = stale === 'empty publication before direct read';
      const old =
        stale === 'placeholder'
          ? f.posts[0]
          : 'Previous **owner summary**\n\n' + tag(f.store.getTask(f.task.id).draftStart!.marker);
      if (stale !== 'placeholder' && !empty) {
        f.reviews[0].body = old;
        f.options.failNextReviewPage = true;
        f.due();
        await f.engine.review(f.task.id);
        f.restart();
        f.options.failNextReviewPage = false;
      }
      const second =
        'Second **owner summary**\n\n' + tag(f.store.getTask(f.task.id).draftStart!.marker);
      const unmarked = stale.endsWith('without marker');
      const dismissed = stale === 'dismissed without marker';
      const restored = stale === 'restored draft summary' || unmarked;
      if (stale === 'multiple draft summaries' || restored) {
        f.reviews[0].body = second;
        f.options.failNextReviewPage = true;
        f.due();
        await f.engine.review(f.task.id);
        f.restart();
      }
      f.reviews[0].state = dismissed ? 'DISMISSED' : 'COMMENTED';
      const note = empty ? '' : restored ? 'Previous **owner summary**' : 'Owner **summary**';
      f.reviews[0].body = note + '\n\n' + tag(f.store.getTask(f.task.id).draftStart!.marker);
      if (unmarked || empty) f.reviews[0].body = note;
      f.comments.push({ id: 456, body: 'Original finding', html_url: f.task.ref.url });
      const latest = f.reviews[0].body;
      f.options.directBody = empty ? f.posts[0] : restored ? second : old;
      if (dismissed) f.options.directState = 'COMMENTED';
      if (stale === 'stale list' || stale === 'multiple draft summaries' || restored)
        f.options.failNextReviewPage = true;
      if (empty) {
        f.options.terminalFirstPage = true;
        f.options.nextPageReview = { ...f.reviews[0] };
        f.reviews[0].body = f.posts[0];
        f.reviews[0].state = 'PENDING';
        f.options.directState = 'COMMENTED';
      }
      f.due();
      await f.engine.review(f.task.id);
      f.restart();
      if (stale === 'stale list' || stale === 'multiple draft summaries' || restored) {
        f.options.failNextReviewPage = false;
        if (!unmarked) f.reviews[0].body = restored ? second : old;
      }
      f.remote.checks = 'failing';
      f.due();
      await f.engine.review(f.task.id, true);
      expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
      f.options.nextPageReview = undefined;
      f.reviews[0].state = dismissed ? 'DISMISSED' : 'COMMENTED';
      f.reviews[0].body = latest;
      f.options.directBody = undefined;
      f.options.directState = undefined;
      f.due();
      await f.engine.review(f.task.id, true);
      await f.engine.review(f.task.id, true);
      if (dismissed) {
        expect(f.store.getTask(f.task.id).state).toBe('needs_input');
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
        expect(f.posts).toHaveLength(1);
        return;
      }
      const next = reviewer(f);
      let readPublication = false;
      if (empty)
        next.run.mockImplementationOnce(async (input) => {
          expect(await input.onTool('read_source_review', { publication: 1 })).toMatchObject({
            markdown: '',
          });
          expect(
            await input.onTool('read_source_review', { publication: 1, commentId: '456' }),
          ).toMatchObject({ markdown: 'Original finding' });
          readPublication = true;
          return {
            status: 'incomplete',
            checkedHead: f.remote.head,
            summary: 'Read original publication',
          };
        });
      try {
        await next.worker.tick();
        await vi.waitFor(() => expect(next.run).toHaveBeenCalledTimes(1));
        expect(next.run.mock.calls[0][0].prompt).toContain(note);
        if (empty) await vi.waitFor(() => expect(readPublication).toBe(true));
        expect(f.posts).toHaveLength(1);
      } finally {
        await next.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['COMMENTED', 'complete list'],
  ['COMMENTED', 'terminal first'],
  ['COMMENTED', 'terminal first before restart'],
  ['DISMISSED', 'terminal first before restart'],
  ['COMMENTED', 'two published summaries'],
  ['DISMISSED', 'terminal first'],
  ['COMMENTED', 'terminal first third page fails'],
  ['DISMISSED', 'terminal first third page fails'],
  ['DISMISSED', 'complete list'],
  ['COMMENTED', 'third page fails'],
  ['DISMISSED', 'third page fails'],
  ['PENDING', 'complete list'],
] as const)(
  'preserves the known review identity between pages of one search (%s, %s)',
  async (state, timing) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      const published = 'Published **owner summary**';
      f.options.nextPageReview = {
        ...f.reviews[0],
        state,
        body: state === 'PENDING' ? f.posts[0] : published,
      };
      f.options.terminalFirstPage =
        timing.startsWith('terminal first') || timing === 'two published summaries';
      f.options.failBeforeMarkedPage = timing.endsWith('before restart');
      if (timing === 'two published summaries') {
        f.options.nextPageReview.body = 'Earlier owner summary';
        f.options.intermediatePageReview = { ...f.options.nextPageReview, body: published };
        f.options.directState = 'COMMENTED';
        f.options.directBody = 'Earlier owner summary';
      }
      f.options.failThirdReviewPage = timing.endsWith('third page fails');
      f.due();
      await f.engine.review(f.task.id);
      f.restart();
      if (timing.endsWith('before restart')) {
        f.options.nextPageReview = undefined;
        f.options.failBeforeMarkedPage = false;
        f.due();
        await f.engine.review(f.task.id, true);
      }
      if (timing.endsWith('third page fails')) {
        f.options.nextPageReview = undefined;
        f.reviews[0].state = 'COMMENTED';
        f.remote.checks = 'failing';
        f.due();
        await f.engine.review(f.task.id, true);
        const waiting = f.store.getTask(f.task.id);
        if (waiting.state === 'needs_input' && waiting.snapshot?.status === 'published')
          await f.engine.review(f.task.id, true);
      }
      const reviewerCheck = reviewer(f);
      try {
        await reviewerCheck.worker.tick();
        if (state === 'PENDING') {
          await vi.waitFor(() => expect(reviewerCheck.run).toHaveBeenCalledTimes(1));
          expect(f.posts).toHaveLength(1);
          return;
        }
        expect(reviewerCheck.run).not.toHaveBeenCalled();
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
      } finally {
        await reviewerCheck.worker.stop();
      }
      if (timing === 'two published summaries') {
        f.remote.checks = 'failing';
        f.comments.push({ id: 456, body: 'CI finding', html_url: f.task.ref.url });
        f.due();
        await f.engine.review(f.task.id, true);
        if (!f.store.activeJobs(f.task.id).length) await f.engine.review(f.task.id, true);
        const stale = reviewer(f);
        try {
          await stale.worker.tick();
          await stale.worker.stop();
          expect(stale.run).not.toHaveBeenCalled();
        } finally {
          await stale.worker.stop();
        }
      }
      f.options.nextPageReview = undefined;
      f.reviews[0].state = state;
      f.reviews[0].body = published;
      f.options.directState = undefined;
      f.options.directBody = undefined;
      if (state === 'DISMISSED') {
        if (f.store.getTask(f.task.id).state === 'queued') f.due();
        await f.engine.review(f.task.id, true);
        expect(f.store.getTask(f.task.id).state).toBe('needs_input');
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
      } else {
        if (timing !== 'two published summaries')
          f.comments.push({ id: 456, body: 'CI finding', html_url: f.task.ref.url });
        f.remote.checks = 'failing';
        if (f.store.getTask(f.task.id).state === 'queued') f.due();
        await f.engine.review(f.task.id, true);
        if (!f.store.activeJobs(f.task.id).length) await f.engine.review(f.task.id, true);
        const author = reviewer(f);
        let received = false;
        author.run.mockImplementationOnce(async (input) => {
          expect(await input.onTool('read_source_review', { publication: 1 })).toMatchObject({
            markdown: published,
          });
          received = true;
          return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Read publication' };
        });
        try {
          await author.worker.tick();
          await vi.waitFor(() => expect(received).toBe(true));
        } finally {
          await author.worker.stop();
        }
      }
      expect(f.posts).toHaveLength(1);
    } finally {
      f.close();
    }
  },
);

it.each([
  ['published', 0],
  ['published', 1],
  ['dismissed', 0],
  ['dismissed', 1],
] as const)(
  'drains saved candidates after interruption at %s header %s',
  async (state, checkpoint) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      const task = f.store.getTask(f.task.id);
      const intent = task.draftStart!;
      const ref = prRef(task);
      const older = {
        id: '123',
        authorId: '12',
        marker: intent.marker,
        revision: intent.revision,
        observedState: 'published',
        observedBody: 'Earlier published summary',
      };
      const latest = { ...older, observedState: state, observedBody: 'Latest owner summary' };
      const prefix =
        'review.candidates:' + JSON.stringify([intent.marker, ref, '12', intent.revision.head]);
      const key =
        'review.header:review.observation:' +
        JSON.stringify([
          task.id,
          ref.provider,
          ref.host,
          ref.repo,
          ref.number,
          older.id,
          older.marker,
          older.authorId,
          older.revision.head,
          older.revision.base,
          older.revision.start,
          older.revision.revisionId,
        ]);
      f.store.setSetting(prefix + ':123', [older, latest]);
      f.store.setSetting('review.discovery:' + older.marker, checkpoint ? latest : older);
      f.store.setSetting(key, {
        publishedBody:
          checkpoint && state === 'published' ? latest.observedBody : older.observedBody,
        supersededPublished:
          checkpoint && state === 'published'
            ? [createHash('sha256').update(older.observedBody).digest('hex')]
            : [],
      });
      f.reviews[0].state = 'COMMENTED';
      f.reviews[0].body = older.observedBody;
      f.comments.push({ id: 456, body: 'CI finding', html_url: f.task.ref.url });
      f.remote.checks = 'failing';
      f.restart();
      f.due();
      await f.engine.review(task.id, true);
      if (f.store.getTask(task.id).state === 'needs_input') await f.engine.review(task.id, true);
      expect(f.store.activeJobs(task.id)).toHaveLength(0);
      const author = reviewer(f);
      try {
        await author.worker.tick();
        await author.worker.stop();
        expect(author.run).not.toHaveBeenCalled();
      } finally {
        await author.worker.stop();
      }
      f.reviews[0].state = state === 'dismissed' ? 'DISMISSED' : 'COMMENTED';
      f.reviews[0].body = latest.observedBody;
      if (f.store.getTask(task.id).state === 'queued') f.due();
      await f.engine.review(task.id, true);
      if (state === 'published') {
        if (!f.store.activeJobs(task.id).length) await f.engine.review(task.id, true);
        const next = reviewer(f);
        let consumed = false;
        next.run.mockImplementationOnce(async (input) => {
          expect(await input.onTool('read_source_review', { publication: 1 })).toMatchObject({
            markdown: latest.observedBody,
          });
          consumed = true;
          return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Read publication' };
        });
        try {
          await next.worker.tick();
          await vi.waitFor(() => {
            const saved = f.store.getTask(task.id);
            expect(
              consumed,
              JSON.stringify({
                state: saved.state,
                reason: saved.reason,
                jobs: f.store.activeJobs(task.id),
              }),
            ).toBe(true);
          });
        } finally {
          await next.worker.stop();
        }
      } else {
        expect(f.store.activeJobs(task.id)).toHaveLength(0);
        expect(f.store.getTask(task.id).reason).toContain('dismissed');
      }
      expect(f.writeAttempts).toEqual(['POST']);
    } finally {
      f.close();
    }
  },
);

it.each(['Owner **edited** the draft', '', 'legacy empty', 'legacy overwritten'])(
  'holds a draft edited before the page carrying its marker (%j)',
  async (version) => {
    const body = version.startsWith('legacy') ? '' : version;
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.options.terminalFirstPage = true;
      f.options.nextPageReview = { ...f.reviews[0], body };
      if (version.startsWith('legacy')) {
        const task = f.store.getTask(f.task.id);
        const intent = task.draftStart!;
        const ref = prRef(task);
        const blank = {
          id: '123',
          marker: intent.marker,
          authorId: '12',
          revision: intent.revision,
          observedBody: '',
        };
        const overwritten = version.endsWith('overwritten');
        f.store.setSetting('review.discovery:' + intent.marker, {
          ...blank,
          observedBody: overwritten ? f.posts[0] : '',
        });
        f.store.setSetting(
          'review.candidates:' +
            JSON.stringify([intent.marker, ref, '12', intent.revision.head]) +
            ':123',
          [blank],
        );
        f.store.setSetting(
          'review.header:review.observation:' +
            JSON.stringify([
              task.id,
              ref.provider,
              ref.host,
              ref.repo,
              ref.number,
              blank.id,
              blank.marker,
              blank.authorId,
              blank.revision.head,
              blank.revision.base,
              blank.revision.start,
              blank.revision.revisionId,
            ]),
          {
            draftBody: overwritten ? f.posts[0] : '',
            superseded: [
              createHash('sha256')
                .update(overwritten ? '' : f.posts[0])
                .digest('hex'),
            ],
          },
        );
        f.restart();
      }
      f.due();
      await f.engine.review(f.task.id);
      f.restart();
      const next = reviewer(f);
      try {
        await next.worker.tick();
        expect(next.run).not.toHaveBeenCalled();
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
      } finally {
        await next.worker.stop();
      }
      expect(f.posts).toHaveLength(1);
    } finally {
      f.close();
    }
  },
);

it.each(['COMMENTED', 'DISMISSED', 'edited', 'unchanged'] as const)(
  'preserves a matching review from the first search page across a later failure (%s)',
  async (state) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.options.failNextReviewPage = true;
      if (state === 'COMMENTED' || state === 'DISMISSED') f.reviews[0].state = state;
      if (state === 'edited')
        f.reviews[0].body =
          'Owner **condition**\n\n' + tag(f.store.getTask(f.task.id).draftStart!.marker);
      f.due();
      await f.engine.review(f.task.id);
      f.restart();
      f.options.failNextReviewPage = false;
      f.reviews[0].state = 'PENDING';
      f.reviews[0].body = f.posts[0];
      f.due();
      await f.engine.review(f.task.id);
      const next = reviewer(f);
      try {
        await next.worker.tick();
        if (state === 'unchanged')
          await vi.waitFor(() => expect(next.run).toHaveBeenCalledTimes(1));
        else expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await next.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  { status: 502, moves: true, draft: false },
  { status: 502, moves: false, draft: false },
  { status: 200, moves: true, draft: true },
  { status: 200, moves: false, draft: true },
])(
  'pins a confirmed extra round while recovering its GitHub draft %j',
  async ({ status, moves, draft }) => {
    const f = await reviewFixture();
    try {
      f.remote.draft = draft;
      f.store.saveTask({
        ...f.store.getTask(f.task.id),
        pr: { ...f.remote },
        round: 1,
        reviewRoundLimit: 1,
      });
      await f.engine.review(f.task.id);
      const paused = f.store.getTask(f.task.id);
      expect(paused.state).toBe('paused');
      f.store.saveTask({ ...paused, reviewRoundLimit: 2 });
      await f.engine.action(f.task.id, 'resume');

      f.options.firstPostStatus = status;
      f.options.hidden = status === 502;
      await f.engine.review(f.task.id);
      expect(f.posts).toHaveLength(1);
      f.restart();
      if (moves) {
        f.remote.base = 'c'.repeat(40);
        f.remote.start = f.remote.base;
      }
      f.options.hidden = false;
      f.due();
      if (status === 502) await f.engine.review(f.task.id);
      const worker = reviewer(f);
      try {
        await worker.worker.tick();
        if (moves) {
          await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
          expect(worker.run).not.toHaveBeenCalled();
          expect(f.store.getTask(f.task.id)).toMatchObject({
            round: 1,
            review: { id: '123' },
            snapshot: { body: f.reviews[0].body },
          });
          expect(f.writeAttempts).toEqual(['POST']);
        } else {
          await vi.waitFor(() => expect(worker.run).toHaveBeenCalledOnce());
          expect(worker.run.mock.calls[0][0].task.review?.id).toBe('123');
        }
        expect(f.posts).toHaveLength(1);
      } finally {
        await worker.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['before confirmation', false],
  ['before confirmation', true],
  ['before confirmation', true, 'comments'],
  ['before successor', true],
  ['hidden successor', true],
  ['bound successor', true],
  ['bound successor', true, 'review'],
  ['bound successor', true, 'comments'],
  ['bound successor', true, undefined, true],
] as const)(
  'retains the publications across a review round confirmation (%s, moves %s, missing %s, new target %s)',
  async (boundary, moves, missing?, newTarget?) => {
    const f = await reviewFixture();
    try {
      f.store.saveTask({ ...f.store.getTask(f.task.id), reviewRoundLimit: 1 });
      await holdEarlyPublication(f);
      await f.engine.review(f.task.id, true);
      expect(f.store.getTask(f.task.id).state).toBe('paused');
      f.store.saveTask({ ...f.store.getTask(f.task.id), reviewRoundLimit: 2 });
      const advance = () => {
        f.remote.base = f.remote.start = 'c'.repeat(40);
        if (newTarget) f.remote.targetBranch = 'another-target';
      };
      vi.mocked(f.github.targetAdvanced).mockImplementation(
        async (_ref, from, to) => from === 'b'.repeat(40) && to === 'c'.repeat(40),
      );
      if (moves && boundary === 'before confirmation') {
        advance();
        f.options.missing = missing;
        await expect(f.engine.action(f.task.id, 'resume')).rejects.toMatchObject({
          code: 'stale_task',
        });
        f.restart();
        if (missing) {
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: 'paused',
            review: { id: '123' },
            snapshot: { status: 'published', comments: [{ id: '456' }] },
          });
          f.options.missing = undefined;
          await expect(f.engine.action(f.task.id, 'resume')).rejects.toMatchObject({
            code: 'stale_task',
          });
          f.restart();
        }
      }
      await f.engine.action(f.task.id, 'resume');
      const successor = boundary === 'hidden successor' || boundary === 'bound successor';
      if (successor) {
        f.options.hidden = boundary === 'hidden successor';
        if (boundary === 'hidden successor') f.options.secondPostStatus = 502;
        await f.engine.review(f.task.id, true);
        f.options.secondPostStatus = 200;
        expect(f.posts).toHaveLength(2);
        f.reviews[1].state = 'COMMENTED';
        f.secondComments.push({ id: 700, body: 'Second **note**', html_url: f.task.ref.url });
      }
      if (moves && boundary !== 'before confirmation') {
        advance();
        f.options.hidden = false;
        f.restart();
        if (boundary === 'bound successor') {
          if (missing) {
            const read = f.github.getReview.bind(f.github);
            vi.spyOn(f.github, 'getReview').mockImplementationOnce(async (...args) => {
              const snapshot = await read(...args);
              f.options.missing = missing;
              return snapshot;
            });
          }
          const { worker, run } = reviewer(f);
          try {
            await worker.tick();
            await vi.waitFor(() =>
              expect(f.store.getTask(f.task.id).state).toBe(
                missing || newTarget ? 'needs_input' : 'paused',
              ),
            );
            expect(run).not.toHaveBeenCalled();
          } finally {
            await worker.stop();
          }
        } else {
          if (successor) f.due();
          await f.engine.review(f.task.id, true);
        }
        f.restart();
        if (missing || newTarget) {
          expect(f.store.getTask(f.task.id)).toMatchObject({
            review: { id: '124' },
            snapshot: { status: 'published', comments: [{ id: '700' }] },
          });
          if (newTarget) {
            await f.engine.review(f.task.id, true);
            expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
            expect(f.writeAttempts).toEqual(['POST', 'POST']);
            return;
          }
          f.options.missing = undefined;
          await f.engine.action(f.task.id, 'resume');
          f.restart();
        }
        expect(f.store.getTask(f.task.id).state).toBe('paused');
        if (successor)
          f.store.saveTask({ ...f.store.getTask(f.task.id), reviewRoundLimit: undefined });
        await f.engine.action(f.task.id, 'resume');
      }
      await f.engine.review(f.task.id, true);
      const { worker, run } = reviewer(f);
      const requiredId = successor ? '700' : '456';
      run.mockImplementationOnce(async (input) => {
        expect(
          await input.onTool('read_source_review', { publication: 1, commentId: '456' }),
        ).toMatchObject({ markdown: '**Original finding**' });
        if (successor)
          expect(
            await input.onTool('read_source_review', { publication: 2, commentId: '700' }),
          ).toMatchObject({ markdown: 'Second **note**' });
        return {
          status: 'completed',
          checkedHead: f.remote.head,
          summary: 'Checked the available sources',
          verifiedCommentIds: successor ? ['456'] : [],
        };
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
        expect(run).toHaveBeenCalledOnce();
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'needs_input',
          reason: expect.stringContaining('has not verified all previously published findings'),
          review: { id: successor ? '125' : '124' },
        });
        expect(run.mock.calls[0][0].prompt).toContain(requiredId);
        expect(f.writeAttempts).toEqual(successor ? ['POST', 'POST', 'POST'] : ['POST', 'POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it('recovers the original paginated draft after restart and starts exactly one reviewer', async () => {
  const f = await reviewFixture();
  try {
    await f.engine.review(f.task.id);
    const original = f.store.getTask(f.task.id).draftStart!;
    expect(original.owner).toBe('12');
    f.due();
    f.options.readFailure = true;
    await f.engine.review(f.task.id);
    f.options.readFailure = false;
    f.restart();
    for (let i = 0; i < 3; i++) {
      f.due();
      await f.engine.review(f.task.id);
      expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
      expect(f.posts).toHaveLength(1);
    }
    await f.engine.action(f.task.id, 'pause');
    await expect(f.engine.review(f.task.id)).rejects.toMatchObject({ code: 'task_paused' });
    await f.engine.action(f.task.id, 'resume');
    f.options.hidden = false;
    f.options.pageTwo = true;
    f.due();
    await Promise.allSettled([f.engine.review(f.task.id), f.engine.review(f.task.id)]);
    expect(f.store.getTask(f.task.id)).toMatchObject({
      state: 'reviewing',
      review: { id: '123', marker: original.marker },
    });
    expect(f.store.activeJobs(f.task.id)).toHaveLength(1);
    const claimed = f.store.claim();
    expect(claimed?.status).toBe('running');
    f.restart();
    expect(f.store.activeJobs(f.task.id)).toMatchObject([{ id: claimed!.id, status: 'queued' }]);
    const { worker, run } = reviewer(f);
    try {
      await worker.tick();
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
      await worker.tick();
      expect(run).toHaveBeenCalledTimes(1);
      expect(f.posts).toHaveLength(1);
    } finally {
      await worker.stop();
    }
  } finally {
    f.close();
  }
});

it('retries a confirmed refusal after checking the account and the PR again', async () => {
  const f = await reviewFixture();
  try {
    f.options.firstPostStatus = 422;
    f.options.firstPostAccepted = false;
    await expect(f.engine.review(f.task.id)).rejects.toMatchObject({ code: 'provider_422' });
    f.restart();
    await f.engine.action(f.task.id, 'resume');
    await f.engine.review(f.task.id);
    expect(f.posts).toHaveLength(2);
    expect(new Set(f.posts).size).toBe(1);
    expect(f.store.getTask(f.task.id).review?.id).toBe('123');
  } finally {
    f.close();
  }
});

it('keeps a merge read before resending a refused creation across restart', async () => {
  const f = await reviewFixture();
  try {
    f.options.firstPostStatus = 422;
    f.options.firstPostAccepted = false;
    await expect(f.engine.review(f.task.id)).rejects.toMatchObject({ code: 'provider_422' });
    await f.engine.action(f.task.id, 'resume');
    const pr = vi.mocked(f.github.getPR);
    pr.mockResolvedValueOnce({ ...f.remote });
    pr.mockResolvedValueOnce({
      ...f.remote,
      state: 'merged',
      base: 'c'.repeat(40),
      start: 'c'.repeat(40),
      mergeCommit: 'f'.repeat(40),
    });
    await f.engine.review(f.task.id);
    f.restart();
    f.due();
    const { worker, run } = reviewer(f);
    try {
      await worker.tick();
      expect(run).not.toHaveBeenCalled();
      expect(f.posts).toHaveLength(1);
      expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
    } finally {
      await worker.stop();
    }
  } finally {
    f.close();
  }
});

it('refuses to attribute an old unknown-account operation to the current login', async () => {
  const f = await reviewFixture();
  try {
    const task = f.task;
    task.round = 16;
    task.state = 'needs_input';
    task.reason = 'AppError: POST /repos/test/repo/pulls/38/reviews: HTTP 502 Server Error';
    f.store.saveTask(task);
    const marker = `daddyloop:${task.id}:${task.generation}:17`;
    f.store.db
      .prepare('INSERT INTO operations VALUES (?,?,?,?,NULL)')
      .run(
        marker,
        task.id,
        'pending',
        createHash('sha256').update(JSON.stringify(task.revision)).digest('hex'),
      );
    f.restart();
    expect(f.store.getTask(task.id).draftStart?.marker).toBe(marker);
    await expect(f.engine.review(task.id)).rejects.toMatchObject({ code: 'draft_owner_unknown' });
    expect(f.posts).toHaveLength(0);
  } finally {
    f.close();
  }
});

it('preserves a hidden draft across an account switch and a PR head change', async () => {
  const f = await reviewFixture();
  try {
    await f.engine.review(f.task.id);
    f.due();
    f.options.owner = 23;
    await expect(f.engine.review(f.task.id)).rejects.toMatchObject({ code: 'draft_owner_changed' });
    expect(f.store.getTask(f.task.id).draftStart?.owner).toBe('12');
    f.options.owner = 12;
    f.remote.head = 'e'.repeat(40);
    await f.engine.action(f.task.id, 'resume');
    await f.engine.review(f.task.id);
    expect(f.store.getTask(f.task.id).draftStart?.owner).toBe('12');
    f.options.hidden = false;
    f.due();
    await f.engine.review(f.task.id);
    expect(f.store.getTask(f.task.id)).toMatchObject({
      state: 'needs_input',
      review: { id: '123' },
    });
    expect(f.posts).toHaveLength(1);
    expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
  } finally {
    f.close();
  }
});

it('carries the original draft to a confirmed advance of the same target branch', async () => {
  const f = await reviewFixture();
  try {
    await f.engine.review(f.task.id);
    f.options.hidden = false;
    f.due();
    f.remote.base = 'e'.repeat(40);
    f.remote.start = f.remote.base;
    await f.engine.review(f.task.id);
    expect(f.posts).toHaveLength(1);
    expect(f.store.getTask(f.task.id)).toMatchObject({
      state: 'reviewing',
      review: { id: '123', revision: { base: f.remote.base } },
    });
    expect(f.store.activeJobs(f.task.id)).toHaveLength(1);
  } finally {
    f.close();
  }
});

it.each([
  ['edited', 'workspace'],
  ['published', 'workspace'],
  ['retargeted', 'workspace'],
  ['commented', 'workspace'],
  ['edited', 'PR read'],
  ['published', 'PR read'],
  ['unchanged', 'PR read'],
] as const)(
  'checks a draft that was %s at the %s before reviewer launch',
  async (change, timing) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const { worker, prepare, run } = reviewer(f);
      const mutate = () => {
        if (change === 'published') f.reviews[0].state = 'COMMENTED';
        if (change === 'edited') f.reviews[0].body = '**Human Markdown**\n\n' + f.reviews[0].body;
        if (change === 'retargeted') f.remote.targetBranch = 'release';
        if (change === 'commented')
          f.comments.push({
            id: 456,
            body: '**Human comment**\nwith Markdown',
            html_url: f.task.ref.url,
          });
      };
      if (timing === 'workspace') {
        prepare.mockImplementation(async () => {
          mutate();
          return '/tmp';
        });
      } else {
        const getPR = vi.mocked(f.github.getPR).getMockImplementation()!;
        vi.mocked(f.github.getPR).mockImplementationOnce(async (...args) => {
          mutate();
          return getPR(...args);
        });
      }
      try {
        await worker.tick();
        if (change === 'unchanged') {
          await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
          expect(run.mock.calls[0][0].task.review?.id).toBe('123');
          expect(f.writeAttempts).toEqual(['POST']);
          return;
        }
        await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
        expect(run).not.toHaveBeenCalled();
        expect(f.posts).toHaveLength(1);
        expect(f.store.getTask(f.task.id)).toMatchObject({
          review: { id: '123' },
          snapshot: { body: f.reviews[0].body },
          reviewFinished: false,
        });
        if (change === 'commented')
          expect(f.store.getTask(f.task.id).snapshot?.comments).toMatchObject([
            { id: '456', body: f.comments[0].body },
          ]);
        expect(f.writeAttempts).toEqual(['POST']);
        expect(f.store.getTask(f.task.id).feedback).toBeUndefined();
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it('remembers the observed review ID through a failed direct read and a removed marker', async () => {
  const f = await reviewFixture();
  try {
    await f.engine.review(f.task.id);
    f.options.hidden = false;
    f.options.directReadFailure = true;
    f.due();
    await f.engine.review(f.task.id);
    f.restart();
    f.options.hidden = true;
    f.options.directReadFailure = false;
    f.reviews[0].body = '**Updated by the account holder**';
    f.due();
    await f.engine.review(f.task.id);
    expect(f.store.getTask(f.task.id)).toMatchObject({
      state: 'needs_input',
      review: { id: '123' },
      snapshot: { body: f.reviews[0].body },
    });
    expect(f.writeAttempts).toEqual(['POST']);
  } finally {
    f.close();
  }
});

it('finds a submitted review after several empty reads without accepting it as completed', async () => {
  const f = await reviewFixture();
  try {
    await f.engine.review(f.task.id);
    for (let i = 0; i < 2; i++) {
      f.due();
      await f.engine.review(f.task.id);
    }
    f.reviews[0].state = 'COMMENTED';
    f.comments.push({ id: 456, body: '**Original comment**', html_url: f.task.ref.url });
    f.options.hidden = false;
    f.due();
    await f.engine.review(f.task.id);
    await f.engine.reconcile(f.task.id);
    expect(f.store.getTask(f.task.id)).toMatchObject({
      state: 'needs_input',
      review: { id: '123' },
      snapshot: { status: 'published', comments: [{ id: '456', body: f.comments[0].body }] },
      reviewFinished: false,
    });
    expect(f.store.getTask(f.task.id).feedback).toBeUndefined();
    expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
    expect(f.writeAttempts).toEqual(['POST']);
  } finally {
    f.close();
  }
});

it('repins the unstarted reviewer after the target advances while preparing its workspace', async () => {
  const f = await reviewFixture();
  try {
    await f.engine.review(f.task.id);
    f.options.hidden = false;
    f.due();
    await f.engine.review(f.task.id);
    const { worker, prepare, run } = reviewer(f);
    prepare.mockImplementationOnce(async () => {
      f.remote.base = 'e'.repeat(40);
      f.remote.start = f.remote.base;
      return '/tmp';
    });
    try {
      await worker.tick();
      await vi.waitFor(() =>
        expect(f.store.activeJobs(f.task.id)).toMatchObject([{ status: 'queued' }]),
      );
      expect(run).not.toHaveBeenCalled();
      await worker.tick();
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      expect(f.store.getTask(f.task.id).review).toMatchObject({
        id: '123',
        revision: { base: f.remote.base },
      });
      expect(f.writeAttempts).toEqual(['POST']);
    } finally {
      await worker.stop();
    }
  } finally {
    f.close();
  }
});

it.each([
  ['ordinary', 'current'],
  ['ordinary', 'held by review recovery'],
  ['ordinary', 'redirected before claim'],
  ['ordinary', 'redirected during preparation'],
  ['ordinary', 'author changed'],
  ['conflict', 'current'],
  ['conflict', 'current unchanged'],
  ['conflict', 'advanced'],
  ['conflict', 'advanced unchanged'],
  ['conflict', 'rewritten'],
  ['conflict', 'legacy'],
  ['conflict', 'legacy edited'],
  ['conflict', 'ambiguous publication'],
  ['conflict', 'redirected during preparation'],
] as const)('checks published feedback before an %s fix (%s)', async (kind, scenario) => {
  const f = await reviewFixture();
  try {
    if (kind === 'conflict') f.enableAutoMerge();
    await f.engine.review(f.task.id);
    f.options.hidden = false;
    f.due();
    await f.engine.review(f.task.id);
    const task = f.store.getTask(f.task.id);
    f.store.cancelJobs(task.id);
    delete task.reviewAdmission;
    task.reviewFinished = true;
    f.reviews[0].state = 'COMMENTED';
    if (scenario === 'legacy edited')
      f.reviews[0].html_url = f.task.ref.url + '#pullrequestreview-123';
    f.comments.push({ id: 456, body: 'Old comment', html_url: f.task.ref.url });
    task.snapshot = task.feedback = await f.github.getReview(prRef(task), task.review!);
    task.reviewedDraft = { ...task.snapshot, status: 'draft' };
    const originalId = task.review!.id;
    const originalRevision = task.revision!;
    if (kind === 'conflict') {
      task.state = 'awaiting_publication';
      f.store.saveTask(task);
      f.remote.mergeConflict = true;
      if (scenario.startsWith('advanced') || scenario === 'rewritten') {
        f.remote.base = f.remote.start = 'e'.repeat(40);
        vi.mocked(f.github.targetAdvanced).mockResolvedValue(scenario.startsWith('advanced'));
      }
      await f.engine.reconcile(task.id);
      expect(f.store.getTask(task.id).conflictFeedbackReview?.id).toBe(originalId);
      if (
        scenario === 'legacy' ||
        scenario === 'legacy edited' ||
        scenario === 'ambiguous publication'
      ) {
        const current = f.store.getTask(task.id);
        delete current.conflictFeedbackReview;
        delete current.conflictFeedback;
        if (scenario === 'legacy edited') {
          f.comments[0].body = 'Edited before the upgrade';
          current.feedback = await f.github.getReview(prRef(task), task.review!);
          f.reviews.push({
            ...f.reviews[0],
            id: 100,
            html_url: f.task.ref.url + '#pullrequestreview-100',
          });
          f.store.event(task.id, 'review.findings_published', {
            reviewId: '100',
            revision: originalRevision,
            comments: 1,
          });
        }
        f.store.saveTask(current);
        f.store.event(task.id, 'review.published', {
          reviewId: originalId,
          snapshot: task.snapshot,
        });
        if (scenario === 'ambiguous publication') {
          // Model a legacy copy without the publication tied to its merge preparation.
          f.store.db
            .prepare(
              "DELETE FROM events WHERE task_id=? AND type='review.published' AND id < (SELECT max(id) FROM events WHERE task_id=? AND type='revision.changed')",
            )
            .run(task.id, task.id);
          f.store.event(task.id, 'review.published', { reviewId: '124', snapshot: task.snapshot });
        }
        f.restart();
      }
    } else {
      task.state = 'fixing';
      f.store.saveTask(task);
      f.store.enqueue(task, 'author', 'fix', 'Address published feedback');
    }

    const { worker, prepare, prepareConflict, run } = reviewer(f);
    const admission = vi.spyOn(f.engine, 'admitReviewWork');
    if (scenario === 'held by review recovery') admission.mockResolvedValueOnce(false);
    if (scenario === 'redirected before claim') f.remote.targetBranch = 'release';
    const duringPreparation = () => {
      if (!scenario.endsWith('unchanged'))
        f.comments[0].body = '**Current comment**\nPreserve this Markdown';
      if (scenario === 'redirected during preparation') f.remote.targetBranch = 'release';
      if (scenario === 'author changed') f.reviews[0].user.id = 99;
    };
    if (kind === 'conflict')
      prepareConflict.mockImplementation(async () => {
        duringPreparation();
      });
    else
      prepare.mockImplementation(async () => {
        duringPreparation();
        return '/tmp';
      });
    try {
      await worker.tick();
      await vi.waitFor(() => expect(f.store.activeJobs(task.id)).toHaveLength(0));
      if (
        kind === 'ordinary' &&
        (scenario === 'current' || scenario === 'held by review recovery')
      ) {
        expect(admission).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ kind: 'fix' }),
          expect.objectContaining({
            comments: [expect.objectContaining({ id: '456', body: f.comments[0].body })],
          }),
          expect.objectContaining({ head: f.remote.head, targetBranch: f.remote.targetBranch }),
        );
      } else expect(admission).not.toHaveBeenCalled();
      if (scenario.startsWith('advanced') || scenario === 'rewritten')
        expect(f.github.targetAdvanced).toHaveBeenCalledWith(
          prRef(task),
          originalRevision.base,
          f.remote.base,
        );
      if ((kind === 'ordinary' && scenario === 'current') || scenario.endsWith('unchanged')) {
        expect(run).toHaveBeenCalledTimes(1);
        expect(run.mock.calls[0][0].task.feedback?.comments).toMatchObject([
          { id: '456', body: f.comments[0].body },
        ]);
      } else if (
        kind === 'conflict' &&
        ['current', 'advanced', 'legacy', 'legacy edited'].includes(scenario)
      ) {
        expect(run).not.toHaveBeenCalled();
        expect(f.store.getTask(task.id)).toMatchObject({
          state: 'queued',
          feedbackRecheckReview: { id: originalId, revision: originalRevision },
          feedback: { comments: [{ id: '456', body: f.comments[0].body }] },
        });
        expect(f.writeAttempts).toEqual(['POST']);
      } else if (scenario === 'held by review recovery') {
        expect(run).not.toHaveBeenCalled();
        expect(f.store.jobs(task.id).at(-1)).toMatchObject({ kind: 'fix', status: 'cancelled' });
      } else {
        expect(run).not.toHaveBeenCalled();
        expect(f.store.getTask(task.id)).toMatchObject({
          state: 'needs_input',
          feedback: { comments: [{ id: '456', body: 'Old comment' }] },
        });
        if (scenario === 'ambiguous publication' || scenario === 'rewritten')
          expect(f.store.getTask(task.id).reason).toContain('Findings awaiting verification: 456');
      }
    } finally {
      await worker.stop();
    }
  } finally {
    f.close();
  }
});

it.each(['gitlab', 'arcadia'] as const)(
  'releases current verified notes from %s to a fix worker',
  async (kind) => {
    const f = await reviewFixture();
    try {
      const task = f.store.getTask(f.task.id);
      task.ref.provider = kind;
      task.state = 'fixing';
      task.reviewFinished = true;
      task.review = {
        id: '5',
        nodeId: '9',
        marker: 'test',
        authorId: '7',
        revision: task.revision!,
      };
      let body = 'Old comment';
      const gitlab = new GitLabProvider('gitlab.com', 'fake', async (url) =>
        Response.json(
          String(url).includes('draft_notes')
            ? []
            : [
                { id: 5, body: tag('test'), author: { id: 7 } },
                { id: 6, body: body + '\n' + tag('test:comment:note'), author: { id: 7 } },
              ],
        ),
      );
      const bridge = new ArcBridge();
      vi.spyOn(bridge, 'api').mockImplementation(async (args) =>
        args[0] === 'pr'
          ? [
              { id: 5, content: tag('test'), author: { name: '7' } },
              { id: 6, content: body + '\n' + tag('test:comment:note'), author: { name: '7' } },
            ]
          : [],
      );
      const provider = kind === 'gitlab' ? gitlab : new ArcadiaProvider(bridge);
      vi.spyOn(provider, 'getPR').mockResolvedValue(f.remote);
      task.snapshot = task.feedback = await provider.getReview(prRef(task), task.review);
      expect(task.feedback.authorId).toBe('7');
      f.store.saveTask(task);
      f.store.enqueue(task, 'author', 'fix', 'Address published feedback');
      const { worker, prepare, run } = reviewer(f, new Engine(f.store, () => provider));
      prepare.mockImplementation(async () => {
        body = 'Current **Markdown**';
        return '/tmp';
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(f.store.activeJobs(task.id)).toHaveLength(0));
        expect(run).toHaveBeenCalledTimes(1);
        expect(run.mock.calls[0][0].task.feedback?.comments[0].body).toBe(
          body + '\n' + tag('test:comment:note'),
        );
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['review', 'comments'] as const)(
  'rechecks the known draft after a transient 404 on %s at admission',
  async (missing) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const { worker, run } = reviewer(f);
      try {
        const [original] = f.store.activeJobs(f.task.id);
        f.options.missing = missing;
        await worker.tick();
        const [deferred] = await vi.waitFor(() => {
          const jobs = f.store.activeJobs(f.task.id);
          expect(jobs).toMatchObject([
            { id: original.id, status: 'queued', notBefore: expect.any(String) },
          ]);
          return jobs;
        });
        expect(run).not.toHaveBeenCalled();
        expect(f.store.getTask(f.task.id).review?.id).toBe('123');
        f.options.missing = undefined;
        f.store.saveJob({ ...deferred, notBefore: undefined });
        await worker.tick();
        await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
        expect(run).toHaveBeenCalledTimes(1);
        expect(f.posts).toHaveLength(1);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  'open',
  'conflict',
  'merged',
  'merged verified',
  'redirected retry',
  'redirected verify',
  'changed during verification',
] as const)('checks the original publication on explicit retry (%s)', async (scenario) => {
  const f = await reviewFixture();
  try {
    if (scenario === 'conflict') f.enableAutoMerge();
    await f.engine.review(f.task.id);
    f.options.hidden = false;
    f.reviews[0].state = 'COMMENTED';
    f.reviews[0].body = 'Owner published this Markdown\n' + f.reviews[0].body;
    const original = { ...f.reviews[0] };
    f.due();
    await f.engine.review(f.task.id);
    const held = await f.engine.reconcile(f.task.id);
    expect(held).toMatchObject({
      state: 'needs_input',
      reviewFinished: false,
      review: { id: '123' },
    });
    expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
    if (scenario === 'conflict') f.remote.mergeConflict = true;
    else if (scenario !== 'open') {
      f.remote.state = 'merged';
      f.remote.mergeCommit = 'f'.repeat(40);
    }
    if (scenario === 'redirected retry' || scenario === 'redirected verify') {
      f.remote.targetBranch = 'release';
      const result =
        scenario === 'redirected retry'
          ? f.engine.review(f.task.id, true)
          : f.engine.action(f.task.id, 'verify-merge');
      await expect(result).rejects.toMatchObject({ code: 'draft_changed' });
      expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
      expect(f.store.getTask(f.task.id)).toMatchObject({
        state: 'needs_input',
        reviewAdmission: '123',
        review: { id: '123' },
      });
      expect(f.posts).toHaveLength(1);
      return;
    }
    if (scenario !== 'open')
      f.comments.push({ id: 456, body: '**Added after the hold**', html_url: f.task.ref.url });
    const retried = await f.engine.review(f.task.id, true);
    expect(f.reviews[0]).toEqual(original);
    if (scenario === 'open') {
      expect(retried).toMatchObject({
        state: 'reviewing',
        round: held.round + 1,
        review: { id: '124' },
      });
      expect(f.store.setting('review.archive:' + f.task.id + ':123')).toMatchObject({
        body: original.body,
      });
    } else if (scenario === 'conflict') {
      expect(retried).toMatchObject({ state: 'fixing', conflictFeedbackReview: { id: '123' } });
      expect(f.store.activeJobs(f.task.id)).toMatchObject([{ kind: 'fix' }]);
      expect(f.store.setting('review.archive:' + f.task.id + ':123')).toMatchObject({
        body: original.body,
      });
    } else {
      expect(retried.state).toBe('reviewing');
      expect(f.store.activeJobs(f.task.id)).toMatchObject([{ kind: 'verify_merge' }]);
    }
    expect(f.posts).toHaveLength(scenario === 'open' ? 2 : 1);
    const { worker, run, prepare } = reviewer(f);
    if (f.remote.state === 'merged') {
      prepare.mockImplementation(async () => {
        f.comments[0].body += '\nFresh at reviewer admission';
        return '/tmp';
      });
      run.mockImplementation(async ({ task }) => {
        expect(task.snapshot?.comments).toMatchObject([{ id: '456', body: f.comments[0].body }]);
        if (scenario === 'changed during verification')
          f.comments[0].body += '\nEdited during review';
        return {
          status: 'completed',
          checkedHead: f.remote.head,
          summary: 'Checked merged result',
          verifiedCommentIds: scenario === 'merged' ? [] : ['456'],
        };
      });
    }
    try {
      await worker.tick();
      await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0][0].job.kind).toBe(
        scenario === 'open' ? 'review' : scenario === 'conflict' ? 'fix' : 'verify_merge',
      );
      if (scenario === 'conflict')
        expect(run.mock.calls[0][0].task.feedback?.comments).toMatchObject([
          { id: '456', body: f.comments[0].body },
        ]);
      if (scenario === 'merged verified') {
        const completed = f.store.getTask(f.task.id);
        expect(completed).toMatchObject({
          state: 'complete',
          verifiedMerge: { head: f.remote.head },
        });
        expect(completed.mergedReviewId).toBeUndefined();
      } else if (f.remote.state === 'merged')
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'needs_input',
          mergedReviewId: '123',
          reason: expect.stringContaining(
            scenario === 'merged'
              ? 'verified all previously published findings'
              : 'review changed during verification',
          ),
        });
      expect(f.reviews[0]).toEqual(original);
    } finally {
      await worker.stop();
    }
  } finally {
    f.close();
  }
});

it.each([
  'pause',
  'missing review',
  'missing comments',
  'draft',
  'closed and same target',
  'closed and retargeted',
] as const)('preserves the merge job and original review across %s', async (scenario) => {
  const f = await reviewFixture();
  try {
    await f.engine.review(f.task.id);
    f.options.hidden = false;
    if (scenario === 'draft') {
      f.remote.state = 'merged';
      f.remote.mergeCommit = 'f'.repeat(40);
    } else {
      f.reviews[0].state = 'COMMENTED';
      f.comments.push({ id: 456, body: '**Current comment**', html_url: f.task.ref.url });
    }
    f.due();
    await f.engine.review(f.task.id);
    const held = f.store.getTask(f.task.id);
    expect(held).toMatchObject({ state: 'needs_input', reviewAdmission: '123' });
    if (scenario.startsWith('closed')) {
      f.remote.state = 'closed';
      await expect(f.engine.review(f.task.id, true)).rejects.toMatchObject({ code: 'pr_closed' });
      expect(f.store.getTask(f.task.id)).toEqual(held);
    }
    f.remote.state = 'merged';
    f.remote.mergeCommit = 'f'.repeat(40);
    if (scenario === 'closed and retargeted') {
      f.remote.targetBranch = 'release';
      await expect(f.engine.review(f.task.id, true)).rejects.toMatchObject({
        code: 'draft_changed',
      });
      expect(f.store.getTask(f.task.id)).toEqual(held);
      expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
      expect(f.writeAttempts).toEqual(['POST']);
      return;
    }
    await f.engine.action(f.task.id, 'verify-merge');
    if (scenario === 'pause') {
      await f.engine.action(f.task.id, 'pause');
      f.restart();
      await f.engine.action(f.task.id, 'resume');
    }
    const [job] = f.store.activeJobs(f.task.id);
    expect(job.kind).toBe('verify_merge');
    const { worker, run } = reviewer(f);
    run.mockResolvedValue({
      status: 'completed',
      summary: 'Verified merged result',
      checkedHead: f.remote.head,
      verifiedCommentIds: scenario === 'draft' ? [] : ['456'],
    });
    try {
      if (scenario === 'missing review' || scenario === 'missing comments') {
        f.options.missing = scenario === 'missing review' ? 'review' : 'comments';
        await worker.tick();
        const deferred = await vi.waitFor(() => {
          const [retry] = f.store.activeJobs(f.task.id);
          expect(retry).toMatchObject({
            id: job.id,
            kind: 'verify_merge',
            status: 'queued',
            notBefore: expect.any(String),
          });
          return retry;
        });
        expect(run).not.toHaveBeenCalled();
        f.options.missing = undefined;
        f.store.saveJob({ ...deferred, notBefore: undefined });
      }
      await worker.tick();
      await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('complete'));
      expect(run).toHaveBeenCalledTimes(1);
      const observed = run.mock.calls[0][0].task;
      expect(observed.review?.id).toBe('123');
      expect(observed.snapshot?.status).toBe(scenario === 'draft' ? 'draft' : 'published');
      expect(f.reviews[0].state).toBe(scenario === 'draft' ? 'PENDING' : 'COMMENTED');
      expect(f.writeAttempts).toEqual(['POST']);
    } finally {
      await worker.stop();
    }
  } finally {
    f.close();
  }
});

it.each(['CI edit', 'plan edit', 'CI restarted', 'CI unchanged', 'CI waiver edit'] as const)(
  'keeps merge verification tied to the original evidence at completion (%s)',
  async (scenario) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.reviews[0].state = 'COMMENTED';
      f.comments.push({ id: 456, body: '**Verified text**', html_url: f.task.ref.url });
      f.due();
      await f.engine.review(f.task.id);
      const held = f.store.getTask(f.task.id);
      held.policy.requireChecks = true;
      if (scenario === 'plan edit') {
        held.kind = 'plan';
        held.policy.planApproval = 'human';
      }
      f.store.saveTask(held);
      f.remote.state = 'merged';
      f.remote.mergeCommit = 'f'.repeat(40);
      f.remote.checks =
        scenario === 'CI restarted' || scenario === 'plan edit' ? 'passing' : 'pending';
      // The plan kind only needs to be set for the result gate. The job fixture has no Git diff.
      await f.engine.review(f.task.id, true);
      const job = f.store.claim()!;
      if (scenario === 'CI restarted') {
        vi.mocked(f.github.getPR)
          .mockResolvedValueOnce({ ...f.remote, checks: 'passing' })
          .mockResolvedValueOnce({ ...f.remote, checks: 'pending' });
        f.remote.checks = 'pending';
      }
      await f.engine.completeJob(job, {
        status: 'completed',
        checkedHead: f.remote.head,
        summary: 'Verified',
        verifiedCommentIds: ['456'],
      });
      f.store.saveJob({ ...job, status: 'completed' });
      const waiting = f.store.getTask(f.task.id);
      expect(waiting).toMatchObject({
        state: scenario === 'plan edit' ? 'awaiting_plan_approval' : 'awaiting_checks',
        mergedReviewId: '123',
      });
      if (scenario === 'CI restarted') expect(waiting.pr?.checks).toBe('pending');
      if (scenario.endsWith('edit')) f.comments[0].body = '**Edited after review**';
      f.remote.checks = 'passing';
      if (scenario === 'plan edit') await f.engine.action(f.task.id, 'approve-plan');
      else if (scenario === 'CI waiver edit')
        await f.engine.action(f.task.id, 'waive-checks', 'CI deferred');
      else await f.engine.reconcile(f.task.id);
      const final = f.store.getTask(f.task.id);
      expect(final.state).toBe(scenario.endsWith('edit') ? 'needs_input' : 'complete');
      expect(final.mergedReviewId).toBe(scenario.endsWith('edit') ? '123' : undefined);
      if (scenario.endsWith('edit')) expect(final.verifiedMerge).toBeUndefined();
      expect(f.writeAttempts).toEqual(['POST']);
    } finally {
      f.close();
    }
  },
);

it('does not create a second draft when only the uncertain journal event survives', async () => {
  const f = await reviewFixture();
  try {
    await f.engine.review(f.task.id);
    const intent = f.store.getTask(f.task.id).draftStart!;
    expect(f.store.events(f.task.id)).toContainEqual(
      expect.objectContaining({
        type: 'operation.uncertain',
        data: expect.objectContaining({ operationId: intent.marker }),
      }),
    );
    f.store.db.prepare('DELETE FROM operations WHERE id=?').run(intent.marker);
    f.reviews[0].state = 'COMMENTED';
    f.comments.push({ id: 456, body: '**Original finding**', html_url: f.task.ref.url });
    f.restart();
    const { worker, run } = reviewer(f);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        f.due();
        await worker.tick();
        expect(f.store.getTask(f.task.id).draftStart?.marker).toBe(intent.marker);
        expect(f.writeAttempts).toEqual(['POST']);
      }
      f.options.hidden = false;
      f.due();
      await worker.tick();
      expect(f.store.getTask(f.task.id)).toMatchObject({
        state: 'needs_input',
        review: { id: '123', marker: intent.marker },
        snapshot: { status: 'published', comments: [{ id: '456', body: f.comments[0].body }] },
      });
      expect(run).not.toHaveBeenCalled();
      expect(f.writeAttempts).toEqual(['POST']);
    } finally {
      await worker.stop();
    }
  } finally {
    f.close();
  }
});

it.each(
  (['verify-merge', 'retry'] as const).flatMap((entry) =>
    (['/status', '/check-runs'] as const).flatMap((endpoint) =>
      (['unchanged', 'advanced', 'advanced on second fault', 'older on second fault'] as const).map(
        (history) => ({ entry, endpoint, history }),
      ),
    ),
  ),
)(
  'checks all merge bases received before CI succeeds ($entry, $endpoint, $history)',
  async ({ entry, endpoint, history }) => {
    const f = await reviewFixture();
    const { id } = f.task;
    const original = f.remote.base;
    const advanced = 'c'.repeat(40);
    const mergeCommit = 'f'.repeat(40);
    const setBase = (base: string) => Object.assign(f.remote, { base, start: base });
    const releaseRetry = () => {
      f.store.setSetting('github.read-backoff:github.com', { until: 0, delay: 15000 });
      const saved = f.store.getTask(id);
      if (saved.mergeVerificationRequest) {
        saved.mergeVerificationRequest.retryAt = 0;
        f.store.saveTask(saved);
      }
    };
    try {
      f.options.pageTwo = true;
      await holdEarlyPublication(f);
      f.enableQuota();
      vi.mocked(f.github.getPR).mockRestore();
      vi.mocked(f.github.targetAdvanced).mockImplementation(
        async (_ref, from, to) => from === original && to === advanced,
      );
      Object.assign(f.remote, { state: 'merged', mergeCommit });
      if (history === 'advanced' || history === 'older on second fault') setBase(advanced);
      f.options.failPRFollowUp = endpoint;
      const start = () =>
        entry === 'retry' ? f.engine.review(id, true) : f.engine.action(id, 'verify-merge');
      expect(await start()).toMatchObject({
        state: 'queued',
        mergeVerificationRequest: { retryAt: expect.any(Number) },
      });
      f.restart();
      if (history.endsWith('second fault')) {
        setBase(history === 'advanced on second fault' ? advanced : original);
        releaseRetry();
        expect(await start()).toMatchObject({ state: 'queued', mergeVerificationRequest: {} });
        f.restart();
      }
      f.options.failPRFollowUp = undefined;
      setBase(original);
      releaseRetry();
      const { worker, run } = reviewer(f);
      const expectedBase = history === 'unchanged' ? original : advanced;
      run.mockImplementation(async (input) => {
        expect(
          await input.onTool('read_source_review', { publication: 1, commentId: '456' }),
        ).toMatchObject({ markdown: '**Original finding**' });
        return {
          status: 'completed',
          checkedHead: f.remote.head,
          summary: 'Verified merge',
          verifiedCommentIds: ['456'],
        };
      });
      try {
        await worker.tick();
        await vi.waitFor(() =>
          expect(f.store.activeJobs(id).some((job) => job.status === 'running')).toBe(false),
        );
        if (history !== 'unchanged') {
          expect.soft(run).not.toHaveBeenCalled();
          if (!run.mock.calls.length) {
            setBase(advanced);
            releaseRetry();
            await worker.tick();
          }
        }
        await vi.waitFor(() => expect(f.store.getTask(id).state).toBe('complete'));
        expect(run).toHaveBeenCalledOnce();
        expect(run.mock.calls[0][0]).toMatchObject({
          job: { kind: 'verify_merge' },
          task: { revision: { base: expectedBase }, review: { id: '123' } },
        });
        expect(f.store.getTask(id).verifiedMerge).toMatchObject({
          base: expectedBase,
          mergeCommit,
        });
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ...(['bound', 'unbound', 'refused', 'active'] as const).flatMap((origin) =>
    (['verify', 'retry'] as const).flatMap((entry) =>
      (
        [
          'none',
          'compare',
          'status then compare',
          'compare then stale base',
          ...(origin === 'active' ? (['PR', 'check-runs', 'compare twice'] as const) : []),
        ] as const
      ).map((failure) => ({
        origin,
        entry,
        failure,
      })),
    ),
  ),
  ...(['publication', 'merge', 'merge same base'] as const).flatMap((origin) =>
    (['verify', 'retry'] as const).flatMap((entry) =>
      (origin === 'merge same base'
        ? (['none', 'status'] as const)
        : (['none', 'PR', 'status', 'compare'] as const)
      ).map((failure) => ({ origin, entry, failure })),
    ),
  ),
  ...(['verify', 'retry'] as const).map((entry) => ({
    origin: 'question' as const,
    entry,
    failure: 'compare' as const,
  })),
  ...(['bound', 'unbound'] as const).flatMap((origin) =>
    (['none', 'status'] as const).map((failure) => ({
      origin,
      entry: 'retry' as const,
      failure,
      mergeDuringLookup: true,
    })),
  ),
])(
  'delivers the merge request after a comparison failure ($origin, $entry, $failure, late=$mergeDuringLookup)',
  async (scenario) => {
    const { origin, entry, failure } = scenario;
    const f = await reviewFixture();
    const { id } = f.task;
    const base = f.remote.base;
    const advanced = origin === 'merge same base' ? base : 'c'.repeat(40);
    const clean = origin === 'merge' || origin === 'merge same base';
    const clarification = entry === 'retry' ? 'Keep my note' : undefined;
    try {
      f.options.pageTwo = true;
      if (origin === 'bound') await holdEarlyPublication(f);
      else if (origin === 'active' || origin === 'question' || origin === 'publication' || clean) {
        await f.engine.review(id);
        f.restart();
        f.options.hidden = false;
        f.due();
        await f.engine.review(id);
        const first = reviewer(f);
        const publishOriginal = () => {
          f.reviews[0].state = 'COMMENTED';
          f.comments.push({ id: 456, body: '**Original finding**', html_url: f.task.ref.url });
        };
        first.run.mockImplementation(async (input) => {
          await input.onTool('read_review', {});
          if (origin === 'question')
            return {
              status: 'incomplete',
              checkedHead: f.remote.head,
              summary: 'Waiting for the owner',
              question: 'Does this need a further check?',
            };
          if (origin === 'active') publishOriginal();
          return { status: 'completed', checkedHead: f.remote.head, summary: 'Reviewed' };
        });
        try {
          await first.worker.tick();
          await vi.waitFor(() =>
            expect(f.store.getTask(id).state).toBe(
              origin === 'publication' || clean ? 'awaiting_publication' : 'needs_input',
            ),
          );
          expect(first.run).toHaveBeenCalledOnce();
          expect(f.store.getTask(id).reviewAdmission).toBeUndefined();
          expect(f.store.getTask(id).review?.id).toBe('123');
          if (origin === 'question') {
            expect(f.store.getTask(id).inputRequest?.runId).toBe(first.run.mock.calls[0][0].job.id);
            publishOriginal();
          }
        } finally {
          await first.worker.stop();
        }
        if (origin === 'publication') publishOriginal();
        if (clean) {
          f.enableAutoMerge();
          f.remote.mergeable = true;
          await f.engine.publish(id);
          expect(f.store.getTask(id).state).toBe('awaiting_merge');
          Object.assign(f.remote, {
            state: 'merged',
            mergeCommit: 'f'.repeat(40),
            checks: 'pending',
          });
          await f.engine.reconcile(id);
          expect(f.store.getTask(id)).toMatchObject({
            state: 'awaiting_merge',
            pr: { state: 'merged' },
          });
          f.remote.checks = 'passing';
        }
      } else if (origin === 'refused') {
        f.options.firstPostStatus = 422;
        f.options.firstPostAccepted = false;
        await expect(f.engine.review(id)).rejects.toMatchObject({ code: 'provider_422' });
      } else {
        await f.engine.review(id);
        f.options.hidden = false;
        f.reviews[0].state = 'COMMENTED';
        f.comments.push({ id: 456, body: '**Original finding**', html_url: f.task.ref.url });
      }
      f.restart();
      f.enableQuota();
      vi.mocked(f.github.getPR).mockRestore();
      vi.mocked(f.github.targetAdvanced).mockRestore();
      f.options.comparisonBase = base;
      if ('mergeDuringLookup' in scenario) {
        if (origin === 'unbound') f.due();
        // Only the first PR read sees the open branch. Lookup of review 123
        // overlaps the merge, so its follow-up read sees the merged revision.
        vi.spyOn(f.github, 'getPR').mockResolvedValueOnce({ ...f.remote });
      }
      Object.assign(f.remote, {
        state: 'merged',
        mergeCommit: 'f'.repeat(40),
        base: advanced,
        start: advanced,
      });
      const failureEndpoint = {
        none: undefined,
        compare: '/compare/',
        'status then compare': '/status',
        status: '/status',
        'compare then stale base': '/compare/',
        'compare twice': '/compare/',
        PR: '/pulls/38',
        'check-runs': '/check-runs',
      };
      f.options.failPRFollowUp = failureEndpoint[failure];
      const ask = () => {
        if (entry === 'verify') return f.engine.action(id, 'verify-merge');
        f.enableAutoMerge();
        const group = f.store.getGroup('auto-merge');
        f.store.saveGroup({ ...group, orchestrated: true, daddyState: 'active' });
        f.store.setSetting('autoMerge.session:' + group.id, false);
        const local = reviewer(f);
        const daddy = new Daddy(
          f.engine,
          new WorkspaceRegistry(f.store, ['/tmp']),
          new TicketWorkflow(f.engine, local.workspaces),
          local.worker,
          { runSession: vi.fn() },
          () => local.resources,
          catalogue,
        );
        return daddy.call(
          {
            id: 'coordinator',
            groupId: group.id,
            generation: group.generation,
            trigger: 'user',
            input: 'Check the merge',
            status: 'running',
            profile: group.daddy,
            createdAt: group.createdAt,
          },
          'retry_review',
          { taskId: id, clarification },
          'check-merge',
          new AbortController().signal,
        );
      };
      const initialOutcome = await ask().catch((error: unknown) => error);
      if (failure !== 'none')
        expect.soft(f.store.getTask(id), String(initialOutcome)).toMatchObject({ state: 'queued' });
      f.restart();
      const clearDelay = () => {
        f.store.setSetting('github.read-backoff:github.com', { until: 0, delay: 15000 });
        const saved = f.store.getTask(id);
        for (const pending of [saved.draftStart, saved.mergeVerificationRequest])
          if (pending) pending.retryAt = 0;
        f.store.saveTask(saved);
      };
      const { worker, run } = reviewer(f);
      run.mockImplementation(async (input) => {
        if (clarification) expect(input.prompt).toContain(clarification);
        if (origin !== 'refused' && !clean)
          expect(
            await input.onTool('read_source_review', { publication: 1, commentId: '456' }),
          ).toMatchObject({ markdown: '**Original finding**' });
        return {
          status: 'completed',
          summary: 'Verified',
          checkedHead: f.remote.head,
          verifiedCommentIds: origin === 'refused' || clean ? [] : ['456'],
        };
      });
      try {
        if (origin === 'merge same base' && failure === 'status') {
          f.options.failPRFollowUp = undefined;
          clearDelay();
          await f.engine.reconcile(id);
          expect(f.store.getTask(id)).toMatchObject({
            state: 'queued',
            mergeVerificationRequest: { kind: entry, ...(clarification ? { clarification } : {}) },
          });
          expect(run).not.toHaveBeenCalled();
        }
        if (failure === 'status then compare' || failure === 'compare twice') {
          f.options.failPRFollowUp = '/compare/';
          clearDelay();
          await worker.tick();
          expect(run).not.toHaveBeenCalled();
          expect.soft(f.store.getTask(id).state).toBe('queued');
        }
        f.options.failPRFollowUp = undefined;
        if (failure === 'compare then stale base') {
          Object.assign(f.remote, { base, start: base });
          clearDelay();
          await worker.tick();
          expect(run).not.toHaveBeenCalled();
          expect(f.store.getTask(id).state).toBe('queued');
          Object.assign(f.remote, { base: advanced, start: advanced });
        }
        for (let attempt = 0; attempt < 4; attempt++) {
          clearDelay();
          await worker.tick();
          await vi.waitFor(() =>
            expect(f.store.activeJobs(id).some((job) => job.status === 'running')).toBe(false),
          );
        }
        expect(f.store.getTask(id)).toMatchObject({
          state: 'complete',
          verifiedMerge: { base: advanced },
        });
        expect(run).toHaveBeenCalledOnce();
        expect(f.writeAttempts).toEqual(clean ? ['POST', 'POST'] : ['POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([false, true])(
  'rechecks the merge base before accepting a delivered verifier report (advance=%s)',
  async (advance) => {
    const f = await reviewFixture();
    const { id } = f.task;
    const original = f.remote.base;
    const advanced = 'c'.repeat(40);
    const mergeCommit = 'f'.repeat(40);
    try {
      await holdEarlyPublication(f);
      vi.mocked(f.github.getPR).mockRestore();
      vi.mocked(f.github.targetAdvanced).mockImplementation(
        async (_ref, from, to) => from === original && to === advanced,
      );
      Object.assign(f.remote, { state: 'merged', mergeCommit });
      await f.engine.action(id, 'verify-merge');
      const { worker, run } = reviewer(f);
      run.mockImplementation(async ({ onTool }) => {
        expect(
          await onTool('read_source_review', { publication: 1, commentId: '456' }),
        ).toMatchObject({ markdown: '**Original finding**' });
        return {
          status: 'completed',
          checkedHead: f.remote.head,
          summary: 'Verified merge',
          verifiedCommentIds: ['456'],
        };
      });
      const [job] = f.store.activeJobs(id);
      const request = f.github.http.request.bind(f.github.http);
      let interrupted = false;
      const spy = vi.spyOn(f.github.http, 'request').mockImplementation(async (...args) => {
        const reply = await request(...args);
        if (!interrupted && args[1].includes('/status?') && f.store.messageById(id, job.id)) {
          interrupted = true;
          if (advance) f.remote.base = f.remote.start = advanced;
          f.options.failPRFollowUp = '/check-runs';
          try {
            await expect(
              f.engine.broker.readReviewPR(f.store.getTask(id), f.github, { deferMerge: true }),
            ).rejects.toMatchObject({ code: 'provider_503' });
          } finally {
            f.options.failPRFollowUp = undefined;
            f.remote.base = f.remote.start = original;
          }
        }
        return reply;
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(f.store.activeJobs(id)).toHaveLength(0));
        expect(interrupted).toBe(true);
        expect(run).toHaveBeenCalledOnce();
        if (advance) {
          expect(f.store.getTask(id).state).toBe('needs_input');
          expect(f.store.getTask(id).verifiedMerge).toBeUndefined();
          f.remote.base = f.remote.start = advanced;
          await f.engine.action(id, 'verify-merge');
          await worker.tick();
          await vi.waitFor(() => expect(f.store.activeJobs(id)).toHaveLength(0));
          expect(run).toHaveBeenCalledTimes(2);
        }
        expect(f.store.getTask(id)).toMatchObject({
          state: 'complete',
          verifiedMerge: { base: advance ? advanced : original, mergeCommit },
        });
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        spy.mockRestore();
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['verify-merge', 'retry'] as const)(
  'retains %s on the bound review after the first PR read fails',
  async (entry) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.reviews[0].state = 'COMMENTED';
      f.comments.push({ id: 456, body: 'Earlier Markdown', html_url: f.task.ref.url });
      f.due();
      await f.engine.review(f.task.id);
      expect(f.store.getTask(f.task.id)).toMatchObject({
        state: 'needs_input',
        reviewAdmission: '123',
        review: { id: '123' },
      });
      f.remote.state = 'merged';
      f.remote.mergeCommit = 'f'.repeat(40);
      vi.mocked(f.github.getPR).mockRejectedValueOnce(
        new AppError('provider_503', 'PR read failed'),
      );
      const deferred = await (entry === 'retry'
        ? f.engine.review(f.task.id, true)
        : f.engine.action(f.task.id, 'verify-merge'));
      expect(deferred).toMatchObject({
        state: 'queued',
        mergeVerificationRequest: { retryAt: expect.any(Number) },
      });
      expect(deferred.draftStart).toBeUndefined();
      f.restart();
      f.comments[0].body = '**Updated after the restart**';
      const { worker, run } = reviewer(f);
      run.mockResolvedValue({
        status: 'completed',
        summary: 'Verified merge',
        checkedHead: f.remote.head,
        verifiedCommentIds: ['456'],
      });
      try {
        await worker.tick();
        expect(run).not.toHaveBeenCalled();
        const saved = f.store.getTask(f.task.id);
        saved.mergeVerificationRequest!.retryAt = 0;
        f.store.saveTask(saved);
        await worker.tick();
        await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('complete'));
        expect(run).toHaveBeenCalledTimes(1);
        expect(run.mock.calls[0][0]).toMatchObject({
          job: { kind: 'verify_merge' },
          task: {
            review: { id: '123' },
            snapshot: { comments: [{ id: '456', body: f.comments[0].body }] },
          },
        });
        expect(f.store.getTask(f.task.id).mergeVerificationRequest).toBeUndefined();
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  'immediate',
  'first PR read only',
  'review 503',
  'account 503',
  'PR recheck 503',
  'review 404',
  'comments 404',
] as const)('preserves a bound retry and its clarification through %s', async (failure) => {
  const f = await reviewFixture();
  try {
    await f.engine.review(f.task.id);
    f.options.hidden = false;
    f.reviews[0].state = 'COMMENTED';
    f.comments.push({ id: 456, body: '**Earlier Markdown**', html_url: f.task.ref.url });
    f.due();
    const held = await f.engine.review(f.task.id);
    expect(held).toMatchObject({ state: 'needs_input', reviewAdmission: '123' });

    const clarification = 'Include the original rollout checklist';
    if (failure !== 'immediate')
      vi.mocked(f.github.getPR).mockRejectedValueOnce(
        new AppError('provider_503', 'First PR read failed'),
      );
    await f.engine.review(f.task.id, true, clarification);
    f.restart();
    f.comments[0].body = '**Current Markdown**';
    const { worker, run } = reviewer(f);
    try {
      if (failure !== 'immediate') {
        f.due();
        if (failure === 'review 503') f.options.directReadFailure = true;
        if (failure === 'account 503')
          vi.spyOn(f.github, 'reviewAccount').mockRejectedValueOnce(
            new AppError('provider_503', 'Account read failed'),
          );
        if (failure === 'PR recheck 503')
          vi.mocked(f.github.getPR)
            .mockResolvedValueOnce({ ...f.remote })
            .mockRejectedValueOnce(new AppError('provider_503', 'PR recheck failed'));
        if (failure === 'review 404' || failure === 'comments 404')
          f.options.missing = failure === 'review 404' ? 'review' : 'comments';
        await worker.tick();
        if (failure !== 'first PR read only') {
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: 'queued',
            reviewAdmission: '123',
            mergeVerificationRequest: { kind: 'retry', clarification },
          });
          expect(run).not.toHaveBeenCalled();
          expect(f.writeAttempts).toEqual(['POST']);
          f.options.directReadFailure = false;
          f.options.missing = undefined;
          f.due();
          await worker.tick();
        }
      } else await worker.tick();
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      expect(run.mock.calls[0][0]).toMatchObject({
        job: { kind: 'review' },
        task: {
          round: held.round + 1,
          review: { id: '124' },
          latestClarification: { text: clarification },
          feedback: {
            comments: [
              {
                id: '456',
                body: f.comments[0].body,
              },
            ],
          },
        },
      });
      expect(f.store.getTask(f.task.id).mergeVerificationRequest).toBeUndefined();
      expect(f.writeAttempts).toEqual(['POST', 'POST']);
    } finally {
      await worker.stop();
    }
  } finally {
    f.close();
  }
});

it.each([
  ...([false, true] as const).flatMap((published) =>
    (
      ['none', 'comments', 'missing review', 'missing comments', 'account', 'PR recheck'] as const
    ).map((failure) => ({ published, failure, verifyFirst: false, answer: true })),
  ),
  ...([false, true] as const).flatMap((published) =>
    (['none', 'PR', 'poll first'] as const).flatMap((failure) =>
      [false, true].map((answer) => ({ published, failure, verifyFirst: true, answer })),
    ),
  ),
  { published: true, failure: 'verify only', verifyFirst: true, answer: false },
  { published: true, failure: 'compare', verifyFirst: false, answer: true },
])(
  'routes an open retry after reviewer admission ($published, $failure, verify=$verifyFirst, answer=$answer)',
  async ({ published, failure, verifyFirst, answer }) => {
    const f = await reviewFixture();
    const { id } = f.task;
    const base = f.remote.base;
    const clarification = answer ? 'Keep my note' : undefined;
    const question = 'Does this need a further check?';
    try {
      await f.engine.review(id);
      f.restart();
      f.options.hidden = false;
      f.options.pageTwo = true;
      f.due();
      await f.engine.review(id);
      const first = reviewer(f);
      first.run.mockImplementation(async (input) => {
        await input.onTool('read_review', {});
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Waiting', question };
      });
      try {
        await first.worker.tick();
        await vi.waitFor(() =>
          expect(f.engine.coordinationBlocker(f.store.getTask(id))?.question).toBe(question),
        );
      } finally {
        await first.worker.stop();
      }
      expect(f.store.getTask(id).reviewAdmission).toBeUndefined();
      if (published) {
        f.reviews[0].state = 'COMMENTED';
        f.comments.push({ id: 456, body: 'Original Markdown', html_url: f.task.ref.url });
      }
      if (verifyFirst) {
        f.enableAutoMerge();
        const group = f.store.getGroup('auto-merge');
        f.store.saveGroup({ ...group, orchestrated: true, daddyState: 'active' });
        f.store.setSetting('autoMerge.session:' + group.id, false);
        vi.mocked(f.github.getPR).mockRejectedValueOnce(
          new AppError('provider_503', 'PR read failed'),
        );
        await f.engine.action(id, 'verify-merge');
        f.restart();
        f.due();
      }
      const { worker, workspaces, resources, run } = reviewer(f);
      try {
        if (failure === 'poll first' || failure === 'verify only') {
          await worker.tick();
          expect(run).not.toHaveBeenCalled();
          expect(f.engine.coordinationBlocker(f.store.getTask(id))?.question).toBe(question);
        }
        if (failure !== 'verify only') {
          if (failure === 'PR')
            vi.mocked(f.github.getPR).mockRejectedValueOnce(
              new AppError('provider_503', 'PR read failed again'),
            );
          if (failure === 'comments') f.options.commentsStatus = 503;
          if (failure === 'missing review') f.options.missing = 'review';
          if (failure === 'missing comments') f.options.missing = 'comments';
          if (failure === 'account')
            vi.spyOn(f.github, 'reviewAccount').mockRejectedValueOnce(
              new AppError('provider_503', 'Account read failed'),
            );
          if (failure === 'PR recheck')
            vi.mocked(f.github.getPR)
              .mockResolvedValueOnce({ ...f.remote })
              .mockRejectedValueOnce(new AppError('provider_503', 'PR recheck failed'));
          if (failure === 'compare') {
            Object.assign(f.remote, { base: 'c'.repeat(40), start: 'c'.repeat(40) });
            vi.mocked(f.github.targetAdvanced).mockRejectedValueOnce(
              new AppError('provider_503', 'Comparison failed'),
            );
          }
          const retry = (() => {
            if (!verifyFirst) return f.engine.review(id, true, clarification, true);
            const group = f.store.getGroup('auto-merge');
            const daddy = new Daddy(
              f.engine,
              new WorkspaceRegistry(f.store, ['/tmp']),
              new TicketWorkflow(f.engine, workspaces),
              worker,
              { runSession: vi.fn() },
              () => resources,
              catalogue,
            );
            return daddy.call(
              {
                id: 'coordinator',
                groupId: group.id,
                generation: group.generation,
                trigger: 'user',
                input: 'Retry the review',
                status: 'running',
                profile: group.daddy,
                createdAt: group.createdAt,
              },
              'retry_review',
              { taskId: id, clarification },
              'retry-after-merge-check',
              new AbortController().signal,
            );
          })();
          if (!answer)
            await expect
              .soft(retry)
              .rejects.toMatchObject({ code: 'review_clarification_required' });
          else {
            await retry.catch(() => undefined);
            if (failure !== 'none' && failure !== 'poll first') {
              expect.soft(f.store.getTask(id)).toMatchObject({
                state: 'queued',
                mergeVerificationRequest: { kind: 'retry', clarification },
              });
              expect(f.posts).toHaveLength(1);
            }
          }
        }
      } finally {
        await worker.stop();
      }
      f.options.commentsStatus = 200;
      f.options.missing = undefined;
      // A refused action must leave the original question and publication intact.
      if (published && f.posts.length === 1) f.comments[0].body = '**Renewed text**';
      f.restart();
      const saved = f.store.getTask(id);
      if (saved.mergeVerificationRequest) {
        saved.mergeVerificationRequest.retryAt = 0;
        f.store.saveTask(saved);
      }
      const next = reviewer(f);
      let source: unknown;
      if (answer && published)
        next.run.mockImplementation(async (input) => {
          source = await input
            .onTool('read_source_review', { publication: 1, commentId: '456' })
            .catch((error: unknown) => error);
          return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Observed source' };
        });
      try {
        await next.worker.tick();
        if (!answer) {
          expect(next.run).not.toHaveBeenCalled();
          expect(f.engine.coordinationBlocker(f.store.getTask(id))?.question).toBe(question);
          expect(f.posts).toHaveLength(1);
          return;
        }
        await vi.waitFor(() => expect(next.run).toHaveBeenCalledOnce());
        expect(next.run.mock.calls[0][0]).toMatchObject({
          job: { kind: 'review' },
          task: {
            review: { id: published ? '124' : '123' },
            latestClarification: { text: clarification, question },
            ...(published
              ? { feedback: { comments: [{ id: '456', body: f.comments[0].body }] } }
              : {}),
          },
        });
        await vi.waitFor(() =>
          expect(f.store.activeJobs(id).some((job) => job.status === 'running')).toBe(false),
        );
        if (published) expect(source).toMatchObject({ markdown: f.comments[0].body });
        expect(f.posts).toHaveLength(published ? 2 : 1);
        if (failure === 'compare')
          expect(next.run.mock.calls[0][0].task.revision?.base).not.toBe(base);
      } finally {
        await next.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['immediate', 'deferred'] as const)(
  'recovers the next draft after interruption at the archive commit (%s retry)',
  async (entry) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.reviews[0].state = 'COMMENTED';
      f.comments.push({ id: 456, body: '**Original finding**', html_url: f.task.ref.url });
      f.due();
      const held = await f.engine.review(f.task.id);
      const clarification = 'Include the original rollout checklist after the archive';
      if (entry === 'deferred') {
        vi.mocked(f.github.getPR).mockRejectedValueOnce(
          new AppError('provider_503', 'First read failed'),
        );
        await f.engine.review(f.task.id, true, clarification);
        f.due();
      }

      const interrupted = new Error('Stopped immediately after the archive commit');
      const commit = f.store.transaction.bind(f.store);
      vi.spyOn(f.store, 'transaction').mockImplementation((write) => {
        const result = commit(write);
        if (f.store.setting('review.archive:' + f.task.id + ':123')) throw interrupted;
        return result;
      });
      const retry =
        entry === 'immediate'
          ? f.engine.review(f.task.id, true, clarification)
          : f.engine.review(f.task.id);
      await expect(retry).rejects.toBe(interrupted);
      f.restart();
      expect(f.store.setting('review.archive:' + f.task.id + ':123')).toBeDefined();
      const staged = f.store.getTask(f.task.id);
      expect.soft(staged.draftStart).toMatchObject({ retry: true, clarification });
      expect(f.writeAttempts).toEqual(['POST']);

      const { worker, run } = reviewer(f);
      try {
        await worker.tick();
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
        const input = run.mock.calls[0][0];
        expect(input.task).toMatchObject({
          round: held.round + 1,
          review: { id: '124' },
          feedback: { comments: [{ id: '456', body: '**Original finding**' }] },
          latestClarification: { text: clarification },
        });
        expect(input.prompt).toContain(clarification);
        expect(f.writeAttempts).toEqual(['POST', 'POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['bound', 'immediate'],
  ['bound', 'deferred'],
  ['unbound', 'immediate'],
  ['unbound', 'deferred'],
] as const)(
  'passes retry clarification to verify_merge (%s review, %s request)',
  async (binding, entry) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.reviews[0].state = 'COMMENTED';
      f.comments.push({ id: 456, body: '**Original finding**', html_url: f.task.ref.url });
      if (binding === 'bound') {
        f.due();
        await f.engine.review(f.task.id);
        expect(f.store.getTask(f.task.id).review?.id).toBe('123');
      }
      f.remote.state = 'merged';
      f.remote.mergeCommit = 'f'.repeat(40);
      const clarification = 'Include the original rollout checklist in the merge verification';
      if (entry === 'deferred')
        vi.mocked(f.github.getPR).mockRejectedValueOnce(
          new AppError('provider_503', 'First read failed'),
        );
      await f.engine.review(f.task.id, true, clarification);
      f.restart();
      if (entry === 'deferred') f.due();
      const { worker, run } = reviewer(f);
      run.mockResolvedValue({
        status: 'completed',
        summary: 'Verified merge',
        checkedHead: f.remote.head,
        verifiedCommentIds: ['456'],
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('complete'));
        expect(run).toHaveBeenCalledTimes(1);
        const input = run.mock.calls[0][0];
        expect(input).toMatchObject({
          job: { kind: 'verify_merge' },
          task: {
            review: { id: '123' },
            snapshot: { comments: [{ id: '456', body: '**Original finding**' }] },
            latestClarification: { text: clarification },
          },
        });
        expect(input.prompt).toContain(clarification);
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(
  (['bound', 'unbound', 'refused'] as const).flatMap((origin) =>
    (['retry', 'verify'] as const).flatMap((entry) =>
      [0, 1, 2].map((position) => ({ origin, entry, position })),
    ),
  ),
)(
  'retains the first merge observations before reviewer admission %j',
  async ({ origin, entry, position }) => {
    const f = await reviewFixture();
    try {
      if (origin === 'bound') await holdEarlyPublication(f);
      else if (origin === 'refused') {
        f.options.firstPostStatus = 422;
        f.options.firstPostAccepted = false;
        await expect(f.engine.review(f.task.id)).rejects.toMatchObject({ code: 'provider_422' });
      } else {
        await f.engine.review(f.task.id);
        f.options.hidden = false;
        f.reviews[0].state = 'COMMENTED';
        f.comments.push({ id: 456, body: '**Original finding**', html_url: f.task.ref.url });
      }
      Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40), checks: 'passing' });
      const base = f.remote.base;
      const advanced = 'c'.repeat(40);
      let reads = 0;
      vi.mocked(f.github.getPR).mockImplementation(async () =>
        ++reads === position ? { ...f.remote, base: advanced, start: advanced } : { ...f.remote },
      );
      vi.mocked(f.github.targetAdvanced).mockImplementation(
        async (_ref, from, to) => from === base && to === advanced,
      );
      const verify = () =>
        entry === 'retry'
          ? f.engine.review(f.task.id, true)
          : f.engine.action(f.task.id, 'verify-merge');
      if (position) {
        await expect(verify()).rejects.toMatchObject({
          code: origin === 'refused' ? 'merge_unconfirmed' : 'draft_changed',
        });
        f.restart();
        await verify();
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
        expect(f.store.getTask(f.task.id).state).not.toBe('complete');
        Object.assign(f.remote, { base: advanced, start: advanced });
      }
      await verify();
      const { worker, run } = reviewer(f);
      run.mockResolvedValue({
        status: 'completed',
        summary: 'Verified external merge',
        checkedHead: f.remote.head,
        verifiedCommentIds: origin === 'refused' ? [] : ['456'],
      });
      try {
        await worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: 'complete',
            verifiedMerge: { base: position ? advanced : base },
          }),
        );
        expect(run).toHaveBeenCalledOnce();
        expect(run.mock.calls[0][0].task.revision?.base).toBe(position ? advanced : base);
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['hidden', 'verify', 'restart', 'advanced'],
  ['hidden', 'retry', 'live', 'advanced'],
  ['comments unavailable', 'retry', 'restart', 'advanced'],
  ['refused', 'verify', 'restart', 'advanced'],
  ['hidden', 'verify', 'restart', 'unchanged'],
  ['hidden', 'retry', 'restart', 'retargeted'],
  ['hidden', 'verify', 'restart', 'different merge'],
  ['hidden', 'retry', 'restart', 'older replay'],
] as const)(
  'reconciles the saved merge verification after %s (%s, %s, %s)',
  async (interruption, entry, recovery, target) => {
    const f = await reviewFixture();
    try {
      if (interruption === 'refused') {
        f.options.firstPostStatus = 422;
        f.options.firstPostAccepted = false;
        await expect(f.engine.review(f.task.id)).rejects.toMatchObject({ code: 'provider_422' });
        vi.mocked(f.github.getPR)
          .mockImplementationOnce(async () => ({ ...f.remote }))
          .mockRejectedValueOnce(new AppError('provider_503', 'Second PR read failed'));
      } else {
        await f.engine.review(f.task.id);
        f.reviews[0].state = 'COMMENTED';
        f.comments.push({ id: 456, body: '**Original finding**', html_url: f.task.ref.url });
        if (interruption === 'comments unavailable') {
          f.options.hidden = false;
          f.options.commentsStatus = 503;
        }
      }
      Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40), checks: 'passing' });
      const base = f.remote.base;
      const advanced = 'c'.repeat(40);
      vi.mocked(f.github.targetAdvanced).mockImplementation(
        async (_ref, from, to) => from === base && to === advanced,
      );
      const request = () =>
        entry === 'retry'
          ? f.engine.review(f.task.id, true)
          : f.engine.action(f.task.id, 'verify-merge');
      const saved = await request();
      expect(saved).toMatchObject({
        state: 'queued',
        draftStart: { mergeVerification: { base, mergeCommit: f.remote.mergeCommit } },
      });
      if (recovery === 'restart') f.restart();
      if (target === 'older replay') {
        Object.assign(f.remote, { base: advanced, start: advanced });
        expect(await request()).toMatchObject({ state: 'queued' });
        f.restart();
        Object.assign(f.remote, { base, start: base });
      } else if (target !== 'unchanged') {
        Object.assign(f.remote, { base: advanced, start: advanced });
      }
      f.options.hidden = false;
      f.options.commentsStatus = 200;
      if (target === 'retargeted') f.remote.targetBranch = 'release';
      if (target === 'different merge') f.remote.mergeCommit = '9'.repeat(40);
      f.due();
      const { worker, run } = reviewer(f);
      run.mockResolvedValue({
        status: 'completed',
        summary: 'Verified external merge',
        checkedHead: f.remote.head,
        verifiedCommentIds: interruption === 'refused' ? [] : ['456'],
      });
      try {
        await worker.tick();
        if (target === 'older replay') {
          expect(run).not.toHaveBeenCalled();
          expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
          expect(f.store.getTask(f.task.id).state).toBe('queued');
          Object.assign(f.remote, { base: advanced, start: advanced });
          await worker.tick();
        }
        await worker.tick();
        if (target === 'retargeted' || target === 'different merge') {
          expect(f.store.getTask(f.task.id).state).not.toBe('complete');
          expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
          expect(run).not.toHaveBeenCalled();
        } else {
          await vi.waitFor(() =>
            expect(f.store.getTask(f.task.id)).toMatchObject({
              state: 'complete',
              verifiedMerge: { base: f.remote.base },
            }),
          );
          expect(run).toHaveBeenCalledOnce();
          expect(run.mock.calls[0][0].task.revision?.base).toBe(f.remote.base);
          if (interruption !== 'refused')
            expect(run.mock.calls[0][0].task).toMatchObject({
              review: { id: '123' },
              snapshot: { comments: [{ id: '456', body: '**Original finding**' }] },
            });
        }
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

async function runFollowupFix(
  f: Awaited<ReturnType<typeof reviewFixture>>,
  { head, summary, finding }: { head: string; summary: string; finding?: string },
) {
  const before = f.remote.head;
  const changed = head !== before;
  const repair = reviewer(f);
  vi.spyOn(repair.workspaces, 'commitFix').mockResolvedValue(head);
  repair.run.mockResolvedValue({ status: 'completed', summary, checkedHead: before });
  try {
    await repair.worker.tick();
    await vi.waitFor(() =>
      expect(f.store.getTask(f.task.id).state).toBe(
        changed ? 'awaiting_push' : 'awaiting_review_checks',
      ),
    );
    expect(repair.run).toHaveBeenCalledTimes(1);
    const input = repair.run.mock.calls[0][0];
    expect(input.job.kind).toBe('fix');
    expect(input.task.revision?.head).toBe(before);
    expect((input.task.feedback?.comments ?? []).map(({ body }) => body)).toEqual(
      finding ? [finding] : [],
    );
    expect(
      taskSession(input).instructions.includes('rerun affected previously passing cases'),
    ).toBe(!!finding);
    if (changed) {
      await f.engine.submitSavedFix(f.task.id, async (_task, saved) => {
        expect(saved).toBe(head);
        f.remote.head = saved;
      });
    }
  } finally {
    await repair.worker.stop();
  }
}

const routedRetryCase = 'carries retry clarification through %s PR routing (%s) %s %j';
type RoutedRetryCase = [
  string,
  'immediate' | 'deferred',
  ('passing' | 'pending' | 'missing' | 'new failure')?,
  {
    history: string;
    retry: 'same process' | 'restart' | 'next review' | 'next merge' | 'new head';
    accountFailure?: boolean;
    readBackoff?: 'header' | 'comments';
    keepFailing?: boolean;
    replay?: 'edited' | 'unchanged';
    advance?: 'before CI' | 'after CI';
    reopenBeforeReview?: boolean;
    followupCI?: 'new commit' | 'same commit';
    lostPublicationReply?: boolean;
    newFinding?: boolean;
    duringRefresh?: 'edit draft' | 'publish draft' | 'retarget' | 'unchanged';
    createStatus?: 200 | 502;
  }?,
];
it.each<RoutedRetryCase>([
  ['clear', 'immediate'],
  ['conflict', 'immediate'],
  ['clear', 'deferred'],
  ['conflict', 'deferred'],
  ['conflict then CI', 'immediate'],
  ['conflict then CI', 'deferred'],
  ['conflict then CI with edited source', 'immediate'],
  ['conflict then CI with unchanged source', 'immediate'],
  ...(['passing', 'pending', 'missing', 'new failure'] as const).map<RoutedRetryCase>((checks) => [
    'conflict then CI with unchanged source',
    'immediate',
    checks,
  ]),
  ...(['dismissed', 'edited', 'summary', 'added', 'unchanged'] as const).flatMap((history) =>
    (
      ['same process', 'restart', 'next review', 'next merge', 'new head'] as const
    ).map<RoutedRetryCase>((retry) => [
      'conflict then CI repeated',
      'immediate',
      undefined,
      { history, retry },
    ]),
  ),
  ...(['unchanged', 'summary', 'edited'] as const).flatMap((history) =>
    (['before CI', 'after CI'] as const).flatMap((advance) =>
      [false, true].map<RoutedRetryCase>((reopenBeforeReview) => [
        'conflict then CI repeated',
        'immediate',
        undefined,
        { history, retry: 'next review', advance, reopenBeforeReview },
      ]),
    ),
  ),
  ...(['before CI', 'after CI', undefined] as const).flatMap((advance) =>
    (['new commit', 'same commit'] as const).flatMap((followupCI) =>
      [false, true].map<RoutedRetryCase>((reopenBeforeReview) => [
        'conflict then CI repeated',
        'immediate',
        undefined,
        { history: 'summary', retry: 'next review', advance, reopenBeforeReview, followupCI },
      ]),
    ),
  ),
  ...(['before CI', 'after CI'] as const).map<RoutedRetryCase>((advance) => [
    'conflict then CI repeated',
    'immediate',
    undefined,
    {
      history: 'summary',
      retry: 'next review',
      advance,
      reopenBeforeReview: true,
      followupCI: 'new commit',
      lostPublicationReply: true,
    },
  ]),
  [
    'conflict then CI repeated',
    'immediate',
    undefined,
    {
      history: 'summary',
      retry: 'next review',
      advance: 'before CI',
      reopenBeforeReview: true,
      followupCI: 'new commit',
      newFinding: true,
    },
  ],
  ...(['empty list', 'partial list'] as const).flatMap((history) =>
    (['next review', 'next merge', 'new head'] as const).map<RoutedRetryCase>((retry) => [
      'conflict then CI repeated',
      'immediate',
      undefined,
      { history, retry },
    ]),
  ),
  ...(['next merge', 'next review', 'new head'] as const).flatMap((retry) =>
    (['edited', 'unchanged'] as const).map<RoutedRetryCase>((replay) => [
      'conflict then CI repeated',
      'immediate',
      undefined,
      {
        history: retry === 'next review' ? 'partial list' : 'empty list',
        retry,
        accountFailure: true,
        replay,
      },
    ]),
  ),
  ...(
    [
      ['edit draft', 'next review', 200],
      ['edit draft', 'new head', 502],
      ['publish draft', 'next review', 502],
      ['retarget', 'new head', 200],
      ['unchanged', 'next review', 502],
    ] as const
  ).map<RoutedRetryCase>(([duringRefresh, retry, createStatus]) => [
    'conflict then CI repeated',
    'immediate',
    undefined,
    { history: 'empty list', retry, duringRefresh, createStatus },
  ]),
  ...(
    [
      ['comments', 'edited', 'next merge', false],
      ['comments', 'unchanged', 'next merge', false],
      ['header', 'edited', 'next review', false],
      ['comments', 'edited', 'next merge', true],
    ] as const
  ).map<RoutedRetryCase>(([readBackoff, replay, retry, keepFailing]) => [
    'conflict then CI repeated',
    'immediate',
    undefined,
    { history: 'read backoff', retry, readBackoff, replay, keepFailing },
  ]),
  ...['changed before 503', '503 before header'].map<RoutedRetryCase>((history) => [
    'conflict then CI repeated',
    'immediate',
    undefined,
    { history, retry: 'new head' },
  ]),
])(routedRetryCase, async (route, timing, checks?, repeatedRead?) => {
  const history = repeatedRead?.history;
  const advance = repeatedRead?.advance;
  const f = await reviewFixture();
  try {
    f.enableAutoMerge();
    const beforeFix = f.remote.head;
    await f.engine.review(f.task.id);
    f.options.hidden = false;
    f.reviews[0].state = 'COMMENTED';
    f.comments.push({ id: 456, body: '**Original finding**', html_url: f.task.ref.url });
    f.due();
    const held = await f.engine.review(f.task.id);
    expect(held).toMatchObject({ state: 'needs_input', reviewAdmission: '123' });

    if (history === 'partial list') {
      f.comments.push({ id: 457, body: 'Second finding', html_url: f.task.ref.url });
    }
    const needsRepair = route !== 'clear';
    f.remote.mergeConflict = needsRepair;
    f.remote.mergeable = !needsRepair;
    const clarification = 'Inspect the original rollout checklist for the owner';
    if (timing === 'deferred')
      vi.mocked(f.github.getPR).mockRejectedValueOnce(
        new AppError('provider_503', 'First read failed'),
      );
    await f.engine.review(f.task.id, true, clarification);
    f.restart();
    if (timing === 'deferred') f.due();

    if (needsRepair) {
      const repair = reviewer(f);
      const savedHead = 'e'.repeat(40);
      vi.spyOn(repair.workspaces, 'commitFix').mockResolvedValue(savedHead);
      repair.run.mockImplementationOnce(async (input) => {
        expect(input.job.kind).toBe('fix');
        expect(input.task).toMatchObject({
          fixingMergeConflict: true,
          conflictFeedbackReview: { id: '123' },
        });
        expect.soft(input.task.latestClarification).toMatchObject({ text: clarification });
        return {
          status: 'completed',
          summary: 'Resolved the conflict',
          checkedHead: input.task.revision!.head,
        };
      });
      try {
        await repair.worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: 'awaiting_push',
            pendingAuthorHead: savedHead,
          }),
        );
        expect(repair.run).toHaveBeenCalledTimes(1);
        await f.engine.submitSavedFix(f.task.id, async (_task, head) => {
          expect(head).toBe(savedHead);
          Object.assign(f.remote, { head, mergeConflict: false, mergeable: true });
        });
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'queued',
          revision: { head: savedHead },
        });
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await repair.worker.stop();
      }
      f.restart();
    }

    if (route.startsWith('conflict then CI')) {
      if (advance) {
        f.remote.checks = 'pending';
        expect(await f.engine.review(f.task.id)).toMatchObject({
          state: 'awaiting_review_checks',
          pendingFix: undefined,
        });
      }
      f.remote.checks = 'failing';
      const unchanged =
        route === 'conflict then CI with unchanged source' || history === 'unchanged';
      if (route === 'conflict then CI with edited source')
        f.comments[0].body = 'Edited on the earlier head';
      const originalSummary = f.reviews[0].body;
      if (history === 'dismissed') f.reviews[0].state = 'DISMISSED';
      if (history === 'edited') f.comments[0].body = 'Edited on the earlier head';
      if (history === 'changed before 503') {
        f.reviews[0].body = 'Superseding summary';
        f.options.commentsStatus = 503;
      }
      if (history === '503 before header') f.options.directReadFailure = true;
      if (history === 'summary') f.reviews[0].body = 'Superseding summary';
      if (advance === 'before CI') f.remote.head = 'd'.repeat(40);
      if (history === 'added')
        f.comments.push({ id: 789, body: 'Later finding', html_url: f.task.ref.url });
      if (checks) {
        f.remote.checkDetails = [{ name: 'OLD CHECK', status: 'failure' }];
        const read = f.github.getReview.bind(f.github);
        let checksChanged = false;
        vi.spyOn(f.github, 'getReview').mockImplementation(async (...args) => {
          const snapshot = await read(...args);
          if (args[1].id === '123' && !checksChanged) {
            // Model a CI transition during the first source read. Later reads
            // of the same publication must leave the new CI results in place.
            checksChanged = true;
            f.remote.checks = checks === 'new failure' ? 'failing' : checks;
            f.remote.checkDetails =
              checks === 'new failure' ? [{ name: 'NEW CHECK', status: 'failure' }] : [];
          }
          return snapshot;
        });
      }
      // The confirmed earlier publication can supplement the CI repair.
      // An edited or unreadable review must not supply its old findings.
      if (route === 'conflict then CI') f.options.missing = 'comments';
      const incomplete = history === 'empty list' || history === 'partial list';
      const originalComments = [...f.comments];
      if (incomplete) f.comments.shift();
      f.options.failAccountAfterOriginalComments = repeatedRead?.accountFailure ?? false;
      if (repeatedRead?.readBackoff) {
        f.enableQuota();
        f.options.commentsStatus = repeatedRead.readBackoff === 'comments' ? 503 : 200;
        f.options.directReadFailure = repeatedRead.readBackoff === 'header';
        const first = reviewer(f);
        try {
          await first.worker.tick();
          await vi.waitFor(() =>
            expect(f.store.activeJobs(f.task.id)).toMatchObject([
              { status: 'queued', errorCode: 'github_read_unavailable' },
            ]),
          );
          expect(first.run).not.toHaveBeenCalled();
        } finally {
          await first.worker.stop();
        }
        f.restart();
        f.expireReadBackoff();
        f.options.commentsStatus = 200;
        f.options.directReadFailure = false;
        if (repeatedRead.replay === 'edited') f.comments[0].body = 'Edited after read failure';
        if (!repeatedRead.keepFailing) f.remote.checks = 'passing';
      }
      const ci = reviewer(f);
      const newHead = repeatedRead?.retry === 'new head' ? 'd'.repeat(40) : undefined;
      const nextMerge = repeatedRead?.retry === 'next merge';
      vi.spyOn(ci.workspaces, 'commitFix').mockResolvedValue(newHead ?? f.remote.head);
      const nextReview = repeatedRead?.retry === 'next review' || nextMerge || !!newHead;
      ci.run.mockImplementationOnce(async () => {
        if (history && !nextReview) await f.engine.action(f.task.id, 'pause');
        return {
          status: 'completed',
          summary: 'Checked the failure',
          checkedHead: f.remote.head,
        };
      });
      try {
        await ci.worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id).state, f.store.getTask(f.task.id).reason).toBe(
            history && !nextReview
              ? 'paused'
              : newHead
                ? 'awaiting_push'
                : 'awaiting_review_checks',
          ),
        );
        expect(ci.run).toHaveBeenCalledTimes(
          (checks && checks !== 'new failure') ||
            (repeatedRead?.readBackoff && !repeatedRead.keepFailing)
            ? 0
            : 1,
        );
        const input = ci.run.mock.calls[0]?.[0]!;
        if (checks && checks !== 'new failure') {
          expect(f.store.getTask(f.task.id).pr?.checks).toBe(checks);
          return;
        }
        if (repeatedRead?.readBackoff && !repeatedRead.keepFailing) {
          expect(input).toBeUndefined();
        } else {
          expect(input).toBeDefined();
          if (checks === 'new failure') {
            expect(input!.task.pr?.checkDetails).toMatchObject([{ name: 'NEW CHECK' }]);
            expect(input!.prompt).toContain('NEW CHECK');
            expect(input!.prompt).not.toContain('OLD CHECK');
          }
          expect(input.job.kind).toBe('fix');
          if (unchanged) {
            expect(input.task.feedback?.comments).toMatchObject([
              { id: '456', body: '**Original finding**' },
            ]);
            expect(input.prompt).toContain('Use it as a regression reference');
          } else {
            expect(input.task.feedback).toBeUndefined();
            expect(input.prompt).not.toContain('**Original finding**');
          }
        }
      } finally {
        await ci.worker.stop();
      }
      if (history) {
        f.options.commentsStatus = 200;
        f.options.directReadFailure = false;
        const eligible =
          unchanged ||
          (incomplete && repeatedRead?.replay !== 'edited') ||
          history === '503 before header' ||
          (history === 'read backoff' && repeatedRead?.replay === 'unchanged');
        f.reviews[0].state = 'COMMENTED';
        if (!advance && !repeatedRead?.followupCI) f.reviews[0].body = originalSummary;
        if (incomplete) {
          f.comments.splice(0, f.comments.length, ...originalComments);
          if (repeatedRead?.replay === 'edited')
            f.comments[0] = { ...f.comments[0], body: 'Edited after omission' };
        } else if (!advance && !repeatedRead?.followupCI && history !== 'read backoff') {
          f.comments[0].body = '**Original finding**';
          f.comments.splice(1);
        }
        if (nextReview) {
          f.options.secondPostStatus = repeatedRead?.createStatus ?? 200;
          f.remote.checks = 'passing';
          if (newHead)
            await f.engine.submitSavedFix(f.task.id, async (_task, head) => {
              f.remote.head = head;
            });
          if (advance === 'after CI') {
            expect(f.store.getTask(f.task.id).pendingAuthorHead).toBeUndefined();
            f.remote.head = 'd'.repeat(40);
          }
          if (repeatedRead?.reopenBeforeReview !== false) f.restart();
          if (nextMerge) {
            Object.assign(f.remote, { state: 'merged', mergeCommit: 'f'.repeat(40) });
            await f.engine.reconcile(f.task.id);
            f.restart();
            if (repeatedRead?.accountFailure && repeatedRead.replay === 'edited')
              await f.engine.review(f.task.id, true);
            else await f.engine.action(f.task.id, 'verify-merge');
          }
          const next = reviewer(f);
          const retrySource = incomplete || !!repeatedRead?.readBackoff;
          let omitFindings = retrySource && eligible && nextMerge;
          let touchedDraft = false;
          if (repeatedRead?.duringRefresh) {
            const read = f.github.getReview.bind(f.github);
            vi.spyOn(f.github, 'getReview').mockImplementation(async (...args) => {
              const draft = f.reviews[1];
              if (!touchedDraft && draft?.id === 124 && args[1].id === '123') {
                touchedDraft = true;
                if (repeatedRead.duringRefresh === 'edit draft')
                  draft.body = '**Human Markdown**\n\n' + draft.body;
                if (repeatedRead.duringRefresh === 'publish draft') draft.state = 'COMMENTED';
                if (repeatedRead.duringRefresh === 'retarget') f.remote.targetBranch = 'release';
              }
              return read(...args);
            });
          }
          next.run.mockImplementation(async (input) => {
            if (eligible) {
              expect(
                await input.onTool('read_source_review', { publication: 1, commentId: '456' }),
              ).toMatchObject({ markdown: '**Original finding**' });
            }
            if (!nextMerge)
              await input.onTool('set_summary', { body: 'Reviewed the submitted fix' });
            return {
              status: 'completed',
              checkedHead: f.remote.head,
              summary: 'Reviewed the submitted fix',
              verifiedCommentIds:
                eligible && !omitFindings ? originalComments.map(({ id }) => String(id)) : [],
            };
          });
          try {
            if (retrySource && eligible && (nextMerge || repeatedRead?.accountFailure)) {
              f.comments.shift();
              await next.worker.tick();
              await vi.waitFor(() => {
                expect(next.run).not.toHaveBeenCalled();
                expect(f.store.activeJobs(f.task.id)).toMatchObject([
                  {
                    status: 'queued',
                    errorCode: 'github_read_unavailable',
                  },
                ]);
              });
              const [queued] = f.store.activeJobs(f.task.id);
              f.comments.splice(0, f.comments.length, ...originalComments);
              f.store.saveJob({ ...queued, notBefore: undefined });
              if (nextMerge) {
                await next.worker.tick();
                await vi.waitFor(() =>
                  expect(f.store.getTask(f.task.id)).toMatchObject({
                    state: 'needs_input',
                    reason: expect.stringContaining(
                      `Reviewer has not verified all previously published findings. Missing ${originalComments.length} of ${originalComments.length}.`,
                    ),
                  }),
                );
                omitFindings = false;
                next.run.mockClear();
                await f.engine.action(f.task.id, 'verify-merge');
              }
            }
            await next.worker.tick();
            if (repeatedRead?.createStatus === 502 && !f.store.activeJobs(f.task.id).length) {
              f.due();
              await next.worker.tick();
              await next.worker.tick();
            }
            if (repeatedRead?.duringRefresh && repeatedRead.duringRefresh !== 'unchanged') {
              await vi.waitFor(() =>
                expect(f.store.getTask(f.task.id)).toMatchObject({
                  state: 'needs_input',
                  review: { id: '124' },
                }),
              );
              expect(touchedDraft).toBe(true);
              expect(next.run).not.toHaveBeenCalled();
              expect(f.writeAttempts).toEqual(['POST', 'POST']);
              if (repeatedRead.duringRefresh === 'edit draft')
                expect(f.reviews[1].body).toContain('**Human Markdown**');
              return;
            }
            await vi.waitFor(() => expect(next.run).toHaveBeenCalledTimes(1));
            if (repeatedRead?.duringRefresh) expect(touchedDraft).toBe(true);
            const input = next.run.mock.calls[0][0];
            expect(input.job.kind).toBe(nextMerge ? 'verify_merge' : 'review');
            if (
              !nextMerge &&
              ['unchanged', 'summary', 'edited', 'dismissed', 'added'].includes(history)
            ) {
              const { prompt } = taskSession(input);
              expect.soft(prompt).toContain('Independently rerun a key previously passing case');
              expect.soft(prompt).toContain('same input on the earlier version');
              expect
                .soft(prompt)
                .toContain('report any unavailable baseline or check as unverified');
              if (!eligible) {
                if (advance === 'after CI')
                  expect(prompt).not.toContain('The confirmed correction started at');
                else expect(prompt).toContain(`The confirmed correction started at ${beforeFix}.`);
                expect(prompt).not.toContain('"correctionReport"');
              }
              expect(f.writeAttempts.filter((method) => method === 'POST')).toHaveLength(2);
              if (advance) {
                expect(input.task.revision?.head).toBe('d'.repeat(40));
                const events = f.store.events(f.task.id);
                expect(events.filter(({ type }) => type === 'author.submitted')).toHaveLength(1);
                expect(events.some(({ type }) => type === 'author.confirmed_fix_included')).toBe(
                  advance === 'before CI',
                );
              }
            }
            expect(input.task.feedback?.comments[0]?.body).toBe(
              eligible ? '**Original finding**' : undefined,
            );
            expect(!!input.tools?.some(({ name }) => name === 'read_source_review')).toBe(eligible);
            expect(input.prompt.includes('**Original finding**')).toBe(eligible);
            await vi.waitFor(() =>
              expect(f.store.getTask(f.task.id).state).toBe(
                nextMerge ? 'complete' : 'awaiting_publication',
              ),
            );
            if (!nextMerge) {
              if (repeatedRead?.lostPublicationReply) f.options.publication = 'accepted';
              const published = await f.engine.publish(f.task.id);
              if (repeatedRead?.lostPublicationReply) {
                expect(published.publicationRetry).toBeDefined();
                expect(f.reviews[1].state).toBe('COMMENTED');
                published.publicationRetry!.retryAt = 0;
                f.store.saveTask(published);
              } else {
                expect(published.state).toBe('awaiting_merge');
              }
              // The completed review closes this correction cycle.
              if (
                advance === 'after CI' &&
                history === 'summary' &&
                repeatedRead?.reopenBeforeReview &&
                !repeatedRead.followupCI
              ) {
                f.remote.head = 'f'.repeat(40);
                await f.engine.review(f.task.id, true);
                await next.worker.tick();
                await vi.waitFor(() => expect(next.run).toHaveBeenCalledTimes(2));
                const followup = next.run.mock.calls[1][0];
                expect(followup.job.kind).toBe('review');
                expect(followup.task.revision?.head).toBe(f.remote.head);
                expect(taskSession(followup).prompt).not.toContain(
                  'Independently rerun a key previously passing case',
                );
              }
            }
            expect(f.store.setting('review.archive:' + f.task.id + ':123')).toMatchObject({
              comments: [
                { id: '456', body: '**Original finding**' },
                ...(history === 'partial list' ? [{ id: '457', body: 'Second finding' }] : []),
              ],
            });
          } finally {
            await next.worker.stop();
          }
          if (repeatedRead?.followupCI) {
            if (repeatedRead.lostPublicationReply) {
              const writes = [...f.writeAttempts];
              f.restart();
              expect((await f.engine.publish(f.task.id)).state).toBe('awaiting_merge');
              expect(f.writeAttempts).toEqual(writes);
            }
            expect(
              f.store.events(f.task.id).filter(({ type }) => type === 'review.published'),
            ).toHaveLength(1);
            const beforeCI = f.remote.head;
            const savesCommit = repeatedRead.followupCI === 'new commit';
            const ciHead = savesCommit ? 'f'.repeat(40) : beforeCI;
            f.remote.base = f.remote.start = 'c'.repeat(40);
            f.remote.checks = 'failing';
            await f.engine.review(f.task.id, true);
            await runFollowupFix(f, { head: ciHead, summary: 'Fix unrelated CI' });
            if (repeatedRead.reopenBeforeReview) f.restart();
            f.remote.checks = 'passing';
            const followup = reviewer(f);
            const newFinding = 'Preserve the newly published case';
            followup.run.mockImplementationOnce(async ({ onTool }) => {
              await onTool('set_summary', { body: 'Reviewed the separate CI repair' });
              if (repeatedRead.newFinding) {
                f.thirdComments.push({ id: 800, body: newFinding, html_url: f.task.ref.url });
                await onTool('read_review', {}, 'findings');
              }
              return {
                status: 'completed',
                summary: 'Reviewed the separate CI repair',
                checkedHead: ciHead,
              };
            });
            try {
              await followup.worker.tick();
              await vi.waitFor(() =>
                expect(f.store.getTask(f.task.id).state).toBe('awaiting_publication'),
              );
              expect(followup.run).toHaveBeenCalledTimes(1);
              const input = followup.run.mock.calls[0][0];
              expect(input.job.kind).toBe('review');
              expect(input.task.review?.id).toBe('125');
              expect(input.task.revision).toMatchObject({ head: ciHead, base: f.remote.base });
              const { prompt } = taskSession(input);
              if (savesCommit) expect(prompt).toContain('"correctionReport": "Fix unrelated CI"');
              else expect(prompt).not.toContain('"correctionReport"');
              expect(prompt).not.toContain('**Original finding**');
              expect(prompt).not.toContain('Superseding summary');
              expect(f.posts).toHaveLength(3);
              expect(
                f.store.events(f.task.id).filter(({ type }) => type === 'author.submitted'),
              ).toHaveLength(savesCommit ? 2 : 1);
              expect
                .soft(prompt)
                .not.toContain('Independently rerun a key previously passing case');
              expect
                .soft(prompt)
                .not.toContain(`The confirmed correction started at ${beforeFix}.`);
            } finally {
              await followup.worker.stop();
            }
            if (repeatedRead.newFinding) {
              await f.engine.publish(f.task.id);
              const head = 'a'.repeat(39) + 'b';
              await runFollowupFix(f, {
                head,
                summary: 'Fixed the new finding',
                finding: newFinding,
              });
              f.restart();
              const nextCycle = reviewer(f);
              try {
                await nextCycle.worker.tick();
                await vi.waitFor(() => expect(nextCycle.run).toHaveBeenCalledTimes(1));
                const input = nextCycle.run.mock.calls[0][0];
                expect(input.task.review?.id).toBe('126');
                expect(input.task.revision?.head).toBe(head);
                const { prompt } = taskSession(input);
                expect(prompt).toContain(newFinding);
                expect(prompt).toContain('Independently rerun a key previously passing case');
                expect(prompt).toContain('"correctionReport": "Fixed the new finding"');
                expect(prompt).not.toContain(`The confirmed correction started at ${beforeFix}.`);
                expect(f.posts).toHaveLength(4);
                expect(
                  f.store.events(f.task.id).filter(({ type }) => type === 'author.submitted'),
                ).toHaveLength(3);
              } finally {
                await nextCycle.worker.stop();
              }
            }
          }
          return;
        }
        if (repeatedRead?.retry === 'restart') f.restart();
        await f.engine.action(f.task.id, 'resume');
        const repeated = reviewer(f);
        vi.spyOn(repeated.workspaces, 'commitFix').mockResolvedValue(f.remote.head);
        repeated.run.mockResolvedValue({
          status: 'completed',
          summary: 'Checked CI again',
          checkedHead: f.remote.head,
        });
        try {
          await repeated.worker.tick();
          await vi.waitFor(() => expect(repeated.run).toHaveBeenCalledTimes(1));
          const input = repeated.run.mock.calls[0][0];
          expect(input.job.kind).toBe('fix');
          expect(input.task.feedback?.comments[0].body).toBe(
            unchanged ? '**Original finding**' : undefined,
          );
          expect(input.prompt.includes('**Original finding**')).toBe(unchanged);
          expect(!!input.tools?.some(({ name }) => name === 'read_source_review')).toBe(unchanged);
        } finally {
          await repeated.worker.stop();
        }
        return;
      }
      f.options.missing = undefined;
      f.remote.checks = 'passing';
      f.restart();
    }

    const verification = reviewer(f);
    try {
      await verification.worker.tick();
      await vi.waitFor(() => expect(verification.run).toHaveBeenCalledTimes(1));
      const input = verification.run.mock.calls[0][0];
      expect(input).toMatchObject({
        job: { kind: 'review', role: 'reviewer' },
        task: {
          round: held.round + 1,
          review: { id: '124', revision: { head: f.remote.head } },
          latestClarification: { text: clarification },
        },
      });
      expect(input.task.feedback?.comments).toEqual(
        route === 'conflict then CI with edited source'
          ? undefined
          : [expect.objectContaining({ id: '456', body: '**Original finding**' })],
      );
      expect(input.prompt).toContain(clarification);
      expect(f.writeAttempts).toEqual(['POST', 'POST']);
    } finally {
      await verification.worker.stop();
    }
  } finally {
    f.close();
  }
});

it('keeps the clarification of a retry received before the original draft becomes visible', async () => {
  const f = await reviewFixture();
  try {
    await f.engine.review(f.task.id);
    const clarification = 'Include the original rollout checklist';
    await f.engine.review(f.task.id, true, clarification);
    f.restart();
    expect(f.store.getTask(f.task.id).draftStart).toMatchObject({ retry: true, clarification });
    f.options.hidden = false;
    f.due();
    const { worker, run } = reviewer(f);
    try {
      await worker.tick();
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      expect(run.mock.calls[0][0]).toMatchObject({
        job: { kind: 'review' },
        task: { review: { id: '123' }, latestClarification: { text: clarification } },
      });
      expect(f.writeAttempts).toEqual(['POST']);
    } finally {
      await worker.stop();
    }
  } finally {
    f.close();
  }
});

it.each(['ambiguous', 'refused'] as const)(
  'allows open-PR retry after a deferred merge request (%s)',
  async (outcome) => {
    const f = await reviewFixture();
    try {
      if (outcome === 'refused') {
        f.options.firstPostStatus = 422;
        f.options.firstPostAccepted = false;
        await expect(f.engine.review(f.task.id)).rejects.toMatchObject({ code: 'provider_422' });
      } else await f.engine.review(f.task.id);
      const intent = f.store.getTask(f.task.id).draftStart!;
      vi.mocked(f.github.getPR).mockRejectedValueOnce(
        new AppError('provider_503', 'PR read failed'),
      );
      await f.engine.action(f.task.id, 'verify-merge');
      f.restart();
      f.options.hidden = false;
      f.due();
      const { worker, run } = reviewer(f);
      try {
        await worker.tick();
        const held = f.store.getTask(f.task.id);
        expect(held).toMatchObject({ state: 'needs_input', draftStart: { marker: intent.marker } });
        expect(held.draftStart?.mergeVerificationRequested).toBeUndefined();
        expect(run).not.toHaveBeenCalled();
        await f.engine.review(f.task.id, true);
        await worker.tick();
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
        expect(run.mock.calls[0][0]).toMatchObject({
          job: { kind: 'review' },
          task: { review: { id: '123', marker: intent.marker } },
        });
        expect(f.writeAttempts).toEqual(outcome === 'refused' ? ['POST', 'POST'] : ['POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['pending', 'verify-merge'],
  ['done', 'verify-merge'],
  ['pending', 'retry'],
  ['done', 'retry'],
  ['pending', 'retarget while waiting'],
  ['pending after refusal', 'retry'],
  ['pending', 'verify first read'],
  ['pending', 'retry first read'],
] as const)(
  'requires the original draft intent before merge verification (%s, %s)',
  async (receipt, entry) => {
    const f = await reviewFixture();
    try {
      if (receipt === 'pending after refusal') {
        f.options.firstPostStatus = 422;
        f.options.firstPostAccepted = false;
        await expect(f.engine.review(f.task.id)).rejects.toMatchObject({ code: 'provider_422' });
        await f.engine.action(f.task.id, 'resume');
        const post = f.github.postReview.bind(f.github);
        vi.spyOn(f.github, 'postReview').mockImplementationOnce(async (...args) => {
          await post(...args);
          throw new AppError('provider_502', 'The second POST succeeded without a response.');
        });
      }
      await f.engine.review(f.task.id);
      if (receipt === 'done') {
        f.options.hidden = false;
        f.options.directReadFailure = true;
        f.due();
        await f.engine.review(f.task.id);
        f.options.directReadFailure = false;
      }
      f.options.owner = 99;
      f.due();
      await expect(f.engine.review(f.task.id)).rejects.toMatchObject({
        code: 'draft_owner_changed',
      });
      const original = f.store.getTask(f.task.id);
      expect(original).toMatchObject({ state: 'needs_input', draftStart: { owner: '12' } });
      expect(original.review).toBeUndefined();
      expect(
        f.store.db
          .prepare('SELECT status FROM operations WHERE id=?')
          .get(original.draftStart!.marker),
      ).toMatchObject({ status: receipt === 'done' ? 'done' : 'pending' });

      f.reviews[0].state = 'COMMENTED';
      f.comments.push({
        id: 456,
        body: '**Published after account switch**',
        html_url: f.task.ref.url,
      });
      f.remote.state = 'merged';
      f.remote.mergeCommit = 'f'.repeat(40);
      f.restart();
      const verify = () => f.engine.action(f.task.id, 'verify-merge');
      await expect(verify()).rejects.toMatchObject({ code: 'draft_owner_changed' });
      f.options.owner = 12;
      f.remote.targetBranch = 'release';
      await expect(verify()).rejects.toMatchObject({ code: 'draft_changed' });
      expect(f.store.getTask(f.task.id)).toEqual(original);
      expect(f.store.activeJobs(f.task.id)).toHaveLength(0);

      f.remote.targetBranch = original.pr!.targetBranch;
      f.options.hidden = true;
      if (receipt === 'done') f.options.missing = 'comments';
      const firstRead = entry === 'verify first read' || entry === 'retry first read';
      if (firstRead)
        vi.mocked(f.github.getPR).mockRejectedValueOnce(
          new AppError('provider_503', 'PR read failed'),
        );
      const deferred = await (entry.startsWith('retry')
        ? f.engine.review(f.task.id, true)
        : verify());
      expect(deferred).toMatchObject({
        state: 'queued',
        draftStart: { marker: original.draftStart!.marker },
      });
      if (firstRead)
        expect(deferred.draftStart?.mergeVerificationRequested).toBe(
          entry === 'verify first read' ? 'verify' : 'retry',
        );
      else
        expect(deferred.draftStart?.mergeVerification).toEqual({
          head: f.remote.head,
          base: f.remote.base,
          start: f.remote.start,
          mergeCommit: f.remote.mergeCommit,
        });
      expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
      f.restart();
      f.options.hidden = receipt === 'done';
      f.options.missing = undefined;
      const { worker, run } = reviewer(f);
      run.mockResolvedValue({
        checkedHead: f.remote.head,
        status: 'completed',
        summary: 'Checked merge',
        verifiedCommentIds: [],
      });
      try {
        await worker.tick();
        expect(run).not.toHaveBeenCalled();
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
        if (entry === 'retarget while waiting') f.remote.targetBranch = 'release';
        f.due();
        await worker.tick();
        if (entry === 'retarget while waiting') {
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: 'needs_input',
            draftStart: { mergeVerification: { mergeCommit: f.remote.mergeCommit } },
            pr: { targetBranch: original.pr!.targetBranch },
          });
          expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
          expect(run).not.toHaveBeenCalled();
          expect(f.writeAttempts).toEqual(['POST']);
          return;
        }
        await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
        await worker.tick();
        expect(run).toHaveBeenCalledTimes(1);
        expect(run.mock.calls[0][0]).toMatchObject({
          job: { kind: 'verify_merge' },
          task: { mergedReviewId: '123', review: { id: '123' } },
        });
        expect(f.store.getTask(f.task.id).draftStart).toBeUndefined();
        expect(run.mock.calls[0][0].task.snapshot?.comments).toMatchObject([
          { id: '456', body: f.comments[0].body },
        ]);
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'needs_input',
          reason: expect.stringContaining('verified all previously published findings'),
        });
        expect(f.writeAttempts).toEqual(
          receipt === 'pending after refusal' ? ['POST', 'POST'] : ['POST'],
        );
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['verify-merge', 'original'],
  ['retry', 'original'],
  ['resume', 'original'],
  ['verify-merge', 'retargeted'],
  ['retry', 'retargeted'],
  ['resume', 'retargeted'],
  ['verify-merge', 'retargeted during verification'],
] as const)(
  'retains the original target after a definitive refusal (%s, %s)',
  async (entry, target) => {
    const f = await reviewFixture();
    try {
      f.options.firstPostStatus = 422;
      f.options.firstPostAccepted = false;
      await expect(f.engine.review(f.task.id)).rejects.toMatchObject({ code: 'provider_422' });
      const refused = f.store.getTask(f.task.id);
      expect(f.store.events(f.task.id)).toContainEqual(
        expect.objectContaining({
          type: 'operation.refused',
          data: expect.objectContaining({ operationId: refused.draftStart!.marker }),
        }),
      );
      f.remote.state = 'merged';
      f.remote.mergeCommit = 'f'.repeat(40);
      if (target === 'retargeted') f.remote.targetBranch = 'release';
      f.restart();
      const scan = vi.spyOn(f.github, 'inspectReviewStart');
      const { worker, run } = reviewer(f);
      run.mockImplementation(async () => {
        if (target === 'retargeted during verification') f.remote.targetBranch = 'release';
        return { status: 'completed', summary: 'Checked merge', checkedHead: f.remote.head };
      });
      try {
        if (entry === 'resume') {
          await f.engine.action(f.task.id, 'resume');
          await worker.tick();
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: 'needs_input',
            draftStart: { marker: refused.draftStart!.marker },
            pr: { targetBranch: refused.pr!.targetBranch },
          });
        }
        const verify = () =>
          entry === 'retry'
            ? f.engine.review(f.task.id, true)
            : f.engine.action(f.task.id, 'verify-merge');
        if (target === 'retargeted') {
          await expect(verify()).rejects.toMatchObject({ code: 'draft_changed' });
          expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: 'needs_input',
            draftStart: { marker: refused.draftStart!.marker },
            pr: { targetBranch: refused.pr!.targetBranch },
          });
          expect(run).not.toHaveBeenCalled();
        } else {
          await verify();
          expect(f.store.activeJobs(f.task.id)).toMatchObject([{ kind: 'verify_merge' }]);
          await worker.tick();
          await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
          expect(run).toHaveBeenCalledTimes(1);
          expect(run.mock.calls[0][0].task.review).toBeUndefined();
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: target === 'original' ? 'complete' : 'needs_input',
            pr: { targetBranch: refused.pr!.targetBranch },
          });
        }
        expect(scan).not.toHaveBeenCalled();
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['verify-merge', 'unsent'],
  ['retry', 'unsent'],
  ['verify-merge', 'account saved'],
  ['retry', 'account saved'],
  ['verify-merge', 'legacy'],
  ['retry', 'contradictory'],
] as const)(
  'checks durable evidence for a draft without a receipt (%s, %s)',
  async (entry, evidence) => {
    const f = await reviewFixture();
    try {
      if (evidence === 'account saved')
        vi.spyOn(f.engine.broker.outbox, 'perform').mockRejectedValueOnce(
          new AppError('provider_503', 'Interrupted before recording the write'),
        );
      else f.options.readFailure = true;
      await f.engine.review(f.task.id);
      const task = f.store.getTask(f.task.id);
      expect(task.draftStart?.owner).toBe(evidence === 'account saved' ? '12' : undefined);
      const intent = task.draftStart!;
      expect(
        f.store.db.prepare('SELECT 1 FROM operations WHERE id=?').get(intent.marker),
      ).toBeUndefined();
      if (evidence === 'legacy') {
        delete intent.ref;
        delete intent.target;
        f.store.saveTask(task);
      } else if (evidence === 'contradictory') {
        f.store.event(task.id, 'operation.started', { operationId: intent.marker });
      }
      f.remote.state = 'merged';
      f.remote.mergeCommit = 'f'.repeat(40);
      f.restart();
      const verify = () =>
        entry === 'retry'
          ? f.engine.review(task.id, true)
          : f.engine.action(task.id, 'verify-merge');
      const scan = vi.spyOn(f.github, 'inspectReviewStart');
      if (evidence === 'unsent' || evidence === 'account saved') {
        const queued = await verify();
        expect(queued).toMatchObject({ state: 'reviewing', mergeVerificationActive: true });
        expect(queued.review).toBeUndefined();
        expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'verify_merge' }]);
        const { worker, run } = reviewer(f);
        run.mockResolvedValue({
          status: 'completed',
          summary: 'Verified merge',
          checkedHead: f.remote.head,
        });
        try {
          await worker.tick();
          await vi.waitFor(() => expect(f.store.getTask(task.id).state).toBe('complete'));
          expect(run).toHaveBeenCalledTimes(1);
        } finally {
          await worker.stop();
        }
      } else {
        await expect(verify()).rejects.toMatchObject({ code: 'draft_owner_unknown' });
        expect(f.store.getTask(task.id).draftStart?.marker).toBe(intent.marker);
        expect(f.store.activeJobs(task.id)).toHaveLength(0);
      }
      expect(scan).not.toHaveBeenCalled();
      expect(f.writeAttempts).toEqual([]);
    } finally {
      f.close();
    }
  },
);

async function verifyAfterRefusedDraft(f: Awaited<ReturnType<typeof reviewFixture>>) {
  f.options.firstPostStatus = 422;
  f.options.firstPostAccepted = false;
  await expect(f.engine.review(f.task.id)).rejects.toMatchObject({ code: 'provider_422' });
  f.remote.state = 'merged';
  f.remote.mergeCommit = 'f'.repeat(40);
  await f.engine.action(f.task.id, 'verify-merge');
}

it.each([
  ['manual', 'current'],
  ['disk', 'current'],
  ['disk', 'legacy'],
  ['shutdown', 'current'],
  ['restart after claim', 'current'],
  ['manual', 'transient'],
  ['disk', 'transient'],
  ['shutdown', 'transient'],
  ['restart after claim', 'transient'],
  ['restart after claim', 'bound transient'],
  ['restart after claim', 'repaused transient'],
] as const)(
  'resumes a merge verifier without a review after %s (%s record)',
  async (pause, record) => {
    const f = await reviewFixture();
    try {
      const bound = record === 'bound transient';
      if (bound) {
        await f.engine.review(f.task.id);
        f.options.hidden = false;
        f.reviews[0].state = 'COMMENTED';
        f.comments.push({ id: 456, body: '**Original Markdown**', html_url: f.task.ref.url });
        f.due();
        await f.engine.review(f.task.id);
        f.remote.state = 'merged';
        f.remote.mergeCommit = 'f'.repeat(40);
        await f.engine.action(f.task.id, 'verify-merge');
      } else await verifyAfterRefusedDraft(f);
      if (pause === 'restart after claim') {
        expect(f.store.claim()).toMatchObject({ kind: 'verify_merge', status: 'running' });
      } else {
        const before = reviewer(f);
        before.prepare.mockImplementationOnce(async (_task, _role, signal) => {
          await new Promise<void>((resolve) =>
            signal!.addEventListener('abort', () => resolve(), { once: true }),
          );
          return '/tmp';
        });
        try {
          await before.worker.tick();
          await vi.waitFor(() => expect(before.prepare).toHaveBeenCalledTimes(1));
          if (pause === 'disk') {
            before.resources.ok = false;
            before.resources.reasons = ['Disk threshold'];
            await before.worker.tick();
          } else if (pause === 'shutdown') await before.worker.stop();
          else await f.engine.action(f.task.id, 'pause');
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: pause === 'manual' ? 'paused' : 'needs_input',
          });
          expect(before.run).not.toHaveBeenCalled();
        } finally {
          await before.worker.stop();
        }
      }
      if (record === 'legacy') {
        const saved = f.store.getTask(f.task.id);
        delete saved.mergeVerificationActive;
        f.store.saveTask(saved);
      }
      f.restart();
      const transient = record.endsWith('transient');
      if (transient)
        vi.mocked(f.github.getPR).mockRejectedValueOnce(
          new AppError('provider_503', 'Resume PR read failed'),
        );
      await f.engine.action(f.task.id, 'resume');
      if (transient) {
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'queued',
          mergeVerificationRequest: { kind: 'resume' },
        });
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
        if (record === 'repaused transient') await f.engine.action(f.task.id, 'pause');
        f.restart();
        if (record === 'repaused transient') await f.engine.action(f.task.id, 'resume');
        else f.due();
      } else expect(f.store.activeJobs(f.task.id)).toMatchObject([{ kind: 'verify_merge' }]);
      const after = reviewer(f);
      after.run.mockImplementationOnce(async ({ job, tools, onTool, onSession, onTurnUsage }) => {
        expect(job.kind).toBe('verify_merge');
        expect(tools?.some(({ name }) => name === 'read_source_review')).toBe(bound);
        if (bound) {
          expect(
            await onTool('read_source_review', { publication: 1, commentId: '456' }),
          ).toMatchObject({ markdown: expect.stringContaining('**Original Markdown**') });
        }
        const usage = {
          threadId: 'verification-thread',
          turnId: 'verification-turn',
          inputTokens: 10,
          cachedInputTokens: 0,
          outputTokens: 1,
          totalTokens: 11,
        };
        onSession(usage.threadId, usage.turnId, { ...usage, coverage: 'partial' });
        onTurnUsage?.({ ...usage, outputTokens: 2, totalTokens: 12, coverage: 'complete' });
        return {
          status: 'completed',
          summary: 'Verified merge',
          checkedHead: f.remote.head,
          verifiedCommentIds: bound ? ['456'] : [],
        };
      });
      try {
        await after.worker.tick();
        await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('complete'));
        expect(after.run).toHaveBeenCalledTimes(1);
        const runId = after.run.mock.calls[0][0].job.id;
        expect(
          f.store.db
            .prepare('SELECT turn_id, total_tokens, coverage FROM run_turn_usage WHERE run_id = ?')
            .get(runId),
        ).toEqual({ turn_id: 'verification-turn', total_tokens: 12, coverage: 'complete' });
        expect(after.run.mock.calls[0][0].task.review?.id).toBe(bound ? '123' : undefined);
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await after.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['awaiting_checks', 'current'],
  ['awaiting_plan_approval', 'current'],
  ['awaiting_checks', 'transient'],
  ['awaiting_plan_approval', 'transient'],
  ['awaiting_checks', 'repaused'],
  ['awaiting_plan_approval', 'repaused'],
  ['awaiting_checks', 'bound repaused'],
  ['awaiting_plan_approval', 'bound repaused'],
] as const)('resumes the %s gate after verification completed (%s)', async (gate, record) => {
  const f = await reviewFixture();
  try {
    const bound = record === 'bound repaused';
    if (bound) {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.reviews[0].state = 'COMMENTED';
      f.comments.push({ id: 456, body: '**Original finding**', html_url: f.task.ref.url });
      f.due();
      await f.engine.review(f.task.id);
      f.remote.state = 'merged';
      f.remote.mergeCommit = 'f'.repeat(40);
      await f.engine.action(f.task.id, 'verify-merge');
    } else await verifyAfterRefusedDraft(f);
    const task = f.store.getTask(f.task.id);
    task.policy.requireChecks = true;
    if (gate === 'awaiting_plan_approval') {
      task.kind = 'plan';
      task.policy.planApproval = 'human';
    }
    f.store.saveTask(task);
    f.remote.checks = gate === 'awaiting_checks' ? 'pending' : 'passing';
    const job = f.store.claim()!;
    await f.engine.completeJob(job, {
      status: 'completed',
      summary: 'Verified merge',
      checkedHead: f.remote.head,
      verifiedCommentIds: bound ? ['456'] : [],
    });
    f.store.saveJob({ ...job, status: 'completed' });
    expect(f.store.getTask(task.id).state).toBe(gate);
    await f.engine.action(task.id, 'pause');
    f.restart();
    if (record !== 'current') {
      vi.mocked(f.github.getPR).mockRejectedValueOnce(
        new AppError('provider_503', 'Resume PR read failed'),
      );
      await f.engine.action(task.id, 'resume');
      expect(f.store.getTask(task.id)).toMatchObject({
        state: 'queued',
        mergeVerificationRequest: { kind: 'resume' },
        resumeState: gate,
      });
      const report = f.store.getTask(task.id).verifiedMerge;
      const repaused = record.endsWith('repaused');
      if (repaused) {
        const paused = await f.engine.action(task.id, 'pause');
        expect.soft(paused.resumeState).toBe(gate);
      }
      f.restart();
      if (repaused) {
        expect((await f.engine.action(task.id, 'resume')).state).toBe(gate);
        expect(f.store.getTask(task.id).verifiedMerge).toEqual(report);
      } else f.due();
      const { worker, run } = reviewer(f);
      try {
        await worker.tick();
        expect(run).not.toHaveBeenCalled();
        expect(f.store.getTask(task.id).state).toBe(gate);
      } finally {
        await worker.stop();
      }
    } else expect((await f.engine.action(task.id, 'resume')).state).toBe(gate);
    expect(f.store.activeJobs(task.id)).toHaveLength(0);
    if (gate === 'awaiting_checks') {
      f.remote.checks = 'passing';
      await f.engine.reconcile(task.id);
    } else await f.engine.action(task.id, 'approve-plan');
    const completed = f.store.getTask(task.id);
    expect(completed.state).toBe('complete');
    expect(completed.mergeVerificationActive).toBeUndefined();
    expect(f.store.jobs(task.id).filter((item) => item.kind === 'verify_merge')).toHaveLength(1);
    expect(f.writeAttempts).toEqual(['POST']);
  } finally {
    f.close();
  }
});

it.each([
  ['review', 'resource'],
  ['verify_merge', 'resource'],
  ['review', 'manual'],
  ['verify_merge', 'manual'],
] as const)(
  'resumes the original %s after a %s pause in workspace preparation',
  async (kind, pause) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      if (kind === 'verify_merge') {
        f.reviews[0].state = 'COMMENTED';
        f.comments.push({ id: 456, body: '**Original Markdown**', html_url: f.task.ref.url });
      }
      f.due();
      await f.engine.review(f.task.id);
      if (kind === 'verify_merge') {
        f.remote.state = 'merged';
        f.remote.mergeCommit = 'f'.repeat(40);
        await f.engine.action(f.task.id, 'verify-merge');
      }
      const [first] = f.store.activeJobs(f.task.id);
      const { worker, run, prepare, resources } = reviewer(f);
      prepare.mockImplementationOnce(async (_task, _role, signal) => {
        await new Promise<void>((resolve) =>
          signal!.addEventListener('abort', () => resolve(), { once: true }),
        );
        return '/tmp';
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
        if (pause === 'resource') {
          resources.ok = false;
          resources.reasons = ['Disk threshold'];
          await worker.tick();
        } else {
          await f.engine.action(f.task.id, 'pause');
        }
        await vi.waitFor(() => {
          expect(f.store.jobs(f.task.id).find((job) => job.id === first.id)).toMatchObject({
            status: 'cancelled',
            finishedAt: expect.any(String),
          });
        });
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: pause === 'resource' ? 'needs_input' : 'paused',
          generation: first.generation + 1,
          review: { id: '123' },
        });
        if (pause === 'resource')
          expect(f.store.getTask(f.task.id).resourcePause?.generation).toBe(first.generation + 1);
        expect(run).not.toHaveBeenCalled();
        resources.ok = true;
        resources.reasons = [];
        await f.engine.action(f.task.id, 'resume');
        await worker.tick();
        await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
        await worker.tick();
        expect(run).toHaveBeenCalledTimes(1);
        const [input] = run.mock.calls[0];
        expect(input.job.kind).toBe(kind);
        expect(input.task.review?.id).toBe('123');
        if (kind === 'verify_merge')
          expect(input.task.snapshot?.comments).toMatchObject([
            { id: '456', body: f.comments[0].body },
          ]);
        expect(f.store.getTask(f.task.id).resourcePause).toBeUndefined();
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['refused', 'visible', 'admission'] as const)(
  'respects newly confirmed auto-merge conflict (%s)',
  async (when) => {
    const f = await reviewFixture();
    try {
      f.enableAutoMerge();
      if (when === 'refused') {
        f.options.firstPostAccepted = false;
        f.options.firstPostStatus = 422;
        await expect(f.engine.review(f.task.id)).rejects.toMatchObject({ code: 'provider_422' });
        await f.engine.action(f.task.id, 'resume');
        f.remote.mergeConflict = true;
        await f.engine.review(f.task.id);
        expect(f.store.getTask(f.task.id).draftStart).toBeUndefined();
        await f.engine.review(f.task.id);
        expect(f.store.activeJobs(f.task.id)).toMatchObject([{ kind: 'fix' }]);
      } else {
        await f.engine.review(f.task.id);
        f.options.hidden = false;
        f.due();
        if (when === 'visible') f.remote.mergeConflict = true;
        await f.engine.review(f.task.id);
        if (when === 'admission') {
          const { worker, prepare, run } = reviewer(f);
          prepare.mockImplementation(async () => {
            f.remote.mergeConflict = true;
            return '/tmp';
          });
          try {
            await worker.tick();
            await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
            expect(run).not.toHaveBeenCalled();
          } finally {
            await worker.stop();
          }
        }
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'needs_input',
          review: { id: '123' },
        });
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
      }
      expect(f.writeAttempts).toEqual(['POST']);
    } finally {
      f.close();
    }
  },
);

it.each(['accepted', 'not accepted', 'edited'] as const)(
  'recovers a transient GitHub publication failure with the original review ID (%s)',
  async (outcome) => {
    const f = await fixture();
    try {
      const task = f.store.getTask(f.task.id);
      task.ref = {
        provider: 'github',
        host: 'github.com',
        repo: 'test/repo',
        number: 39,
        url: 'https://github.com/test/repo/pull/39',
      };
      f.store.saveTask(task);
      await f.engine.review(task.id);
      const inReview = f.store.getTask(task.id);
      inReview.review!.authorId = '12';
      f.store.saveTask(inReview);
      const key = 'demo-review:' + inReview.review!.id;
      f.store.setSetting(key, {
        ...(await f.provider.getReview(prRef(task), inReview.review!)),
        authorId: '12',
      });
      if (outcome === 'not accepted') {
        const job = f.store.claim()!;
        vi.spyOn(f.provider, 'createComment').mockRejectedValueOnce(
          new AppError('provider_502', 'Lost add'),
        );
        await expect(
          f.engine.broker.call(job, 'add_comment', { key: 'absent', body: 'Unconfirmed add' }),
        ).rejects.toThrow();
        vi.spyOn(f.provider, 'updateSummary').mockRejectedValueOnce(
          new AppError('provider_500', 'Lost edit'),
        );
        await expect(
          f.engine.broker.call(job, 'set_summary', { body: 'Unconfirmed summary' }),
        ).rejects.toThrow();
        await f.engine.broker.call(job, 'set_summary', { body: 'Final verified summary' });
        await f.engine.completeJob(job, f.result());
        f.store.saveJob({ ...job, status: 'completed' });
      } else await f.run();
      const publish = f.provider.publish.bind(f.provider);
      const calls = vi.spyOn(f.provider, 'publish').mockImplementationOnce(async (ref, handle) => {
        if (outcome === 'accepted') await publish(ref, handle);
        throw new AppError(
          'provider_500',
          'POST /repos/test/repo/pulls/39/reviews/' + handle.id + '/events: HTTP 500 Server Error',
        );
      });
      const waiting = await f.engine.publish(task.id);
      expect(waiting.state).toBe('awaiting_publication');
      expect(waiting.publicationRetry!.retryAt).toBeGreaterThan(Date.now());
      await f.engine.publish(task.id);
      expect(calls).toHaveBeenCalledTimes(1);
      waiting.publicationRetry!.retryAt = 0;
      if (outcome === 'not accepted') {
        delete waiting.publicationRetry;
        waiting.state = 'needs_input';
        waiting.reason =
          'AppError: POST /repos/test/repo/pulls/39/reviews/' +
          inReview.review!.id +
          '/events: HTTP 500 Server Error';
      }
      f.store.saveTask(waiting);
      const restarted = new Engine(f.store, () => f.provider);
      restarted.recoverInterruptedJobs();
      if (outcome === 'edited') {
        f.store.setSetting(key, {
          ...(await f.provider.getReview(prRef(task), inReview.review!)),
          body: 'Manually edited',
        });
        await expect(restarted.publish(task.id)).rejects.toMatchObject({ code: 'draft_changed' });
        expect(calls).toHaveBeenCalledTimes(1);
      } else {
        await restarted.publish(task.id);
        expect(calls).toHaveBeenCalledTimes(outcome === 'accepted' ? 1 : 2);
        expect(
          f.store.db
            .prepare('SELECT status FROM operations WHERE id=?')
            .get(inReview.review!.marker + ':publish')?.status,
        ).toBe('done');
      }
    } finally {
      f.store.close();
    }
  },
);

const draftWrites = {
  set_summary: { body: 'New summary' },
  add_comment: { key: 'new', body: 'New note', path: 'a.ts', line: 4 },
  edit_comment: { id: '456', body: 'New note' },
  remove_comment: { id: '456', outcome: 'withdrawn', reason: 'Duplicate' },
};

it.each([
  ...Object.keys(draftWrites).flatMap((tool) =>
    (['published early', 'published late', 'merged late', 'unchanged'] as const).map(
      (change) =>
        [tool as keyof typeof draftWrites, change, change !== 'published early', false] as const,
    ),
  ),
  ...(['add_comment', 'edit_comment', 'remove_comment'] as const).flatMap((tool) => [
    [tool, 'published late', false, true] as const,
    [tool, 'published late', true, true] as const,
  ]),
  ['remove_comment', 'published late', false, false],
  ['edit_comment', 'unavailable', false, true],
  ['edit_comment', 'changed during node lookup', false, false],
] as const)(
  'checks terminal review evidence before %s (%s, parallel=%s, retry=%s)',
  async (tool, change, parallel, retry) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      if (retry) {
        const first = reviewer(f);
        try {
          await first.worker.tick();
          await vi.waitFor(() => expect(f.store.getTask(f.task.id).state).toBe('needs_input'));
        } finally {
          await first.worker.stop();
        }
        await f.engine.review(f.task.id, true);
      }
      f.restart();
      const { worker, run } = reviewer(f);
      const accepted = change === 'unchanged' || change === 'unavailable';
      const verdict = pendingResponse<unknown>();
      run.mockImplementationOnce(async (input) => {
        try {
          f.comments.push({
            id: 456,
            node_id: change === 'changed during node lookup' ? undefined : 'PRRC_456',
            body: 'Original',
            html_url: f.task.ref.url,
          });
          await input.onTool('read_review', {}, 'baseline');
          if (change === 'changed during node lookup') {
            const read = f.github.getReview.bind(f.github);
            vi.spyOn(f.github, 'getReview').mockImplementation((...args) => {
              if (args[2]?.beforeCommentWrite) {
                f.comments[0].node_id = 'PRRC_456';
                f.comments[0].body = 'Owner **finding**';
              }
              return read(...args);
            });
          }
          const getPR = vi.mocked(f.github.getPR);
          const open = getPR.getMockImplementation()!;
          if (change !== 'published early') getPR.mockImplementationOnce(open);
          getPR.mockImplementationOnce(async () => {
            if (change === 'merged late') {
              getPR.mockResolvedValueOnce({
                ...f.remote,
                state: 'merged',
                mergeCommit: 'f'.repeat(40),
              });
              await expect(input.onTool('read_review', {}, 'merged')).rejects.toMatchObject({
                code: 'draft_changed',
              });
            } else if (change === 'unavailable') {
              f.options.directReadFailure = true;
            } else if (change.startsWith('published')) {
              f.reviews[0].state = 'COMMENTED';
              if (parallel)
                expect(await input.onTool('read_review', {}, 'published')).toMatchObject({
                  status: 'published',
                });
            }
            return { ...f.remote };
          });
          const write = () => input.onTool(tool, draftWrites[tool], 'write');
          if (change === 'unavailable') {
            try {
              await expect(write()).rejects.toMatchObject({ code: 'provider_503' });
              expect(f.writeAttempts).toEqual(['POST']);
              expect(
                f.store.db
                  .prepare("SELECT id FROM operations WHERE id GLOB '*:edit_comment:*'")
                  .get(),
              ).toBeUndefined();
            } finally {
              f.options.directReadFailure = false;
            }
          }
          verdict.resolve(await write());
        } catch (error) {
          verdict.reject(error as Error);
        }
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Checked the write' };
      });
      try {
        const checked = accepted
          ? expect(verdict.promise).resolves.toBeDefined()
          : expect(verdict.promise).rejects.toMatchObject({
              code: expect.stringMatching(/draft_changed|review_not_draft/),
            });
        // Keep the rejection handled while the worker is ticking.
        const result = checked.then(
          () => null,
          (error) => error,
        );
        await worker.tick();
        const error = await result;
        if (error) throw error;
        expect(f.writeAttempts).toEqual(
          accepted ? ['POST', tool === 'set_summary' ? 'PUT' : 'POST'] : ['POST'],
        );
        if (!accepted) {
          expect(f.comments).toMatchObject([
            {
              id: 456,
              body: change === 'changed during node lookup' ? 'Owner **finding**' : 'Original',
            },
          ]);
          if (change === 'changed during node lookup')
            expect(
              f.store.db
                .prepare("SELECT id FROM operations WHERE id GLOB '*:edit_comment:*'")
                .get(),
            ).toBeUndefined();
        }
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['completed', 'publish', 'worker', undefined],
  ['completed', 'tool', 'direct', undefined],
  ['incomplete', 'tool', 'worker', undefined],
  ['completed', 'observed', 'direct', undefined],
  ['incomplete', 'observed', 'worker', undefined],
  ['completed', 'observed', 'worker', 'not accepted'],
  ['completed', 'observed', 'direct', 'accepted'],
  ['completed', 'none', 'direct', undefined],
  ['completed', 'none', 'worker', 'not accepted'],
] as const)(
  'checks observed merge before publishing a %s review (%s, %s, receipt=%s)',
  async (status, observedBy, via, pending) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const { worker, run } = reviewer(f);
      const merged = {
        ...f.remote,
        state: 'merged' as const,
        base: 'c'.repeat(40),
        start: 'c'.repeat(40),
        mergeCommit: 'f'.repeat(40),
      };
      run.mockImplementationOnce(async (input) => {
        await input.onTool('set_summary', { body: 'Reviewed' }, 'summary');
        if (observedBy === 'tool') {
          vi.mocked(f.github.getPR).mockResolvedValueOnce(merged);
          await expect(input.onTool('read_review', {}, 'observe')).rejects.toMatchObject({
            code: 'draft_changed',
          });
        }
        return { status, checkedHead: f.remote.head, summary: 'Reviewed' };
      });
      try {
        await worker.tick();
        await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
      } finally {
        await worker.stop();
      }
      if (observedBy !== 'tool')
        expect(f.store.getTask(f.task.id)).toMatchObject({
          state: 'awaiting_publication',
          review: { id: '123' },
        });
      if (pending) {
        f.options.publication = pending;
        const waiting = await f.engine.publish(f.task.id);
        expect(waiting.publicationRetry).toBeDefined();
        waiting.publicationRetry!.retryAt = 0;
        f.store.saveTask(waiting);
      }
      if (observedBy === 'publish') {
        vi.mocked(f.github.getPR).mockResolvedValueOnce(merged);
        await f.engine.publish(f.task.id).catch(() => {});
      } else if (observedBy === 'observed') {
        vi.mocked(f.github.getPR).mockResolvedValueOnce(merged);
        await expect(f.engine.broker.readReviewPR(f.store.getTask(f.task.id))).resolves.toEqual(
          merged,
        );
      }
      f.restart();
      if (via === 'worker') {
        const next = reviewer(f);
        try {
          await next.worker.tick();
        } finally {
          await next.worker.stop();
        }
      } else await f.engine.publish(f.task.id).catch(() => {});
      expect(f.writeAttempts).toEqual([
        'POST',
        'PUT',
        ...(pending ? ['POST'] : []),
        ...(observedBy === 'none' ? ['POST'] : []),
      ]);
      const published = observedBy === 'none' || pending === 'accepted';
      expect(f.reviews[0]).toMatchObject({
        id: 123,
        state: published ? 'COMMENTED' : 'PENDING',
        body: expect.stringContaining('Reviewed'),
      });
      if (pending) {
        expect(
          f.store.db.prepare("SELECT status FROM operations WHERE id GLOB '*:publish'").get(),
        ).toEqual({ status: published ? 'done' : 'pending' });
      }
      if (observedBy === 'observed' && via === 'direct' && !pending) {
        const previousWrites = f.writeAttempts.slice();
        f.reviews[0].state = 'COMMENTED';
        f.comments.push({ id: 456, body: 'Owner **finding**', html_url: f.task.ref.url });
        await f.engine.action(f.task.id, 'verify-merge').catch(() => {});
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
        Object.assign(f.remote, merged, { checks: 'passing' });
        await f.engine.action(f.task.id, 'verify-merge');
        const verification = reviewer(f);
        verification.run.mockImplementationOnce(async ({ job, onTool }) => {
          expect(job.kind).toBe('verify_merge');
          expect(
            await onTool('read_source_review', { publication: 1, commentId: '456' }),
          ).toMatchObject({ markdown: 'Owner **finding**' });
          return {
            status: 'completed',
            checkedHead: f.remote.head,
            summary: 'Verified',
            verifiedCommentIds: ['456'],
          };
        });
        try {
          await verification.worker.tick();
          await vi.waitFor(() =>
            expect(f.store.getTask(f.task.id)).toMatchObject({
              state: 'complete',
              verifiedMerge: { base: merged.base },
            }),
          );
          expect(verification.run).toHaveBeenCalledOnce();
          expect(f.writeAttempts).toEqual(previousWrites);
        } finally {
          await verification.worker.stop();
        }
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['before', 'edit_comment'],
  ['before', 'remove_comment'],
  ['stale before', 'edit_comment'],
  ['stale before', 'remove_comment'],
  ['after', 'edit_comment'],
  ['unchanged', 'edit_comment'],
  ['add before', 'edit_comment'],
  ['add before', 'remove_comment'],
  ['add stale before', 'edit_comment'],
  ['add stale after', 'edit_comment'],
  ['add stale after', 'remove_comment'],
  ['add stale after', 'publish'],
  ['add unchanged', 'edit_comment'],
] as const)('preserves a comment observed %s the receipt before %s', async (timing, tool) => {
  const f = await reviewFixture();
  try {
    await f.engine.review(f.task.id);
    f.options.hidden = false;
    f.due();
    await f.engine.review(f.task.id);
    const applied = pendingResponse<void>();
    const confirm = pendingResponse<void>();
    const inserting = timing.startsWith('add ');
    const inFlight = timing.endsWith('before');
    const acknowledge = async <T>(row: T) => {
      f.comments[0].updated_at = '2026-12-15T10:00:01Z';
      if (inserting) Object.assign(f.comments[0], { path: 'a.ts', line: 4 });
      applied.resolve();
      if (inFlight) await confirm.promise;
      return row;
    };
    if (inserting) {
      const add = f.github.createComment.bind(f.github);
      vi.spyOn(f.github, 'createComment').mockImplementationOnce(async (...args) =>
        acknowledge(await add(...args)),
      );
    } else {
      const update = f.github.updateComment.bind(f.github);
      vi.spyOn(f.github, 'updateComment').mockImplementationOnce(async (...args) =>
        acknowledge(await update(...args)),
      );
    }
    const checked = pendingResponse<void>();
    const { worker, run } = reviewer(f);
    run.mockImplementationOnce(async (input) => {
      try {
        if (!inserting)
          f.comments.push({
            id: 456,
            node_id: 'PRRC_456',
            body: 'Original',
            html_url: f.task.ref.url,
          });
        await input.onTool('read_review', {}, 'baseline');
        const write = inserting
          ? input.onTool('add_comment', { ...draftWrites.add_comment, body: 'A' }, 'first')
          : input.onTool('edit_comment', { id: '456', body: 'A' }, 'first');
        if (inFlight) await applied.promise;
        else await write;
        const id = String(f.comments[0].id);
        const edited = inserting ? f.comments[0].body.replace(/^A/, 'Human **B**') : 'Human **B**';
        try {
          if (!timing.endsWith('unchanged')) {
            const stale = { ...f.comments[0] };
            f.comments[0].body = edited;
            if (timing !== 'stale before' && !inserting)
              f.comments[0].updated_at = '2026-12-15T10:00:02Z';
            expect(await input.onTool('read_review', {}, 'owner')).toMatchObject({
              comments: [{ id, body: edited }],
            });
            f.options.directComments = [stale];
            if (timing.includes('stale'))
              await input.onTool('read_review', {}, 'replica').catch((error: unknown) => {
                expect(error).toMatchObject({ code: 'github_read_unavailable' });
              });
          }
        } finally {
          confirm.resolve();
        }
        await write;
        if (tool !== 'publish') {
          const next = input.onTool(tool, { ...draftWrites[tool], id }, 'next');
          if (timing.endsWith('unchanged')) {
            await next;
            expect(f.writeAttempts).toEqual(['POST', 'POST', 'POST']);
            expect(f.comments[0].body.split('\n\n')[0]).toBe('New note');
          } else {
            await expect(next).rejects.toMatchObject({ code: 'draft_changed' });
            expect(f.writeAttempts).toEqual(['POST', 'POST']);
            expect(f.comments).toMatchObject([{ id: Number(id), body: edited }]);
          }
        }
        checked.resolve();
      } catch (error) {
        checked.reject(error as Error);
      } finally {
        confirm.resolve();
      }
      return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Checked the comment' };
    });
    try {
      const result = checked.promise.then(
        () => null,
        (error) => error,
      );
      await worker.tick();
      const error = await result;
      if (error) throw error;
      if (tool === 'publish')
        await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
    } finally {
      await worker.stop();
    }
    if (tool === 'publish') {
      f.restart();
      const next = reviewer(f);
      try {
        await next.worker.tick();
        expect(f.reviews[0]).toMatchObject({ id: 123, state: 'PENDING' });
        expect(f.comments[0].body).toContain('Human **B**');
        expect(f.writeAttempts).toEqual(['POST', 'POST']);
        expect(next.run).not.toHaveBeenCalled();
      } finally {
        await next.worker.stop();
      }
    }
  } finally {
    f.close();
  }
});

it.each([
  ['comment', 1, 'direct'],
  ['comment', 2, 'direct'],
  ['summary', 3, 'direct'],
  ['comment', 4, 'direct'],
  ['comment', 3, 'worker'],
  ['unchanged', 2, 'worker'],
] as const)(
  'publishes only the reviewed draft (%s, PR read %s, %s)',
  async (change, point, via) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const first = reviewer(f);
      first.run.mockImplementationOnce(async ({ onTool }) => {
        await onTool('set_summary', { body: 'Reviewed' }, 'summary');
        return { status: 'completed', checkedHead: f.remote.head, summary: 'Reviewed' };
      });
      try {
        await first.worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id).state).toBe('awaiting_publication'),
        );
      } finally {
        await first.worker.stop();
      }
      f.restart();
      let reads = 0;
      vi.mocked(f.github.getPR).mockImplementation(async () => {
        if (++reads === point) {
          if (change === 'comment')
            f.comments.push({ id: 456, body: 'Human **private**', html_url: f.task.ref.url });
          if (change === 'summary') f.reviews[0].body = 'Human **private**\n\n' + tag(f.posts[0]);
        }
        return { ...f.remote };
      });
      if (via === 'direct') {
        await f.engine.publish(f.task.id).catch((error: unknown) => {
          expect(error).toMatchObject({ code: 'draft_changed' });
        });
      } else {
        const next = reviewer(f);
        try {
          await next.worker.tick();
        } finally {
          await next.worker.stop();
        }
      }
      expect(reads).toBeGreaterThanOrEqual(point);
      expect(f.writeAttempts).toEqual(['POST', 'PUT', ...(change === 'unchanged' ? ['POST'] : [])]);
      expect(f.reviews[0]).toMatchObject({
        id: 123,
        state: change === 'unchanged' ? 'COMMENTED' : 'PENDING',
      });
      if (change === 'comment')
        expect(f.comments).toMatchObject([{ id: 456, body: 'Human **private**' }]);
      if (change === 'summary') expect(f.reviews[0].body).toContain('Human **private**');
    } finally {
      f.close();
    }
  },
);

it.each([
  ['lookup', 'verify', true],
  ['lookup', 'retry', true],
  ['after ancestry', 'verify', true],
  ['lookup', 'verify', false],
] as const)(
  'keeps merge evidence read during draft recovery (%s, %s, advances=%s)',
  async (point, entry, advances) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.restart();
      f.options.hidden = false;
      f.options.pageTwo = true;
      f.due();
      const base = f.remote.base;
      const advanced = 'c'.repeat(40);
      const merged = {
        state: 'merged' as const,
        mergeCommit: 'f'.repeat(40),
        checks: 'passing' as const,
      };
      vi.mocked(f.github.targetAdvanced).mockImplementation(
        async (_ref, from, to) => from === base && to === advanced,
      );
      const pr = vi.mocked(f.github.getPR);
      if (point === 'after ancestry') {
        pr.mockResolvedValueOnce({ ...f.remote });
        pr.mockResolvedValueOnce({ ...f.remote, base: advanced, start: advanced });
      } else {
        pr.mockResolvedValueOnce({ ...f.remote });
      }
      const observedBase = advances ? advanced : base;
      pr.mockImplementationOnce(async () => {
        f.reviews[0].state = 'COMMENTED';
        f.comments.push({ id: 456, body: '**Original finding**', html_url: f.task.ref.url });
        return { ...f.remote, ...merged, base: observedBase, start: observedBase };
      });
      await f.engine.review(f.task.id);
      expect(f.store.getTask(f.task.id).review?.id).toBe('123');
      f.restart();
      Object.assign(f.remote, merged);
      const verify = () =>
        entry === 'retry'
          ? f.engine.review(f.task.id, true)
          : f.engine.action(f.task.id, 'verify-merge');
      await verify().catch((error: unknown) => {
        expect(error).toMatchObject({ code: 'merge_unconfirmed' });
      });
      if (advances) {
        expect(f.store.activeJobs(f.task.id)).toHaveLength(0);
        Object.assign(f.remote, { base: advanced, start: advanced });
        await verify();
      }
      const { worker, run } = reviewer(f);
      run.mockImplementationOnce(async ({ onTool }) => {
        expect(
          await onTool('read_source_review', { publication: 1, commentId: '456' }),
        ).toMatchObject({ markdown: '**Original finding**' });
        return {
          status: 'completed',
          checkedHead: f.remote.head,
          summary: 'Verified',
          verifiedCommentIds: ['456'],
        };
      });
      try {
        await worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id)).toMatchObject({
            state: 'complete',
            verifiedMerge: { base: observedBase },
          }),
        );
        expect(run).toHaveBeenCalledOnce();
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  [1, 'open', 'tick'],
  [2, 'old', 'verify'],
  [3, 'old', 'retry'],
  [4, 'old', 'retry'],
  [2, 'current', 'tick'],
  [0, 'old', 'tick'],
] as const)('keeps merge evidence across CI repair (%s, %s, %s)', async (point, later, entry) => {
  const f = await reviewFixture();
  try {
    await holdEarlyPublication(f);
    const base = f.remote.base;
    const advanced = 'c'.repeat(40);
    f.remote.checks = 'failing';
    vi.mocked(f.github.targetAdvanced).mockImplementation(
      async (_ref, from, to) => from === base && to === advanced,
    );
    await f.engine.review(f.task.id, true);
    expect(f.store.activeJobs(f.task.id)).toMatchObject([{ kind: 'fix' }]);

    const merged = { state: 'merged' as const, mergeCommit: 'f'.repeat(40) };
    let reads = 0;
    vi.mocked(f.github.getPR).mockImplementation(async () =>
      ++reads === point
        ? { ...f.remote, ...merged, base: advanced, start: advanced }
        : { ...f.remote },
    );
    const repair = reviewer(f);
    if (point === 0)
      repair.run.mockImplementationOnce(async () => {
        Object.assign(f.remote, merged);
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'CI repair stopped' };
      });
    try {
      await repair.worker.tick();
      await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
      expect(reads).toBeGreaterThanOrEqual(point);
      expect(repair.run).toHaveBeenCalledTimes(point === 4 || point === 0 ? 1 : 0);
    } finally {
      await repair.worker.stop();
    }

    f.restart();
    f.remote.checks = 'passing';
    if (later !== 'open') Object.assign(f.remote, merged);
    if (later === 'current') Object.assign(f.remote, { base: advanced, start: advanced });
    const check = reviewer(f);
    check.run.mockImplementationOnce(async ({ onTool }) => {
      expect(
        await onTool('read_source_review', { publication: 1, commentId: '456' }),
      ).toMatchObject({ markdown: '**Original finding**' });
      return {
        status: 'completed',
        checkedHead: f.remote.head,
        summary: 'Verified external merge',
        verifiedCommentIds: ['456'],
      };
    });
    try {
      if (entry === 'retry')
        await f.engine.review(f.task.id, true).catch((error: unknown) => {
          expect(error).toMatchObject({ code: 'merge_unconfirmed' });
        });
      if (entry === 'verify' || point === 0)
        await f.engine.action(f.task.id, 'verify-merge').catch((error: unknown) => {
          expect(error).toMatchObject({ code: 'merge_unconfirmed' });
        });
      await check.worker.tick();
      await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
      if (point !== 0 && later !== 'current') {
        expect(check.run).not.toHaveBeenCalled();
        expect(f.store.getTask(f.task.id).state).not.toBe('complete');
        Object.assign(f.remote, merged, { base: advanced, start: advanced });
        await f.engine.action(f.task.id, 'verify-merge');
        await check.worker.tick();
        await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
      }
      expect(check.run).toHaveBeenCalledTimes(1);
      expect(f.store.getTask(f.task.id)).toMatchObject({
        state: 'complete',
        verifiedMerge: { base: point === 0 ? base : advanced },
      });
      expect(f.writeAttempts).toEqual(['POST']);
    } finally {
      await check.worker.stop();
    }
  } finally {
    f.close();
  }
});

it.each([
  ['comment', 1, 'worker'],
  ['summary', 2, 'direct'],
  ['comment', 'deferred', 'worker'],
  ['unchanged', 'deferred', 'worker'],
] as const)(
  'keeps the draft checked by the reviewer at report delivery (%s, %s, %s)',
  async (change, point, via) => {
    const f = await reviewFixture();
    try {
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const edit = () => {
        if (change === 'comment')
          f.comments.push({ id: 456, body: 'Human **private**', html_url: f.task.ref.url });
        if (change === 'summary') f.reviews[0].body = 'Human **private**\n\n' + tag(f.posts[0]);
      };
      let reads = 0;
      const first = reviewer(f);
      first.run.mockImplementationOnce(async ({ onTool }) => {
        await onTool('read_review', {}, 'read');
        await onTool('set_summary', { body: 'Reviewed' }, 'summary');
        if (point === 'deferred')
          vi.mocked(f.github.getPR).mockRejectedValueOnce(
            new GitHubRetryError('github_read_unavailable', '503', Date.now() + 15000, false, 503),
          );
        else
          vi.mocked(f.github.getPR).mockImplementation(async () => {
            if (++reads === point) edit();
            return { ...f.remote };
          });
        return { status: 'completed', checkedHead: f.remote.head, summary: 'Reviewed' };
      });
      try {
        await first.worker.tick();
        await vi.waitFor(() => {
          const jobs = f.store.activeJobs(f.task.id);
          if (point === 'deferred')
            expect(jobs).toMatchObject([
              { status: 'queued', deferredResult: { status: 'completed' } },
            ]);
          else expect(jobs).toHaveLength(0);
        });
      } finally {
        await first.worker.stop();
      }
      f.restart();
      const next = reviewer(f);
      try {
        if (point === 'deferred') {
          edit();
          const [deferred] = f.store.activeJobs(f.task.id);
          f.store.saveJob({ ...deferred, notBefore: undefined });
          await next.worker.tick();
          await vi.waitFor(() => expect(f.store.activeJobs(f.task.id)).toHaveLength(0));
        } else expect(reads).toBeGreaterThanOrEqual(point);
        if (f.store.getTask(f.task.id).state === 'awaiting_publication') {
          if (via === 'direct') await f.engine.publish(f.task.id);
          else await next.worker.tick();
        }
        expect(f.reviews[0]).toMatchObject({
          id: 123,
          state: change === 'unchanged' ? 'COMMENTED' : 'PENDING',
        });
        if (change === 'comment')
          expect(f.comments).toMatchObject([{ id: 456, body: 'Human **private**' }]);
        if (change === 'summary') expect(f.reviews[0].body).toContain('Human **private**');
        expect(f.writeAttempts).toEqual([
          'POST',
          'PUT',
          ...(change === 'unchanged' ? ['POST'] : []),
        ]);
        expect(first.run).toHaveBeenCalledOnce();
        expect(next.run).not.toHaveBeenCalled();
      } finally {
        await next.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['body', 1, 'remove'],
  ['body', 1, 'publish'],
  ['body', 2, 'remove'],
  ['body', 3, 'edit'],
  ['private comment', 3, 'publish direct'],
  ['private comment', 3, 'publish'],
  ['private summary', 3, 'publish'],
  ['published', 3, 'remove'],
  ['published', 'coordinator', 'remove'],
  ['unchanged', 0, 'publish'],
  ['unchanged', 0, 'remove'],
  ['unchanged', 'normal', 'publish'],
] as const)(
  'uses observed review evidence across comment addition (%s, %s, %s)',
  async (change, point, consumer) => {
    const f = await reviewFixture();
    const publishes = consumer !== 'remove' && consumer !== 'edit';
    try {
      if (point === 'coordinator') {
        f.enableAutoMerge();
        const group = f.store.getGroup('auto-merge');
        f.store.saveGroup({ ...group, orchestrated: true, daddyState: 'active' });
        f.store.setSetting('autoMerge.session:' + group.id, false);
      }
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);
      const review = reviewer(f);
      const toolsDone = pendingResponse<void>();
      review.run.mockImplementationOnce(async ({ onTool }) => {
        try {
          const add = { ...draftWrites.add_comment, body: 'A' };
          if (point === 'coordinator' || point === 'normal')
            await onTool('add_comment', add, 'first');
          else {
            f.options.loseAddition = true;
            await expect(onTool('add_comment', add, 'first')).rejects.toMatchObject({
              code: 'provider_502',
            });
          }
          f.comments[0].updated_at = '2026-12-15T10:00:01Z';
          const stale = { ...f.comments[0] };
          const body = f.reviews[0].body;
          const observeChange = () => {
            if (change === 'body') f.comments[0].body = stale.body.replace(/^A/, 'Human **B**');
            else if (change === 'private comment')
              f.comments.push({ id: 456, body: 'Human **private**', html_url: f.task.ref.url });
            else if (change === 'private summary')
              f.reviews[0].body = 'Human **private**\n\n' + tag(f.posts[0]);
            else if (change === 'published') f.reviews[0].state = 'COMMENTED';
          };
          if (point === 'coordinator') {
            const group = f.store.getGroup('auto-merge');
            const daddy = new Daddy(
              f.engine,
              new WorkspaceRegistry(f.store, ['/tmp']),
              new TicketWorkflow(f.engine, review.workspaces),
              review.worker,
              { runSession: vi.fn() },
              () => review.resources,
              catalogue,
            );
            const job = {
              id: 'coordinator',
              groupId: group.id,
              generation: group.generation,
              trigger: 'user' as const,
              input: 'Check the review',
              status: 'running' as const,
              profile: group.daddy,
              createdAt: group.createdAt,
            };
            const read = () =>
              daddy.call(
                job,
                'read_task',
                { taskId: f.task.id },
                'read',
                new AbortController().signal,
              );
            expect(await read()).toMatchObject({ task: { review: { status: 'private_review' } } });
            observeChange();
            expect(await read()).toMatchObject({
              task: { review: { status: 'published', comments: [{ id: '457' }] } },
            });
          } else if (point !== 'normal') {
            const getReview = f.github.getReview.bind(f.github);
            let reads = 0;
            const spy = vi.spyOn(f.github, 'getReview').mockImplementation(async (...args) => {
              if (++reads === point) observeChange();
              return getReview(...args);
            });
            try {
              expect(await onTool('add_comment', add, 'retry')).toMatchObject({ id: '457' });
              expect(reads).toBe(3);
            } finally {
              spy.mockRestore();
            }
          }
          expect(f.writeAttempts).toEqual(['POST', 'POST']);
          f.options.directComments = [stale];
          f.options.directBody = body;
          f.options.directState = 'PENDING';
          if (!publishes || change === 'body') {
            await onTool('read_review', {}, 'replica').catch((error: unknown) =>
              expect(error).toMatchObject({ code: 'github_read_unavailable' }),
            );
          }
          if (!publishes) {
            const tool = consumer === 'remove' ? 'remove_comment' : 'edit_comment';
            const result = onTool(tool, { ...draftWrites[tool], id: '457' }, 'next');
            if (change === 'unchanged') {
              await expect(result).resolves.toMatchObject({ removed: '457' });
              f.options.directComments = undefined;
            } else {
              await expect(result).rejects.toMatchObject({
                code: change === 'published' ? 'github_read_unavailable' : 'draft_changed',
              });
            }
          }
          toolsDone.resolve();
        } catch (error) {
          toolsDone.reject(error as Error);
        }
        return {
          status: publishes ? 'completed' : 'incomplete',
          checkedHead: f.remote.head,
          summary: 'Reviewed',
        };
      });
      try {
        const outcome = toolsDone.promise.catch((error: unknown) => error);
        await review.worker.tick();
        const error = await outcome;
        if (error) throw error;
        await vi.waitFor(() =>
          expect(f.store.activeJobs(f.task.id).some((job) => job.status === 'running')).toBe(false),
        );
      } finally {
        await review.worker.stop();
      }
      f.restart();
      const next = reviewer(f);
      try {
        if (consumer === 'publish direct') {
          await expect(f.engine.publish(f.task.id)).rejects.toMatchObject({
            code: 'publication_unavailable',
          });
        } else if (consumer === 'publish') {
          for (const job of f.store.activeJobs(f.task.id))
            f.store.saveJob({ ...job, notBefore: undefined });
          await next.worker.tick();
        }
        if (publishes)
          expect(f.reviews[0].state).toBe(change === 'unchanged' ? 'COMMENTED' : 'PENDING');
        expect(f.writeAttempts).toEqual([
          'POST',
          'POST',
          ...(change === 'unchanged' ? ['POST'] : []),
        ]);
        if (change === 'body') expect(f.comments[0].body).toContain('Human **B**');
        if (change === 'private comment') expect(f.comments[1].body).toBe('Human **private**');
        if (change === 'private summary') expect(f.reviews[0].body).toContain('Human **private**');
      } finally {
        await next.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['pause task', 'before', 'add', 'worker', 'receipt'],
  ['pause task', 'during', 'add', 'worker', 'receipt'],
  ['pause task', 'during', 'none', 'worker', 'receipt'],
  ['pause session', 'during', 'summary', 'direct', 'receipt'],
  ['pause session', 'during', 'published', 'direct', 'receipt'],
  ['advance', 'before', 'edit', 'remove', 'receipt'],
  ['advance', 'after', 'edit', 'edit', 'receipt'],
  ['advance', 'during', 'edit', 'remove', 'lost'],
  ['advance', 'running', 'edit', 'edit', 'lost'],
  ['advance', 'during', 'published', 'remove', 'receipt'],
  ['pause then advance', 'during', 'edit', 'remove', 'receipt'],
  ['advance', 'during', 'none', 'remove', 'receipt'],
] as const)(
  'preserves native review evidence across pause and base advance (%s, %s, %s, %s, %s)',
  async (transition, order, change, consumer, addition) => {
    const f = await reviewFixture();
    try {
      f.enableAutoMerge();
      const group = f.store.getGroup('auto-merge');
      f.store.saveGroup({ ...group, orchestrated: true, daddyState: 'active' });
      f.store.setSetting('autoMerge.session:' + group.id, false);
      await f.engine.review(f.task.id);
      f.options.hidden = false;
      f.due();
      await f.engine.review(f.task.id);

      const initial = reviewer(f);
      initial.run.mockImplementationOnce(async ({ onTool }) => {
        const add = { ...draftWrites.add_comment, body: 'A' };
        if (addition === 'lost') {
          f.options.loseAddition = true;
          await expect(onTool('add_comment', add)).rejects.toMatchObject({ code: 'provider_502' });
        }
        expect(await onTool('add_comment', add)).toMatchObject({ id: '457' });
        return { status: 'completed', checkedHead: f.remote.head, summary: 'Reviewed' };
      });
      try {
        await initial.worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(f.task.id).state).toBe('awaiting_publication'),
        );
      } finally {
        await initial.worker.stop();
      }
      const makeDaddy = (review: ReturnType<typeof reviewer>) =>
        new Daddy(
          f.engine,
          new WorkspaceRegistry(f.store, ['/tmp']),
          new TicketWorkflow(f.engine, review.workspaces),
          review.worker,
          { runSession: vi.fn() },
          () => review.resources,
          catalogue,
        );
      const daddy = makeDaddy(initial);
      const read = (coordinator = daddy) =>
        coordinator.call(
          {
            id: 'coordinator',
            groupId: group.id,
            generation: group.generation,
            trigger: 'user',
            input: 'Check the review',
            status: 'running',
            profile: group.daddy,
            createdAt: group.createdAt,
          },
          'read_task',
          { taskId: f.task.id },
          'read',
          new AbortController().signal,
        );
      const advance = async () => {
        f.remote.base = f.remote.start = 'c'.repeat(40);
        await f.engine
          .reconcile(f.task.id)
          .catch((error: unknown) =>
            expect(error).toMatchObject({ code: 'github_read_unavailable' }),
          );
      };
      const movesBase = transition === 'advance' || transition === 'pause then advance';
      const interrupt = async () => {
        if (transition === 'advance') await advance();
        else if (transition === 'pause session') await daddy.pause(group.id);
        else {
          await f.engine.action(f.task.id, 'pause');
          if (transition === 'pause then advance') {
            await f.engine.action(f.task.id, 'resume');
            await advance();
          }
        }
      };

      f.comments[0].updated_at = '2026-12-15T10:00:01Z';
      const originalComment = { ...f.comments[0] };
      const originalBody = f.reviews[0].body;
      if (order === 'after' || order === 'running') await interrupt();

      const observeChange = () => {
        if (change === 'add')
          f.comments.push({ id: 456, body: 'Human **private**', html_url: f.task.ref.url });
        else if (change === 'summary')
          f.reviews[0].body = 'Human **private**\n\n' + tag(f.posts[0]);
        else if (change === 'edit')
          f.comments[0].body = originalComment.body.replace(/^A/, 'Human **B**');
        else if (change === 'published') f.reviews[0].state = 'COMMENTED';
      };
      if (order !== 'running') observeChange();

      const stale = () => {
        f.options.directComments = [originalComment];
        f.options.directBody = originalBody;
        f.options.directState = 'PENDING';
      };

      if (order === 'during') {
        const received = pendingResponse<void>();
        const release = pendingResponse<void>();
        const get = f.github.http.request.bind(f.github.http);
        const suffix =
          change === 'summary' || change === 'published' ? '/reviews/123' : '/reviews/123/comments';
        let blocked = false;
        const spy = vi.spyOn(f.github.http, 'request').mockImplementation(async (...args) => {
          const value = await get(...args);
          if (!blocked && args[0] === 'GET' && args[1].split('?')[0].endsWith(suffix)) {
            blocked = true;
            received.resolve();
            await release.promise;
          }
          return value;
        });
        const outcome = read().catch((error: unknown) => error);
        try {
          await Promise.race([
            received.promise,
            outcome.then(() => {
              throw new Error('Review read completed without waiting');
            }),
          ]);
          stale();
          await interrupt();
        } finally {
          release.resolve();
          const result = await outcome;
          spy.mockRestore();
          expect(result).toMatchObject({ code: 'stale_task' });
        }
      } else if (order !== 'running') {
        const result = await read();
        expect(result).toMatchObject({ task: { review: { status: 'private_review' } } });
        expect(JSON.stringify(result)).not.toContain('Human **');
        stale();
        if (order === 'before') await interrupt();
      }

      f.restart();
      const next = reviewer(f);
      if (transition === 'pause session') await makeDaddy(next).resume(group.id);
      else if (transition === 'pause task') await f.engine.action(f.task.id, 'resume');
      let attempted = false;
      let editError: unknown;
      next.run.mockImplementationOnce(async ({ onTool, task }) => {
        expect(task.revision?.base).toBe(f.remote.base);
        await onTool('read_review', {});
        if (order === 'running') {
          observeChange();
          const result = await read(makeDaddy(next));
          expect(result).toMatchObject({ task: { review: { status: 'private_review' } } });
          expect(JSON.stringify(result)).not.toContain('Human **');
          stale();
        }
        attempted = true;
        const tool = consumer === 'edit' ? 'edit_comment' : 'remove_comment';
        await onTool(tool, { ...draftWrites[tool], id: '457' }).catch((error: unknown) => {
          editError = error;
        });
        return { status: 'incomplete', checkedHead: f.remote.head, summary: 'Rechecked' };
      });
      try {
        if (consumer === 'direct')
          await f.engine
            .publish(f.task.id)
            .catch((error: unknown) =>
              expect(error).toMatchObject({ code: 'publication_unavailable' }),
            );
        else {
          await next.worker.tick();
          if ((movesBase && change === 'none') || order === 'running')
            await vi.waitFor(() => expect(attempted).toBe(true));
          else if (movesBase)
            await vi.waitFor(() =>
              expect(f.store.activeJobs(f.task.id).some((job) => job.status === 'running')).toBe(
                false,
              ),
            );
        }
        if (change !== 'none') {
          for (const queued of f.store.activeJobs(f.task.id)) {
            if (queued.status === 'queued' && queued.notBefore)
              f.store.saveJob({ ...queued, notBefore: new Date(0).toISOString() });
          }
          await next.worker.tick();
          if (order === 'running')
            await vi.waitFor(() => expect(editError).toMatchObject({ code: 'draft_changed' }));
        }
      } finally {
        await next.worker.stop();
      }

      expect(f.posts).toHaveLength(1);
      expect(f.store.getTask(f.task.id).review?.id).toBe('123');
      expect(f.writeAttempts).toEqual(['POST', 'POST', ...(change === 'none' ? ['POST'] : [])]);
      if (change === 'edit') expect(f.comments[0]?.body).toContain('Human **B**');
      if (change === 'add') expect(f.comments[1]?.body).toBe('Human **private**');
      if (change === 'summary') expect(f.reviews[0].body).toContain('Human **private**');
      if (order === 'running' || (movesBase && change === 'none'))
        expect(next.run).toHaveBeenCalledTimes(1);
      else expect(next.run).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  },
);

it.each([
  ...(['verify', 'retry'] as const).flatMap((action) =>
    (['none', 'PR'] as const).flatMap((failure) =>
      (['before action', 'during wait', 'private', 'owner edit'] as const).map((publication) => ({
        action,
        failure,
        publication,
        mergeAt: undefined,
      })),
    ),
  ),
  { action: 'retry', failure: 'PR then comments', publication: 'private', mergeAt: undefined },
  ...(['before action', 'during wait'] as const).flatMap((publication) =>
    (['first poll', 'comments', 'retargeted'] as const).map((mergeAt) => ({
      action: 'retry',
      failure: 'PR',
      publication,
      mergeAt,
    })),
  ),
  { action: 'retry', failure: 'none', publication: 'before action', mergeAt: 'comments' },
  { action: 'retry', failure: 'PR', publication: 'owner edit', mergeAt: 'retry after edit' },
  { action: 'retry', failure: 'PR', publication: 'before action', mergeAt: 'completion' },
  { action: 'retry', failure: 'PR', publication: 'before action', mergeAt: 'updated after resume' },
  { action: 'retry', failure: 'PR', publication: 'before action', mergeAt: 'CI read' },
  { action: 'retry', failure: 'PR', publication: 'private', mergeAt: 'lost receipt' },
  { action: 'retry', failure: 'PR then comments', publication: 'during wait', mergeAt: 'comments' },
])(
  'delivers the finished review after routing an open PR ($action, $failure, $publication, $mergeAt)',
  async ({ action, failure, publication, mergeAt }) => {
    const f = await reviewFixture();
    const { id } = f.task;
    const markdown = 'Original **finding**';
    const updated = 'Updated **after publication**';
    const retryAfterEdit = mergeAt === 'retry after edit';
    try {
      await f.engine.review(id);
      f.restart();
      f.options.hidden = false;
      f.options.pageTwo = true;
      f.due();
      await f.engine.review(id);
      const initial = reviewer(f);
      initial.run.mockImplementationOnce(async ({ onTool }) => {
        await onTool('set_summary', { body: 'Reviewed' });
        if (mergeAt !== 'completion')
          await onTool('add_comment', { key: 'note', body: markdown, path: 'a.ts', line: 4 });
        return { status: 'completed', checkedHead: f.remote.head, summary: 'Reviewed' };
      });
      try {
        await initial.worker.tick();
        await vi.waitFor(() =>
          expect(f.store.getTask(id)).toMatchObject({
            state: 'awaiting_publication',
            reviewFinished: true,
          }),
        );
      } finally {
        await initial.worker.stop();
      }
      if (publication === 'before action') f.reviews[0].state = 'COMMENTED';
      if (publication === 'owner edit') f.comments[0].body = 'Owner **edited**';
      if (failure !== 'none')
        vi.mocked(f.github.getPR).mockRejectedValueOnce(new AppError('provider_503', 'PR read'));
      const merge = () =>
        Object.assign(f.remote, {
          state: 'merged',
          checks: 'passing',
          mergeCommit: 'f'.repeat(40),
          ...(mergeAt === 'retargeted' ? { targetBranch: 'release' } : {}),
        });
      const mergeDuringComments = () => {
        f.options.onOriginalComments = undefined;
        merge();
        if (mergeAt === 'CI read') {
          const pr = { ...f.remote };
          vi.mocked(f.github.getPR).mockImplementationOnce(async (_ref, observe) => {
            observe?.(pr, pr);
            throw new AppError('provider_503', 'CI read after the merge response');
          });
        }
      };
      if (mergeAt === 'comments' && failure === 'none')
        f.options.onOriginalComments = mergeDuringComments;
      const replay = mergeAt === 'comments' && failure === 'PR' && publication === 'before action';
      const request = (async () => {
        if (action === 'verify') return f.engine.action(id, 'verify-merge');
        if (!replay) return f.engine.review(id, true, 'Keep my note');
        f.enableAutoMerge();
        const group = f.store.getGroup('auto-merge');
        f.store.saveGroup({ ...group, orchestrated: true, daddyState: 'active' });
        f.store.setSetting('autoMerge.session:' + group.id, false);
        const local = reviewer(f);
        const daddy = new Daddy(
          f.engine,
          new WorkspaceRegistry(f.store, ['/tmp']),
          new TicketWorkflow(f.engine, local.workspaces),
          local.worker,
          { runSession: vi.fn() },
          () => local.resources,
          catalogue,
        );
        try {
          const retry = () =>
            daddy.call(
              {
                id: 'coordinator',
                groupId: group.id,
                generation: group.generation,
                trigger: 'user',
                input: 'Retry the review',
                status: 'running',
                profile: group.daddy,
                createdAt: group.createdAt,
              },
              'retry_review',
              { taskId: id, clarification: 'Keep my note' },
              'retry-at-publication',
              new AbortController().signal,
            );
          const accepted = await retry();
          expect(accepted).toMatchObject({ state: 'queued' });
          await expect(retry()).resolves.toEqual(accepted);
        } finally {
          await local.worker.stop();
        }
      })();
      if (failure === 'none' && action === 'verify')
        await expect(request).rejects.toMatchObject({ code: 'merge_unconfirmed' });
      else if (failure === 'none' && publication !== 'before action')
        await expect(request).rejects.toMatchObject({ code: 'publication_pending' });
      else await request;
      if (publication === 'during wait') f.reviews[0].state = 'COMMENTED';
      f.restart();
      if (failure !== 'none') f.due();
      if (failure === 'PR then comments') {
        f.options.commentsStatus = 503;
        const interrupted = reviewer(f);
        try {
          await interrupted.worker.tick();
          expect(interrupted.run).not.toHaveBeenCalled();
          expect(f.writeAttempts).toEqual(['POST', 'PUT', 'POST']);
        } finally {
          await interrupted.worker.stop();
        }
        f.restart();
        f.options.commentsStatus = 200;
        const saved = f.store.getTask(id);
        if (saved.publicationRetry) {
          saved.publicationRetry.retryAt = 0;
          f.store.saveTask(saved);
        }
      }
      if (mergeAt === 'first poll') merge();
      if (mergeAt && failure !== 'none' && mergeAt !== 'first poll' && !retryAfterEdit) {
        if (f.store.getTask(id).state === 'queued') await f.engine.review(id);
        expect(f.store.getTask(id).state).toBe('awaiting_publication');
        if (mergeAt === 'lost receipt') {
          f.options.publication = 'accepted';
          const waiting = await f.engine.publish(id);
          expect(waiting.publicationRetry).toBeDefined();
          expect(
            f.store.db.prepare("SELECT status FROM operations WHERE id GLOB '*:publish'").get(),
          ).toEqual({ status: 'pending' });
          waiting.publicationRetry!.retryAt = 0;
          f.store.saveTask(waiting);
        }
        f.restart();
        if (mergeAt === 'updated after resume') {
          merge();
          f.comments[0].body = updated;
          await f.engine.publish(id);
        } else if (mergeAt === 'completion') {
          f.options.onOriginalComments = () => {
            if (f.store.events(id).some((event) => event.type === 'review.published'))
              mergeDuringComments();
          };
        } else f.options.onOriginalComments = mergeDuringComments;
      }
      if (mergeAt === 'CI read') {
        const interrupted = reviewer(f);
        try {
          await interrupted.worker.tick();
          expect(interrupted.run).not.toHaveBeenCalled();
        } finally {
          await interrupted.worker.stop();
        }
        f.restart();
        f.due();
      }
      const next = reviewer(f);
      let source: unknown;
      if (mergeAt && mergeAt !== 'retargeted' && !retryAfterEdit)
        next.run.mockImplementationOnce(async ({ onTool }) => {
          if (mergeAt !== 'completion')
            source = await onTool('read_source_review', { publication: 1, commentId: '457' });
          return {
            status: 'completed',
            checkedHead: f.remote.head,
            summary: 'Checked',
            verifiedCommentIds: mergeAt === 'completion' ? [] : ['457'],
          };
        });
      try {
        await vi.waitFor(async () => {
          await next.worker.tick();
          if (publication === 'owner edit' || mergeAt === 'retargeted')
            expect(f.store.getTask(id).state).toBe('needs_input');
          else expect(next.run).toHaveBeenCalledOnce();
        });
        expect(initial.run).toHaveBeenCalledOnce();
        if (mergeAt === 'retargeted') {
          expect(next.run).not.toHaveBeenCalled();
        } else if (mergeAt && !retryAfterEdit) {
          expect(next.run.mock.calls[0][0]).toMatchObject({
            job: { kind: 'verify_merge' },
            task: { review: { id: '123' }, latestClarification: { text: 'Keep my note' } },
          });
          await vi.waitFor(() =>
            expect(f.store.getTask(id)).toMatchObject({
              state: 'complete',
              verifiedMerge: { mergeCommit: f.remote.mergeCommit, base: f.remote.base },
            }),
          );
          if (mergeAt !== 'completion')
            expect(source).toMatchObject({
              markdown: expect.stringContaining(
                mergeAt === 'updated after resume' ? updated : markdown,
              ),
            });
          if (mergeAt === 'lost receipt')
            expect(
              f.store.db.prepare("SELECT status FROM operations WHERE id GLOB '*:publish'").get(),
            ).toEqual({ status: 'done' });
        } else if (publication === 'owner edit') {
          expect(next.run).not.toHaveBeenCalled();
          expect(f.reviews[0].state).toBe('PENDING');
          expect(f.comments[0].body).toBe('Owner **edited**');
        } else {
          expect(next.run.mock.calls[0][0]).toMatchObject({
            job: { kind: 'fix' },
            task: {
              review: { id: '123' },
              feedback: { comments: [{ id: '457', body: expect.stringContaining(markdown) }] },
            },
          });
        }
        expect(f.posts).toHaveLength(1);
        expect(f.writeAttempts).toEqual([
          'POST',
          'PUT',
          ...(mergeAt === 'completion' ? [] : ['POST']),
          ...(publication === 'private' ? ['POST'] : []),
        ]);
        if (retryAfterEdit) {
          f.reviews[0].state = 'COMMENTED';
          f.restart();
          await f.engine.review(id, true, 'Keep the edited note');
          const resumed = reviewer(f);
          try {
            await resumed.worker.tick();
            await vi.waitFor(() => expect(resumed.run).toHaveBeenCalledOnce());
            expect(resumed.run.mock.calls[0][0]).toMatchObject({
              job: { kind: 'review' },
              task: {
                review: { id: '124' },
                feedback: { comments: [{ id: '457', body: 'Owner **edited**' }] },
                latestClarification: { text: 'Keep the edited note' },
              },
            });
            expect(f.posts).toHaveLength(2);
          } finally {
            await resumed.worker.stop();
          }
        }
      } finally {
        await next.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each(['cooling', 'second 503', 'poll first', 'verify only'] as const)(
  'chooses the explicit retry before binding the original review (%s)',
  async (timing) => {
    const f = await reviewFixture();
    const { id } = f.task;
    try {
      await f.engine.review(id);
      f.restart();
      f.options.owner = 13;
      f.due();
      await expect(f.engine.review(id)).rejects.toMatchObject({ code: 'draft_owner_changed' });
      expect(f.store.getTask(id)).toMatchObject({
        state: 'needs_input',
        draftStart: { owner: '12' },
      });
      expect(f.store.getTask(id).review).toBeUndefined();
      f.options.owner = 12;
      f.options.hidden = false;
      f.options.pageTwo = true;
      vi.mocked(f.github.getPR).mockRejectedValueOnce(new AppError('provider_503', 'PR read'));
      await f.engine.action(id, 'verify-merge');
      f.restart();
      if (timing === 'cooling') {
        f.enableQuota();
        f.store.setSetting('github.read-backoff:github.com', {
          until: Date.now() + 15000,
          delay: 15000,
        });
      }
      if (timing !== 'cooling') {
        f.due();
        if (timing === 'poll first') await f.engine.review(id);
        if (timing === 'second 503')
          vi.mocked(f.github.getPR).mockRejectedValueOnce(new AppError('provider_503', 'PR read'));
      }
      if (timing !== 'verify only') await f.engine.review(id, true, 'Keep my note');
      f.restart();
      if (timing === 'cooling')
        f.store.setSetting('github.read-backoff:github.com', { until: 0, delay: 15000 });
      if (f.store.getTask(id).draftStart?.retryAt && f.store.getTask(id).state === 'queued') {
        const task = f.store.getTask(id);
        task.draftStart!.retryAt = 0;
        f.store.saveTask(task);
      }
      const next = reviewer(f);
      try {
        if (timing === 'verify only') {
          await next.worker.tick();
          expect(f.store.getTask(id)).toMatchObject({ state: 'needs_input' });
          expect(next.run).not.toHaveBeenCalled();
        } else {
          await vi.waitFor(async () => {
            await next.worker.tick();
            expect(next.run).toHaveBeenCalledOnce();
          });
          expect(next.run.mock.calls[0][0]).toMatchObject({
            job: { kind: 'review' },
            task: { review: { id: '123' }, latestClarification: { text: 'Keep my note' } },
          });
        }
        expect(f.writeAttempts).toEqual(['POST']);
      } finally {
        await next.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);

it.each([
  ['before retry', 'same'],
  ['during comments', 'same'],
  ['during comments', 'advanced'],
  ['during comments', 'retargeted'],
  ['while checks pending', 'same'],
  ['before CI worker', 'same'],
  ['during CI worker preparation', 'same'],
  ['during CI worker publication read', 'same'],
  ['archive commit', 'same'],
  ['archive commit', 'retargeted'],
  ['archive commit', 'open'],
  ['successor intent saved', 'same'],
  ['before successor POST', 'same'],
] as const)(
  'carries an admitted review into merge verification across the publication handoff (%s, %s)',
  async (timing, target) => {
    const f = await reviewFixture();
    const { id } = f.task;
    const clarification = 'Keep my note';
    const markdown = '**Renewed text**';
    try {
      await f.engine.review(id);
      f.restart();
      f.options.hidden = false;
      f.options.pageTwo = true;
      f.due();
      await f.engine.review(id);
      const initial = reviewer(f);
      initial.run.mockImplementationOnce(async ({ onTool }) => {
        await onTool('read_review', {});
        f.reviews[0].state = 'COMMENTED';
        f.comments.push({ id: 456, body: 'Original Markdown', html_url: f.task.ref.url });
        return { status: 'completed', checkedHead: f.remote.head, summary: 'Reviewed' };
      });
      try {
        await initial.worker.tick();
        await vi.waitFor(() => expect(f.store.getTask(id).state).toBe('needs_input'));
      } finally {
        await initial.worker.stop();
      }
      expect(f.store.getTask(id).reviewAdmission).toBeUndefined();
      const merge = () =>
        Object.assign(f.remote, {
          state: 'merged',
          checks: 'passing',
          mergeCommit: 'f'.repeat(40),
          ...(target === 'retargeted' ? { targetBranch: 'release' } : {}),
          ...(target === 'advanced' ? { base: 'c'.repeat(40), start: 'c'.repeat(40) } : {}),
        });
      const interrupted = new Error('Stopped immediately after the archive commit');
      if (timing === 'before retry') merge();
      if (timing === 'during comments') {
        vi.mocked(f.github.getPR).mockRejectedValueOnce(new AppError('provider_503', 'PR read'));
      }
      if (timing === 'while checks pending') f.remote.checks = 'pending';
      if (timing.includes('CI worker')) f.remote.checks = 'failing';
      if (timing === 'archive commit') {
        const commit = f.store.transaction.bind(f.store);
        vi.spyOn(f.store, 'transaction').mockImplementation((write) => {
          const result = commit(write);
          if (f.store.setting('review.archive:' + id + ':123')) throw interrupted;
          return result;
        });
      }
      if (timing === 'successor intent saved') {
        const save = f.store.saveTask.bind(f.store);
        vi.spyOn(f.store, 'saveTask').mockImplementation((task) => {
          save(task);
          if (task.draftStart && task.previousPublishedReview?.id === '123') throw interrupted;
        });
      }
      if (timing === 'before successor POST') {
        const inspect = f.github.inspectReviewStart.bind(f.github);
        vi.spyOn(f.github, 'inspectReviewStart').mockImplementationOnce(async (...args) => {
          const result = await inspect(...args);
          merge();
          return result;
        });
      }
      const request = f.engine.review(id, true, clarification);
      if (timing === 'archive commit' || timing === 'successor intent saved')
        await expect(request).rejects.toBe(interrupted);
      else if (timing === 'before successor POST')
        await request.catch((error: unknown) =>
          expect(error).toMatchObject({ code: 'draft_revision_changed' }),
        );
      else await request;
      if (timing === 'during comments' || timing === 'during CI worker publication read') {
        const read = f.github.getReview.bind(f.github);
        vi.spyOn(f.github, 'getReview').mockImplementationOnce(async (...args) => {
          const snapshot = await read(...args);
          merge();
          return snapshot;
        });
      }
      if (
        timing === 'while checks pending' ||
        timing === 'before CI worker' ||
        timing === 'successor intent saved' ||
        (timing === 'archive commit' && target !== 'open')
      )
        merge();
      if (timing !== 'before retry') f.comments[0].body = markdown;
      f.restart();
      if (timing === 'during comments') f.due();
      if (timing === 'before successor POST' && f.store.getTask(id).state === 'queued') f.due();
      const next = reviewer(f);
      if (timing === 'during CI worker preparation')
        next.prepare.mockImplementationOnce(async () => {
          merge();
          return '/tmp';
        });
      let source: unknown;
      next.run.mockImplementationOnce(async ({ onTool }) => {
        source = await onTool('read_source_review', { publication: 1, commentId: '456' });
        return {
          status: 'completed',
          checkedHead: f.remote.head,
          summary: 'Checked',
          verifiedCommentIds: ['456'],
        };
      });
      try {
        if (target === 'retargeted') {
          await next.worker.tick();
          await next.worker.tick();
          expect(f.store.getTask(id).state).toBe('needs_input');
          expect(next.run).not.toHaveBeenCalled();
        } else {
          await vi.waitFor(async () => {
            await next.worker.tick();
            expect(next.run).toHaveBeenCalledOnce();
          });
          const body = timing === 'before retry' ? 'Original Markdown' : markdown;
          expect(next.run.mock.calls[0][0]).toMatchObject({
            job: { kind: target === 'open' ? 'review' : 'verify_merge' },
            task: {
              review: { id: target === 'open' ? '124' : '123' },
              latestClarification: { text: clarification },
            },
          });
          if (target !== 'open')
            await vi.waitFor(() =>
              expect(f.store.getTask(id)).toMatchObject({
                state: 'complete',
                verifiedMerge: { mergeCommit: f.remote.mergeCommit, base: f.remote.base },
              }),
            );
          await vi.waitFor(() => expect(source).toMatchObject({ markdown: body }));
        }
        expect(f.posts).toHaveLength(target === 'open' ? 2 : 1);
      } finally {
        await next.worker.stop();
      }
    } finally {
      f.close();
    }
  },
);
