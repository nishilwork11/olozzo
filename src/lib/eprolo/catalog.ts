import "server-only";
import type { Prisma } from "@prisma/client";
import { epFetchCatalogPage, eproloContractReady } from "./api";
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
import { eproloConfigured } from "./client";
import { logEprolo } from "./log";
import { baseCostCents, cleanImages, totalStock } from "./map";
import type { EproloSourceProduct } from "./types";
import { db } from "@/lib/db";

// EPROLO catalogue snapshot + admin browse.
//
// The admin browser reads the local EproloCatalogItem snapshot, never the live API —
// the same approach as BigBuy. That holds whichever way EPROLO exposes its catalogue
// (keyword search, bulk feed or a paged crawl): api.ts fills the snapshot, and search,
// filtering, pagination and import all run against Postgres. Browsing therefore costs
// no API calls and cannot hit an unknown rate limit.

/**
 * Write one normalised EPROLO product into the snapshot. Pure DB work — no API calls.
 *
 * Reports whether the row was NEW, because the crawl's "products copied" figure must count
 * products, not writes: re-walking a page that is already cached rewrites 20 rows and adds
 * nothing, and counting those made the admin panel's total drift upwards for ever.
 */
export async function upsertCatalogItem(p: EproloSourceProduct): Promise<{ created: boolean }> {
  const images = cleanImages(p.images);
  const fields = {
    epSku: p.epSku,
    name: p.name?.trim() || p.epSku,
    description: p.description?.trim() || p.name?.trim() || p.epSku,
    costCents: baseCostCents(p),
    image: images[0] ?? null,
    images: JSON.stringify(images),
    category: p.category,
    stock: totalStock(p),
    weightGrams: p.weightGrams > 0 ? p.weightGrams : 500,
    active: p.active,
    hasVariations: p.variants.length > 0,
    raw: p as unknown as Prisma.InputJsonValue,
    lastSeenAt: new Date(),
  };
  const existing = await db.eproloCatalogItem.findUnique({ where: { epId: p.epId }, select: { id: true } });
  await db.eproloCatalogItem.upsert({
    where: { epId: p.epId },
    create: { epId: p.epId, ...fields },
    update: fields,
  });
  return { created: existing == null };
}

// ── persistent crawl progress ─────────────────────────────────────────────────
//
// EPROLO's catalogue endpoint only takes a page number and gives no total, so the full
// catalogue can only be walked page by page across many runs. EproloImportProgress (a
// single row, id = "default") remembers where the last run stopped so the next run
// RESUMES from the next unprocessed page instead of restarting at 1. Progress is saved
// after EACH successfully processed page, so an interruption loses at most the page in
// flight, and a failed page never advances the cursor.

const PROGRESS_ID = "default";
// A RUNNING row older than this is treated as a crashed run, not a live one, so a hung
// crawl cannot lock out the button for ever.
const STALE_LOCK_MS = 10 * 60 * 1000;

export type EproloImportProgressView = {
  status: string;
  lastPage: number;
  nextPage: number;
  pagesProcessed: number;
  itemsCached: number;
  lastError: string | null;
  startedAt: Date | null;
  lastRunAt: Date | null;
  completedAt: Date | null;
  running: boolean;
};

/** The current crawl progress for the admin panel. Creates the singleton on first read. */
export async function getEproloImportProgress(): Promise<EproloImportProgressView> {
  const row = await db.eproloImportProgress.upsert({
    where: { id: PROGRESS_ID },
    create: { id: PROGRESS_ID },
    update: {},
  });
  const running = row.status === "RUNNING" && row.lastRunAt != null && Date.now() - row.lastRunAt.getTime() < STALE_LOCK_MS;
  return {
    status: running ? "RUNNING" : row.status === "RUNNING" ? "FAILED" : row.status,
    lastPage: row.lastPage,
    nextPage: row.nextPage,
    pagesProcessed: row.pagesProcessed,
    itemsCached: row.itemsCached,
    lastError: running ? row.lastError : row.status === "RUNNING" ? "Previous run stopped unexpectedly." : row.lastError,
    startedAt: row.startedAt,
    lastRunAt: row.lastRunAt,
    completedAt: row.completedAt,
    running,
  };
}

/**
 * Reset the crawl to page 1 (start over). Does NOT delete any cached products — upserts
 * dedupe, so a fresh crawl refreshes existing rows and picks up anything EPROLO has
 * added. This is how new catalogue products are discovered after a crawl has completed.
 */
export async function resetEproloImportProgress(): Promise<void> {
  await db.eproloImportProgress.upsert({
    where: { id: PROGRESS_ID },
    create: { id: PROGRESS_ID },
    update: { status: "IDLE", lastPage: 0, nextPage: 1, pagesProcessed: 0, itemsCached: 0, lastError: null, startedAt: null, completedAt: null },
  });
  await logEprolo("catalog-sync", "INFO", "Catalogue crawl progress reset to page 1");
}

/**
 * Pull pages of the EPROLO catalogue into the snapshot, RESUMING from saved progress.
 *
 * By default the crawl continues from the persisted `nextPage`; pass an explicit `page`
 * to override (e.g. to retry a specific page). `maxPages` bounds one run so a cron tick
 * or a single click stays predictable; call it again to go further.
 *
 * Progress is persisted after every successfully processed page. On a page failure the
 * cursor is left ON the failed page (never advanced) and the run stops so a later run
 * retries it — subsequent pages are never silently skipped.
 */
export async function syncEproloCatalogPages(opts: {
  keyword?: string;
  category?: string;
  page?: number;
  pageSize?: number;
  maxPages?: number;
  reset?: boolean;
} = {}): Promise<{
  items: number;
  created: number;
  pages: number;
  nextPage: number | null;
  status: string;
  startedPage: number;
  resuming: boolean;
}> {
  if (!eproloConfigured()) throw new Error("EPROLO_API_KEY is not configured.");
  if (!eproloContractReady()) {
    throw new Error(
      'EPROLO is switched off, so the catalogue cannot be pulled. Set EPROLO_CONTRACT_READY="true" in .env and ' +
        "restart the server.",
    );
  }

  const pageSize = Math.min(100, Math.max(1, opts.pageSize ?? 50));
  const maxPages = Math.min(50, Math.max(1, opts.maxPages ?? 5));

  if (opts.reset) await resetEproloImportProgress();

  // Claim the run atomically so two admins (or a cron overlap) cannot crawl the same
  // pages at once. The claim succeeds only if the row is not already RUNNING within the
  // stale-lock window; a crashed RUNNING row older than that is reclaimable.
  const staleBefore = new Date(Date.now() - STALE_LOCK_MS);
  const claim = await db.eproloImportProgress.updateMany({
    where: {
      id: PROGRESS_ID,
      OR: [{ status: { not: "RUNNING" } }, { lastRunAt: null }, { lastRunAt: { lt: staleBefore } }],
    },
    data: { status: "RUNNING", startedAt: new Date(), lastRunAt: new Date(), lastError: null },
  });
  if (claim.count === 0) {
    // Either the row does not exist yet (first ever run) or a live crawl holds it.
    const existing = await db.eproloImportProgress.findUnique({ where: { id: PROGRESS_ID } });
    if (existing) throw new Error("A catalogue pull is already running. Wait for it to finish, or try again shortly.");
    await db.eproloImportProgress.create({ data: { id: PROGRESS_ID, status: "RUNNING", startedAt: new Date(), lastRunAt: new Date() } });
  }

  const progress = await db.eproloImportProgress.findUniqueOrThrow({ where: { id: PROGRESS_ID } });
  let page = Math.max(1, opts.page ?? progress.nextPage);
  const startedPage = page;
  // Only a run that is actually walking the saved crawl owns the cursor. A one-off page
  // retry must leave it exactly where it was — see isResumingCrawl in ./catalog-schedule.
  const resuming = isResumingCrawl(opts.page, progress.nextPage);
  let items = 0;
  let created = 0;
  let pages = 0;
  let nextPage: number | null = page;
  let status = "PAUSED";

  try {
    for (let i = 0; i < maxPages; i++) {
      let result;
      try {
        result = await epFetchCatalogPage({ keyword: opts.keyword, category: opts.category, page, pageSize });
      } catch (err) {
        // Page failed: do NOT advance the cursor. Record the failure and stop so the
        // next run retries THIS page; later pages are not skipped.
        const msg = err instanceof Error ? err.message : "page fetch failed";
        await db.eproloImportProgress.update({
          where: { id: PROGRESS_ID },
          data: {
            status: "FAILED",
            ...cursorAfterFailure({ page, resuming }),
            lastError: `Page ${page}: ${msg}`,
            lastRunAt: new Date(),
          },
        });
        await logEprolo("catalog-sync", "ERROR", `Catalogue pull failed on page ${page}: ${msg}`);
        throw err;
      }

      let pageNew = 0;
      for (const item of result.items) {
        if (!item.epId || !item.epSku) continue; // a product we cannot key or order is useless
        const write = await upsertCatalogItem(item);
        items++;
        if (write.created) pageNew++;
      }
      created += pageNew;
      pages++;

      const atEnd = result.nextPage == null;
      const completed = completionFromRun({ atEnd, resuming });
      nextPage = result.nextPage;
      status = completed ? "COMPLETED" : "PAUSED";

      // Persist AFTER the page is fully processed — this is the resumable checkpoint.
      await db.eproloImportProgress.update({
        where: { id: PROGRESS_ID },
        data: {
          ...cursorAfterSuccess({ page, atEnd, resuming }),
          pagesProcessed: { increment: 1 },
          // Counts PRODUCTS gained, not rows written: a re-walked page adds nothing.
          itemsCached: { increment: pageNew },
          status: completed ? "COMPLETED" : "RUNNING",
          lastError: null,
          lastRunAt: new Date(),
          ...(completed ? { completedAt: new Date() } : {}),
        },
      });

      if (atEnd) break;
      page = result.nextPage!;
    }

    // Ran out of the maxPages budget without reaching the end: pause (not complete).
    if (status !== "COMPLETED") {
      await db.eproloImportProgress.update({ where: { id: PROGRESS_ID }, data: { status: "PAUSED", lastRunAt: new Date() } });
    }
  } catch (err) {
    // Lock already released as FAILED above for a page error; for anything else, release
    // it so the crawl is not left stuck in RUNNING.
    await db.eproloImportProgress
      .updateMany({ where: { id: PROGRESS_ID, status: "RUNNING" }, data: { status: "FAILED", lastRunAt: new Date() } })
      .catch(() => {});
    throw err;
  }

  await logEprolo(
    "catalog-sync",
    "INFO",
    `Read ${items} products across ${pages} page(s) from page ${startedPage}; ${created} new, ${items - created} already cached` +
      (resuming ? "" : " (one-off page retry — the crawl cursor was left where it was)"),
    { refId: opts.category ?? opts.keyword ?? undefined },
  );
  return { items, created, pages, nextPage, status, startedPage, resuming };
}

// ── automatic crawling (the cron tick) ───────────────────────────────────────

export type CronCrawlResult =
  | { skipped: string }
  | { error: string }
  | { items: number; created: number; pages: number; startedPage: number; nextPage: number | null; status: string; reset: boolean };

/**
 * Advance the catalogue crawl a few pages, for /api/cron/eprolo.
 *
 * This is the whole point of the background job: EPROLO's catalogue endpoint takes a page
 * number and nothing else, so the snapshot can only be filled a page at a time. Without
 * this the admin does that by hand, clicking "Resume pull" over and over. Here the same
 * crawl inches forward on every tick and the snapshot fills itself; the button stays as a
 * "bring more in right now" control.
 *
 * Deliberately total — it reports a failure rather than throwing. A catalogue page is the
 * least urgent thing the EPROLO cron does, and letting it fail the request would take
 * order push and tracking down with it.
 */
export async function crawlEproloCatalogForCron(): Promise<CronCrawlResult> {
  const progress = await getEproloImportProgress();
  const plan = planCatalogCrawl(
    { status: progress.status, completedAt: progress.completedAt, running: progress.running },
    {
      now: new Date(),
      pages: crawlPages(process.env.EPROLO_CATALOG_CRON_PAGES),
      refreshDays: refreshDays(process.env.EPROLO_CATALOG_REFRESH_DAYS),
    },
  );
  if (!plan.crawl) return { skipped: plan.reason };

  try {
    const res = await syncEproloCatalogPages({ maxPages: plan.maxPages, reset: plan.reset });
    return { ...res, reset: plan.reset };
  } catch (err) {
    const error = err instanceof Error ? err.message : "catalogue crawl failed";
    await logEprolo("catalog-sync", "ERROR", `Automatic catalogue crawl failed: ${error}`);
    return { error };
  }
}

/**
 * Pull just enough catalogue to fill the browse page being rendered, then return.
 *
 * This is what lets the admin forget the snapshot exists. EPROLO's catalogue endpoint has
 * no search and no total (see ./catalog-schedule), so the snapshot cannot be done away
 * with — but filling it does not have to be the admin's job. The cron fills it in the
 * background; this fills it in front of them when they get ahead of the cron, or when
 * nothing has filled it at all because the server has no cron scheduled.
 *
 * Never throws and never blocks rendering on a failure: an EPROLO outage must leave the
 * admin browsing what is already cached, not staring at an error page.
 */
export async function topUpEproloCatalog(needed: number): Promise<void> {
  if (!eproloConfigured() || !eproloContractReady()) return;

  const [cached, progress] = await Promise.all([db.eproloCatalogItem.count(), getEproloImportProgress()]);
  const plan = planBrowseTopUp({
    cached,
    needed,
    status: progress.status,
    running: progress.running,
    budget: topUpPages(process.env.EPROLO_BROWSE_TOPUP_PAGES),
  });
  if (!plan.crawl) return;

  try {
    await syncEproloCatalogPages({ maxPages: plan.maxPages });
  } catch (err) {
    // Already logged by syncEproloCatalogPages for a page failure; swallow the rest so a
    // dead EPROLO cannot take the browse page down with it.
    const msg = err instanceof Error ? err.message : "top-up failed";
    if (!/already running/i.test(msg)) await logEprolo("catalog-sync", "WARN", `On-demand catalogue top-up failed: ${msg}`);
  }
}

// ── admin browse (reads the snapshot, not the API) ───────────────────────────

export type EpBrowseItem = {
  epId: string;
  epSku: string;
  name: string;
  costCents: number;
  image: string | null;
  stock: number;
  active: boolean;
  hasVariations: boolean;
};

export async function epBrowse(opts: {
  keyword?: string;
  category?: string;
  page?: number;
  pageSize?: number;
}): Promise<{ items: EpBrowseItem[]; total: number }> {
  const pageSize = Math.min(60, Math.max(1, opts.pageSize ?? 24));
  const page = Math.max(1, opts.page ?? 1);
  const where: Prisma.EproloCatalogItemWhereInput = {};
  if (opts.category) where.category = opts.category;
  if (opts.keyword) {
    where.OR = [
      { name: { contains: opts.keyword, mode: "insensitive" } },
      { epSku: { contains: opts.keyword, mode: "insensitive" } },
    ];
  }
  const [rows, total] = await Promise.all([
    db.eproloCatalogItem.findMany({ where, orderBy: { name: "asc" }, skip: (page - 1) * pageSize, take: pageSize }),
    db.eproloCatalogItem.count({ where }),
  ]);
  return {
    items: rows.map((r) => ({
      epId: r.epId,
      epSku: r.epSku,
      name: r.name,
      costCents: r.costCents,
      image: r.image,
      stock: r.stock,
      active: r.active,
      hasVariations: r.hasVariations,
    })),
    total,
  };
}

/**
 * Categories present in the snapshot, for the browse filter, biggest first.
 *
 * EPROLO identifies categories by number only — its catalogue payload carries `wareTypeId`
 * and `wareTypeTwoId` and no name field anywhere, so there is no label to capture and none
 * is invented here. Returning the product count is what makes a bare number usable: an
 * admin can tell "24 — 505 products" is the main clothing bucket, and ordering by size puts
 * the categories worth browsing at the top.
 */
export async function epCategories(): Promise<{ id: string; count: number }[]> {
  const rows = await db.eproloCatalogItem.groupBy({
    by: ["category"],
    where: { category: { not: null } },
    _count: { _all: true },
    orderBy: { _count: { category: "desc" } },
    take: 200,
  });
  return rows.filter((r) => r.category).map((r) => ({ id: r.category!, count: r._count._all }));
}
