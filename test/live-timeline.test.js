import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveActionPacer, LiveTimeline, waitingForAgent } from '../web/live-timeline.js';
import { actionTime, clock, stepTime, timedActions } from '../web/watch.js';

test('live pacing responds to slow and fast decisions without queuing or restarting on receipts', () => {
  const pacer = new LiveActionPacer();
  const rows = [];
  function submit(turn, at) {
    for (let i = 0; i < 4; i++) rows.push({ turn, at, state: 'done' });
    pacer.observe(rows, at + 100);
  }
  submit(1, 0);
  assert.equal(pacer.limit(100), Infinity); // don't replay old history on load
  submit(2, 1000);
  assert.equal(pacer.limit(1100), 0);
  assert.equal(pacer.limit(1500), 2);
  assert.equal(pacer.limit(1900), Infinity);
  submit(3, 8000);
  assert.equal(pacer.limit(8900), 1);
  pacer.observe(structuredClone(rows), 9200);
  assert.equal(pacer.limit(9700), 2);
  submit(4, 9800);
  assert.equal(pacer.limit(9900), 0);
  assert.equal(pacer.limit(10700), 1);
  assert.equal(pacer.limit(12300), Infinity);
});

test('pacing is bounded after long stalls and gives the first live input time on screen', () => {
  const pacer = new LiveActionPacer();
  pacer.observe([], 0);
  const first = { turn: 1, at: 100, state: 'done' };
  pacer.observe([first], 125);
  assert.equal(pacer.limit(1000), 0);
  assert.equal(pacer.limit(1625), Infinity);
  const next = Object.freeze({ turn: 2, at: 100000, state: 'submitted' });
  pacer.observe([first, ...Array(8).fill(next)], 100000);
  assert.equal(pacer.limit(107999), 7);
  assert.equal(pacer.limit(108000), Infinity);
});

test('waiting requires a healthy live edge with no outstanding actions or visible path', () => {
  const idle = { live: true, connected: true, ready: true, actions: 0, rows: [] };
  assert.equal(waitingForAgent(idle), true);
  const done = { ...idle, actions: 2, rows: [{ n: 1, state: 'done' }, { n: 2, state: 'done' }], selection: [] };
  assert.equal(waitingForAgent(done), true);
  for (const change of [{ live: false }, { connected: false }, { ready: false }, { actions: 3 },
    { selection: done.rows }, { rows: [{ n: 1, state: 'submitted' }, done.rows[1]] }]) {
    assert.equal(waitingForAgent({ ...done, ...change }), false);
  }
});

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
  assert.equal(stepTime(121500), '02:01.50');
  assert.equal(stepTime(3600045), '01:00:00.04');
});

test('individual action jumps require pause and keep the live edge paused', () => {
  const t = new LiveTimeline();
  for (const n of [100, 220, 350]) t.append(n, Uint8Array.of(n));
  t.seekAction(220);
  assert.equal(t.at, 350);
  t.toggle();
  t.seekAction(240);
  assert.equal(t.at, 240);
  assert.equal(t.current.at, 220);
  for (const at of [0, NaN, 351]) t.seekAction(at);
  assert.equal(t.at, 240);
  t.seekAction(350);
  t.append(500, Uint8Array.of(4));
  assert.equal(t.mode, 'paused');
  assert.equal(t.at, 350);
  t.toggle();
  t.seekAction(100);
  assert.equal(t.at, 350);
});

test('captured steps and same-time turns retain distinct seek targets', () => {
  const rows = [
    { n: 1, turn: 2, at: 100, type: 'move', stepMs: 0 },
    { n: 2, turn: 2, at: 100, type: 'click', stepMs: 65 },
    { n: 3, turn: 3, at: 100, type: 'wait', stepMs: 0 }
  ];
  const steps = timedActions(rows);
  assert.deepEqual(steps.map(row => [row.turn, row.seekAt]), [[2,100], [2,165], [3,100]]);
  assert.ok(steps.every(row => !row.estimated && row.at === 100));
  assert.ok(rows.every(row => !('seekAt' in row)));
});

test('legacy grouping uses exact timestamps and bounds estimated times by samples and receipts', () => {
  const rows = [
    { n: 1, type: 'move', at: 1000, received: 1470 },
    { n: 2, type: 'wait', ms: 400, at: 1000, received: 1470 },
    { n: 3, type: 'click', at: 1000, stepMs: 450, received: 1470 },
    { n: 4, type: 'wait', ms: 500, at: 1000, received: 1470 },
    { n: 5, type: 'move', at: 1480, received: null }
  ];
  const steps = timedActions(rows);
  assert.deepEqual(steps.map(r => r.turn), [1,1,1,1,2]);
  assert.deepEqual(steps.map(r => r.seekAt), [1000,1050,1450,1460,1480]);
  assert.deepEqual(steps.map(r => r.estimated), [false,true,false,true,false]);
});
