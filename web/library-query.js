// ScummWEB always includes its add-game tile. A short filtered grid can
// collapse unused auto-fit columns, so size the reference grid independently.
export function referenceGridHeight(width, columns, gap, gameCount, autoFit) {
  const tiles = gameCount + 1;
  const tracks = autoFit ? Math.min(columns, tiles) : columns;
  const rows = Math.ceil(tiles / tracks);
  const posterWidth = (width - (tracks - 1) * gap) / tracks;
  return rows * posterWidth * 4 / 3 + (rows - 1) * gap;
}

// ScummWEB lib/game-title-sort.mjs, revision 9732e0b03ef7a32313010f6344e169d828941aa9.
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

// Sort-only aliases for installments whose published titles omit their number
// or put the series name elsewhere. Display titles and route slugs stay intact.
const sortTitles = new Map([
  ["Space Quest: The Sarien Encounter", "Space Quest 1: The Sarien Encounter"],
  ["King's Quest: Quest for the Crown", "King's Quest 1: Quest for the Crown"],
  ["Police Quest: In Pursuit of the Death Angel", "Police Quest 1: In Pursuit of the Death Angel"],
  ["Leisure Suit Larry in the Land of the Lounge Lizards", "Leisure Suit Larry 1: In the Land of the Lounge Lizards"],
  ["Broken Sword: The Shadow of the Templars", "Broken Sword 1: The Shadow of the Templars"],
  ["EcoQuest: The Search for Cetus", "EcoQuest 1: The Search for Cetus"],
  ["Elvira: Mistress of the Dark", "Elvira 1: Mistress of the Dark"],
  ["Gabriel Knight: Sins of the Fathers", "Gabriel Knight 1: Sins of the Fathers"],
  ["The Beast Within: A Gabriel Knight Mystery", "Gabriel Knight 2: The Beast Within"],
  ["Hugo's House of Horrors", "Hugo 1: House of Horrors"],
  ["The Secret of Monkey Island", "Monkey Island 1: The Secret of Monkey Island"],
  ["The Curse of Monkey Island", "Monkey Island 3: The Curse of Monkey Island"],
  ["Escape from Monkey Island", "Monkey Island 4: Escape from Monkey Island"],
  ["Laura Bow: The Colonel's Bequest", "Laura Bow 1: The Colonel's Bequest"],
  ["Manhunter: New York", "Manhunter 1: New York"],
  ["Freddi Fish and the Case of the Missing Kelp Seeds", "Freddi Fish 1: The Case of the Missing Kelp Seeds"],
  ["Pajama Sam: No Need to Hide When It's Dark Outside", "Pajama Sam 1: No Need to Hide When It's Dark Outside"],
  ['Spy Fox in "Dry Cereal"', 'Spy Fox 1: "Dry Cereal"'],
  ['Spy Fox: "Operation Ozone"', 'Spy Fox 3: "Operation Ozone"'],
  ["The Legend of Kyrandia", "The Legend of Kyrandia 1"],
  ["The Legend of Kyrandia: Hand of Fate", "The Legend of Kyrandia 2: Hand of Fate"],
  ["The Legend of Kyrandia: Book 3 - Malcolm's Revenge", "The Legend of Kyrandia 3: Malcolm's Revenge"],
  ["Gobliiins", "Goblins 1"],
  ["Gobliins 2: The Prince Buffoon", "Goblins 2: The Prince Buffoon"],
  ["Goblins Quest 3", "Goblins 3"],
  ["Riven: The Sequel to Myst", "Myst 2: Riven"],
]);

const romanValues = { I: 1, V: 5, X: 10 };

export function titleSortKey(title) {
  const text = String(title || "");
  const baseTitle = text.replace(/\s+\(Demo\)$/, "");
  const alias = sortTitles.get(baseTitle);
  const key = alias ? alias + text.slice(baseTitle.length) : text;
  // Recognize canonical chapter numerals I–XXXIX at the end of a title or
  // before a subtitle/edition. Do not reinterpret words or the pronoun "I".
  return key.replace(/\s+(X{0,3}(?:IX|IV|V?I{0,3}))(?=$|:|\.\d|\s+[-–—(])/g, (match, roman) => {
    if (!roman) return match;
    const value = [...roman].reduce((total, digit, index) => {
      const current = romanValues[digit];
      return total + (current < (romanValues[roman[index + 1]] || 0) ? -current : current);
    }, 0);
    return ` ${value}`;
  });
}

export function compareGameTitles(left, right) {
  return collator.compare(titleSortKey(left), titleSortKey(right));
}

export function createGameTitleComparator() {
  const keys = new Map();
  function sortKey(title) {
    if (typeof title !== "string") return titleSortKey(title);
    const cached = keys.get(title);
    if (cached !== undefined) return cached;
    const key = titleSortKey(title);
    keys.set(title, key);
    return key;
  }
  return (left, right) => collator.compare(sortKey(left), sortKey(right));
}

// ScummWEB's app/home-shell/library-query.mjs on the flat display catalog.
// Featured order and genre normalization are already applied during sync.
const editions = new Map([
  ['police-quest-in-pursuit-of-the-death-angel', 'AGI original'],
  ['police-quest-in-pursuit-of-the-death-angel-pq1sci', 'SCI remake'],
  ['quest-for-glory-i-so-you-want-to-be-a-hero', 'EGA original'],
  ['quest-for-glory-i-so-you-want-to-be-a-hero-qfg1vga', 'VGA remake'],
  ['space-quest-the-sarien-encounter', 'AGI original'],
  ['space-quest-the-sarien-encounter-sq1sci', 'SCI remake'],
]);

export function editionLabel(game) {
  return editions.get(game.id);
}

export function displayName(game) {
  const edition = editionLabel(game);
  return edition ? game.title + ' (' + edition + ')' : game.title;
}

// Each card represents a game. Never mix progress from different attempts.
export function recentlyPlayed(results, recordings = []) {
  const recent = [];
  for (const { id, benchmarks } of results) {
    let latest, timestamp, count = 0;
    for (const { runs } of benchmarks) {
      for (const run of runs) {
        count++;
        const time = Date.parse(run.finished_at ?? run.date);
        if (!latest || time > timestamp) {
          timestamp = time;
          latest = run;
        }
      }
    }
    if (latest) recent.push({ id, count, timestamp, date: latest.date,
      progress: latest.points.at(-1)?.progress ?? latest.progress_percent });
  }
  for (const row of recordings) {
    if (!row.headless) continue;
    const timestamp = Date.parse(row.started);
    let game = recent.find(item => item.id === row.game);
    if (!game) {
      game = { id: row.game, count: 0 };
      recent.push(game);
    }
    game.count++;
    if (game.timestamp == null || timestamp > game.timestamp) {
      Object.assign(game, { timestamp, date: row.started.slice(0, 10), progress: row.points?.at(-1)?.progress });
    }
  }
  return recent.sort((a, b) => b.timestamp - a.timestamp || a.id.localeCompare(b.id));
}

export function queryLibrary(items, { search = '', genre, activity, sort = 'featured' }, counts) {
  const term = search.trim().toLowerCase();
  const result = items.filter(game => (!genre || game.genre === genre)
    && (!term || displayName(game).toLowerCase().includes(term))
    && (!activity || counts.get(game.id)?.[activity]));
  if (sort === 'featured') return result;
  const [field, direction] = sort.split('-');
  const sign = direction === 'desc' ? -1 : 1;
  const compareTitles = createGameTitleComparator();
  return result.sort((a, b) => {
    if (field === 'year') {
      const left = /^\d{4}$/.test(a.year) ? Number(a.year) : null;
      const right = /^\d{4}$/.test(b.year) ? Number(b.year) : null;
      if (left !== right) {
        if (left === null) return 1;
        if (right === null) return -1;
        return (left - right) * sign;
      }
    } else if (field === 'genre' || field === 'studio') {
      const comparison = collator.compare(a[field] || '', b[field] || '');
      if (comparison) return comparison * sign;
    }
    return compareTitles(a.title, b.title) * (field === 'name' ? sign : 1) || collator.compare(a.id, b.id);
  });
}

// The embedded ScummWEB document is read-only. Never accept names, URLs,
// markup, archive IDs or messages from another frame on the same origin.
export function sharedCatalog(event, frame, catalog) {
  if (!frame || event.source !== frame || event.origin !== 'https://scummweb.tsilva.eu'
      || event.data?.type !== 'scummweb:library-v1') return undefined;
  const { ids } = event.data;
  if (ids === null) return null;
  if (!Array.isArray(ids) || ids.length > 4096 || !ids.every(id => typeof id === 'string')) return undefined;
  return new Set(ids.filter(id => catalog.has(id)));
}
