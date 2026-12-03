import { isManga } from '../../public/js/shared/library.js';
import { detailFields } from '../library/state.js';

const WEEK = 7 * 24 * 60 * 60 * 1000;

/**
 * Keeps items' details (runtime, seasons and episodes, pages, volumes, genres) filled in from the catalog each was found
 * in: in the background, one at a time, also for items from before a detail was kept. A series or comic not finished
 * yet is looked up again weekly, as episodes and volumes come out. Items typed in by hand have no catalog entry.
 * @param {{ state: any, catalog: any, onChange: () => void, now?: () => number, logger?: Pick<Console, 'warn'> }} options
 */
export function createDetailsSync({ state, catalog, onChange, now = Date.now, logger = console }) {
  const tried = new Set();          // once per run of the add-on: a catalog that fails or doesn't know won't soon
  let running = null;

  function needsLookUp(item) {
    if (!item.source || !detailFields(item.category).length || tried.has(item.id)) return false;
    if (item.detailsAt == null || item.genres == null) return true;     // genres: looked up before they were kept
    if (item.category === 'series' && item.runtime == null) return true;  // an episode's length, the same (once a run)
    if (item.category === 'series' && item.status !== 'done' && item.seasonEpisodes == null) return true;   // each season's episodes, the same
    if (item.category === 'comic' && !isManga(item) && item.pages == null) return true;   // a comic's pages, the same
    return ['series', 'comic'].includes(item.category) && item.status !== 'done' && now() - item.detailsAt > WEEK;
  }

  /** Looks an item up and keeps what the catalog says: true when it did. */
  async function lookUp(item) {
    let details;
    try {
      details = await catalog.detailsOf(item.category, item.source);
    } catch (err) {
      logger.warn(`Details of "${item.title}" not found: ${err.message}`);
      return false;                                    // tried again when the add-on restarts
    }
    if (!state.items.includes(item)) return false;     // removed meanwhile
    for (const field of detailFields(item.category)) item[field] = details?.[field] ?? item[field] ?? null;
    item.genres ??= [];                                // looked up: none known (not "not looked up yet")
    for (const c of item.caughtUp ?? []) c.episodes ??= item.episodes;   // caught up before they were known
    item.detailsAt = now();
    return true;
  }

  async function lookUpMissing() {
    for (let item = state.items.find(needsLookUp); item; item = state.items.find(needsLookUp)) {
      tried.add(item.id);
      if (await lookUp(item)) onChange();
    }
  }

  function sync() {
    running ??= lookUpMissing().finally(() => { running = null; });
    return running;
  }

  /**
   * One item looked up now, whenever it was last (a series just moved to or from Waiting: a new season may be out).
   * `then` gets to change it further before the screens are told; true when it was found.
   * @param {any} item  @param {(item: any) => void} [then]
   */
  async function lookUpNow(item, then = () => {}) {
    if (!item.source) return false;
    const found = await lookUp(item);
    if (found) then(item);
    if (found) onChange();
    return found;
  }

  return { sync, lookUpNow };
}
