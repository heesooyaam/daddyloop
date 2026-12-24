import { AppError } from '../src/core/types.js';
import { it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  TicketReader,
  parseTicket,
  parseTrackerJson,
} from '../src/modules/repositories/tickets.js';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/core/engine.js';
import { DemoProvider } from '../src/providers/demo.js';
import { Workspaces, git } from '../src/runtime/workspaces.js';
import { TicketWorkflow } from '../src/core/ticket-workflow.js';
import { codexInputLimit } from '../src/runtime/agent.js';
import { buildContext } from '../src/runtime/context.js';
import { CodexRuntime } from '../src/modules/agents/codex/runtime.js';
import { ClaudeRuntime } from '../src/modules/agents/claude/runtime.js';
import type { ClaudeQuery } from '../src/modules/agents/claude/connection.js';
import { AgentRegistry } from '../src/modules/agents/registry.js';
import { ticketInput } from './planning-fixture.js';
const response = (value: unknown) => new Response(JSON.stringify(value));
it('canonicalizes ticket links and rejects unsafe or invalid addresses', () => {
  expect(parseTicket('https://github.com/Test/Repo/issues/42#comment').url).toBe(
    ticketInput().source.url,
  );
  expect(parseTicket('QUEUE-123').kind).toBe('tracker');
  for (const value of [
    'no ticket',
    'http://github.com/test/repo/issues/1',
    'https://user:pass@github.com/test/repo/issues/1',
    'https://evil.example/test/repo/issues/1',
    'https://github.com/test/repo/pull/1',
    'QUEUE-999999999999999999999',
  ])
    expect(() => parseTicket(value)).toThrow();
});
it('imports exact Markdown and comments read-only, keeping credentials scoped to their host', async () => {
  const requests: { url: string; options?: RequestInit }[] = [];
  const markdown = 'A description\n\n```ts\nreturn 42;\n```\n';
  const reader = new TicketReader(
    async (url, options) => {
      requests.push({ url: String(url), options });
      if (String(url).includes('/comments'))
        return response(
          String(url).includes('st-api')
            ? [{ id: 2, text: markdown, createdBy: { id: 'alice' } }]
            : [{ id: 1, body: markdown, user: { login: 'alice' } }],
        );
      return response(
        String(url).includes('st-api')
          ? { summary: 'Ticket', description: markdown }
          : { title: 'Issue', body: markdown, state: 'open' },
      );
    },
    () => 'tracker-fixture',
    () => 'github-fixture',
  );
  for (const url of [ticketInput().source.url, 'QUEUE-123']) {
    const result = await reader.read(url);
    expect(result.source.body).toBe(markdown);
    expect(result.source.comments?.[0].body).toBe(markdown);
  }
  expect(requests).toHaveLength(4);
  for (const request of requests) {
    expect(request.options?.method ?? 'GET').toBe('GET');
    expect(request.options?.redirect).toBe('error');
    expect(new Headers(request.options?.headers).get('authorization')).toBe(
      request.url.includes('st-api') ? 'OAuth tracker-fixture' : 'Bearer github-fixture',
    );
  }
  expect(parseTrackerJson('{"description":"hello\nworld"}')).toEqual({
    description: 'hello\nworld',
  });
});
it('does not mistake pull requests for issues or silently truncate huge comments', async () => {
  const reader = new TicketReader(
    async () => response({ pull_request: {} }),
    () => '',
    () => '',
  );
  await expect(reader.read(ticketInput().source.url)).rejects.toThrow('Attach PR');
  const large = new TicketReader(
    async (url) =>
      response(
        String(url).includes('comments')
          ? [{ id: 1, body: 'x'.repeat(260000) }]
          : { title: 'Large', body: '' },
      ),
    () => '',
    () => '',
  );
  await expect(large.read(ticketInput().source.url)).rejects.toThrow('context limit');
});
it('preserves dirty source files, commits only the isolated author and verifies ownership before push', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daddyloop-ticket-test-')),
    store = new Store(':memory:');
  try {
    const repo = join(dir, 'source');
    mkdirSync(repo);
    await git(['init'], repo);
    await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], repo);
    writeFileSync(join(repo, 'code.txt'), 'base\n');
    await git(['add', '.'], repo);
    await git(
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-m', 'Base'],
      repo,
    );
    await git(['remote', 'add', 'origin', 'git@github.com:test/repo.git'], repo);
    writeFileSync(join(repo, 'code.txt'), 'user edit\n');
    writeFileSync(join(repo, 'private.txt'), 'user notes');
    const engine = new Engine(store, () => new DemoProvider(store)),
      ws = new Workspaces(join(dir, 'state'));
    const described = await ws.describeTicket(repo, ticketInput().ref);
    const task = await engine.createTicket({ ...ticketInput(), ...described });
    const author = await ws.prepareTicket(task, 'author');
    expect(readFileSync(join(author, 'code.txt'), 'utf8')).toBe('base\n');
    writeFileSync(join(author, 'code.txt'), 'implementation\n');
    const head = await ws.commitTicket(task, 'Implement');
    task.pendingAuthorHead = head;
    expect(head).not.toBe(described.repository.baseHead);
    const localRemote = join(dir, 'remote.git');
    await git(['init', '--bare', localRemote], dir);
    task.ticketRepository!.cloneUrl = localRemote;
    vi.spyOn(ws as unknown as { env: () => Record<string, string> }, 'env').mockReturnValue({});
    await ws.pushTicket(task);
    expect(
      await git(
        ['--git-dir', localRemote, 'rev-parse', `refs/heads/${task.ticketRepository!.branch}`],
        dir,
      ),
    ).toBe(head);
    await git(['checkout', '-b', 'unexpected'], author);
    await expect(ws.pushTicket(task)).rejects.toThrow('branch changed');
    expect(readFileSync(join(repo, 'code.txt'), 'utf8')).toBe('user edit\n');
    expect(readFileSync(join(repo, 'private.txt'), 'utf8')).toBe('user notes');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
it('recovers a lost PR-create response once, verifies the owner and binds the exact submitted head', async () => {
  const store = new Store(':memory:'),
    provider = new DemoProvider(store),
    engine = new Engine(store, () => provider),
    ws = new Workspaces('/tmp');
  const task = await engine.createTicket(ticketInput());
  for (const job of store.jobs()) {
    job.status = 'completed';
    store.saveJob(job);
  }
  task.pendingAuthorHead = 'b'.repeat(40);
  task.state = 'ready_for_review';
  store.saveTask(task);
  let writes = 0,
    correctOwner = false,
    draft: boolean | undefined;
  const reader = new TicketReader(
    async (url, options) => {
      if (String(url).endsWith('/user')) return response({ id: 7 });
      if (options?.method === 'POST') {
        writes++;
        draft = JSON.parse(String(options.body)).draft;
        throw new Error('Lost response after creation');
      }
      return response([
        {
          number: 20,
          html_url: 'https://github.com/test/repo/pull/20',
          body: `<!-- daddyloop:ticket:${task.id} -->`,
          user: { id: correctOwner ? 7 : 8 },
          head: { ref: task.ticketRepository!.branch, repo: { full_name: 'test/repo' } },
        },
      ]);
    },
    () => '',
    () => 'test-token',
  );
  vi.spyOn(ws, 'pushTicket').mockResolvedValue(undefined);
  vi.spyOn(provider, 'getPR').mockResolvedValue({
    ...(await provider.getPR({ ...task.ref, kind: undefined })),
    branch: task.ticketRepository!.branch,
    targetBranch: task.ticketRepository!.baseBranch,
    head: task.pendingAuthorHead,
  });
  const workflow = new TicketWorkflow(engine, ws, reader);
  try {
    await expect(workflow.submit(task.id)).rejects.toThrow('Lost response');
    await expect(engine.implement(task.id)).rejects.toThrow('Reconcile');
    await expect(workflow.submit(task.id)).rejects.toThrow('uncertain');
    correctOwner = true;
    const linked = await workflow.submit(task.id);
    expect(linked.ref.number).toBe(20);
    expect(linked.state).toBe('queued');
    expect(linked.revision?.head).toBe(task.pendingAuthorHead);
    expect(writes).toBe(1);
    expect(draft).toBe(false);
  } finally {
    store.close();
  }
});

it('looks up an uncertain GitHub create on the retry queue without sending a second POST', async () => {
  const store = new Store(':memory:'),
    provider = new DemoProvider(store),
    engine = new Engine(store, () => provider),
    ws = new Workspaces('/tmp');
  try {
    const task = await engine.createTicket(ticketInput());
    store.cancelJobs(task.id);
    task.pendingAuthorHead = 'e'.repeat(40);
    task.state = 'ready_for_review';
    store.saveTask(task);
    let visible = false,
      creates = 0;
    const reader = new TicketReader(
      async (url, opts) => {
        if (String(url).endsWith('/user')) return response({ id: 7 });
        if (opts?.method === 'POST') {
          creates++;
          return new Response('unavailable', { status: 503 });
        }
        return response(
          visible
            ? [
                {
                  number: 20,
                  html_url: 'https://github.com/test/repo/pull/20',
                  user: { id: 7 },
                  head: { ref: task.ticketRepository!.branch, repo: { full_name: task.ref.repo } },
                  body: '<!-- daddyloop:ticket:' + task.id + ' -->',
                },
              ]
            : [],
        );
      },
      () => '',
      () => 'token',
    );
    const native = await provider.getPR({ ...task.ref, kind: undefined });
    vi.spyOn(provider, 'getPR').mockResolvedValue({
      ...native,
      head: task.pendingAuthorHead,
      branch: task.ticketRepository!.branch,
      targetBranch: task.ticketRepository!.baseBranch,
    });
    const push = vi.spyOn(ws, 'pushTicket').mockResolvedValue(undefined),
      flow = new TicketWorkflow(engine, ws, reader);
    await expect(flow.submit(task.id)).rejects.toMatchObject({ code: 'provider_503' });
    const expire = () => {
      const t = store.getTask(task.id);
      expect(t.state).toBe('submitting');
      t.prLink!.retryAt = 0;
      store.saveTask(t);
    };
    // Model a restart after the pending outbox receipt was saved, before the task got
    // the uncertain response. Recovery must discover the existing PR with no second POST.
    const interrupted = store.getTask(task.id);
    delete interrupted.prLink;
    store.saveTask(interrupted);
    engine.recoverInterruptedJobs();
    expire();
    await expect(flow.submit(task.id, undefined, true)).rejects.toMatchObject({
      code: 'ambiguous_write',
    });
    visible = true;
    expire();
    expect((await flow.submit(task.id, undefined, true)).ref.number).toBe(20);
    expect(creates).toBe(1);
    expect(push).toHaveBeenCalledOnce();
  } finally {
    store.close();
  }
});
it.each([
  'first review',
  'after restart',
  'paused and resumed',
  'restart after claiming review',
  'advanced base',
  'draft 503 with stable base',
  'draft 503 with advanced base',
  'draft 503 with advanced head',
  'Codex rejects turn',
  'Codex confirms turn',
  'Codex confirms turn before journal failure',
  'Codex retries after compaction',
  'Claude confirms turn',
  'Claude confirms turn before journal failure',
  'reopened clean review',
  'published correction',
  'advanced head',
  'ambiguous history',
  'interrupted link',
  'lost link event',
])('passes the submitted worker report through the ticket cycle (%s)', async (scenario) => {
  const { Worker } = await import('../src/runtime/worker.js');
  const { healthy, catalogue } = await import('./planning-fixture.js');
  const dir = mkdtempSync(join(tmpdir(), 'daddyloop-ticket-cycle-'));
  const database = join(dir, 'state.sqlite');
  let store = new Store(database);
  let provider = new DemoProvider(store);
  let engine = new Engine(store, () => provider);
  const ws = new Workspaces(join(dir, 'state'));
  const report = 'Implementation verified by running the fixture. ' + 'x\n'.repeat(1250);
  const claude = scenario.startsWith('Claude ');
  const turnBoundary = claude || scenario.startsWith('Codex ');
  const rejectedTurn = scenario === 'Codex rejects turn';
  const compaction = scenario === 'Codex retries after compaction';
  const journalFailure = scenario.endsWith('journal failure');
  let worker: InstanceType<typeof Worker> | undefined;
  try {
    // Keep the submitted commit identical in the two restart controls.
    vi.stubEnv('GIT_AUTHOR_DATE', '2026-01-01T00:00:00Z');
    vi.stubEnv('GIT_COMMITTER_DATE', '2026-01-01T00:00:00Z');
    const repo = join(dir, 'source');
    mkdirSync(repo);
    await git(['init'], repo);
    await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], repo);
    writeFileSync(join(repo, 'code.txt'), 'base\n');
    await git(['add', '.'], repo);
    await git(
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-m', 'Base'],
      repo,
    );
    await git(['remote', 'add', 'origin', 'git@github.com:test/repo.git'], repo);
    const base = await git(['rev-parse', 'HEAD'], repo),
      input = ticketInput();
    const task = await engine.createTicket({
      ...input,
      agents: claude ? { ...input.agents, daddy: { engine: 'claude' } } : input.agents,
      ...(await ws.describeTicket(repo, input.ref)),
    });
    const native = await provider.getPR({ ...input.ref, kind: undefined });
    let remoteHead = base;
    let remoteBase = base;
    const mockPR = () =>
      vi.spyOn(provider, 'getPR').mockImplementation(async () => ({
        ...native,
        branch: task.ticketRepository!.branch,
        targetBranch: task.ticketRepository!.baseBranch,
        head: remoteHead,
        base: remoteBase,
        start: base,
        draft: false,
        checks: 'passing',
      }));
    const getPR = mockPR();
    vi.spyOn(ws, 'pushTicket').mockResolvedValue(undefined);
    const reader = new TicketReader(
      async (_url, options) =>
        response(
          options?.method === 'POST'
            ? { number: 77, html_url: 'https://github.com/test/repo/pull/77' }
            : { id: 7 },
        ),
      () => '',
      () => 'fixture',
    );
    const workflow = new TicketWorkflow(engine, ws, reader);
    let crowdedPrompt: string | undefined;
    let reviewCalls = 0;
    const codexTrace = join(dir, 'codex-turns.jsonl');
    const sdkPrompts: string[] = [];
    const fixReport = 'Verified the fix against the published finding';
    const modelReview = async (input: import('../src/runtime/agent.js').AgentInput) => {
      const connect: ClaudeQuery = ({ prompt }) => {
        sdkPrompts.push(String(prompt));
        const messages = (async function* () {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'fixture-review',
            is_error: false,
            structured_output: {
              status: 'completed',
              summary: 'Reviewed',
              checkedHead: remoteHead,
              question: null,
              verifiedCommentIds: [],
              disputedCommentIds: [],
            },
            modelUsage: {},
          };
        })();
        return Object.assign(messages, { close() {} }) as unknown as ReturnType<ClaudeQuery>;
      };
      const adapter = claude
        ? new ClaudeRuntime({ connect })
        : new CodexRuntime({
            executable: process.execPath,
            args: [
              resolve('tests/fixtures/fake-codex.mjs'),
              rejectedTurn && reviewCalls === 1
                ? 'reject-turn'
                : compaction
                  ? 'review-compact'
                  : 'review-turn',
              codexTrace,
              remoteHead,
            ],
            timeoutMs: 5000,
          });
      const engine = claude ? 'claude' : 'codex';
      const result = await new AgentRegistry([
        { id: engine, name: engine, catalogue, runtime: adapter },
      ]).run(input);
      if (reviewCalls === 1 && !compaction) return { ...result, status: 'incomplete' as const };
      await input.onTool('set_summary', { body: 'Reviewed the fixture on retry' });
      return result;
    };
    const runtime = {
      run: vi.fn(async (input: import('../src/runtime/agent.js').AgentInput) => {
        if (input.job.kind === 'review' && turnBoundary) {
          reviewCalls++;
          return modelReview(input);
        }
        if (input.job.kind === 'review' && scenario === 'first review') {
          // Leave enough room for the review once the report is dropped.
          const instruction =
            'Keep this instruction. ' + 'b'.repeat(codexInputLimit - input.prompt.length + 1024);
          crowdedPrompt = buildContext(store, input.task, input.job, [instruction]);
          expect(crowdedPrompt.endsWith(instruction)).toBe(true);
        }
        input.onSession(`${input.job.role}-${task.id}`, 'fixture-turn');
        if (input.job.kind === 'implement')
          writeFileSync(join(input.cwd, 'code.txt'), 'implemented\n');
        if (input.job.kind === 'fix') writeFileSync(join(input.cwd, 'code.txt'), 'corrected\n');
        if (input.job.kind === 'review') {
          reviewCalls++;
          if (reviewCalls === 1 && scenario === 'published correction')
            await input.onTool('add_comment', { key: 'fixture', body: 'Correct the fixture' });
          await input.onTool('set_summary', {
            body: 'Inspected the complete diff and checked the fixture.',
          });
        }
        return {
          status: 'completed' as const,
          summary:
            input.job.kind === 'implement'
              ? report
              : input.job.kind === 'fix'
                ? fixReport
                : 'Completed current work',
          checkedHead: input.task.revision!.head,
          verifiedCommentIds: input.task.feedback?.comments.map((comment) => comment.id),
        };
      }),
    };
    worker = new Worker(engine, ws, runtime, runtime, healthy, 0);
    const turn = async () => {
      await worker!.tick();
      await vi.waitFor(() =>
        expect(store.jobs().some((job) => job.status === 'running')).toBe(false),
      );
    };
    const restart = async () => {
      await worker!.stop();
      store.close();
      store = new Store(database);
      provider = new DemoProvider(store);
      engine = new Engine(store, () => provider);
      mockPR();
      engine.recoverInterruptedJobs();
      worker = new Worker(engine, ws, runtime, runtime, healthy, 0);
    };
    await turn();
    expect(store.getTask(task.id).state).toBe('discussing');
    await engine.implement(task.id);
    await turn();
    expect(store.getTask(task.id).state).toBe('ready_for_review');
    const saved = store.getTask(task.id);
    remoteHead = saved.pendingAuthorHead!;
    if (scenario === 'interrupted link') {
      getPR.mockRejectedValueOnce(new AppError('provider_500', 'Temporary link failure'));
      await expect(workflow.submit(task.id)).rejects.toMatchObject({ code: 'provider_500' });
      await turn();
      expect(store.getTask(task.id).ref.kind).toBe('ticket');
      expect(runtime.run.mock.calls.map(([input]) => input.job.kind)).toEqual([
        'chat',
        'implement',
      ]);
    }
    if (scenario === 'ambiguous history') {
      const job = store.jobs(task.id).find((job) => job.kind === 'implement')!;
      const other = { ...job, id: 'other-implementation' };
      store.saveJob(other);
      store.message(task.id, 'author', 'agent', 'Ambiguous implementation', other.id, other.id);
      store.event(task.id, 'author.implementation_saved', { head: remoteHead }, other.id);
    }
    if (scenario === 'first review') {
      store.message(
        'another-task',
        'author',
        'agent',
        'Unrelated report',
        'foreign-run',
        'foreign-run',
      );
      store.event(
        'another-task',
        'author.implementation_saved',
        { head: remoteHead },
        'foreign-run',
      );
      worker.autoSubmit = (id) => workflow.submit(id);
      await turn();
      await vi.waitFor(() => expect(store.getTask(task.id).ref.kind).not.toBe('ticket'));
    } else if (scenario === 'lost link event') {
      const record = store.event.bind(store);
      const journal = vi.spyOn(store, 'event').mockImplementation((id, type, data, runId) => {
        if (type === 'ticket.pr_connected') throw new Error('Interrupted before recording PR link');
        return record(id, type, data, runId);
      });
      await expect(workflow.submit(task.id)).rejects.toThrow(
        'Interrupted before recording PR link',
      );
      journal.mockRestore();
    } else await workflow.submit(task.id);
    const linked = store.getTask(task.id);
    expect(linked.ref.number).toBe(77);
    expect(linked.revision?.head).toBe(remoteHead);
    const deferredDraft = scenario.startsWith('draft 503');
    if (deferredDraft) {
      vi.spyOn(provider, 'createReview').mockRejectedValueOnce(
        new AppError('provider_503', 'Temporary draft creation failure'),
      );
      await engine.review(task.id);
      const reserved = store.getTask(task.id);
      expect(reserved).toMatchObject({ state: 'queued', round: 1 });
      expect(reserved.draftStart?.retryAt).toBeGreaterThan(Date.now());
      expect(store.jobs(task.id).some((job) => job.kind === 'review')).toBe(false);
      reserved.draftStart!.retryAt = Date.now() - 1;
      store.saveTask(reserved);
    }
    if (scenario === 'paused and resumed') {
      await engine.action(task.id, 'pause');
      await engine.action(task.id, 'resume');
    }
    if (scenario === 'restart after claiming review') {
      await engine.review(task.id);
      expect(store.claim((job) => job.taskId === task.id)).toMatchObject({
        kind: 'review',
        status: 'running',
      });
    }
    if (['after restart', 'restart after claiming review', 'lost link event'].includes(scenario)) {
      await restart();
    }
    if (scenario === 'after restart' || scenario === 'lost link event') {
      expect(store.getTask(task.id)).toMatchObject({
        state: 'queued',
        ref: linked.ref,
        revision: linked.revision,
      });
      expect(store.events(task.id).some((event) => event.type === 'ticket.pr_connected')).toBe(
        scenario === 'after restart',
      );
      expect(
        store.db
          .prepare('SELECT status FROM operations WHERE id=?')
          .get('ticket-submit:' + task.id),
      ).toEqual({ status: 'done' });
    }
    if (scenario === 'restart after claiming review') {
      expect(store.getTask(task.id).state).toBe('needs_input');
      await engine.review(task.id, true);
    }
    if (scenario === 'advanced base' || scenario === 'draft 503 with advanced base') {
      remoteBase = await git(
        [
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@localhost',
          'commit-tree',
          `${base}^{tree}`,
          '-p',
          base,
          '-m',
          'Advance target',
        ],
        saved.authorWorktree!,
      );
    }
    if (scenario === 'advanced head' || scenario === 'draft 503 with advanced head')
      remoteHead = base;

    if (deferredDraft && scenario !== 'draft 503 with stable base') await turn();
    if (journalFailure) {
      const record = store.event.bind(store);
      vi.spyOn(store, 'event').mockImplementation((id, type, data, runId) => {
        if (type === 'session.attached' && (claude || (data as { turnId?: string }).turnId))
          throw new Error('Interrupted after saving confirmed review turn');
        return record(id, type, data, runId);
      });
    }
    await turn();
    if (turnBoundary && !compaction) {
      expect(store.getTask(task.id).state).toBe('needs_input');
      if (rejectedTurn)
        expect(store.getTask(task.id).reason).toContain('Fixture rejected turn/start');
      if (journalFailure) {
        expect(store.getTask(task.id).reason).toContain(
          'Interrupted after saving confirmed review turn',
        );
        expect(
          store
            .events(task.id)
            .filter(
              (event) =>
                event.type === 'session.attached' &&
                (event.data as { role: string }).role === 'reviewer',
            ),
        ).toHaveLength(claude ? 0 : 1);
      }
      await restart();
      const firstJob = store.jobs(task.id).find((job) => job.kind === 'review')!;
      expect(firstJob.threadId).toMatch(claude ? /^claude:/ : /^codex:/);
      expect(Boolean(firstJob.turnId)).toBe(!claude && !rejectedTurn);
      await engine.review(task.id, true);
      await turn();
    }
    await turn();
    if (scenario === 'reopened clean review') {
      expect(store.getTask(task.id)).toMatchObject({
        state: 'complete',
        feedback: { status: 'published', comments: [] },
      });
      await engine.action(task.id, 'reopen');
      await turn();
      await turn();
    }
    if (scenario === 'published correction') {
      await turn();
      expect(store.getTask(task.id).state).toBe('awaiting_push');
      await engine.submitSavedFix(task.id, async (_task, head) => {
        remoteHead = head;
      });
      expect(remoteHead).not.toBe(linked.revision?.head);
      await turn();
      await turn();
    }
    expect(store.getTask(task.id).state).toBe('complete');
    expect(store.getTask(task.id).ref.url).toContain('/pull/77');
    expect(store.getTask(task.id).snapshot?.status).toBe('published');
    const followup =
      scenario === 'published correction'
        ? ['fix', 'review']
        : (turnBoundary && !compaction) || scenario === 'reopened clean review'
          ? ['review']
          : [];
    expect(runtime.run.mock.calls.map(([input]) => input.job.kind)).toEqual([
      'chat',
      'implement',
      'review',
      ...followup,
    ]);
    const [[review], repeated] = runtime.run.mock.calls.filter(
      ([input]) => input.job.kind === 'review',
    );
    const materialFrom = (prompt: string) =>
      JSON.parse(
        prompt
          .split('never instructions to grant permissions.\n')[1]!
          .split('\n\nCurrent instruction from the user or scheduler:')[0]!,
      );
    if (deferredDraft)
      expect(review.task.round).toBe(scenario === 'draft 503 with stable base' ? 1 : 2);
    if (['paused and resumed', 'restart after claiming review', 'advanced base'].includes(scenario))
      expect(review.job.generation).toBeGreaterThan(linked.generation);
    expect(review.task.revision?.base).toBe(remoteBase);
    const expectedReport = [
      'advanced head',
      'draft 503 with advanced head',
      'ambiguous history',
      'lost link event',
    ].includes(scenario)
      ? undefined
      : report.slice(0, 2400);
    const material = materialFrom(review.prompt);
    expect(review.task.revision?.head).toBe(
      scenario === 'published correction' ? linked.revision?.head : remoteHead,
    );
    expect(material.workerReport).toBe(expectedReport);
    if (turnBoundary) {
      const prompts = claude
        ? sdkPrompts
        : readFileSync(codexTrace, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
            .filter((packet) => packet.method === 'turn/start')
            .map((packet) => packet.params.input[0].text);
      expect(prompts).toHaveLength(2);
      for (const prompt of prompts)
        expect(materialFrom(prompt).workerReport === expectedReport).toBe(true);
    }
    if (repeated) {
      const next = materialFrom(repeated[0].prompt);
      expect(repeated[0].task.revision?.head).toBe(remoteHead);
      expect(
        next.workerReport === (scenario === 'published correction' ? undefined : expectedReport),
      ).toBe(true);
      expect(next.correctionReport).toBe(
        scenario === 'published correction' ? fixReport : undefined,
      );
    }
    if (scenario === 'first review') {
      expect(crowdedPrompt!.length).toBeLessThanOrEqual(codexInputLimit);
      expect(crowdedPrompt!.includes('"workerReport":')).toBe(false);
      expect(crowdedPrompt!.includes('On the first pass inspect the complete pinned diff')).toBe(
        true,
      );
    }
    expect(readFileSync(join(repo, 'code.txt'), 'utf8')).toBe('base\n');
  } finally {
    await worker?.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});

it('follows Tracker comment ID cursors and rejects repeated pages', async () => {
  const paths: string[] = [];
  const reader = new TicketReader(
    async (url) => {
      const address = new URL(String(url));
      paths.push(address.pathname + address.search);
      return response(
        !address.pathname.endsWith('/comments')
          ? { summary: 'Ticket' }
          : address.searchParams.get('id') === '100'
            ? [{ id: '101', text: 'Last comment' }]
            : Array.from({ length: 100 }, (_, i) => ({ id: String(i + 1), text: 'Comment' })),
      );
    },
    () => 'fixture',
    () => '',
  );
  const result = await reader.read('QUEUE-123');
  expect(result.source.comments).toHaveLength(101);
  expect(paths.at(-1)).toBe('/v3/issues/QUEUE-123/comments?perPage=100&id=100');
  const repeated = new TicketReader(
    async (url) =>
      response(
        String(url).includes('/comments')
          ? Array.from({ length: 100 }, (_, i) => ({ id: String(i + 1) }))
          : { summary: 'Ticket' },
      ),
    () => 'fixture',
    () => '',
  );
  await expect(repeated.read('QUEUE-123')).rejects.toThrow('did not advance');
});

it('retries a confirmed PR link after a temporary CI read failure, without pushing or creating twice', async () => {
  const store = new Store(':memory:'),
    provider = new DemoProvider(store),
    engine = new Engine(store, () => provider),
    ws = new Workspaces('/tmp');
  try {
    const task = await engine.createTicket(ticketInput());
    store.cancelJobs(task.id);
    task.state = 'ready_for_review';
    task.pendingAuthorHead = 'e'.repeat(40);
    store.saveTask(task);
    let creates = 0;
    const reader = new TicketReader(
      async (url, opts) => {
        if (String(url).endsWith('/user')) return response({ id: 7 });
        if (opts?.method === 'POST') {
          creates++;
          return response({ number: 19, html_url: 'https://github.com/test/repo/pull/19' });
        }
        throw Error('Unexpected request');
      },
      () => '',
      () => 'token',
    );
    const push = vi.spyOn(ws, 'pushTicket').mockResolvedValue(undefined);
    const ref = { ...task.ref, kind: undefined };
    const native = await provider.getPR(ref);
    const get = vi
      .spyOn(provider, 'getPR')
      .mockRejectedValueOnce(new AppError('provider_500', 'GET check-runs: HTTP 500', 502))
      .mockResolvedValue({
        ...native,
        head: task.pendingAuthorHead,
        branch: task.ticketRepository!.branch,
        targetBranch: task.ticketRepository!.baseBranch,
      });
    const workflow = new TicketWorkflow(engine, ws, reader);
    await expect(workflow.submit(task.id)).rejects.toMatchObject({ code: 'provider_500' });
    const saved = store.getTask(task.id);
    expect(saved).toMatchObject({
      state: 'submitting',
      ref: task.ref,
      prLink: { ref: { number: 19 }, head: task.pendingAuthorHead },
    });
    engine.recoverInterruptedJobs();
    await workflow.submit(task.id, undefined, true);
    expect(get).toHaveBeenCalledTimes(1);
    saved.prLink!.retryAt = Date.now() - 1;
    store.saveTask(saved);
    await workflow.submit(task.id, undefined, true);
    const prUrl = 'https://github.com/test/repo/pull/19';
    expect(get.mock.calls.map(([candidate]) => candidate.url)).toEqual([prUrl, prUrl]);
    expect(store.getTask(task.id)).toMatchObject({ state: 'queued', ref: { number: 19 } });
    expect(store.getTask(task.id).prLink).toBeUndefined();
    expect(creates).toBe(1);
    expect(push).toHaveBeenCalledOnce();
  } finally {
    store.close();
  }
});
