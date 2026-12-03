// Looking up details in the background: movie durations, series seasons and episodes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDetailsSync } from '../src/catalog/details.js';

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const movie = (id, overrides = {}) => ({
  id, category: 'movie', title: id, status: 'pending', source: { provider: 'cinemeta', id: `tt${id}` }, runtime: null, genres: null,
  detailsAt: null, ...overrides,
});
const series = (id, overrides = {}) => ({ ...movie(id), category: 'series', seasons: null, episodes: null, ...overrides });
const quiet = { warn() {} };
const syncWith = (state, catalog, changes = { count: 0 }) =>
  createDetailsSync({ state, catalog, onChange: () => changes.count++, now: () => NOW, logger: quiet });

test('an item can be looked up now, whenever it was last; what then changes is told once', async () => {
  /** @type {{ items: any[] }} */
  const state = { items: [series('a', { seasons: 2, episodes: 16, genres: [], runtime: 50, detailsAt: NOW - DAY })] };
  const changes = { count: 0 };
  const sync = syncWith(state, { async detailsOf() { return { seasons: 3, episodes: 24 }; } }, changes);
  let after = null;
  assert.equal(await sync.lookUpNow(state.items[0], (item) => { after = item.episodes; }), true);
  assert.deepEqual([state.items[0].episodes, after, changes.count], [24, 24, 1]);
  assert.equal(await sync.lookUpNow({ ...state.items[0], source: null }), false);              // typed in by hand
});

test('fills in items not looked up yet, one at a time, and tells screens', async () => {
  /** @type {{ items: any[] }} */
  const state = { items: [movie('a'), movie('b', { runtime: 90, genres: ['Drama'], detailsAt: NOW - DAY }), movie('c', { source: null }),
    { ...movie('d'), category: 'game' }, series('e')] };
  const asked = [];
  const catalog = {
    async detailsOf(category, source) {
      asked.push(source.id);
      return category === 'movie' ? { runtime: 120, genres: ['Sci-Fi'] } : { seasons: 3, episodes: 26, genres: [] };
    },
  };
  const changes = { count: 0 };
  await syncWith(state, catalog, changes).sync();
  assert.deepEqual(asked, ['tta', 'ttd', 'tte']);   // not: already looked up, typed by hand
  assert.deepEqual([state.items[0].runtime, state.items[0].genres, state.items[0].detailsAt], [120, ['Sci-Fi'], NOW]);
  assert.deepEqual([state.items[4].seasons, state.items[4].episodes], [3, 26]);
  assert.equal(changes.count, 3);
});

test('a series you are still watching (or waiting for) is looked up again after a week; a finished one is not', async () => {
  const old = NOW - 8 * DAY;
  /** @type {{ items: any[] }} */
  const state = { items: [
    series('a', { seasons: 2, episodes: 18, runtime: 50, genres: [], detailsAt: old }),
    series('b', { status: 'waiting', seasons: 2, episodes: 18, runtime: 50, genres: [], detailsAt: old }),
    series('c', { status: 'done', seasons: 2, episodes: 18, runtime: 50, genres: [], detailsAt: old }),
    series('d', { seasons: 2, episodes: 18, seasonEpisodes: [9, 9], runtime: 50, genres: [], detailsAt: NOW - DAY }),
    movie('e', { runtime: 100, genres: [], detailsAt: old }),
  ] };
  const asked = [];
  await syncWith(state, { async detailsOf(c, source) { asked.push(source.id); return { seasons: 3, episodes: 27 }; } }).sync();
  assert.deepEqual(asked, ['tta', 'ttb']);
  assert.deepEqual([state.items[1].seasons, state.items[1].episodes], [3, 27]);
});

test('a series not finished, looked up before each season\'s episodes were kept, is looked up once more', async () => {
  /** @type {{ items: any[] }} */
  const state = { items: [series('a', { seasons: 2, episodes: 18, runtime: 50, genres: [], detailsAt: NOW - DAY })] };
  const asked = [];
  await syncWith(state, { async detailsOf(c, source) { asked.push(source.id); return { seasons: 2, episodes: 18, seasonEpisodes: [10, 8] }; } }).sync();
  assert.deepEqual([asked, state.items[0].seasonEpisodes], [['tta'], [10, 8]]);
});

test('a series looked up before episode lengths were kept is looked up once more, finished or not', async () => {
  /** @type {{ items: any[] }} */
  const state = { items: [series('a', { status: 'done', seasons: 2, episodes: 18, genres: [], detailsAt: NOW - DAY })] };
  const asked = [];
  const sync = syncWith(state, { async detailsOf(c, source) { asked.push(source.id); return { seasons: 2, episodes: 18, runtime: 47 }; } });
  await sync.sync();
  await sync.sync();
  assert.deepEqual([asked, state.items[0].runtime], [['tta'], 47]);
});

test('looked up but unknown: not asked again; a catalog that fails: tried again when the add-on restarts', async () => {
  const state = { items: [movie('a'), movie('b')] };
  let calls = 0;
  const catalog = { async detailsOf(c, source) { calls++; if (source.id === 'ttb') throw new Error('down'); return null; } };
  const sync = syncWith(state, catalog);
  await sync.sync();
  await sync.sync();
  assert.equal(calls, 2);
  assert.deepEqual(state.items.map((i) => [i.runtime, i.detailsAt]), [[null, NOW], [null, null]]);
});

test('items looked up before genres were kept are looked up once more; none found is remembered as []', async () => {
  const state = { items: [movie('a', { runtime: 100, detailsAt: NOW - DAY }), movie('b', { runtime: 90, genres: ['Drama'], detailsAt: NOW - DAY })] };
  const asked = [];
  await syncWith(state, { async detailsOf(c, source) { asked.push(source.id); return { runtime: 100, genres: null }; } }).sync();
  assert.deepEqual(asked, ['tta']);
  assert.deepEqual(state.items[0].genres, []);
});

test('an item removed while it was being looked up stays removed', async () => {
  const state = { items: [movie('a')] };
  const removed = state.items[0];
  const changes = { count: 0 };
  await syncWith(state, { async detailsOf() { state.items = []; return { runtime: 100 }; } }, changes).sync();
  assert.equal(changes.count, 0);
  assert.equal(removed.runtime, null);
});
