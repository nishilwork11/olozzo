"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { audit } from "@/lib/audit";
import { requirePermission } from "@/lib/auth";
import { resetEproloImportProgress, syncEproloCatalogPages } from "@/lib/eprolo/catalog";
import { eproloTestConnection } from "@/lib/eprolo/client";
import { importEproloProduct } from "@/lib/eprolo/products";
import { syncEproloCatalog } from "@/lib/eprolo/sync";
import { type BulkOutcome, bulkSummary, parseSelection, retryQuery } from "@/lib/bulk-import";
import { logEprolo } from "@/lib/eprolo/log";
import { importSuccessMessage, NO_STORE_CHOSEN } from "@/lib/import-target";
import { backToBrowse, int, str, withFlash } from "@/lib/utils";

// Every action is behind requirePermission("eprolo:manage") — ADMIN only — and writes an
// AuditLog entry, exactly like the CJ and BigBuy actions.

export async function testEproloConnection() {
  const admin = await requirePermission("eprolo:manage");
  const res = await eproloTestConnection();
  await audit(admin.id, "eprolo.connection_test", "EproloAccount", "default", res.message);
  revalidatePath("/admin/eprolo");
  redirect(withFlash("/admin/eprolo", res.ok ? "ok" : "error", res.message));
}

export async function pullEproloCatalogAction(form: FormData) {
  const admin = await requirePermission("eprolo:manage");
  const pages = Math.min(50, Math.max(1, int(form, "pages", 5)));
  // Resume from saved progress by default. An explicit startPage (> 0) overrides it to
  // retry a specific page; the "Restart" button sends reset instead.
  const startPageRaw = int(form, "startPage", 0);
  const reset = str(form, "reset") === "1";

  // NOTE: redirect() signals by THROWING a NEXT_REDIRECT error. It must therefore stay
  // OUT of the try block — inside it, the catch swallows the successful redirect and
  // reports "NEXT_REDIRECT" as if the pull had failed.
  let res;
  try {
    res = await syncEproloCatalogPages({
      maxPages: pages,
      reset,
      ...(startPageRaw > 0 && !reset ? { page: startPageRaw } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Catalogue pull failed";
    redirect(withFlash("/admin/eprolo", "error", msg));
  }

  await audit(
    admin.id,
    "eprolo.catalog_pull",
    "EproloCatalogItem",
    null,
    `Read ${res.items} products from page ${res.startedPage} (${res.created} new)`,
  );
  revalidatePath("/admin/eprolo");
  revalidatePath("/admin/eprolo/browse");

  const range = res.pages > 1 ? `pages ${res.startedPage}–${res.startedPage + res.pages - 1}` : `page ${res.startedPage}`;
  const gained = `${res.created} new ${res.created === 1 ? "product" : "products"} from ${range}` +
    (res.items > res.created ? ` (${res.items - res.created} were already copied)` : "");
  // A one-off page retry deliberately does not move the crawl, so it must not claim to have
  // saved a new place or to have finished the catalogue.
  const next = !res.resuming
    ? `That was a one-off re-read of ${range}, so your place in the catalogue is unchanged — “Resume pull” still carries on from where it was.`
    : res.status === "COMPLETED"
      ? "That was the last page — you now have the whole catalogue. Use “Restart from page 1” to check for new products."
      : `Saved your place — click “Resume pull” again when you want more (it will carry on from page ${res.nextPage}).`;
  redirect(withFlash("/admin/eprolo", "ok", `Copied ${gained}. ${next}`));
}

export async function resetEproloCatalogAction() {
  const admin = await requirePermission("eprolo:manage");
  await resetEproloImportProgress();
  await audit(admin.id, "eprolo.catalog_reset", "EproloImportProgress", "default", "Reset crawl to page 1");
  revalidatePath("/admin/eprolo");
  redirect(withFlash("/admin/eprolo", "ok", "Done — the next pull will start again from page 1. Nothing was deleted; the products you already copied are kept and will be refreshed."));
}

export async function syncEproloNowAction() {
  const admin = await requirePermission("eprolo:manage");
  const res = await syncEproloCatalog();
  if (res.skipped) redirect(withFlash("/admin/eprolo", "error", res.skipped));
  await audit(admin.id, "eprolo.sync", "EproloProduct", null, `Checked ${res.checked}, updated ${res.updated}, removed ${res.removed}`);
  revalidatePath("/admin/eprolo");
  redirect(withFlash("/admin/eprolo", "ok", `Sync done — checked ${res.checked}, updated ${res.updated}, removed ${res.removed}.`));
}

export async function importEproloProductAction(epId: string, form: FormData) {
  const admin = await requirePermission("eprolo:manage");
  const id = epId || str(form, "epId");
  const storeId = str(form, "storeId");
  const back = "/admin/eprolo/browse";
  // Guarded before the import: an empty storeId means no store was picked, and importing into
  // a fallback would publish the product somewhere the admin did not choose.
  if (!storeId) redirect(withFlash(back, "error", NO_STORE_CHOSEN));
  // Seed the picked store, then let the form's own q/page/filter fields come along, so a
  // successful import lands back on the same search with the same store selected.
  form.set("store", storeId);
  const backToStore = backToBrowse(back, form, ["store", "q", "page", "cat"]);
  const markupRaw = int(form, "markup", 0);
  const res = await importEproloProduct(id, { storeId, ...(markupRaw > 0 ? { markupPercent: markupRaw } : {}) });
  if (!res.ok) redirect(withFlash(backToStore, "error", res.error));
  await audit(admin.id, "eprolo.product_imported", "Product", res.productId, `${id} → store ${res.store.id}`);
  revalidatePath("/admin/eprolo");
  revalidatePath(back);
  // Back to the browse page with the store still selected, so a run of imports needs one pick.
  redirect(withFlash(backToStore, "ok", importSuccessMessage(res.store)));
}

/** Import every selected EPROLO product in one go. See importSelectedCjAction for the rationale. */
export async function importSelectedEproloAction(form: FormData) {
  const admin = await requirePermission("eprolo:manage");
  const storeId = str(form, "storeId");
  const back = "/admin/eprolo/browse";
  if (!storeId) redirect(withFlash(back, "error", NO_STORE_CHOSEN));

  form.set("store", storeId);
  const backToStore = backToBrowse(back, form, ["store", "q", "page", "cat"]);

  const selection = parseSelection(form.getAll("pick").map(String));
  if (selection.error) redirect(withFlash(backToStore, "error", selection.error));

  const markupRaw = int(form, "markup", 0);
  const opts = { storeId, ...(markupRaw > 0 ? { markupPercent: markupRaw } : {}) };

  const outcomes: BulkOutcome[] = [];
  for (const epId of selection.ids) {
    const res = await importEproloProduct(epId, opts);
    outcomes.push(res.ok ? { id: epId, ok: true } : { id: epId, ok: false, error: res.error });
  }

  const summary = bulkSummary(outcomes, selection.skippedNotice);
  await audit(admin.id, "eprolo.products_imported", "Product", null, `${summary.succeeded} imported, ${summary.failed} failed`);
  await logEprolo("import", summary.failed > 0 ? "WARN" : "INFO", `Bulk import: ${summary.message}`);
  revalidatePath("/admin/eprolo");
  revalidatePath(back);

  const retry = retryQuery(summary.failedIds);
  redirect(withFlash(retry ? `${backToStore}${backToStore.includes("?") ? "&" : "?"}retry=${retry}` : backToStore, summary.kind, summary.message));
}
