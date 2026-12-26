import test from 'node:test';
import assert from 'node:assert/strict';
import { comparisons } from '../web/comparison.js';

const first = { progressState: 'current', duration: 3000, points: [{ tick: 2, progress: 0 }, { tick: 4, progress: 50 }], times: [12, 2100] };

test('comparison keeps the native milestone clock and excludes unmeasured runs', () => {
  const other = { progressState: 'recomputed', duration: 3500, points: [{ tick: 5, progress: 80 }], times: [1700] };
  const { timed, series } = comparisons([first, { actions: 60 }, other]);
  assert.equal(timed, true);
  assert.deepEqual(series.map(s => s.points), [
    [{ x: 12, progress: 0 }, { x: 2100, progress: 50 }], [{ x: 1700, progress: 80 }]
  ]);
  assert.deepEqual(series.map(s => s.end), [3000, 3500]);
});

test('one untimed attempt switches the whole comparison to native ticks', () => {
  const { timed, series } = comparisons([first, { progressState: 'current', live: true, points: [{ tick: 5, progress: 0 }] }]);
  assert.equal(timed, false);
  assert.deepEqual(series.map(s => s.end), [4, 5]);
  assert.deepEqual(series.map(s => s.points[0].x), [2, 5]);
});

test('only readings on the current map enter the headless progress comparison', () => {
  const excluded = ['outdated', 'pending', 'unknown', 'blocked', 'missing', undefined].map(progressState =>
    ({ ...first, progressState, times: undefined }));
  const { timed, series } = comparisons([first, ...excluded]);
  assert.equal(timed, true);
  assert.deepEqual(series.map(s => s.row), [first]);
});
