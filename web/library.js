import { displayName, editionLabel, queryLibrary } from './library-query.js';
import { artwork, games } from './catalog.js';
import { publishedReplays, runId } from './replay-model.js';

export const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const $ = id => document.getElementById(id);
const find = selector => document.querySelector(selector);
const gamesById = new Map(games.map(game => [game.id, game]));
const params = new URLSearchParams(location.search);

export function gameTitle(id, label) {
  const game = gamesById.get(id);
  return game ? displayName(game) : label ?? id.replaceAll('-', ' ').replace(/\b\w/g, c => c.toUpperCase());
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
  img.sizes = hero ? (game.heroSizes || 'max(103vw, 172svh)') : '(min-width: 94rem) 267px, (min-width: 64rem) 19vw, (min-width: 40rem) 28vw, 48vw';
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
  const edition = editionLabel(game);
  if (edition) {
    const badge = document.createElement('span');
    badge.className = 'poster-edition';
    badge.textContent = edition;
    overlay.append(badge);
  }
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
  const mobile = matchMedia('(max-width: 48rem)');
  const footer = find('.hero-footer');
  const requested = games.findIndex(game => game.id === params.get('slide'));
  let index = Math.max(0, requested);
  let paused = motion.matches || requested >= 0, pointer = false, focus = false, replayRows;
  let progress = find('.hero-carousel-ring-progress');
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
  // The ScummWEB progress ring is the clock. Pausing preserves elapsed time.
  function schedule() {
    const running = !paused && !mobile.matches && !document.hidden && !pointer && !focus && scrollY < 100;
    progress.style.animationPlayState = running ? 'running' : 'paused';
    $('rotate').toggleAttribute('data-paused', paused);
    $('rotate').setAttribute('aria-label', paused ? 'Resume slideshow' : 'Pause slideshow');
    find('.hero-carousel-count').setAttribute('aria-live', paused ? 'polite' : 'off');
  }
  function slide(step, manual = false) {
    index = (index + step + games.length) % games.length;
    const game = games[index];
    if (manual) {
      paused = true;
      footer.removeAttribute('data-library');
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
    const next = progress.cloneNode();
    progress.replaceWith(next);
    progress = next;
    progress.onanimationend = () => slide(1);
    const name = displayName(game);
    scene.classList.toggle('has-long-title', name.length > 38);
    find('.game-hero-artwork').replaceChildren(picture(game, 'hero'));
    $('hero-title').textContent = name;
    $('hero-title').href = $('view-runs').href = gameUrl(game.id);
    $('view-replays').href = gameUrl(game.id, 'replays');
    const parts = game.tags.split(' · ');
    const edition = parts.splice(game.year ? 2 : 1).join(' · ');
    const meta = find('.game-hero-meta');
    meta.replaceChildren(...parts.map(textContent => Object.assign(document.createElement('li'), { textContent })));
    if (edition) meta.append(Object.assign(document.createElement('li'),
      { className: 'hero-edition', title: edition, textContent: edition }));
    find('.game-hero-summary').textContent = game.summary;
    $('slide-count').textContent = (index + 1) + '/' + games.length;
    find('.hero-carousel-announcement').textContent = name + ', slide ' + (index + 1) + ' of ' + games.length;
    counts();
    schedule();
  }
  function filter() {
    const search = $('search').value, genre = $('genre').value;
    const activity = $('activity').value, sort = $('sort').value;
    const list = queryLibrary(titles, { search, genre, activity, sort }, byGame);
    const filtered = !!(search.trim() || activity || genre || sort !== 'featured');
    toggle.dataset.filtered = String(filtered);
    status.hidden = !filtered && $('filters').hidden;
    status.textContent = 'Showing ' + list.length + ' of ' + titles.length + ' games';
    find('.library-empty').hidden = !!list.length;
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
    toggle.lastElementChild.classList.toggle('is-open', !$('filters').hidden);
    filter();
  };
  $('filters').onkeydown = event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      toggle.click();
      toggle.focus();
    }
  };
  $('filters').oninput = filter;
  $('reset').onclick = () => {
    for (const input of $('filters').querySelectorAll('input,select')) input.value = input.id === 'sort' ? 'featured' : '';
    filter();
  };
  $('prev').onclick = () => slide(-1, true);
  $('next').onclick = () => slide(1, true);
  $('rotate').onclick = () => { paused = !paused; schedule(); };
  motion.onchange = () => { paused = motion.matches; schedule(); };
  mobile.onchange = schedule;
  scene.onpointerover = event => {
    pointer = event.pointerType === 'mouse' && !event.target.closest('.hero-carousel-controls');
    schedule();
  };
  scene.onpointerleave = () => { pointer = false; schedule(); };
  scene.addEventListener('focusin', event => { focus = !event.target.closest('.hero-carousel-controls'); schedule(); });
  scene.addEventListener('focusout', () => { focus = false; schedule(); });
  document.addEventListener('visibilitychange', schedule);
  window.addEventListener('scroll', scroll, { passive: true });
  slide(0, requested >= 0);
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
