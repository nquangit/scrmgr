import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fitScreenRows, fitScreens } from './layout.ts';

test('fits one screen at its aspect ratio', () => {
  assert.deepEqual(fitScreens([0.5], 500, 478, false), [[200, 400]]);
});

const ratios = [0.45, 0.486, 0.45, 1.6];

test('fits three phones and a tablet at nearly equal areas, in input order', () => {
  const rows = fitScreenRows(ratios, 1188, 732, false);
  const sizes = fitScreens(ratios, 1188, 732, false);
  assert.deepEqual(sizes, rows.flat());
  assert.equal(sizes.length, ratios.length);
  const areas = sizes.map(([width, height], i) => {
    assert.ok(Number.isInteger(width) && Number.isInteger(height));
    assert.ok(Math.abs(width / height - ratios[i]) < 0.01);
    return width * height;
  });
  assert.ok(Math.max(...areas) / Math.min(...areas) < 1.01);
  for (const row of rows) {
    const width = row.reduce((sum, [w]) => sum + w + 2, 0);
    assert.ok(width + 10 * (row.length - 1) <= 1188);
  }
  const height = rows.reduce((sum, row) => sum + Math.max(...row.map(([, h]) => h)) + 78, 0);
  assert.ok(height + 10 * (rows.length - 1) <= 732);
});

test('uses multiple rows in a tall window', () => {
  assert.ok(fitScreenRows(ratios, 988, 1852, false).length > 1);
});

test('honors a fixed column count, including a partially filled last row', () => {
  const rows = fitScreenRows(ratios, 1188, 732, false, 3);
  assert.deepEqual(rows.map((row) => row.length), [3, 1]);
  assert.deepEqual(fitScreens([1, 1, 1], 500, 288, false, 2), [[61, 61], [61, 61], [61, 61]]);
});

test('returns zero image sizes when there is no room for chrome', () => {
  assert.deepEqual(fitScreens(ratios, 2, 2, false), ratios.map(() => [0, 0]));
  assert.deepEqual(fitScreens([], 500, 500, false), []);
});

test('reserves width for side controls and only the header in height', () => {
  assert.deepEqual(fitScreens([1], 100, 300, true), [[58, 58]]);
  assert.deepEqual(fitScreens([1], 300, 100, true), [[62, 62]]);
});
