import { pauseSessionWork, restoreSessionWork } from '../src/core/session-pause.js';
import { backup } from 'node:sqlite';
import { Engine } from '../src/core/engine.js';
import { ArcadiaProvider } from '../src/providers/arcadia.js';
import { ArcBridge } from '../src/integrations/arcadia.js';
import { DemoRuntime } from '../src/runtime/demo.js';
import { Worker } from '../src/runtime/worker.js';
import { AppError, now, prRef, type ReviewGroup } from '../src/core/types.js';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, Workspaces } from '../src/runtime/workspaces.js';
import { allRepositories } from '../src/modules/repositories/index.js';
import { fixture } from './helpers.js';
import { findingVersion } from '../src/core/review-decisions.js';
import { Store } from '../src/core/store.js';
import { describe, it, expect, vi } from 'vitest';
import { GitHubProvider } from '../src/providers/github.js';
import { GitLabProvider } from '../src/providers/gitlab.js';
import { ProviderHttp, type Fetch } from '../src/providers/http.js';
import { parsePR, tag, type ReviewProvider } from '../src/providers/provider.js';
import type { PullRequest, ReviewHandle, ReviewSnapshot } from '../src/core/types.js';
const revision = {
  head: 'a'.repeat(40),
  base: 'b'.repeat(40),
  start: 'c'.repeat(40),
};
const ref = parsePR('https://github.com/acme/service/pull/12');
function transport(
  handler: (path: string, method: string, body: Record<string, unknown>) => unknown,
) {
  const spy = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url)),
      method = init?.method ?? 'GET';
    const result = await handler(
      u.pathname + u.search,
      method,
      init?.body ? JSON.parse(String(init.body)) : {},
    );
    return result instanceof Response
      ? result
      : new Response(JSON.stringify(result), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
  });
  return spy as typeof spy & Fetch;
}
describe('GitHub draft review contract', () => {
  it('does not adopt another account’s review based only on a matching marker', async () => {
    const http = transport((path) =>
      path === '/user' ? { id: 7 } : [{ id: 44, body: tag('daddyloop:t:1'), user: { id: 999 } }],
    );
    expect(
      await new GitHubProvider('github.com', 'fake', http).findReview(ref, 'daddyloop:t:1'),
    ).toBeUndefined();
  });
  it('creates a pending review on an explicit revision and publishes as COMMENT', async () => {
    const calls: { method: string; body: Record<string, unknown> }[] = [];
    const http = transport((path, method, body) => {
      if (path === '/user') return { id: 7 };
      if (method === 'GET') return [];
      calls.push({ method, body });
      return {
        id: 33,
        node_id: 'PRR_33',
        commit_id: revision.head,
        user: { id: 7 },
        body: body.body,
        state: 'PENDING',
      };
    });
    const provider = new GitHubProvider('github.com', 'fake', http);
    const review = await provider.createReview(ref, revision, 'daddyloop:task:1');
    expect(calls[0].body).toEqual({
      commit_id: revision.head,
      body: 'Review in progress.\n\n<!-- daddyloop:task:1 -->',
    });
    expect(calls[0].body).not.toHaveProperty('event');
    await provider.publish(ref, review);
    expect(calls[1].body).toEqual({ event: 'COMMENT' });
  });
  it('uses the pending review comment node for edits and removals on GitHub Enterprise', async () => {
    const review = { id: '33', nodeId: 'PRR_33', marker: 'service', revision };
    const item = { id: '4686809856', nodeId: 'PRRC_opaque', body: 'Original', url: ref.url };
    const recorded: string[] = [];
    const http = transport((path, method, body) => {
      expect([method, path]).toEqual(['POST', '/api/graphql']);
      const input = (body.variables as { input: Record<string, string> }).input;
      recorded.push(String(body.query));
      if (input.body) {
        expect(input.pullRequestReviewCommentId).toBe(item.nodeId);
        return {
          data: {
            updatePullRequestReviewComment: {
              pullRequestReviewComment: { id: item.nodeId, body: input.body, url: item.url },
            },
          },
        };
      }
      expect(input.id).toBe(item.nodeId);
      return {
        data: { deletePullRequestReviewComment: { clientMutationId: input.clientMutationId } },
      };
    });
    const provider = new GitHubProvider('ghe.example', 'fake', http);
    expect(await provider.updateComment(ref, review, item.id, '**Rechecked**', item)).toMatchObject(
      { id: item.id, body: '**Rechecked**' },
    );
    await provider.deleteComment(ref, review, item.id, item);
    expect(recorded[0]).toContain('updatePullRequestReviewComment');
    expect(recorded[1]).toContain('deletePullRequestReviewComment');
  });
  it('creates inline comments inside the pending review without flattening Markdown', async () => {
    let input: Record<string, unknown> = {};
    const http = transport((_path, _method, body) => {
      input = (body.variables as { input: Record<string, unknown> }).input;
      return {
        data: {
          addPullRequestReviewThread: {
            thread: {
              comments: {
                nodes: [
                  {
                    databaseId: 1,
                    body: input.body,
                    url: ref.url,
                    path: input.path,
                    line: input.line,
                  },
                ],
              },
            },
          },
        },
      };
    });
    const provider = new GitHubProvider('github.com', 'fake', http),
      review: ReviewHandle = {
        id: '33',
        nodeId: 'PRR_33',
        marker: 'daddyloop:task:1',
        revision,
      };
    const body = 'See [contract](https://example.com).\n```suggestion\nreturn null;\n```';
    await provider.createComment(ref, review, body, 'R1', {
      path: 'old name.ts',
      line: 9,
      startLine: 7,
      side: 'LEFT',
    });
    expect(input.pullRequestReviewId).toBe('PRR_33');
    expect(input.body).toBe(`${body}\n\n<!-- R1 -->`);
    expect(input.startSide).toBe('LEFT');
  });
  it.each([
    [false, 'dirty', true],
    [null, 'unknown', false],
    [true, 'blocked', false],
    [true, 'behind', false],
    [true, 'unstable', false],
  ] as const)(
    'distinguishes GitHub conflict from other merge blockers (%s, %s)',
    async (mergeable, state, conflict) => {
      const http = transport((path) => {
        if (path.includes('/pulls/'))
          return {
            head: { sha: revision.head },
            base: { sha: revision.base, ref: 'main' },
            state: 'open',
            mergeable,
            mergeable_state: state,
          };
        if (path === '/repos/acme/service/git/ref/heads/main')
          return { ref: 'refs/heads/main', object: { type: 'commit', sha: revision.base } };
        return path.includes('/status') ? { statuses: [] } : { check_runs: [] };
      });
      expect((await new GitHubProvider('github.com', 'fake', http).getPR(ref)).mergeConflict).toBe(
        conflict,
      );
    },
  );
  it('pins an open PR to the live target ref and keeps the historical base after closure', async () => {
    const tip = 'c'.repeat(40);
    let state = 'open';
    const http = transport((path) => {
      if (path.includes('/pulls/'))
        return {
          head: { sha: revision.head },
          base: { ref: 'release/v1', sha: revision.base },
          state,
          merged: state === 'closed',
        };
      if (path.endsWith('/git/ref/heads/release/v1'))
        return { ref: 'refs/heads/release/v1', object: { type: 'commit', sha: tip } };
      return path.includes('/status') ? { statuses: [] } : { check_runs: [] };
    });
    const github = new GitHubProvider('github.com', 'fake', http);
    expect(await github.getPR(ref)).toMatchObject({ base: tip, start: tip, head: revision.head });
    state = 'closed';
    expect(await github.getPR(ref)).toMatchObject({
      base: revision.base,
      start: revision.base,
      state: 'merged',
    });
    expect(http.mock.calls.filter(([url]) => String(url).includes('/git/ref/'))).toHaveLength(1);
  });
  it('keeps identically named checks from distinct GitHub workflows', async () => {
    const http = transport((path) => {
      if (path.includes('/pulls/'))
        return {
          head: { sha: revision.head },
          base: { sha: revision.base, ref: 'main' },
          state: 'open',
        };
      if (path === '/repos/acme/service/git/ref/heads/main')
        return { ref: 'refs/heads/main', object: { type: 'commit', sha: revision.base } };
      if (path.includes('/status')) return { statuses: [] };
      return {
        check_runs: [
          { name: 'test', check_suite: { id: 1 }, status: 'completed', conclusion: 'success' },
          { name: 'test', check_suite: { id: 2 }, status: 'in_progress' },
        ],
      };
    });
    expect((await new GitHubProvider('github.com', 'fake', http).getPR(ref)).checks).toBe(
      'pending',
    );
  });
  it('does not infer success from a failed or stale CI run', async () => {
    const http = transport((path) => {
      if (path === '/repos/acme/service/pulls/12')
        return {
          title: 'Fix',
          body: '',
          head: {
            sha: revision.head,
            ref: 'feature',
            repo: { clone_url: 'https://github.com/acme/service.git' },
          },
          base: { sha: revision.base, ref: 'main' },
          state: 'open',
        };
      if (path === '/repos/acme/service/git/ref/heads/main')
        return { ref: 'refs/heads/main', object: { type: 'commit', sha: revision.base } };
      if (path.includes('/status')) return { statuses: [{ context: 'unit', state: 'failure' }] };
      return {
        check_runs: [{ name: 'lint', status: 'completed', conclusion: 'success' }],
        total_count: 1,
      };
    });
    expect((await new GitHubProvider('github.com', 'fake', http).getPR(ref)).checks).toBe(
      'failing',
    );
  });
});
describe('GitLab draft notes contract', () => {
  const ref = parsePR('https://gitlab.example.com/team/subgroup/service/-/merge_requests/9');
  const review: ReviewHandle = {
    id: '5',
    marker: 'daddyloop:t:1',
    revision,
    authorId: '7',
    baselineNoteId: 100,
  };
  it('encodes nested workspace paths and attaches the correct three diff SHAs', async () => {
    let received: Record<string, unknown> = {},
      url = '';
    const http = transport((path, _method, body) => {
      url = path;
      received = body;
      return { id: 6, note: body.note, position: body.position };
    });
    await new GitLabProvider(ref.host, 'fake', http).createComment(
      ref,
      review,
      'Repro',
      'daddyloop:t:1:comment:R1',
      { path: 'new.ts', oldPath: 'old.ts', line: 4, side: 'LEFT' },
    );
    expect(url).toContain('team%2Fsubgroup%2Fservice');
    expect(received.position).toMatchObject({
      head_sha: revision.head,
      base_sha: revision.base,
      start_sha: revision.start,
      old_line: 4,
      old_path: 'old.ts',
      new_path: 'new.ts',
    });
  });
  it('publishes only tracked notes with summary last, never bulk_publish', async () => {
    const writes: string[] = [];
    const http = transport((path, method) => {
      if (method === 'GET')
        return [
          { id: 5, note: tag(review.marker) },
          { id: 6, note: tag(`${review.marker}:comment:R1`) },
        ];
      writes.push(path);
      return {};
    });
    await new GitLabProvider(ref.host, 'fake', http).publish(ref, review);
    expect(writes.map((p) => p.split('/').slice(-2).join('/'))).toEqual(['6/publish', '5/publish']);
    expect(writes.join()).not.toContain('bulk_publish');
  });
  it('does not publish unrelated human drafts', async () => {
    const http = transport(() => [
      { id: 5, note: tag(review.marker) },
      { id: 9, note: 'unrelated note' },
    ]);
    await expect(
      new GitLabProvider(ref.host, 'fake', http).publish(ref, review),
    ).rejects.toMatchObject({ code: 'untracked_drafts' });
    expect(http).toHaveBeenCalledTimes(1);
  });
  it('detects partial publication and never releases it as a complete review', async () => {
    const http = transport((path) =>
      path.includes('draft_notes')
        ? [{ id: 5, note: tag(review.marker) }]
        : [
            {
              id: 101,
              author: { id: 7 },
              body: tag(`${review.marker}:comment:R1`),
            },
          ],
    );
    const result = await new GitLabProvider(ref.host, 'fake', http).getReview(ref, review);
    expect(result.status).toBe('partial');
  });
  it('stops on untracked native additions rather than silently dropping them', async () => {
    const http = transport((path) =>
      path.includes('draft_notes')
        ? []
        : [
            { id: 101, author: { id: 7 }, body: tag(review.marker) },
            { id: 102, author: { id: 7 }, body: 'An extra human note' },
          ],
    );
    expect((await new GitLabProvider(ref.host, 'fake', http).getReview(ref, review)).status).toBe(
      'partial',
    );
  });
});
it('paginates all comments and never follows a provider redirect with credentials', async () => {
  const http = transport((path) =>
    /[?&]page=1(?:&|$)/.test(path)
      ? Array.from({ length: 100 }, (_, id) => ({ id }))
      : [{ id: 100 }],
  );
  const client = new ProviderHttp('https://api.github.com', { Authorization: 'fake' }, http);
  expect(await client.pages('/comments')).toHaveLength(101);
  expect(http.mock.calls[0][1]?.redirect).toBe('error');
});
it('rejects malformed PR URLs, credentials and path traversal', () => {
  for (const url of [
    'http://github.com/a/b/pull/1',
    'https://token@github.com/a/b/pull/1',
    'https://github.com/a/b/pull/0',
    'https://github.com/a/b/pull/1?token=x',
    'https://github.com/a/b/pull/1#discussion',
  ])
    expect(() => parsePR(url)).toThrow();
  expect(parsePR('https://gitlab.com/a/b/c/-/merge_requests/1').repo).toBe('a/b/c');
});

it('uses a permitted merge method and submits exactly the reviewed head to GitHub', async () => {
  const http = transport((path, method, body) => {
    if (method === 'GET' && path === '/repos/acme/service')
      return { allow_squash_merge: false, allow_merge_commit: false, allow_rebase_merge: true };
    expect([method, path, body]).toEqual([
      'PUT',
      '/repos/acme/service/pulls/12/merge',
      { sha: revision.head, merge_method: 'rebase' },
    ]);
    return { merged: true, sha: 'merged-commit' };
  });
  const write = await new GitHubProvider('github.com', 'fake', http).prepareMerge(ref);
  await expect(write(revision.head)).resolves.toBe('merged-commit');
});

it('shares GitHub quota deadlines across provider instances and permits ordinary forbidden responses to be handled separately', async () => {
  const store = new Store(':memory:');
  const reset = Math.ceil(Date.now() / 1000) + 120;
  const limited = transport(
    () =>
      new Response('{"message":"API rate limit exceeded"}', {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) },
      }),
  );
  const normal = transport(
    () => new Response('{"message":"Resource not accessible by integration"}', { status: 403 }),
  );
  try {
    const a = new GitHubProvider('github.com', 'fake', limited, store);
    await expect(a.http.request('GET', '/user')).rejects.toMatchObject({
      code: 'github_rate_limit',
      until: reset * 1000 + 1000,
      refusedWrite: false,
    });
    const b = new GitHubProvider('github.com', 'fake', normal, store);
    await expect(b.http.request('PUT', '/repos/a/b')).rejects.toMatchObject({
      code: 'github_rate_limit',
      refusedWrite: true,
    });
    expect(normal).not.toHaveBeenCalled();
    vi.useFakeTimers();
    vi.setSystemTime(reset * 1000 + 2000);
    await expect(b.http.request('GET', '/user')).rejects.toMatchObject({ code: 'provider_403' });
    expect(normal).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    store.close();
  }
});

it('persists backoff for transient GitHub reads and does not treat a failed mutation as a safe retry', async () => {
  const store = new Store(':memory:');
  const calls = vi.fn(
    () =>
      new Response('temporarily unavailable', { status: 503, headers: { 'retry-after': '35' } }),
  );
  const p = new GitHubProvider('github.com', 'fake', transport(calls), store);
  try {
    await expect(p.http.request('POST', '/graphql', {})).rejects.toMatchObject({
      code: 'provider_503',
    });
    const start = Date.now();
    await expect(p.http.request('GET', '/repos/test/repo')).rejects.toMatchObject({
      code: 'github_read_unavailable',
      refusedWrite: false,
    });
    const deadline = store.setting<{ until: number }>('github.read-backoff:github.com')!.until;
    expect(deadline).toBeGreaterThanOrEqual(start + 35000);
    const afterRestart = new GitHubProvider('github.com', 'fake', transport(calls), store);
    await expect(afterRestart.http.request('POST', '/graphql', {})).rejects.toMatchObject({
      code: 'github_read_unavailable',
      until: deadline,
      refusedWrite: true,
    });
    expect(calls).toHaveBeenCalledTimes(2);
  } finally {
    store.close();
  }
});

it('keeps the native GitHub range in the version of a published finding', async () => {
  const review = { id: '33', marker: 'review', revision };
  let start = 5;
  const http = transport((path) =>
    path.includes('/comments')
      ? [{ id: 19, body: 'Same finding', path: 'file.ts', line: 10, start_line: start }]
      : { id: 33, state: 'COMMENTED', commit_id: revision.head, user: { id: 7 } },
  );
  const provider = new GitHubProvider(ref.host, 'fake', http);
  const before = (await provider.getReview(ref, review)).comments[0];
  start = 8;
  const after = (await provider.getReview(ref, review)).comments[0];
  expect(before.location).toMatchObject({ startLine: 5, line: 10 });
  expect(after.location).toMatchObject({ startLine: 8, line: 10 });
  expect(findingVersion(after)).not.toBe(findingVersion(before));
});

it('reads a merged GitLab fork with separate source and target clone URLs', async () => {
  const mr = parsePR('https://gitlab.com/team/target/-/merge_requests/9');
  const project = (id: number) => `https://gitlab.com/team/project-${id}.git`;
  let diffHead = revision.base;
  const http = transport((path) => {
    if (path.endsWith('/projects/22')) return { http_url_to_repo: project(22) };
    if (path.endsWith('/projects/33')) return { http_url_to_repo: project(33) };
    return {
      sha: revision.head,
      diff_refs: { head_sha: diffHead, base_sha: revision.base, start_sha: revision.start },
      source_project_id: 22,
      target_project_id: 33,
      state: 'merged',
      source_branch: 'worker',
      target_branch: 'main',
      merge_commit_sha: 'd'.repeat(40),
      head_pipeline: null,
    };
  });
  const provider = new GitLabProvider(mr.host, 'fake', http);
  await expect(provider.getPR(mr)).rejects.toMatchObject({ code: 'diff_unavailable' });
  diffHead = revision.head;
  expect(await provider.getPR(mr)).toMatchObject({
    ...revision,
    cloneUrl: project(22),
    targetCloneUrl: project(33),
    branch: 'worker',
    mergeCommit: 'd'.repeat(40),
  });
});

it('prepares a merged GitLab fork on its source head and fetches the result from the target', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daddyloop-gitlab-fork-'));
  const source = join(dir, 'source'),
    target = join(dir, 'target');
  mkdirSync(source);
  const f = await fixture();
  try {
    const commit = (cwd: string, subject: string) =>
      git(
        [
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=test@local',
          'commit',
          '--allow-empty',
          '-m',
          subject,
        ],
        cwd,
      );
    await git(['init'], source);
    await commit(source, 'H1');
    const base = await git(['rev-parse', 'HEAD'], source);
    await commit(source, 'H2');
    const head = await git(['rev-parse', 'HEAD'], source);
    await git(['clone', source, target], dir);
    // The integration object exists only in the target project.
    await commit(target, 'Integrated result');
    const mergeCommit = await git(['rev-parse', 'HEAD'], target);
    await expect(git(['cat-file', '-t', mergeCommit], source)).rejects.toThrow();
    const sourceUrl = 'https://gitlab.com/team/fork.git';
    const targetUrl = 'https://gitlab.com/team/target.git';
    const gitlab = parsePR('https://gitlab.com/team/target/-/merge_requests/9');
    const http = transport((path) => {
      if (path.endsWith('/projects/22')) return { http_url_to_repo: sourceUrl };
      if (path.endsWith('/projects/33')) return { http_url_to_repo: targetUrl };
      return {
        sha: head,
        diff_refs: { head_sha: head, base_sha: base, start_sha: base },
        source_project_id: 22,
        target_project_id: 33,
        state: 'merged',
        source_branch: 'worker',
        target_branch: 'main',
        merge_commit_sha: mergeCommit,
        head_pipeline: null,
      };
    });
    const provider = new GitLabProvider(gitlab.host, 'fake', http);
    const pr = await provider.getPR(gitlab);
    const repositories = allRepositories();
    const transportModule = repositories.get('gitlab').git!;
    const credentials = vi.spyOn(transportModule, 'environment').mockImplementation((remote) => ({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.file://${remote.url === targetUrl ? target : source}.insteadOf`,
      GIT_CONFIG_VALUE_0: remote.url,
    }));
    try {
      const task = { ...f.task, ref: gitlab, repoPath: source, revision: pr, pr };
      const reviewer = await new Workspaces(join(dir, 'data'), repositories).prepare(
        task,
        'reviewer',
      );
      expect(await git(['rev-parse', 'HEAD'], reviewer)).toBe(head);
      expect(await git(['cat-file', '-t', mergeCommit], reviewer)).toBe('commit');
      expect(pr.cloneUrl).toBe(sourceUrl);
      expect(credentials.mock.calls.map(([remote]) => remote.url)).toEqual([targetUrl]);
    } finally {
      credentials.mockRestore();
    }
  } finally {
    f.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(
  ['gitlab', 'arcadia', 'github'].flatMap((vcs) =>
    [
      'unchanged',
      'edited before review',
      'edited during review',
      'omitted before review',
      'omitted during review',
      'omitted before publication',
      ...(vcs === 'github'
        ? []
        : ['edited at draft publication check', 'missing at draft publication check']),
      ...(vcs === 'arcadia'
        ? ['edited inside adapter publication check', 'missing inside adapter publication check']
        : []),
    ].map((phase) => ({ vcs, phase })),
  ),
)(
  'checks the previous $vcs publication beside a new draft with the finding $phase',
  async ({ vcs, phase }) => {
    const f = await fixture();
    const workspaces = new Workspaces('/tmp');
    const task = f.store.getTask(f.task.id);
    const target = {
      ...task.revision!,
      head: 'e'.repeat(40),
      ...(vcs === 'arcadia' && { revisionId: '2' }),
    };
    const authorId = vcs === 'arcadia' ? 'worker' : '7';
    const old: ReviewHandle = {
      id: '10',
      authorId,
      marker: 'daddyloop:old',
      nodeId: '1',
      baselineNoteId: 8,
      revision: { ...task.revision!, ...(vcs === 'arcadia' && { revisionId: '1' }) },
    };
    task.ref.provider = vcs;
    const exact = 'Current wording\n\n```ts\ncheck();\n```\n' + tag(old.marker + ':comment:old');
    const edited = 'Replaced Markdown without the marker.\n\n```ts\ncheckAgain();\n```';
    let wording = exact;
    let omitted = false;
    let recovered = false;
    let oldFindingDraft = false;
    let otherDraft = false;
    let next: ReviewHandle | undefined;
    let nextPublished = false;
    const note = (id: number, body: string, draft: boolean) => ({
      id,
      body,
      content: body,
      is_draft: draft,
      author: { id: 7, name: 'worker' },
    });
    const notes = () => [
      note(10, tag(old.marker), false),
      ...(omitted ? [] : [note(11, wording, oldFindingDraft)]),
      ...(next ? [note(-20, tag(next.marker), !nextPublished)] : []),
      ...(otherDraft ? [note(vcs === 'gitlab' ? 11 : -21, 'Foreign draft', true)] : []),
    ];
    const http = transport((path, method) => {
      if (vcs === 'github') {
        if (method === 'POST' && path.endsWith('/reviews/20/events')) {
          nextPublished = true;
          return {};
        }
        expect(method).toBe('GET');
        if (path.includes('/reviews/10/comments'))
          return omitted ? [] : [{ ...note(11, wording, false), html_url: task.ref.url }];
        if (path.includes('/reviews/20/comments')) return [];
        const handle = path.endsWith('/reviews/10') ? old : next!;
        return {
          id: Number(handle.id),
          user: { id: 7 },
          commit_id: handle.revision.head,
          state: handle === old || nextPublished ? 'COMMENTED' : 'PENDING',
          body: tag(handle.marker),
        };
      }
      if (method === 'PUT' && path.endsWith('/draft_notes/-20/publish')) {
        nextPublished = true;
        return {};
      }
      expect(method).toBe('GET');
      return notes().filter((n) => n.is_draft === path.includes('draft_notes'));
    });
    const bridge = new ArcBridge();
    vi.spyOn(bridge, 'api').mockImplementation(async <T>(args: string[]) => {
      if (args[0] === 'draft-comment' && args[1] === 'publish') {
        expect(args[2]).toBe('--comment-for-review-ids=-20');
        nextPublished = true;
        return {} as T;
      }
      expect(args[1]).toBe('comments');
      return (args[0] === 'pr' ? notes() : []) as T;
    });
    const native =
      vcs === 'arcadia'
        ? new ArcadiaProvider(bridge)
        : vcs === 'github'
          ? new GitHubProvider('github.com', 'fake', http)
          : new GitLabProvider('gitlab.example.com', 'fake', http);
    const snapshot = await native.getReview(prRef(task), old);
    expect(snapshot.status).toBe('published');
    f.engine.setFeedback(task, snapshot, old);
    f.store.setSetting('demo-pr:1', { ...task.pr, ...target });
    task.revision = target;
    task.pr = { ...task.pr!, ...target };
    f.store.saveTask(task);
    f.store.event(task.id, 'review.published', { reviewId: old.id, handle: old, snapshot });
    vi.spyOn(f.provider as ReviewProvider, 'createReview').mockImplementation(
      async (_ref, revision, marker) => {
        next = {
          id: vcs === 'github' ? '20' : '-20',
          marker,
          revision,
          authorId,
          nodeId: '2',
          baselineNoteId: 11,
        };
        return next;
      },
    );
    vi.spyOn(f.provider, 'getReview').mockImplementation(native.getReview.bind(native));
    vi.spyOn(f.provider, 'publish').mockImplementation(native.publish.bind(native));
    vi.spyOn(workspaces, 'assertReviewerReady').mockResolvedValue();
    vi.spyOn(workspaces, 'prepare').mockResolvedValue('/tmp');
    if (phase === 'omitted before review') omitted = true;
    if (phase === 'edited before review') wording = edited;
    const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
      expect(input.task.revision?.head).toBe(target.head);
      expect(input.task.feedback?.comments).toEqual(
        snapshot.comments.map((comment) => ({ ...comment, body: wording })),
      );
      if (phase === 'edited during review') wording = edited;
      if (phase === 'omitted during review' && !recovered) omitted = true;
      return {
        status: 'completed' as const,
        summary: 'Verified',
        checkedHead: target.head,
        verifiedCommentIds:
          phase === 'unchanged' ||
          phase.endsWith('publication') ||
          phase.endsWith('publication check') ||
          recovered
            ? snapshot.comments.map((c) => c.id)
            : [],
      };
    });
    const worker = new Worker(f.engine, workspaces, { run }, new DemoRuntime(), () => ({
      ok: true,
      reasons: [],
      diskAvailableGiB: 20,
      diskUsedPercent: 20,
      memoryAvailableGiB: 10,
      memoryTotalGiB: 20,
    }));
    try {
      await worker.tick();
      const changed = phase !== 'unchanged';
      const omissionBeforePublish = phase === 'omitted before publication';
      const editAtPublish = phase.endsWith('publication check');
      await vi.waitFor(() =>
        expect(f.store.getTask(task.id).state).toBe(
          changed && !omissionBeforePublish && !editAtPublish
            ? 'needs_input'
            : 'awaiting_publication',
        ),
      );
      const firstRuns = phase === 'omitted before review' ? 0 : 1;
      expect(run).toHaveBeenCalledTimes(firstRuns);
      if (changed) {
        if (omissionBeforePublish || editAtPublish) {
          if (omissionBeforePublish) omitted = true;
          else {
            const read = native.getReview.bind(native);
            let draftReads = 0;
            const reveal = phase.includes('adapter') ? 2 : 1;
            const nativeRead = vi.spyOn(native, 'getReview').mockImplementation((...args) => {
              if (args[1].id === next!.id && ++draftReads === reveal) {
                if (phase.startsWith('missing')) omitted = true;
                else wording = edited;
              }
              return read(...args);
            });
            vi.mocked(f.provider.getReview).mockImplementation((...args) => nativeRead(...args));
          }
          await f.engine.publish(task.id);
          expect(f.store.getTask(task.id).state).toBe('needs_input');
          expect(nextPublished).toBe(false);
          expect(f.store.pendingReviewWrites(task.id, next!.marker)).toEqual([]);
        } else {
          expect(f.store.getTask(task.id).reviewFinished).toBeFalsy();
          await expect(f.engine.publish(task.id)).rejects.toMatchObject({
            code: 'publication_unavailable',
          });
        }
        if (phase.startsWith('omitted') || phase.startsWith('missing')) {
          expect(f.store.getTask(task.id).feedback?.comments).toEqual(snapshot.comments);
          omitted = false;
          wording = edited;
        }
        recovered = true;
        await f.engine.review(task.id, true);
        await worker.tick();
        await vi.waitFor(() => expect(f.store.getTask(task.id).state).toBe('awaiting_publication'));
        expect(run).toHaveBeenCalledTimes(firstRuns + 1);
        expect(
          f.store
            .decisions(task.id)
            .some(
              (d) =>
                d.outcome === 'verified' &&
                d.commentVersion === findingVersion({ ...snapshot.comments[0], body: edited }),
            ),
        ).toBe(true);
        await f.engine.publish(task.id);
        expect(nextPublished).toBe(true);
        expect(f.store.getTask(task.id).state).toBe('complete');
        return;
      }
      if (vcs === 'github') {
        await f.engine.publish(task.id);
        expect(f.store.getTask(task.id).state).toBe('complete');
        return;
      }
      expect(await native.getReview(prRef(task), old, { publishedEvidence: true })).toEqual(
        snapshot,
      );
      oldFindingDraft = true;
      expect((await native.getReview(prRef(task), old, { publishedEvidence: true })).status).toBe(
        'partial',
      );
      oldFindingDraft = false;
      otherDraft = true;
      expect(
        await native.getReview(prRef(task), old, {
          publishedEvidence: true,
          knownCommentIds: snapshot.comments.map((comment) => comment.id),
        }),
      ).toEqual(snapshot);
      await expect(native.publish(prRef(task), next!)).rejects.toMatchObject({
        code: vcs === 'arcadia' ? 'review_not_draft' : 'untracked_drafts',
      });
    } finally {
      await worker.stop();
      f.store.close();
    }
  },
);

async function publicationFixture(provider: string) {
  const f = await fixture({ state: 'awaiting_publication' });
  const workspaces = new Workspaces('/tmp');
  const task = f.store.getTask(f.task.id);
  task.ref.provider = provider;
  const arc = provider === 'arcadia';
  const github = provider === 'github';
  if (github) {
    task.ref.host = 'github.com';
    task.ref.url = 'https://github.com/test/repo/pull/1';
  }
  if (arc) {
    task.revision = { ...task.revision!, revisionId: '7' };
    task.pr = { ...task.pr!, ...task.revision, diffHead: task.revision.head };
    f.store.setSetting('demo-pr:1', task.pr);
  }
  const ref = prRef(task);
  const handle: ReviewHandle = {
    id: '10',
    nodeId: '7',
    authorId: arc ? 'worker' : '7',
    marker: `daddyloop:${task.id}:0:1`,
    baselineNoteId: 9,
    revision: task.revision!,
  };
  task.review = handle;
  task.reviewFinished = true;
  const nativeState = {
    published: false,
    edited: false,
    editOnly: undefined as number | undefined,
    omitted: -1,
    discovered: false,
    unrelatedDraft: false,
    summary: undefined as 'draft' | 'missing' | undefined,
    omitOnce: false,
    remapArc: false,
    sends: 0,
    failSibling: false,
    publishOnRead: 0,
    publishOnEdit: false,
    collision: false,
    quoteWithOwnMarker: false,
    appendedMarkdown: '',
    stableRemap: false,
    sameNumberDraft: false,
    emptyReview: false,
    createdWithFinding: false,
    failMetadata: false,
    extraPageFiller: 0,
    nextPage: undefined as 'failure' | 'success' | undefined,
    publishOnDiscard: 0,
    hidePublishedReview: false,
    beforeReviewPageReturns: undefined as (() => Promise<void>) | undefined,
    deletes: 0,
    copyMarker: false,
    fencedCopy: false,
    markerOnOwnLine: false,
    deleted: -1,
    addedDraft: '',
    hideAddedDraft: false,
    failPublicationAt: undefined as 'notes' | 'send' | undefined,
    allowDraftDiscard: false,
    siblingReview: undefined as ReviewHandle | undefined,
    siblingFinding: 'visible' as 'visible' | 'missing' | 'deleted' | 'edited',
    siblingExtra: false,
  };
  let releaseSibling!: () => void;
  const sibling = new Promise<void>((resolve) => {
    releaseSibling = resolve;
  });
  const unavailable = () => sibling.then(() => new Response(null, { status: 503 }));
  const markdown = ['Updated general Markdown', 'Updated inline\n\n```ts\ncheckAgain();\n```'];
  const markPublished = (edit = false) => {
    nativeState.published = true;
    nativeState.edited = edit;
  };
  let afterPublish = () => markPublished();
  const note = (index: number) => {
    const base = arc
      ? nativeState.published && nativeState.remapArc
        ? 20
        : 10
      : github || nativeState.published
        ? 10
        : 50;
    const ownBody =
      index === 0
        ? tag(handle.marker)
        : nativeState.edited &&
            (nativeState.editOnly === undefined || nativeState.editOnly === index)
          ? index === 3
            ? 'Updated discovered Markdown'
            : markdown[index - 1]
          : (nativeState.markerOnOwnLine && index === 3
              ? 'Initial wording\n\n'
              : 'Initial wording ') +
            tag(handle.marker + ':comment:' + (nativeState.copyMarker && index === 3 ? 1 : index));
    const body =
      index === 3 && nativeState.quoteWithOwnMarker
        ? 'Earlier wording ' + tag(handle.marker + ':comment:1') + '\n\n' + ownBody
        : ownBody;
    const fullBody =
      index === 3 && nativeState.fencedCopy
        ? '~~~md\nInitial wording ' +
          tag(handle.marker + ':comment:1') +
          '\n~~~\n\nCan we clarify this?'
        : index === 3
          ? body + nativeState.appendedMarkdown
          : body;
    return {
      id:
        (nativeState.collision && index === 3) || (nativeState.stableRemap && index === 1)
          ? 51
          : base + index,
      body: fullBody,
      content: fullBody,
      author: { id: 7, name: 'worker' },
      is_draft: !nativeState.published,
      ...(nativeState.deleted === index && { deleted_at: '2026-12-12' }),
      html_url: ref.url,
      ...(index === 2 && {
        path: 'a.ts',
        line: 4,
        side: 'RIGHT',
        position: { new_path: 'a.ts', new_line: 4 },
        anchor: { path: 'a.ts', line: 4 },
      }),
    };
  };
  let nextDraft: ReviewHandle | undefined;
  let nextPublished = false;
  const createRequest = vi
    .spyOn(f.provider as ReviewProvider, 'createReview')
    .mockImplementation(async (_ref, revision, marker, ...options) => {
      if (nativeState.createdWithFinding && !(native instanceof GitHubProvider)) {
        nextDraft = await native.createReview(_ref, revision, marker, ...options);
        return nextDraft;
      }
      nextDraft = {
        ...handle,
        id: '30',
        marker,
        revision,
        nodeId: revision.revisionId,
        baselineNoteId: nativeState.siblingReview ? 26 : 12,
      };
      return nextDraft;
    });
  const draftNotes = () =>
    nextDraft
      ? [
          {
            ...note(0),
            id: 30,
            body: tag(nextDraft.marker),
            content: tag(nextDraft.marker),
            is_draft: true,
          },
        ]
      : [];
  const otherDrafts = () => {
    if (!nativeState.unrelatedDraft) return [];
    const body = 'Unpublished finding ' + tag(handle.marker + ':comment:unpublished');
    return [
      { ...note(0), id: 40, body: 'Separate draft', content: 'Separate draft', is_draft: true },
      { ...note(0), id: 41, body, content: body, is_draft: true },
    ];
  };
  const siblingNotes = () => {
    const sibling = nativeState.siblingReview;
    if (!nativeState.published || !sibling) return [];
    const row = (id: number, body: string) => ({ ...note(1), id, body, content: body });
    return [
      row(25, tag(sibling.marker)),
      ...(nativeState.siblingFinding === 'missing'
        ? []
        : [
            {
              ...row(
                26,
                (nativeState.siblingFinding === 'edited' ? 'Edited sibling' : 'Sibling') +
                  '\n\n' +
                  tag(sibling.marker + ':comment:sibling'),
              ),
              ...(nativeState.siblingFinding === 'deleted' && { deleted_at: '2026-12-12' }),
            },
          ]),
      ...(nativeState.siblingExtra
        ? [row(27, 'Extra sibling\n\n' + tag(sibling.marker + ':comment:extra'))]
        : []),
    ];
  };
  const readNotes = (indices: number[], duringCreate = false) => {
    const result = indices
      .filter(
        (index) =>
          index !== nativeState.omitted &&
          (index === 0 || !nativeState.emptyReview) &&
          (index !== 3 || nativeState.discovered || duringCreate),
      )
      .map(note);
    if (nativeState.omitOnce && indices.includes(nativeState.omitted)) nativeState.omitted = -1;
    return result;
  };
  let reachedSecondPage!: () => void;
  const secondPageRequested = new Promise<void>((resolve) => {
    reachedSecondPage = resolve;
  });
  const reviewPage = (path: string, rows: ReturnType<typeof note>[]) => {
    if (!nativeState.nextPage) return rows;
    const all = [
      ...rows,
      ...Array.from({ length: 100 - (github ? 3 : 4) + nativeState.extraPageFiller }, (_, i) => ({
        ...note(1),
        id: 100 + i,
        body: 'Additional finding ' + tag(handle.marker + ':comment:page' + i),
      })),
    ];
    if (new URLSearchParams(path.split('?')[1]).get('page') === '2') {
      reachedSecondPage();
      return nativeState.nextPage === 'failure' ? unavailable() : all.slice(100);
    }
    return all.slice(0, 100);
  };
  const addedNote = () => ({
    ...note(1),
    id: github || !nativeState.published ? 56 : 16,
    body: nativeState.addedDraft,
    ...(github && {
      node_id: 'node56',
      path: 'a.ts',
      line: 4,
      html_url: ref.url + '#discussion_r56',
    }),
  });
  const visibleAddedNote = (published: boolean) =>
    nativeState.addedDraft && !nativeState.hideAddedDraft && nativeState.published === published
      ? [addedNote()]
      : [];
  const http = transport(async (path, method, data) => {
    if (github) {
      if (method === 'POST' && path.endsWith('/graphql')) {
        const { input } = data.variables as { input: { body: string } };
        const query = String(data.query);
        if (query.includes('updatePullRequestReviewComment')) {
          nativeState.addedDraft = input.body;
          return {
            data: {
              updatePullRequestReviewComment: {
                pullRequestReviewComment: { id: 'node56', body: input.body, url: ref.url },
              },
            },
          };
        }
        if (query.includes('deletePullRequestReviewComment')) {
          nativeState.addedDraft = '';
          return { data: { deletePullRequestReviewComment: { clientMutationId: 'node56' } } };
        }
        nativeState.addedDraft = input.body;
        return {
          data: {
            addPullRequestReviewThread: {
              thread: {
                comments: {
                  nodes: [{ databaseId: 56, id: 'node56', body: input.body, url: ref.url }],
                },
              },
            },
          },
        };
      }
      if (method === 'POST' && path.endsWith('/reviews/10/events')) {
        nativeState.sends++;
        afterPublish();
        return {};
      }
      if (method === 'DELETE') {
        nativeState.deletes++;
        if (nativeState.allowDraftDiscard) return new Response(null, { status: 204 });
        throw new Error('Published review must not be deleted');
      }
      expect(method).toBe('GET');
      if (path.startsWith('/user')) {
        return { id: 7 };
      }
      if (path.includes('/reviews/10/comments')) {
        const page = reviewPage(
          path,
          !nativeState.published && nativeState.publishOnDiscard
            ? []
            : [...readNotes([1, 2, 3]), ...visibleAddedNote(nativeState.published)],
        );
        const beforeReturn = nativeState.beforeReviewPageReturns;
        nativeState.beforeReviewPageReturns = undefined;
        if (beforeReturn) await beforeReturn();
        return page;
      }
      expect(path).toMatch(/\/reviews\/10$/);
      if (nativeState.failSibling) return unavailable();
      if (nativeState.failMetadata) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        return new Response(null, { status: 503 });
      }
      if (nativeState.publishOnDiscard && !--nativeState.publishOnDiscard) {
        nativeState.omitted = -1;
        if (nativeState.hidePublishedReview) nativeState.addedDraft = 'Owner finding';
        markPublished();
      }
      if (nativeState.published && nativeState.hidePublishedReview)
        return new Response(null, { status: 404 });
      return {
        id: 10,
        user: { id: 7 },
        commit_id: handle.revision.head,
        state: nativeState.published ? 'COMMENTED' : 'PENDING',
        body: `Review in progress.\n\n${tag(handle.marker)}`,
      };
    }
    if (method === 'DELETE' && path.endsWith('/draft_notes/56')) {
      nativeState.addedDraft = '';
      return {};
    }
    if (method === 'POST' && path.endsWith('/draft_notes') && !nativeState.createdWithFinding) {
      nativeState.addedDraft = String(data.note);
      return addedNote();
    }
    if (method === 'PUT' && /draft_notes\/(30|5[0-26])\/publish$/.test(path)) {
      nativeState.sends++;
      if (nativeState.failPublicationAt === 'send') return new Response(null, { status: 503 });
      if (path.endsWith('50/publish')) afterPublish();
      if (path.endsWith('30/publish')) nextPublished = true;
      return {};
    }
    if (nativeState.createdWithFinding) {
      if (path.startsWith('/user')) return { id: 7 };
      if (method === 'POST' && path.includes('draft_notes')) return { id: 30 };
    }
    expect(method).toBe('GET');
    if (path.includes('draft_notes') && nativeState.failSibling) return unavailable();
    if (path.includes('draft_notes') && nativeState.published)
      return [
        ...(nextPublished ? [] : draftNotes()),
        ...otherDrafts(),
        ...((nativeState.collision && nativeState.omitted === 1) || nativeState.sameNumberDraft
          ? [
              {
                ...note(1),
                id: 51,
                body: 'Draft ' + tag(handle.marker + ':comment:1'),
                is_draft: true,
              },
            ]
          : []),
        ...(nativeState.summary === 'draft' ? [{ ...note(0), is_draft: true }] : []),
      ];
    if (!path.includes('draft_notes') && nativeState.failPublicationAt === 'notes')
      return new Response(null, { status: 503 });
    if (!path.includes('draft_notes') && !nativeState.published) return [];
    return reviewPage(
      path,
      readNotes(
        nativeState.summary ? [1, 2, 3] : [0, 1, 2, 3],
        nativeState.createdWithFinding && createRequest.mock.calls.length > 0 && !nextDraft,
      ).concat(
        visibleAddedNote(!path.includes('draft_notes')),
        siblingNotes(),
        nextPublished ? draftNotes().map((note) => ({ ...note, is_draft: false })) : [],
      ),
    );
  });
  const bridge = new ArcBridge();
  vi.spyOn(bridge, 'metadata').mockImplementation(async () => ({
    user: 'worker',
    base: task.revision!.base,
    pr: { from_id: 'e'.repeat(40) } as Awaited<ReturnType<ArcBridge['metadata']>>['pr'],
  }));
  vi.spyOn(bridge, 'activeDiffDetails').mockResolvedValue({ id: '8', head: 'e'.repeat(40) });
  vi.spyOn(bridge, 'api').mockImplementation(async <T>(args: string[]) => {
    if (args[1] === 'create-comment') {
      if (nativeState.createdWithFinding) return { id: 30, author: { name: 'worker' } } as T;
      nativeState.addedDraft = args[args.indexOf('--content') + 1];
      return { id: 6, author: { name: 'worker' } } as T;
    }
    if (args[0] === 'draft-comment' && args[1] === 'publish') {
      nativeState.sends++;
      if (args.includes('--comment-for-review-ids=30')) return {} as T;
      expect(args).toContain(
        nativeState.addedDraft
          ? '--comment-for-review-ids=10,11,6'
          : '--comment-for-review-ids=10,11',
      );
      expect(args).toContain('--comment-for-diff-ids=12');
      afterPublish();
      return {} as T;
    }
    if (args[1] === 'update-comment' && nativeState.publishOnEdit) {
      markPublished();
      return {} as T;
    }
    expect(args[1]).toBe('comments');
    if (args[0] === 'pr' && nativeState.publishOnRead && !--nativeState.publishOnRead)
      markPublished();
    if (args[0] === 'diff' && nativeState.failSibling) {
      await sibling;
      throw new AppError('provider_unavailable', 'Unavailable', 503);
    }
    return (
      args[0] === 'pr'
        ? [
            ...readNotes(
              nativeState.summary ? [1, 3] : [0, 1, 3],
              nativeState.createdWithFinding && createRequest.mock.calls.length > 0 && !nextDraft,
            ),
            ...(nativeState.addedDraft && !nativeState.hideAddedDraft
              ? [{ ...note(0), id: 6, content: nativeState.addedDraft }]
              : []),
            ...siblingNotes(),
            ...draftNotes(),
            ...otherDrafts(),
            ...(nativeState.summary === 'draft' ? [{ ...note(0), is_draft: true }] : []),
          ]
        : args.includes('8')
          ? []
          : readNotes([2])
    ) as T;
  });
  const native = arc
    ? new ArcadiaProvider(bridge)
    : github
      ? new GitHubProvider('github.com', 'fake', http)
      : new GitLabProvider('gitlab.example.com', 'fake', http);
  task.snapshot = await native.getReview(ref, handle);
  expect(task.snapshot.status).toBe('draft');
  expect(task.snapshot.comments).toHaveLength(2);
  f.store.saveTask(task);
  vi.spyOn(f.provider, 'getReview').mockImplementation(native.getReview.bind(native));
  vi.spyOn(f.provider, 'publish').mockImplementation(native.publish.bind(native));
  vi.spyOn(f.provider as ReviewProvider, 'createComment').mockImplementation(
    native.createComment.bind(native),
  );
  vi.spyOn(f.provider, 'updateComment').mockImplementation(native.updateComment.bind(native));
  vi.spyOn(f.provider, 'deleteComment').mockImplementation(native.deleteComment.bind(native));
  if (native instanceof GitHubProvider)
    Object.assign(f.provider, {
      prepareDiscardSupersededDraft: native.prepareDiscardSupersededDraft.bind(native),
    });
  vi.spyOn(workspaces, 'assertReviewerReady').mockResolvedValue();
  vi.spyOn(workspaces, 'prepare').mockResolvedValue('/tmp');
  const expected = markdown.map((body, i) => ({
    body,
    id: arc ? (i === 0 ? 'pr:11' : 'diff:12') : String(11 + i),
  }));
  const worker = (run: DemoRuntime['run'], engine = f.engine) =>
    new Worker(engine, workspaces, { run }, new DemoRuntime(), () => ({
      ok: true,
      reasons: [],
      diskAvailableGiB: 20,
      diskUsedPercent: 20,
      memoryAvailableGiB: 10,
      memoryTotalGiB: 20,
    }));
  const editDuringPublication = () => {
    afterPublish = () => markPublished(true);
  };
  const omitDuringPublication = () => {
    afterPublish = () => {
      markPublished(true);
      nativeState.omitted = 2;
    };
  };
  return {
    ...f,
    task,
    nativeState,
    expected,
    workspaces,
    native,
    worker,
    markPublished,
    releaseSibling,
    publishWithQuote: (missing: boolean) => {
      afterPublish = () => {
        markPublished();
        nativeState.omitted = missing ? 1 : -1;
        nativeState.discovered = true;
      };
    },
    secondPageRequested,
    editDuringPublication,
    omitDuringPublication,
  };
}

it.each(
  ['arcadia', 'gitlab', 'github'].flatMap((provider) =>
    [
      'missing',
      'visible',
      'empty',
      'before snapshot',
      ...(provider === 'github'
        ? [
            'owner read',
            'owner edit',
            'owner removal',
            'owner early publish',
            'owner legacy read',
            'owner legacy edit',
          ]
        : []),
      ...(provider === 'gitlab'
        ? ['inside publish', 'after deletion', 'legacy deletion', 'uncertain deletion']
        : []),
    ].map((phase) => ({ provider, phase })),
  ),
)(
  'keeps the $provider add_comment obligation with $phase evidence',
  async ({ provider, phase }) => {
    const f = await publicationFixture(provider);
    const { task, store, engine, nativeState } = f;
    const dir = mkdtempSync(join(tmpdir(), 'daddyloop-add-receipt-'));
    const publishedId = provider === 'arcadia' ? 'pr:6' : provider === 'gitlab' ? '16' : '56';
    const location = provider === 'github' ? { path: 'a.ts', line: 4, side: 'RIGHT' } : {};
    const owner = phase.startsWith('owner ');
    const edited = phase.endsWith(' edit');
    const legacy = phase.startsWith('owner legacy ');
    const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
      if (owner) {
        nativeState.addedDraft = 'Owner finding';
        const draft = await input.onTool('read_review', {});
        expect(draft).toMatchObject({
          status: 'draft',
          comments: [{ id: '56' }],
        });
        // The current main records tool results through this Worker event handler.
        // Recreate its persisted history without the new observation.
        if (phase === 'owner legacy read')
          input.onEvent('tool.completed', { tool: 'read_review', result: draft });
        if (edited)
          await expect(
            input.onTool('edit_comment', { id: '56', body: 'Corrected wording' }),
          ).resolves.toMatchObject({ id: '56' });
        if (legacy)
          store.db
            .prepare("DELETE FROM events WHERE task_id=? AND type='review.draft_findings_observed'")
            .run(task.id);
      } else if (phase !== 'empty')
        await expect(
          input.onTool('add_comment', {
            key: 'third',
            body: 'Initial wording',
            ...location,
          }),
        ).resolves.toMatchObject({ id: provider === 'arcadia' ? 'pr:6' : '56' });
      nativeState.hideAddedDraft =
        phase === 'missing' || phase === 'before snapshot' || (owner && phase !== 'owner removal');
      if (phase.endsWith(' deletion') || phase === 'owner removal')
        await expect(
          input.onTool('remove_comment', { id: '56', reason: 'Obsolete', outcome: 'withdrawn' }),
        ).resolves.toEqual({ removed: '56' });
      if (phase === 'legacy deletion' || phase === 'uncertain deletion') {
        // The supported legacy producer wrote null and a separate completion event.
        const operation = store.db
          .prepare("SELECT id FROM operations WHERE id LIKE '%:remove_comment:%'")
          .get()!;
        store.db.prepare("UPDATE operations SET result='null' WHERE id=?").run(operation.id);
        if (phase === 'uncertain deletion')
          store.db
            .prepare(
              "UPDATE events SET type='operation.recovered' WHERE type='operation.completed' AND json_extract(data,'$.operationId')=?",
            )
            .run(operation.id);
      }
      if (!['before snapshot', 'inside publish', 'owner early publish'].includes(phase))
        f.markPublished();
      return {
        status: 'completed' as const,
        summary: 'Reviewed',
        checkedHead: task.revision!.head,
      };
    });
    const authoring = f.worker(run);
    let worker: Worker | undefined;
    let reopened: Store | undefined;
    try {
      nativeState.emptyReview = true;
      store.saveTask({
        ...task,
        state: 'reviewing',
        reviewFinished: false,
        snapshot: { ...task.snapshot!, comments: [] },
      });
      store.enqueue(store.getTask(task.id), 'reviewer', 'review', 'Check the review');
      await authoring.tick();
      await vi.waitFor(() => expect(store.busy(task.id)).toBe(false));
      expect(run).toHaveBeenCalledOnce();
      if (phase === 'before snapshot' || phase === 'owner early publish') {
        await authoring.tick();
        await vi.waitFor(() => expect(store.busy(task.id)).toBe(false));
        expect(nativeState.sends).toBe(0);
        expect(store.getTask(task.id).state).toBe('needs_input');
        return;
      }
      if (phase === 'inside publish') {
        expect(store.getTask(task.id).state).toBe('awaiting_publication');
        vi.mocked(f.provider.publish).mockImplementation((...args) => {
          nativeState.hideAddedDraft = true;
          return f.native.publish(...args);
        });
        expect((await engine.publish(task.id)).state).toBe('needs_input');
        expect(nativeState.sends).toBe(0);
        expect(store.pendingReviewWrites(task.id, task.review!.marker)).toEqual([]);
        return;
      }
      const path = join(dir, 'state.sqlite');
      await backup(store.db, path);
      reopened = new Store(path);
      const recovered = new Engine(reopened, () => f.provider);
      store.setSetting('demo-pr:1', {
        ...task.pr,
        state: 'merged',
        mergeCommit: 'merge',
        checks: 'passing',
      });
      let verifyAll = true;
      const check = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => ({
        status: 'completed' as const,
        summary: 'Checked',
        checkedHead: task.revision!.head,
        verifiedCommentIds: verifyAll ? Object.values(input.job.reviewFindingIds ?? {}).flat() : [],
      }));
      worker = f.worker(check, recovered);
      const verify = async () => {
        await recovered.action(task.id, 'verify-merge');
        await worker!.tick();
        await vi.waitFor(() => expect(reopened!.busy(task.id)).toBe(false));
      };
      await verify();
      const wasMissing =
        phase === 'missing' ||
        phase === 'uncertain deletion' ||
        (owner && phase !== 'owner removal');
      if (wasMissing) {
        expect(check).not.toHaveBeenCalled();
        expect(reopened.getTask(task.id).state).toBe('needs_input');
        nativeState.hideAddedDraft = false;
        nativeState.addedDraft = owner
          ? nativeState.addedDraft + '\n\nUpdated after publication'
          : 'Initial wording\n\n' +
            tag(task.review!.marker + ':comment:third') +
            '\n\nUpdated after publication';
        verifyAll = false;
        await verify();
        expect(check.mock.calls[0][0].prompt).toContain('Updated after publication');
        if (edited) expect(check.mock.calls[0][0].prompt).toContain('Corrected wording');
        expect(reopened.getTask(task.id).state).toBe('needs_input');
        verifyAll = true;
        await verify();
      }
      expect(check).toHaveBeenCalledTimes(wasMissing ? 2 : 1);
      expect(Object.values(check.mock.lastCall![0].job.reviewFindingIds ?? {}).flat()).toEqual(
        ['empty', 'after deletion', 'legacy deletion', 'owner removal'].includes(phase)
          ? []
          : [publishedId],
      );
      expect(reopened.getTask(task.id).state).toBe('complete');
    } finally {
      await worker?.stop();
      await authoring.stop();
      reopened?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it.each(
  ['completed', 'incomplete', 'needs_input'].flatMap((status) =>
    [false, true].flatMap((advanced) =>
      [
        'visible',
        'missing',
        'empty',
        'owner read',
        'owner edit',
        'owner removal',
        'published between',
        'published between with review 404',
        ...(status === 'incomplete' && !advanced
          ? ['published before', 'published after', 'published after with queued base advance']
          : []),
      ].map((finding) => ({ status, advanced, finding })),
    ),
  ),
)(
  'preserves a $finding GitHub draft at conflict ($status, advanced=$advanced)',
  async ({ status, advanced, finding }) => {
    const f = await publicationFixture('github');
    const { task, store, nativeState } = f;
    const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
      if (finding.startsWith('owner ')) {
        nativeState.addedDraft = 'Owner finding';
        await expect(input.onTool('read_review', {})).resolves.toMatchObject({
          status: 'draft',
          comments: [{ id: '56' }],
        });
        if (finding === 'owner edit')
          await expect(
            input.onTool('edit_comment', { id: '56', body: 'Corrected wording' }),
          ).resolves.toMatchObject({ id: '56' });
        if (finding === 'owner removal')
          await expect(
            input.onTool('remove_comment', { id: '56', reason: 'Obsolete', outcome: 'withdrawn' }),
          ).resolves.toEqual({ removed: '56' });
      } else if (finding !== 'empty' && finding !== 'published between with review 404')
        await expect(
          input.onTool('add_comment', {
            key: 'third',
            body: 'Initial wording',
            path: 'a.ts',
            line: 4,
            side: 'RIGHT',
          }),
        ).resolves.toMatchObject({ id: '56' });
      nativeState.hideAddedDraft = ['missing', 'owner read', 'owner edit'].includes(finding);
      if (finding.startsWith('published between')) nativeState.publishOnDiscard = 2;
      if (finding === 'published between with review 404') nativeState.hidePublishedReview = true;
      if (finding === 'published before') f.markPublished();
      const base = advanced ? 'e'.repeat(40) : task.pr!.base;
      store.setSetting('demo-pr:1', {
        ...task.pr,
        draft: false,
        mergeConflict: true,
        mergeable: false,
        base,
        start: advanced ? base : task.pr!.start,
      });
      return {
        status: status as 'completed' | 'incomplete' | 'needs_input',
        summary: 'Reviewed',
        checkedHead: task.revision!.head,
      };
    });
    const worker = f.worker(run);
    let reopened: Store | undefined;
    let author: Worker | undefined;
    let dir: string | undefined;
    try {
      nativeState.allowDraftDiscard = true;
      nativeState.emptyReview = true;
      const group: ReviewGroup = {
        id: task.id,
        title: 'Conflict review',
        requirements: '',
        rootTaskId: task.id,
        daddy: { engine: 'codex' },
        generation: 1,
        createdAt: now(),
        updatedAt: now(),
        workspace: {
          id: task.id,
          name: 'Conflict review',
          scope: '',
          vcs: 'git',
          provider: 'github',
          host: task.ref.host,
          repo: prRef(task).repo,
          repoPath: '/tmp',
          createdAt: now(),
          updatedAt: now(),
        },
      };
      task.groupId = group.id;
      store.setSetting('demo-pr:1', { ...task.pr, draft: false });
      store.saveGroup(group);
      store.setSetting('autoMerge.mode:' + task.id, 'on');
      const current = {
        ...task,
        state: 'reviewing' as const,
        reviewFinished: false,
        snapshot: { ...task.snapshot!, comments: [] },
      };
      store.saveTask(current);
      store.enqueue(current, 'reviewer', 'review', 'Check the review');
      await worker.tick();
      await vi.waitFor(() =>
        expect(store.jobs(task.id).find((job) => job.kind === 'review')?.status).toMatch(
          /^(completed|cancelled)$/,
        ),
      );
      expect(run).toHaveBeenCalledOnce();
      const discard =
        ['empty', 'owner removal'].includes(finding) && (advanced || status !== 'completed');
      expect(nativeState.deletes).toBe(discard ? 1 : 0);
      if (discard) expect(store.getTask(task.id).state).toBe('fixing');
      if (
        ['missing', 'owner read', 'owner edit', 'published before'].includes(finding) ||
        (finding.startsWith('published between') && (advanced || status !== 'completed'))
      ) {
        expect
          .soft(store.getTask(task.id))
          .toMatchObject({ state: 'needs_input', review: task.review });
        expect.soft(store.activeJobs(task.id)).toHaveLength(0);
      }
      if (finding === 'visible' && !advanced && status !== 'completed')
        expect(store.getTask(task.id)).toMatchObject({
          state: 'awaiting_publication',
          snapshot: { comments: [{ id: '56' }] },
        });
      if (finding.startsWith('published ') && (advanced || status !== 'completed')) {
        const allowed = finding.startsWith('published after');
        expect(nativeState.published).toBe(!allowed);
        dir = mkdtempSync(join(tmpdir(), 'daddyloop-conflict-publication-'));
        const path = join(dir, 'state.sqlite');
        await backup(store.db, path);
        reopened = new Store(path);
        const recovered = new Engine(reopened, () => f.provider);
        recovered.recoverInterruptedJobs();
        nativeState.hidePublishedReview = false;
        if (allowed) {
          expect(reopened.getTask(task.id).state).toBe('awaiting_publication');
          f.markPublished();
          expect((await recovered.publish(task.id)).state).toBe('fixing');
        }
        const refreshQueuedRepair = finding === 'published after with queued base advance';
        if (refreshQueuedRepair) {
          const base = 'f'.repeat(40);
          const currentPR = store.setting<PullRequest>('demo-pr:1')!;
          Object.assign(f.provider, { targetAdvanced: vi.fn(async () => true) });
          store.setSetting('demo-pr:1', { ...currentPR, base, start: base });
        }
        const recheck = allowed && !refreshQueuedRepair;
        if (!refreshQueuedRepair) nativeState.addedDraft = 'Revised wording';
        const expected = refreshQueuedRepair ? 'Initial wording' : 'Revised wording';
        vi.spyOn(f.workspaces, 'prepareConflict').mockResolvedValue(undefined);
        const repair = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
          expect(input.job.kind).toBe(recheck ? 'review' : 'fix');
          expect(input.prompt).toContain(expected);
          expect(input.task.feedback?.comments).toMatchObject([{ id: '56' }]);
          if (!recheck)
            await expect(input.onTool('read_review', {})).resolves.toMatchObject({
              status: 'published',
              comments: [{ id: '56', body: expect.stringContaining(expected) }],
            });
          return {
            status: 'needs_input' as const,
            summary: 'Repair started with the published comments',
            question: 'Continue?',
            checkedHead: task.revision!.head,
          };
        });
        author = f.worker(repair, recovered);
        const initialRepair = reopened.activeJobs(task.id)[0];
        await author.tick();
        await vi.waitFor(() => {
          if (refreshQueuedRepair)
            expect(reopened!.jobs(task.id).find((job) => job.id === initialRepair.id)?.status).toBe(
              'cancelled',
            );
          else expect(reopened!.busy(task.id)).toBe(false);
        });
        if (refreshQueuedRepair) {
          expect(repair).not.toHaveBeenCalled();
          expect(reopened.getTask(task.id).revision?.base).toBe('f'.repeat(40));
          expect(reopened.activeJobs(task.id)).toMatchObject([{ kind: 'fix', status: 'queued' }]);
          await author.tick();
          await vi.waitFor(() => expect(reopened!.busy(task.id)).toBe(false));
        }
        if (recheck) {
          expect(repair).not.toHaveBeenCalled();
          expect(reopened.getTask(task.id)).toMatchObject({
            state: 'queued',
            feedback: { comments: [{ id: '56', body: expected }] },
          });
        }
        expect(repair).toHaveBeenCalledTimes(allowed && !recheck ? 1 : 0);
        if (allowed && !recheck) expect(reopened.getTask(task.id).reason).toBe('Continue?');
      }
    } finally {
      await author?.stop();
      await worker.stop();
      reopened?.close();
      store.close();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  },
);

it.each([
  'appended prose',
  'missing ID',
  'missing ID at send',
  'missing at readback',
  'unclosed fence',
])('checks the Arcanum add_comment receipt before sending a draft with %s', async (scenario) => {
  const f = await publicationFixture('arcadia');
  const { task, store, engine, nativeState } = f;
  const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
    if (scenario === 'missing at readback') nativeState.hideAddedDraft = true;
    const add = input.onTool('add_comment', {
      key: 'third',
      body:
        scenario === 'unclosed fence'
          ? 'Initial wording\n\n~~~ts\nconst x = 1;'
          : 'Initial wording',
    });
    if (scenario === 'unclosed fence' || scenario === 'missing at readback') {
      await expect(add).rejects.toThrow();
    } else {
      await expect(add).resolves.toMatchObject({ id: 'pr:6' });
      if (scenario === 'appended prose') nativeState.addedDraft += ' Added before publication';
      else if (scenario === 'missing ID') nativeState.hideAddedDraft = true;
    }
    return {
      status: 'completed' as const,
      summary: 'Reviewed',
      checkedHead: task.revision!.head,
    };
  });
  const worker = f.worker(run);
  try {
    store.saveTask({ ...task, state: 'reviewing', reviewFinished: false });
    store.enqueue(store.getTask(task.id), 'reviewer', 'review', 'Check the review');
    await worker.tick();
    await vi.waitFor(() => expect(store.busy(task.id)).toBe(false));
    expect(run).toHaveBeenCalledOnce();
    if (scenario === 'appended prose') {
      expect(store.getTask(task.id).state).toBe('awaiting_publication');
      await engine.publish(task.id);
      expect(nativeState.sends).toBe(1);
    } else if (scenario === 'missing ID at send') {
      expect(store.getTask(task.id).state).toBe('awaiting_publication');
      const read = f.native.getReview.bind(f.native);
      vi.spyOn(f.native, 'getReview').mockImplementation((...args) => {
        nativeState.hideAddedDraft = true;
        return read(...args);
      });
      expect((await engine.publish(task.id)).state).toBe('needs_input');
      expect(nativeState.sends).toBe(0);
      expect(store.pendingReviewWrites(task.id, task.review!.marker)).toEqual([]);
    } else {
      expect(store.getTask(task.id).state).toBe('needs_input');
      expect(nativeState.sends).toBe(0);
    }
  } finally {
    await worker.stop();
    store.close();
  }
});

it.each(
  ['arcadia', 'gitlab'].flatMap((provider) =>
    ['manual', 'manual via service', 'automatic', 'queued', 'incomplete read after queue'].map(
      (phase) => ({ provider, phase }),
    ),
  ),
)(
  'keeps native $provider findings through $phase publication reconciliation',
  async ({ provider, phase }) => {
    const f = await publicationFixture(provider);
    const { task, nativeState, expected } = f;
    const arc = provider === 'arcadia';
    const beforeConfirmation =
      phase === 'manual' || phase === 'manual via service' || phase === 'automatic';
    if (beforeConfirmation) f.editDuringPublication();
    const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
      expect(input.job.role).toBe('author');
      expect(input.task.feedback?.comments).toMatchObject(expected);
      expect(input.task.feedback?.comments[1].location).toMatchObject({ path: 'a.ts', line: 4 });
      const tool = await input.onTool('read_review', {});
      expect(tool).toMatchObject({ status: 'published', comments: expected });
      return {
        status: 'needs_input' as const,
        summary: 'Author received the findings',
        checkedHead: task.revision!.head,
      };
    });
    const worker = f.worker(run);
    try {
      if (phase === 'manual') {
        f.markPublished(true);
        await f.engine.reconcile(task.id);
      } else if (phase === 'manual via service') {
        await f.engine.publish(task.id, { generation: task.generation, head: task.revision!.head });
        expect(nativeState.sends).toBe(arc ? 1 : 3);
      } else if (!beforeConfirmation) {
        await f.engine.publish(task.id);
        expect(f.store.getTask(task.id).state).toBe('fixing');
        expect(f.store.getTask(task.id).feedback?.comments.map((c) => c.id)).toEqual(
          expected.map((c) => c.id),
        );
        nativeState.edited = true;
        if (phase === 'incomplete read after queue') nativeState.omitted = 2;
      }
      await worker.tick();
      if ((!arc && beforeConfirmation) || nativeState.omitted > 0) {
        await vi.waitFor(() => expect(f.store.getTask(task.id).state).toBe('needs_input'));
        const stopped = f.store.getTask(task.id);
        expect(stopped.reason).toContain('recorded findings');
        expect(stopped.snapshot?.comments).toHaveLength(2);
        expect(run).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() =>
          expect(f.store.getTask(task.id).reason).toBe('Author received the findings'),
        );
        expect(run).toHaveBeenCalledOnce();
        expect(f.store.getTask(task.id).feedback?.comments).toMatchObject(expected);
      }
      expect(nativeState.sends).toBe(phase === 'manual' ? 0 : arc ? 1 : 3);
    } finally {
      await worker.stop();
      f.store.close();
    }
  },
);

it.each(
  ['arcadia', 'gitlab', 'github'].flatMap((provider) =>
    [
      'edited before confirmation',
      'omitted before confirmation',
      'intact before confirmation',
      'held publication',
      'missing general at completion',
      'missing inline at completion',
    ].map((phase) => ({ provider, phase })),
  ),
)('verifies a merged $provider PR with findings $phase', async ({ provider, phase }) => {
  const f = await publicationFixture(provider);
  const { task, store, engine, nativeState, expected } = f;
  const beforeVerification = async () => {
    if (phase.startsWith('missing')) {
      await engine.publish(task.id);
      expect(store.getTask(task.id).snapshot?.status).toBe('published');
      nativeState.edited = true;
    } else {
      nativeState.remapArc = phase === 'held publication';
      f.markPublished(
        phase !== 'intact before confirmation' &&
          (provider !== 'gitlab' || phase !== 'omitted before confirmation'),
      );
      if (
        phase === 'omitted before confirmation' ||
        (phase === 'held publication' && provider === 'github')
      )
        nativeState.omitted = 2;
      if (phase === 'held publication') {
        await engine.reconcile(task.id);
        expect(store.getTask(task.id).state).toBe('needs_input');
      }
    }
    store.cancelJobs(task.id);
    const current = store.getTask(task.id);
    current.state = 'needs_input';
    store.saveTask(current);
    store.setSetting('demo-pr:1', {
      ...current.pr,
      state: 'merged',
      mergeCommit: 'merged',
      checks: 'passing',
    });
    await engine.action(task.id, 'verify-merge');
  };
  const omitted =
    phase === 'missing general at completion'
      ? 1
      : phase === 'missing inline at completion'
        ? 2
        : -1;
  let interruptRead = omitted > 0;
  const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
    expect(input.job.kind).toBe('verify_merge');
    expect(input.task.snapshot?.status).toBe('published');
    expect(input.task.snapshot?.comments).toMatchObject(
      nativeState.edited
        ? expected
        : expected.map((c) => ({ id: c.id, body: expect.stringContaining('Initial wording') })),
    );
    if (interruptRead) {
      nativeState.omitted = omitted;
      nativeState.omitOnce = true;
    }
    return {
      status: 'completed' as const,
      summary: 'Checked merged result',
      checkedHead: task.revision!.head,
      verifiedCommentIds: interruptRead ? [] : expected.map((c) => c.id),
    };
  });
  const worker = f.worker(run);
  try {
    await beforeVerification();
    const start = store.getTask(task.id);
    await worker.tick();
    const held =
      phase === 'held publication' ||
      phase === 'omitted before confirmation' ||
      (provider === 'gitlab' && phase === 'edited before confirmation');
    if (held || interruptRead) {
      await vi.waitFor(() => expect(store.getTask(task.id).state).toBe('needs_input'));
      const stopped = store.getTask(task.id);
      expect(stopped.verifiedMerge).toBeUndefined();
      if (held) {
        expect(run).not.toHaveBeenCalled();
        expect(stopped.snapshot).toEqual(start.snapshot);
        if (phase === 'omitted before confirmation') {
          nativeState.omitted = -1;
          await engine.action(task.id, 'verify-merge');
          await worker.tick();
          await vi.waitFor(() => expect(store.getTask(task.id).state).toBe('complete'));
          expect(run).toHaveBeenCalledOnce();
        }
      } else {
        expect(run).toHaveBeenCalledOnce();
        expect(stopped.snapshot?.comments).toMatchObject(expected);
        expect(nativeState.omitted).toBe(-1);
        interruptRead = false;
        await engine.action(task.id, 'verify-merge');
        await worker.tick();
        await vi.waitFor(() => expect(store.getTask(task.id).state).toBe('complete'));
        expect(run).toHaveBeenCalledTimes(2);
      }
    } else {
      await vi.waitFor(() => expect(store.getTask(task.id).state).toBe('complete'));
      expect(run).toHaveBeenCalledOnce();
    }
  } finally {
    await worker.stop();
    store.close();
  }
});

it.each(
  ['arcadia', 'gitlab'].flatMap((provider) =>
    ['manual', 'automatic'].map((publication) => ({ provider, publication })),
  ),
)(
  'preserves the held $provider review during chat after $publication publication',
  async ({ provider, publication }) => {
    const f = await publicationFixture(provider);
    const { task, engine, store, nativeState } = f;
    nativeState.remapArc = true;
    f.editDuringPublication();
    const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
      expect(input.job.kind).toBe('chat');
      return {
        status: 'completed' as const,
        summary: 'Discussion finished',
        checkedHead: task.revision!.head,
      };
    });
    const worker = f.worker(run);
    try {
      if (publication === 'manual') {
        f.markPublished(true);
        await engine.reconcile(task.id);
      } else {
        await worker.tick();
      }
      const held = store.getTask(task.id);
      expect(held.state).toBe('needs_input');
      expect(held.snapshot).toEqual(task.snapshot);
      await engine.chat(task.id, 'reviewer', 'Inspect the findings');
      await worker.tick();
      await vi.waitFor(() =>
        expect(store.jobs(task.id).at(-1)).toMatchObject({ kind: 'chat', status: 'completed' }),
      );
      expect(run).toHaveBeenCalledOnce();
      const after = store.getTask(task.id);
      expect(after).toMatchObject({ state: 'needs_input', snapshot: held.snapshot });
      expect(after.reason).toContain('recorded findings');
    } finally {
      await worker.stop();
      store.close();
    }
  },
);

it.each(['manual publication', 'automatic publication', 'queued author'])(
  'holds a GitHub PR when the native list omits a known comment after %s',
  async (phase) => {
    const f = await publicationFixture('github');
    const { task, nativeState, expected, engine, store } = f;
    const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
      expect(input.job.kind).toBe('fix');
      expect(input.task.feedback?.comments).toMatchObject(expected);
      expect(await input.onTool('read_review', {})).toMatchObject({ comments: expected });
      return {
        status: 'needs_input' as const,
        summary: 'Author received restored findings',
        checkedHead: task.revision!.head,
      };
    });
    const worker = f.worker(run);
    try {
      if (phase === 'queued author') {
        await engine.publish(task.id);
        expect(store.getTask(task.id).state).toBe('fixing');
        nativeState.edited = true;
        nativeState.omitted = 2;
      } else if (phase === 'manual publication') {
        f.markPublished(true);
        nativeState.omitted = 2;
      } else f.omitDuringPublication();

      const before = store.getTask(task.id);
      if (phase === 'manual publication') await engine.reconcile(task.id);
      await worker.tick();
      await vi.waitFor(() => expect(store.getTask(task.id).state).toBe('needs_input'));
      expect(run).not.toHaveBeenCalled();
      expect(store.getTask(task.id).snapshot).toEqual(before.snapshot);
      nativeState.omitted = -1;
      await engine.action(task.id, 'resume');
      await worker.tick();
      await vi.waitFor(() =>
        expect(store.getTask(task.id).reason).toBe('Author received restored findings'),
      );
      expect(run).toHaveBeenCalledOnce();
      expect(nativeState.sends).toBe(phase === 'manual publication' ? 0 : 1);
    } finally {
      await worker.stop();
      store.close();
    }
  },
);

it.each(
  (['repeat review', 'external merge'] as const).flatMap((entry) => [
    ...(
      [
        'count',
        'receipts',
        'native URL',
        'linked feedback',
        'foreign feedback link',
        'foreign PR link',
        'unrecorded feedback link',
      ] as const
    ).map((evidence) => ({ entry, evidence, provider: 'github' })),
    ...['github', 'gitlab', 'arcadia'].flatMap((provider) =>
      [
        'full snapshot',
        'empty snapshot',
        'reviewer evidence',
        'reviewer only full',
        'reviewer only omitted',
        'report evidence',
        'report interrupted',
        'report incomplete list',
        'PR snapshot',
        'PR count',
        'PR snapshot edited',
        'PR journal marker edited',
        'PR journal marker edited missing',
        ...(provider === 'github' ? [] : ['PR journal marker edited wrong marker']),
        'PR count edited',
        ...(provider === 'github' ? [] : ['PR edited wrong author', 'PR edited wrong marker']),
        'PR edited missing',
      ].map((evidence) => ({ entry, evidence, provider })),
    ),
    ...(entry === 'external merge'
      ? [{ entry, evidence: 'task snapshot only', provider: 'github' }]
      : []),
  ]),
)(
  'requires all known findings from a legacy publication during $entry (provider=$provider, evidence=$evidence)',
  async ({ entry, evidence, provider }) => {
    const reviewerOnly = evidence.startsWith('reviewer only');
    const incompleteReport = evidence === 'report incomplete list';
    const interruptReport = evidence === 'report interrupted' || incompleteReport;
    const atReport = evidence === 'report evidence' || interruptReport;
    const journalMarker = evidence.startsWith('PR journal marker');
    const reviewerEvidence = evidence === 'reviewer evidence' || reviewerOnly || atReport;
    const editedPublication = evidence.startsWith('PR ') && evidence.includes('edited');
    const invalidPublication =
      editedPublication && (evidence.includes('wrong') || evidence.includes('missing'));
    const countPublication = evidence.startsWith('PR count');
    const genericLink = evidence.startsWith('PR ') && !invalidPublication;
    const legacyPRLink = genericLink || invalidPublication;
    const taskSnapshotOnly = evidence === 'task snapshot only';
    const linksFeedback =
      evidence.endsWith('link') ||
      evidence === 'linked feedback' ||
      taskSnapshotOnly ||
      legacyPRLink;
    const hasSnapshot = evidence === 'full snapshot' || evidence === 'empty snapshot';
    const partialList = evidence !== 'count' && !linksFeedback;
    const missingId = interruptReport
      ? 22
      : reviewerEvidence || evidence === 'native URL' || hasSnapshot
        ? 12
        : 11;
    const arc = provider === 'arcadia';
    const gitlab = provider === 'gitlab';
    const nativeId = (id: number) => (arc ? 'pr:' + id : String(id));
    const f = await fixture({ state: entry === 'external merge' ? 'needs_input' : 'queued' });
    const task = f.store.getTask(f.task.id);
    task.ref = {
      ...task.ref,
      provider,
      host: 'github.com',
      url: 'https://github.com/test/repo/pull/1',
    };
    if (arc) {
      task.revision = { ...task.revision!, revisionId: '8' };
      task.pr = { ...task.pr!, ...task.revision, diffHead: task.revision.head };
      f.store.setSetting('demo-pr:1', task.pr);
    }
    const priorRevision = {
      ...task.revision!,
      head: 'e'.repeat(40),
      ...(arc && { revisionId: '7' }),
    };
    const old = {
      id: '10',
      marker: `daddyloop:${task.id}:0:1`,
      revision: priorRevision,
      authorId: arc ? 'worker' : '7',
      nodeId: '7',
      baselineNoteId: 0,
    };
    const latest = { ...old, id: '20', marker: `daddyloop:${task.id}:0:2`, baselineNoteId: 12 };
    const revisedMarkdown = 'Current **Markdown** of the earlier finding';
    const restoredMarkdown = 'Edited **Markdown** for the finding first seen by the reviewer';
    let restored = false;
    let omit = !linksFeedback;
    let verifyAll = linksFeedback;
    let added = false;
    const listed = partialList && !interruptReport ? [11, 12] : [11];
    const allIds = [...listed, 21, ...(linksFeedback || interruptReport ? [22] : [])].map(nativeId);
    let editLatest = false;
    const editedLatest = 'Latest **edited Markdown**';
    let newReview: ReviewHandle | undefined;
    let newReviewPublished = false;
    const note = (id: number, body: string, is_draft: boolean) => ({
      id,
      body,
      content: body,
      is_draft,
      author: { id: 7, name: 'worker' },
      html_url: task.ref.url,
    });
    const comments = (handle: ReviewHandle) => {
      const ids =
        handle.id === '10'
          ? listed.filter((id) => !omit || id !== missingId)
          : handle.id === '20'
            ? added
              ? incompleteReport && acceptingReport
                ? [22]
                : [21, 22]
              : [21]
            : [];
      return ids
        .filter((id) => !(editLatest && id === 22 && evidence.endsWith('edited missing')))
        .map((id) =>
          editLatest && id === 22
            ? {
                ...note(id, editedLatest, false),
                ...(evidence === 'PR edited wrong author' && {
                  author: { id: 999, name: 'other' },
                }),
              }
            : note(
                id,
                (id === 11
                  ? revisedMarkdown
                  : id === 12 && restored
                    ? restoredMarkdown
                    : 'Finding ' + id) +
                  '\n' +
                  tag(handle.marker + ':comment:fixture-' + id),
                false,
              ),
        );
    };
    const notes = () => [
      note(10, tag(old.marker), false),
      ...comments(old),
      note(20, tag(latest.marker), false),
      ...comments(latest),
      ...(newReview ? [note(30, tag(newReview.marker), !newReviewPublished)] : []),
    ];
    const http = transport((path, method) => {
      if (gitlab) {
        if (method === 'PUT' && path.endsWith('/draft_notes/30/publish')) {
          newReviewPublished = true;
          return {};
        }
        expect(method).toBe('GET');
        return notes().filter((n) => n.is_draft === path.includes('draft_notes'));
      }
      if (method === 'POST' && path.endsWith('/reviews/30/events')) {
        newReviewPublished = true;
        return {};
      }
      expect(method).toBe('GET');
      const id = /\/reviews\/(\d+)/.exec(path)?.[1];
      const review = id === '10' ? old : id === '20' ? latest : newReview!;
      if (path.includes('/comments')) return comments(review);
      return {
        id: Number(review.id),
        user: { id: 7 },
        body: tag(review.marker),
        commit_id: review.revision.head,
        html_url: task.ref.url + '#pullrequestreview-' + review.id,
        state: id === '30' && !newReviewPublished ? 'PENDING' : 'COMMENTED',
      };
    });
    const bridge = new ArcBridge();
    vi.spyOn(bridge, 'api').mockImplementation(async <T>(args: string[]) => {
      if (args[0] === 'draft-comment' && args[1] === 'publish') {
        newReviewPublished = true;
        return {} as T;
      }
      expect(args[1]).toBe('comments');
      return (args[0] === 'pr' ? notes() : []) as T;
    });
    const native: ReviewProvider = arc
      ? new ArcadiaProvider(bridge)
      : gitlab
        ? new GitLabProvider('gitlab.example.com', 'fake', http)
        : new GitHubProvider('github.com', 'fake', http);
    vi.spyOn(f.provider, 'getReview').mockImplementation(native.getReview.bind(native));
    vi.spyOn(f.provider, 'publish').mockImplementation(native.publish.bind(native));
    vi.spyOn(f.provider as ReviewProvider, 'createReview').mockImplementation(
      async (_ref, revision, marker) => {
        newReview = { ...latest, id: '30', revision, marker, baselineNoteId: 22 };
        return newReview;
      },
    );
    if (evidence === 'foreign PR link') added = true;
    const publishedLatest = await native.getReview(prRef(task), latest, {
      publishedEvidence: true,
    });
    added = linksFeedback;
    const knownLatest = await native.getReview(prRef(task), latest, { publishedEvidence: true });
    if (evidence === 'foreign feedback link')
      knownLatest.url = 'https://github.com/test/other/pull/1#pullrequestreview-20';
    else if (evidence === 'foreign PR link')
      knownLatest.url = 'https://github.com/test/other/pull/1';
    else if (legacyPRLink) knownLatest.url = task.ref.url;
    if (evidence.endsWith('edited wrong marker')) {
      const finding = knownLatest.comments.find((comment) => comment.id === nativeId(22))!;
      finding.body = 'Earlier wording ' + tag(old.marker + ':comment:fixture-22');
    } else if (evidence === 'unrecorded feedback link')
      knownLatest.url = task.ref.url + '#pullrequestreview-47';
    if (journalMarker) {
      f.store.event(
        task.id,
        'author.feedback_snapshot',
        structuredClone(knownLatest),
        'legacy-author',
      );
      knownLatest.comments.find((comment) => comment.id === nativeId(22))!.body = editedLatest;
    }
    f.engine.setFeedback(task, knownLatest, latest);
    if (linksFeedback) delete task.feedbackReview;
    if (entry === 'external merge') {
      if (!linksFeedback || taskSnapshotOnly) {
        task.review = latest;
        task.snapshot = knownLatest;
      }
      f.store.setSetting('demo-pr:1', {
        ...task.pr,
        state: 'merged',
        mergeCommit: 'external',
        checks: 'passing',
      });
    }
    if (reviewerOnly) {
      omit = true;
      f.engine.setFeedback(
        task,
        await native.getReview(prRef(task), old, { publishedEvidence: true }),
        old,
      );
    }
    f.store.saveTask(task);
    if (reviewerOnly) {
      // The historical task had only the stored feedback handle.
      omit = false;
    } else if (hasSnapshot || reviewerEvidence) {
      omit = true;
      const snapshot = await native.getReview(prRef(task), old, { publishedEvidence: true });
      f.store.event(task.id, 'review.published', {
        reviewId: old.id,
        handle: old,
        snapshot: evidence === 'empty snapshot' ? { ...snapshot, comments: [] } : snapshot,
      });
    } else
      f.store.event(task.id, 'review.findings_published', {
        reviewId: old.id,
        revision: old.revision,
        comments: 1,
      });
    if ((partialList && !reviewerEvidence) || legacyPRLink) {
      const receipt = (key: string, value: object) =>
        f.store.db
          .prepare("INSERT INTO operations VALUES(?, ?, 'done', ?, ?)")
          .run(key, task.id, 'fixture', JSON.stringify(value));
      receipt(old.marker, old);
      if (countPublication) receipt(latest.marker, latest);
      for (const id of listed)
        if (evidence !== 'native URL' || id !== 12)
          receipt(`${old.marker}:comment:finding-${id}`, { id: String(id) });
    }
    if (!reviewerEvidence)
      f.store.event(
        task.id,
        'author.feedback_snapshot',
        {
          status: 'published',
          revision: old.revision,
          comments: listed.map((id) => ({ id: nativeId(id), body: 'Old wording ' + id })),
          ...(evidence === 'native URL' || (hasSnapshot && provider === 'github')
            ? { url: task.ref.url + '#pullrequestreview-10' }
            : hasSnapshot
              ? { reviewId: old.id }
              : {}),
        },
        'old-author-run',
      );
    if (evidence === 'native URL')
      f.store.event(
        task.id,
        'author.feedback_snapshot',
        {
          status: 'published',
          revision: old.revision,
          url: task.ref.url + '#pullrequestreview-20',
          comments: [{ id: '21', body: 'Different publication' }],
        },
        'later-author-run',
      );
    if (!taskSnapshotOnly && !countPublication)
      f.store.event(task.id, 'review.published', {
        reviewId: latest.id,
        handle: latest,
        snapshot: publishedLatest,
      });
    if (countPublication)
      f.store.event(task.id, 'review.findings_published', {
        reviewId: latest.id,
        revision: latest.revision,
        comments: 1,
      });
    const workspaces = new Workspaces('/tmp');
    vi.spyOn(workspaces, 'assertReviewerReady').mockResolvedValue();
    vi.spyOn(workspaces, 'prepare').mockResolvedValue('/tmp');
    const seen: string[][] = [];
    let acceptingReport = false;
    let readingOldReview = false;
    let finishOldReview!: () => void;
    const pendingOldReview = new Promise<void>((resolve) => {
      finishOldReview = resolve;
    });
    if (interruptReport && !incompleteReport)
      vi.mocked(f.provider.getReview).mockImplementation(async (...args) => {
        if (acceptingReport && args[1].id === old.id) {
          readingOldReview = true;
          await pendingOldReview;
        }
        return native.getReview(...args);
      });
    const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
      expect(input.task.feedback?.comments[0].id).toBe(
        nativeId(reviewerOnly && !restored && seen.length === 0 && !backupDir ? 11 : 21),
      );
      const draft = input.job.reviewFindingIds;
      seen.push(Object.values(draft ?? {}).flat());
      if (!omit) expect(input.prompt).toContain(revisedMarkdown);
      if (restored) expect(input.prompt).toContain(restoredMarkdown);
      if (editedPublication) expect(input.prompt).toContain(editedLatest);
      if (interruptReport && !backupDir) {
        added = true;
        acceptingReport = true;
      } else if (atReport && !backupDir) omit = false;
      return {
        status: 'completed' as const,
        summary: 'Verified published findings',
        checkedHead: task.revision!.head,
        verifiedCommentIds: verifyAll ? allIds : allIds.filter((id) => id !== nativeId(missingId)),
      };
    });
    const makeWorker = (engine: Engine) =>
      new Worker(engine, workspaces, { run }, new DemoRuntime(), () => ({
        ok: true,
        reasons: [],
        diskAvailableGiB: 20,
        diskUsedPercent: 20,
        memoryAvailableGiB: 10,
        memoryTotalGiB: 20,
      }));
    let engine = f.engine;
    let store = f.store;
    let worker = makeWorker(engine);
    let backupDir: string | undefined;
    const queue = async (retry: boolean) => {
      if (entry === 'external merge') await engine.action(task.id, 'verify-merge');
      else await engine.review(task.id, retry);
    };
    const runQueued = async () => {
      await worker.tick();
      await vi.waitFor(() => expect(store.busy(task.id)).toBe(false));
      await worker.tick();
    };
    try {
      if (interruptReport) {
        await queue(false);
        if (incompleteReport) {
          await runQueued();
          expect(store.getTask(task.id).state).toBe('needs_input');
        } else {
          await worker.tick();
          await vi.waitFor(() => expect(readingOldReview).toBe(true));
        }
        backupDir = mkdtempSync(join(tmpdir(), 'daddyloop-read-interrupted-'));
        const path = join(backupDir, 'state.sqlite');
        await backup(store.db, path);
        finishOldReview();
        await worker.stop();
        acceptingReport = false;
        added = false;
        store = new Store(path);
        engine = new Engine(store, () => f.provider);
        engine.recoverInterruptedJobs();
        worker = makeWorker(engine);
        run.mockClear();
        if (!store.busy(task.id)) await queue(true);
        await runQueued();
        expect(run).not.toHaveBeenCalled();
        expect(store.getTask(task.id).state).toBe('needs_input');
        added = true;
        await queue(true);
        await runQueued();
        expect(seen.at(-1)).toEqual(expect.arrayContaining(allIds));
        expect(store.getTask(task.id).state).toBe('needs_input');
        verifyAll = true;
        await queue(true);
        await runQueued();
        expect(store.getTask(task.id).state).toBe('complete');
        return;
      }
      if (reviewerEvidence) {
        omit = atReport;
        await queue(false);
        await runQueued();
        expect(seen.pop()).toEqual(
          expect.arrayContaining(atReport ? allIds.filter((id) => id !== nativeId(12)) : allIds),
        );
        expect(store.getTask(task.id).state).toBe('needs_input');
        expect(
          f.store.jobs(task.id).some((job) => job.reviewFindingIds?.['10']?.includes(nativeId(12))),
        ).toBe(true);
        // Reopen the persisted state before the next review attempt.
        await worker.stop();
        backupDir = mkdtempSync(join(tmpdir(), 'daddyloop-evidence-'));
        const path = join(backupDir, 'state.sqlite');
        await backup(store.db, path);
        store = new Store(path);
        engine = new Engine(store, () => f.provider);
        worker = makeWorker(engine);
        if (reviewerOnly) {
          const current = store.getTask(task.id);
          engine.setFeedback(current, knownLatest, latest);
          store.saveTask(current);
        }
        run.mockClear();
        omit = evidence !== 'reviewer only full';
      }
      editLatest = editedPublication;
      await queue(reviewerEvidence);
      await runQueued();
      if (evidence === 'linked feedback' || taskSnapshotOnly || genericLink) {
        expect(store.getTask(task.id).state, store.getTask(task.id).reason).toBe('complete');
        expect(seen[0]).toEqual(expect.arrayContaining(allIds));
        return;
      }
      expect(store.getTask(task.id).state).toBe('needs_input');
      if (evidence === 'reviewer only full') {
        expect(run).toHaveBeenCalledOnce();
        expect(seen.pop()).toEqual(expect.arrayContaining(allIds));
        run.mockClear();
      } else expect(run).not.toHaveBeenCalled();
      expect(store.getTask(task.id).feedback).toEqual(knownLatest);
      if (linksFeedback) return;
      omit = false;
      restored = reviewerEvidence;
      await queue(true);
      await runQueued();
      expect(seen[0]).toEqual(expect.arrayContaining(allIds));
      expect(store.getTask(task.id).state).toBe('needs_input');
      verifyAll = true;
      await queue(true);
      await runQueued();
      expect(seen[1]).toEqual(expect.arrayContaining(allIds));
      expect(store.getTask(task.id).state, store.getTask(task.id).reason).toBe('complete');
    } finally {
      finishOldReview();
      await worker.stop();
      if (store !== f.store) store.close();
      f.store.close();
      if (backupDir) rmSync(backupDir, { recursive: true, force: true });
    }
  },
);

it.each(
  ['github', 'gitlab', 'arcadia'].flatMap((provider) =>
    [false, true].flatMap((manual) =>
      [
        'current',
        'short feedback',
        'legacy receipt',
        'legacy empty',
        ...(manual ? ['legacy grown'] : []),
        'legacy grown edited',
        ...(provider === 'github' ? [] : ['legacy grown journal']),
        'ordinary count',
        ...(manual ? ['legacy ambiguous'] : []),
        ...(provider === 'github' ? ['legacy link', 'legacy empty link'] : ['next draft']),
      ].flatMap((scenario) => [false, true].map((omit) => ({ provider, manual, omit, scenario }))),
    ),
  ),
)(
  'admits a $provider CI fix only with current published feedback (manual=$manual, omitted=$omit, scenario=$scenario)',
  async ({ provider, manual, omit, scenario }) => {
    const f = await publicationFixture(provider);
    const { task, engine, store, nativeState, expected } = f;
    const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
      expect(input.job.kind).toBe('fix');
      expect(input.task.revision?.head).toBe(
        scenario === 'ordinary count' ? task.revision!.head : h2,
      );
      expect(input.task.feedback?.revision.head).toBe(task.revision!.head);
      expect(input.task.feedback?.comments).toMatchObject(expected);
      for (const finding of expected) expect(input.prompt).toContain(JSON.stringify(finding.body));
      expect(await input.onTool('read_review', {})).toMatchObject({
        status: 'published',
        comments: expected,
      });
      return {
        status: 'needs_input' as const,
        summary: 'CI worker got current feedback',
        checkedHead: input.task.revision!.head,
      };
    });
    const h2 = 'e'.repeat(40);
    let worker = f.worker(run);
    let reopened: Store | undefined;
    let backupDir: string | undefined;
    try {
      if (manual) {
        f.markPublished();
        await engine.reconcile(task.id);
      } else await engine.publish(task.id);
      expect(store.getTask(task.id).state).toBe('fixing');
      if (scenario !== 'ordinary count') {
        const original = store.claim()!;
        await engine.completeJob(original, f.result(), async () => h2);
        store.saveJob({ ...original, status: 'completed' });
        const pr = {
          ...task.pr,
          head: h2,
          checks: scenario === 'next draft' ? 'passing' : 'failing',
          ...(provider === 'arcadia' && { revisionId: '8', diffHead: h2 }),
        };
        store.setSetting('demo-pr:1', pr);
        await engine.reconcile(task.id);
        expect(store.getTask(task.id).state).toBe('queued');
        await engine.review(task.id);
        if (scenario === 'next draft') {
          expect(store.getTask(task.id).review?.id).toBe('30');
          store.setSetting('demo-pr:1', { ...pr, checks: 'failing' });
          await worker.tick();
          await vi.waitFor(() =>
            expect(store.getTask(task.id).state).toBe('awaiting_review_checks'),
          );
          await engine.review(task.id);
        }
      }
      const queued = store.getTask(task.id);
      expect(queued.ciRepairRevision?.head).toBe(scenario === 'ordinary count' ? undefined : h2);
      expect(queued.review?.id).toBe(
        scenario === 'next draft' ? '30' : scenario === 'ordinary count' ? '10' : undefined,
      );
      if (scenario === 'ordinary count') {
        queued.feedback!.comments = queued.feedback!.comments.slice(1);
        queued.snapshot!.comments = queued.snapshot!.comments.slice(1);
        store.db
          .prepare("DELETE FROM events WHERE task_id=? AND type='review.published'")
          .run(task.id);
        store.event(task.id, 'review.findings_published', {
          reviewId: '10',
          revision: queued.revision,
          comments: 2,
        });
      }
      if (scenario.startsWith('legacy empty')) queued.feedback!.comments = [];
      if (scenario === 'short feedback' || scenario === 'legacy link')
        queued.feedback!.comments = queued.feedback!.comments.slice(1);
      if (scenario.startsWith('legacy grown')) {
        const publication = store.db
          .prepare("SELECT data FROM events WHERE task_id=? AND type='review.published'")
          .get(task.id);
        const data = JSON.parse(String(publication!.data));
        data.snapshot.comments = data.snapshot.comments.slice(0, 1);
        store.db
          .prepare("UPDATE events SET data=? WHERE task_id=? AND type='review.published'")
          .run(JSON.stringify(data), task.id);
      }
      if (scenario.startsWith('legacy')) {
        const originalReview = queued.feedbackReview!;
        queued.feedback!.url = scenario.endsWith('link')
          ? queued.ref.url + '#pullrequestreview-10'
          : queued.ref.url;
        delete queued.feedbackReview;
        if (scenario === 'legacy receipt' || scenario === 'legacy empty') {
          store.db
            .prepare(
              "UPDATE events SET data=json_remove(data, '$.handle') WHERE task_id=? AND type='review.published'",
            )
            .run(task.id);
          store.db
            .prepare("INSERT INTO operations VALUES(?, ?, 'done', ?, ?)")
            .run(originalReview.marker, task.id, 'fixture', JSON.stringify(originalReview));
        }
        if (scenario === 'legacy ambiguous') {
          const other = { ...originalReview, id: '40', marker: originalReview.marker + ':other' };
          store.event(task.id, 'review.published', {
            reviewId: other.id,
            handle: other,
            snapshot: queued.feedback,
          });
        }
      }
      if (scenario === 'legacy grown journal') {
        store.event(
          task.id,
          'author.feedback_snapshot',
          structuredClone(queued.feedback),
          'legacy-author',
        );
        queued.feedback!.comments[1].body = expected[1].body;
      }
      store.saveTask(queued);
      nativeState.edited = true;
      if (scenario === 'ordinary count' || scenario === 'legacy grown') {
        // The early journal recorded only a count. The native marker attributes the added row.
        nativeState.edited = false;
        expected.forEach((finding, index) => {
          finding.body = 'Initial wording ' + tag(task.review!.marker + ':comment:' + (index + 1));
        });
      }
      if (scenario === 'legacy grown edited' || scenario === 'legacy grown journal') {
        nativeState.editOnly = 2;
        expected[0].body = 'Initial wording ' + tag(task.review!.marker + ':comment:1');
      }
      if (omit) nativeState.omitted = 1;
      if (scenario.startsWith('legacy empty') || scenario.startsWith('legacy grown')) {
        await worker.stop();
        backupDir = mkdtempSync(join(tmpdir(), 'daddyloop-repair-'));
        const path = join(backupDir, 'state.sqlite');
        await backup(store.db, path);
        reopened = new Store(path);
        worker = f.worker(run, new Engine(reopened, () => f.provider));
      }
      const current = () => (reopened ?? store).getTask(task.id);
      await worker.tick();
      await vi.waitFor(() => expect(current().state).toBe('needs_input'));
      if (omit || scenario === 'legacy ambiguous') {
        expect(run).not.toHaveBeenCalled();
        expect(current().feedback).toEqual(queued.feedback);
      } else {
        expect(run).toHaveBeenCalledOnce();
        expect(current().reason).toBe('CI worker got current feedback');
      }
      expect(current().review).toEqual(queued.review);
    } finally {
      await worker.stop();
      reopened?.close();
      store.close();
      if (backupDir) rmSync(backupDir, { recursive: true, force: true });
    }
  },
);

it.each(
  ['github', 'gitlab', 'arcadia']
    .flatMap((provider) =>
      [false, true].flatMap((ci) =>
        ['unchanged', 'target branch', 'source branch', 'source repo', 'closed', 'merged'].map(
          (change) => ({ provider, ci, change, phase: 'initial' }),
        ),
      ),
    )
    .concat(
      ['github', 'gitlab', 'arcadia'].flatMap((provider) =>
        [false, true].flatMap((ci) =>
          ['prepare', 'review read'].map((phase) => ({
            provider,
            ci,
            phase,
            change: 'target branch',
          })),
        ),
      ),
    )
    .concat(
      ['initial', 'prepare', 'review read'].flatMap((phase) => [
        ...[false, true].flatMap((ci) =>
          ['advance', 'unconfirmed advance'].map((change) => ({
            provider: 'github',
            ci,
            change,
            phase,
          })),
        ),
        ...['github', 'gitlab', 'arcadia'].flatMap((provider) =>
          ['passing', 'pending', 'missing'].map((change) => ({
            provider,
            ci: true,
            change,
            phase,
          })),
        ),
      ]),
    )
    .concat(
      ['initial', 'prepare', 'review read'].flatMap((phase) =>
        ['advance passing', 'advance pending', 'advance missing'].map((change) => ({
          provider: 'github',
          ci: true,
          change,
          phase,
        })),
      ),
    )
    .concat(
      ['prepare', 'review read'].flatMap((phase) =>
        [false, true].map((ci) => ({
          provider: 'github',
          ci,
          change: 'retarget during comparison',
          phase,
        })),
      ),
    )
    .concat(
      ['github', 'gitlab', 'arcadia'].flatMap((provider) =>
        [
          'passing',
          'pending',
          'missing',
          'unchanged',
          ...(provider === 'github'
            ? ['advance passing', 'advance pending', 'advance missing', 'advance']
            : []),
        ].flatMap((change) =>
          ['session resume', 'session resume during first read'].map((phase) => ({
            provider,
            ci: true,
            change,
            phase,
          })),
        ),
      ),
    ),
)(
  'checks the $provider PR destination before preparing a repair (ci=$ci, change=$change, phase=$phase)',
  async ({ provider, ci, change, phase }) => {
    const f = await publicationFixture(provider);
    const { task, engine, store } = f;
    const h2 = 'e'.repeat(40);
    const run = vi.fn(async () => ({
      status: 'needs_input' as const,
      summary: 'Author received the pinned repair',
      checkedHead: ci ? h2 : task.revision!.head,
    }));
    let worker = f.worker(run);
    let finishRead: (() => void) | undefined;
    try {
      await engine.publish(task.id);
      const group: ReviewGroup | undefined = phase.startsWith('session resume')
        ? {
            id: task.id,
            title: 'CI session',
            requirements: '',
            rootTaskId: task.id,
            daddy: { engine: 'codex' },
            generation: 1,
            createdAt: now(),
            updatedAt: now(),
          }
        : undefined;
      if (ci) {
        const original = store.claim()!;
        await engine.completeJob(original, f.result(), async () => h2);
        store.saveJob({ ...original, status: 'completed' });
        store.setSetting('demo-pr:1', {
          ...task.pr,
          head: h2,
          checks: 'failing',
          ...(provider === 'arcadia' && { revisionId: '8', diffHead: h2 }),
        });
        if (group) {
          const grouped = store.getTask(task.id);
          grouped.groupId = group.id;
          store.saveGroup(group);
          store.saveTask(grouped);
        }
        await engine.reconcile(task.id);
        await engine.review(task.id);
      }
      if (group) {
        const current = store.getTask(task.id);
        const first = store.activeJobs(task.id)[0];
        const duringRead = phase.endsWith('first read');
        if (duringRead) {
          const original = f.provider.getPR.bind(f.provider);
          let reading = false;
          const pausedRead = new Promise<void>((resolve) => {
            finishRead = resolve;
          });
          vi.spyOn(f.provider, 'getPR').mockImplementation(async (ref) => {
            if (
              store.jobs(task.id).some((job) => job.id === first.id && job.status === 'running')
            ) {
              reading = true;
              await pausedRead;
            }
            return original(ref);
          });
          await worker.tick();
          await vi.waitFor(() => expect(reading).toBe(true));
          expect(f.workspaces.prepare).not.toHaveBeenCalled();
          expect(run).not.toHaveBeenCalled();
        }
        store.transaction(() => pauseSessionWork(store, group, [current]));
        if (duringRead) {
          engine.onCancel(task.id);
          finishRead?.();
          await worker.stop();
          vi.mocked(f.provider.getPR).mockRestore();
          expect(f.workspaces.prepare).not.toHaveBeenCalled();
          expect(run).not.toHaveBeenCalled();
          worker = f.worker(run);
        }
        group.generation++;
        store.saveGroup(group);
        store.transaction(() => restoreSessionWork(store, group));
        expect(first.startedAt).toBeUndefined();
        expect(store.activeJobs(task.id)[0]?.firstAttemptId).toBe(first.id);
      }
      const queued = store.getTask(task.id);
      expect(queued.state).toBe('fixing');
      const pr = queued.pr!;
      const movedBase = 'd'.repeat(40);
      const ciRecovered = ['passing', 'pending', 'missing'].includes(change.split(' ').at(-1)!);
      const changes = {
        unchanged: {},
        advance: { base: movedBase, draft: false },
        'advance passing': { base: movedBase, start: movedBase, draft: false, checks: 'passing' },
        'advance pending': { base: movedBase, start: movedBase, draft: false, checks: 'pending' },
        'advance missing': { base: movedBase, start: movedBase, draft: false, checks: 'missing' },
        'retarget during comparison': { base: movedBase, draft: false },
        'unconfirmed advance': { base: movedBase, draft: false },
        passing: { checks: 'passing' },
        pending: { checks: 'pending' },
        missing: { checks: 'missing' },
        'target branch': { targetBranch: 'release' },
        'source branch': { branch: 'another-source' },
        'source repo': { cloneUrl: 'https://example.com/another/repo.git' },
        closed: { state: 'closed' },
        merged: { state: 'merged' },
      } as const;
      let retargeted = false;
      if (change.startsWith('advance') || change === 'retarget during comparison')
        Object.assign(f.provider, {
          targetAdvanced: vi.fn(async () => {
            if (change === 'retarget during comparison') retargeted = true;
            return true;
          }),
        });
      let changed = phase === 'initial' || phase.startsWith('session resume');
      if (phase === 'prepare')
        vi.mocked(f.workspaces.prepare).mockImplementation(async () => {
          changed = true;
          return '/tmp';
        });
      if (phase === 'review read') {
        const getReview = f.native.getReview.bind(f.native);
        vi.mocked(f.provider.getReview).mockImplementation(async (...args) => {
          const review = await getReview(...args);
          changed = true;
          return review;
        });
      }
      const getPR = f.provider.getPR.bind(f.provider);
      vi.spyOn(f.provider, 'getPR').mockImplementation(async (ref) => {
        const current = await getPR(ref);
        return changed &&
          store.jobs(task.id).some((job) => job.kind === 'fix' && job.status === 'running')
          ? {
              ...pr,
              ...changes[change as keyof typeof changes],
              ...(retargeted && { targetBranch: 'release' }),
            }
          : current;
      });
      await worker.tick();
      await vi.waitFor(() => expect(store.busy(task.id)).toBe(false));
      if (ciRecovered) {
        expect(run).not.toHaveBeenCalled();
        expect(store.getTask(task.id).state).toBe('awaiting_review_checks');
        store.setSetting('demo-pr:1', { ...pr, ...changes[change as keyof typeof changes] });
        await engine.review(task.id);
        expect(store.activeJobs(task.id).some((job) => job.kind === 'review')).toBe(
          change.endsWith('passing'),
        );
        if (change.startsWith('advance'))
          expect(store.getTask(task.id).revision?.base).toBe(movedBase);
      } else if (change === 'unchanged' || change === 'advance') {
        expect(run).toHaveBeenCalledOnce();
        expect(f.workspaces.prepare).toHaveBeenCalledOnce();
      } else {
        expect(run).not.toHaveBeenCalled();
        expect(f.workspaces.prepare).toHaveBeenCalledTimes(phase === 'initial' ? 0 : 1);
        expect(store.getTask(task.id).reason).toContain(
          change === 'unconfirmed advance' && phase === 'initial'
            ? 'before the queued job started'
            : 'before the queued fix started',
        );
        expect(store.getTask(task.id).pr).toEqual(pr);
      }
    } finally {
      finishRead?.();
      await worker.stop();
      store.close();
    }
  },
);

it.each(
  ['github', 'gitlab', 'arcadia'].flatMap((provider) =>
    ['first review', 'repeat review', 'external merge'].flatMap((entry) =>
      (entry === 'external merge'
        ? ['unchanged', 'prepare']
        : ['unchanged', 'prepare', 'write']
      ).map((phase) => ({ provider, entry, phase })),
    ),
  ),
)('checks the $provider destination for $entry at $phase', async ({ provider, entry, phase }) => {
  const f = await publicationFixture(provider);
  const { engine, store, task, workspaces } = f;
  const merged = entry === 'external merge';
  const updateSummary = vi.spyOn(f.provider, 'updateSummary').mockResolvedValue();
  const pr = { ...task.pr!, ...(merged && ({ state: 'merged', mergeCommit: 'merged' } as const)) };
  const retarget = () => store.setSetting('demo-pr:1', { ...pr, targetBranch: 'release' });
  if (phase === 'prepare')
    vi.mocked(workspaces.prepare).mockImplementation(async () => {
      retarget();
      return '/tmp';
    });
  const writeRejected = vi.fn();
  const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
    if (phase === 'write') retarget();
    if (!merged) {
      try {
        await input.onTool('set_summary', { body: 'Checked this target' });
      } catch (error) {
        writeRejected(error);
      }
    }
    return { status: 'completed' as const, summary: 'Reviewed this target', checkedHead: pr.head };
  });
  const worker = f.worker(run);
  try {
    const queued = store.getTask(task.id);
    // Retain the prepared native draft on the exact revision across retries.
    queued.state = 'needs_input';
    queued.reviewFinished = false;
    queued.round = entry === 'repeat review' ? 2 : 1;
    store.saveTask(queued);
    store.setSetting('demo-pr:1', pr);
    if (merged) await engine.action(task.id, 'verify-merge');
    else await engine.review(task.id, true);
    await worker.tick();
    await vi.waitFor(() => expect(store.busy(task.id)).toBe(false));
    expect(workspaces.prepare).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledTimes(phase === 'prepare' ? 0 : 1);
    expect(updateSummary).toHaveBeenCalledTimes(phase === 'unchanged' && !merged ? 1 : 0);
    expect(writeRejected).toHaveBeenCalledTimes(phase === 'write' ? 1 : 0);
    if (phase !== 'unchanged') {
      expect(store.getTask(task.id).state).toBe('needs_input');
      expect(store.getTask(task.id).reason).toMatch(/target changed|merged revision changed/);
    }
  } finally {
    await worker.stop();
    store.close();
  }
});

it.each(['initial', 'prepare', 'findings'] as const)(
  'requeues the same draft when the GitHub target advances at %s',
  async (phase) => {
    const f = await publicationFixture('github');
    const { task, store, engine, workspaces } = f;
    const base = 'd'.repeat(40);
    const pr = { ...task.pr!, draft: false };
    const advance = () => store.setSetting('demo-pr:1', { ...pr, base, start: base });
    const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
      expect(input.task.revision?.base).toBe(base);
      expect(input.task.revision?.start).toBe(base);
      expect(input.task.review?.id).toBe(task.review!.id);
      return {
        status: 'completed' as const,
        summary: 'Reviewed the new base',
        checkedHead: pr.head,
      };
    });
    const worker = f.worker(run);
    try {
      Object.assign(f.provider, { targetAdvanced: vi.fn(async () => true) });
      f.nativeState.emptyReview = true;
      const current = store.getTask(task.id);
      // A prepared, empty native draft can be carried to the new comparison base.
      current.state = 'needs_input';
      current.reviewFinished = false;
      current.snapshot!.comments = [];
      store.saveTask(current);
      store.setSetting('demo-pr:1', pr);
      const getReview = f.native.getReview.bind(f.native);
      const prior = { ...task.review!, id: '90' };
      let readingFindings = false;
      vi.mocked((f.provider as ReviewProvider).getReview).mockImplementation(
        async (ref, handle, options) => {
          if (handle.id === prior.id) {
            if (readingFindings && phase === 'findings') advance();
            return {
              ...current.snapshot!,
              status: 'published',
              comments: [{ id: '91', body: 'Prior', url: ref.url }],
            };
          }
          const snapshot = await getReview(ref, handle, options);
          return {
            ...snapshot,
            body: 'Review in progress.\n\n' + tag(handle.marker),
          };
        },
      );
      const previous = await f.provider.getReview(prRef(task), prior);
      store.event(task.id, 'review.published', {
        reviewId: prior.id,
        handle: prior,
        snapshot: previous,
      });
      await engine.review(task.id, true);
      readingFindings = true;
      if (phase === 'initial') advance();
      if (phase === 'prepare')
        vi.mocked(workspaces.prepare).mockImplementation(async () => {
          advance();
          return '/tmp';
        });
      await worker.tick();
      await vi.waitFor(() => expect(store.getTask(task.id).revision?.base).toBe(base));
      expect(run).not.toHaveBeenCalled();
      expect(store.activeJobs(task.id)).toHaveLength(1);
      expect(store.getTask(task.id).review?.id).toBe(task.review!.id);
      await worker.tick();
      await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    } finally {
      await worker.stop();
      store.close();
    }
  },
);

it.each(
  ['github', 'gitlab', 'arcadia'].flatMap((provider) =>
    [false, true].flatMap((manual) =>
      [false, true].flatMap((ci) =>
        [
          { suffix: '', quote: false },
          { suffix: '  ', quote: false },
          { suffix: ' Added after publication', quote: false },
          { suffix: '\nAdded after publication', quote: false },
          { suffix: '\n\nAdded after publication', quote: false },
          { suffix: '\n\nAdded after publication', quote: true },
        ].map(({ suffix, quote }) => ({
          provider,
          manual,
          ci,
          suffix,
          quote,
        })),
      ),
    ),
  ),
)(
  'retains the $provider finding first seen by read_review (manual=$manual, ci=$ci, suffix=$suffix, quote=$quote)',
  async ({ provider, manual, ci, suffix, quote }) => {
    const f = await publicationFixture(provider);
    const { task, store, engine, nativeState } = f;
    nativeState.appendedMarkdown = suffix;
    nativeState.markerOnOwnLine = true;
    nativeState.quoteWithOwnMarker = quote;
    const h2 = 'e'.repeat(40);
    const ids = provider === 'arcadia' ? ['pr:11', 'diff:12', 'pr:13'] : ['11', '12', '13'];
    const toolRejected = vi.fn();
    const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
      if (input.job.kind === 'fix') {
        nativeState.discovered = true;
        const snapshot = await input.onTool('read_review', {});
        expect(snapshot).toMatchObject({
          comments: expect.arrayContaining(ids.map((id) => expect.objectContaining({ id }))),
        });
        expect(snapshot).toMatchObject({
          comments: expect.arrayContaining([
            expect.objectContaining({
              id: ids[2],
              body: expect.stringMatching(suffix ? new RegExp(suffix + '$') : / -->$/),
            }),
          ]),
        });
        nativeState.discovered = false;
        await Promise.resolve(input.onTool('read_review', {})).catch(toolRejected);
        return {
          status: 'needs_input' as const,
          summary: 'Author stopped',
          checkedHead: input.task.revision!.head,
        };
      }
      const seen = Object.values(input.job.reviewFindingIds ?? {}).flat();
      return {
        status: 'completed' as const,
        summary: 'Verified published findings',
        checkedHead: input.task.revision!.head,
        verifiedCommentIds: seen,
      };
    });
    const worker = f.worker(run);
    try {
      if (manual) {
        f.markPublished();
        await engine.reconcile(task.id);
      } else await engine.publish(task.id);
      if (ci) {
        const job = store.claim()!;
        await engine.completeJob(job, f.result(), async () => h2);
        store.saveJob({ ...job, status: 'completed' });
        store.setSetting('demo-pr:1', {
          ...task.pr,
          head: h2,
          checks: 'failing',
          ...(provider === 'arcadia' && { revisionId: '8', diffHead: h2 }),
        });
        await engine.reconcile(task.id);
        await engine.review(task.id);
      }
      await worker.tick();
      await vi.waitFor(() => expect(store.busy(task.id)).toBe(false));
      const current = store.getTask(task.id);
      expect(current.reason).toBe('Author stopped');
      expect(toolRejected).toHaveBeenCalledOnce();
      store.setSetting('demo-pr:1', {
        ...current.pr,
        state: 'merged',
        mergeCommit: 'merge',
        checks: 'passing',
      });
      await engine.action(task.id, 'verify-merge');
      await worker.tick();
      await vi.waitFor(() => expect(store.busy(task.id)).toBe(false));
      expect(run).toHaveBeenCalledTimes(1);
      expect(store.getTask(task.id).state).toBe('needs_input');
      nativeState.discovered = true;
      await engine.action(task.id, 'verify-merge');
      await worker.tick();
      await vi.waitFor(() => expect(store.getTask(task.id).state).toBe('complete'));
      expect(run).toHaveBeenCalledTimes(2);
      expect(Object.values(run.mock.calls[1][0].job.reviewFindingIds ?? {}).flat()).toEqual(
        expect.arrayContaining(ids),
      );
    } finally {
      await worker.stop();
      store.close();
    }
  },
);

it.each(
  ['github', 'gitlab', 'arcadia'].flatMap((provider) =>
    [false, true].map((pending) => ({ provider, pending })),
  ),
)(
  'rechecks the merged $provider PR after reading findings (pending=$pending)',
  async ({ provider, pending }) => {
    const f = await publicationFixture(provider);
    const { task, store, engine } = f;
    const ids = f.expected.map(({ id }) => id);
    const merged = {
      ...task.pr!,
      state: 'merged',
      mergeCommit: 'merged',
      checks: 'passing',
    } as const;
    let acceptingReport = false;
    const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
      acceptingReport = true;
      return {
        status: 'completed' as const,
        summary: 'Verified merged findings',
        checkedHead: input.task.revision!.head,
        verifiedCommentIds: ids,
      };
    });
    const worker = f.worker(run);
    try {
      await engine.publish(task.id);
      const queued = store.claim()!;
      store.saveJob({ ...queued, status: 'cancelled' });
      const current = store.getTask(task.id);
      current.state = 'needs_input';
      store.saveTask(current);
      store.setSetting('demo-pr:1', merged);
      vi.mocked((f.provider as ReviewProvider).getReview).mockImplementation(async (...args) => {
        const snapshot = await f.native.getReview(...args);
        if (acceptingReport && pending)
          store.setSetting('demo-pr:1', { ...merged, checks: 'pending' });
        return snapshot;
      });
      await engine.action(task.id, 'verify-merge');
      await worker.tick();
      await vi.waitFor(() => expect(store.busy(task.id)).toBe(false));
      expect(run).toHaveBeenCalledOnce();
      expect(store.getTask(task.id)).toMatchObject({
        state: pending ? 'awaiting_checks' : 'complete',
        pr: { mergeCommit: 'merged', checks: pending ? 'pending' : 'passing' },
      });
      if (pending) {
        acceptingReport = false;
        store.setSetting('demo-pr:1', merged);
        await engine.reconcile(task.id);
        expect(store.getTask(task.id).state).toBe('complete');
      }
    } finally {
      await worker.stop();
      store.close();
    }
  },
);

it.each(
  ['github', 'gitlab', 'arcadia'].flatMap((provider) =>
    [
      'read_review',
      'set_summary',
      'record_decision',
      'publication',
      'failed sibling',
      'legacy chat with no ID journal',
      'legacy author chat with no ID journal',
      'legacy author fix with no ID journal',
      ...(provider === 'github' ? ['chained incomplete reads'] : []),
      ...(provider !== 'arcadia' ? ['failed page', 'successful page'] : []),
      ...(provider === 'gitlab'
        ? ['legacy receipt only', 'legacy collision', 'quoted marker']
        : []),
      ...(provider === 'arcadia' ? ['quoted marker'] : []),
      ...(provider === 'github' ? ['discard race'] : []),
      ...(provider === 'arcadia' ? ['adapter publish', 'adapter edit'] : []),
      ...(provider === 'gitlab'
        ? ['draft ID collision read_review', 'draft ID collision reconcile']
        : []),
      ...(provider === 'github' ? ['copied GitHub marker'] : []),
      ...(provider === 'github'
        ? []
        : [
            'partial publication with another draft',
            'missing summary via reconcile',
            'draft summary via reconcile',
            'missing summary via read_review',
            'draft summary via read_review',
          ]),
    ].flatMap((source) =>
      (provider === 'github' && source.includes('with no ID journal')
        ? ['same case', 'mixed case', 'other PR']
        : ['same case']
      ).map((link) => ({ provider, source, link })),
    ),
  ),
)('retains a $provider finding from $source across SQLite reopen ($link)', async (test) => {
  const { provider, source, link } = test;
  const f = await publicationFixture(provider);
  const { task, store, engine, nativeState } = f;
  if (link !== 'same case') {
    task.ref.repo = 'Test/Repo';
    task.ref.url = task.ref.url.replace('/test/repo/', '/Test/Repo/');
    store.saveTask(task);
  }
  const directory = mkdtempSync(join(tmpdir(), 'daddyloop-first-publication-'));
  const path = join(directory, 'state.sqlite');
  let reopened: Store | undefined;
  let worker: Worker | undefined;
  const priorIds = f.expected.map(({ id }) => id);
  const collision = source.startsWith('draft ID collision') || source === 'legacy collision';
  const legacyChat = source.includes('with no ID journal');
  const legacyAuthor = source.startsWith('legacy author');
  const paged = source.endsWith('page');
  const copied = source === 'copied GitHub marker';
  const identity = collision || copied;
  const discoveredId = provider === 'arcadia' ? 'pr:13' : collision ? '51' : '13';
  const partial = source.includes('summary') && source !== 'set_summary';
  const reviewerTool =
    source === 'read_review' ||
    source === 'set_summary' ||
    source === 'record_decision' ||
    source.endsWith('read_review') ||
    source === 'failed sibling' ||
    legacyChat ||
    paged ||
    [
      'legacy receipt only',
      'legacy collision',
      'quoted marker',
      'chained incomplete reads',
    ].includes(source) ||
    source === 'adapter edit' ||
    copied;
  let verifyDiscovered = false;
  let checkpointTaken = false;
  const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
    const ids = Object.values(input.job.reviewFindingIds ?? {}).flat();
    if ((paged || legacyChat) && verifyDiscovered && link !== 'other PR')
      expect(input.task.snapshot?.comments).toContainEqual(
        expect.objectContaining({ id: discoveredId, body: 'Updated discovered Markdown' }),
      );
    return {
      status: 'completed' as const,
      summary: 'Verified published findings',
      checkedHead: input.task.revision!.head,
      verifiedCommentIds: verifyDiscovered ? ids : ids.filter((id) => id !== discoveredId),
    };
  });
  try {
    if (partial) {
      nativeState.summary = source.startsWith('missing') ? 'missing' : 'draft';
      nativeState.unrelatedDraft = true;
      nativeState.omitted = 2;
    }
    nativeState.collision = collision;
    nativeState.copyMarker = copied;
    if (identity) nativeState.omitted = 1;
    if (source === 'discard race') {
      nativeState.discovered = true;
      nativeState.publishOnDiscard = 4;
      store.saveTask({
        ...task,
        snapshot: { ...task.snapshot!, comments: [] },
        state: 'awaiting_review_checks',
        reviewFinished: false,
      });
      store.setSetting('demo-pr:1', { ...task.pr, checks: 'failing' });
      await expect(engine.review(task.id)).rejects.toMatchObject({ code: 'draft_changed' });
      expect(nativeState.deletes).toBe(0);
    } else if (source === 'adapter publish') {
      nativeState.discovered = true;
      nativeState.publishOnRead = 2;
      await expect(engine.broker.publish(task)).rejects.toMatchObject({
        code: 'review_not_draft',
      });
      expect(nativeState.sends).toBe(0);
    } else if (reviewerTool) {
      const reviewing = store.getTask(task.id);
      reviewing.state = 'reviewing';
      reviewing.reviewFinished = false;
      store.saveTask(reviewing);
      store.enqueue(
        reviewing,
        legacyAuthor ? 'author' : 'reviewer',
        source === 'legacy author fix with no ID journal'
          ? 'fix'
          : legacyChat || source === 'chained incomplete reads'
            ? 'chat'
            : 'review',
        'Check the review',
      );
      const job = store.claim()!;
      if (source !== 'adapter edit') f.markPublished();
      if (source === 'failed sibling' || paged || source === 'quoted marker') {
        await expect(engine.broker.call(job, 'read_review', {})).resolves.toMatchObject({
          status: 'published',
        });
        nativeState.failSibling = source === 'failed sibling';
        if (paged) nativeState.nextPage = source === 'failed page' ? 'failure' : 'success';
        if (source === 'quoted marker') nativeState.copyMarker = true;
      }
      nativeState.discovered = source !== 'adapter edit';
      if (source === 'chained incomplete reads') {
        nativeState.discovered = false;
        nativeState.nextPage = 'failure';
        nativeState.extraPageFiller = 1;
        // Keep 100 rows on the first attempt without exposing the new ID.
        nativeState.omitted = -1;
        const first = expect(engine.broker.call(job, 'read_review', {})).rejects.toThrow();
        f.releaseSibling();
        await first;
        nativeState.nextPage = 'success';
        nativeState.discovered = true;
        nativeState.failMetadata = true;
        await expect(engine.broker.call(job, 'read_review', {})).rejects.toThrow();
        nativeState.failMetadata = false;
      } else if (source === 'failed sibling' || source === 'failed page') {
        const failed = expect(engine.broker.call(job, 'read_review', {})).rejects.toThrow();
        try {
          if (paged) await f.secondPageRequested;
          else await new Promise<void>((resolve) => setImmediate(resolve));
          await backup(store.db, path);
          checkpointTaken = true;
        } finally {
          f.releaseSibling();
          await failed;
        }
      } else if (source === 'adapter edit') {
        nativeState.publishOnEdit = true;
        nativeState.discovered = true;
        await expect(
          engine.broker.call(job, 'edit_comment', {
            id: 'pr:11',
            body: 'Edited draft',
          }),
        ).resolves.toMatchObject({ id: 'pr:11' });
      } else if (source === 'legacy receipt only' || source === 'legacy collision' || legacyChat) {
        const result = (await engine.broker.call(job, 'read_review', {})) as ReviewSnapshot;
        if (link !== 'same case') {
          for (const comment of result.comments)
            comment.url =
              task.ref.url
                .toLowerCase()
                .replace('/pull/1', link === 'other PR' ? '/pull/9' : '/pull/1') +
              '#discussion_r' +
              comment.id;
        }
        store.event(task.id, 'tool.completed', { tool: 'read_review', result }, job.id);
        store.db
          .prepare("DELETE FROM events WHERE task_id=? AND type='review.findings_observed'")
          .run(task.id);
        if (collision)
          store.event(task.id, 'review.findings_observed', {
            handle: task.review,
            ids: ['12', '51'],
            publishedMarkers: [[tag(task.review!.marker + ':comment:1'), '51']],
          });
      } else if (identity) {
        await expect(engine.broker.call(job, 'read_review', {})).resolves.toMatchObject({
          comments: expect.arrayContaining([expect.objectContaining({ id: discoveredId })]),
        });
      } else if (source === 'set_summary')
        await expect(
          engine.broker.call(job, 'set_summary', { body: 'New summary' }),
        ).rejects.toThrow();
      else if (source === 'record_decision')
        await engine.broker.call(job, 'record_decision', {
          outcome: 'verified',
          commentId: priorIds[0],
          reason: 'One finding verified',
        });
      else
        await expect(engine.broker.call(job, 'read_review', {})).resolves.toMatchObject({
          status: partial ? 'partial' : 'published',
          comments: expect.arrayContaining(
            [...(partial ? priorIds.slice(0, 1) : priorIds), discoveredId].map((id) =>
              expect.objectContaining({ id }),
            ),
          ),
        });
    } else {
      f.markPublished();
      nativeState.discovered = true;
      nativeState.omitted = identity ? 1 : 2;
      nativeState.unrelatedDraft = partial || source === 'partial publication with another draft';
      if (nativeState.unrelatedDraft)
        await expect(f.native.getReview(prRef(task), task.review!)).resolves.toMatchObject({
          status: 'partial',
        });
      await engine.reconcile(task.id);
      expect(store.getTask(task.id).state).toBe('needs_input');
    }
    const held = store.getTask(task.id);
    expect(held.snapshot?.status).toBe('draft');
    if (!checkpointTaken) await backup(store.db, path);
    reopened = new Store(path);
    const recovered = new Engine(reopened, () => f.provider);
    if (reviewerTool) recovered.recoverInterruptedJobs();
    worker = f.worker(run, recovered);
    store.setSetting('demo-pr:1', { ...held.pr, state: 'merged', mergeCommit: 'merge' });
    nativeState.omitted = identity ? 1 : -1;
    nativeState.failSibling = false;
    if (paged) nativeState.nextPage = 'success';
    delete nativeState.summary;
    nativeState.unrelatedDraft = false;
    nativeState.discovered = identity;
    if (source === 'adapter publish' || source === 'discard race')
      await recovered.reconcile(task.id);
    const attempt = async () => {
      await recovered.action(task.id, 'verify-merge');
      await worker!.tick();
      await vi.waitFor(() => expect(reopened!.busy(task.id)).toBe(false));
    };
    if (link === 'other PR') verifyDiscovered = true;
    await attempt();
    if (link === 'other PR') {
      expect(run).toHaveBeenCalledOnce();
      expect(reopened.getTask(task.id).state).toBe('complete');
      return;
    }
    expect(run).not.toHaveBeenCalled();
    expect(reopened.getTask(task.id).state).toBe('needs_input');
    nativeState.discovered = true;
    nativeState.omitted = -1;
    if (paged || legacyChat) {
      nativeState.edited = true;
      nativeState.editOnly = 3;
    }
    await attempt();
    expect(run).toHaveBeenCalledOnce();
    expect(reopened.getTask(task.id).state).toBe('needs_input');
    expect(Object.values(run.mock.calls[0][0].job.reviewFindingIds ?? {}).flat()).toContain(
      discoveredId,
    );
    verifyDiscovered = true;
    await attempt();
    expect(reopened.getTask(task.id).state).toBe('complete');
  } finally {
    await worker?.stop();
    reopened?.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each(
  ['github', 'gitlab', 'arcadia'].flatMap((provider) =>
    [
      'read_review',
      'reconcile',
      ...(provider === 'gitlab'
        ? [
            'legacy tool receipt',
            'legacy chat receipt',
            'established ID and later draft',
            'mapping before failed page',
            'mapping before successful page',
          ]
        : []),
      ...(provider === 'arcadia' ? ['interrupted remap', 'complete remap'] : []),
    ].map((first) => ({ provider, first })),
  ),
)(
  'keeps the edited $provider finding after a first read by $first',
  async ({ provider, first }) => {
    const f = await publicationFixture(provider);
    const { task, store, engine, nativeState } = f;
    const directory = mkdtempSync(join(tmpdir(), 'daddyloop-edited-publication-'));
    const path = join(directory, 'state.sqlite');
    let reopened: Store | undefined;
    let worker: Worker | undefined;
    const remapped = first.endsWith('remap');
    const stableRemap = first === 'established ID and later draft';
    const mappedPage = first.startsWith('mapping before');
    const expected = {
      ...f.expected[0],
      ...(remapped ? { id: 'pr:21' } : stableRemap ? { id: '51' } : {}),
    };
    const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
      expect(input.task.snapshot?.comments).toEqual(
        expect.arrayContaining([expect.objectContaining(expected)]),
      );
      return {
        status: 'completed' as const,
        summary: 'Verified edited finding',
        checkedHead: input.task.revision!.head,
        verifiedCommentIds: Object.values(input.job.reviewFindingIds ?? {}).flat(),
      };
    });
    try {
      f.markPublished();
      nativeState.remapArc = remapped;
      nativeState.stableRemap = stableRemap;
      if (first === 'reconcile') {
        await engine.reconcile(task.id);
        store.cancelJobs(task.id);
      }
      const reviewing = store.getTask(task.id);
      reviewing.state = 'reviewing';
      reviewing.reviewFinished = false;
      store.saveTask(reviewing);
      store.enqueue(
        reviewing,
        'reviewer',
        first === 'legacy chat receipt' ? 'chat' : 'review',
        'Check the review',
      );
      const job = store.claim()!;
      if (first === 'read_review') {
        await expect(engine.broker.call(job, 'read_review', {})).resolves.toMatchObject({
          status: 'published',
          comments: f.expected.map(({ id }) => expect.objectContaining({ id })),
        });
      }
      if (first.startsWith('legacy')) {
        const result = await engine.broker.call(job, 'read_review', {});
        store.event(task.id, 'tool.completed', { tool: 'read_review', result }, job.id);
        store.db
          .prepare(
            `UPDATE events SET data=json_remove(data,'$.publishedMarkers')
          WHERE task_id=? AND type='review.findings_observed'`,
          )
          .run(task.id);
      }
      if (stableRemap) {
        await engine.broker.call(job, 'record_decision', {
          outcome: 'verified',
          commentId: '51',
          reason: 'Reviewed the original text',
        });
        nativeState.edited = true;
        nativeState.editOnly = 1;
        nativeState.sameNumberDraft = true;
        const result = await engine.broker.call(job, 'read_review', {});
        expect(result).toMatchObject({ status: 'partial', publishedCommentIds: ['51', '12'] });
        store.event(task.id, 'tool.completed', { tool: 'read_review', result }, job.id);
        nativeState.sameNumberDraft = false;
      } else if (mappedPage) {
        nativeState.discovered = true;
        nativeState.nextPage = first.endsWith('failed page') ? 'failure' : 'success';
        if (nativeState.nextPage === 'failure') {
          const failed = expect(engine.broker.call(job, 'read_review', {})).rejects.toThrow();
          f.releaseSibling();
          await failed;
        } else await engine.broker.call(job, 'read_review', {});
        nativeState.nextPage = 'success';
      } else if (first === 'interrupted remap') {
        nativeState.failSibling = true;
        const failed = expect(engine.broker.call(job, 'read_review', {})).rejects.toThrow();
        f.releaseSibling();
        await failed;
        nativeState.failSibling = false;
      } else if (remapped) await engine.broker.call(job, 'read_review', {});
      nativeState.edited = true;
      nativeState.editOnly = 1;
      if (!first.startsWith('legacy') && !remapped && !stableRemap && !mappedPage)
        await expect(engine.broker.call(job, 'read_review', {})).resolves.toMatchObject({
          status: 'published',
          comments: expect.arrayContaining([expect.objectContaining(expected)]),
        });
      await backup(store.db, path);
      reopened = new Store(path);
      const recovered = new Engine(reopened, () => f.provider);
      recovered.recoverInterruptedJobs();
      worker = f.worker(run, recovered);
      store.setSetting('demo-pr:1', { ...reviewing.pr, state: 'merged', mergeCommit: 'merge' });
      nativeState.omitted = 1;
      const attempt = async () => {
        await recovered.action(task.id, 'verify-merge');
        await worker!.tick();
        await vi.waitFor(() => expect(reopened!.busy(task.id)).toBe(false));
      };
      await attempt();
      expect(run).not.toHaveBeenCalled();
      expect(reopened.getTask(task.id).state).toBe('needs_input');
      nativeState.omitted = -1;
      await attempt();
      expect(run).toHaveBeenCalledOnce();
      expect(reopened.getTask(task.id).state).toBe('complete');
    } finally {
      await worker?.stop();
      reopened?.close();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it.each(
  ['gitlab', 'arcadia'].flatMap((provider) =>
    [false, true].flatMap((manual) =>
      [
        { missing: false, fenced: false },
        { missing: true, fenced: false },
        { missing: true, fenced: true },
      ].map(({ missing, fenced }) => ({ provider, manual, missing, fenced })),
    ),
  ),
)(
  'preserves $provider author findings when a new note quotes a finding (manual=$manual, missing=$missing, fenced=$fenced)',
  async ({ provider, manual, missing, fenced }) => {
    const f = await publicationFixture(provider);
    const { task, store, engine, nativeState } = f;
    const dir = mkdtempSync(join(tmpdir(), 'daddyloop-quoted-finding-'));
    const path = join(dir, 'state.sqlite');
    const ids = [...f.expected.map(({ id }) => id), provider === 'arcadia' ? 'pr:13' : '13'];
    let reopened: Store | undefined;
    let worker: Worker | undefined;
    const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
      expect(input.task.feedback?.comments.map(({ id }) => id)).toEqual(
        expect.arrayContaining(ids),
      );
      expect(await input.onTool('read_review', {})).toMatchObject({
        comments: expect.arrayContaining(ids.map((id) => expect.objectContaining({ id }))),
      });
      return {
        status: 'needs_input' as const,
        summary: 'Received all three findings',
        checkedHead: task.revision!.head,
      };
    });
    const merge = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => ({
      status: 'completed' as const,
      summary: 'Checked all findings',
      checkedHead: input.task.revision!.head,
      verifiedCommentIds: ids,
    }));
    try {
      nativeState.quoteWithOwnMarker = !fenced;
      nativeState.fencedCopy = fenced;
      if (manual) {
        f.markPublished();
        nativeState.omitted = missing ? 1 : -1;
        nativeState.discovered = true;
        await engine.reconcile(task.id);
      } else {
        f.publishWithQuote(missing);
        await engine.publish(task.id);
      }
      worker = f.worker(run);
      await worker.tick();
      await vi.waitFor(() => expect(store.busy(task.id)).toBe(false));
      expect(run).toHaveBeenCalledTimes(missing ? 0 : 1);
      expect(store.getTask(task.id).state).toBe('needs_input');
      expect(store.getTask(task.id).snapshot?.comments).toHaveLength(missing ? 2 : 3);
      await worker.stop();
      worker = undefined;

      await backup(store.db, path);
      reopened = new Store(path);
      const recovered = new Engine(reopened, () => f.provider);
      nativeState.omitted = 1;
      store.setSetting('demo-pr:1', { ...task.pr, state: 'merged', mergeCommit: 'merge' });
      await recovered.reconcile(task.id);
      worker = f.worker(merge, recovered);
      const attempt = async () => {
        await recovered.action(task.id, 'verify-merge');
        await worker!.tick();
        await vi.waitFor(() => expect(reopened!.busy(task.id)).toBe(false));
      };
      await attempt();
      expect(merge).not.toHaveBeenCalled();
      expect(reopened.getTask(task.id).state).toBe('needs_input');
      nativeState.omitted = -1;
      if (fenced) nativeState.fencedCopy = false;
      await attempt();
      expect(merge).toHaveBeenCalledOnce();
      expect(reopened.getTask(task.id).state).toBe('complete');
    } finally {
      await worker?.stop();
      reopened?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it.each(
  ['gitlab', 'arcadia'].flatMap((provider) =>
    [
      'before create',
      'during create',
      'later read_review',
      'later record_decision',
      'acceptance old new ID',
      'acceptance draft new ID',
      'acceptance old edit',
      'acceptance draft edit',
      'acceptance draft missing',
      ...(provider === 'arcadia' ? ['acceptance draft deleted'] : []),
      'publication sibling edit with new ID',
      ...(provider === 'gitlab'
        ? [
            'publication retry before adapter',
            'publication retry inside adapter',
            'publication retry on PUT',
          ]
        : []),
      'acceptance sibling missing with new ID',
      'acceptance sibling edit with new ID',
      'acceptance sibling reverse with new ID',
      ...(provider === 'arcadia' ? ['acceptance sibling deleted with new ID'] : []),
      'acceptance unchanged',
    ].map((first) => ({ provider, first })),
  ),
)(
  'retains a $provider finding first seen $first through the next review',
  async ({ provider, first }) => {
    const f = await publicationFixture(provider);
    const { task, store, engine, nativeState } = f;
    const dir = mkdtempSync(join(tmpdir(), 'daddyloop-create-observation-'));
    const path = join(dir, 'state.sqlite');
    const id = provider === 'arcadia' ? 'pr:13' : '13';
    let reopened: Store | undefined;
    let worker: Worker | undefined;
    const acceptance = first.startsWith('acceptance');
    const siblingCase = first.includes(' sibling ');
    const reverse = first.includes(' reverse ');
    const newId = reverse ? (provider === 'arcadia' ? 'pr:27' : '27') : id;
    let afterReport = false;
    const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
      afterReport = true;
      return {
        status: 'completed' as const,
        summary: 'Checked all findings',
        checkedHead: input.task.revision!.head,
        verifiedCommentIds: Object.values(input.job.reviewFindingIds ?? {}).flat(),
      };
    });
    try {
      f.markPublished();
      nativeState.discovered = first === 'before create';
      await engine.reconcile(task.id);
      const original = store.claim()!;
      const head = 'e'.repeat(40);
      await engine.completeJob(original, f.result(), async () => head);
      store.saveJob({ ...original, status: 'completed' });
      nativeState.discovered = false;
      if (siblingCase) {
        const sibling = { ...task.review!, id: '25', marker: task.review!.marker + '-sibling' };
        nativeState.siblingReview = sibling;
        const snapshot = await f.native.getReview(prRef(task), sibling, {
          publishedEvidence: true,
        });
        expect(snapshot.comments).toHaveLength(1);
        store.event(task.id, 'review.published', {
          reviewId: sibling.id,
          handle: sibling,
          snapshot,
        });
      }
      const next = {
        ...task.pr,
        head,
        checks: 'passing',
        ...(provider === 'arcadia' && { revisionId: '8', diffHead: head }),
      };
      store.setSetting('demo-pr:1', next);
      await engine.reconcile(task.id);
      nativeState.createdWithFinding =
        !acceptance && !first.startsWith('publication') && !first.startsWith('later');
      await engine.review(task.id);
      expect(store.getTask(task.id).review?.id).toBe('30');
      if (first.startsWith('later')) {
        const job = store.claim()!;
        expect(job.kind).toBe('review');
        nativeState.discovered = true;
        await engine.broker.call(
          job,
          first.slice('later '.length),
          first.endsWith('decision')
            ? { commentId: f.expected[0].id, outcome: 'verified', reason: 'One finding checked' }
            : {},
        );
        nativeState.discovered = false;
      }
      if (first.startsWith('publication retry')) {
        worker = f.worker(run);
        await worker.tick();
        await vi.waitFor(() => expect(store.busy(task.id)).toBe(false));
        expect(store.getTask(task.id).state, store.getTask(task.id).reason).toBe(
          'awaiting_publication',
        );
        const onPut = first.endsWith('PUT');
        if (first.endsWith('before adapter')) {
          nativeState.failPublicationAt = 'notes';
        } else {
          vi.mocked(f.provider.publish).mockImplementationOnce(async (...args) => {
            nativeState.failPublicationAt = onPut ? 'send' : 'notes';
            return f.native.publish(...args);
          });
        }
        await worker.tick();
        expect(store.getTask(task.id).state).toBe('needs_input');
        expect(nativeState.sends).toBe(onPut ? 1 : 0);
        nativeState.failPublicationAt = undefined;
        await worker.stop();
        await backup(store.db, path);
        reopened = new Store(path);
        const recovered = new Engine(reopened, () => f.provider);
        recovered.recoverInterruptedJobs();
        worker = f.worker(run, recovered);
        await recovered.action(task.id, 'resume');
        await worker.tick();
        expect(nativeState.sends).toBe(1);
        expect(reopened.getTask(task.id).state).toBe(onPut ? 'needs_input' : 'complete');
        return;
      }
      if (first.startsWith('publication')) {
        worker = f.worker(run);
        await worker.tick();
        await vi.waitFor(() => expect(store.busy(task.id)).toBe(false));
        expect(store.getTask(task.id).state, store.getTask(task.id).reason).toBe(
          'awaiting_publication',
        );
        const publish = vi.mocked(f.provider.publish);
        publish.mockImplementationOnce((...args) => {
          nativeState.siblingFinding = 'edited';
          nativeState.discovered = true;
          return f.native.publish(...args);
        });
        expect((await engine.publish(task.id)).state).toBe('needs_input');
        expect(nativeState.sends).toBe(0);
        nativeState.siblingFinding = 'visible';
        nativeState.discovered = false;
        await engine.review(task.id, true);
        await worker.tick();
        await vi.waitFor(() => expect(store.busy(task.id)).toBe(false));
        expect(run).toHaveBeenCalledOnce();
        expect(store.getTask(task.id).state).toBe('needs_input');
        nativeState.discovered = true;
        await engine.review(task.id, true);
        await worker.tick();
        await vi.waitFor(() => expect(store.busy(task.id)).toBe(false));
        expect(run).toHaveBeenCalledTimes(2);
        expect(Object.values(run.mock.calls[1][0].job.reviewFindingIds ?? {}).flat()).toContain(id);
        expect(store.getTask(task.id).state).toBe('awaiting_publication');
        return;
      }
      await backup(store.db, path);
      reopened = new Store(path);
      let recovered = new Engine(reopened, () => f.provider);
      recovered.recoverInterruptedJobs();
      store.setSetting('demo-pr:1', { ...next, state: 'merged', mergeCommit: 'merge' });
      await recovered.reconcile(task.id);
      worker = f.worker(run, recovered);
      const attempt = async () => {
        await recovered.action(task.id, 'verify-merge');
        await worker!.tick();
        await vi.waitFor(() => expect(reopened!.busy(task.id)).toBe(false));
      };
      if (acceptance) {
        let finalReads = 0;
        const getReview = vi.mocked((f.provider as ReviewProvider).getReview);
        getReview.mockImplementation((...args) => {
          const handleId = first.includes(' draft ') || siblingCase ? '30' : '10';
          if (afterReport && args[1].id === handleId && ++finalReads === 2) {
            if (siblingCase) {
              if (reverse) {
                nativeState.omitted = 1;
                nativeState.siblingExtra = true;
              } else {
                nativeState.discovered = true;
                nativeState.siblingFinding = first.includes(' missing ')
                  ? 'missing'
                  : first.includes(' deleted ')
                    ? 'deleted'
                    : 'edited';
              }
            } else if (first.endsWith('new ID')) nativeState.discovered = true;
            if (first.endsWith('missing')) nativeState.omitted = 1;
            if (first.endsWith('deleted')) nativeState.deleted = 1;
            if (first.endsWith('edit')) {
              nativeState.edited = true;
              nativeState.editOnly = 1;
            }
          }
          return f.native.getReview(...args);
        });
        await attempt();
        expect(run.mock.calls.length, reopened.getTask(task.id).reason).toBe(1);
        expect(reopened.getTask(task.id).state).toBe(
          first.endsWith('unchanged') ? 'complete' : 'needs_input',
        );
        if (!first.endsWith('unchanged')) {
          nativeState.omitted = -1;
          nativeState.deleted = -1;
          if (siblingCase) {
            nativeState.siblingFinding = 'visible';
            nativeState.discovered = false;
            nativeState.siblingExtra = false;
            await worker!.stop();
            reopened.close();
            reopened = new Store(path);
            recovered = new Engine(reopened, () => f.provider);
            worker = f.worker(run, recovered);
            await attempt();
            expect(run).toHaveBeenCalledOnce();
            expect(reopened.getTask(task.id).state).toBe('needs_input');
            nativeState.discovered = !reverse;
            nativeState.siblingExtra = reverse;
          }
          await attempt();
          expect(run).toHaveBeenCalledTimes(2);
          expect(run.mock.calls[1][0].prompt).toContain(
            reverse
              ? 'Extra sibling'
              : first.endsWith('edit')
                ? 'Updated general Markdown'
                : 'Initial wording',
          );
          if (first.endsWith('new ID'))
            expect(Object.values(run.mock.calls[1][0].job.reviewFindingIds ?? {}).flat()).toContain(
              newId,
            );
          expect(reopened.getTask(task.id).state).toBe('complete');
        }
        return;
      }
      await attempt();
      expect(run).not.toHaveBeenCalled();
      expect(reopened.getTask(task.id).state).toBe('needs_input');
      nativeState.discovered = true;
      nativeState.edited = true;
      nativeState.editOnly = 3;
      await attempt();
      expect(run).toHaveBeenCalledOnce();
      expect(Object.values(run.mock.calls[0][0].job.reviewFindingIds ?? {}).flat()).toContain(id);
      expect(run.mock.calls[0][0].prompt).toContain('Updated discovered Markdown');
      expect(reopened.getTask(task.id).state).toBe('complete');
    } finally {
      await worker?.stop();
      reopened?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it.each([false, true])(
  'keeps an empty GitHub publication confirmed across restart (pending=%s)',
  async (pending) => {
    const f = await publicationFixture('github');
    const { task, engine, store, nativeState } = f;
    const dir = mkdtempSync(join(tmpdir(), 'daddyloop-empty-publication-'));
    let reopened: Store | undefined;
    let worker: Worker | undefined;
    const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => ({
      status: 'completed' as const,
      summary: 'Checked the merge',
      checkedHead: input.task.revision!.head,
    }));
    try {
      store.saveTask({
        ...task,
        snapshot: { ...task.snapshot!, comments: [] },
        state: 'reviewing',
      });
      nativeState.emptyReview = true;
      f.markPublished();
      store.enqueue(store.getTask(task.id), 'reviewer', 'chat', 'Confirm empty publication');
      const job = store.claim()!;
      await expect(engine.broker.call(job, 'read_review', {})).resolves.toMatchObject({
        status: 'published',
        comments: [],
      });
      const path = join(dir, 'state.sqlite');
      await backup(store.db, path);
      reopened = new Store(path);
      const recovered = new Engine(reopened, () => f.provider);
      recovered.recoverInterruptedJobs();
      store.setSetting('demo-pr:1', { ...task.pr, state: 'merged', mergeCommit: 'merge' });
      nativeState.published = !pending;
      await recovered.action(task.id, 'verify-merge');
      worker = f.worker(run, recovered);
      await worker.tick();
      await vi.waitFor(() => expect(reopened!.busy(task.id)).toBe(false));
      expect(run).toHaveBeenCalledTimes(pending ? 0 : 1);
      expect(reopened.getTask(task.id).state).toBe(pending ? 'needs_input' : 'complete');
    } finally {
      await worker?.stop();
      reopened?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it.each([
  ['github', 'manual', 1],
  ['github', 'manual', 2],
  ['gitlab', 'automatic', 2],
  ['arcadia', 'automatic', 2],
] as const)(
  'hands the author current %s feedback after %s publication (PR read %d)',
  async (provider, publication, timing) => {
    const f = await publicationFixture(provider);
    const { task, store, engine, expected, nativeState } = f;
    const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
      expect(input.task.feedback?.comments[1]).toMatchObject(expected[1]);
      expect(input.prompt).toContain('Updated inline');
      expect(await input.onTool('read_review', {})).toMatchObject({
        status: 'published',
        comments: [expect.anything(), expect.objectContaining(expected[1])],
      });
      return {
        status: 'needs_input' as const,
        summary: 'Author received the latest text',
        checkedHead: task.revision!.head,
      };
    });
    const worker = f.worker(run);
    try {
      if (publication === 'manual') {
        f.markPublished();
        await engine.reconcile(task.id);
      } else await engine.publish(task.id);
      expect(store.getTask(task.id).state).toBe('fixing');
      const read = f.provider.getPR.bind(f.provider);
      let reads = 0;
      vi.spyOn(f.provider, 'getPR').mockImplementation(async (ref) => {
        const pr = await read(ref);
        if (++reads === timing) {
          nativeState.edited = true;
          nativeState.editOnly = 2;
          const observed = await engine.broker.observeReview(
            store.getTask(task.id),
            task.review!,
            f.provider,
          );
          expect(observed.comments[1]).toMatchObject(expected[1]);
        }
        return pr;
      });
      await worker.tick();
      await vi.waitFor(() =>
        expect(store.getTask(task.id).reason).toBe('Author received the latest text'),
      );
      expect(run).toHaveBeenCalledOnce();
      expect(store.getTask(task.id).feedback?.comments[1]).toMatchObject(expected[1]);
      expect(nativeState.sends).toBe(publication === 'manual' ? 0 : provider === 'arcadia' ? 1 : 3);
    } finally {
      await worker.stop();
      store.close();
    }
  },
);

it.each([
  ['manual', 1, 404, 'add'],
  ['manual', 2, 404, 'add'],
  ['automatic', 2, 503, 'add'],
  ['manual', 2, 404, 'edit'],
  ['automatic', 2, 503, 'edit'],
  ['manual', 2, 404, 'edit', true],
  ['automatic', 2, 503, 'edit', true],
] as const)(
  'rechecks GitHub findings before the author starts (%s publication, PR read %d, HTTP %d, %s, repeat=%s)',
  async (publication, timing, status, change, repeat: boolean = false) => {
    const edit = change === 'edit';
    const f = await publicationFixture('github');
    const { task, store, engine, nativeState } = f;
    const run = vi.fn(async (input: Parameters<DemoRuntime['run']>[0]) => {
      expect(await input.onTool('read_review', {})).toMatchObject({
        status: 'published',
        comments: [
          expect.objectContaining({ id: '11' }),
          edit ? expect.objectContaining(f.expected[1]) : expect.objectContaining({ id: '12' }),
          ...(edit
            ? []
            : [expect.objectContaining({ id: '13', body: 'Updated discovered Markdown' })]),
        ],
      });
      return {
        status: 'needs_input' as const,
        summary: 'Author received the latest findings',
        checkedHead: input.task.revision!.head,
      };
    });
    const worker = f.worker(run);
    try {
      if (publication === 'manual') {
        f.markPublished();
        await engine.reconcile(task.id);
      } else await engine.publish(task.id);
      expect(store.getTask(task.id).state).toBe('fixing');
      const observeChange = async () => {
        nativeState.discovered = !edit;
        nativeState.edited = true;
        nativeState.editOnly = edit ? 2 : 3;
        nativeState.hidePublishedReview = status === 404;
        nativeState.failMetadata = status === 503;
        try {
          const observation = engine.broker.observeReview(
            store.getTask(task.id),
            task.review!,
            f.provider,
          );
          if (status === 404)
            await expect(observation).resolves.toMatchObject({ status: 'partial', comments: [] });
          else await expect(observation).rejects.toMatchObject({ code: 'provider_503' });
        } finally {
          nativeState.hidePublishedReview = nativeState.failMetadata = false;
        }
      };
      if (repeat) {
        await observeChange();
        nativeState.edited = false;
        nativeState.beforeReviewPageReturns = observeChange;
      } else {
        const read = f.provider.getPR.bind(f.provider);
        let reads = 0;
        vi.spyOn(f.provider, 'getPR').mockImplementation(async (ref) => {
          const pr = await read(ref);
          if (++reads === timing) await observeChange();
          return pr;
        });
      }
      await worker.tick();
      if (repeat) {
        await vi.waitFor(() => expect(store.busy(task.id)).toBe(false));
        if (run.mock.calls.length === 0) {
          expect(store.getTask(task.id).state).toBe('needs_input');
          await engine.action(task.id, 'resume');
          await worker.tick();
        }
      }
      await vi.waitFor(() =>
        expect(store.getTask(task.id).reason).toBe('Author received the latest findings'),
      );
      expect(run).toHaveBeenCalledOnce();
      const [input] = run.mock.calls[0];
      expect(input.task.feedback?.comments.map(({ id }) => id)).toEqual(
        edit ? ['11', '12'] : ['11', '12', '13'],
      );
      expect(input.prompt).toContain(
        edit ? JSON.stringify(f.expected[1].body) : 'Updated discovered Markdown',
      );
      expect(nativeState.sends).toBe(publication === 'manual' ? 0 : 1);
    } finally {
      await worker.stop();
      store.close();
    }
  },
);
