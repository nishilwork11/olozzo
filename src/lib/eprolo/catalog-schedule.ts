// When the background job should pull more of the EPROLO catalogue — the pure half.
//
// EPROLO's catalogue endpoint takes a page number and nothing else: no keyword, no page
// size, no total and no has-more flag (see epFetchCatalogPage in ./api). The catalogue can
// therefore only be walked page by page, which is why Olozzo keeps a local snapshot and why
// the admin page has a "Resume pull" button at all. Making the admin click that button
// dozens of times is the part we can fix: /api/cron/eprolo advances the same crawl a few
// pages per tick, so the snapshot fills itself and the button becomes optional.
//
// The decision lives here, with no imports, so it is unit-tested without a database. The
// Prisma half is crawlEproloCatalogForCron() in ./catalog.

/** What the crawl's progress row says, reduced to what the decision needs. */
export type CrawlState = {
  status: string;
  completedAt: Date | null;
  /** True only while a live run holds the lock (a crashed RUNNING row is not running). */
  running: boolean;
};

export type CrawlPlan =
  | { crawl: true; reset: boolean; maxPages: number }
  | { crawl: false; reason: string };

export const CRAWL_PAGES_ENV = "EPROLO_CATALOG_CRON_PAGES";
const DEFAULT_CRAWL_PAGES = 3;
const DEFAULT_REFRESH_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Should this cron tick crawl, and from where?
 *
 * - A live pull (an admin at the keyboard) always wins: the crawl claims a lock, and racing
 *   it would only earn an exception.
 * - IDLE / PAUSED / FAILED all mean "there is more to do": carry on from the saved cursor.
 *   FAILED included — the cursor was deliberately left ON the failed page so it is retried.
 * - COMPLETED means the whole catalogue is in the snapshot. Re-crawling it immediately would
 *   burn API calls for nothing, so wait `refreshDays` and then restart from page 1, which is
 *   the only way EPROLO's API lets us notice products it has added. A reset deletes nothing.
 */
export function planCatalogCrawl(state: CrawlState, opts: { now: Date; pages: number; refreshDays: number }): CrawlPlan {
  const maxPages = Math.floor(opts.pages);
  if (maxPages <= 0) {
    return { crawl: false, reason: `automatic catalogue crawling is switched off (${CRAWL_PAGES_ENV}=0)` };
  }
  if (state.running) return { crawl: false, reason: "a catalogue pull is already running" };

  if (state.status === "COMPLETED") {
    if (opts.refreshDays <= 0) return { crawl: false, reason: "the catalogue is complete and automatic refreshing is switched off" };
    const dueAt = state.completedAt ? state.completedAt.getTime() + opts.refreshDays * DAY_MS : 0;
    if (opts.now.getTime() < dueAt) {
      return { crawl: false, reason: `the catalogue is complete; the next refresh is due ${new Date(dueAt).toISOString()}` };
    }
    return { crawl: true, reset: true, maxPages };
  }

  return { crawl: true, reset: false, maxPages };
}

// ── the crawl cursor ─────────────────────────────────────────────────────────
//
// "Resume pull" walks the saved crawl, but the admin can also type a start page to
// re-fetch ONE specific page (to retry a page that failed, or to refresh a page whose
// products have changed). Those are two different jobs, and only the first one owns the
// cursor: a one-off probe of page 1 used to rewrite nextPage to 2, throwing away a crawl
// that had reached page 25 and forcing it to re-walk 23 pages it already held.
//
// So the cursor moves only while the run is actually walking the crawl. The decisions
// live here, with no imports, so they are unit-tested without a database.

/** Is this run walking the saved crawl, or probing one specific page? */
export function isResumingCrawl(requestedPage: number | undefined, savedNextPage: number): boolean {
  return requestedPage == null || requestedPage === savedNextPage;
}

/** Cursor fields to persist after a page succeeded, or null to leave the cursor alone. */
export function cursorAfterSuccess(args: {
  page: number;
  atEnd: boolean;
  resuming: boolean;
}): { lastPage: number; nextPage: number } | null {
  if (!args.resuming) return null;
  return { lastPage: args.page, nextPage: args.atEnd ? args.page : args.page + 1 };
}

/**
 * Cursor fields to persist after a page failed, or null to leave the cursor alone.
 * A failing page the crawl is on is deliberately NOT advanced, so the next run retries it.
 */
export function cursorAfterFailure(args: { page: number; resuming: boolean }): { nextPage: number } | null {
  if (!args.resuming) return null;
  return { nextPage: args.page };
}

/**
 * Did this run finish the catalogue? Only the crawl can answer that. A one-off probe of a
 * high page number can easily come back empty without meaning the catalogue is cached —
 * marking it COMPLETED would stop the crawl and hide the pages still missing.
 */
export function completionFromRun(args: { atEnd: boolean; resuming: boolean }): boolean {
  return args.atEnd && args.resuming;
}

// ── filling the snapshot while the admin browses ─────────────────────────────
//
// The cron is not the only filler, and must not be the only one: if nothing on the server
// calls /api/cron/eprolo, a cron-only design leaves the snapshot empty for ever and the
// admin with no way to fill it once the manual panel is gone. So the browse page tops the
// snapshot up itself, on demand, for whatever the admin is actually looking at.

/** EPROLO hands over roughly this many products per page. Used only to size a top-up. */
const ITEMS_PER_EPROLO_PAGE = 20;
const DEFAULT_TOPUP_PAGES = 3;

export type TopUpPlan = { crawl: true; maxPages: number } | { crawl: false; reason: string };

/**
 * How much more catalogue to pull before rendering a browse page.
 *
 * Bounded by `budget` on purpose: this runs inside a page load, so it buys enough to fill
 * the view and no more. Anything beyond that is the cron's job, in the background, where
 * nobody is waiting on it.
 */
export function planBrowseTopUp(args: {
  cached: number;
  needed: number;
  status: string;
  running: boolean;
  budget: number;
}): TopUpPlan {
  const budget = Math.floor(args.budget);
  if (budget <= 0) return { crawl: false, reason: "on-demand catalogue filling is switched off" };
  if (args.running) return { crawl: false, reason: "a catalogue pull is already running" };
  if (args.status === "COMPLETED") return { crawl: false, reason: "the whole catalogue is already cached" };

  const shortfall = args.needed - args.cached;
  if (shortfall <= 0) return { crawl: false, reason: "the cached catalogue already covers this page" };

  const wanted = Math.ceil(shortfall / ITEMS_PER_EPROLO_PAGE);
  return { crawl: true, maxPages: Math.min(budget, Math.max(1, wanted)) };
}

/** Pages one browse page load may pull, from the environment. 0 switches it off. */
export function topUpPages(raw: string | undefined): number {
  return clamp(raw, DEFAULT_TOPUP_PAGES, 0, 10);
}

/** Pages per cron tick, from the environment. 0 switches automatic crawling off. */
export function crawlPages(raw: string | undefined): number {
  return clamp(raw, DEFAULT_CRAWL_PAGES, 0, 50);
}

/** How old a completed crawl must be before it restarts. 0 never restarts it. */
export function refreshDays(raw: string | undefined): number {
  return clamp(raw, DEFAULT_REFRESH_DAYS, 0, 365);
}

function clamp(raw: string | undefined, fallback: number, min: number, max: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}
