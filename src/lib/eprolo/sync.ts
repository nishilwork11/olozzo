import "server-only";
import { epFetchProduct, eproloContractReady } from "./api";
import { upsertCatalogItem } from "./catalog";
import { eproloConfigured } from "./client";
import { logEprolo } from "./log";
import { baseCostCents, totalStock } from "./map";
import { db } from "@/lib/db";

// Scheduled cost + stock sync for imported EPROLO products (run from /api/cron/eprolo).
//
// Conservative on purpose, the same policy as the CJ and BigBuy syncs:
//   • refreshes supplier COST and per-variant STOCK
//   • deactivates products EPROLO has removed or delisted, so the shop stops selling them
//   • NEVER rewrites the retail price — merchants own retail (docs §6, decision 3)
//
// Products are refreshed oldest-synced-first, so every imported product comes round in
// turn and one failing product cannot starve the rest.

export async function syncEproloCatalog(limit = 25): Promise<{ checked: number; updated: number; removed: number; skipped?: string }> {
  if (!eproloConfigured() || !eproloContractReady()) {
    return { checked: 0, updated: 0, removed: 0, skipped: "EPROLO is switched off (EPROLO_CONTRACT_READY)" };
  }

  const rows = await db.eproloProduct.findMany({
    where: { syncStatus: { not: "REMOVED" } },
    orderBy: { lastSyncedAt: "asc" },
    take: limit,
  });
  if (rows.length === 0) return { checked: 0, updated: 0, removed: 0 };

  let updated = 0;
  let removed = 0;

  for (const row of rows) {
    try {
      const source = await epFetchProduct(row.epId);

      // Gone from EPROLO, or flagged inactive → stop reselling it.
      if (!source || !source.active) {
        removed++;
        await db.eproloProduct.update({
          where: { id: row.id },
          data: { syncStatus: "REMOVED", lastSyncedAt: new Date() },
        });
        await db.product.update({ where: { id: row.productId }, data: { active: false } }).catch(() => {});
        await db.storeProduct.updateMany({ where: { productId: row.productId }, data: { active: false } });
        await logEprolo("catalog-sync", "WARN", `EPROLO product ${row.epSku} removed/inactive; product deactivated`, {
          refId: row.productId,
        });
        continue;
      }

      // Keep the snapshot current too, so the admin browser shows fresh cost and stock.
      await upsertCatalogItem(source).catch(() => {});

      // Refresh supplier cost (never retail).
      const cost = baseCostCents(source);
      if (cost > 0) {
        await db.product.update({ where: { id: row.productId }, data: { costPrice: cost } }).catch(() => {});
      }

      // Refresh per-variant stock and cost through the EPROLO variant mapping.
      const variants = await db.productVariant.findMany({ where: { productId: row.productId }, select: { id: true } });
      const maps = await db.eproloVariant.findMany({ where: { variantId: { in: variants.map((v) => v.id) } } });
      const bySku = new Map(source.variants.map((v) => [v.epSku, v]));

      let stockSeen = 0;
      for (const map of maps) {
        const match = bySku.get(map.epSku);
        // No matching EPROLO variant: treat as out of stock rather than leaving a stale
        // quantity that could oversell.
        const stock = match ? Math.max(0, match.stock) : source.variants.length === 0 ? Math.max(0, source.stock) : 0;
        stockSeen += stock;
        await db.productVariant
          .update({
            where: { id: map.variantId },
            data: { stock, ...(match && match.costCents > 0 ? { costPrice: match.costCents } : {}) },
          })
          .catch(() => {});
      }

      const stockTotal = maps.length > 0 ? stockSeen : totalStock(source);
      await db.eproloProduct.update({
        where: { id: row.id },
        data: {
          lastSyncedAt: new Date(),
          syncStatus: stockTotal > 0 ? "OK" : "STOCK_OUT",
          raw: source as unknown as object,
        },
      });
      updated++;
    } catch (err) {
      await db.eproloProduct
        .update({ where: { id: row.id }, data: { syncStatus: "ERROR", lastSyncedAt: new Date() } })
        .catch(() => {});
      const msg = err instanceof Error ? err.message : "sync failed";
      await logEprolo("catalog-sync", "ERROR", `Sync failed for ${row.epSku}: ${msg}`, { refId: row.productId });
    }
  }

  return { checked: rows.length, updated, removed };
}
