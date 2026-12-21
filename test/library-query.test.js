import { test } from 'node:test';
import assert from 'node:assert/strict';
import { games } from '../web/catalog.js';
import { displayName, editionLabel, queryLibrary } from '../web/library-query.js';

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
