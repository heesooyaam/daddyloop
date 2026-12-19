import { on } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { prRef } from '../src/core/types.js';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/core/engine.js';
import { DemoProvider } from '../src/providers/demo.js';
import { CodexRuntime } from '../src/modules/agents/codex/runtime.js';
import { codexModule } from '../src/modules/agents/codex/index.js';
import { AgentRegistry } from '../src/modules/agents/registry.js';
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

async function backupLiveUsage(source: string, destination: string) {
  // Use the same separate read connection as the service backup. The worker
  // can be writing to its own connection while the snapshot is copied.
  const reader = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(reader, destination);
  } finally {
    reader.close();
  }
}

const runtime = (mode: string, usageStore?: Store, resumeFile?: string) =>
  new CodexRuntime({
    executable: process.execPath,
    args: [resolve('tests/fixtures/fake-codex.mjs'), mode, ...(resumeFile ? ['', resumeFile] : [])],
    timeoutMs: 12000,
    usageStore,
  });

const registry = (store: Store, runtime: CodexRuntime) =>
  new AgentRegistry([{ ...codexModule(process.execPath, store), runtime }]);

const interiorOrders = ['early', 'early-repeat', 'before', 'after', 'omitted'];
const incomparableOrders = ['first-first', 'second-first'].flatMap((order) => [
  ...['cumulative', 'exact-first', 'exact-second', 'no-tail'].map(
    (tail) => `incomparable-${tail}:${tail}:${order}`,
  ),
  ...['tail-between', 'tail-between-repeat'].map(
    (delivery) => `incomparable-cumulative:cumulative:${delivery}:${order}`,
  ),
]);
const paddingOrders = [
  'five-two-gap',
  'five-two-touch',
  'five-two-outside',
  'five-two-gap-reverse',
  'five-two-gap-swapped',
  'five-two-overlap',
  'five-two-overlap-swapped',
  'five-two-overlap-reverse',
  'five-two-overlap-swapped-reverse',
];

const splitPaddingOrders = [
  ...['interior', 'copy-start', 'copy-end', 'two'].flatMap((point) =>
    ['', ':split-late'].map((timing) => `split-${point}${timing}`),
  ),
  'split-outside-overlap',
].flatMap((points) =>
  [
    'five-two-overlap',
    'five-two-overlap-swapped',
    'five-two-overlap-reverse',
    'five-two-overlap-swapped-reverse',
  ].map((order) => `pad-last:extra-span:partial-padding:${points}:${order}`),
);

const overlappingSplitOrders = [
  ['outside-overlap', 'interior'],
  ['copy-end', 'copy-start'],
  ['interior', 'copy-start'],
  ['outside-overlap', 'two', 'copy-end'],
  // The short range 9474 → 9475 is contained in both surrounding spans.
  ['outside-overlap', 'interior', 'copy-end', 'copy-start'],
].flatMap((points) =>
  [points, [...points].reverse()].flatMap((ordered) =>
    ['', ':split-late'].flatMap((timing) =>
      ['five-two-overlap', 'five-two-overlap-swapped', 'five-two-outside'].map(
        (calls) =>
          `pad-last:extra-span:partial-padding:split-${ordered.join('+')}${timing}:${calls}`,
      ),
    ),
  ),
);

const pairOrders = ['pair-padding-first', 'pair-extra-first'];
const overlappingPairOrders = pairOrders.flatMap((order) =>
  ['', ':repeat-pair-start-before', ':repeat-pair-start-after'].flatMap((repeat) =>
    ['', ':five-two-overlap', ':five-two-overlap-swapped', ':five-two-outside'].map(
      (calls) => `pad-last:extra-span:partial-padding:${order}${repeat}${calls}`,
    ),
  ),
);

const splitPairOrders = pairOrders.flatMap((order) => [
  // An old cumulative point arrives between a measured call and the next new point.
  `pad-last:extra-span:partial-padding:${order}:split-copy-end+copy-origin:five-two-overlap`,
  `pad-last:extra-span:partial-padding:${order}:split-outside-overlap+interior:five-two-overlap`,
  // The second call crosses the other span's start only on the total counter.
  `pad-last:extra-span:partial-padding:${order}:five-two-straddle`,
]);

const pairBoundaryOrders = pairOrders.flatMap((order) => [
  ...['', ':pair-touch'].flatMap((touch) =>
    ['', ':repeat-pair-start-before', ':repeat-pair-start-after'].flatMap((repeat) =>
      ['', ':five-two-overlap', ':five-two-outside'].map(
        (calls) => `pad-last:extra-span-cross-padding:${order}${touch}${repeat}${calls}`,
      ),
    ),
  ),
  ...['end', 'start', 'control'].map(
    (boundary) => `pad-last:extra-span:partial-padding:${order}:five-boundary-${boundary}`,
  ),
]);

const repeatedEndOrders = pairOrders.flatMap((order) => [
  ...['before', 'between', 'after'].flatMap((position) => [
    ...['', ':pair-touch', ':partial-padding'].flatMap((shape) =>
      ['', ':five-two-overlap', ':five-two-outside'].map(
        (calls) =>
          `pad-last:extra-span-cross-padding:${order}:duplicate-${position}-extra${shape}${calls}`,
      ),
    ),
    ...['other', 'origin'].map(
      (point) =>
        `pad-last:extra-span-cross-padding:${order}:duplicate-${position}-${point}:five-two-overlap`,
    ),
  ]),
  `pad-last:extra-span:partial-padding:${order}:boundary-between:five-boundary-start`,
]);

const touchingCallOrders = [
  'pad-last:five-exact-touch',
  'pad-last:five-exact-gap',
  'pad-last:without-padding:five-exact-touch',
];

it.each([
  'pair',
  'maximum',
  'maximum:repeat',
  'leading-reset:first',
  'leading-reset:middle',
  'split-gap:first',
  'split-gap:last',
  'direct-bridge:middle',
  'direct-bridge:last',
  'overlap:middle',
  'overlap:late',
  ...['control', 'before', 'after'].map((order) => `repeat-point:${order}`),
  ...[
    'atomic',
    'span',
    'separate',
    'crossing',
    'pad-first',
    'pad-last',
    'pad-last:extra-span',
    'pad-last:extra-call',
    'pad-last:tie',
    'pad-last:tie-raised',
    'pad-last:extra-span-touch',
    'pad-last:extra-span-shift',
    'pad-last:extra-call-touch',
    'pad-last:extra-span-overlap',
    'pad-last:extra-call-overlap',
    'pad-last:extra-span-cross-padding',
    'pad-last:extra-span-cross-padding:five-inside',
    'pad-last:extra-span-cross-padding:five-outside',
    'pad-last:extra-span-cross-padding:five-inside-reverse',
    'pad-last:extra-span-cross-padding:five-outside-reverse',
    ...paddingOrders.map((order) => `pad-last:extra-span-cross-padding:${order}`),
    ...paddingOrders.map((order) => `pad-last:extra-span:partial-padding:${order}`),
    ...splitPaddingOrders,
    ...overlappingSplitOrders,
    ...overlappingPairOrders,
    ...splitPairOrders,
    ...pairBoundaryOrders,
    ...repeatedEndOrders,
    ...touchingCallOrders,
    'pad-last:extra-span:without-padding:partial-padding:five-two-overlap',
    'pad-last:extra-span:partial-padding',
    'pad-last:extra-span:without-padding:partial-padding',
    'pad-last:extra-call-cross-padding',
  ].map((order) => `disjoint-breakdown:nested:${order}`),
  'disjoint-breakdown:high',
  'disjoint-breakdown:low',
  'disjoint-breakdown:input-gap',
  'disjoint-breakdown:input-touch',
  'disjoint-breakdown:input-cross',
  ...['input-end-control', 'input-end-mismatch'].map((order) => `disjoint-breakdown:${order}`),
  ...['control', 'middle', 'shift', 'incompatible', 'incompatible:shift'].map(
    (order) => `interleaved-intervals:${order}`,
  ),
  ...['touch', 'shift', 'cross'].map((order) => `disjoint-breakdown:${order}`),
  // Exercise a first report that arrives after the default vi.waitFor timeout.
  'disjoint-breakdown:nested:pad-last:extra-span:partial-padding:delayed-samples:split-outside-overlap:five-two-overlap',
])('retains a directly measured interval when cancelled (%s)', async (order) => {
  const dir = mkdtempSync(join(tmpdir(), 'daddyloop-direct-usage-'));
  const path = join(dir, 'daddyloop.sqlite');
  const f = await fixture({ reviewerThreadId: 'codex:thread-fixture' }, new Store(path));
  const resumeFile =
    order.includes(':five-') && !order.endsWith('-reverse') && !order.includes(':boundary-between')
      ? join(dir, 'resume')
      : undefined;
  const agent = registry(f.store, runtime('direct-usage:' + order, undefined, resumeFile));
  const worker = new Worker(f.engine, new Workspaces('/tmp'), agent, agent, healthy, 0);
  const events = on(f.store.changes, 'event', { signal: AbortSignal.timeout(12_000) });
  try {
    await worker.tick();
    const { id } = f.store.jobs(f.task.id)[0];
    // The test agent emits each marker after the corresponding usage notifications.
    const waitForSamples = async (delta: string) => {
      for (let next = await events.next(); !next.done; next = await events.next()) {
        const [event] = next.value;
        if (event.runId !== id) continue;
        if (event.type === 'runtime.text' && event.data.delta === delta) return;
        if (['job.completed', 'job.failed', 'job.cancelled'].includes(event.type)) {
          throw new Error(`Job ended with ${event.type} before receiving ${delta}`);
        }
      }
      throw new Error(`Missing usage marker ${delta}`);
    };
    const checkRecoveredUsage = async (label: string, expected: object) => {
      if (!/:five-(boundary|exact)-/.test(order)) return;
      const copyPath = join(dir, label + '.sqlite');
      await backupLiveUsage(path, copyPath);
      const reopened = new Store(copyPath);
      try {
        new Engine(reopened, () => f.provider).recoverInterruptedJobs();
        expect.soft(reopened.db.prepare(query).get(id)).toMatchObject(expected);
      } finally {
        reopened.close();
      }
    };
    if (resumeFile) {
      const beforeCalls = order.includes(':five-exact-')
        ? measurement(4)
        : windowEvidenceMeasurement(order.replace(/:five-.*$/, ''));
      await waitForSamples('samples before padding calls sent');
      expect(f.store.db.prepare(query).get(id)).toMatchObject({
        ...beforeCalls,
        status: 'running',
      });
      await checkRecoveredUsage('before-call', { ...beforeCalls, turn_id: 'turn-fixture' });
      writeFileSync(resumeFile, '');
      if (order.includes(':five-two-')) {
        await waitForSamples('first padding call sent');
        expect.soft(f.store.db.prepare(query).get(id)).toMatchObject({
          ...beforeCalls,
          status: 'running',
        });
        writeFileSync(resumeFile + '-second', '');
      }
    }
    await waitForSamples('samples sent');
    const calls =
      order.startsWith('leading-reset:') || order.startsWith('repeat-point:')
        ? 1
        : order.startsWith('overlap:') || order.startsWith('disjoint-breakdown:')
          ? 4
          : 2;
    const expected = {
      turn_id: 'turn-fixture',
      ...(windowEvidenceMeasurement(order) ?? measurement(calls)),
    };
    expect
      .soft(f.store.db.prepare(query).get(id))
      .toMatchObject({ ...expected, status: 'running' });
    await checkRecoveredUsage('after-call', expected);
    await f.engine.interruptTask(f.task.id, 'Review interrupted', 'test.interrupted');
    await worker.stop();
    const copyPath = join(dir, 'copy.sqlite');
    await backupLiveUsage(path, copyPath);
    const copy = new DatabaseSync(copyPath, { readOnly: true });
    try {
      expect(copy.prepare(query).get(id)).toMatchObject({ ...expected, status: 'cancelled' });
    } finally {
      copy.close();
    }
  } finally {
    await events.return?.();
    await worker.stop();
    f.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const windowOrders = ['012', '210', '201', '102', '120', '021'];

it.each([
  'shared-usage-abort',
  'shared-usage-abort-stale',
  'shared-usage-abort-in-flight',
  ...['before-request', 'in-flight', 'after-sample', 'after-response'].flatMap((order) => [
    `shared-usage-abort:${order}`,
    `shared-usage-abort:${order}:stale`,
  ]),
  'shared-usage-abort:after-response:legacy:stale',
  'shared-usage-abort:after-response:legacy:echo:stale',
  'shared-usage-abort:no-replay',
  ...['before-request', 'in-flight', 'after-response'].map(
    (order) => `shared-usage-abort:${order}:legacy:end`,
  ),
  'shared-usage-abort:before-request:legacy:no-page',
  'shared-usage-abort:refined',
  'shared-usage-abort:intervening:old',
  'shared-usage-abort:intervening:new',
  'shared-usage-abort:incompatible-before-request',
  'shared-usage-abort:incompatible-before-first',
  'shared-usage-abort:incompatible-after-first',
  'shared-usage-abort:incompatible-reversed-work',
  'shared-usage-abort:inside-call-before',
  'shared-usage-abort:inside-call-after',
  'shared-usage-abort:inside-call-late-proof',
])(
  'keeps cancelled usage by run in a database copy when a shared reviewer switches tasks (%s)',
  async (mode) => {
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
    const a = runtime('shared-usage-complete', mode.includes(':legacy:') ? undefined : f.store);
    const b = runtime(mode, f.store);
    const intervening = runtime(
      'shared-usage-intervening',
      mode.endsWith(':new') ? f.store : undefined,
    );
    const expects262 = mode.includes(':intervening:') || mode.endsWith(':refined');
    let interveningTaskId: string | undefined;
    const runA = a.run.bind(a);
    const run = vi.spyOn(a, 'run').mockImplementation((input) => {
      if (input.task.id === f.task.id) return runA(input);
      if (input.task.id === interveningTaskId) return intervening.run(input);
      return b.run(input);
    });
    const agent = registry(f.store, a);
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
      if (mode.includes(':intervening:')) {
        const c = await f.engine.create({
          ...f.task,
          ref: { ...f.task.ref, number: 3, url: 'https://demo.local/pull/3' },
          groupId: group.id,
        });
        interveningTaskId = c.id;
        await worker.tick();
        await vi.waitFor(() => expect(f.store.jobs(c.id)[0].status).toBe('completed'));
        expect(f.store.db.prepare(query).get(f.store.jobs(c.id)[0].id)).toMatchObject({
          total_tokens: 131,
          coverage: 'complete',
        });
      }
      const child = await f.engine.create({
        ...f.task,
        ref: { ...f.task.ref, number: 2, url: 'https://demo.local/pull/2' },
        groupId: group.id,
      });
      await worker.tick();
      const second = f.store.jobs(child.id)[0];
      await vi.waitFor(() => {
        const row = f.store.db.prepare(query).get(second.id);
        expect(row).toMatchObject({ status: 'running' });
        if (mode.includes(':'))
          expect(f.store.events(child.id).some((event) => event.type === 'runtime.text')).toBe(
            true,
          );
        else expect(row?.input_tokens).toBeGreaterThanOrEqual(300);
      });
      expect(run.mock.calls.at(-1)?.[0].task.reviewerThreadId).toBe('thread-fixture');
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
            ...(mode.includes(':echo:')
              ? unknown
              : {
                  input_tokens: expects262 ? 200 : 300,
                  cached_input_tokens: expects262 ? 50 : 75,
                  output_tokens: expects262 ? 60 : 90,
                  total_tokens: expects262 ? 262 : 393,
                  coverage: 'partial',
                }),
          },
        ]);
        expect(copy.prepare(query).get(first.id)).toMatchObject({
          input_tokens: 200,
          cached_input_tokens: 50,
          output_tokens: 60,
          total_tokens: 262,
          coverage: 'complete',
        });
      } finally {
        copy.close();
      }
    } finally {
      await worker.stop();
      f.store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it.each([
  ['happy', null, 'unknown', undefined],
  ['zero-usage', 0, 'complete', undefined],
  ['usage-without-baseline', 131, 'partial', 'codex:thread-fixture'],
  ['usage-without-baseline-reversed', 131, 'partial', 'codex:thread-fixture'],
  ['usage-without-baseline-bridged', 262, 'partial', 'codex:thread-fixture'],
  ['usage-without-baseline-echo', null, 'unknown', 'codex:thread-fixture'],
  ['usage-without-baseline-gap-forward', 393, 'partial', 'codex:thread-fixture'],
  ['usage-without-baseline-gap-reverse', 131, 'partial', 'codex:thread-fixture'],
  ['usage-without-baseline-disjoint', 262, 'partial', 'codex:thread-fixture'],
  ['usage-without-baseline-late-link', 262, 'partial', 'codex:thread-fixture'],
  ['usage-without-baseline-early-link', 262, 'partial', 'codex:thread-fixture'],
] as const)(
  'reports only attributable usage (%s)',
  async (mode, total, coverage, reviewerThreadId) => {
    const f = await fixture({ reviewerThreadId });
    const agent = registry(f.store, runtime(mode));
    const worker = new Worker(f.engine, new Workspaces('/tmp'), agent, agent, healthy, 0);
    try {
      await worker.tick();
      const job = f.store.jobs(f.task.id)[0];
      await vi.waitFor(() => expect(f.store.jobs(f.task.id)[0].status).toBe('completed'));
      expect(f.store.db.prepare(query).get(job.id)).toMatchObject({
        ...(mode.startsWith('usage-without-baseline')
          ? total === null
            ? unknown
            : {
                input_tokens: (total / 131) * 100,
                cached_input_tokens: (total / 131) * 25,
                output_tokens: (total / 131) * 30,
              }
          : {}),
        total_tokens: total,
        coverage,
      });
    } finally {
      await worker.stop();
      f.store.close();
    }
  },
);

const measured = {
  input_tokens: 100,
  cached_input_tokens: 25,
  output_tokens: 30,
  total_tokens: 131,
};
const unknown = {
  input_tokens: null,
  cached_input_tokens: null,
  output_tokens: null,
  total_tokens: null,
  coverage: 'unknown',
};

const firstUsageHistories = ['unmeasured', 'unmeasured+unmeasured', 'failed', 'completed'] as const;

it.each<{
  history: string;
  kind: string;
  total: number | null;
  repeat?: boolean;
  finish?: boolean;
  truncated?: boolean;
}>([
  ...firstUsageHistories.flatMap((history) => [
    { history, kind: 'absent', total: null },
    { history, kind: 'zero', total: 0 },
    { history, kind: 'positive', total: 131, repeat: true },
    { history, kind: 'two', total: 262 },
    { history, kind: 'two', total: 262, finish: true },
  ]),
  { history: 'unmeasured', kind: 'zero', total: 0, repeat: true },
  { history: 'unmeasured', kind: 'positive', total: 131 },
  { history: 'measured', kind: 'positive', total: null, repeat: true },
  { history: 'measured+unmeasured', kind: 'positive', total: null, repeat: true },
  { history: 'unmeasured+silent', kind: 'positive', total: 131 },
  { history: 'unmeasured+unmeasured', kind: 'positive', total: null, truncated: true },
])(
  'attributes the first review usage ($history, $kind, repeat $repeat, finish $finish, truncated $truncated)',
  async ({ history, kind, repeat, total, finish, truncated }) => {
    const dir = mkdtempSync(join(tmpdir(), 'daddyloop-first-review-usage-'));
    const path = join(dir, 'live.sqlite');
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
    const rollout = join(dir, 'rollout-thread-fixture.jsonl');
    const previousTurns = history.split('+');
    const previousStatus = previousTurns.at(-1);
    const successor = (kind: string, later: boolean, after?: string) =>
      runtime(
        ['first-review-usage', kind, later && 'later', after && 'after-' + after]
          .filter(Boolean)
          .join(':'),
        f.store,
        rollout,
      );
    const b = successor(
      kind + (repeat ? ':repeat' : '') + (finish ? ':finish' : ''),
      previousTurns.length > 1,
      previousStatus,
    );
    let current = b;
    const runB = b.run.bind(b);
    const run = vi
      .spyOn(b, 'run')
      .mockImplementation((input) => (current === b ? runB(input) : current.run(input)));
    const agent = registry(f.store, b);
    const worker = new Worker(f.engine, new Workspaces('/tmp'), agent, agent, healthy, 0);
    const waitForSamples = (taskId: string) =>
      vi.waitFor(() =>
        expect(
          f.store
            .events(taskId)
            .some(
              (event) =>
                event.type === 'runtime.text' &&
                (event.data as { delta?: string }).delta === 'samples sent',
            ),
        ).toBe(true),
      );
    try {
      const sibling = (number: number) =>
        f.engine.create({
          ...f.task,
          ref: { ...f.task.ref, number, url: 'https://demo.local/pull/' + number },
          groupId: group.id,
        });
      const priorJobs: { id: string; status: string }[] = [];
      for (const [index, prior] of previousTurns.entries()) {
        const task = index ? await sibling(index + 1) : f.task;
        current = successor('prior-' + prior, index > 0, previousTurns[index - 1]);
        await worker.tick();
        await vi.waitFor(() =>
          expect(f.store.jobs(task.id)[0]).toMatchObject({
            turnId: index ? 'turn-prior-second' : 'turn-fixture',
            status: prior === 'completed' || prior === 'failed' ? prior : 'running',
          }),
        );
        if (prior !== 'completed' && prior !== 'failed')
          await f.engine.interruptTask(task.id, 'Review interrupted', 'test.interrupted');
        await worker.waitForGroup(group.id);
        const { id } = f.store.jobs(task.id)[0];
        priorJobs.push({
          id,
          status: prior === 'completed' || prior === 'failed' ? prior : 'cancelled',
        });
      }
      if (truncated) {
        const [header, , , ...rest] = readFileSync(rollout, 'utf8').split('\n');
        writeFileSync(rollout, [header, ...rest].join('\n'));
      }
      current = b;
      const child = await sibling(previousTurns.length + 1);
      await worker.tick();
      await waitForSamples(child.id);
      if (finish)
        await vi.waitFor(() => expect(f.store.jobs(child.id)[0].status).toBe('completed'));
      expect(run.mock.calls.at(-1)?.[0].task.reviewerThreadId).toBe('thread-fixture');
      const second = f.store.jobs(child.id)[0];
      const expected = {
        id: second.id,
        turn_id: 'turn-second',
        ...(total === null
          ? unknown
          : {
              input_tokens: (total / 131) * 100,
              cached_input_tokens: (total / 131) * 25,
              output_tokens: (total / 131) * 31,
              total_tokens: total,
              coverage: finish ? 'complete' : 'partial',
            }),
      };
      expect
        .soft(f.store.db.prepare(query).get(second.id))
        .toEqual({ ...expected, status: finish ? 'completed' : 'running' });
      const recoverPath = join(dir, 'recover.sqlite');
      await backupLiveUsage(path, recoverPath);
      const recovered = new Store(recoverPath);
      try {
        new Engine(recovered, () => f.provider).recoverInterruptedJobs();
        expect.soft(recovered.db.prepare(query).get(second.id)).toMatchObject(expected);
      } finally {
        recovered.close();
      }
      if (!finish) await f.engine.interruptTask(child.id, 'Review interrupted', 'test.interrupted');
      const copyPath = join(dir, 'cancelled.sqlite');
      await backupLiveUsage(path, copyPath);
      const copy = new DatabaseSync(copyPath, { readOnly: true });
      try {
        expect
          .soft(copy.prepare(query).get(second.id))
          .toEqual({ ...expected, status: finish ? 'completed' : 'cancelled' });
        for (const job of priorJobs) {
          expect(copy.prepare(query).get(job.id)).toMatchObject({ ...job, ...unknown });
        }
      } finally {
        copy.close();
      }
    } finally {
      await worker.stop();
      f.store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it.each([
  ['zero', 'complete'],
  ['silent', 'unknown'],
  ['echo', 'unknown'],
  ['no-baseline-zero', 'partial'],
  ['no-baseline-echo', 'unknown'],
] as const)('distinguishes resumed usage from silence and replay (%s)', async (mode, coverage) => {
  const f = await fixture({ reviewerThreadId: 'codex:thread-fixture' });
  const agent = registry(f.store, runtime('resumed-usage-' + mode));
  const worker = new Worker(f.engine, new Workspaces('/tmp'), agent, agent, healthy, 0);
  try {
    await worker.tick();
    const job = f.store.jobs(f.task.id)[0];
    await vi.waitFor(() => expect(f.store.jobs(f.task.id)[0].status).toBe('completed'));
    expect(f.store.db.prepare(query).get(job.id)).toMatchObject({
      ...(coverage !== 'unknown'
        ? {
            input_tokens: 0,
            cached_input_tokens: 0,
            output_tokens: 0,
            total_tokens: 0,
            coverage,
          }
        : unknown),
      turn_id: 'turn-second',
    });
  } finally {
    await worker.stop();
    f.store.close();
  }
});

it.each([
  ['high-direct-middle', 4],
  ['high-direct-last', 4],
  ['fresh-marker-early', 1],
  ['fresh-marker-late', 1],
  ['late-marker-early', 1],
  ['late-marker-late', 1],
  // All three observations remain in the old series, so both marker orders measure the span.
  ['evidence-gap-middle', 4],
  ['evidence-gap-last', 4],
  ['evidence-reverse-middle', 1],
  ['evidence-reverse-last', 1],
  ['evidence-zero-middle', 0],
  ['evidence-zero-last', 0],
] as const)('keeps overflow evidence in the original work row (%s)', async (mode, calls) => {
  const dir = mkdtempSync(join(tmpdir(), 'daddyloop-overflow-usage-'));
  const path = join(dir, 'daddyloop.sqlite');
  const f = await fixture(
    mode.startsWith('fresh-') ? {} : { reviewerThreadId: 'codex:thread-fixture' },
    new Store(path),
  );
  const agent = registry(f.store, runtime('compact-usage-overflow:' + mode));
  const worker = new Worker(f.engine, new Workspaces('/tmp'), agent, agent, healthy, 0);
  const events = on(f.store.changes, 'event', { signal: AbortSignal.timeout(12_000) });
  try {
    await worker.tick();
    const { id } = f.store.jobs(f.task.id)[0];
    for await (const [event] of events) {
      if (
        event.runId === id &&
        ['job.completed', 'job.failed', 'job.cancelled'].includes(event.type)
      )
        break;
    }
    expect(f.store.jobs(f.task.id)[0].status).toBe('completed');
    const copyPath = join(dir, 'copy.sqlite');
    await backup(f.store.db, copyPath);
    const copy = new DatabaseSync(copyPath, { readOnly: true });
    try {
      expect(copy.prepare(query).all(id)).toEqual([
        expect.objectContaining({ turn_id: 'turn-after-compact', ...measurement(1, 'complete') }),
        expect.objectContaining({ turn_id: 'turn-fixture', ...measurement(calls) }),
      ]);
    } finally {
      copy.close();
    }
  } finally {
    await events.return?.();
    await worker.stop();
    f.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  'compact-success',
  'compact-usage-stale',
  'compact-usage-window',
  'compact-usage-window-repeat',
  'compact-usage-window-reset',
  'compact-usage-window-reset-old-replay',
  'compact-usage-window-reset-repeat',
  'compact-usage-window-no-baseline',
  'compact-usage-window-no-baseline-repeat',
  'compact-usage-window-no-baseline-late',
  'compact-usage-window-no-baseline-late-more',
  'compact-usage-only-first',
  'compact-usage-only-second',
  ...windowOrders.map((order) => `compact-usage-window-chain:${order}`),
  'compact-usage-window-handoff:before',
  'compact-usage-window-handoff:late',
  'compact-usage-window-handoff:reversed-window:between',
  'compact-usage-window-handoff:reversed-window:after',
  'compact-usage-window-handoff:shared-window-point:control',
  'compact-usage-window-handoff:shared-window-point:first-point',
  'compact-usage-window-handoff:shared-window-point:late-point',
  ...['control', 'early', 'late-copy', 'transition', 'echo'].map(
    (order) => `compact-usage-window-handoff:zero-proof:${order}`,
  ),
  ...['ordered-transition', 'reverse-transition'].map(
    (order) => `compact-usage-window-handoff:zero-proof:${order}`,
  ),
  ...['pair', 'maximum'].map((order) => `compact-usage-window-handoff:direct-shared:${order}`),
  ...['middle', 'last'].flatMap((order) => [
    `compact-usage-window-handoff:boundary-reclassify:${order}`,
    `compact-usage-window-handoff:window-gap:${order}`,
  ]),
  ...['pair', 'prefix', 'new-last', 'interleaved'].map(
    (order) => `compact-usage-window-handoff:direct-after-marker:${order}`,
  ),
  ...['pair', 'extra', 'repeat'].map(
    (order) => `compact-usage-window-handoff:split-window:${order}`,
  ),
  ...['first', 'last'].map((order) => `compact-usage-window-handoff:refine-reset:plain:${order}`),
  ...['before', 'request', 'after-work'].map(
    (order) => `compact-usage-window-handoff:refine-reset:repeat:${order}`,
  ),
  ...['middle', 'last'].map(
    (order) => `compact-usage-window-handoff:direct-after-marker:bridge:${order}`,
  ),
  ...['control', 'before', 'after'].map(
    (order) => `compact-usage-window-handoff:repeat-point:${order}`,
  ),
  ...['control', 'with-old', 'late-old', 'after-start'].map(
    (order) => `compact-usage-window-handoff:predecessor-window:${order}`,
  ),
  ...['marker', 'plain', 'own', 'zero'].map(
    (order) => `compact-usage-window-handoff:live-copies:${order}`,
  ),
  ...['control', 'middle', 'shift', 'incompatible', 'incompatible:shift'].map(
    (order) => `compact-usage-window-handoff:interleaved-intervals:${order}`,
  ),
  ...['before', 'after'].map(
    (order) => `compact-usage-window-handoff:predecessor-window:marker-only:${order}`,
  ),
  ...['control', 'extend'].map(
    (order) => `compact-usage-window-handoff:predecessor-window:rejoin:${order}`,
  ),
  ...['linked', 'detached'].map(
    (order) => `compact-usage-window-handoff:predecessor-window:unlinked-start:${order}`,
  ),
  ...['marker', 'plain'].map((order) => `compact-usage-window-handoff:stored-copies:zero:${order}`),
  ...['new', 'reverse', 'echo'].map((order) => `compact-usage-window-handoff:seen-call:${order}`),
  ...['input-gap', 'input-touch', 'input-cross', 'input-end-control', 'input-end-mismatch'].map(
    (order) => `compact-usage-window-handoff:disjoint-breakdown:${order}`,
  ),
  ...[
    'atomic',
    'span',
    'crossing',
    'pad-first',
    'pad-last',
    'pad-last:extra-span',
    'pad-last:extra-call',
    'pad-last:tie',
    'pad-last:tie-raised',
    'pad-last:extra-span-touch',
    'pad-last:extra-span-shift',
    'pad-last:extra-call-touch',
    'pad-last:extra-span-overlap',
    'pad-last:extra-call-overlap',
    'pad-last:extra-span-cross-padding',
    'pad-last:extra-span-cross-padding:five-inside',
    'pad-last:extra-span-cross-padding:five-outside',
    'pad-last:extra-span-cross-padding:five-inside-reverse',
    'pad-last:extra-span-cross-padding:five-outside-reverse',
    ...paddingOrders.map((order) => `pad-last:extra-span-cross-padding:${order}`),
    ...paddingOrders.map((order) => `pad-last:extra-span:partial-padding:${order}`),
    ...splitPaddingOrders,
    ...overlappingSplitOrders,
    ...overlappingPairOrders,
    ...splitPairOrders,
    ...pairBoundaryOrders,
    ...repeatedEndOrders,
    ...touchingCallOrders,
    'pad-last:extra-span:without-padding:partial-padding:five-two-overlap',
    'pad-last:extra-span:partial-padding',
    'pad-last:extra-span:without-padding:partial-padding',
    'pad-last:extra-call-cross-padding',
  ].map((order) => `compact-usage-window-handoff:disjoint-breakdown:nested:${order}`),
  ...['call:order-first', 'call:order-last', 'call:order-extend', 'call:order-first-extend'].map(
    (order) => `compact-usage-window-handoff:seen-call:both-seen:outer:${order}`,
  ),
  ...[
    'bridge:two-calls',
    'bridge:copy-first',
    'own-zero:marker',
    'own-zero:marker-late',
    'own-zero:reverse-zero:marker',
    'own-zero:reverse-zero:marker-late',
    ...['detached', 'direct', 'own-bridge'].flatMap((kind) =>
      ['marker', 'marker-late'].map((marker) => `copy-origin:${kind}:positive-first:${marker}`),
    ),
    'copy-origin:detached:positive-last:marker-late',
    'copy-origin:extend-cumulative:positive-first:marker-late',
    'copy-origin:extend-exact:positive-first:marker-late',
    ...['cumulative', 'exact'].flatMap((kind) =>
      ['before', 'between', 'after'].map(
        (order) => `copy-origin:extend-${kind}:positive-first:short-${order}:marker-late`,
      ),
    ),
    'copy-origin:extend-short-detached:positive-first:marker-late',
    'copy-origin:extend-short-bridged:positive-first:marker-late',
    ...interiorOrders.map((order) => `copy-origin:interior-${order}:positive-first:marker-late`),
    ...incomparableOrders.map((order) => `copy-origin:${order}:marker-late`),
    ...['012', '021', '102', '120', '201', '210'].map(
      (order) => `own-zero:positive-${order}:marker-late`,
    ),
  ].map((order) => `compact-usage-window-handoff:stored-copies:isolated:${order}`),
  ...['prefix-zero-first', 'prefix-positive-last', 'forward', 'reverse', 'bridged'].map(
    (order) => `compact-usage-window-handoff:seen-call:both-seen:${order}`,
  ),
  ...['marker', 'plain', 'marker-late', 'bridge:echo', 'bridge:new-edge'].map(
    (order) => `compact-usage-window-handoff:stored-copies:isolated:${order}`,
  ),
  ...['forward', 'reverse', 'own-zero'].map(
    (order) => `compact-usage-window-handoff:boundary-variants:${order}`,
  ),
  ...[
    ...splitPairOrders,
    ...touchingCallOrders,
    ...repeatedEndOrders.filter((order) =>
      /duplicate-between.*overlap$|boundary-between/.test(order),
    ),
    ...pairBoundaryOrders.filter(
      (order) =>
        order.includes(':pair-extra-first') && /five-boundary-end|five-two-outside$/.test(order),
    ),
  ].map((order) => `compact-usage-window-handoff:disjoint-breakdown:nested:${order}:verify-merge`),
  'compact-usage-overflow:marker-last',
  'compact-usage-overflow:marker-middle',
  ...[
    'chain-last',
    'chain-middle',
    'chain-reversed',
    'high-last',
    'high-middle',
    'resumed-last',
    'resumed-middle',
  ].map((order) => `compact-usage-overflow:${order}`),
])('keeps both review turns under one run across compaction (%s)', async (mode) => {
  const verifyMerge = mode.endsWith(':verify-merge');
  const f = await fixture(
    verifyMerge
      ? { state: 'needs_input' }
      : mode.includes('overflow:resumed-')
        ? { reviewerThreadId: 'codex:thread-fixture' }
        : {},
  );
  const agent = registry(f.store, runtime(mode));
  const worker = new Worker(f.engine, new Workspaces('/tmp'), agent, agent, healthy, 0);
  try {
    if (verifyMerge) {
      f.store.cancelJobs(f.task.id);
      const ref = prRef(f.task);
      const pr = await f.provider.getPR(ref);
      f.store.setSetting('demo-pr:' + ref.number, {
        ...pr,
        state: 'merged',
        mergeCommit: 'c'.repeat(40),
      });
      await f.engine.action(f.task.id, 'verify-merge');
    }
    await worker.tick();
    const job = f.store.jobs(f.task.id)[0];
    expect(job.kind).toBe(verifyMerge ? 'verify_merge' : 'review');
    await vi.waitFor(() => expect(f.store.jobs(f.task.id)[0].status).toBe('completed'));
    const continuation =
      [
        'compact-usage-window-reset',
        'compact-usage-window-reset-old-replay',
        'compact-usage-window-no-baseline-late-more',
      ].includes(mode) ||
      mode.startsWith('compact-usage-window-chain:') ||
      mode.startsWith('compact-usage-window-handoff:')
        ? {
            input_tokens: 200,
            cached_input_tokens: 50,
            output_tokens: 60,
            total_tokens: 262,
            coverage: mode.endsWith('-late-more') ? 'partial' : 'complete',
          }
        : {
            ...measured,
            coverage: mode.startsWith('compact-usage-window-no-baseline') ? 'partial' : 'complete',
          };
    expect(f.store.db.prepare(query).all(job.id)).toEqual([
      expect.objectContaining({
        turn_id: 'turn-after-compact',
        ...(windowEvidenceMeasurement(mode) ??
          (mode.includes(':zero-proof:')
            ? zeroWindowMeasurement(mode)
            : mode.includes('shared-window-point') || mode.includes(':direct-shared:')
              ? partialWindowMeasurement(mode)
              : mode.includes('reversed-window')
                ? measurement(3, 'complete')
                : mode === 'compact-usage-only-first'
                  ? unknown
                  : continuation)),
      }),
      expect.objectContaining({
        turn_id: 'turn-fixture',
        ...(mode === 'compact-usage-only-second'
          ? unknown
          : mode.startsWith('compact-usage-overflow:')
            ? measurement(
                mode.includes(':high-')
                  ? 102
                  : mode.includes(':chain-')
                    ? 3
                    : mode.includes(':resumed-')
                      ? 1
                      : 2,
              )
            : { ...measured, coverage: 'partial' }),
      }),
    ]);
  } finally {
    await worker.stop();
    f.store.close();
  }
});

function partialWindowMeasurement(mode: string) {
  if (mode.includes(':direct-shared:')) return measurement(2);
  if (!mode.endsWith(':first-point') && !mode.endsWith(':late-point'))
    return { ...measured, coverage: 'partial' };
  return {
    input_tokens: 200,
    cached_input_tokens: 50,
    output_tokens: 60,
    total_tokens: 262,
    coverage: 'partial',
  };
}

function measurement(calls: number, coverage = 'partial') {
  return {
    input_tokens: 100 * calls,
    cached_input_tokens: 25 * calls,
    output_tokens: 30 * calls,
    total_tokens: 131 * calls,
    coverage,
  };
}

function windowEvidenceMeasurement(mode: string) {
  if (mode.includes('boundary-variants:'))
    return mode.endsWith(':own-zero') ? measurement(0, 'complete') : unknown;
  if (mode.includes(':self-reset-'))
    return measurement(mode.includes(':self-reset-own-fork-') ? 5 : 4);
  if (mode.includes(':legacy-owner-')) return measurement(3, 'complete');
  if (mode.includes(':copy-origin:gap-') && !mode.includes(':gap-bridged:'))
    return {
      ...measurement(1),
      input_tokens: 140,
      cached_input_tokens: 35,
      output_tokens: 42,
      total_tokens: 183,
    };
  if (mode.includes(':copy-origin:') && /:short-(before|between|after):/.test(mode))
    return {
      ...measurement(2),
      input_tokens: 240,
      cached_input_tokens: 60,
      output_tokens: 72,
      total_tokens: 314,
    };
  if (mode.includes(':copy-origin:interior-')) return measurement(4);
  if (mode.includes(':incomparable-')) {
    if (mode.includes(':no-tail:')) return measurement(2);
    if (mode.includes(':exact-first:')) return measurement(4);
    return {
      ...measurement(2),
      input_tokens: 340,
      cached_input_tokens: mode.includes(':exact-second:') ? 110 : 100,
      output_tokens: mode.includes(':exact-second:') ? 126 : 120,
      total_tokens: 479,
    };
  }
  if (mode.includes(':copy-origin:')) return measurement(mode.includes(':detached:') ? 1 : 2);
  if (mode.endsWith(':tie-raised')) return { ...measurement(4), total_tokens: 525 };
  if (mode.includes('terminal-path:gap-end:'))
    return measurement(
      mode.includes(':legacy-shortcut-') ||
        mode.includes(':owner-') ||
        mode.includes(':merge-gap-') ||
        mode.includes(':replay-new-before-')
        ? 4
        : 3,
      mode.endsWith(':branch-early') ||
        mode.endsWith(':fork-gap-before') ||
        mode.endsWith(':merge-gap-before') ||
        mode.endsWith(':merge-gap-linked-before')
        ? 'partial'
        : 'complete',
    );
  if (mode.includes(':outer:'))
    return mode.includes(':outer:span')
      ? measurement(4, mode.includes(':cancel-') ? 'partial' : 'complete')
      : measurement(mode.endsWith('-extend') ? 6 : 5);
  if (mode.includes(':isolated:own-zero:')) return measurement(mode.includes(':positive-') ? 2 : 0);
  if (mode.includes(':five-exact-'))
    return {
      ...measurement(4),
      input_tokens: 404,
      cached_input_tokens: 101,
      output_tokens: 121,
      total_tokens: 529,
    };
  if (mode.includes(':partial-padding')) {
    const outside = Number(mode.includes(':five-two-outside'));
    return {
      ...measurement(4),
      input_tokens: 439 + 4 * outside,
      cached_input_tokens: 109 + outside,
      output_tokens: 131 + outside,
      total_tokens: 575 + 5 * outside,
    };
  }
  if (mode.includes(':five-outside') || mode.includes(':five-two-outside'))
    return {
      ...measurement(4),
      input_tokens: 444,
      cached_input_tokens: 111,
      output_tokens: 133,
      total_tokens: 581,
    };
  if (mode.includes(':nested:pad-last:extra-'))
    return {
      ...measurement(4),
      input_tokens: 440,
      cached_input_tokens: 110,
      output_tokens: 132,
      total_tokens: 576,
    };
  if (mode.includes(':isolated:bridge:') && mode.endsWith('two-calls')) return measurement(2);
  if (mode.includes(':nested:span')) return measurement(3);
  if (mode.includes(':isolated:bridge:')) return measurement(1);
  if (mode.includes(':prefix-positive'))
    return {
      ...measurement(1),
      input_tokens: 140,
      cached_input_tokens: 35,
      output_tokens: 42,
      total_tokens: 183,
    };
  if (mode.includes('terminal-path:work-order:late-edge:'))
    return measurement(3, mode.endsWith(':control') ? 'complete' : 'partial');
  if (mode.includes(':both-seen:'))
    return mode.endsWith(':bridged') ? measurement(3, 'complete') : measurement(1);
  if (mode.includes('disjoint-breakdown:')) return measurement(4);
  if (mode.includes('interleaved-intervals:')) {
    return mode.endsWith(':control')
      ? { ...measurement(4), total_tokens: 541 }
      : {
          ...measurement(4),
          input_tokens: 405,
          cached_input_tokens: 101,
          output_tokens: 122,
          total_tokens: 548,
        };
  }
  if (mode.includes('stored-copies:')) return unknown;
  if (mode.includes(':unlinked-start:'))
    return mode.endsWith(':linked') ? measurement(2, 'complete') : measurement(1);
  if (mode.includes('terminal-path:work-order:'))
    return measurement(3, mode.endsWith(':fork') ? 'partial' : 'complete');
  if (mode.includes(':terminal-path:') && mode.endsWith(':fourth')) return measurement(4);
  if (mode.includes('seen-call:'))
    return measurement(
      mode.endsWith(':echo') ? 1 : 2,
      mode.includes(':cancel-') ? 'partial' : 'complete',
    );
  if (mode.includes('predecessor-window:stored:')) return measurement(4, 'complete');
  if (mode.includes('predecessor-window:rejoin:'))
    return mode.endsWith(':extend') ? measurement(1) : measurement(2, 'complete');
  if (mode.includes(':repeat-point:')) return measurement(1);
  if (mode.includes('predecessor-window:')) return measurement(3, 'complete');
  if (mode.includes('terminal-path:saved:'))
    return mode.endsWith(':fork') ? measurement(1) : measurement(2, 'complete');
  if (mode.includes(':terminal-path:'))
    return measurement(mode.endsWith(':extend') ? 5 : mode.includes(':rejoin:') ? 4 : 3);
  if (mode.includes('history-copy:'))
    return mode.includes(':cancel-') ? measurement(1) : measurement(1, 'complete');
  if (mode.includes(':live-copies:')) {
    if (mode.endsWith(':own')) return measurement(1);
    if (mode.endsWith(':zero')) return measurement(0);
    return unknown;
  }
  if (mode.includes(':refined-boundary:')) {
    if (mode.endsWith(':copies')) return unknown;
    if (mode.endsWith(':zero')) return measurement(0);
    return measurement(1, mode.endsWith('-marker') ? 'partial' : 'complete');
  }
  if (mode.includes(':refine-reset:'))
    return mode.includes(':repeat:') || mode.includes(':saved-repeat:')
      ? measurement(2, 'complete')
      : measurement(1);
  if (mode.includes(':old-window-tail:'))
    return measurement(
      mode.includes(':unproven-reset:') ? 1 : mode.includes(':exact-boundary:') ? 2 : 3,
    );
  if (mode.includes(':split-window:')) return measurement(mode.endsWith(':extra') ? 3 : 2);
  if (mode.includes(':direct-after-marker:'))
    return measurement(mode.endsWith(':pair') || mode.includes(':bridge:') ? 2 : 5);
  if (mode.includes(':boundary-reclassify:')) return measurement(2);
  if (mode.includes(':window-gap:')) return measurement(mode.endsWith(':middle') ? 1 : 3);
  if (mode.includes(':positive:')) {
    if (mode.endsWith(':only-replay')) return unknown;
    return measurement(mode.endsWith(':growth') ? 2 : 1);
  }
  if (mode.startsWith('known-zero:')) {
    if (mode.includes(':echo')) return unknown;
    return measurement(0, mode.endsWith(':marker') ? 'partial' : 'complete');
  }
}

function zeroWindowMeasurement(mode: string) {
  if (mode.endsWith(':early')) return partialWindowMeasurement(':first-point');
  if (mode.endsWith('transition'))
    return {
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      coverage: 'partial',
    };
  return unknown;
}

it.each([
  'before',
  'late',
  'legacy:late',
  'crash-before:late',
  'crash-after:late',
  'crash-before:reverse',
  'crash-after:reverse',
  'reversed-window:between',
  'reversed-window:after',
  ...['matching-last', 'zero-last', 'missing-last'].map(
    (last) => `crash-before:equal-total:${last}`,
  ),
  ...['control', 'first-point', 'late-point'].map(
    (order) => `crash-before:shared-window-point:${order}`,
  ),
  ...['control', 'early', 'late-copy', 'transition', 'echo'].map(
    (order) => `crash-before:zero-proof:${order}`,
  ),
  'crash-before:forward-boundary:control',
  'crash-before:forward-boundary:replay',
  ...['high-control', 'high-replay', 'high-linked', 'high-zero'].map(
    (order) => `crash-before:forward-boundary:${order}`,
  ),
  ...['terminal', 'marker-first'].map(
    (order) => `crash-before:zero-proof:${order}:ordered-transition`,
  ),
  'crash-before:zero-proof:reverse-transition',
  ...['middle', 'last'].flatMap((order) => [
    `crash-before:boundary-reclassify:${order}`,
    `crash-before:window-gap:${order}`,
  ]),
  ...['zero', 'missing'].flatMap((last) =>
    ['forward', 'reverse'].map((order) => `known-zero:${last}:${order}`),
  ),
  'known-zero:zero:echo',
  'known-zero:zero:echo:marker',
  'known-zero:zero:forward:marker',
  ...['control', 'replay', 'growth'].map((order) => `known-zero:positive:${order}`),
  ...['control', 'replay', 'only-replay'].map(
    (order) => `known-zero:positive:marker-first:${order}`,
  ),
  ...['first', 'middle'].map((order) => `crash-before:old-window-tail:unproven-reset:${order}`),
  ...['before', 'request', 'after'].flatMap((delivery) =>
    ['control', 'echo'].map((order) => `known-zero:refine-reset:double:${delivery}:${order}`),
  ),
  ...['first', 'last'].map((order) => `known-zero:refine-reset:saved-repeat:${order}`),
  ...['own', 'echo', 'before-marker', 'after-marker', 'zero', 'copies'].map(
    (order) => `known-zero:refine-reset:double:before:refined-boundary:${order}`,
  ),
  ...['control', 'with-old', 'late-old', 'after-start'].map(
    (order) => `predecessor-window:${order}`,
  ),
  ...['chain', 'fork'].map((order) => `crash-before:terminal-path:${order}`),
  ...['chain', 'fork'].map((order) => `crash-before:terminal-path:late:${order}`),
  ...['chain', 'fork'].map((order) => `terminal-path:saved:${order}`),
  ...['control', 'early', 'late', 'live', 'cancel-late'].map(
    (order) => `known-zero:history-copy:inferred:${order}`,
  ),
  ...['control', 'copies', 'live', 'marker'].map((order) => `stored-copies:${order}`),
  ...['marker', 'plain', 'cancel-marker'].map((order) => `stored-copies:zero:${order}`),
  ...['saved', 'replay'].flatMap((source) =>
    ['linked', 'detached'].map(
      (order) =>
        `${source === 'saved' ? '' : 'crash-before:'}predecessor-window:unlinked-start:${source}:${order}`,
    ),
  ),
  ...[
    'control',
    'repeat',
    'linked',
    'detached',
    'branch-early',
    'branch-late',
    'branch-chain',
    'old-tail',
    'tail-control',
    'merge-gap-before',
    'merge-gap-after',
    'merge-gap-control',
    'merge-gap-linked-before',
    'merge-gap-linked-after',
    'merge-gap-linked-control',
    ...['fork', 'chain'].flatMap((kind) =>
      ['current', 'legacy'].map((format) => `upgrade-seen-${kind}-${format}`),
    ),
    ...['end', 'new'].flatMap((kind) =>
      ['resume', 'during'].map((when) => `replay-${kind}-legacy-${when}`),
    ),
    'replay-old-before-resume',
    'replay-new-before-resume',
    'replay-variant-before:copy-first',
    'replay-variant-before:copy-last',
    'replay-variant-before:only-new',
    'self-reset-control',
    ...['a', 'b', 'control'].flatMap((owner) =>
      ['early', 'late'].map((order) => `self-reset-lower-${owner}-${order}`),
    ),
    ...['resume', 'during'].flatMap((time) => [
      `legacy-first-fork-legacy-${time}`,
      `legacy-first-chain-legacy-${time}`,
      `legacy-first-fork-oldest-legacy-${time}`,
      `legacy-return-a-legacy-${time}`,
      `legacy-return-b-legacy-${time}`,
    ]),
    'legacy-return-a-current-resume',
    ...['resume', 'during'].flatMap((when) => [
      `legacy-shortcut-fork-legacy-${when}`,
      `legacy-shortcut-fork-oldest-legacy-${when}`,
      `legacy-shortcut-fork-partial-legacy-${when}`,
      `legacy-shortcut-fork-partial-oldest-legacy-${when}`,
      `legacy-zero-end-fork-legacy-${when}`,
      `legacy-zero-end-fork-oldest-legacy-${when}`,
    ]),
    'legacy-shortcut-fork-current-resume',
    'legacy-shortcut-fork-partial-current-resume',
    'legacy-shortcut-chain-partial-legacy-resume',
    'legacy-shortcut-fork-plain-legacy-resume',
    'legacy-shortcut-chain-legacy-resume',
    'legacy-zero-end-chain-legacy-resume',
    'self-reset-historical-early',
    'self-reset-historical-late',
    'self-reset-own-fork-early',
    'self-reset-own-fork-late',
    'legacy-owner-a-legacy-control',
    'legacy-owner-a-legacy-resume',
    'legacy-owner-a-legacy-during',
    'legacy-owner-a-current-resume',
    'legacy-owner-b-legacy-resume',
    'legacy-owner-b-legacy-during',
    'self-reset-end-resume',
    'self-reset-end-during',
    'self-reset-new-resume',
    'self-reset-new-during',
    'successor-fork-current',
    'successor-fork-legacy',
    'successor-chain-current',
    'successor-chain-legacy',
    'upgrade-ancient-fork-legacy',
    'upgrade-ancient-chain-legacy',
    'upgrade-fork-current',
    'upgrade-fork-legacy',
    'upgrade-chain-current',
    'upgrade-chain-legacy',
    'replay-control',
    ...['end', 'old', 'new'].flatMap((kind) =>
      ['resume', 'during'].map((order) => `replay-${kind}-${order}`),
    ),
    'fork-gap-before',
    'fork-gap-after',
    'fork-gap-control',
    'owner-old',
    'owner-control',
  ].map((order) => `terminal-path:gap-end:${order}`),
  ...['control', 'before', 'after'].map((order) => `terminal-path:work-order:late-edge:${order}`),
  ...['forward', 'reverse', 'cancel-reverse', 'bridged'].map(
    (order) => `seen-call:both-seen:${order}`,
  ),
  ...[
    'call:order-first',
    'call:order-last',
    'call:order-repeat',
    'call:order-extend',
    'call:cancel-order-extend',
    'call:order-first-extend',
    'call:cancel-order-first-extend',
    'call:cancel-order-first',
    'call:cancel-order-last',
    'span:order-first',
  ].map((order) => `seen-call:both-seen:outer:${order}`),
  ...['zero', 'positive'].flatMap((kind) =>
    ['first', 'last'].flatMap((order) =>
      ['', 'cancel-'].map((cancel) => `seen-call:both-seen:prefix-${kind}:${cancel}order-${order}`),
    ),
  ),
  ...[
    'plain',
    'cancel-marker',
    'cancel-marker-late',
    'bridge:cancel-echo',
    'bridge:cancel-new-edge',
    'bridge:cancel-two-calls',
    'bridge:two-calls',
    'bridge:copy-first',
    'own-zero:cancel-marker',
    'own-zero:cancel-marker-late',
    'own-zero:reverse-zero:cancel-marker',
    'own-zero:reverse-zero:cancel-marker-late',
    ...['detached', 'direct', 'own-bridge'].flatMap((kind) =>
      ['marker', 'marker-late'].map(
        (marker) => `copy-origin:${kind}:positive-first:cancel-${marker}`,
      ),
    ),
    'copy-origin:detached:positive-last:cancel-marker-late',
    ...['cumulative', 'exact'].flatMap((kind) =>
      ['before', 'between', 'after'].map(
        (order) => `copy-origin:extend-${kind}:positive-first:short-${order}:cancel-marker`,
      ),
    ),
    'copy-origin:extend-short-detached:positive-first:cancel-marker',
    'copy-origin:extend-short-bridged:positive-first:cancel-marker',
    ...interiorOrders.map((order) => `copy-origin:interior-${order}:positive-first:cancel-marker`),
    ...incomparableOrders.map((order) => `copy-origin:${order}:cancel-marker`),
    ...['extend-cumulative', 'extend-exact'].flatMap((kind) =>
      ['marker', 'marker-late'].map(
        (marker) => `copy-origin:${kind}:positive-first:cancel-${marker}`,
      ),
    ),
    ...['gap-control', 'gap-echo-first', 'gap-echo-last', 'gap-bridged'].map(
      (kind) => `copy-origin:${kind}:positive-first:cancel-marker`,
    ),
    ...['012', '021', '102', '120', '201', '210'].map(
      (order) => `own-zero:positive-${order}:cancel-marker-late`,
    ),
  ].map((order) => `stored-copies:isolated:${order}`),
  'stored-copies:zero:marker:legacy',
  'stored-copies:missing-last:cancel-marker',
  ...['forward', 'reverse', 'zero-only', 'cancel-forward', 'own-zero', 'missing-last'].map(
    (order) => `boundary-variants:${order}`,
  ),
  ...['forward', 'reverse'].flatMap((delivery) =>
    ['chain', 'fork'].map((order) => `terminal-path:work-order:${delivery}:${order}`),
  ),
  'crash-before:terminal-path:rejoin:fourth',
  'crash-before:terminal-path:fourth',
  ...['control', 'new', 'echo', 'cancel-new', 'reverse', 'cancel-reverse'].map(
    (order) => `seen-call:${order}`,
  ),
  ...['control', 'repeat'].map((order) => `predecessor-window:stored:${order}`),
  ...['before', 'after'].map((order) => `crash-before:predecessor-window:marker-only:${order}`),
  ...['control', 'extend'].map((order) => `crash-before:predecessor-window:rejoin:${order}`),
  ...['control', 'extend'].map((order) => `crash-before:terminal-path:rejoin:next:${order}`),
  ...['forward', 'reverse'].map((order) => `crash-before:terminal-path:rejoin:${order}`),
  ...['control', 'early', 'late', 'live', 'cancel-control', 'cancel-late'].map(
    (order) => `known-zero:history-copy:${order}`,
  ),
  ...['marker', 'plain', 'own', 'zero'].map((order) => `crash-before:live-copies:${order}`),
  ...['shared-total', 'exact-boundary'].flatMap((kind) =>
    ['early', 'late'].map((order) => `crash-before:old-window-tail:${kind}:${order}`),
  ),
  ...['early', 'late'].map((order) => `crash-before:old-window-tail:inside-call:${order}`),
  ...['before', 'after'].flatMap((delivery) =>
    ['first', 'last'].map((order) => `known-zero:refine-reset:${delivery}:${order}`),
  ),
  ...['early', 'late'].map(
    (order) => `crash-before:old-window-tail:incompatible-breakdown:${order}`,
  ),
  ...['early', 'late'].map((order) => `crash-before:old-window-tail:cross-origin:${order}`),
  ...['early', 'late'].map((order) => `crash-before:old-window-tail:gap:${order}`),
  ...['early', 'late'].map((order) => `crash-before:old-window-tail:${order}`),
  ...['pair', 'extra'].map((order) => `crash-before:split-window:${order}`),
  ...['pair', 'maximum'].map((order) => `crash-before:direct-shared:${order}`),
])('retains the window chain after reopening SQLite (%s)', async (mode) => {
  const dir = mkdtempSync(join(tmpdir(), 'daddyloop-usage-chain-'));
  const path = join(dir, 'daddyloop.sqlite');
  try {
    const f = await fixture({ reviewerThreadId: 'codex:thread-fixture' }, new Store(path));
    const a = registry(f.store, runtime('window-checkpoint-a:' + mode, f.store));
    const first = new Worker(f.engine, new Workspaces('/tmp'), a, a, healthy, 0);
    if (mode.startsWith('crash-')) {
      const save = f.store.setSetting.bind(f.store);
      vi.spyOn(f.store, 'setSetting').mockImplementation((key, value) => {
        if (key !== 'codex.reviewUsage:thread-fixture' || !value) return save(key, value);
        if (mode.startsWith('crash-after')) save(key, value);
        throw new Error('Interrupted while saving Codex usage');
      });
    }
    try {
      await first.tick();
      const status = mode.startsWith('crash-') ? 'failed' : 'completed';
      await vi.waitFor(() => expect(f.store.jobs(f.task.id)[0].status).toBe(status));
      if (mode.startsWith('crash-')) {
        expect(f.store.jobs(f.task.id)[0].error).toContain('Interrupted while saving Codex usage');
      }
      if (mode.endsWith(':marker:legacy')) {
        const key = 'codex.reviewUsage:thread-fixture';
        const checkpoint = f.store.setting<{ turnId: string; baseline: Record<string, unknown> }>(
          key,
        )!;
        const { pointReports: _unused, ...baseline } = checkpoint.baseline;
        f.store.setSetting(key, { turnId: checkpoint.turnId, baseline });
      }
      if (mode.startsWith('legacy:')) {
        const key = 'codex.reviewUsage:thread-fixture';
        const checkpoint = f.store.setting<{ turnId: string; baseline: Record<string, unknown> }>(
          key,
        )!;
        const { latest, first, reset } = checkpoint.baseline;
        f.store.setSetting(key, {
          turnId: checkpoint.turnId,
          baseline: { latest, first, reset },
        });
      }
    } finally {
      await first.stop();
      f.store.close();
    }
    const store = new Store(path);
    const engine = new Engine(store, () => new DemoProvider(store));
    const b = registry(store, runtime('window-checkpoint-b:' + mode, store));
    const second = new Worker(engine, new Workspaces('/tmp'), b, b, healthy, 0);
    let successorThread: string | undefined;
    try {
      if (mode.startsWith('crash-'))
        expect(store.db.prepare(query).get(store.jobs(f.task.id)[0].id)).toMatchObject({
          input_tokens: 200,
          cached_input_tokens: 50,
          output_tokens: 60,
          total_tokens: 262,
          coverage: 'partial',
        });
      const task = await engine.create({
        ...f.task,
        ref: { ...f.task.ref, number: 2, url: 'https://demo.local/pull/2' },
      });
      store.saveTask({ ...task, reviewerThreadId: store.getTask(f.task.id).reviewerThreadId });
      await second.tick();
      if (mode.includes(':cancel-')) {
        const { id } = store.jobs(task.id)[0];
        await vi.waitFor(() =>
          expect(store.events(task.id).some((event) => event.type === 'runtime.text')).toBe(true),
        );
        if (mode.includes(':prefix-') || mode.includes(':isolated:') || mode.includes(':outer:')) {
          expect.soft(store.db.prepare(query).get(id)).toMatchObject({
            turn_id: 'turn-second',
            status: 'running',
            ...windowEvidenceMeasurement(mode),
          });
        }
        await engine.interruptTask(task.id, 'Review interrupted', 'test.interrupted');
        await second.stop();
        const copyPath = join(dir, 'copy.sqlite');
        await backup(store.db, copyPath);
        const copy = new DatabaseSync(copyPath, { readOnly: true });
        try {
          expect(copy.prepare(query).get(id)).toMatchObject({
            turn_id: 'turn-second',
            status: 'cancelled',
            ...(windowEvidenceMeasurement(mode) ?? measurement(1)),
          });
        } finally {
          copy.close();
        }
      } else await vi.waitFor(() => expect(store.jobs(task.id)[0].status).toBe('completed'));
      expect.soft(store.db.prepare(query).get(store.jobs(task.id)[0].id)).toMatchObject({
        turn_id: 'turn-second',
        ...(windowEvidenceMeasurement(mode) ??
          (mode.endsWith('high-control') || mode.endsWith('high-linked')
            ? measurement(3)
            : mode.includes(':zero-proof:')
              ? zeroWindowMeasurement(mode)
              : mode.startsWith('legacy:') ||
                  (mode.startsWith('crash-before') && !mode.includes(':equal-total:'))
                ? partialWindowMeasurement(mode)
                : measurement(mode.startsWith('reversed-window') ? 3 : 2, 'complete'))),
      });
      if (
        mode.includes(':forward-boundary:') ||
        mode.includes(':boundary-reclassify:') ||
        mode.includes(':old-window-tail:') ||
        (mode.includes('terminal-path:') && !mode.includes(':saved:')) ||
        mode.endsWith(':window-gap:middle') ||
        (mode.includes(':zero-proof:') && mode.endsWith('transition'))
      ) {
        successorThread = store.getTask(task.id).reviewerThreadId;
        expect(successorThread).toBe('codex:thread-fixture');
      }
    } finally {
      await second.stop();
      store.close();
    }
    if (successorThread) await verifySuccessorUsage(path, successorThread, f.task, mode);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function verifySuccessorUsage(
  path: string,
  thread: string | undefined,
  previous: Awaited<ReturnType<typeof fixture>>['task'],
  mode: string,
) {
  const store = new Store(path);
  const engine = new Engine(store, () => new DemoProvider(store));
  const unprovenReset = mode.includes(':unproven-reset:');
  const ambiguous =
    mode.endsWith('high-replay') ||
    mode.endsWith(':window-gap:middle') ||
    unprovenReset ||
    mode.endsWith(':branch-early') ||
    mode.endsWith(':fork-gap-before') ||
    mode.endsWith(':merge-gap-before') ||
    mode.endsWith(':merge-gap-linked-before') ||
    mode.includes(':replay-variant-') ||
    mode.includes(':self-reset-own-fork-') ||
    mode.includes(':self-reset-lower-b-') ||
    (mode.includes('terminal-path:') && (mode.endsWith(':fork') || mode.endsWith(':extend'))) ||
    (mode.includes(':late-edge:') && !mode.endsWith(':control'));
  const suffix =
    mode.includes('terminal-path:work-order:') || mode.endsWith(':fourth')
      ? ':rejoined'
      : mode.includes(':rejoin:next:')
        ? ':rejoin-next'
        : mode.includes(':rejoin:')
          ? ':rejoined'
          : unprovenReset
            ? ':unproven-reset'
            : mode.includes(':boundary-reclassify:') || mode.includes(':old-window-tail:')
              ? ':zero'
              : mode.includes('high-') || mode.includes(':window-gap:')
                ? ':high'
                : mode.includes(':zero-proof:')
                  ? ':zero'
                  : '';
  const gap = mode.includes(':gap-end:');
  const oldTail =
    mode.endsWith(':old-tail') ||
    mode.endsWith(':tail-control') ||
    mode.includes(':owner-') ||
    mode.includes(':merge-gap-') ||
    mode.includes(':legacy-shortcut-');
  const expectedCalls = gap
    ? mode.endsWith(':linked') ||
      oldTail ||
      mode.includes(':replay-new') ||
      mode.includes(':self-reset-new') ||
      mode.includes(':successor-')
      ? 2
      : 3
    : suffix === ':rejoin-next'
      ? 3
      : 2;
  const agent = registry(
    store,
    runtime('window-checkpoint-c' + (gap ? ':gap-end:' + mode.split(':').at(-1) : suffix), store),
  );
  const worker = new Worker(engine, new Workspaces('/tmp'), agent, agent, healthy, 0);
  try {
    const key = 'codex.reviewUsage:thread-fixture';
    const saved = store.setting<{ turnId: string; baseline: Record<string, unknown> }>(key);
    if (mode.endsWith('-legacy') || mode.includes('-legacy-')) {
      if (
        mode.includes(':upgrade-seen-') ||
        mode.includes(':upgrade-ancient-') ||
        mode.includes(':legacy-owner-') ||
        mode.includes(':legacy-first-') ||
        mode.includes(':legacy-shortcut-') ||
        mode.includes(':legacy-zero-end-') ||
        mode.includes(':legacy-return-') ||
        mode.includes(':successor-') ||
        mode.includes(':replay-')
      ) {
        // Serialized by trackUsage from 495169bb and 31e8f49, before turnEvidence existed.
        const records = JSON.parse(
          readFileSync(
            new URL('./fixtures/usage-checkpoint-495169bb.json', import.meta.url),
            'utf8',
          ),
        );
        const history =
          mode.includes(':legacy-shortcut-') || mode.includes(':legacy-zero-end-')
            ? `${mode.includes(':legacy-zero-end-') ? 'zero' : mode.includes('-plain-') ? 'plain' : 'shortcut'}-${mode.includes('-oldest-') ? '31e8f49' : '495169bb'}`
            : mode.includes(':legacy-first-')
              ? mode.includes('-oldest-')
                ? 'ancient'
                : 'gap'
              : mode.includes(':legacy-return-a')
                ? 'ancient-return-a'
                : mode.includes(':legacy-return-b')
                  ? 'ancient-owner-b'
                  : mode.includes(':legacy-owner-a')
                    ? 'ancient-owner-a'
                    : mode.includes(':legacy-owner-b')
                      ? 'ancient-owner-b'
                      : mode.includes(':upgrade-ancient-')
                        ? 'ancient'
                        : mode.includes(':successor-')
                          ? 'gap'
                          : mode.includes(':upgrade-seen-')
                            ? 'seen'
                            : mode.includes(':replay-new')
                              ? 'new'
                              : 'echo';
        store.setSetting(key, records[history]);
      } else {
        const { turnEvidence: _omitted, ...baseline } = saved!.baseline;
        store.setSetting(key, { turnId: saved!.turnId, baseline });
      }
    }
    const task = await engine.create({
      ...previous,
      ref: { ...previous.ref, number: 3, url: 'https://demo.local/pull/3' },
    });
    store.saveTask({ ...task, reviewerThreadId: thread });
    await worker.tick();
    await vi.waitFor(() => expect(store.jobs(task.id)[0].status).toBe('completed'));
    expect(store.db.prepare(query).get(store.jobs(task.id)[0].id)).toMatchObject({
      ...(ambiguous ||
      mode.endsWith(':detached') ||
      mode.endsWith(':branch-late') ||
      mode.endsWith(':fork-gap-after') ||
      mode.endsWith(':merge-gap-after') ||
      mode.endsWith(':merge-gap-linked-after') ||
      mode.includes(':upgrade-fork') ||
      mode.includes(':upgrade-seen-fork') ||
      mode.includes(':upgrade-ancient-fork') ||
      mode.includes(':legacy-owner-b') ||
      mode.includes(':legacy-first-fork-') ||
      mode.includes(':legacy-shortcut-fork-') ||
      mode.includes(':legacy-zero-end-fork-') ||
      mode.includes(':legacy-return-b-')
        ? measurement(1)
        : measurement(expectedCalls, mode.includes(':successor-fork-') ? 'partial' : 'complete')),
      turn_id: 'turn-third',
    });
    if (ambiguous) expect(saved).toBeFalsy();
    else
      expect(saved).toMatchObject({
        turnId: 'turn-second',
        baseline: {
          latest: {
            total: {
              totalTokens:
                oldTail || mode.includes(':replay-new-before-')
                  ? 8978
                  : gap || suffix === ':rejoined' || suffix === ':rejoin-next'
                    ? 8847
                    : suffix === ':high'
                      ? 8978
                      : suffix === ':zero'
                        ? 8585
                        : 8716,
            },
          },
        },
      });
  } finally {
    await worker.stop();
    store.close();
  }
  if (mode.endsWith(':fourth')) {
    const reopened = new Store(path);
    const nextEngine = new Engine(reopened, () => new DemoProvider(reopened));
    const nextAgent = registry(reopened, runtime('window-checkpoint-d', reopened));
    const nextWorker = new Worker(
      nextEngine,
      new Workspaces('/tmp'),
      nextAgent,
      nextAgent,
      healthy,
      0,
    );
    try {
      const task = await nextEngine.create({
        ...previous,
        ref: { ...previous.ref, number: 4, url: 'https://demo.local/pull/4' },
      });
      reopened.saveTask({ ...task, reviewerThreadId: thread });
      await nextWorker.tick();
      await vi.waitFor(() => expect(reopened.jobs(task.id)[0].status).toBe('completed'));
      expect(reopened.db.prepare(query).get(reopened.jobs(task.id)[0].id)).toMatchObject({
        turn_id: 'turn-fourth',
        ...measurement(2, 'complete'),
      });
    } finally {
      await nextWorker.stop();
      reopened.close();
    }
  }
}

it.each(['forward', 'reverse', ...windowOrders.map((order) => `chain:${order}`)])(
  'reports the same spend for a resumed window (%s)',
  async (mode) => {
    const f = await fixture({ reviewerThreadId: 'codex:thread-fixture' });
    const agent = registry(f.store, runtime('window-resume-' + mode));
    const worker = new Worker(f.engine, new Workspaces('/tmp'), agent, agent, healthy, 0);
    try {
      await worker.tick();
      const job = f.store.jobs(f.task.id)[0];
      await vi.waitFor(() => expect(f.store.jobs(f.task.id)[0].status).toBe('completed'));
      expect(f.store.db.prepare(query).get(job.id)).toMatchObject({
        turn_id: 'turn-second',
        coverage: 'complete',
        input_tokens: 200,
        cached_input_tokens: 50,
        output_tokens: 60,
        total_tokens: 262,
      });
    } finally {
      await worker.stop();
      f.store.close();
    }
  },
);

it.each(['confirmed', 'finished', 'rejected'])(
  'persists early usage only with an accepted turn (%s)',
  async (mode) => {
    const dir = mkdtempSync(join(tmpdir(), 'daddyloop-early-usage-'));
    const path = join(dir, 'daddyloop.sqlite');
    const f = await fixture({}, new Store(path));
    const event = f.store.event.bind(f.store);
    const interrupted = vi.spyOn(f.store, 'event').mockImplementation((id, type, data, runId) => {
      if (type === 'session.attached' && (data as { turnId?: string }).turnId) {
        expect(f.store.jobs(id)[0].turnId).toBe('turn-fixture');
        throw new Error('Interrupted before writing session.attached');
      }
      return event(id, type, data, runId);
    });
    const agent = registry(f.store, runtime('early-usage-' + mode));
    const worker = new Worker(f.engine, new Workspaces('/tmp'), agent, agent, healthy, 0);
    try {
      await worker.tick();
      const job = f.store.jobs(f.task.id)[0];
      await vi.waitFor(() => expect(f.store.jobs(f.task.id)[0].status).toBe('failed'));
      expect(f.store.jobs(f.task.id)[0].error).toContain(
        mode === 'rejected'
          ? 'Fixture rejected turn/start'
          : 'Interrupted before writing session.attached',
      );
      const reopened = new DatabaseSync(path, { readOnly: true });
      try {
        expect(reopened.prepare(query).get(job.id)).toMatchObject(
          mode !== 'rejected'
            ? {
                turn_id: 'turn-fixture',
                input_tokens: 200,
                cached_input_tokens: 50,
                output_tokens: 60,
                total_tokens: 262,
                coverage: mode === 'finished' ? 'complete' : 'partial',
              }
            : { ...unknown, turn_id: null },
        );
      } finally {
        reopened.close();
      }
    } finally {
      interrupted.mockRestore();
      await worker.stop();
      f.store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it('preserves measured rows when opening a schema 7 database with a measured-only usage table', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daddyloop-measured-only-'));
  const path = join(dir, 'daddyloop.sqlite');
  try {
    const legacy = new Store(path);
    const f = await fixture({}, legacy);
    let id: string;
    try {
      await f.engine.review(f.task.id);
      id = legacy.claim()!.id;
      legacy.db.exec(`
        DROP TABLE run_turn_usage;
        CREATE TABLE run_turn_usage (
          run_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
          thread_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          input_tokens INTEGER NOT NULL,
          cached_input_tokens INTEGER NOT NULL,
          output_tokens INTEGER NOT NULL,
          total_tokens INTEGER NOT NULL,
          coverage TEXT NOT NULL CHECK(coverage IN ('partial','complete')),
          PRIMARY KEY(run_id,thread_id,turn_id)
        );
      `);
      legacy.db
        .prepare('INSERT INTO run_turn_usage VALUES(?,?,?,?,?,?,?,?)')
        .run(id, 'thread-fixture', 'first', 100, 25, 30, 131, 'partial');
    } finally {
      legacy.close();
    }
    const reopened = new Store(path);
    try {
      reopened.saveTurnUsage(id, {
        threadId: 'thread-fixture',
        turnId: 'second',
        coverage: 'unknown',
      });
      expect(reopened.db.prepare(query).all(id)).toEqual([
        expect.objectContaining({ ...measured, turn_id: 'first', coverage: 'partial' }),
        expect.objectContaining({ ...unknown, turn_id: 'second' }),
      ]);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
