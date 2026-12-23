import test from 'node:test';
import assert from 'node:assert/strict';
import { actionLog, watchView } from '../web/watch.js';
import { actionOverlay, actionPlan } from '../web/action-overlay.js';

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

test('live cards and banners reserve a cost column only for benchmark runs', t => {
  viewer(t);
  for (const detail of [false, true]) {
    for (const headless of [false, true]) {
      const view = watchView({ label: 'Game' }, { id: 'run', headless }, { detail });
      const metrics = (detail ? view.stats : view.root).children.find(el => el.className.includes('watch-metrics'));
      const labels = metrics.children.map(field => field.children[0].textContent);
      assert.deepEqual(labels, headless ? ['Turns', 'Actions'] : detail
        ? ['Progress', 'Total actions', 'Total API cost'] : ['Progress', 'Actions', 'Cumulative API cost']);
      assert.equal(view.values.length, labels.length);
    }
  }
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
  assert.equal(last.disabled, true);
  assert.equal(last['aria-current'], 'time');
  update(structuredClone(rows), 80, true, 61, 80);
  assert.equal(buttons(latest).at(-1), last);
  assert.equal(last.disabled, false);
  intersect(latest, false);
  intersect(earlier, true);
  assert.equal(buttons(latest).length, 0);
  assert.equal(buttons(earlier)[0].disabled, true);
  assert.equal(buttons(earlier)[0].title, 'Outside available footage');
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
  intersect(details, true);
  map.onclick({ preventDefault() {} });
  assert.equal(update([], 200, true, 150, 300).n, 3);
  assert.deepEqual(update.turn, rows);
  const [prev, , next] = details.children[1].children;
  prev.onclick();
  assert.equal(update([], 200, true, 150, 300).n, 2);
  assert.equal(update.turn, null);
  assert.ok(prev.disabled);
  next.onclick();
  assert.equal(update([], 200, true, 150, 300).n, 3);
  assert.deepEqual(jumps, [200, 200, 200]);
  map.onclick({ preventDefault() {} });
  update(rows, 200, false, 150, 300);
  assert.equal(update.turn, null);
  assert.equal(details.children.length, 2);
  update(rows, 400, false, 350, 450);
  assert.ok(map.disabled);
  update.stop();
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
  assert.equal(pin.children[1].children[0].textContent, 'Right click');
  assert.equal(row.state, 'submitted');
  replay(row, null, 320, 200);
  assert.equal(layer.children[0], pin);
  replay(row, null, 160, 200);
  assert.equal(layer.children[0].style.left, '50%');
  replay(row, null, 0, 0);
  assert.equal(layer.children.length, 0);
});
