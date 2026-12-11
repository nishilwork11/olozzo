import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  completionFromRun,
  crawlPages,
  cursorAfterFailure,
  cursorAfterSuccess,
  isResumingCrawl,
  planBrowseTopUp,
  planCatalogCrawl,
  refreshDays,
  topUpPages,
} from "./catalog-schedule";

const now = new Date("2026-12-08T12:00:00Z");
const opts = { now, pages: 3, refreshDays: 7 };
const daysAgo = (n: number) => new Date(now.getTime() - n * 24 * 60 * 60 * 1000);

describe("planCatalogCrawl", () => {
  it("crawls on from the saved cursor when the crawl is paused", () => {
    const plan = planCatalogCrawl({ status: "PAUSED", completedAt: null, running: false }, opts);
    assert.deepEqual(plan, { crawl: true, reset: false, maxPages: 3 });
  });

  it("crawls when the crawl has never run", () => {
    assert.equal(planCatalogCrawl({ status: "IDLE", completedAt: null, running: false }, opts).crawl, true);
  });

  it("retries a failed page rather than giving up", () => {
    assert.equal(planCatalogCrawl({ status: "FAILED", completedAt: null, running: false }, opts).crawl, true);
  });

  it("stands aside while an admin's pull holds the lock", () => {
    const plan = planCatalogCrawl({ status: "RUNNING", completedAt: null, running: true }, opts);
    assert.deepEqual(plan, { crawl: false, reason: "a catalogue pull is already running" });
  });

  it("leaves a freshly completed catalogue alone", () => {
    const plan = planCatalogCrawl({ status: "COMPLETED", completedAt: daysAgo(2), running: false }, opts);
    assert.equal(plan.crawl, false);
  });

  it("restarts a stale completed catalogue from page 1 to find new products", () => {
    const plan = planCatalogCrawl({ status: "COMPLETED", completedAt: daysAgo(9), running: false }, opts);
    assert.deepEqual(plan, { crawl: true, reset: true, maxPages: 3 });
  });

  it("restarts a completed catalogue with no recorded finish time", () => {
    const plan = planCatalogCrawl({ status: "COMPLETED", completedAt: null, running: false }, opts);
    assert.deepEqual(plan, { crawl: true, reset: true, maxPages: 3 });
  });

  it("never re-crawls a completed catalogue when refreshing is switched off", () => {
    const plan = planCatalogCrawl({ status: "COMPLETED", completedAt: daysAgo(900), running: false }, { ...opts, refreshDays: 0 });
    assert.equal(plan.crawl, false);
  });

  it("does nothing at all when the page budget is zero", () => {
    const plan = planCatalogCrawl({ status: "PAUSED", completedAt: null, running: false }, { ...opts, pages: 0 });
    assert.deepEqual(plan, { crawl: false, reason: "automatic catalogue crawling is switched off (EPROLO_CATALOG_CRON_PAGES=0)" });
  });
});

describe("crawlPages", () => {
  it("defaults to a small budget so one cron tick stays quick", () => {
    assert.equal(crawlPages(undefined), 3);
    assert.equal(crawlPages(""), 3);
  });

  it("takes an admin's number", () => {
    assert.equal(crawlPages("10"), 10);
  });

  it("allows zero, which switches the crawl off", () => {
    assert.equal(crawlPages("0"), 0);
  });

  it("clamps a silly number instead of hammering EPROLO", () => {
    assert.equal(crawlPages("5000"), 50);
    assert.equal(crawlPages("-4"), 0);
  });

  it("falls back to the default on nonsense", () => {
    assert.equal(crawlPages("soon"), 3);
  });
});

describe("refreshDays", () => {
  it("defaults to a weekly re-crawl", () => {
    assert.equal(refreshDays(undefined), 7);
  });

  it("takes an admin's number and allows zero to switch refreshing off", () => {
    assert.equal(refreshDays("30"), 30);
    assert.equal(refreshDays("0"), 0);
  });

  it("clamps out-of-range values", () => {
    assert.equal(refreshDays("-1"), 0);
    assert.equal(refreshDays("4000"), 365);
  });
});

describe("planBrowseTopUp", () => {
  const base = { cached: 0, needed: 24, status: "IDLE", running: false, budget: 3 };

  it("fills an empty snapshot so a first visit is not an empty page", () => {
    assert.deepEqual(planBrowseTopUp(base), { crawl: true, maxPages: 2 });
  });

  it("asks for only as many pages as the shortfall needs", () => {
    assert.deepEqual(planBrowseTopUp({ ...base, cached: 10, needed: 50 }), { crawl: true, maxPages: 2 });
  });

  it("never exceeds the per-request budget, so a page load stays quick", () => {
    assert.deepEqual(planBrowseTopUp({ ...base, cached: 0, needed: 5000 }), { crawl: true, maxPages: 3 });
  });

  it("does nothing when the snapshot already covers what is being viewed", () => {
    assert.equal(planBrowseTopUp({ ...base, cached: 500, needed: 24 }).crawl, false);
  });

  it("does nothing once the whole catalogue has been walked", () => {
    assert.equal(planBrowseTopUp({ ...base, cached: 10, needed: 5000, status: "COMPLETED" }).crawl, false);
  });

  it("stands aside while another pull holds the lock", () => {
    assert.equal(planBrowseTopUp({ ...base, running: true }).crawl, false);
  });

  it("is switched off by a zero budget", () => {
    assert.equal(planBrowseTopUp({ ...base, budget: 0 }).crawl, false);
  });

  it("still tops up after a failure, so a bad page does not freeze browsing", () => {
    assert.equal(planBrowseTopUp({ ...base, status: "FAILED" }).crawl, true);
  });
});

describe("topUpPages", () => {
  it("defaults to a budget small enough to keep the page snappy", () => {
    assert.equal(topUpPages(undefined), 3);
  });

  it("takes an admin's number, clamped", () => {
    assert.equal(topUpPages("6"), 6);
    assert.equal(topUpPages("0"), 0);
    assert.equal(topUpPages("999"), 10);
  });
});

// ── EP-4: a one-off page retry must not destroy the resume cursor ─────────────

describe("isResumingCrawl", () => {
  it("treats a run with no requested page as walking the saved crawl", () => {
    assert.equal(isResumingCrawl(undefined, 25), true);
  });

  it("treats a requested page equal to the cursor as walking the saved crawl", () => {
    assert.equal(isResumingCrawl(25, 25), true);
  });

  it("treats a different requested page as a one-off probe", () => {
    assert.equal(isResumingCrawl(1, 25), false);
  });
});

describe("cursorAfterSuccess", () => {
  it("advances the cursor one page while walking the crawl", () => {
    assert.deepEqual(cursorAfterSuccess({ page: 25, atEnd: false, resuming: true }), { lastPage: 25, nextPage: 26 });
  });

  it("parks the cursor on the last page when the catalogue ends", () => {
    assert.deepEqual(cursorAfterSuccess({ page: 40, atEnd: true, resuming: true }), { lastPage: 40, nextPage: 40 });
  });

  it("leaves the cursor completely alone for a one-off page retry", () => {
    assert.equal(cursorAfterSuccess({ page: 1, atEnd: false, resuming: false }), null);
  });

  it("does not let a one-off retry of an end page move the cursor either", () => {
    assert.equal(cursorAfterSuccess({ page: 99, atEnd: true, resuming: false }), null);
  });
});

describe("cursorAfterFailure", () => {
  it("keeps the cursor on the failed page so the next run retries it", () => {
    assert.deepEqual(cursorAfterFailure({ page: 25, resuming: true }), { nextPage: 25 });
  });

  it("leaves the cursor alone when a one-off page retry fails", () => {
    assert.equal(cursorAfterFailure({ page: 1, resuming: false }), null);
  });
});

describe("completionFromRun", () => {
  it("records completion when the crawl itself reaches the end", () => {
    assert.equal(completionFromRun({ atEnd: true, resuming: true }), true);
  });

  it("does not claim the catalogue is complete because a one-off probe hit the end", () => {
    assert.equal(completionFromRun({ atEnd: true, resuming: false }), false);
  });

  it("is not complete mid-crawl", () => {
    assert.equal(completionFromRun({ atEnd: false, resuming: true }), false);
  });
});
