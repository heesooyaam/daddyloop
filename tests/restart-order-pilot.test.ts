import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Store } from '../src/core/store.js';
import { fixture } from './helpers.js';

async function dequeueThroughBoundary(restart: boolean, loseRetryPosition: boolean) {
  const directory = mkdtempSync(join(tmpdir(), 'daddyloop-restart-order-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  try {
    const { task } = await fixture({}, store);
    for (const action of ['A', 'B', 'C']) store.enqueue(task, 'author', 'chat', action);
    const first = store.claim()!;
    const observed = [first.input];
    store.saveJob({ ...first, status: 'completed' });

    // B is interrupted before delivery. Its replacement keeps B's place ahead of C.
    const interrupted = store.claim()!;
    store.saveJob({ ...interrupted, status: 'cancelled' });
    const replacement = store.enqueue(task, 'author', 'chat', interrupted.input);
    store.saveJob({ ...replacement, firstAttemptId: interrupted.id });
    if (restart) {
      store.close();
      store = new Store(path);
      if (loseRetryPosition) {
        // Model a recovery regression that drops the original queue position.
        const restored = store.jobs(task.id).find((job) => job.id === replacement.id)!;
        store.saveJob({ ...restored, firstAttemptId: undefined });
      }
    }

    for (let claimed = store.claim(); claimed; claimed = store.claim()) {
      observed.push(claimed.input);
      store.saveJob({ ...claimed, status: 'completed' });
    }
    return observed;
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function assertOrder(observed: string[]) {
  expect(observed).toEqual(['A', 'B', 'C']);
}

it.each([false, true])('preserves the retry position with restart=%s', async (restart) => {
  assertOrder(await dequeueThroughBoundary(restart, false));
});

it('detects a lost retry position only after reopening the queue', async () => {
  assertOrder(await dequeueThroughBoundary(false, true));
  const observed = await dequeueThroughBoundary(true, true);
  expect(observed).toEqual(['A', 'C', 'B']);
  expect(() => assertOrder(observed)).toThrow();
});
