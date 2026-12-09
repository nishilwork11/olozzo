import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft, PackageSearch, Search } from "lucide-react";
import { ImportStoreBar } from "@/components/admin/ImportStoreBar";
import { BulkBar } from "@/components/admin/BulkBar";
import { SubmitButton } from "@/components/client";
import { Card, EmptyState, Flash, PageHeader, ProductThumb } from "@/components/ui";
import { cjConfigured } from "@/lib/cj/client";
import { CJ_BULK_LIMIT, parseRetry, preTicked, selectAllHrefs } from "@/lib/bulk-import";
import { logCj } from "@/lib/cj/log";
import { cjSearch, type CjBrowseItem } from "@/lib/cj/products";
import { db } from "@/lib/db";
import { importSelectedCjAction } from "../actions";

export const metadata: Metadata = { title: "Browse CJ products · Admin" };

type SP = Promise<{ q?: string; page?: string; store?: string; retry?: string; all?: string; ok?: string; error?: string }>;

export default async function CjBrowse({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const keyword = (sp.q ?? "").trim();
  const page = Math.max(1, Number(sp.page) || 1);
  const storeId = (sp.store ?? "").trim();

  let items: CjBrowseItem[] = [];
  let total = 0;
  let fetchError: string | null = null;

  if (!cjConfigured()) {
    fetchError = "CJ is not configured. Set CJ_EMAIL and CJ_API_KEY, then test the connection on the CJdropshipping page.";
  } else {
    try {
      // Page size = batch limit, so "select all on this page" ticks exactly what one batch
      // can import — no silent drop, and the admin never has to re-run to finish a page.
      const res = await cjSearch({ keyword: keyword || undefined, page, pageSize: CJ_BULK_LIMIT });
      items = res.items;
      total = res.total;
    } catch (err) {
      fetchError = err instanceof Error ? err.message : "Failed to load products from CJ.";
      // Logged as well as shown: an intermittent CJ outage is otherwise invisible the moment
      // the admin navigates away, so "Recent activity" never explains the empty screen.
      await logCj("catalog-sync", "ERROR", `Browse search failed: ${fetchError}`, { refId: keyword || undefined });
    }
  }

  // Which of these are already imported, and into which store (dedupe hint in the UI).
  const importedStores = await importedStoreNames(items.map((i) => i.pid));
  const retryIds = parseRetry(sp.retry);
  // Selection lives in the URL (?all=1), so select-all needs no JavaScript — see BulkBar.
  const allSelected = sp.all === "1";
  const eligible = items.filter((i) => importedStores.get(i.pid) === undefined).map((i) => i.pid);
  // Tick only what one batch can import, so the page never contradicts the counter.
  const ticked = allSelected ? preTicked(eligible, CJ_BULK_LIMIT) : new Set<string>();
  const hrefs = selectAllHrefs("/admin/cj/browse", { q: keyword, store: storeId, page: page > 1 ? page : undefined });

  return (
    <>
      <Link href="/admin/cj" className="mb-3 inline-flex items-center gap-1 text-sm text-ink-500 hover:text-ink-800">
        <ArrowLeft size={14} /> CJdropshipping
      </Link>
      <PageHeader title="Browse CJ products" description="Search CJdropshipping's catalogue and import products into the store you choose." />
      <Flash ok={sp.ok} error={sp.error ?? fetchError ?? undefined} />


      <Card className="mb-6 p-4">
        <form className="flex gap-2" action="/admin/cj/browse" method="get">
          {storeId ? <input type="hidden" name="store" value={storeId} /> : null}
          <input
            name="q"
            defaultValue={keyword}
            placeholder="Search products (e.g. phone case)…"
            className="input flex-1"
            type="search"
          />
          <SubmitButton className="btn btn-primary inline-flex items-center gap-2" pendingText="Searching…">
            <Search size={16} /> Search
          </SubmitButton>
        </form>
      </Card>

      {items.length === 0 ? (
        <EmptyState icon={PackageSearch} title={fetchError ? "Could not load products" : "No products found"} />
      ) : (
        <>
          <p className="mb-3 text-sm text-ink-500">{total.toLocaleString()} results</p>
          {/* One form around the whole grid — see the EPROLO browse page for why. */}
          <form action={importSelectedCjAction}>
                <ImportStoreBar storeId={storeId} />
            {keyword ? <input type="hidden" name="q" value={keyword} /> : null}
            {page > 1 ? <input type="hidden" name="page" value={page} /> : null}

            <BulkBar
              action={importSelectedCjAction}
              limit={CJ_BULK_LIMIT}
              selectable={eligible.length}
              allSelected={allSelected}
              selectAllHref={hrefs.selectAll}
              clearHref={hrefs.clear}
              disabled={false}
              disabledTitle="Choose a store first"
            />

            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {items.map((p) => {
                const inStore = importedStores.get(p.pid);
                const retry = retryIds.includes(p.pid);
                return (
                  <Card key={p.pid} className={`flex flex-col p-4${retry ? " border-amber-300 bg-amber-50/40" : ""}`}>
                    <ProductThumb src={p.image} alt={p.name} className="mb-3 aspect-square w-full rounded-lg object-cover" />
                    <p className="line-clamp-2 min-h-[2.5rem] text-sm font-medium">{p.name}</p>
                    <p className="mt-1 text-xs text-ink-500">CJ cost ≈ ${p.priceUsd.toFixed(2)}</p>
                    {inStore !== undefined ? (
                      <p className="mt-3 rounded-lg bg-ink-50 py-2 text-center text-xs text-ink-500">
                        {inStore ? `Imported → ${inStore}` : "Imported"}
                      </p>
                    ) : (
                      <label
                        className="mt-3 inline-flex cursor-pointer items-center gap-2 rounded-lg border border-ink-200 px-3 py-2 text-sm hover:bg-ink-50"
                        title={storeId ? undefined : "Choose a store first"}
                      >
                        <input
                          type="checkbox"
                          name="pick"
                          value={p.pid}
                          defaultChecked={retry || ticked.has(p.pid)}
                          disabled={false}
                          className="h-4 w-4"
                        />
                        {retry ? "Retry this one" : "Select"}
                      </label>
                    )}
                  </Card>
                );
              })}
            </div>
          </form>

          <div className="mt-6 flex items-center justify-between text-sm">
            <PageLink keyword={keyword} storeId={storeId} page={page - 1} disabled={page <= 1}>
              ← Previous
            </PageLink>
            <span className="text-ink-500">Page {page}</span>
            <PageLink keyword={keyword} storeId={storeId} page={page + 1} disabled={items.length < CJ_BULK_LIMIT}>
              Next →
            </PageLink>
          </div>
        </>
      )}
    </>
  );
}

/**
 * pid → the name of the store the product was imported into ("" when the listing has since been
 * deleted but the CjProduct mapping remains). Absent from the map means "not imported".
 */
async function importedStoreNames(pids: string[]): Promise<Map<string, string>> {
  if (pids.length === 0) return new Map();
  const mapped = await db.cjProduct.findMany({ where: { cjPid: { in: pids } }, select: { cjPid: true, productId: true } });
  if (mapped.length === 0) return new Map();
  const listings = await db.storeProduct.findMany({
    where: { productId: { in: mapped.map((m) => m.productId) } },
    select: { productId: true, store: { select: { name: true } } },
  });
  const byProduct = new Map(listings.map((l) => [l.productId, l.store.name]));
  return new Map(mapped.map((m) => [m.cjPid, byProduct.get(m.productId) ?? ""]));
}

function PageLink({
  keyword,
  storeId,
  page,
  disabled,
  children,
}: {
  keyword: string;
  storeId: string;
  page: number;
  disabled: boolean;
  children: React.ReactNode;
}) {
  if (disabled) return <span className="text-ink-300">{children}</span>;
  const qs = new URLSearchParams();
  if (keyword) qs.set("q", keyword);
  if (storeId) qs.set("store", storeId);
  qs.set("page", String(page));
  return (
    <Link href={`/admin/cj/browse?${qs}`} className="text-brand-600 hover:underline">
      {children}
    </Link>
  );
}
