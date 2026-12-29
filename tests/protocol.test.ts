import { it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CodexRuntime } from '../src/modules/agents/codex/runtime.js';
import { prRef } from '../src/core/types.js';
import { fixture } from './helpers.js';
it('captures the executable for a running turn and reads the new selection only on the next turn', async () => {
  const f = await fixture();
  let executable = process.execPath,
    entered!: () => void,
    finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const runtime = new CodexRuntime({
    executable: () => executable,
    args: [resolve('tests/fixtures/fake-codex.mjs'), 'tool'],
    timeoutMs: 5000,
  });
  const input = {
    task: f.task,
    job: f.job(),
    cwd: process.cwd(),
    prompt: 'Test',
    signal: new AbortController().signal,
    onSession: (thread: string) => {
      f.task.reviewerThreadId = thread;
    },
    onEvent: () => {},
    onTool: async () => {
      entered();
      await gate;
      return {};
    },
  };
  try {
    const running = runtime.run(input);
    await ready;
    executable = '/nonexistent/new-codex';
    finish();
    expect((await running).status).toBe('completed');
    expect(f.task.reviewerThreadId).toBe('thread-fixture');
    await expect(runtime.run(input)).rejects.toThrow();
  } finally {
    finish();
    f.store.close();
  }
});
it.each(['happy', 'tool'])(
  'handles Codex completion ordering and bidirectional tools (%s)',
  async (mode) => {
    const f = await fixture();
    const onTool = vi.fn(async () => ({ status: 'draft', comments: [] }));
    const runtime = new CodexRuntime({
      executable: process.execPath,
      args: [resolve('tests/fixtures/fake-codex.mjs'), mode],
      timeoutMs: 5000,
    });
    const sessions: string[] = [];
    const result = await runtime.run({
      task: f.task,
      job: f.job(),
      cwd: process.cwd(),
      prompt: 'Review',
      signal: new AbortController().signal,
      onSession: (thread) => {
        sessions.push(thread);
      },
      onEvent: () => {},
      onTool,
    });
    expect(result.status).toBe('completed');
    expect(sessions).toContain('thread-fixture');
    if (mode === 'tool') expect(onTool).toHaveBeenCalledWith('read_review', {}, 'call-1');
    f.store.close();
  },
);
it.each([
  ['usage-limit', 'agent_quota_exhausted'],
  ['usage-limit-in-message', 'incomplete_turn'],
])('classifies a failed Codex turn from the structured code (%s)', async (mode, code) => {
  const f = await fixture();
  try {
    const runtime = new CodexRuntime({
      executable: process.execPath,
      args: [resolve('tests/fixtures/fake-codex.mjs'), mode],
      timeoutMs: 5000,
    });
    await expect(
      runtime.run({
        task: f.task,
        job: f.job(),
        cwd: process.cwd(),
        prompt: 'Review',
        signal: new AbortController().signal,
        onSession: () => {},
        onEvent: () => {},
        onTool: async () => ({}),
      }),
    ).rejects.toMatchObject({ code });
  } finally {
    f.store.close();
  }
});
it.each(['compact-success', 'compact-fails', 'compact-overflows-again'])(
  'resumes the same review only after confirmed compaction (%s)',
  async (mode) => {
    const f = await fixture();
    const dir = mkdtempSync(join(tmpdir(), 'daddyloop-compact-')),
      trace = join(dir, 'requests.jsonl');
    vi.stubEnv('DADDYLOOP_CODEX_COMPACT_AT', '110000');
    try {
      const runtime = new CodexRuntime({
        executable: process.execPath,
        args: [resolve('tests/fixtures/fake-codex.mjs'), mode, trace],
        timeoutMs: 5000,
      });
      const event = vi.fn();
      const started = Date.now();
      const result = runtime.run({
        task: f.task,
        job: f.job(),
        cwd: dir,
        processScope: { cacheDir: dir, env: { DADDYLOOP_RUN_SCOPE: 'compact' } },
        prompt: 'Review the pinned change',
        signal: new AbortController().signal,
        onSession: () => {},
        onEvent: event,
        onTool: vi.fn(),
      });
      if (mode === 'compact-success')
        await expect(result).resolves.toMatchObject({
          status: 'completed',
          checkedHead: f.task.revision!.head,
        });
      else await expect(result).rejects.toMatchObject({ code: 'context_window_exceeded' });
      const calls = readFileSync(trace, 'utf8')
        .trim()
        .split('\n')
        .map((x) => JSON.parse(x));
      expect(calls.filter((x) => x.method === 'thread/start')).toHaveLength(1);
      const deadlines = new Set<number>();
      for (const call of calls.filter((x) =>
        ['thread/start', 'thread/resume'].includes(x.method),
      )) {
        const env = call.params.config['shell_environment_policy.set'];
        deadlines.add(Number(env.DADDYLOOP_RUN_DEADLINE_MS));
        expect(call.params.config.model_auto_compact_token_limit).toBe(110000);
        expect(call.params.config).not.toHaveProperty('model_context_window');
      }
      expect(deadlines.size).toBe(1);
      const [deadline] = deadlines;
      expect(deadline).toBeGreaterThanOrEqual(started + 5000);
      expect(deadline).toBeLessThanOrEqual(Date.now() + 5000);
      expect(
        calls.filter((x) => x.method === 'thread/resume').map((x) => x.params.threadId),
      ).toEqual(['thread-fixture']);
      expect(
        calls.filter((x) => x.method === 'thread/compact/start').map((x) => x.params.threadId),
      ).toEqual(['thread-fixture']);
      expect(calls.filter((x) => x.method === 'turn/start')).toHaveLength(
        mode === 'compact-fails' ? 1 : 2,
      );
      expect(event.mock.calls.some(([type]) => type === 'review.compacted')).toBe(
        mode !== 'compact-fails',
      );
    } finally {
      vi.unstubAllEnvs();
      f.store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
it.each(['malformed', 'exit'])(
  'does not convert invalid or interrupted runtime output to success (%s)',
  async (mode) => {
    const f = await fixture();
    const runtime = new CodexRuntime({
      executable: process.execPath,
      args: [resolve('tests/fixtures/fake-codex.mjs'), mode],
      timeoutMs: 5000,
    });
    await expect(
      runtime.run({
        task: f.task,
        job: f.job(),
        cwd: process.cwd(),
        prompt: 'Review',
        signal: new AbortController().signal,
        onSession: () => {},
        onEvent: () => {},
        onTool: async () => ({}),
      }),
    ).rejects.toThrow();
    f.store.close();
  },
);

it('delivers current role instructions, model and effort on thread start and resume', async () => {
  const f = await fixture(),
    dir = mkdtempSync(join(tmpdir(), 'daddyloop-protocol-test-'));
  try {
    let planningThread: string | undefined;
    for (const [kind, role, rule] of [
      ['plan', 'author', 'identify a source of inputs and the expected outcome'],
      ['implement', 'author', 'run the same small sample before and after'],
      ['fix', 'author', 'run the same small sample before and after'],
      ['review', 'reviewer', 'independently choose a check at the same boundary'],
    ] as const) {
      const model = role === 'author' ? 'gpt-5.6-sol' : 'gpt-6-astra',
        log = join(dir, kind + '.jsonl');
      const resumedThread =
        kind === 'implement' ? planningThread : kind === 'review' ? 'thread-fixture' : undefined;
      const method = resumedThread ? 'thread/resume' : 'thread/start';
      const runtime = new CodexRuntime({
        executable: process.execPath,
        args: [resolve('tests/fixtures/fake-codex.mjs'), 'happy', log],
        timeoutMs: 5000,
      });
      const task = {
        ...f.task,
        ...(kind === 'plan' || kind === 'implement'
          ? { ref: { ...prRef(f.task), kind: 'ticket' as const, key: 'verification' } }
          : {}),
        ...(kind === 'implement' ? { authorThreadId: resumedThread } : {}),
        ...(kind === 'review' ? { reviewerThreadId: resumedThread } : {}),
      };
      const job = {
        ...f.job(),
        role,
        kind,
        profile: { engine: 'codex' as const, model, effort: 'max' as const },
        instructions: { prompt: `Custom ${role} instructions for this task.` },
      };
      await runtime.run({
        task,
        job,
        cwd: process.cwd(),
        prompt: 'Test',
        signal: new AbortController().signal,
        onSession: (thread) => {
          if (kind === 'plan') planningThread = thread;
        },
        onEvent: () => {},
        onTool: async () => ({}),
      });
      const packets = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      if (kind === 'plan') expect(planningThread).toBeTruthy();
      const threadRequest = packets.find((packet) => packet.method === method);
      expect(threadRequest.params.model).toBe(model);
      const turns = packets.filter((packet) => packet.method === 'turn/start');
      expect(turns).toHaveLength(1);
      expect(turns[0].params).toMatchObject({
        model,
        effort: 'max',
      });
      const instructions = threadRequest.params.developerInstructions;
      expect(instructions).toContain(job.instructions.prompt);
      expect.soft(instructions).toContain(rule);
      if (kind === 'fix') expect(instructions).toContain('extend that table to other sources');
      if (kind === 'review')
        expect(instructions).toContain('independently find another source of the same outcome');
      const injected = packets.find((packet) => packet.method === 'thread/inject_items');
      if (resumedThread) {
        expect(threadRequest.params.threadId).toBe(resumedThread);
        expect(injected.params.threadId).toBe(resumedThread);
        expect(injected.params.items[0]).toMatchObject({
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: expect.stringContaining(job.instructions.prompt) }],
        });
        expect(injected.params.items[0].content[0].text).toBe(instructions);
        expect(instructions).toContain('~/.tokens');
        expect(packets.indexOf(injected)).toBeLessThan(packets.indexOf(turns[0]));
      } else expect(injected).toBeUndefined();
      if (kind === 'implement')
        expect(instructions).not.toContain('identify a source of inputs and the expected outcome');
    }
  } finally {
    f.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('does not run a resumed Codex turn when refreshing its policy fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daddyloop-policy-'));
  try {
    const log = join(dir, 'packets.jsonl');
    const runtime = new CodexRuntime({
      executable: process.execPath,
      args: [resolve('tests/fixtures/fake-codex.mjs'), 'policy-error', log],
      timeoutMs: 5000,
    });
    await expect(
      runtime.runSession({
        threadId: 'thread-fixture',
        cwd: dir,
        prompt: 'Continue',
        instructions: 'Updated policy',
        readOnly: false,
        signal: new AbortController().signal,
        onSession: () => {},
        onEvent: () => {},
        onTool: async () => ({}),
      }),
    ).rejects.toThrow('Policy update failed');
    const packets = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(packets.some((packet) => packet.method === 'turn/start')).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('exposes only Codex commentary through the public assistant callback', async () => {
  const onAssistantMessage = vi.fn();
  const runtime = new CodexRuntime({
    executable: process.execPath,
    args: [resolve('tests/fixtures/fake-codex.mjs'), 'messages'],
    timeoutMs: 5000,
  });
  const result = await runtime.runSession({
    cwd: process.cwd(),
    prompt: 'Fixture',
    instructions: '',
    readOnly: true,
    signal: new AbortController().signal,
    onSession: () => {},
    onEvent: () => {},
    onTool: async () => ({}),
    onAssistantMessage,
  });
  expect(result.summary).toBe('Verified callback ordering');
  expect(onAssistantMessage.mock.calls).toEqual([
    [{ id: 'comment-1', text: 'Checking the implementation.' }],
  ]);
});

it.each([
  ['host', 'daddy'],
  ['sandbox', 'worker'],
  ['sandbox', 'maintenance'],
  ['host', 'maintenance'],
] as const)(
  'uses the shared %s execution mode for Codex start and turns (%s)',
  async (execution, kind) => {
    const dir = mkdtempSync(join(tmpdir(), 'daddyloop-execution-'));
    vi.stubEnv('DADDYLOOP_CODEX_COMPACT_AT', execution === 'host' ? undefined : '-1');
    try {
      const path = join(dir, 'packets.jsonl');
      const runtime = new CodexRuntime({
        executable: process.execPath,
        args: [resolve('tests/fixtures/fake-codex.mjs'), 'happy', path],
        timeoutMs: 5000,
      });
      await runtime.runSession({
        owner: { kind, groupId: 'session', runId: 'run' },
        execution,
        processScope: {
          cacheDir: dir,
          env: { DADDYLOOP_RUN_SCOPE: 'fixture-owned-run', DADDYLOOP_RUN_CACHE: dir },
        },
        cwd: dir,
        prompt: 'Fixture',
        readOnly: false,
        instructions: 'Fixture',
        signal: new AbortController().signal,
        onSession: () => {},
        onEvent: () => {},
        onTool: async () => ({}),
      });
      const packets = readFileSync(path, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const start = packets.find((packet) => packet.method === 'thread/start').params;
      const turn = packets.find((packet) => packet.method === 'turn/start').params;
      expect(start.ephemeral ?? false).toBe(kind === 'maintenance');
      expect(start.approvalPolicy).toBe('never');
      expect(start.config).not.toHaveProperty('model_auto_compact_token_limit');
      expect(start.sandbox).toBe(execution === 'host' ? 'danger-full-access' : 'workspace-write');
      expect(turn.sandboxPolicy.type).toBe(
        execution === 'host' ? 'dangerFullAccess' : 'workspaceWrite',
      );
      expect(start.config['shell_environment_policy.inherit']).toBe(
        execution === 'host' ? 'all' : 'core',
      );
      expect(start.config['shell_environment_policy.set']).toEqual({
        DADDYLOOP_RUN_SCOPE: 'fixture-owned-run',
        DADDYLOOP_RUN_CACHE: dir,
        DADDYLOOP_RUN_DEADLINE_MS: expect.stringMatching(/^\d+$/),
      });
      expect(start.developerInstructions.includes('inspect filenames under ~/.tokens')).toBe(
        execution === 'host',
      );
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it('starts a read-only plan and resumes the same Codex thread with the developer model and permissions', async () => {
  const f = await fixture(),
    dir = mkdtempSync(join(tmpdir(), 'architect-thread-')),
    log = join(dir, 'rpc.jsonl');
  try {
    const runtime = new CodexRuntime({
      executable: process.execPath,
      args: [resolve('tests/fixtures/fake-codex.mjs'), 'tool-grants', log],
    });
    const onTool = vi.fn(async () => ({}));
    const task = { ...f.task, planning: {} };
    const input = {
      task,
      cwd: dir,
      prompt: 'Plan',
      execution: 'sandbox' as const,
      signal: new AbortController().signal,
      onEvent: () => {},
      onSession: (id: string) => {
        task.authorThreadId = id;
      },
      onTool,
    };
    const job = {
      ...f.job('author'),
      kind: 'plan' as const,
      profile: { engine: 'codex', model: 'architect-model', effort: 'high' },
    };
    await runtime.run({ ...input, job, tools: [] });
    expect(onTool).not.toHaveBeenCalled();
    await runtime.run({
      ...input,
      job: {
        ...job,
        kind: 'implement',
        profile: { engine: 'codex', model: 'developer-model', effort: 'medium' },
      },
    });
    const packets = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const start = packets.filter((p) => p.method === 'thread/start');
    expect(start).toHaveLength(1);
    expect(start[0].params.ephemeral).not.toBe(true);
    expect(start[0].params.dynamicTools.map((t: { name: string }) => t.name)).toEqual([
      'read_review',
      'record_decision',
    ]);
    expect(
      packets.filter((p) => p.method === 'thread/resume').map((p) => p.params.threadId),
    ).toEqual(['thread-fixture']);
    expect(packets.filter((p) => p.method === 'turn/start').map((p) => p.params)).toMatchObject([
      {
        threadId: 'thread-fixture',
        model: 'architect-model',
        effort: 'high',
        sandboxPolicy: { type: 'readOnly' },
      },
      {
        threadId: 'thread-fixture',
        model: 'developer-model',
        effort: 'medium',
        sandboxPolicy: { type: 'workspaceWrite' },
      },
    ]);
    expect(onTool).toHaveBeenCalledTimes(1);
  } finally {
    f.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
