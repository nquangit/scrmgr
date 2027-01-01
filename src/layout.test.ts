import assert from 'node:assert/strict';
import { test } from 'node:test';
import { columnCount } from './layout.ts';

test('column count', () => {
  assert.deepEqual([0, 1, 4, 5, 8].map((n) => columnCount(n, 'auto')), [1, 1, 4, 3, 4]);
  assert.deepEqual([0, 6].map((n) => columnCount(n, 'row')), [1, 6]);
  assert.equal(columnCount(5, '2'), 2);
});
