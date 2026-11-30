"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { audit } from "@/lib/audit";
import { requirePermission } from "@/lib/auth";
import { resetEproloImportProgress, syncEproloCatalogPages } from "@/lib/eprolo/catalog";
import { eproloTestConnection } from "@/lib/eprolo/client";
import { importEproloProduct } from "@/lib/eprolo/products";
import { syncEproloCatalog } from "@/lib/eprolo/sync";
import { int, str, withFlash } from "@/lib/utils";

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

  await audit(admin.id, "eprolo.catalog_pull", "EproloCatalogItem", null, `Cached ${res.items} products from page ${res.startedPage}`);
  revalidatePath("/admin/eprolo");
  revalidatePath("/admin/eprolo/browse");
  redirect(
    withFlash(
      "/admin/eprolo",
      "ok",
      `Copied ${res.items} products (pages ${res.startedPage}–${res.startedPage + res.pages - 1}). ` +
        (res.status === "COMPLETED"
          ? "That was the last page — you now have the whole catalogue. Use “Restart from page 1” to check for new products."
          : `Saved your place — click “Resume pull” again when you want more (it will carry on from page ${res.nextPage}).`),
    ),
  );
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
  const markupRaw = int(form, "markup", 0);
  const res = await importEproloProduct(id, markupRaw > 0 ? { markupPercent: markupRaw } : {});
  const back = "/admin/eprolo/browse";
  if (!res.ok) redirect(withFlash(back, "error", res.error));
  await audit(admin.id, "eprolo.product_imported", "Product", res.productId, id);
  revalidatePath("/admin/eprolo");
  revalidatePath(back);
  redirect(withFlash("/admin/eprolo", "ok", "Product imported and published to the shop."));
}
