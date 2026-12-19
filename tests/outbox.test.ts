import { it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/core/store.js';
import { Outbox } from '../src/core/outbox.js';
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
