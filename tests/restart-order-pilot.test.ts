import { expect, it } from 'vitest';
import { dequeueThroughBoundary } from './fixtures/restart-order.js';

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
