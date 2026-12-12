import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/core/store.js';
import { fixture } from '../helpers.js';

export async function dequeueThroughBoundary(
  restart: boolean,
  loseRetryPosition: boolean,
  QueueStore = Store,
) {
  const directory = mkdtempSync(join(tmpdir(), 'daddyloop-restart-order-'));
  const path = join(directory, 'state.sqlite');
  let store = new QueueStore(path);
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
      store = new QueueStore(path);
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
