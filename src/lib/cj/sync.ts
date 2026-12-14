import "server-only";
import { CjError } from "./client";
import { logCj } from "./log";
import { cjDetail, cjVariantStock } from "./products";
import { usdToEurCents } from "./fx";
import { db } from "@/lib/db";

// Scheduled catalogue sync for imported CJ products (run from /api/cron/cj).
// Conservative on purpose: it refreshes the supplier COST (costPrice) and per-variant STOCK,
// and marks products that CJ has removed, but never rewrites the retail price — merchants
// own retail. Matches the BigBuy and EPROLO sync policy.

// A tick's time budget. Each product costs one cjDetail call plus ONE call per variant, and
// every CJ call is spaced MIN_GAP_MS apart — so a catalogue of 15 products with ~10 variants
// each needs ~190s of throttle alone. A fixed page size therefore grows without bound as the
// catalogue grows, and the caller's HTTP timeout eventually kills the job mid-run, every run.
// Stopping on a deadline instead keeps every tick short; because rows are taken oldest-synced
// first, the next tick resumes exactly where this one stopped and the whole catalogue is still
// covered, just across several ticks.
function budgetMs(): number {
  const raw = Number(process.env.CJ_SYNC_BUDGET_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 100_000;
}

export async function syncCjCatalog(
  limit = 25,
  deadlineMs = budgetMs(),
): Promise<{ checked: number; updated: number; removed: number; stoppedEarly: boolean }> {
  const stopAt = Date.now() + deadlineMs;
  // Oldest-synced first so every product is refreshed in turn — and so an early stop resumes.
  const rows = await db.cjProduct.findMany({
    where: { syncStatus: { not: "REMOVED" } },
    orderBy: { lastSyncedAt: "asc" },
    take: limit,
  });

  let updated = 0;
  let removed = 0;
  let checked = 0;
  let stoppedEarly = false;
  for (const row of rows) {
    // Check BEFORE starting a product, never mid-product: a half-synced product would
    // have its lastSyncedAt bumped and drop to the back of the queue with stale stock.
    if (Date.now() >= stopAt) {
      stoppedEarly = true;
      break;
    }
    checked++;
    try {
      const detail = await cjDetail(row.cjPid);
      const priceMatch = String(detail.sellPrice ?? "").match(/\d+(\.\d+)?/);
      const baseCost = usdToEurCents(priceMatch ? Number(priceMatch[0]) : 0);
      if (baseCost > 0) {
        await db.product.update({ where: { id: row.productId }, data: { costPrice: baseCost } }).catch(() => {});
        updated++;
      }
      // Refresh per-variant stock through the CjVariant mapping. This is the half that was
      // missing: without it every imported CJ variant kept the flat stock it was created
      // with, so a sold-out CJ product stayed on sale indefinitely.
      const variants = await db.productVariant.findMany({ where: { productId: row.productId }, select: { id: true } });
      const maps = await db.cjVariant.findMany({ where: { variantId: { in: variants.map((v) => v.id) } } });
      const stockByVid = await cjVariantStock(maps.map((m) => m.cjVid));

      let stockSeen = 0;
      let answered = 0;
      for (const map of maps) {
        if (!stockByVid.has(map.cjVid)) continue; // CJ did not answer: keep what we have
        const stock = stockByVid.get(map.cjVid)!;
        answered++;
        stockSeen += stock;
        await db.productVariant.update({ where: { id: map.variantId }, data: { stock } }).catch(() => {});
      }

      // STOCK_OUT only when CJ actually told us there is nothing left, never on silence.
      const stockStatus = answered > 0 && stockSeen === 0 ? "STOCK_OUT" : "OK";
      if (stockStatus === "STOCK_OUT") {
        await logCj("catalog-sync", "WARN", `CJ product ${row.cjPid} is out of stock across all variants`, { refId: row.productId });
      }

      await db.cjProduct.update({
        where: { id: row.id },
        data: { lastSyncedAt: new Date(), syncStatus: stockStatus, raw: detail as object },
      });
    } catch (err) {
      // CJ "not found" → the product was delisted; hide it and stop reselling.
      const notFound = err instanceof CjError && /not\s*found|does not exist|已下架|removed/i.test(err.message);
      if (notFound) {
        removed++;
        await db.cjProduct.update({ where: { id: row.id }, data: { syncStatus: "REMOVED", lastSyncedAt: new Date() } });
        await db.product.update({ where: { id: row.productId }, data: { active: false } }).catch(() => {});
        await db.storeProduct.updateMany({ where: { productId: row.productId }, data: { active: false } });
        await logCj("catalog-sync", "WARN", `CJ product ${row.cjPid} removed; product deactivated`, { refId: row.productId });
      } else {
        await db.cjProduct.update({ where: { id: row.id }, data: { syncStatus: "ERROR", lastSyncedAt: new Date() } }).catch(() => {});
        const msg = err instanceof Error ? err.message : "sync failed";
        await logCj("catalog-sync", "ERROR", `Sync failed for ${row.cjPid}: ${msg}`, { refId: row.productId });
      }
    }
  }
  if (stoppedEarly) {
    await logCj(
      "catalog-sync",
      "INFO",
      `Time budget reached after ${checked}/${rows.length} products; the rest resume next tick`,
    );
  }
  return { checked, updated, removed, stoppedEarly };
}
