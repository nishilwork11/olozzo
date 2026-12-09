import "server-only";
import { HOUSE_STORE_SLUG } from "@/lib/catalog";
import { db } from "@/lib/db";
import { type ImportStore, missingHouseStoreMessage, UNKNOWN_STORE } from "@/lib/import-target";

// The database half of import-target. Kept apart from the pure half so the unit tests there
// need no Prisma client and no server-only context.

/** Everything the importers need off the target store, including its pricing rules. */
export type ImportTargetStore = ImportStore & { markupPercent: number; priceEnding99: boolean };

export type ResolvedStore = { ok: true; store: ImportTargetStore } | { ok: false; error: string };

const STORE_FIELDS = { id: true, name: true, slug: true, published: true, markupPercent: true, priceEnding99: true } as const;

/** Does the shop actually list this store's products? Mirrors listingScope() in @/lib/catalog. */
async function isListed(store: { id: string; slug: string; published: boolean }): Promise<boolean> {
  if (!store.published) return false;
  if (store.slug === HOUSE_STORE_SLUG) return true;
  const house = await db.store.findUnique({ where: { slug: HOUSE_STORE_SLUG }, select: { published: true } });
  return !house?.published;
}

/**
 * The store an import should publish into.
 *
 * With a storeId, that store or an error — never a silent fallback, because falling back would
 * publish into a store the admin did not choose. Without one, the house store, which keeps the
 * catalogue sync paths and local dev working exactly as before.
 */
export async function resolveImportStore(storeId?: string): Promise<ResolvedStore> {
  if (storeId) {
    const store = await db.store.findUnique({ where: { id: storeId }, select: STORE_FIELDS });
    if (!store) return { ok: false, error: UNKNOWN_STORE };
    return { ok: true, store: { ...store, listed: await isListed(store) } };
  }
  const house = await db.store.findUnique({ where: { slug: HOUSE_STORE_SLUG }, select: STORE_FIELDS });
  if (!house) return { ok: false, error: missingHouseStoreMessage(HOUSE_STORE_SLUG) };
  return { ok: true, store: { ...house, listed: await isListed(house) } };
}

/**
 * Every store, for the target-store picker, each flagged with whether the shop would actually
 * show its products. The `listed` rule mirrors listingScope() in src/lib/catalog.ts exactly:
 * a published house store swallows the whole shop, so importing anywhere else is a dead end.
 */
export async function listImportStores(): Promise<ImportStore[]> {
  const stores = await db.store.findMany({
    select: { id: true, name: true, slug: true, published: true },
    orderBy: { name: "asc" },
  });
  const house = stores.find((s) => s.slug === HOUSE_STORE_SLUG && s.published);
  return stores.map((s) => ({ ...s, listed: house ? s.id === house.id : s.published }));
}
