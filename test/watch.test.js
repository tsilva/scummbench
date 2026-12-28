import test from 'node:test';
import assert from 'node:assert/strict';
import { actionLog, completedSteps, description, timedActions, watchView } from '../web/watch.js';
import { actionOverlay, actionPlan, replayCursor, cursorTrack } from '../web/action-overlay.js';

test('engine events replace guessed gestures, including during a rewind into a hold or drag', () => {
  const rows = [{ type: 'click', variant: 'double', seekAt: 0, x: 30, y: 30, state: 'submitted' }];
  const pointer = [
    [10, 0, 0], [42, 0, 1], [116, 0, 0], [170, 0, 1], [248, 0, 0],
    [401, 0, 2], [551, 20, 2], [567, 40, 2], [698, 40, 0],
    [710, 40, 1], [710, 40, 5], [1315, 40, 0],
  ].map(([at, x, buttons]) => ({ at, x, y: 30, buttons }));
  assert.equal(cursorTrack(rows, 100, 100, [], [])(100), null);
  const sample = cursorTrack(rows, 100, 100, [], pointer);
  assert.equal(sample(41).buttons, 0);
  assert.equal(sample(42).ripple.phase, 0);
  assert.equal(sample(116).buttons, 0);
  assert.equal(sample(170).ripple.phase, 0);
  assert.equal(sample(248).buttons, 0);
  assert.equal(sample(500).x, 0);
  assert.equal(sample(551).x, 20);
  assert.equal(sample(567).x, 40);
  assert.equal(sample(698).buttons, 0);
  assert.equal(sample(1315).buttons, 0);
  assert.equal(sample(1200).buttons, 5);
  assert.deepEqual(sample(559), { x: 30, y: 30, buttons: 2, ripple: { x: 0, y: 30, phase: 158 / 300 } });
  assert.equal(sample(559, true).x, 20);
  assert.equal(sample(169).buttons, 0);
});

test('the replay pointer glides just before a step, lands on its timestamp and rewinds exactly', () => {
  const rows = timedActions([
    { type: 'move', n: 1, turn: 1, x: 0, y: 0, at: 100, stepMs: 0, received: 1500, state: 'done' },
    { type: 'click', n: 2, turn: 1, x: 60, y: 80, at: 100, stepMs: 1000, received: 1500, state: 'done' },
    { type: 'click', n: 3, turn: 1, x: 20, y: 20, at: 100, stepMs: 1300, received: 1500, state: 'done' },
  ]);
  const sample = cursorTrack(rows, 100, 100);
  assert.equal(sample(99), null);
  assert.equal(sample(700).x, 0);
  const midway = sample(930);
  assert.deepEqual([midway.x, midway.y, midway.buttons], [30, 40, 0]);
  assert.equal(sample(930, true).x, 0);
  assert.equal(sample(1100).buttons, 1);
  assert.equal(sample(1100).x, 60);
  assert.ok(sample(1300).x < 60);
  assert.equal(sample(1300).buttons, 0);
  assert.equal(sample(1400).x, 20);
  assert.equal(sample(1700).buttons, 0);
  assert.deepEqual(sample(930), midway);
});

test('the cursor respects drag endpoints, failed steps, frame gaps and simultaneous actions', () => {
  const sample = cursorTrack([
    { type: 'drag', from_x: 0, from_y: 10, x: 30, y: 20, seekAt: 0, received: 200, state: 'done' },
    { type: 'click', x: 90, y: 80, seekAt: 300, state: 'failed' },
    { type: 'move', x: 100, y: 0, seekAt: 330, state: 'done' },
    { type: 'wait', seekAt: 350, state: 'done' },
    { type: 'move', x: 20, y: 20, seekAt: 600, state: 'done' },
    { type: 'mouse', buttons: 1, x: 65, y: 70, seekAt: 600, state: 'submitted' },
  ], 100, 100, [[400, 500]]);
  assert.equal(sample(0).x, 0);
  assert.equal(sample(100).x, 15);
  assert.equal(sample(200).x, 30);
  assert.equal(sample(399).x, 30);
  assert.equal(sample(400), null);
  assert.equal(sample(550), null);
  assert.equal(sample(600).x, 65);
  assert.equal(sample(600).buttons, 1);
});

test('button cues follow clicks, double pulses, holds, menu previews and drags', () => {
  const sample = cursorTrack([
    {}, { variant: 'right' }, { variant: 'middle' }, { variant: 'double', button: 'right' },
    { variant: 'long', button: 'middle' }, { variant: 'menu', button: 'right', received: 5000 },
    { type: 'drag', from_x: 0, from_y: 10, button: 'right', received: 6800 },
    { type: 'drag', from_x: 0, from_y: 10 },
  ].map((row, i) => ({ type: 'click', x: 80, y: 10, seekAt: i * 1000, state: 'done', ...row })), 100, 100);
  const mask = t => sample(t).buttons;
  assert.deepEqual([0, 1000, 2000, 3000, 3140, 3200, 3300].map(mask), [1, 2, 4, 2, 0, 2, 0]);
  assert.equal(sample(3200, true).buttons, 2);
  assert.deepEqual([4500, 4700, 5100, 5900].map(mask), [4, 0, 2, 0]);
  assert.deepEqual(sample(6400), { x: 40, y: 10, buttons: 2 });
  assert.equal(mask(6800), 0);
  assert.equal(mask(7100), 0); // Unspecified button in older recordings.
});

test('press ripples stay at the target, repeat on double-clicks and follow the video clock', () => {
  const sample = cursorTrack([
    { seekAt: 0, type: 'click', variant: 'double', x: 10, y: 30 },
    { seekAt: 600, type: 'drag', from_x: 20, from_y: 30, x: 80, y: 80, received: 900 },
    { seekAt: 1000, type: 'mouse', x: 90, y: 40, buttons: 1 },
    { seekAt: 1040, type: 'mouse', x: 50, y: 60, buttons: 1 },
    { seekAt: 1150, type: 'mouse', buttons: 3 },
    { seekAt: 1200, type: 'mouse', buttons: 1 },
    { seekAt: 1300, type: 'mouse', buttons: 0 },
    { seekAt: 1410, type: 'move', x: 30, y: 30 }
  ].map(row => ({ ...row, state: 'done' })), 100, 100, [[1350, 1400]]);
  assert.equal(sample(84).ripple.phase, 0.5);
  assert.equal(sample(168).ripple.phase, 0);
  assert.equal(sample(468).ripple, undefined);
  const mid = sample(750);
  assert.equal(mid.x, 50);
  assert.deepEqual(mid.ripple, { x: 20, y: 30, phase: 0.5 });
  assert.equal(sample(900).ripple, undefined);
  assert.equal(sample(1100).ripple.x, 90);
  assert.deepEqual(sample(1300).ripple, { x: 50, y: 60, phase: 0.5 });
  assert.equal(sample(1410).ripple, undefined);
  assert.deepEqual(sample(750), mid);
});

test('raw mouse presses, chords and releases keep the last position and the remaining held buttons', () => {
  const rows = timedActions([0, 1, 3, 1, 1, 0, 4, 0].map((buttons, i) => ({
    type: 'mouse', buttons, at: i * 1000, state: 'done', n: i + 1,
    ...(i === 0 ? { x: 10, y: 10 } : i === 4 ? { x: 90, y: 90 } : {})
  })));
  const sample = cursorTrack(rows, 100, 100);
  const mask = t => sample(t).buttons;
  assert.deepEqual([0, 1000, 1500, 2000, 2500, 3000, 3400, 3900, 4000, 5000, 6000, 7000].map(mask),
    [0, 1, 1, 3, 3, 1, 1, 1, 1, 0, 4, 0]);
  assert.equal(sample(5000).x, 90);
  assert.equal(mask(2000), 3);
  assert.equal(description(rows[3]), 'Right Release');
  assert.equal(description(rows[4]), 'Left Drag (90, 90)');
  assert.equal(description({ type: 'click', variant: 'long', button: 'right' }), 'Right Hold');
  assert.equal(description({ type: 'drag', button: 'middle' }), 'Middle Drag');
});

// Exercise the viewer without a game, a browser dependency or a real clock.
class Node {
  children = [];
  dataset = {};
  style = { setProperty: (key, value) => { this.style[key] = value; } };
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  insertBefore(node, next) {
    if (node.parentElement) node.remove();
    node.parentElement = this;
    this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, node);
  }
  remove() {
    const parent = this.parentElement;
    if (parent) parent.children.splice(parent.children.indexOf(this), 1);
    this.parentElement = null;
  }
  setAttribute(key, value) { this[key] = value; }
  removeAttribute(key) { delete this[key]; }
  querySelector() { return null; }
  contains() { return false; }
  addEventListener() {}
}

function viewer(t) {
  const observed = new Set();
  let intersect;
  globalThis.document = { createElement: () => new Node(), createElementNS: () => new Node() };
  globalThis.IntersectionObserver = class {
    constructor(callback) { intersect = (target, isIntersecting) => callback([{ target, isIntersecting }]); }
    observe(node) { observed.add(node); }
    unobserve(node) { observed.delete(node); }
    disconnect() { observed.clear(); }
  };
  t.after(() => { delete globalThis.document; delete globalThis.IntersectionObserver; });
  return { observed, intersect: (target, near) => intersect(target, near) };
}

test('one monochrome cursor shows only pressed buttons, including after a backward seek', t => {
  viewer(t);
  globalThis.matchMedia = () => ({ matches: false });
  t.after(() => { delete globalThis.matchMedia; });
  const layer = new Node();
  const video = { videoWidth: 320, videoHeight: 200, paused: true };
  const actions = [0, 1, 2, 4, 7, 0].map((buttons, i) =>
    ({ type: 'mouse', buttons, x: 319, y: 199, seekAt: i * 1000, state: 'done' }));
  const replay = { actions, offset: 0 };
  const draw = replayCursor(layer, video, () => replay);
  for (const i of [0, 1, 2, 3, 4, 5, 2]) {
    video.currentTime = i;
    draw(true);
    assert.equal(layer.children.length, 2);
    const [ripple, cursor] = layer.children;
    assert.equal(ripple.opacity, [1, 2, 3, 4].includes(i) ? 1 : 0);
    const [arrow, mouse] = cursor.children;
    assert.match(arrow.transform, /scale\(-1 -1\)/);
    assert.equal(mouse.transform, 'translate(-54 -80)');
    const [body, left, right, , wheel, border] = mouse.children;
    assert.equal(body.stroke, 'none');
    assert.equal(border.fill, 'none');
    assert.equal(border.stroke, undefined); // Inherit the same stroke as the divider and wheel.
    assert.deepEqual([left, right, wheel].map(node => node.fill),
      [1, 2, 4].map(bit => actions[i].buttons & bit ? '#494949' : 'white'));
  }
  draw(false);
  assert.equal(layer.hidden, true);
});

test('live cards and banners reserve a cost column only for benchmark runs', t => {
  viewer(t);
  for (const detail of [false, true]) {
    for (const headless of [false, true]) {
      const view = watchView({ label: 'Game' }, { id: 'run', headless }, { detail });
      const metrics = (detail ? view.stats : view.root).children.find(el => el.className.includes('watch-metrics'));
      const labels = metrics.children.map(field => field.children[0].textContent);
      assert.deepEqual(labels, headless ? ['Progress', 'Actions', 'Turns'] : detail
        ? ['Progress', 'Total actions', 'Total API cost'] : ['Progress', 'Actions', 'Cumulative API cost']);
      assert.equal(view.values.length, labels.length);
    }
  }
});

test('live and replay click labels identify the button and retain coordinates', () => {
  const click = { type: 'click', x: 109, y: 177 };
  assert.equal(description(click), 'Left Click (109, 177)');
  assert.equal(description({ ...click, variant: 'right' }), 'Right Click (109, 177)');
  assert.equal(description({ ...click, variant: 'middle' }), 'Middle Click (109, 177)');
  assert.equal(description({ ...click, variant: 'double' }), 'Double Click (109, 177)');
});

test('live and replay rows mount near the viewport and keep playback independent of scrolling', t => {
  const { observed, intersect } = viewer(t);
  const log = new Node();
  let jump;
  const update = actionLog(log, at => { jump = at; });
  const rows = Array.from({ length: 80 }, (_, i) => ({ n: i + 1, turn: Math.floor(i / 10) + 1,
    type: 'click', at: Math.floor(i / 10) * 10, seekAt: i, state: 'done' }));
  const buttons = turn => turn.children.at(-1).children.map(li => li.children[0]);
  assert.equal(update(rows, 80, false, 0, 80).n, 80);
  const [latest, earlier] = log.children;
  assert.equal(observed.size, 8);
  assert.equal(log.children.flatMap(buttons).length, 0);
  intersect(latest, true);
  assert.equal(buttons(latest).length, 10);
  const last = buttons(latest).at(-1);
  assert.equal(last.disabled, false);
  assert.equal(last['aria-pressed'], false);
  update(structuredClone(rows), 80, true, 61, 80);
  assert.equal(buttons(latest).at(-1), last);
  assert.equal(last.disabled, false);
  intersect(latest, false);
  intersect(earlier, true);
  assert.equal(buttons(latest).length, 0);
  assert.equal(buttons(earlier)[0].disabled, false);
  assert.equal(buttons(earlier)[0].title, 'Show remaining actions on the current frame');
  assert.equal(update(rows, 80, true, 61, 80).n, 80);
  buttons(earlier)[2].onclick();
  assert.equal(jump, 62);
  assert.equal(update(rows.slice(0, 70), jump, true, 61, 80).n, 63);
  assert.equal(buttons(earlier)[2]['aria-current'], 'time');
  earlier.open = false;
  earlier.ontoggle();
  assert.equal(buttons(earlier).length, 0);
  earlier.open = true;
  earlier.ontoggle();
  assert.equal(buttons(earlier)[2]['aria-current'], 'time');
  update(rows.slice(0, 70), 69, false, 61, 80);
  assert.equal(observed.has(latest), false);
  intersect(latest, true);
  assert.equal(buttons(latest).length, 0);
  update.stop();
  assert.equal(observed.size, 0);
});

test('turn maps connect confirmed locations, merge repeats and distinguish drags from inferred links', () => {
  const rows = [
    { type: 'click', x: 10, y: 30 }, { type: 'move', x: 30, y: 10 },
    { type: 'click', variant: 'double', x: 30, y: 10 }, { type: 'screenshot' },
    { type: 'drag', x: 70, y: 80, from_x: 50, from_y: 60 },
    { type: 'wait', ms: 500 }, { type: 'key' },
    { type: 'click', x: 12, y: 13, state: 'failed' }, { type: 'click', x: 15, y: 10 },
    { type: 'click', x: 100, y: 0 }, { type: 'move', x: -1, y: 30 },
    { type: 'drag', from_x: 60, from_y: 130, x: 12, y: 10 }
  ].map((row, i) => ({ n: i + 1, state: 'done', ...row }));
  const plan = actionPlan(rows, 100, 100);
  assert.deepEqual(plan.stops.map(group => group.map(row => row.n)), [[1], [2, 3], [5], [9]]);
  assert.deepEqual(plan.events.map(row => row.n), [4, 6, 7, 8, 10, 11, 12]);
  assert.deepEqual(plan.segments.map(s => [s.from.x, s.to.x, s.drag]), [[10, 30, false], [30, 50, false], [50, 70, true]]);
  for (const state of ['skipped', 'unknown', 'submitted', 'error', 'stopped']) {
    assert.equal(actionPlan([{ ...rows[0], state }], 100, 100).stops.length, 0);
  }
});

test('turn selection pauses at an available step, allows equal-time jumps and clears on playback', t => {
  const { intersect } = viewer(t);
  const log = new Node(), jumps = [];
  const update = actionLog(log, at => jumps.push(at));
  const rows = [100, 200, 200].map((seekAt, i) => ({ n: i + 1, turn: 1, at: 100, seekAt, type: 'click', state: 'done' }));
  update(rows, 250, false, 150, 300);
  const details = log.children[0], map = details.children[0].children[0];
  assert.equal(map.children.at(-2).textContent, '3 actions');
  assert.equal(map.children.at(-1).textContent, '0s');
  intersect(details, true);
  map.onclick({ preventDefault() {} });
  assert.equal(update([], 200, true, 150, 300).n, 3);
  assert.deepEqual(update.selection, rows);
  const [prev, , next] = details.children[1].children;
  prev.onclick();
  assert.equal(update([], 200, true, 150, 300).n, 2);
  assert.deepEqual(update.selection, rows.slice(1));
  assert.equal(prev.disabled, false);
  next.onclick();
  assert.equal(update([], 200, true, 150, 300).n, 3);
  assert.deepEqual(jumps, [200, 200, 200]);
  map.onclick({ preventDefault() {} });
  update(rows, 200, false, 150, 300);
  assert.deepEqual(update.selection, []);
  assert.equal(details.children.length, 2);
  update(rows, 400, false, 350, 450);
  assert.equal(map.disabled, false);
  map.onclick({ preventDefault() {} });
  assert.equal(jumps.at(-1), 400);
  update([], 400, true, 350, 450);
  assert.deepEqual(update.selection, rows);
  assert.match(details.children[1].children[1].textContent, /footage unavailable/);
  assert.equal(map['aria-pressed'], true);
  map.onclick({ preventDefault() {} });
  assert.deepEqual(update.selection, rows);
  update.stop();
});

test('one highlighted range drives the row mask and diagram, even outside the live buffer', t => {
  const { intersect } = viewer(t);
  const log = new Node(), layer = new Node(), draw = actionOverlay(layer);
  const rows = [1, 2, 2, 2, 2].map((turn, index) => ({ turn, n: index + 1, state: 'done',
    type: 'click', x: 10 * (index + 1), y: 30, at: 100, seekAt: 100 }));
  const update = actionLog(log, at => {
    assert.equal(at, 500);
    draw(update(rows, at, true, 400, 500), update.selection, 100, 100);
  });
  update(rows, 500, false, 400, 500);
  const [turn, older] = log.children;
  for (const details of log.children) intersect(details, true);
  const buttons = details => details.children.at(-1).children.map(li => li.children[0]);
  function check(ids) {
    const active = log.children.flatMap(buttons).filter(button => button['aria-pressed']);
    assert.deepEqual(active.map(button => button.children[0].textContent), ids);
    const pins = layer.children.filter(node => node.className === 'action-pin');
    assert.deepEqual(pins.map(pin => pin.children[1].textContent), ids);
    assert.equal(layer.children.length, ids.length + Number(ids.length > 1));
  }
  buttons(turn)[1].onclick();
  check(['#3', '#4', '#5']);
  assert.equal(buttons(turn)[1]['aria-current'], 'time');
  intersect(turn, false);
  intersect(turn, true);
  check(['#3', '#4', '#5']);
  turn.children[0].children[0].onclick({ preventDefault() {} });
  check(['#2', '#3', '#4', '#5']);
  assert.ok(buttons(turn).every(button => !button['aria-current']));
  buttons(turn)[3].onclick();
  check(['#5']);
  turn.children[1].children[0].onclick();
  check(['#4', '#5']);
  buttons(older)[0].onclick();
  check(['#1']);
  update.stop();
});

test('submitted paths stay whole until a later step is sampled or execution is confirmed', t => {
  viewer(t);
  const pending = [
    { type: 'click', x: 10, y: 30 }, { type: 'wait', ms: 500 },
    { type: 'move', x: 30, y: 10 }, { type: 'click', x: 50, y: 20 }
  ].map((row, i) => ({ ...row, n: i + 1, turn: 1, at: 100, state: 'submitted' }));
  const layer = new Node(), draw = actionOverlay(layer);
  const log = actionLog(new Node(), () => {});
  const pins = () => layer.children.filter(node => node.className === 'action-pin');
  const rows = timedActions(pending);
  const current = log(rows, 1000, false, 0, 1000);
  draw(current, log.selection, 100, 100, true);
  assert.equal(pins().length, 3);
  assert.equal(pins()[0].dataset.pending, '');
  assert.equal(layer.children.at(-1).className, 'action-events');
  assert.equal(completedSteps(rows, 1000), 0);
  pending[2].stepMs = 600;
  assert.equal(completedSteps(timedActions(pending), 700), 2);
  const done = timedActions(pending.map((row, i) => ({ ...row, state: 'done',
    stepMs: [0, 100, 600, 650][i], received: 800 })));
  for (const [at, count] of [[100, 3], [199, 3], [200, 2], [700, 2], [750, 1], [800, 0]]) {
    draw(log(done, at, false, 0, 1000), log.selection, 100, 100, true);
    assert.equal(pins().length, count);
    if (at === 750) assert.equal(layer.children.length, 1); // no link to an earlier action
  }
  assert.equal(layer.children.length, 0);
  draw(null, done, 100, 100);
  assert.equal(pins().length, 3);
  log.stop();
});

test('live pacing holds the same steps on screen and in the list without advancing ahead of execution', t => {
  const { intersect } = viewer(t);
  const log = new Node(), layer = new Node(), draw = actionOverlay(layer);
  const update = actionLog(log, () => {});
  const pending = timedActions([1, 2, 3].map(n => ({ n, turn: 1, type: 'click', x: n, y: 1,
    at: 100, state: 'submitted' })));
  const done = pending.map(row => ({ ...row, state: 'done', received: 200 }));
  const check = (rows, limit, expected) => {
    const current = update(rows, 500, false, 0, 500, limit);
    draw(current, update.selection, 100, 100, true);
    intersect(log.children[0], true);
    const buttons = log.children[0].children[1].children.map(li => li.children[0]);
    assert.deepEqual(buttons.map(b => b['aria-pressed']), rows.map(r => expected.includes(r.n)));
    assert.deepEqual(update.selection.map(row => row.n), expected);
    assert.equal(layer.children.filter(n => n.className === 'action-pin').length, expected.length);
    if (expected.length) assert.equal(buttons[expected[0] - 1]['aria-current'], 'time');
  };
  check(pending, 2, [1, 2, 3]);
  check(done, 0, [1, 2, 3]);
  check(done, 1, [2, 3]);
  check(done, 2, [3]);
  check(done, Infinity, []);
  assert.equal(update(done, 500, true, 0, 500, 0).n, 3);
  assert.equal(update.selection, null);
  update.stop();
});

test('replay path follows the playback clock in both directions before the batch receipt', t => {
  viewer(t);
  const done = timedActions([0, 150, 150].map((stepMs, i) => ({ n: i + 1, turn: 1,
    type: 'click', x: 10 + i, y: 30, at: 100, stepMs, received: 300, state: 'replayed' })));
  const pending = done.map(row => ({ ...row, state: 'submitted' }));
  const layer = new Node(), draw = actionOverlay(layer, done);
  const log = actionLog(new Node(), () => {});
  for (const [at, count] of [[100, 3], [250, 1], [300, 0], [120, 3]]) {
    draw(log(at < 300 ? pending : done, at, false, 0, 300), log.selection, 100, 100, true);
    assert.equal(layer.children.filter(node => node.className === 'action-pin').length, count);
  }
  log.stop();
});

test('screen actions pair icons with action numbers and keep descriptions in the list', t => {
  viewer(t);
  const layer = new Node(), draw = actionOverlay(layer);
  const rows = [
    { type: 'move', x: 10, y: 30, state: 'done' },
    { type: 'click', x: 20, y: 40, state: 'submitted' },
    { type: 'wait', ms: 500, state: 'submitted' },
    { type: 'screenshot', state: 'done' },
    { type: 'click', x: 30, y: 50, state: 'failed' },
  ].map((row, i) => ({ ...row, n: i + 1 }));
  draw(null, rows, 100, 100, true);
  const [, move, click, events] = layer.children;
  assert.equal(move.dataset.move, '');
  assert.equal(click.dataset.pending, '');
  assert.equal(events.children.length, 3);
  assert.equal(events.children[0].dataset.pending, '');
  assert.equal(events.children[2].dataset.issue, '');
  for (const [index, item] of [move, click, ...events.children].entries()) {
    assert.equal(item.children.length, 2);
    assert.ok(item.children[0].viewBox);
    assert.equal(item.children[1].textContent, '#' + (index + 1));
  }
});

test('overlays use the recorded outcome at step time, scale with the frame and clear on gaps', t => {
  viewer(t);
  const row = { n: 1, type: 'click', variant: 'right', x: 80, y: 100, state: 'submitted' };
  const layer = new Node();
  const live = actionOverlay(layer);
  live(row, null, 320, 200);
  assert.equal(layer.children[0].className, 'action-events');
  const replay = actionOverlay(layer, [{ ...row, state: 'replayed' }]);
  replay(row, null, 320, 200);
  const pin = layer.children[0];
  assert.equal(pin.style.left, '25%');
  assert.equal(pin.style.top, '50%');
  assert.equal(pin.children.length, 2);
  assert.equal(pin.dataset.pending, undefined);
  assert.equal(pin.children[1].textContent, '#1');
  assert.equal(row.state, 'submitted');
  replay(row, null, 320, 200);
  assert.equal(layer.children[0], pin);
  replay(row, null, 160, 200);
  assert.equal(layer.children[0].style.left, '50%');
  replay(row, null, 0, 0);
  assert.equal(layer.children.length, 0);
});

test('the replay sidebar groups the session, metrics and progress with the action log', t => {
  viewer(t);
  const view = watchView({ label: 'Game' }, {}, { detail: true, replay: true });
  const [screen, activity] = view.root.children[0].children;
  assert.equal(screen, view.screen);
  assert.equal(activity.children[0], view.stats);
  assert.deepEqual(view.stats.children.map(el => el.className), ['watch-session', 'watch-metrics', 'watch-progress']);
  assert.ok(activity.children.includes(view.log));
  assert.ok(activity.children.includes(view.milestones));
});
