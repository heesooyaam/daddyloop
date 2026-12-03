import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { Store } from '../src/core/store.js';
import { CodexRuntime } from '../src/modules/agents/codex/runtime.js';
import { Worker } from '../src/runtime/worker.js';
import { Workspaces } from '../src/runtime/workspaces.js';
import { fixture } from './helpers.js';
import { healthy } from './planning-fixture.js';

const query = `
  SELECT j.id, j.status, u.turn_id, u.input_tokens, u.cached_input_tokens,
         u.output_tokens, u.total_tokens, coalesce(u.coverage, 'unknown') AS coverage
  FROM jobs AS j
  LEFT JOIN run_turn_usage AS u ON u.run_id = j.id
  WHERE j.id = ?
  ORDER BY u.thread_id, u.turn_id
`;

const runtime = (mode: string) =>
  new CodexRuntime({
    executable: process.execPath,
    args: [resolve('tests/fixtures/fake-codex.mjs'), mode],
    timeoutMs: 12000,
  });

it('keeps cancelled usage by run in a database copy when a shared reviewer switches tasks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daddyloop-review-usage-'));
  const path = join(dir, 'daddyloop.sqlite');
  const legacy = new Store(path);
  // Simulate a schema 7 database created before usage collection.
  legacy.db.exec('DROP TABLE IF EXISTS run_turn_usage');
  legacy.close();
  const f = await fixture({}, new Store(path));
  const group = {
    id: 'shared',
    rootTaskId: f.task.id,
    title: 'Shared reviewer',
    requirements: '',
    daddy: f.engine.effectiveAgents(f.task).daddy,
    generation: 1,
    createdAt: f.task.createdAt,
    updatedAt: f.task.updatedAt,
  };
  f.store.saveGroup(group);
  f.store.saveTask({ ...f.task, groupId: group.id });
  const a = runtime('shared-usage-complete');
  const b = runtime('shared-usage-abort');
  const agent = {
    run: vi.fn<typeof a.run>((input) => (input.task.id === f.task.id ? a : b).run(input)),
  };
  const worker = new Worker(f.engine, new Workspaces('/tmp'), agent, agent, healthy, 0);
  try {
    await worker.tick();
    const first = f.store.jobs(f.task.id)[0];
    await vi.waitFor(() => expect(f.store.jobs(f.task.id)[0].status).toBe('completed'));
    expect(f.store.db.prepare(query).get(first.id)).toMatchObject({
      turn_id: 'turn-fixture',
      input_tokens: 200,
      cached_input_tokens: 50,
      output_tokens: 60,
      total_tokens: 262,
      coverage: 'complete',
    });
    const child = await f.engine.create({
      ...f.task,
      ref: { ...f.task.ref, number: 2, url: 'https://demo.local/pull/2' },
      groupId: group.id,
    });
    await worker.tick();
    const second = f.store.jobs(child.id)[0];
    await vi.waitFor(() => {
      expect(f.store.db.prepare(query).get(second.id)).toMatchObject({
        status: 'running',
        input_tokens: 300,
        coverage: 'partial',
      });
    });
    expect(agent.run.mock.calls.at(-1)?.[0].task.reviewerThreadId).toBe('thread-fixture');
    await f.engine.interruptTask(child.id, 'Review interrupted', 'test.interrupted');
    await worker.stop();
    const copyPath = join(dir, 'copy.sqlite');
    await backup(f.store.db, copyPath);
    const copy = new DatabaseSync(copyPath, { readOnly: true });
    try {
      expect(copy.prepare(query).all(second.id)).toEqual([
        {
          id: second.id,
          status: 'cancelled',
          turn_id: 'turn-second',
          input_tokens: 300,
          cached_input_tokens: 75,
          output_tokens: 90,
          total_tokens: 393,
          coverage: 'partial',
        },
      ]);
      expect(copy.prepare(query).get(first.id)).toMatchObject({ total_tokens: 262 });
    } finally {
      copy.close();
    }
  } finally {
    await worker.stop();
    f.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  ['happy', null, 'unknown', undefined],
  ['zero-usage', 0, 'complete', undefined],
  ['usage-without-baseline', 131, 'partial', 'thread-fixture'],
] as const)(
  'reports only attributable usage (%s)',
  async (mode, total, coverage, reviewerThreadId) => {
    const f = await fixture({ reviewerThreadId });
    const agent = runtime(mode);
    const worker = new Worker(f.engine, new Workspaces('/tmp'), agent, agent, healthy, 0);
    try {
      await worker.tick();
      const job = f.store.jobs(f.task.id)[0];
      await vi.waitFor(() => expect(f.store.jobs(f.task.id)[0].status).toBe('completed'));
      expect(f.store.db.prepare(query).get(job.id)).toMatchObject({
        total_tokens: total,
        coverage,
      });
    } finally {
      await worker.stop();
      f.store.close();
    }
  },
);

it('keeps both review turns under one run across compaction', async () => {
  const f = await fixture();
  const agent = runtime('compact-success');
  const worker = new Worker(f.engine, new Workspaces('/tmp'), agent, agent, healthy, 0);
  try {
    await worker.tick();
    const job = f.store.jobs(f.task.id)[0];
    await vi.waitFor(() => expect(f.store.jobs(f.task.id)[0].status).toBe('completed'));
    expect(f.store.db.prepare(query).all(job.id)).toEqual([
      expect.objectContaining({
        turn_id: 'turn-after-compact',
        total_tokens: 131,
        coverage: 'complete',
      }),
      expect.objectContaining({ turn_id: 'turn-fixture', total_tokens: 131, coverage: 'partial' }),
    ]);
  } finally {
    await worker.stop();
    f.store.close();
  }
});
