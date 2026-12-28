import { displayName, editionLabel, queryLibrary, recentlyPlayed, referenceGridHeight, sharedCatalog } from './library-query.js';
import { artwork, bundledCounts, games, posterSizes } from './catalog.js';
import { broadcasting, publishedReplays, runId } from './replay-model.js';

export const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const $ = id => document.getElementById(id);
const find = selector => document.querySelector(selector);
const gamesById = new Map(games.map(game => [game.id, game]));
const slideId = () => new URLSearchParams(location.search).get('slide');
const slideUrl = id => './?slide=' + encodeURIComponent(id);

export function gameTitle(id, label) {
  const game = gamesById.get(id);
  return game ? displayName(game) : label ?? id.replaceAll('-', ' ').replace(/\b\w/g, c => c.toUpperCase());
}
export function gameUrl(game, tab = 'runs', run) {
  const query = new URLSearchParams();
  if (game) query.set('game', game);
  if (!local && tab === 'live') {
    if (!run) query.set('live', '1');
    tab = 'replays';
  }
  if (tab === 'live') query.set('watch', run || '');
  if (tab === 'replays' && run) query.set('run', run);
  return (tab === 'replays' ? './replays.html' : './') + (query.size ? '?' + query : '');
}
export async function recordings() {
  if (!local) return (await publishedReplays()).map(row => ({ ...row, live: broadcasting(row) }));
  const response = await fetch('./api/replays', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error('Recordings unavailable');
  return (await response.json()).filter(row => runId.test(row.id));
}
// The static build and development preview fill this from ScummWEB's manifest.
const artworkPreviews = {};

// ScummWEB home-shell/artwork-image-props.mjs and decorative-image.js, 9732e0b0.
function getArtworkPlaceholderStyle({ placeholder, width, height }) {
  if (!placeholder) return undefined;
  // The encoded preview rounds to whole pixels. Restore the source's exact
  // aspect ratio so background-size and object-fit calculate the same crop.
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><image width="100%" height="100%" preserveAspectRatio="none" href="data:image/webp;base64,${placeholder}"/></svg>`;
  return { "--artwork-placeholder": `url("data:image/svg+xml,${encodeURIComponent(svg)}")` };
}

function clearPlaceholder(image) {
  if (image?.complete && image.naturalWidth) image.dataset.artworkLoaded = "true";
}

function applyPreview(element, path) {
  const preview = getArtworkPlaceholderStyle(artworkPreviews[path] ?? {});
  if (!preview) return;
  element.classList.add('artwork-placeholder');
  element.style.setProperty('--artwork-placeholder', preview['--artwork-placeholder']);
  if (element instanceof HTMLImageElement) {
    element.addEventListener('load', () => clearPlaceholder(element), { once: true });
  }
}

const sources = set => set.split(', ').map(path => artwork + path).join(', ');
function picture(game, type, recent = false) {
  const hero = type === 'hero';
  const img = new Image();
  img.className = hero ? 'game-hero-image' : recent ? 'recent-game-cover' : 'poster-media-image';
  applyPreview(img, game[type]);
  img.alt = '';
  img.referrerPolicy = 'no-referrer';
  img.fetchPriority = hero ? 'high' : 'auto';
  img.loading = hero ? 'eager' : 'lazy';
  img.sizes = hero ? (game.heroSizes || 'max(103vw, 172svh)')
    : recent ? 'calc((min(25rem, 100vw - 3rem) - 1.5rem - 2px) * 0.42)' : posterSizes[game.posterSize ?? 0];
  // ScummWEB offers AVIF only when it covers every WebP resolution.
  const avif = game[type + 'Avif'];
  const wrapper = avif ? document.createElement('picture') : img;
  if (avif) {
    const source = document.createElement('source');
    source.type = 'image/avif';
    source.sizes = img.sizes;
    source.srcset = sources(avif);
    wrapper.append(source, img);
  }
  if (game[type + 'Set']) img.srcset = sources(game[type + 'Set']);
  if (hero) {
    if (game.heroImagePosition) img.style.setProperty('--hero-image-position', game.heroImagePosition);
    if (game.heroImageMobilePosition) img.style.setProperty('--hero-image-mobile-position', game.heroImageMobilePosition);
  } else {
    if (game.posterImagePosition) {
      img.style.setProperty('--artwork-fit', 'cover');
      img.style.setProperty('--artwork-position', game.posterImagePosition);
    }
  }
  img.onerror = () => {
    const source = wrapper.querySelector('source');
    if (source) source.remove();
    else wrapper.remove();
  };
  img.src = artwork + game[type];
  return wrapper;
}
export function gameHeader(id, tab, { label, count, live, demo = false, focused = false, fromFile = false } = {}) {
  const title = id ? gameTitle(id, label) : tab === 'live' ? 'Live runs' : 'Replays';
  document.title = title + ' · ScummBench';
  $('game-title').textContent = title;
  // Opening a local replay must not request artwork based on its contents.
  const game = fromFile ? undefined : gamesById.get(id);
  if ($('banner').dataset.game !== (game?.id ?? '')) {
    $('banner').querySelector('picture, img')?.remove();
    if (game) $('banner').prepend(picture(game, 'hero'));
    $('banner').dataset.game = game?.id ?? '';
  }
  document.body.classList.toggle('watching-run', focused);
  const nav = find('.game-tabs');
  const parent = find(focused ? '.banner-heading' : '.selection');
  if (nav.parentElement !== parent) parent.prepend(nav);
  $('runs-link').textContent = focused ? '‹ Back to runs' : 'Runs';
  $('runs-link').hidden = focused && !id;
  $('replays-link').hidden = focused && !fromFile;
  $('replays-link').textContent = count == null ? 'Replays' : 'Replays (' + count + ')';
  $('live-link').hidden = focused || demo;
  $('live-link').textContent = live == null ? 'Live' : 'Live (' + live + ')';
  for (const name of ['runs', 'replays', 'live']) {
    const link = $(name + '-link');
    link.href = gameUrl(id, name);
    if (!focused && tab === name) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function linkToHero(link, game, select) {
  link.href = slideUrl(game.id);
  link.onclick = event => {
    if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    history.pushState(null, '', link.href);
    select(game);
  };
}

function poster(game, select) {
  const entry = document.createElement('div');
  entry.className = 'poster-entry';
  const link = document.createElement('a');
  linkToHero(link, game, select);
  link.className = 'poster-card ' + (game.tone ?? 'tone-default');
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

// Adapted from ScummWEB's GameScreenshots. Load the strip only near the viewport.
function mountScreenshots() {
  const section = $('game-screenshots'), strip = find('.game-screenshot-strip');
  const viewer = $('game-screenshot-viewer'), frame = find('.game-screenshot-viewer-image');
  const cue = find('.hero-scroll-cue');
  let shots, title, current;
  function imageAt(index, full) {
    const shot = shots[index];
    const img = new Image(shot.width, shot.height);
    applyPreview(img, shot.src);
    img.alt = title + ' screenshot ' + (index + 1);
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    if (!full) {
      img.loading = 'lazy';
      img.sizes = '(max-width: 48rem) 9rem, calc((min(100vw, 100rem) - 8.5rem) / 3)';
      if (shot.srcSet) img.srcset = sources(shot.srcSet);
    }
    img.src = artwork + shot.src;
    return img;
  }
  function loadStrip() {
    observer?.disconnect();
    Array.from(strip.children).forEach((button, index) => {
      if (!button.firstChild) {
        button.append(imageAt(index, false));
        button.style.removeProperty('--artwork-placeholder');
      }
    });
  }
  const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) loadStrip();
  }, { rootMargin: '0px 0px 32px' }) : null;
  function display(index) {
    strip.children[current]?.setAttribute('aria-expanded', 'false');
    current = (index + shots.length) % shots.length;
    strip.children[current].setAttribute('aria-expanded', 'true');
    const shot = shots[current];
    frame.style.setProperty('--gallery-aspect', shot.width + ' / ' + shot.height);
    frame.replaceChildren(imageAt(current, true));
    $('shot-count').textContent = (current + 1) + ' / ' + shots.length;
    viewer.hidden = false;
  }
  function close() {
    viewer.hidden = true;
    frame.replaceChildren();
    strip.children[current].setAttribute('aria-expanded', 'false');
    strip.children[current].focus();
  }
  $('shot-prev').onclick = () => display(current - 1);
  $('shot-next').onclick = () => display(current + 1);
  $('shot-close').onclick = close;
  viewer.onkeydown = event => {
    if (event.key === 'Escape') close();
    else if (event.key === 'ArrowLeft') display(current - 1);
    else if (event.key === 'ArrowRight') display(current + 1);
    else return;
    event.preventDefault();
  };
  return game => {
    observer?.disconnect();
    viewer.hidden = true;
    frame.replaceChildren();
    current = undefined;
    shots = game.screenshots ?? [];
    title = game.screenshotSourceTitle || displayName(game);
    section.hidden = !shots.length;
    cue.href = shots.length ? '#game-screenshots' : '#library';
    cue.querySelector('span').textContent = shots.length ? 'Scroll for screenshots & more games' : 'Browse game library';
    $('screenshot-heading').textContent = game.screenshotSourceTitle ? 'Screenshots from the full game' : 'Screenshots';
    viewer.setAttribute('aria-label', title + ' screenshot viewer');
    strip.replaceChildren(...shots.map((shot, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'game-screenshot-thumb';
      applyPreview(button, shot.src);
      button.setAttribute('aria-label', 'View ' + title + ' screenshot ' + (index + 1));
      button.setAttribute('aria-controls', viewer.id);
      button.setAttribute('aria-expanded', 'false');
      button.onclick = () => {
        display(index);
        viewer.scrollIntoView({ behavior: 'instant', block: 'start' });
        viewer.focus({ preventScroll: true });
      };
      return button;
    }));
    strip.scrollLeft = 0;
    if (shots.length && observer) observer.observe(strip);
    else loadStrip();
  };
}

// ScummWEB's Recently Played rail, backed by the dashboard results feed.
function mountRecent(select, motion) {
  const rail = $('recently-played-rail');
  const previous = $('recent-prev'), next = $('recent-next');
  const date = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' });
  function update() {
    previous.disabled = rail.scrollLeft <= 1;
    next.disabled = rail.scrollLeft + rail.clientWidth >= rail.scrollWidth - 1;
    previous.parentElement.hidden = previous.disabled && next.disabled;
  }
  const observer = new ResizeObserver(update);
  observer.observe(rail);
  rail.addEventListener('scroll', update, { passive: true });
  function move(direction) {
    const step = rail.firstElementChild.getBoundingClientRect().width + parseFloat(getComputedStyle(rail).columnGap);
    rail.scrollBy({ left: direction * step, behavior: motion.matches ? 'instant' : 'smooth' });
  }
  previous.onclick = () => move(-1);
  next.onclick = () => move(1);
  let signature;
  return (results, library, rows) => {
    const recent = recentlyPlayed(results, rows);
    const key = JSON.stringify(recent);
    if (key === signature) return;
    signature = key;
    // A deep link can reach the grid before the first results arrive.
    const grid = $('library');
    const before = grid.getBoundingClientRect().top;
    const readingLibrary = before <= parseFloat(getComputedStyle(grid).scrollMarginTop) + 1;
    $('recent-games').hidden = !recent.length;
    rail.replaceChildren(...recent.map(({ id, count, progress, date: day }) => {
      const game = library.get(id);
      const card = $('recent-card').content.firstElementChild.cloneNode(true);
      const get = selector => card.querySelector(selector);
      const name = displayName(game);
      card.setAttribute('aria-label', name);
      if (game.poster) get('.recent-game-details').prepend(picture(game, 'poster', true));
      else get('.recent-game-details').style.gridTemplateColumns = '1fr';
      get('h3').textContent = name;
      linkToHero(get('.recent-game-title'), game, select);
      get('.recent-count').textContent = count;
      get('time').dateTime = day;
      get('time').textContent = date.format(new Date(day));
      if (progress == null) get('.recent-progress-value').hidden = true;
      else {
        get('progress').value = progress;
        get('.recent-progress-value span').textContent = progress + '% reached';
      }
      get('.launch-button').href = gameUrl(id);
      get('.launch-button').setAttribute('aria-label', 'View runs for ' + name);
      return card;
    }));
    update();
    if (readingLibrary) {
      const shift = grid.getBoundingClientRect().top - before;
      if (shift) window.scrollBy({ top: shift, behavior: 'instant' });
    }
  };
}

function watchLibrary(update) {
  if (local) {
    let loading = false;
    async function refresh() {
      if (document.hidden || loading) return;
      loading = true;
      try {
        const response = await fetch('./api/library', { cache: 'no-store' });
        if (response.ok) {
          const ids = await response.json();
          update(ids ? new Set(ids) : null);
        }
      } catch { /* A missing drive does not affect the results feed. */ }
      finally { loading = false; }
    }
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    refresh();
    return;
  }
  if (location.origin !== 'https://scummbench.tsilva.eu') return;
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.title = 'ScummWEB library connection';
  frame.referrerPolicy = 'no-referrer';
  frame.src = 'https://scummweb.tsilva.eu/scummbench-library';
  window.addEventListener('message', event => {
    const ids = sharedCatalog(event, frame.contentWindow, gamesById);
    if (ids !== undefined) update(ids);
  });
  document.body.append(frame);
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
  const screenshots = mountScreenshots();
  const recent = mountRecent(selectPoster, motion);
  let selected = gamesById.get(slideId()) ?? games[0];
  let paused = motion.matches, pointer = false, focus = false;
  let progress = find('.hero-carousel-ring-progress');
  let titles = games, collection, mine = false;
  const scope = $('my-games');
  function visibleTitles() {
    if (!mine) return titles;
    const visible = titles.filter(game => collection.has(game.id));
    if (local) {
      const known = new Set(visible.map(game => game.id));
      for (const id of collection) if (!known.has(id)) visible.push({ id, title: gameTitle(id) });
    }
    return visible;
  }
  const carousel = () => mine ? games.filter(game => collection.has(game.id)) : games;
  const cards = new Map();
  const byGame = new Map();
  // Match ScummWEB's gradient canvas without rendering a second library.
  // The hero, screenshots and recent games can all change the grid's offset.
  function sizeBackground() {
    const rect = grid.getBoundingClientRect();
    if (!rect.width) return;
    const style = getComputedStyle(grid);
    const columns = style.gridTemplateColumns.split(' ').length;
    const count = bundledCounts[$('genre').value] ?? bundledCounts[''];
    const autoFit = !matchMedia('(min-width: 64rem)').matches;
    const height = referenceGridHeight(rect.width, columns, parseFloat(style.rowGap), count, autoFit);
    const bottom = parseFloat(style.paddingBottom) + parseFloat(getComputedStyle(grid.closest('.section-stack')).paddingBottom);
    document.body.style.setProperty('--library-end', (rect.top + scrollY + height + bottom) + 'px');
  }
  const background = new ResizeObserver(sizeBackground);
  background.observe($('home'));
  background.observe(grid);
  function counts() {
    const id = selected.id;
    const { live, runs } = byGame.get(id) ?? {};
    const link = $('view-runs');
    link.classList.toggle('game-unavailable', !runs);
    if (runs) {
      link.href = gameUrl(id);
      link.removeAttribute('aria-disabled');
      $('runs-label').textContent = 'View runs (' + runs + ')';
    } else {
      link.removeAttribute('href');
      link.setAttribute('aria-disabled', 'true');
      $('runs-label').textContent = runs === 0 ? 'No runs yet' : 'View runs';
    }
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
    const slides = carousel();
    if (!slides.length) return;
    const index = slides.indexOf(selected);
    const start = index < 0 && step < 0 ? 0 : index;
    const game = slides[(start + step + slides.length) % slides.length];
    if (manual || slideId()) history.replaceState(null, '', slideUrl(game.id));
    showHero(game, manual);
    if (manual) window.scrollTo({ top: 0, behavior: 'instant' });
  }
  function selectPoster(game) {
    showHero(game, true);
    $('hero-title').focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: motion.matches ? 'instant' : 'smooth' });
  }
  function showHero(game, manual) {
    cards.get(selected.id)?.firstElementChild.removeAttribute('aria-current');
    selected = game;
    if (manual) cards.get(game.id)?.firstElementChild.setAttribute('aria-current', 'page');
    screenshots(game);
    const slides = carousel();
    const index = slides.indexOf(game);
    if (manual) {
      paused = true;
      footer.removeAttribute('data-library');
    }
    const next = progress.cloneNode();
    progress.replaceWith(next);
    progress = next;
    progress.onanimationend = () => slide(1);
    const name = displayName(game);
    scene.classList.toggle('has-long-title', name.length > 38);
    const art = find('.game-hero-artwork');
    if (game.hero) art.replaceChildren(picture(game, 'hero'));
    else art.replaceChildren();
    $('hero-title').textContent = name;
    $('hero-title').href = gameUrl(game.id);
    const parts = game.tags?.split(' · ') ?? [];
    const edition = parts.splice(game.year ? 2 : 1).join(' · ');
    const meta = find('.game-hero-meta');
    meta.replaceChildren(...parts.map(textContent => Object.assign(document.createElement('li'), { textContent })));
    if (edition) meta.append(Object.assign(document.createElement('li'),
      { className: 'hero-edition', title: edition, textContent: edition }));
    find('.game-hero-summary').textContent = game.summary ?? '';
    // Results and replay feeds can contain titles outside the artwork catalog.
    $('slide-count').textContent = index < 0 ? '' : (index + 1) + '/' + slides.length;
    find('.hero-carousel-announcement').textContent = index < 0 ? name : name + ', slide ' + (index + 1) + ' of ' + slides.length;
    counts();
    schedule();
  }
  function filter() {
    const search = $('search').value, genre = $('genre').value;
    const activity = $('activity').value, sort = $('sort').value;
    const available = visibleTitles();
    const list = queryLibrary(available, { search, genre, activity, sort }, byGame);
    const filtered = !!(search.trim() || activity || genre || sort !== 'featured');
    toggle.dataset.filtered = String(filtered);
    status.hidden = !filtered && $('filters').hidden;
    status.textContent = 'Showing ' + list.length + ' of ' + available.length + ' games';
    find('.library-empty').hidden = !!list.length;
    $('open-tile').hidden = filtered;
    const nodes = list.map(game => {
      if (!cards.has(game.id)) cards.set(game.id, poster(game, selectPoster));
      return cards.get(game.id);
    });
    if (grid.children.length !== nodes.length + 1 || nodes.some((node, i) => node !== grid.children[i + 1])) {
      grid.replaceChildren($('open-tile'), ...nodes);
    }
  }
  function setScope(enabled) {
    mine = enabled;
    scope.setAttribute('aria-pressed', String(mine));
    const slides = carousel();
    const current = slides.includes(selected) ? selected : slides[0];
    if (current && !slideId()) showHero(current, false);
    filter();
  }
  scope.onclick = () => setScope(!mine);
  watchLibrary(ids => {
    if (collection && ids && collection.size === ids.size && [...collection].every(id => ids.has(id))) return;
    if (!collection && !ids) return;
    const connected = Boolean(collection);
    collection = ids;
    scope.hidden = !ids;
    $('manage-games').textContent = ids ? 'Manage in ScummWEB ↗' : 'Connect ScummWEB ↗';
    scope.textContent = (local ? 'Installed' : 'My games') + ' (' + (ids?.size ?? 0) + ')';
    setScope(Boolean(ids && (!connected ? !local : mine)));
  });
  function scroll() { nav.toggleAttribute('data-scrolled', scrollY > 24); schedule(); }
  for (const genre of [...new Set(games.map(game => game.genre))].sort()) $('genre').add(new Option(genre, genre));
  $('activity').querySelector('[value="replays"]').disabled = true;
  $('activity').add(new Option('Live now', 'live'));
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
  $('filters').oninput = event => {
    filter();
    if (event.target === $('genre')) sizeBackground();
  };
  $('reset').onclick = () => {
    for (const input of $('filters').querySelectorAll('input,select')) input.value = input.id === 'sort' ? 'featured' : '';
    filter();
    sizeBackground();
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
  $('library-link').href = '#library';
  window.addEventListener('popstate', () => {
    const id = slideId();
    // In-page anchors must not reset an automatically advanced slideshow.
    if (!id) return;
    const game = titles.find(item => item.id === id);
    if (game && game.id !== selected.id) showHero(game, true);
  });
  filter();
  showHero(selected, gamesById.has(slideId()));
  if (location.hash === '#library') $('library').scrollIntoView({ behavior: 'instant' });
  scroll();
  return (data, rows) => {
    const results = data?.games ?? [];
    const liveHeadless = rows?.filter(row => (!local || row.headless) && row.live) ?? [];
    const active = local ? results.reduce((sum, game) => sum + game.benchmarks.reduce((total, version) =>
      total + version.runs.filter(run => run.live).length, 0), liveHeadless.length) : liveHeadless.length;
    $('all-live').href = gameUrl(null, 'live');
    $('all-live').hidden = !active;
    $('all-live').textContent = 'Live (' + active + ')';
    $('activity').querySelector('[value="replays"]').disabled = !rows;
    const library = new Map(games.map(game => [game.id, game]));
    for (const { id, label } of [...results, ...(rows ?? []).map(row => ({ id: row.game }))]) {
      if (!library.has(id)) library.set(id, gamesById.get(id) ?? { id, title: gameTitle(id, label) });
    }
    titles = [...library.values()];
    for (const { id } of titles) {
      const runs = results.find(item => item.id === id)?.benchmarks.flatMap(item => item.runs) ?? [];
      const entries = rows?.filter(row => row.game === id) ?? [];
      const count = new Set([...runs, ...entries].map(row => row.id)).size;
      byGame.set(id, { live: local ? runs.filter(run => run.live).length + liveHeadless.filter(row => row.game === id).length : entries.filter(row => row.live).length,
        runs: data || count ? count : undefined, replays: entries.filter(row => row.playable !== false).length });
    }
    recent(results, library, rows);
    const requested = library.get(slideId());
    if (requested && requested.id !== selected.id) showHero(requested, true);
    else counts();
    filter();
  };
}

// Shared by the library, live dashboard and standalone replay page.
// Follow ScummWEB's settings drawer without depending on its React runtime.
function mountSettings() {
  const trigger = document.createElement('button');
  trigger.className = 'nav-icon-link settings-trigger';
  trigger.title = 'Settings';
  trigger.setAttribute('aria-label', 'Settings');
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-controls', 'site-settings');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M10 2h4l.6 2.4 1.6.7 2.1-1.3 2.9 2.9-1.3 2.1.7 1.6L23 11v3l-2.4.6-.7 1.6 1.3 2.1-2.9 2.9-2.1-1.3-1.6.7L14 23h-4l-.6-2.4-1.6-.7-2.1 1.3-2.9-2.9 1.3-2.1-.7-1.6L1 14v-3l2.4-.6.7-1.6-1.3-2.1 2.9-2.9 2.1 1.3 1.6-.7Z" />
    <circle cx="12" cy="12" r="3.5"/></svg>`;
  find('.nav-actions').append(trigger);

  const dialog = document.createElement('dialog');
  dialog.id = 'site-settings';
  dialog.className = 'settings-drawer';
  dialog.setAttribute('aria-labelledby', 'settings-title');
  dialog.innerHTML = `<div class="settings-content">
    <header class="settings-heading">
      <h2 id="settings-title">Settings</h2>
      <button class="settings-close" aria-label="Close settings" autofocus>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M6 18 18 6"/></svg>
      </button>
    </header>
    <div class="settings-body">
      <details open>
        <summary class="settings-section-heading">
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M12 17v4M8 21h8"/></svg>
          <span>Display</span>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>
        </summary>
        <label class="settings-switch">
          <strong id="crt-title">CRT mode</strong>
          <span id="crt-description">Show a curved frame and scanlines on live games and replays.</span>
          <input type="checkbox" role="switch" aria-labelledby="crt-title" aria-describedby="crt-description">
        </label>
      </details>
      <footer class="settings-privacy"></footer>
    </div>
  </div>`;
  document.body.append(dialog);
  // The production analytics script mounts its opt-in button in the
  // first footer. Move the original control if it ran before this module.
  const preference = document.querySelector('.site-analytics-preference');
  if (preference) dialog.querySelector('.settings-privacy').append(preference);

  const key = 'scummbench.screenStyle';
  const crt = dialog.querySelector('input');
  function apply(value) {
    const style = value === 'normal' ? 'normal' : 'crt';
    document.documentElement.dataset.screenStyle = style;
    crt.checked = style === 'crt';
  }
  let saved;
  try { saved = localStorage.getItem(key); } catch { /* Storage is optional. */ }
  apply(saved);
  crt.onchange = () => {
    const style = crt.checked ? 'crt' : 'normal';
    apply(style);
    try { localStorage.setItem(key, style); } catch { /* Keep this page's choice. */ }
  };
  window.addEventListener('storage', event => { if (event.key === key) apply(event.newValue); });

  function alignCloseButton() {
    const { left, width, top, height } = trigger.getBoundingClientRect();
    dialog.style.setProperty('--close-right', dialog.offsetLeft + dialog.offsetWidth - left - width / 2 + 'px');
    dialog.style.setProperty('--close-top', top + height / 2 + 'px');
  }
  trigger.onclick = () => {
    dialog.showModal();
    trigger.setAttribute('aria-expanded', 'true');
    alignCloseButton();
    window.addEventListener('resize', alignCloseButton);
  };
  dialog.querySelector('.settings-close').onclick = () => dialog.close();
  dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
  dialog.onclose = () => {
    window.removeEventListener('resize', alignCloseButton);
    trigger.setAttribute('aria-expanded', 'false');
    trigger.focus({ preventScroll: true });
  };
}
mountSettings();
