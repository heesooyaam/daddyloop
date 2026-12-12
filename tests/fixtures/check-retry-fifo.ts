import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dequeueThroughBoundary } from './restart-order.js';

const { Store } = await import(pathToFileURL(resolve('store.ts')).href);
const observed = await dequeueThroughBoundary(process.argv[2] !== 'continuous', false, Store);
console.log(observed.join(', '));
assert.deepEqual(observed, ['A', 'B', 'C'], 'FIFO at the queue consumer');
