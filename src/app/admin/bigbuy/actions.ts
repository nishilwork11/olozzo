"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { audit } from "@/lib/audit";
import { requirePermission } from "@/lib/auth";
import { bbTaxonomies, syncBigBuyTaxonomy } from "@/lib/bigbuy/catalog";
import { bigBuyTestConnection } from "@/lib/bigbuy/client";
import { importBigBuyProduct } from "@/lib/bigbuy/products";
import { syncBigBuyCatalog } from "@/lib/bigbuy/sync";
import { logBigBuy } from "@/lib/bigbuy/log";
import { type BulkOutcome, bulkSummary, parseSelection, retryQuery } from "@/lib/bulk-import";
import { importSuccessMessage, NO_STORE_CHOSEN } from "@/lib/import-target";
import { backToBrowse, int, str, withFlash } from "@/lib/utils";

export async function testBigBuyConnection() {
  const admin = await requirePermission("bigbuy:manage");
  const res = await bigBuyTestConnection();
  await audit(admin.id, "bigbuy.connection_test", "BigBuyAccount", "default", res.message);
  revalidatePath("/admin/bigbuy");
  redirect(withFlash("/admin/bigbuy", res.ok ? "ok" : "error", res.message));
}

export async function pullBigBuyTaxonomyAction(form: FormData) {
  const admin = await requirePermission("bigbuy:manage");
  const taxonomy = int(form, "taxonomy", 0);
  if (!taxonomy) redirect(withFlash("/admin/bigbuy", "error", "Enter a first-level taxonomy id to pull."));
  try {
    const res = await syncBigBuyTaxonomy(taxonomy);
    await audit(admin.id, "bigbuy.catalog_pull", "BigBuyCatalogItem", String(taxonomy), `Cached ${res.items} products`);
    revalidatePath("/admin/bigbuy");
    revalidatePath("/admin/bigbuy/browse");
    redirect(withFlash("/admin/bigbuy", "ok", `Cached ${res.items} products from taxonomy ${taxonomy}.`));
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Catalogue pull failed";
    redirect(withFlash("/admin/bigbuy", "error", msg));
  }
}

/**
 * Load BigBuy's FIRST first-level category into the snapshot.
 *
 * This is the escape hatch for a deployment with no scheduler: the browse page used to do
 * the same pull inside its own render, where a multi-minute wait looked like a hung page.
 * As an explicit action the admin knows what they asked for, and a failure lands in a flash
 * message instead of a 500.
 */
export async function pullFirstBigBuyTaxonomyAction() {
  const admin = await requirePermission("bigbuy:manage");
  const back = "/admin/bigbuy/browse";
  let res;
  try {
    const taxonomies = await bbTaxonomies({ firstLevel: true });
    if (taxonomies.length === 0) {
      redirect(withFlash(back, "error", "BigBuy returned no categories. Check the connection on the BigBuy page."));
    }
    res = await syncBigBuyTaxonomy(taxonomies[0].id);
  } catch (err) {
    // redirect() signals by throwing, so it must stay out of the try block.
    const msg = err instanceof Error ? err.message : "Catalogue load failed";
    if (/NEXT_REDIRECT/.test(msg)) throw err;
    redirect(withFlash(back, "error", msg));
  }
  await audit(admin.id, "bigbuy.catalog_pull", "BigBuyCatalogItem", String(res.taxonomy), `Cached ${res.items} products`);
  revalidatePath("/admin/bigbuy");
  revalidatePath(back);
  redirect(withFlash(back, "ok", `Loaded ${res.items} products from category ${res.taxonomy}.`));
}

export async function syncBigBuyNowAction() {
  const admin = await requirePermission("bigbuy:manage");
  const res = await syncBigBuyCatalog();
  await audit(admin.id, "bigbuy.sync", "BigBuyProduct", null, `Checked ${res.checked}, updated ${res.updated}, removed ${res.removed}`);
  revalidatePath("/admin/bigbuy");
  redirect(withFlash("/admin/bigbuy", "ok", `Sync done — checked ${res.checked}, updated ${res.updated}, removed ${res.removed}.`));
}

export async function importBigBuyProductAction(bbSku: string, form: FormData) {
  const admin = await requirePermission("bigbuy:manage");
  const sku = bbSku || str(form, "bbSku");
  const storeId = str(form, "storeId");
  const back = "/admin/bigbuy/browse";
  // Guarded before the import: an empty storeId means no store was picked, and importing into
  // a fallback would publish the product somewhere the admin did not choose.
  if (!storeId) redirect(withFlash(back, "error", NO_STORE_CHOSEN));
  // Seed the picked store, then let the form's own q/page/filter fields come along, so a
  // successful import lands back on the same search with the same store selected.
  form.set("store", storeId);
  const backToStore = backToBrowse(back, form, ["store", "q", "page", "tax"]);
  const markupRaw = int(form, "markup", 0);
  const res = await importBigBuyProduct(sku, { storeId, ...(markupRaw > 0 ? { markupPercent: markupRaw } : {}) });
  if (!res.ok) redirect(withFlash(backToStore, "error", res.error));
  await audit(admin.id, "bigbuy.product_imported", "Product", res.productId, `${sku} → store ${res.store.id}`);
  revalidatePath("/admin/bigbuy");
  revalidatePath(back);
  // Back to the browse page with the store still selected, so a run of imports needs one pick.
  redirect(withFlash(backToStore, "ok", importSuccessMessage(res.store)));
}

/** Import every selected BigBuy product in one go. See importSelectedCjAction for the rationale. */
export async function importSelectedBigBuyAction(form: FormData) {
  const admin = await requirePermission("bigbuy:manage");
  const storeId = str(form, "storeId");
  const back = "/admin/bigbuy/browse";
  if (!storeId) redirect(withFlash(back, "error", NO_STORE_CHOSEN));

  form.set("store", storeId);
  const backToStore = backToBrowse(back, form, ["store", "q", "page", "tax"]);

  const selection = parseSelection(form.getAll("pick").map(String));
  if (selection.error) redirect(withFlash(backToStore, "error", selection.error));

  const markupRaw = int(form, "markup", 0);
  const opts = { storeId, ...(markupRaw > 0 ? { markupPercent: markupRaw } : {}) };

  const outcomes: BulkOutcome[] = [];
  for (const sku of selection.ids) {
    const res = await importBigBuyProduct(sku, opts);
    outcomes.push(res.ok ? { id: sku, ok: true } : { id: sku, ok: false, error: res.error });
  }

  const summary = bulkSummary(outcomes, selection.skippedNotice);
  await audit(admin.id, "bigbuy.products_imported", "Product", null, `${summary.succeeded} imported, ${summary.failed} failed`);
  await logBigBuy("import", summary.failed > 0 ? "WARN" : "INFO", `Bulk import: ${summary.message}`);
  revalidatePath("/admin/bigbuy");
  revalidatePath(back);

  const retry = retryQuery(summary.failedIds);
  redirect(withFlash(retry ? `${backToStore}${backToStore.includes("?") ? "&" : "?"}retry=${retry}` : backToStore, summary.kind, summary.message));
}
