import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bundledCounts, games, posterSizes } from '../web/catalog.js';
import { displayName, editionLabel, queryLibrary, recentlyPlayed, referenceGridHeight } from '../web/library-query.js';

test('the gradient uses ScummWEB bundled rows and its add tile across responsive layouts', () => {
  const { '': total, ...genres } = bundledCounts;
  assert.equal(total, Object.values(genres).reduce((sum, count) => sum + count, 0));
  assert.ok(total > 0 && total < games.length);
  assert.equal(referenceGridHeight(1324, 5, 16, 94, false), 19 * 336 + 18 * 16);
  assert.equal(referenceGridHeight(358, 2, 16, 94, true), 48 * 228 + 47 * 16);
  // Even with a single game, desktop retains five columns. Auto-fit collapses unused tracks.
  assert.equal(referenceGridHeight(1324, 5, 16, 1, false), 336);
  assert.equal(referenceGridHeight(736, 4, 16, 1, true), 480);
});

test('recent games use the latest run across versions, preserving unknown and zero progress', () => {
  const date = '2026-01-02';
  const run = (time, progress) => ({ date, finished_at: date + 'T' + time + ':00Z', points: [], progress_percent: progress });
  const results = [
    { id: 'empty', benchmarks: [{ runs: [] }] },
    { id: 'first', benchmarks: [{ runs: [run('11:00', 90)] }, { runs: [run('15:00', null)] }] },
    { id: 'second', benchmarks: [{ runs: [run('12:00', 0), run('10:00', 100)] }] },
    { id: 'third', benchmarks: [{ runs: [{ date, points: [{ progress: 5 }] }] }] },
  ];
  assert.deepEqual(recentlyPlayed(results).map(({ id, count, progress }) => [id, count, progress]),
    [['first', 2, null], ['second', 2, 0], ['third', 1, 5]]);
  assert.deepEqual(recentlyPlayed([]), []);
});

test('gallery references use published artwork and complete AVIF width sets', () => {
  const widths = set => set.split(', ').map(entry => entry.split(' ')[1]);
  for (const game of games) {
    if (game.notice) assert.match(game.notice, /^\/launcher\/notices\/[\w.-]+\.txt$/);
    assert.ok(posterSizes[game.posterSize ?? 0]);
    for (const type of ['hero', 'poster']) {
      if (!game[type + 'Avif']) continue;
      const available = widths(game[type + 'Avif']);
      assert.ok(widths(game[type + 'Set']).every(width => available.includes(width)));
    }
    for (const shot of game.screenshots ?? []) {
      assert.match(shot.src, /^[a-f0-9]{64}\//);
      assert.ok(shot.width > 0 && shot.height > 0);
    }
  }
});

test('remakes stay independently searchable and all catalog labels are distinct', () => {
  assert.equal(new Set(games.map(displayName)).size, games.length);
  assert.deepEqual(games.filter(editionLabel).map(editionLabel).sort(),
    ['AGI original', 'AGI original', 'EGA original', 'SCI remake', 'SCI remake', 'VGA remake']);
  const remakes = queryLibrary(games, { search: '  sci REMAKE ' });
  assert.equal(remakes.length, 2);
  assert.ok(remakes.every(game => game.id.endsWith('sci')));
  assert.equal(queryLibrary(games, { search: 'VGA remake' })[0].id, 'quest-for-glory-i-so-you-want-to-be-a-hero-qfg1vga');
});

test('ScummWEB sort modes keep unknown years last and preserve the original order', () => {
  const items = [
    { id: 'b', title: 'The Curse of Monkey Island', year: null, studio: 'B', genre: 'Comedy' },
    { id: 'a', title: 'The Secret of Monkey Island', year: '1990', studio: 'A', genre: 'Comedy' },
    { id: 'c', title: 'Monkey Island 2', year: '1991', studio: 'C', genre: 'Adventure' },
  ];
  for (const [sort, expected] of Object.entries({
    'name-asc': 'acb', 'name-desc': 'bca', 'year-asc': 'acb', 'year-desc': 'cab',
    'studio-asc': 'abc', 'genre-asc': 'cab', featured: 'bac',
  })) {
    assert.equal(queryLibrary(items, { sort }).map(game => game.id).join(''), expected);
  }
  assert.equal(items.map(game => game.id).join(''), 'bac');
});

test('activity, search and genre compose without dropping games on reset', () => {
  const items = games.slice(0, 3);
  const counts = new Map([[items[1].id, { runs: 2, live: 1 }], [items[2].id, { replays: 1 }]]);
  for (const activity of ['runs', 'live']) {
    assert.deepEqual(queryLibrary(items, { search: 'QUEEN', activity, genre: items[1].genre }, counts), [items[1]]);
  }
  assert.deepEqual(queryLibrary(items, { activity: 'replays' }, counts), [items[2]]);
  assert.deepEqual(queryLibrary(items, { search: 'Queen', activity: 'replays' }, counts), []);
  assert.deepEqual(queryLibrary(items, {}, counts), items);
});
