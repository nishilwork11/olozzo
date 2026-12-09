"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { audit } from "@/lib/audit";
import { requirePermission } from "@/lib/auth";
import { cjTestConnection } from "@/lib/cj/client";
import { importCjProduct } from "@/lib/cj/products";
import { syncCjCatalog } from "@/lib/cj/sync";
import { type BulkOutcome, bulkSummary, CJ_BULK_LIMIT, parseSelection, retryQuery } from "@/lib/bulk-import";
import { logCj } from "@/lib/cj/log";
import { importSuccessMessage, NO_STORE_CHOSEN } from "@/lib/import-target";
import { backToBrowse, int, str, withFlash } from "@/lib/utils";

export async function testCjConnection() {
  const admin = await requirePermission("cj:manage");
  const res = await cjTestConnection();
  await audit(admin.id, "cj.connection_test", "CjAccount", "default", res.message);
  revalidatePath("/admin/cj");
  redirect(withFlash("/admin/cj", res.ok ? "ok" : "error", res.message));
}

export async function importCjProductAction(pid: string, form: FormData) {
  const admin = await requirePermission("cj:manage");
  const storeId = str(form, "storeId");
  const back = "/admin/cj/browse";
  // Guarded before the CJ API call: an empty storeId means no store was picked, and importing
  // into a fallback would publish the product somewhere the admin did not choose.
  if (!storeId) redirect(withFlash(back, "error", NO_STORE_CHOSEN));
  // Seed the picked store, then let the form's own q/page/filter fields come along, so a
  // successful import lands back on the same search with the same store selected.
  form.set("store", storeId);
  const backToStore = backToBrowse(back, form, ["store", "q", "page"]);
  const markupRaw = int(form, "markup", 0);
  const res = await importCjProduct(pid, { storeId, ...(markupRaw > 0 ? { markupPercent: markupRaw } : {}) });
  if (!res.ok) redirect(withFlash(backToStore, "error", res.error));
  await audit(admin.id, "cj.product_imported", "Product", res.productId, `${pid} → store ${res.store.id}`);
  revalidatePath("/admin/cj");
  revalidatePath(back);
  // Back to the browse page with the store still selected, so a run of imports needs one pick.
  redirect(withFlash(backToStore, "ok", importSuccessMessage(res.store)));
}

/**
 * Refresh cost and stock for already-imported CJ products, now.
 *
 * The same job /api/cron/cj runs on a schedule. BigBuy and EPROLO have had this button since
 * they were built; CJ never did, so an admin who needed stock refreshed before the next tick
 * had no way to ask for it.
 */
export async function syncCjNowAction() {
  const admin = await requirePermission("cj:manage");
  const res = await syncCjCatalog();
  await audit(admin.id, "cj.sync", "CjProduct", null, `Checked ${res.checked}, updated ${res.updated}, removed ${res.removed}`);
  revalidatePath("/admin/cj");
  redirect(
    withFlash("/admin/cj", "ok", `Sync done — checked ${res.checked}, updated ${res.updated}, removed ${res.removed}.`),
  );
}

/**
 * Import every selected CJ product in one go.
 *
 * Reuses importCjProduct() per product rather than reimplementing anything: it is already
 * idempotent (CjProduct.cjPid is unique) and already reports its own errors, so a retry of a
 * batch that half-succeeded cannot duplicate the half that worked. Sequential on purpose —
 * the CJ client serialises every call behind a 1100 ms throttle anyway, so firing them in
 * parallel would buy nothing and risk a rate limit.
 */
export async function importSelectedCjAction(form: FormData) {
  const admin = await requirePermission("cj:manage");
  const storeId = str(form, "storeId");
  const back = "/admin/cj/browse";
  if (!storeId) redirect(withFlash(back, "error", NO_STORE_CHOSEN));

  form.set("store", storeId);
  const backToStore = backToBrowse(back, form, ["store", "q", "page"]);

  const selection = parseSelection(form.getAll("pick").map(String), CJ_BULK_LIMIT);
  if (selection.error) redirect(withFlash(backToStore, "error", selection.error));

  const markupRaw = int(form, "markup", 0);
  const opts = { storeId, ...(markupRaw > 0 ? { markupPercent: markupRaw } : {}) };

  const outcomes: BulkOutcome[] = [];
  for (const pid of selection.ids) {
    const res = await importCjProduct(pid, opts);
    outcomes.push(res.ok ? { id: pid, ok: true } : { id: pid, ok: false, error: res.error });
  }

  const summary = bulkSummary(outcomes, selection.skippedNotice);
  await audit(admin.id, "cj.products_imported", "Product", null, `${summary.succeeded} imported, ${summary.failed} failed`);
  await logCj("import", summary.failed > 0 ? "WARN" : "INFO", `Bulk import: ${summary.message}`);
  revalidatePath("/admin/cj");
  revalidatePath(back);

  const retry = retryQuery(summary.failedIds);
  redirect(withFlash(retry ? `${backToStore}${backToStore.includes("?") ? "&" : "?"}retry=${retry}` : backToStore, summary.kind, summary.message));
}
