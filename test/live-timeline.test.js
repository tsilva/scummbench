import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveTimeline } from '../web/live-timeline.js';
import { actionTime, clock } from '../web/watch.js';

test('live seeks hold the frame, counts and receipts while new data arrives', () => {
  const timeline = new LiveTimeline();
  const before = [{ n: 1, type: 'click', state: 'submitted' }];
  const after = [{ ...before[0], state: 'done' }];
  timeline.append(9000, Uint8Array.of(1), { actions: 1, points: [] }, before);
  timeline.append(9125, Uint8Array.of(2), { actions: 1, points: [5] }, after);
  timeline.seek(9110);
  timeline.append(9250, Uint8Array.of(3), { actions: 2, points: [5] }, [...after, { n: 2 }]);
  timeline.advance(1000);
  assert.equal(timeline.mode, 'paused');
  assert.equal(timeline.at, 9110);
  assert.equal(timeline.end, 9250);
  assert.equal(timeline.current.image[0], 1);
  assert.equal(timeline.current.rows[0].state, 'submitted');
  assert.deepEqual(timeline.current.data.points, []);
  timeline.toggle();
  timeline.advance(50);
  assert.equal(timeline.mode, 'playing');
  assert.equal(timeline.current.rows[0].state, 'done');
  assert.equal(timeline.current.image[0], 2);
  timeline.advance(150);
  assert.equal(timeline.mode, 'live');
  assert.equal(timeline.current.data.actions, 2);
  assert.equal(timeline.current.rows.at(-1).n, 2);
});

test('pause holds the live edge and seeking to the end resumes following', () => {
  const timeline = new LiveTimeline();
  timeline.append(15, Uint8Array.of(1));
  timeline.toggle();
  timeline.append(50, Uint8Array.of(2));
  assert.equal(timeline.at, 15);
  timeline.seek(timeline.end);
  timeline.append(75, Uint8Array.of(3));
  assert.equal(timeline.at, 75);
  assert.equal(timeline.mode, 'live');
  timeline.seek(0);
  assert.equal(timeline.at, 15);
  assert.equal(timeline.mode, 'paused');
});

test('frozen frames share image bytes but keep separate activity within both history limits', () => {
  const timeline = new LiveTimeline({ maxBytes: 4, maxFrames: 3 });
  for (let i = 1; i <= 4; i++) timeline.append(100 * i, Uint8Array.of(1, 1), { decisions: i });
  assert.equal(timeline.bytes, 2);
  assert.equal(timeline.start, 200);
  timeline.seek(200);
  timeline.append(500, Uint8Array.of(1, 2));
  assert.equal(timeline.current.data.decisions, 3);
  assert.equal(timeline.bytes, 4);
  timeline.append(600, Uint8Array.of(2, 1));
  assert.equal(timeline.bytes, 4);
  assert.equal(timeline.at, 500);
  assert.deepEqual(timeline.current.image, Uint8Array.of(1, 2));
  assert.equal(timeline.mode, 'paused');
});

test('action timestamps are elapsed durations, with a separate player clock', () => {
  assert.equal(actionTime(-1), '0s');
  assert.equal(actionTime(59999), '59s');
  assert.equal(actionTime(121500), '2m 1s');
  assert.equal(actionTime(3600000), '1h 0m 0s');
  assert.equal(actionTime(NaN), 'Unknown');
  assert.equal(clock(121500), '00:02:01');
});
