import "server-only";
import type { Prisma } from "@prisma/client";
import bcrypt from "bcryptjs";
import { epAddProduct, epFetchProduct, eproloContractReady } from "./api";
import { logEprolo } from "./log";
import { baseCostCents, variantPairs } from "./map";
import type { EproloSourceProduct } from "./types";
import { db } from "@/lib/db";
import type { ImportStore } from "@/lib/import-target";
import { resolveImportStore } from "@/lib/import-target.server";
import { retailFromCost } from "@/lib/pricing";
import { parseImages, slugify } from "@/lib/utils";

// Import a cached EPROLO catalogue item into the Olozzo catalogue and publish it to the
// chosen store — the mirror of src/lib/cj/products.ts and src/lib/bigbuy/products.ts.
//
// The Olozzo side imports from the local snapshot (EproloCatalogItem) that catalog.ts
// fills. The EPROLO side needs TWO calls, and skipping them produces a product that
// looks sellable but can never be fulfilled:
//
//   1. add_product.html adds the EPROLO catalogue product to our account;
//   2. getproduct.html then returns the ORDERABLE variant ids.
//
// EPROLO's New Order page is explicit that a variantsid "must be obtained from Get
// Product Detail instead of Get All Products on EPROLO" — so the variant ids in the
// catalogue snapshot cannot be ordered with. registerWithEprolo() below does both and
// rewrites the EproloVariant mappings with the real ids.

// Reserved identity for the EPROLO "virtual supplier". All EPROLO-sourced products hang
// off it, so the existing supplier/fulfilment pipeline works unchanged.
export const EPROLO_SUPPLIER_EMAIL = "eprolo@olozzo.internal";
const EPROLO_SUPPLIER_COMPANY = "EPROLO";

/** The EPROLO virtual supplier, created on first import. Idempotent. */
export async function ensureEproloSupplier() {
  const existing = await db.supplier.findFirst({ where: { user: { email: EPROLO_SUPPLIER_EMAIL } } });
  if (existing) return existing;
  const user = await db.user.upsert({
    where: { email: EPROLO_SUPPLIER_EMAIL },
    update: {},
    create: {
      email: EPROLO_SUPPLIER_EMAIL,
      name: EPROLO_SUPPLIER_COMPANY,
      // Random hash: this account is API-only and cannot be logged into.
      passwordHash: await bcrypt.hash(`eprolo-${Date.now()}-${Math.random()}`, 10),
      role: "SUPPLIER",
      status: "ACTIVE",
    },
  });
  return db.supplier.create({
    data: {
      userId: user.id,
      // EPROLO's primary warehouses are in China, with overseas stock for some lines.
      // The API exposes no warehouse field on a product, so this is a per-account
      // setting rather than something derivable; override with EPROLO_SHIPS_FROM.
      country: process.env.EPROLO_SHIPS_FROM?.trim().toUpperCase() || "CN",
      companyName: EPROLO_SUPPLIER_COMPANY,
      description: "Automated EPROLO supplier. Products are imported and fulfilled via the EPROLO API.",
      status: "APPROVED",
    },
  });
}

export type ImportResult =
  | { ok: true; productId: string; storeProductId: string; store: ImportStore }
  | { ok: false; error: string };

/**
 * Import one cached EPROLO product (by its EPROLO id) into the catalogue and publish it
 * to the store the admin chose (opts.storeId), falling back to the house store when none is
 * given. Dedupes on EproloProduct.epId, so a repeat import is refused
 * rather than creating a second copy.
 */
export async function importEproloProduct(epId: string, opts: { markupPercent?: number; storeId?: string } = {}): Promise<ImportResult> {
  const already = await db.eproloProduct.findUnique({ where: { epId } });
  if (already) return { ok: false, error: "This product has already been imported." };

  const item = await db.eproloCatalogItem.findUnique({ where: { epId } });
  if (!item) return { ok: false, error: "Product is not in the cached EPROLO catalogue. Run a catalogue sync first." };
  if (!item.active) return { ok: false, error: "EPROLO lists this product as inactive, so it cannot be imported." };

  const source = (item.raw ?? null) as EproloSourceProduct | null;
  if (!source || !Array.isArray(source.variants)) {
    return { ok: false, error: "The cached payload for this product is incomplete. Re-run the catalogue sync." };
  }

  const supplier = await ensureEproloSupplier();
  const target = await resolveImportStore(opts.storeId);
  if (!target.ok) return { ok: false, error: target.error };
  const store = target.store;

  const title = item.name || item.epSku;
  const description = item.description || title;
  const images = parseImages(item.images);
  const baseCost = baseCostCents(source) || item.costCents;
  if (baseCost <= 0) {
    return { ok: false, error: "EPROLO reported no usable cost for this product, so no retail price can be set." };
  }
  const markup = opts.markupPercent ?? store.markupPercent;
  const retail = retailFromCost(baseCost, markup, store.priceEnding99);
  const pairs = variantPairs(source);

  try {
    const result = await db.$transaction(async (tx) => {
      const product = await tx.product.create({
        data: {
          supplierId: supplier.id,
          title,
          description,
          images: JSON.stringify(images),
          sku: item.epSku,
          costPrice: baseCost,
          suggestedPrice: retail,
          shippingCost: 0, // the markup absorbs EPROLO freight, consistent with the CJ and BigBuy suppliers
          weightGrams: item.weightGrams,
          active: true,
          variants: { create: pairs.map((p) => p.row) },
        },
        include: { variants: { orderBy: { position: "asc" } } },
      });

      await tx.eproloProduct.create({
        data: {
          productId: product.id,
          epId: item.epId,
          epSku: item.epSku,
          category: item.category,
          lastSyncedAt: new Date(),
          raw: item.raw ?? undefined,
        },
      });

      // Map each created variant to its EPROLO variant. variantPairs() guarantees the
      // same order as the rows passed to `create` above.
      for (let i = 0; i < product.variants.length; i++) {
        const sourceVariant = pairs[i]?.source;
        await tx.eproloVariant.create({
          data: {
            variantId: product.variants[i].id,
            epVariantId: sourceVariant?.epVariantId ?? item.epId,
            epSku: sourceVariant?.epSku || product.variants[i].sku,
          },
        });
      }

      const slug = await uniqueStoreSlug(tx, store.id, slugify(title));
      const storeProduct = await tx.storeProduct.create({
        data: { storeId: store.id, productId: product.id, title, slug, description, price: retail },
      });
      return { productId: product.id, storeProductId: storeProduct.id };
    });

    // The product now exists in Olozzo but EPROLO does not know about it yet, so its
    // variant ids are not orderable. Register it and swap in the real ids.
    const registered = await registerWithEprolo(result.productId, item.epId, title);
    if (!registered.ok) {
      // Fail CLOSED, and leave NOTHING behind. Deactivating instead of removing looks
      // tidier but traps the admin: EproloProduct.epId is unique, so a leftover row
      // makes every later attempt fail with "already imported" even once the cause is
      // fixed. Rolling back keeps the retry honest.
      const rolledBack = await rollbackImport(result.productId);
      await logEprolo(
        "import",
        "ERROR",
        `EPROLO refused to register "${title}", so the import was ${rolledBack ? "rolled back" : "left deactivated"}: ${registered.error}`,
        { refId: result.productId },
      );
      return {
        ok: false,
        error: rolledBack
          ? `EPROLO refused this product: ${registered.error} Nothing was added to the shop — fix the cause and import again.`
          : `EPROLO refused this product: ${registered.error} It was deactivated, but some rows could not be removed; check the logs.`,
      };
    }

    await logEprolo("import", "INFO", `Imported "${title}" (${item.epSku}) and registered it with EPROLO`, {
      refId: result.productId,
    });
    return { ok: true, ...result, store };
  } catch (err) {
    const error = err instanceof Error ? err.message : "Import failed";
    await logEprolo("import", "ERROR", `Import failed for ${item.epSku}: ${error}`, { refId: item.epSku });
    return { ok: false, error };
  }
}

/** A store-unique slug (StoreProduct has @@unique([storeId, slug])). */
async function uniqueStoreSlug(tx: Prisma.TransactionClient, storeId: string, base: string): Promise<string> {
  const root = base || "product";
  let slug = root;
  for (let i = 2; i < 50; i++) {
    const clash = await tx.storeProduct.findFirst({ where: { storeId, slug } });
    if (!clash) return slug;
    slug = `${root}-${i}`;
  }
  return `${root}-${Date.now()}`;
}

/**
 * Add the EPROLO catalogue product to our EPROLO account, then replace the variant
 * mappings with the ORDERABLE ids EPROLO returns.
 *
 * Both steps are required before anything can be fulfilled:
 *   - /add_product.html puts the product on the account (verified: without it,
 *     /getproduct.html answers "No data" for a catalogue product);
 *   - /getproduct.html then yields the variantsid values that New Order accepts.
 *     Catalogue variant ids are explicitly NOT orderable.
 *
 * Not inside the import transaction: it makes two network calls, and holding a
 * database transaction open across them would pin a connection for seconds. The
 * caller deactivates the product if this fails, so a partial import is never sellable.
 */
async function registerWithEprolo(
  productId: string,
  epId: string,
  title: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!eproloContractReady()) {
    return { ok: false, error: "the EPROLO API is not enabled (EPROLO_CONTRACT_READY)" };
  }

  const product = await db.product.findUnique({
    where: { id: productId },
    include: { variants: { orderBy: { position: "asc" } } },
  });
  if (!product) return { ok: false, error: "the product disappeared mid-import" };

  try {
    await epAddProduct([epId]);
  } catch (err) {
    // EPROLO caps how many products one account may import (500, observed — it is not
    // in their documentation), so this is an expected failure, not an exceptional one.
    return { ok: false, error: err instanceof Error ? err.message : "add_product failed" };
  }

  // Read back the orderable variant ids. Without these the order push would send ids
  // EPROLO rejects, so a failure here is as fatal as a failed registration.
  let source;
  try {
    source = await epFetchProduct(epId);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "getproduct failed" };
  }
  if (!source || source.variants.length === 0) {
    return { ok: false, error: "EPROLO returned no orderable variants after registration" };
  }

  // Match by SKU, the one value both sides agree on.
  const bySku = new Map(source.variants.map((v) => [v.epSku.toUpperCase(), v]));
  let mapped = 0;
  for (const variant of product.variants) {
    const match = bySku.get(variant.sku.toUpperCase());
    if (!match) continue;
    await db.eproloVariant.updateMany({
      where: { variantId: variant.id },
      data: { epVariantId: match.epVariantId, epSku: match.epSku },
    });
    mapped++;
  }

  // Narrow fallback: a catalogue entry can arrive with an empty variantlist, in which
  // case the import created one synthetic "Default" row keyed on the PRODUCT id, and
  // no SKU can match. When both sides have exactly one variant the pairing is
  // unambiguous, so map it positionally. Deliberately limited to the 1:1 case — with
  // several variants a wrong guess would ship the customer the wrong item.
  if (mapped === 0 && product.variants.length === 1 && source.variants.length === 1) {
    const only = source.variants[0];
    await db.eproloVariant.updateMany({
      where: { variantId: product.variants[0].id },
      data: { epVariantId: only.epVariantId, epSku: only.epSku },
    });
    mapped = 1;
    await logEprolo("import", "INFO", `Mapped the single variant of "${title}" to EPROLO by position; SKUs did not match`, {
      refId: productId,
    });
  }

  if (mapped === 0) {
    return { ok: false, error: "none of the variants could be matched to EPROLO by SKU" };
  }
  if (mapped < product.variants.length) {
    await logEprolo(
      "import",
      "WARN",
      `Only ${mapped} of ${product.variants.length} variants of "${title}" were matched to EPROLO; the rest cannot be ordered`,
      { refId: productId },
    );
  }
  return { ok: true };
}

/**
 * Undo a half-finished import: remove the Olozzo rows created for a product EPROLO
 * then refused to register.
 *
 * Without this the import is a one-way door. `EproloProduct.epId` is unique, so the
 * leftover row makes importEproloProduct() answer "This product has already been
 * imported" for ever — even after the real cause (an expired key, EPROLO's 500-product
 * account cap) has been cleared.
 *
 * Safe to delete outright: these rows were created moments ago by this import and
 * nothing else can reference them yet. Returns false if anything could not be removed,
 * so the caller can fall back to deactivating rather than claim a clean rollback.
 */
async function rollbackImport(productId: string): Promise<boolean> {
  try {
    await db.$transaction(async (tx) => {
      const variants = await tx.productVariant.findMany({ where: { productId }, select: { id: true } });
      await tx.eproloVariant.deleteMany({ where: { variantId: { in: variants.map((v) => v.id) } } });
      await tx.eproloProduct.deleteMany({ where: { productId } });
      await tx.storeProduct.deleteMany({ where: { productId } });
      await tx.productVariant.deleteMany({ where: { productId } });
      await tx.product.delete({ where: { id: productId } });
    });
    return true;
  } catch {
    // Could not remove them — leave the product unsellable rather than half-live.
    await db.product.update({ where: { id: productId }, data: { active: false } }).catch(() => {});
    await db.storeProduct.updateMany({ where: { productId }, data: { active: false } });
    await db.eproloProduct.updateMany({ where: { productId }, data: { syncStatus: "UNREGISTERED" } });
    return false;
  }
}
