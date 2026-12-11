import "server-only";
import type { Prisma } from "@prisma/client";
import { pickNextTaxonomy, type PulledTaxonomy, taxonomyRefreshDays } from "./catalog-schedule";
import { chunked, WRITE_BATCH } from "./chunk";
import { bbGet, bigBuyConfigured } from "./client";
import { logBigBuy } from "./log";
import { db } from "@/lib/db";

// BigBuy catalogue pull + local snapshot.
//
// BigBuy serves its catalogue in bulk, one first-level taxonomy at a time, and has NO
// keyword-search endpoint. So we pull each taxonomy's products + text + images + variations
// + stock, merge them by product id, and upsert a BigBuyCatalogItem row per product. The
// admin browse/search/import then read that snapshot (fast, no live calls, no rate-limit risk).
//
// BigBuy's own guidance: refresh catalogue text/images every 8–24h, stock every 10–15 min.

const DEFAULT_LANG = (process.env.BIGBUY_LANG || "en").toLowerCase();

// ── response shapes (defensive: BigBuy fields vary, so most are optional) ──────
type BbProduct = {
  id: number;
  sku: string;
  ean13?: string;
  wholesalePrice?: number;
  retailPrice?: number;
  taxRate?: number;
  weight?: number; // kilograms
  active?: number | boolean;
  condition?: string;
  attributes?: boolean; // whether the product has attribute-based variations
  manufacturer?: number;
};
type BbInfo = { id: number; sku?: string; name?: string; description?: string };
type BbImageRow = { id: number; images?: { url?: string; isCover?: boolean | string }[] };
type BbVariation = { id: number; sku: string; product: number; wholesalePrice?: number; retailPrice?: number; ean13?: string; extraWeight?: number };
type BbStockRow = { id: number; sku?: string; stocks?: { quantity?: number }[] };

export type BbTaxonomy = { id: number; name: string; parentTaxonomy?: number | null; isoCode?: string };

// ── helpers ────────────────────────────────────────────────────────────────────

function eurToCents(eur: number | undefined): number {
  if (!Number.isFinite(eur ?? NaN) || (eur ?? 0) <= 0) return 0;
  return Math.round((eur as number) * 100);
}

function kgToGrams(kg: number | undefined): number {
  const g = Math.round((kg ?? 0) * 1000);
  return g > 0 ? g : 500;
}

function totalStock(row: BbStockRow | undefined): number {
  if (!row?.stocks) return 0;
  return row.stocks.reduce((s, b) => s + (Number(b.quantity) || 0), 0);
}

/** BigBuy descriptions are HTML; the storefront renders descriptions as plain text (like CJ). */
export function htmlToText(html: string): string {
  return html
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/\s*(p|div|li|tr|h[1-6])\s*>/gi, "\n")
    .replace(/<\s*li[^>]*>/gi, "• ")
    .replace(/<\s*img[^>]*>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#3[49];/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ── taxonomies ───────────────────────────────────────────────────────────────

export async function bbTaxonomies(opts: { firstLevel?: boolean } = {}): Promise<BbTaxonomy[]> {
  const data = await bbGet<BbTaxonomy[]>("/rest/catalog/taxonomies.json", { firstLevel: opts.firstLevel });
  return Array.isArray(data) ? data : [];
}

// ── the merged snapshot shape stored in BigBuyCatalogItem.raw (import reads this) ──
export type BbMergedVariation = { bbVariation: number; sku: string; costCents: number; stock: number; weightGrams: number };
export type BbMerged = {
  name: string;
  description: string;
  images: string[];
  variations: BbMergedVariation[];
};

/**
 * Pull one first-level taxonomy and upsert its products into BigBuyCatalogItem.
 * Returns how many items were written. Text + images are language-specific (DEFAULT_LANG).
 */
export async function syncBigBuyTaxonomy(parentTaxonomy: number): Promise<{ taxonomy: number; items: number }> {
  // Fetched one at a time, each dump reduced to its lookup map and then dropped.
  //
  // These six calls used to run through Promise.all, which held all six whole-taxonomy
  // arrays in memory at once — the largest single memory cost in the app, and the reason a
  // big taxonomy could exhaust the process. They were never actually concurrent anyway:
  // bbGet wraps every call in the shared BigBuy throttle, so they were already serialised
  // in time. Taking them one at a time costs nothing and lets each array be garbage
  // collected as soon as its map is built.
  const products = (await bbGet<BbProduct[]>("/rest/catalog/products.json", { parentTaxonomy })) ?? [];

  const infoById = await fetchMap<BbInfo>("/rest/catalog/productsinformation.json", { isoCode: DEFAULT_LANG, parentTaxonomy });
  const imagesById = await fetchMap<BbImageRow>("/rest/catalog/productsimages.json", { parentTaxonomy });
  const stockById = await fetchMap<BbStockRow>("/rest/catalog/productsstockbyhandlingdays.json", { parentTaxonomy });

  const variationsByProduct = new Map<number, BbVariation[]>();
  {
    const variations = (await bbGet<BbVariation[]>("/rest/catalog/productsvariations.json", { parentTaxonomy })) ?? [];
    for (const v of variations) {
      variationsByProduct.set(v.product, [...(variationsByProduct.get(v.product) ?? []), v]);
    }
  }

  const variationStockById = await fetchMap<BbStockRow>("/rest/catalog/productsvariationsstockbyhandlingdays.json", {
    parentTaxonomy,
  }).catch(() => new Map<number, BbStockRow>());

  // Build every row first, then write them in batches: one database round trip per product
  // made a large taxonomy thousands of sequential queries. See ./chunk.
  const rows: { bbId: number; fields: Prisma.BigBuyCatalogItemUncheckedCreateInput }[] = [];
  for (const p of products) {
    const text = infoById.get(p.id);
    const imgRow = imagesById.get(p.id);
    const imgs = (imgRow?.images ?? [])
      .slice()
      .sort((a, b) => (isCover(b.isCover) ? 1 : 0) - (isCover(a.isCover) ? 1 : 0))
      .map((i) => i.url)
      .filter((u): u is string => Boolean(u));

    const baseWeight = kgToGrams(p.weight);
    const pv = variationsByProduct.get(p.id) ?? [];
    const mergedVariations: BbMergedVariation[] = pv.map((v) => ({
      bbVariation: v.id,
      sku: v.sku,
      costCents: eurToCents(v.wholesalePrice) || eurToCents(p.wholesalePrice),
      stock: totalStock(variationStockById.get(v.id)),
      weightGrams: baseWeight + Math.round((v.extraWeight ?? 0) * 1000),
    }));

    const costCents = mergedVariations.length
      ? Math.min(...mergedVariations.map((v) => v.costCents).filter((c) => c > 0), eurToCents(p.wholesalePrice) || Infinity)
      : eurToCents(p.wholesalePrice);
    const stockTotal = mergedVariations.length
      ? mergedVariations.reduce((s, v) => s + v.stock, 0)
      : totalStock(stockById.get(p.id));

    const merged: BbMerged = {
      name: text?.name?.trim() || p.sku,
      description: htmlToText(text?.description || "") || (text?.name ?? p.sku),
      images: imgs,
      variations: mergedVariations,
    };

    rows.push({
      bbId: p.id,
      fields: {
        bbId: p.id,
        bbSku: p.sku,
        name: merged.name,
        description: merged.description,
        costCents: Number.isFinite(costCents) ? costCents : 0,
        taxRate: p.taxRate ?? 0,
        image: imgs[0] ?? null,
        images: JSON.stringify(imgs),
        parentTaxonomy,
        stock: stockTotal,
        weightGrams: baseWeight,
        active: isActive(p.active),
        condition: p.condition ?? "NEW",
        hasVariations: mergedVariations.length > 0,
        raw: merged as unknown as Prisma.InputJsonValue,
        lastSeenAt: new Date(),
      },
    });
  }

  // One round trip per batch instead of one per product. Prisma has no bulk upsert, but it
  // pipelines an array of operations into a single transaction, which is the win here.
  let count = 0;
  for (const batch of chunked(rows, WRITE_BATCH)) {
    await db.$transaction(
      batch.map((r) =>
        db.bigBuyCatalogItem.upsert({
          where: { bbId: r.bbId },
          create: r.fields,
          // bbId is the key; everything else is refreshed from BigBuy.
          update: { ...r.fields, bbId: undefined },
        }),
      ),
    );
    count += batch.length;
  }

  await logBigBuy("catalog-sync", "INFO", `Taxonomy ${parentTaxonomy}: cached ${count} products`, { refId: String(parentTaxonomy) });
  return { taxonomy: parentTaxonomy, items: count };
}

/** Fetch one companion dump and reduce it to an id→row map, so the array can be released. */
async function fetchMap<T extends { id: number }>(
  path: string,
  params: Record<string, string | number | boolean | undefined>,
): Promise<Map<number, T>> {
  const rows = (await bbGet<T[]>(path, params)) ?? [];
  return new Map(rows.map((r) => [r.id, r]));
}

function isCover(v: boolean | string | undefined): boolean {
  return v === true || String(v).toUpperCase() === "TRUE";
}
function isActive(v: number | boolean | undefined): boolean {
  return v === 1 || v === true;
}

// ── filling the snapshot without the admin ───────────────────────────────────
//
// BigBuy has no keyword search, so the snapshot above is what the admin actually browses.
// Until now nothing filled it on its own: syncBigBuyCatalog refreshes only the taxonomies
// that already contain IMPORTED products, so a taxonomy nobody had pulled by hand stayed
// invisible for ever. These two fill it — the cron in the background, the browse page on
// demand — mirroring what /api/cron/eprolo and the EPROLO browse page do.

/** Which taxonomies the snapshot already holds, and how fresh each one is. */
async function pulledTaxonomies(): Promise<PulledTaxonomy[]> {
  const rows = await db.bigBuyCatalogItem.groupBy({
    by: ["parentTaxonomy"],
    where: { parentTaxonomy: { not: null } },
    _max: { lastSeenAt: true },
  });
  return rows
    .filter((r) => r.parentTaxonomy != null && r._max.lastSeenAt != null)
    .map((r) => ({ taxonomy: r.parentTaxonomy!, lastSeenAt: r._max.lastSeenAt! }));
}

export type BbCrawlResult = { skipped: string } | { error: string } | { taxonomy: number; items: number };

/**
 * Pull ONE taxonomy that the snapshot is missing, for /api/cron/bigbuy.
 *
 * One per tick on purpose: a taxonomy is six API calls and can be thousands of products,
 * so this is the largest unit that stays polite to BigBuy's rate limit and keeps a tick
 * short. On a 20-minute schedule the whole catalogue is still covered in a few hours.
 *
 * Never throws — the catalogue is the least urgent job in that cron, and it must not be
 * able to take order push and tracking down with it.
 */
export async function crawlBigBuyCatalogForCron(): Promise<BbCrawlResult> {
  try {
    const [taxonomies, pulled] = await Promise.all([bbTaxonomies({ firstLevel: true }), pulledTaxonomies()]);
    const plan = pickNextTaxonomy(taxonomies, pulled, {
      now: new Date(),
      refreshDays: taxonomyRefreshDays(process.env.BIGBUY_CATALOG_REFRESH_DAYS),
    });
    if (plan.pull == null) return { skipped: plan.reason };

    const res = await syncBigBuyTaxonomy(plan.pull);
    await logBigBuy("catalog-sync", "INFO", `Cached ${res.items} products from taxonomy ${res.taxonomy}`, {
      refId: String(res.taxonomy),
    });
    return res;
  } catch (err) {
    const error = err instanceof Error ? err.message : "catalogue crawl failed";
    await logBigBuy("catalog-sync", "ERROR", `Automatic catalogue crawl failed: ${error}`);
    return { error };
  }
}

// REMOVED: topUpBigBuyCatalog(), which filled an empty snapshot from inside the browse
// page's own render. Unlike EPROLO's top-up — which buys a bounded three pages of twenty
// products — BigBuy's smallest unit of work is a WHOLE first-level taxonomy: six large API
// calls and potentially thousands of products. Doing that while an admin waits on a page
// load is a multi-minute render and a likely request timeout, and it fired on exactly the
// deployment least able to absorb it (a fresh one, with nothing cached).
//
// The snapshot is filled by crawlBigBuyCatalogForCron() above, in the background. For a
// server with no scheduler, /admin/bigbuy/browse offers the same pull as an explicit
// button (pullFirstBigBuyTaxonomyAction), where the admin knows what they asked for and a
// failure becomes a message rather than a 500.

// ── admin browse (reads the snapshot, not the API) ─────────────────────────────

export type BbBrowseItem = { bbId: number; bbSku: string; name: string; costCents: number; image: string | null; stock: number; active: boolean };

export async function bbBrowse(opts: { keyword?: string; taxonomy?: number; page?: number; pageSize?: number }): Promise<{ items: BbBrowseItem[]; total: number }> {
  const pageSize = Math.min(60, Math.max(1, opts.pageSize ?? 24));
  const page = Math.max(1, opts.page ?? 1);
  const where: Prisma.BigBuyCatalogItemWhereInput = {};
  if (opts.taxonomy) where.parentTaxonomy = opts.taxonomy;
  if (opts.keyword) {
    where.OR = [
      { name: { contains: opts.keyword, mode: "insensitive" } },
      { bbSku: { contains: opts.keyword, mode: "insensitive" } },
    ];
  }
  const [rows, total] = await Promise.all([
    db.bigBuyCatalogItem.findMany({ where, orderBy: { name: "asc" }, skip: (page - 1) * pageSize, take: pageSize }),
    db.bigBuyCatalogItem.count({ where }),
  ]);
  return {
    items: rows.map((r) => ({ bbId: r.bbId, bbSku: r.bbSku, name: r.name, costCents: r.costCents, image: r.image, stock: r.stock, active: r.active })),
    total,
  };
}
