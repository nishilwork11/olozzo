import "server-only";
import type { Prisma } from "@prisma/client";
import { epFetchCatalogPage, eproloContractReady } from "./api";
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

/** Write one normalised EPROLO product into the snapshot. Pure DB work — no API calls. */
export async function upsertCatalogItem(p: EproloSourceProduct): Promise<void> {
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
  await db.eproloCatalogItem.upsert({
    where: { epId: p.epId },
    create: { epId: p.epId, ...fields },
    update: fields,
  });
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
} = {}): Promise<{ items: number; pages: number; nextPage: number | null; status: string; startedPage: number }> {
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
  let items = 0;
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
          data: { status: "FAILED", nextPage: page, lastError: `Page ${page}: ${msg}`, lastRunAt: new Date() },
        });
        await logEprolo("catalog-sync", "ERROR", `Catalogue pull failed on page ${page}: ${msg}`);
        throw err;
      }

      let pageItems = 0;
      for (const item of result.items) {
        if (!item.epId || !item.epSku) continue; // a product we cannot key or order is useless
        await upsertCatalogItem(item);
        items++;
        pageItems++;
      }
      pages++;

      const atEnd = result.nextPage == null;
      nextPage = result.nextPage;
      status = atEnd ? "COMPLETED" : "PAUSED";

      // Persist AFTER the page is fully processed — this is the resumable checkpoint.
      await db.eproloImportProgress.update({
        where: { id: PROGRESS_ID },
        data: {
          lastPage: page,
          nextPage: atEnd ? page : page + 1,
          pagesProcessed: { increment: 1 },
          itemsCached: { increment: pageItems },
          status: atEnd ? "COMPLETED" : "RUNNING",
          lastError: null,
          lastRunAt: new Date(),
          ...(atEnd ? { completedAt: new Date() } : {}),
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

  await logEprolo("catalog-sync", "INFO", `Cached ${items} products across ${pages} page(s) from page ${startedPage}`, {
    refId: opts.category ?? opts.keyword ?? undefined,
  });
  return { items, pages, nextPage, status, startedPage };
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

/** Distinct categories present in the snapshot, for the browse filter. */
export async function epCategories(): Promise<string[]> {
  const rows = await db.eproloCatalogItem.findMany({
    where: { category: { not: null } },
    distinct: ["category"],
    select: { category: true },
    orderBy: { category: "asc" },
    take: 200,
  });
  return rows.map((r) => r.category!).filter(Boolean);
}
