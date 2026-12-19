import { it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/core/store.js';
import { Outbox } from '../src/core/outbox.js';
import { AppError, prRef } from '../src/core/types.js';
import { fixture } from './helpers.js';
it('recovers a lost provider response without publishing twice', async () => {
  const store = new Store(':memory:'),
    box = new Outbox(store);
  let published = false;
  const write = vi.fn(async () => {
    published = true;
    throw new Error('Response lost after commit');
  });
  const recover = async () =>
    published ? { found: true as const, value: 'review-123' } : { found: false as const };
  await expect(box.perform('task', 'op', { body: 'hello' }, write, recover)).rejects.toThrow(
    'Response lost',
  );
  expect(await new Outbox(store).perform('task', 'op', { body: 'hello' }, write, recover)).toBe(
    'review-123',
  );
  expect(write).toHaveBeenCalledTimes(1);
  store.close();
});
it('stops when the previous side effect cannot be conclusively recovered', async () => {
  const store = new Store(':memory:'),
    box = new Outbox(store),
    write = vi.fn(async () => {
      throw new Error('timeout');
    });
  const recover = async () => ({ found: false as const });
  await expect(box.perform('task', 'op', {}, write, recover)).rejects.toThrow();
  await expect(box.perform('task', 'op', {}, write, recover)).rejects.toMatchObject({
    code: 'ambiguous_write',
  });
  expect(write).toHaveBeenCalledTimes(1);
  store.close();
});
it('rejects reuse of an idempotency key with changed Markdown', async () => {
  const store = new Store(':memory:'),
    box = new Outbox(store);
  await box.perform(
    'task',
    'R1',
    { body: 'A' },
    async () => 'id',
    async () => ({ found: false }),
  );
  await expect(
    box.perform(
      'task',
      'R1',
      { body: 'B' },
      async () => 'new-id',
      async () => ({ found: false }),
    ),
  ).rejects.toMatchObject({ code: 'idempotency_conflict' });
  store.close();
});

it.each(['before write', 'after write'] as const)(
  'recovers the SQLite-backed demo draft after a 503 %s',
  async (timing) => {
    const { task, store, engine, provider } = await fixture({
      ref: {
        provider: 'github',
        host: 'github.com',
        repo: 'test/repo',
        number: 77,
        url: 'https://github.com/test/repo/pull/77',
      },
    });
    try {
      const createReview = provider.createReview.bind(provider);
      let originalId: string | undefined;
      const create = vi.spyOn(provider, 'createReview').mockImplementationOnce(async (...args) => {
        if (timing === 'after write') originalId = (await createReview(...args)).id;
        throw new AppError('provider_503', 'Simulated interruption');
      });
      await engine.review(task.id);
      const waiting = store.getTask(task.id);
      expect(waiting).toMatchObject({ state: 'queued', round: 1 });
      expect(store.activeJobs(task.id)).toHaveLength(0);
      waiting.draftStart!.retryAt = 0;
      const marker = waiting.draftStart!.marker;
      store.saveTask(waiting);
      // A stale lookup cannot create a duplicate in the local provider even if the draft exists.
      vi.spyOn(provider, 'findReview').mockResolvedValueOnce(undefined);
      const recovered = await engine.review(task.id);
      expect(recovered).toMatchObject({ state: 'reviewing', round: 1, review: { marker } });
      if (timing === 'after write') expect(recovered.review?.id).toBe(originalId);
      expect(create).toHaveBeenCalledTimes(2);
      expect(store.activeJobs(task.id)).toMatchObject([{ kind: 'review' }]);
      const rows = store.db
        .prepare("SELECT key FROM settings WHERE key GLOB 'demo-review:*'")
        .all();
      expect(rows).toEqual([{ key: 'demo-review:' + recovered.review!.id }]);
      await expect(
        createReview(prRef(recovered), { ...recovered.revision!, head: '0'.repeat(40) }, marker),
      ).rejects.toMatchObject({ code: 'idempotency_conflict' });
    } finally {
      store.close();
    }
  },
);
it.each([
  { stopAt: 'prepare', status: undefined, sends: 1 },
  { stopAt: 'operation.started', status: 'pending', sends: 0 },
  { stopAt: 'operation.completed', status: 'done', sends: 1 },
])('resumes a prepared write stopped at $stopAt', async ({ stopAt, status, sends }) => {
  const dir = mkdtempSync(join(tmpdir(), 'daddyloop-outbox-'));
  const path = join(dir, 'state.sqlite');
  let store = new Store(path);
  const interrupt = new Error('Interrupted');
  let restarting = false;
  const send = vi.fn(async () => 'deleted');
  const prepare = vi.fn(async () => {
    if (!restarting && stopAt === 'prepare') throw interrupt;
    return send;
  });
  const recover = vi.fn(async () => ({ found: false as const }));
  try {
    const event = store.event.bind(store);
    vi.spyOn(store, 'event').mockImplementation((...args) => {
      if (args[1] === stopAt) throw interrupt;
      return event(...args);
    });
    const retire = () => new Outbox(store).perform('task', 'retire', {}, { prepare }, recover);
    await expect(retire()).rejects.toThrow(interrupt);
    store.close();
    restarting = true;
    store = new Store(path);
    const operation = store.db.prepare('SELECT status FROM operations WHERE id=?').get('retire');
    expect(operation?.status).toBe(status);
    if (status === 'pending')
      await expect(retire()).rejects.toMatchObject({ code: 'ambiguous_write' });
    else await expect(retire()).resolves.toBe('deleted');
    expect(prepare).toHaveBeenCalledTimes(status === undefined ? 2 : 1);
    expect(send).toHaveBeenCalledTimes(sends);
    expect(recover).toHaveBeenCalledTimes(status === 'pending' ? 1 : 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
