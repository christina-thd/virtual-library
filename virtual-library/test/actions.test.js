import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { ActionError, ACTION_TYPES, afterLookUp, applyAction, nextEpisode } from '../src/library/actions.js';
import { createInitialState } from '../src/library/state.js';

const NOW = 1_700_000_000_000;
const ctx = { now: NOW, allowImage: (url) => url.startsWith('https://images.example/') };

let state;
beforeEach(() => {
  state = { ...createInitialState(), setupStep: null, setupSince: null };   // a library that's set up
});

const apply = (action, context = ctx) => applyAction(state, action, context);
const add = (overrides = {}) => apply({
  type: 'addItem', category: 'series', title: 'Dark', year: 2017, creator: 'Netflix',
  source: { provider: 'tvmaze', id: '17861' },
  coverUrl: 'https://images.example/dark-large.jpg', thumbUrl: 'https://images.example/dark-small.jpg',
  ...overrides,
}).itemId;
const itemOf = (id) => state.items.find((i) => i.id === id);

function rejects(action, status, message) {
  assert.throws(() => apply(action), (/** @type {any} */ err) => {
    assert.ok(err instanceof ActionError, err.message);
    assert.equal(err.status, status);
    if (message) assert.match(err.message, message);
    return true;
  });
}

describe('addItem', () => {
  test('adds a pending item with its details and images', () => {
    const item = itemOf(add());
    assert.equal(item.status, 'pending');
    assert.equal(item.title, 'Dark');
    assert.equal(item.year, 2017);
    assert.equal(item.addedAt, NOW);
    assert.equal(item.finishedAt, null);
    assert.equal(item.rating, null);
    assert.equal(item.cover, null);
    assert.deepEqual(item.imageUrls, ['https://images.example/dark-large.jpg', 'https://images.example/dark-small.jpg']);
  });

  test('can add straight to done, with an optional rating', () => {
    const rated = itemOf(add({ status: 'done', rating: 4 }));
    assert.deepEqual([rated.status, rated.rating, rated.finishedAt], ['done', 4, NOW]);
    const unrated = itemOf(add({ status: 'done', source: null }));
    assert.equal(unrated.rating, null);
  });

  test('a rating sent with a pending item is ignored', () => {
    assert.equal(itemOf(add({ rating: 5 })).rating, null);
  });

  test('can be added by hand, without a catalog source or image', () => {
    const item = itemOf(add({ source: undefined, coverUrl: undefined, thumbUrl: undefined, title: '  My indie game  ', category: 'game' }));
    assert.equal(item.title, 'My indie game');
    assert.equal(item.source, null);
    assert.deepEqual(item.imageUrls, []);
  });

  test('keeps only images from the catalogs', () => {
    const item = itemOf(add({ coverUrl: 'https://tracker.example/pixel.gif', thumbUrl: 'https://images.example/ok.jpg' }));
    assert.deepEqual(item.imageUrls, ['https://images.example/ok.jpg']);
  });

  test('the same catalog entry is not added twice', () => {
    add();
    rejects({ type: 'addItem', category: 'series', title: 'Dark', source: { provider: 'tvmaze', id: '17861' } }, 409, /already in your library/);
    assert.equal(state.items.length, 1);
  });

  test('rejects bad input', () => {
    rejects({ type: 'addItem', category: 'podcast', title: 'x' }, 400, /category/);
    rejects({ type: 'addItem', category: 'book', title: '   ' }, 400, /title/);
    rejects({ type: 'addItem', category: 'book', title: 'x', status: 'watching' }, 400, /status/);
    rejects({ type: 'addItem', category: 'book', title: 'x', status: 'done', rating: 6 }, 400, /rating/);
    assert.equal(state.items.length, 0);
  });
});

describe('setStatus', () => {
  test('done records when it was finished; back to pending clears it and the rating', () => {
    const id = add();
    apply({ type: 'setStatus', itemId: id, status: 'done' }, { ...ctx, now: NOW + 5 });
    apply({ type: 'rateItem', itemId: id, rating: 3 });
    assert.deepEqual([itemOf(id).status, itemOf(id).finishedAt, itemOf(id).rating], ['done', NOW + 5, 3]);

    apply({ type: 'setStatus', itemId: id, status: 'pending' });
    assert.deepEqual([itemOf(id).status, itemOf(id).finishedAt, itemOf(id).rating], ['pending', null, null]);
  });

  test('setting the same status changes nothing', () => {
    const id = add({ status: 'done', rating: 5 });
    apply({ type: 'setStatus', itemId: id, status: 'done' }, { ...ctx, now: NOW + 99 });
    assert.deepEqual([itemOf(id).finishedAt, itemOf(id).rating], [NOW, 5]);
  });

  test('rejects unknown items and statuses', () => {
    rejects({ type: 'setStatus', itemId: 'ghost', status: 'done' }, 404);
    rejects({ type: 'setStatus', itemId: add(), status: 'todo' }, 400);
  });

  test('a series can wait for a new season: done → waiting clears the finish date and rating, like pending', () => {
    const id = add({ status: 'done', rating: 4 });
    apply({ type: 'setStatus', itemId: id, status: 'waiting' });
    assert.deepEqual([itemOf(id).status, itemOf(id).finishedAt, itemOf(id).rating], ['waiting', null, null]);
    apply({ type: 'setStatus', itemId: id, status: 'done' }, { ...ctx, now: NOW + 7 });
    assert.deepEqual([itemOf(id).status, itemOf(id).finishedAt], ['done', NOW + 7]);
    assert.equal(itemOf(add({ source: null, title: 'Severance', status: 'waiting' })).status, 'waiting');
  });

  test('moving a series to waiting keeps when and how many episodes were out; back to pending soon after undoes it', () => {
    const id = add({ episodes: 10 });
    assert.deepEqual(itemOf(id).caughtUp, []);
    apply({ type: 'setStatus', itemId: id, status: 'waiting' });
    assert.deepEqual(itemOf(id).caughtUp, [{ at: NOW, episodes: 10 }]);
    apply({ type: 'setStatus', itemId: id, status: 'pending' }, { ...ctx, now: NOW + 60_000 });   // a mistake
    assert.deepEqual(itemOf(id).caughtUp, []);
    apply({ type: 'setStatus', itemId: id, status: 'waiting' });
    const WEEKS = 30 * 24 * 60 * 60 * 1000;
    itemOf(id).episodes = 18;                                                                    // a new season is out
    apply({ type: 'setStatus', itemId: id, status: 'pending' }, { ...ctx, now: NOW + WEEKS });
    apply({ type: 'setStatus', itemId: id, status: 'waiting' }, { ...ctx, now: NOW + 2 * WEEKS });
    assert.deepEqual(itemOf(id).caughtUp, [{ at: NOW, episodes: 10 }, { at: NOW + 2 * WEEKS, episodes: 18 }]);
    apply({ type: 'setStatus', itemId: id, status: 'done' });
    apply({ type: 'setStatus', itemId: id, status: 'waiting' });                                // nothing new: not again
    assert.equal(itemOf(id).caughtUp.length, 2);
    assert.deepEqual(itemOf(add({ source: null, title: 'Severance', status: 'waiting', episodes: 19 })).caughtUp, [{ at: NOW, episodes: 19 }]);
    assert.equal(itemOf(add({ category: 'movie', source: null, title: 'Dune' })).caughtUp, null);
  });

  test('a kind can be hidden and shown again; its items stay; one is always shown', () => {
    const id = add({ category: 'book', source: null, title: 'Dune' });
    apply({ type: 'setCategoryHidden', category: 'book', hidden: true });
    apply({ type: 'setCategoryHidden', category: 'book', hidden: true });                       // twice: once
    assert.deepEqual([state.hiddenCategories, itemOf(id).title], [['book'], 'Dune']);
    apply({ type: 'setCategoryHidden', category: 'book', hidden: false });
    assert.deepEqual(state.hiddenCategories, []);
    for (const category of ['movie', 'series', 'book', 'comic']) apply({ type: 'setCategoryHidden', category, hidden: true });
    rejects({ type: 'setCategoryHidden', category: 'game', hidden: true }, 400, /at least one/);
    rejects({ type: 'setCategoryHidden', category: 'music', hidden: true }, 400);
    rejects({ type: 'setCategoryHidden', category: 'game', hidden: 'yes' }, 400);
  });

  test('setup: what is done while setting up was seen before; setting up again leaves the rest as it was', () => {
    state = createInitialState(NOW);
    assert.equal(state.setupStep, 'categories');                                                // a new library
    apply({ type: 'setSetup', step: 'library' });
    const seen = add({ status: 'done' });
    const later = add({ source: null, title: 'Severance' });
    apply({ type: 'setStatus', itemId: later, status: 'done' });
    apply({ type: 'setSetup', step: 'done' }, { ...ctx, now: NOW + 1000 });
    assert.deepEqual([state.setupStep, state.setupSince, itemOf(seen).beforeStats, itemOf(later).beforeStats], [null, null, true, true]);
    const statsSince = state.statsSince;
    const now = add({ source: null, title: 'Dark', status: 'done' });                           // after setup: dated
    apply({ type: 'setSetup', step: 'categories' }, { ...ctx, now: NOW + 5000 });                // again
    assert.deepEqual([state.setupSince, state.statsSince, itemOf(now).beforeStats], [NOW + 5000, statsSince, false]);
    apply({ type: 'setSetup', step: 'library' }, { ...ctx, now: NOW + 6000 });
    assert.equal(state.setupSince, NOW + 5000);                                                 // still from when it started
    rejects({ type: 'setSetup', step: 'later' }, 400, /step/);
  });

  test('only series can wait', () => {
    rejects({ type: 'addItem', category: 'comic', title: 'One Piece', status: 'waiting' }, 400);
    const movie = add({ category: 'movie', source: null, title: 'Dune' });
    rejects({ type: 'setStatus', itemId: movie, status: 'waiting' }, 400, /pending, done/);
    rejects({ type: 'addItem', category: 'book', title: 'Dune', status: 'waiting' }, 400);
  });
});

describe('details', () => {
  test('a movie keeps the duration from its search result (no lookup needed); the rest is looked up later', () => {
    const dune = itemOf(add({ category: 'movie', source: null, title: 'Dune', runtime: 155, genres: ['Sci-Fi'] }));
    assert.deepEqual([dune.runtime, dune.genres, dune.detailsAt], [155, ['Sci-Fi'], NOW]);   // everything known
    const arrival = itemOf(add({ category: 'movie', source: null, title: 'Arrival', runtime: 116 }));
    assert.deepEqual([arrival.genres, arrival.detailsAt], [null, null]);                // genres still to look up
    assert.equal(itemOf(add({ category: 'movie', source: null, title: 'Cats' })).detailsAt, null);
    const dark = itemOf(add({ runtime: 50 }));                       // a series: an episode's length
    assert.deepEqual([dark.runtime, dark.seasons, dark.episodes, dark.detailsAt], [50, null, null, null]);
    const hobbit = itemOf(add({ category: 'book', source: null, title: 'The Hobbit', pages: 310, runtime: 90 }));
    assert.deepEqual([hobbit.pages, hobbit.runtime, hobbit.detailsAt], [310, null, null]);
  });
});

describe('setNote', () => {
  test('a finished game or book can have a note; empty removes it; it stays if moved back', () => {
    const id = add({ category: 'game', source: null, title: 'Hades', status: 'done' });
    apply({ type: 'setNote', itemId: id, note: '  Loved the music.  ' });
    assert.equal(itemOf(id).note, 'Loved the music.');
    apply({ type: 'setNote', itemId: id, note: 'x'.repeat(1200) });
    assert.equal(itemOf(id).note.length, 1000);
    apply({ type: 'setStatus', itemId: id, status: 'pending' });
    assert.equal(itemOf(id).note.length, 1000);                                  // kept, like the playtime
    rejects({ type: 'setNote', itemId: id, note: 'Again' }, 400, /finished/);
    apply({ type: 'setStatus', itemId: id, status: 'done' });
    apply({ type: 'setNote', itemId: id, note: '   ' });
    assert.equal(itemOf(id).note, null);
    rejects({ type: 'setNote', itemId: id, note: 5 }, 400, /text/);
    rejects({ type: 'setNote', itemId: add({ status: 'done' }), note: 'A series' }, 400, /games and books/);
    const book = add({ category: 'book', source: null, title: 'Dune', status: 'done' });
    apply({ type: 'setNote', itemId: book, note: 'The spice must flow.' });
    assert.equal(itemOf(book).note, 'The spice must flow.');
  });
});

describe('setLeftOff', () => {
  test('a pending book or comic keeps where you left off; null clears it; finishing clears it', () => {
    const id = add({ category: 'book', source: null, title: 'Dune' });
    apply({ type: 'setLeftOff', itemId: id, at: 120 });
    assert.equal(itemOf(id).leftOff, 120);
    apply({ type: 'setLeftOff', itemId: id, at: null });
    assert.equal(itemOf(id).leftOff, null);
    apply({ type: 'setLeftOff', itemId: id, at: 80 });
    apply({ type: 'setStatus', itemId: id, status: 'done' });
    assert.equal(itemOf(id).leftOff, null);
    rejects({ type: 'setLeftOff', itemId: id, at: 5 }, 400, /pending/);
    const manga = add({ category: 'comic', source: null, title: 'Naruto' });
    apply({ type: 'setLeftOff', itemId: manga, at: 3 });
    apply({ type: 'setDropped', itemId: manga, dropped: true });
    assert.equal(itemOf(manga).leftOff, null);
  });

  test('no further than the book, comic or manga goes', () => {
    const book = add({ category: 'book', source: null, title: 'Dune', pages: 608 });
    rejects({ type: 'setLeftOff', itemId: book, at: 609 }, 400, /"Dune" has 608 pages/);
    apply({ type: 'setLeftOff', itemId: book, at: 608 });
    const comic = add({ category: 'comic', source: null, title: 'Watchmen', pages: 416, volumes: 1 });
    rejects({ type: 'setLeftOff', itemId: comic, at: 417 }, 400, /416 pages/);
    apply({ type: 'setLeftOff', itemId: comic, at: 214 });                  // a page, not a volume
    const manga = add({ category: 'comic', source: { provider: 'mangadex', id: 'x1' }, title: 'Berserk', volumes: 43 });
    rejects({ type: 'setLeftOff', itemId: manga, at: 44 }, 400, /43 volumes/);
    apply({ type: 'setLeftOff', itemId: add({ category: 'book', source: null, title: 'Unknown length' }), at: 5000 });   // not known: any
  });

  test('only books and comics, with a whole number', () => {
    rejects({ type: 'setLeftOff', itemId: add(), at: 2 }, 400, /books/);
    const id = add({ category: 'book', source: null, title: 'Dune' });
    for (const at of [0, -3, 2.5, '12', 1e9]) rejects({ type: 'setLeftOff', itemId: id, at }, 400);
  });
});

describe('a series in and out of Waiting', () => {
  test('the next episode: the first not seen at the last catch-up, from each season\'s episodes', () => {
    assert.deepEqual(nextEpisode({ caughtUp: [{ episodes: 16 }], seasonEpisodes: [8, 8, 10] }), { season: 3, episode: 1 });
    assert.deepEqual(nextEpisode({ caughtUp: [{ episodes: 12 }], seasonEpisodes: [8, 8] }), { season: 2, episode: 5 });
    assert.equal(nextEpisode({ caughtUp: [{ episodes: 16 }], seasonEpisodes: [8, 8] }), null);          // nothing new out
    assert.equal(nextEpisode({ caughtUp: [{ episodes: 16 }], seasonEpisodes: null }), null);             // not known
  });

  test('back from Waiting to Pending: where you left off is the next season\'s first episode', () => {
    const id = add({ status: 'waiting', episodes: 16, seasons: 2, seasonEpisodes: [8, 8] });
    Object.assign(itemOf(id), { episodes: 24, seasons: 3, seasonEpisodes: [8, 8, 8] });          // a new season, found weekly
    apply({ type: 'setStatus', itemId: id, status: 'pending' }, { ...ctx, now: NOW + 30 * 86_400_000 });
    assert.deepEqual(itemOf(id).seenUpTo, { season: 3, episode: 1 });
  });

  test('looked up after moving: episodes found then count as seen, and the next episode is found', () => {
    const id = add({ status: 'waiting', episodes: 16, seasons: 2, seasonEpisodes: [8, 8] });
    const later = NOW + 60 * 86_400_000;
    apply({ type: 'setStatus', itemId: id, status: 'pending' }, { ...ctx, now: later });
    assert.equal(itemOf(id).seenUpTo, null);                                                       // season 3 not known yet
    Object.assign(itemOf(id), { episodes: 24, seasons: 3, seasonEpisodes: [8, 8, 8] });          // the look-up finds it
    assert.equal(afterLookUp(itemOf(id), { at: later, from: 'waiting' }), true);
    assert.deepEqual(itemOf(id).seenUpTo, { season: 3, episode: 1 });
    // watched it, back to Waiting before the catalog's count changed: nothing new kept; the look-up then has 8 more
    const back = later + 10 * 86_400_000;
    Object.assign(itemOf(id), { episodes: 16, seasonEpisodes: [8, 8] });
    apply({ type: 'setStatus', itemId: id, status: 'waiting' }, { ...ctx, now: back });
    assert.equal(itemOf(id).caughtUp.length, 1);
    Object.assign(itemOf(id), { episodes: 24, seasonEpisodes: [8, 8, 8] });
    afterLookUp(itemOf(id), { at: back, from: 'pending' });
    assert.deepEqual(itemOf(id).caughtUp.at(-1), { at: back, episodes: 24 });
    assert.equal(afterLookUp(itemOf(id), { at: back, from: 'pending' }), false);                 // once
  });
});

describe('setSeenUpTo', () => {
  test('a series not done keeps the last episode you saw; null clears it; finishing clears it', () => {
    const id = add();
    apply({ type: 'setSeenUpTo', itemId: id, season: 2, episode: 5 });
    assert.deepEqual(itemOf(id).seenUpTo, { season: 2, episode: 5 });
    apply({ type: 'setStatus', itemId: id, status: 'waiting' });
    assert.deepEqual(itemOf(id).seenUpTo, { season: 2, episode: 5 });          // kept while waiting
    apply({ type: 'setSeenUpTo', itemId: id, season: 3 });
    assert.deepEqual(itemOf(id).seenUpTo, { season: 3, episode: null });
    apply({ type: 'setSeenUpTo', itemId: id, season: null });
    assert.equal(itemOf(id).seenUpTo, null);
    apply({ type: 'setSeenUpTo', itemId: id, season: 1, episode: 2 });
    apply({ type: 'setStatus', itemId: id, status: 'done' });
    assert.equal(itemOf(id).seenUpTo, null);
    rejects({ type: 'setSeenUpTo', itemId: id, season: 1 }, 400, /not done/);
  });

  test('only series, with whole numbers', () => {
    rejects({ type: 'setSeenUpTo', itemId: add({ category: 'book', source: null, title: 'Dune' }), season: 1 }, 400, /series/);
    const id = add();
    for (const [season, episode] of [[0, 1], [1.5, 1], ['2', 1], [1, 0], [1, 'x']]) rejects({ type: 'setSeenUpTo', itemId: id, season, episode }, 400);
  });

  test('no more seasons or episodes than the series has', () => {
    const id = add({ seasons: 3, episodes: 26 });
    rejects({ type: 'setSeenUpTo', itemId: id, season: 4, episode: 1 }, 400, /3 seasons/);
    rejects({ type: 'setSeenUpTo', itemId: id, season: 3, episode: 27 }, 400, /26 episodes/);
    apply({ type: 'setSeenUpTo', itemId: id, season: 3, episode: 8 });
    assert.deepEqual(itemOf(id).seenUpTo, { season: 3, episode: 8 });
    const known = add({ source: null, seasons: 2, episodes: 18, seasonEpisodes: [10, 8] });   // each season's known
    rejects({ type: 'setSeenUpTo', itemId: known, season: 2, episode: 9 }, 400, /Season 2 of "Dark" has 8 episodes/);
    apply({ type: 'setSeenUpTo', itemId: known, season: 1, episode: 10 });
  });
});

describe('setDropped', () => {
  test('dropping a pending item makes it done (and new items are not dropped)', () => {
    const id = add();
    assert.equal(itemOf(id).dropped, false);
    apply({ type: 'setDropped', itemId: id, dropped: true }, { ...ctx, now: NOW + 3 });
    assert.deepEqual([itemOf(id).status, itemOf(id).dropped, itemOf(id).finishedAt], ['done', true, NOW + 3]);
    apply({ type: 'rateItem', itemId: id, rating: 1 });               // it can still get a (bad) rating
    assert.equal(itemOf(id).rating, 1);
  });

  test('dropping a done item keeps its finish date and rating; undropping keeps it done', () => {
    const id = add({ status: 'done', rating: 2 });
    apply({ type: 'setDropped', itemId: id, dropped: true }, { ...ctx, now: NOW + 9 });
    assert.deepEqual([itemOf(id).finishedAt, itemOf(id).rating, itemOf(id).dropped], [NOW, 2, true]);
    apply({ type: 'setDropped', itemId: id, dropped: false });
    assert.deepEqual([itemOf(id).status, itemOf(id).dropped, itemOf(id).rating], ['done', false, 2]);
  });

  test('moving it back to pending (or waiting) clears the mark', () => {
    const id = add();
    apply({ type: 'setDropped', itemId: id, dropped: true });
    apply({ type: 'setStatus', itemId: id, status: 'waiting' });
    assert.deepEqual([itemOf(id).status, itemOf(id).dropped], ['waiting', false]);
  });

  test('rejects unknown items and anything but true or false', () => {
    rejects({ type: 'setDropped', itemId: 'ghost', dropped: true }, 404);
    rejects({ type: 'setDropped', itemId: add(), dropped: 'yes' }, 400);
  });
});

describe('setHours', () => {
  const game = () => add({ category: 'game', source: null, title: 'Hades', status: 'done' });

  test('a finished game keeps how long you played it, to a tenth of an hour; null clears it', () => {
    const id = game();
    assert.equal(itemOf(id).hoursPlayed, null);
    apply({ type: 'setHours', itemId: id, hours: 42.54 });
    assert.equal(itemOf(id).hoursPlayed, 42.5);
    apply({ type: 'setHours', itemId: id, hours: null });
    assert.equal(itemOf(id).hoursPlayed, null);
  });

  test('moving the game back to pending keeps its hours (time played stays played)', () => {
    const id = game();
    apply({ type: 'setHours', itemId: id, hours: 30 });
    apply({ type: 'setStatus', itemId: id, status: 'pending' });
    assert.equal(itemOf(id).hoursPlayed, 30);
  });

  test('only for finished games, with a sensible number', () => {
    rejects({ type: 'setHours', itemId: add(), hours: 5 }, 400, /games/);
    rejects({ type: 'setHours', itemId: add({ category: 'game', source: null, title: 'Celeste' }), hours: 5 }, 400, /finished/);
    for (const hours of [0, -3, 'ten', 1e9, NaN]) rejects({ type: 'setHours', itemId: game(), hours }, 400);
  });
});

describe('rateItem', () => {
  test('rates 1–5 and clears with null', () => {
    const id = add({ status: 'done' });
    apply({ type: 'rateItem', itemId: id, rating: 1 });
    assert.equal(itemOf(id).rating, 1);
    apply({ type: 'rateItem', itemId: id, rating: null });
    assert.equal(itemOf(id).rating, null);
  });

  test('only finished items can be rated, with whole stars', () => {
    rejects({ type: 'rateItem', itemId: add(), rating: 4 }, 400, /finished/);
    const done = add({ status: 'done', source: null });
    for (const rating of [0, 6, 2.5, '4']) rejects({ type: 'rateItem', itemId: done, rating }, 400, /rating/);
  });
});

describe('removeItem', () => {
  test('removes the item', () => {
    const id = add();
    apply({ type: 'removeItem', itemId: id });
    assert.equal(state.items.length, 0);
    rejects({ type: 'removeItem', itemId: id }, 404);
  });
});

describe('applyAction', () => {
  test('rejects anything that is not a known action', () => {
    for (const action of [null, 'addItem', {}, { type: 'dropTable' }, { type: 'toString' }]) {
      assert.throws(() => applyAction(state, action, ctx), ActionError);
    }
  });

  test('without an image check, no images are kept', () => {
    const { itemId } = applyAction(state, { type: 'addItem', category: 'book', title: 'x', coverUrl: 'https://images.example/a.jpg' });
    assert.deepEqual(itemOf(itemId).imageUrls, []);
  });

  test('lists every action', () => {
    assert.deepEqual([...ACTION_TYPES].sort(), ['addItem', 'rateItem', 'removeItem', 'setCategoryHidden', 'setDropped', 'setHours', 'setLeftOff', 'setNote', 'setSeenUpTo', 'setSetup', 'setStatus', 'undo']);
  });
});
