import { artwork, games } from './catalog.js';
import { publishedReplays, runId } from './replay-model.js';

export const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const $ = id => document.getElementById(id);
const find = selector => document.querySelector(selector);
const gamesById = new Map(games.map(game => [game.id, game]));
const params = new URLSearchParams(location.search);
const queen = 'flight-of-the-amazon-queen';

export function gameTitle(id, label) {
  return gamesById.get(id)?.title ?? label ?? id.replaceAll('-', ' ').replace(/\b\w/g, c => c.toUpperCase());
}
export function gameUrl(game, tab = 'runs', run) {
  const query = new URLSearchParams();
  if (game) query.set('game', game);
  if (tab === 'live') query.set('watch', run || '');
  if (tab === 'replays' && run) query.set('run', run);
  return (tab === 'replays' ? './replays.html' : './') + (query.size ? '?' + query : '');
}
export async function recordings() {
  if (!local) return publishedReplays();
  const response = await fetch('./api/replays', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error('Recordings unavailable');
  return (await response.json()).filter(row => runId.test(row.id));
}
function picture(game, type) {
  const hero = type === 'hero';
  const img = new Image();
  img.className = hero ? 'game-hero-image' : 'poster-media-image';
  img.alt = '';
  img.referrerPolicy = 'no-referrer';
  img.fetchPriority = hero ? 'high' : 'auto';
  img.loading = hero ? 'eager' : 'lazy';
  img.sizes = hero ? '100vw' : '(min-width: 94rem) 267px, (min-width: 64rem) 19vw, (min-width: 40rem) 28vw, 48vw';
  if (game[type + 'Set']) img.srcset = game[type + 'Set'].split(', ').map(path => artwork + path).join(', ');
  if (hero) {
    if (game.heroImagePosition) img.style.setProperty('--hero-image-position', game.heroImagePosition);
    if (game.heroImageMobilePosition) img.style.setProperty('--hero-image-mobile-position', game.heroImageMobilePosition);
  } else {
    if (game.posterImagePosition) {
      img.style.setProperty('--artwork-fit', 'cover');
      img.style.setProperty('--artwork-position', game.posterImagePosition);
    }
    img.onload = () => { img.style.backgroundImage = 'url("' + img.currentSrc + '")'; };
  }
  img.onerror = () => img.remove();
  img.src = artwork + game[type];
  return img;
}
export function gameHeader(id, tab, { label, count, live, demo = false } = {}) {
  const title = id ? gameTitle(id, label) : tab === 'live' ? 'Live runs' : 'Replays';
  document.title = title + ' · ScummBench';
  $('game-title').textContent = title;
  const game = gamesById.get(id);
  if ($('banner').dataset.game !== id) {
    $('banner').querySelector('img')?.remove();
    if (game) $('banner').prepend(picture(game, 'hero'));
    $('banner').dataset.game = id || '';
  }
  $('replays-link').textContent = count == null ? 'Replays' : 'Replays (' + count + ')';
  $('live-link').hidden = !local || demo;
  $('live-link').textContent = live == null ? 'Live' : 'Live (' + live + ')';
  for (const name of ['runs', 'replays', 'live']) {
    const link = $(name + '-link');
    link.href = gameUrl(id, name);
    if (tab === name) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function poster(game) {
  const entry = document.createElement('div');
  entry.className = 'poster-entry';
  const link = document.createElement('a');
  link.href = gameUrl(game.id);
  link.className = 'poster-card ' + (game.id === 'dreamweb' ? 'tone-dreamweb' : 'tone-default');
  const media = document.createElement('span');
  media.className = 'poster-media';
  if (game.poster) media.append(picture(game, 'poster'));
  const overlay = document.createElement('span');
  overlay.className = 'poster-overlay';
  const title = document.createElement('span');
  title.className = 'poster-title';
  title.textContent = game.title;
  overlay.append(title);
  link.append(media, overlay);
  entry.append(link);
  return entry;
}

export function mountLibrary() {
  $('home').hidden = false;
  const nav = find('.dashboard-nav');
  const scene = find('.game-hero-scene');
  const toggle = find('.library-toggle');
  const grid = find('.poster-grid');
  const status = find('.library-results');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  let index = games.findIndex(game => game.id === (params.get('slide') || queen));
  if (index < 0) index = 0;
  let playing = !motion.matches, timer, replayRows;
  let titles = games;
  const cards = new Map();
  const byGame = new Map();
  function counts() {
    const id = games[index].id;
    const { live, replays } = byGame.get(id) ?? {};
    $('replay-label').textContent = replayRows ? 'Replays (' + replays + ')' : 'Replays';
    $('view-live').hidden = !live;
    $('view-live').href = gameUrl(id, 'live');
    $('view-live').textContent = live + (live === 1 ? ' live run →' : ' live runs →');
  }
  function schedule() {
    clearTimeout(timer);
    $('rotate').textContent = playing ? 'Ⅱ' : '▶';
    $('rotate').setAttribute('aria-label', playing ? 'Pause slideshow' : 'Play slideshow');
    if (playing && !document.hidden && scrollY < 100 && !scene.querySelector('.game-hero-content:focus-within, .hero-actions:hover')) {
      timer = setTimeout(() => slide(1), 10000);
    }
  }
  function slide(step) {
    index = (index + step + games.length) % games.length;
    const game = games[index];
    scene.classList.toggle('has-long-title', game.title.length > 38);
    find('.game-hero-artwork').replaceChildren(picture(game, 'hero'));
    $('hero-title').textContent = game.title;
    $('hero-title').href = $('view-runs').href = gameUrl(game.id);
    $('view-replays').href = gameUrl(game.id, 'replays');
    find('.game-hero-meta').replaceChildren(...game.tags.split(' · ').map(textContent =>
      Object.assign(document.createElement('li'), { textContent })));
    find('.game-hero-summary').textContent = game.summary;
    find('.hero-carousel-count').textContent = (index + 1) + '/' + games.length;
    counts();
    schedule();
  }
  function filter() {
    const query = $('search').value.trim().toLowerCase(), genre = $('genre').value;
    const activity = $('activity').value, sort = $('sort').value;
    const list = titles.filter(game => game.title.toLowerCase().includes(query)
      && (!genre || genre === game.genre) && (!activity || byGame.get(game.id)?.[activity]));
    if (sort === 'title') list.sort((a, b) => a.title.localeCompare(b.title));
    if (sort === 'newest' || sort === 'oldest') list.sort((a, b) =>
      Number(!a.year) - Number(!b.year) || (Number(a.year) - Number(b.year)) * (sort === 'oldest' ? 1 : -1));
    const filtered = !!(query || activity || genre || sort !== 'featured');
    toggle.dataset.filtered = String(filtered);
    status.hidden = !filtered;
    status.textContent = list.length + (list.length === 1 ? ' game' : ' games');
    $('open-tile').hidden = filtered;
    const nodes = list.map(game => {
      if (!cards.has(game.id)) cards.set(game.id, poster(game));
      return cards.get(game.id);
    });
    if (grid.children.length !== nodes.length + 1 || nodes.some((node, i) => node !== grid.children[i + 1])) {
      grid.replaceChildren($('open-tile'), ...nodes);
    }
  }
  function scroll() { nav.toggleAttribute('data-scrolled', scrollY > 24); schedule(); }
  for (const genre of [...new Set(games.map(game => game.genre))].sort()) $('genre').add(new Option(genre, genre));
  $('activity').querySelector('[value="replays"]').disabled = true;
  if (local) $('activity').add(new Option('Live now', 'live'));
  toggle.onclick = () => {
    $('filters').hidden = !$('filters').hidden;
    toggle.setAttribute('aria-expanded', String(!$('filters').hidden));
  };
  $('filters').oninput = filter;
  $('reset').onclick = () => {
    for (const input of $('filters').querySelectorAll('input,select')) input.value = input.id === 'sort' ? 'featured' : '';
    filter();
  };
  $('prev').onclick = () => slide(-1);
  $('next').onclick = () => slide(1);
  $('rotate').onclick = () => { playing = !playing; schedule(); };
  motion.onchange = () => { playing = !motion.matches; schedule(); };
  for (const event of ['pointerenter', 'pointerleave']) find('.hero-actions').addEventListener(event, schedule);
  scene.addEventListener('focusin', schedule);
  scene.addEventListener('focusout', () => queueMicrotask(schedule));
  document.addEventListener('visibilitychange', schedule);
  window.addEventListener('scroll', scroll, { passive: true });
  slide(0);
  filter();
  if (location.hash === '#library') $('library').scrollIntoView({ behavior: 'instant' });
  scroll();
  return (data, rows) => {
    const results = data.games;
    const active = local ? results.reduce((sum, game) => sum + game.benchmarks.reduce((total, version) =>
      total + version.runs.filter(run => run.live).length, 0), 0) : 0;
    $('all-live').hidden = !active;
    $('all-live').textContent = 'Live (' + active + ')';
    replayRows = rows;
    $('activity').querySelector('[value="replays"]').disabled = !rows;
    const library = new Map(games.map(game => [game.id, game]));
    for (const { id, label } of [...results, ...(rows ?? []).map(row => ({ id: row.game }))]) {
      if (!library.has(id)) library.set(id, gamesById.get(id) ?? { id, title: gameTitle(id, label) });
    }
    titles = [...library.values()];
    for (const { id } of titles) {
      const runs = results.find(item => item.id === id)?.benchmarks.flatMap(item => item.runs) ?? [];
      byGame.set(id, { live: local ? runs.filter(run => run.live).length : 0,
        runs: runs.length, replays: rows?.filter(row => row.game === id).length ?? 0 });
    }
    counts();
    filter();
  };
}
