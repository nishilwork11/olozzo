import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft, PackageSearch, Search } from "lucide-react";
import { ImportStoreBar } from "@/components/admin/ImportStoreBar";
import { BulkBar } from "@/components/admin/BulkBar";
import { SubmitButton } from "@/components/client";
import { Badge, Card, EmptyState, Flash, PageHeader, ProductThumb } from "@/components/ui";
import { db } from "@/lib/db";
import { epBrowse, epCategories, type EpBrowseItem, getEproloImportProgress, topUpEproloCatalog } from "@/lib/eprolo/catalog";
import { BULK_LIMIT, parseRetry, preTicked, selectAllHrefs } from "@/lib/bulk-import";
import { flagDuplicateNames } from "@/lib/eprolo/duplicates";
import { importSelectedEproloAction } from "../actions";

export const metadata: Metadata = { title: "Browse EPROLO products · Admin" };

type SP = Promise<{ q?: string; cat?: string; page?: string; store?: string; retry?: string; all?: string; ok?: string; error?: string }>;

const PAGE_SIZE = 24;

export default async function EproloBrowse({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const keyword = (sp.q ?? "").trim();
  const category = (sp.cat ?? "").trim() || undefined;
  const page = Math.max(1, Number(sp.page) || 1);
  const storeId = (sp.store ?? "").trim();

  // Fill the snapshot with whatever this view needs before reading it, so the admin never
  // has to think about the catalogue pull. EPROLO's endpoint has no search and no total
  // (see src/lib/eprolo/catalog-schedule.ts), so a local snapshot is unavoidable — but
  // keeping it filled is not the admin's job. Bounded, and silent on failure.
  await topUpEproloCatalog(page * PAGE_SIZE);

  const [{ items, total }, categories, cachedTotal, progress] = await Promise.all([
    epBrowse({ keyword: keyword || undefined, category, page, pageSize: PAGE_SIZE }),
    epCategories(),
    db.eproloCatalogItem.count(),
    getEproloImportProgress(),
  ]);

  const importedStores = await importedStoreNames(items.map((i) => i.epId));
  // EPROLO lists some products more than once under different ids. Flag them rather than
  // merge them — see src/lib/eprolo/duplicates.ts.
  const duplicates = flagDuplicateNames(items);
  // Products that failed the last batch come back pre-ticked, so a retry imports only those.
  const retryIds = parseRetry(sp.retry);
  const allSelected = sp.all === "1";
  const eligible = items.filter((i) => importedStores.get(i.epId) === undefined).map((i) => i.epId);
  // Tick only what one batch can import, so the page never contradicts the counter.
  const ticked = allSelected ? preTicked(eligible, BULK_LIMIT) : new Set<string>();
  const hrefs = selectAllHrefs("/admin/eprolo/browse", { q: keyword, cat: category, store: storeId, page: page > 1 ? page : undefined });

  return (
    <>
      <Link href="/admin/eprolo" className="mb-3 inline-flex items-center gap-1 text-sm text-ink-500 hover:text-ink-800">
        <ArrowLeft size={14} /> EPROLO
      </Link>
      <PageHeader
        title="Browse EPROLO products"
        description="Search the cached EPROLO catalogue and import products into the store you choose."
      />
      <Flash ok={sp.ok} error={sp.error} />


      {cachedTotal === 0 ? (
        <EmptyState
          icon={PackageSearch}
          title="No products yet"
          description="Olozzo could not reach EPROLO to load its catalogue. Check the connection on the EPROLO page — the integration must be switched on there (EPROLO_CONTRACT_READY) before any products arrive."
        />
      ) : (
        <>
          <Card className="mb-6 p-4">
            <form className="flex flex-wrap gap-2" action="/admin/eprolo/browse" method="get">
              {storeId ? <input type="hidden" name="store" value={storeId} /> : null}
              <input
                name="q"
                defaultValue={keyword}
                placeholder="Search by name or SKU…"
                className="input min-w-48 flex-1"
                type="search"
              />
              {categories.length > 0 && (
                <select name="cat" defaultValue={category ?? ""} className="input w-48">
                  <option value="">All categories</option>
                  {categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      Category {c.id} — {c.count.toLocaleString()} {c.count === 1 ? "product" : "products"}
                    </option>
                  ))}
                </select>
              )}
              <SubmitButton className="btn btn-primary inline-flex items-center gap-2" pendingText="Searching…">
                <Search size={16} /> Search
              </SubmitButton>
            </form>
          </Card>

          {items.length === 0 ? (
            <EmptyState icon={PackageSearch} title="No products found" />
          ) : (
            <>
              <p className="mb-3 text-sm text-ink-500">
                {total.toLocaleString()} results
                {/* Be honest that a search only covers what has loaded so far: EPROLO cannot be
                    searched directly, so results come from the part of its catalogue Olozzo holds. */}
                {!progress.completedAt && (
                  <span className="text-ink-400">
                    {" "}
                    from the {cachedTotal.toLocaleString()} EPROLO products loaded so far — more are still arriving.
                  </span>
                )}
              </p>
              {/* ONE form around the whole grid: the checkboxes are its fields, so a batch is a
                  single submit and a single page load. Nested per-card forms are not valid HTML,
                  which is why the old per-card Import buttons are now a tick plus one button. */}
              <form action={importSelectedEproloAction}>
                <ImportStoreBar storeId={storeId} />
                {keyword ? <input type="hidden" name="q" value={keyword} /> : null}
                {category ? <input type="hidden" name="cat" value={category} /> : null}
                {page > 1 ? <input type="hidden" name="page" value={page} /> : null}

                <BulkBar
                  action={importSelectedEproloAction}
                  limit={BULK_LIMIT}
                  selectable={eligible.length}
                  allSelected={allSelected}
                  selectAllHref={hrefs.selectAll}
                  clearHref={hrefs.clear}
                  disabled={false}
                  disabledTitle="Choose a store first"
                />

                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                  {items.map((p) => (
                    <ProductCard
                      key={p.epId}
                      p={p}
                      inStore={importedStores.get(p.epId)}
                      duplicate={duplicates.has(p.epId)}
                      retry={retryIds.includes(p.epId)}
                      ticked={ticked.has(p.epId)}
                      disabled={false}
                    />
                  ))}
                </div>
              </form>

              <div className="mt-6 flex items-center justify-between text-sm">
                <PageLink keyword={keyword} category={category} storeId={storeId} page={page - 1} disabled={page <= 1}>
                  ← Previous
                </PageLink>
                <span className="text-ink-500">Page {page}</span>
                <PageLink keyword={keyword} category={category} storeId={storeId} page={page + 1} disabled={page * PAGE_SIZE >= total}>
                  Next →
                </PageLink>
              </div>
            </>
          )}
        </>
      )}
    </>
  );
}

/**
 * epId → the name of the store the product was imported into ("" when the listing has since
 * been deleted but the EproloProduct mapping remains). Absent means "not imported".
 */
async function importedStoreNames(epIds: string[]): Promise<Map<string, string>> {
  if (epIds.length === 0) return new Map();
  const mapped = await db.eproloProduct.findMany({ where: { epId: { in: epIds } }, select: { epId: true, productId: true } });
  if (mapped.length === 0) return new Map();
  const listings = await db.storeProduct.findMany({
    where: { productId: { in: mapped.map((m) => m.productId) } },
    select: { productId: true, store: { select: { name: true } } },
  });
  const byProduct = new Map(listings.map((l) => [l.productId, l.store.name]));
  return new Map(mapped.map((m) => [m.epId, byProduct.get(m.productId) ?? ""]));
}

function ProductCard({
  p,
  inStore,
  duplicate,
  retry,
  ticked,
  disabled,
}: {
  p: EpBrowseItem;
  inStore: string | undefined;
  duplicate: boolean;
  /** This product failed the last batch, so it is pre-ticked for a retry. */
  retry: boolean;
  /** Pre-ticked by "select all on this page". */
  ticked: boolean;
  disabled: boolean;
}) {
  return (
    <Card className={`flex flex-col p-4${retry ? " border-amber-300 bg-amber-50/40" : ""}`}>
      <ProductThumb src={p.image} alt={p.name} className="mb-3 aspect-square w-full rounded-lg object-cover" />
      <p className="line-clamp-2 min-h-[2.5rem] text-sm font-medium">{p.name}</p>
      <div className="mt-1 flex items-center justify-between text-xs text-ink-500">
        <span>EPROLO cost ≈ €{(p.costCents / 100).toFixed(2)}</span>
        {p.stock > 0 ? (
          <Badge className="bg-emerald-100 text-emerald-700">{p.stock} in stock</Badge>
        ) : (
          <Badge className="bg-red-100 text-red-700">Out of stock</Badge>
        )}
      </div>
      {p.hasVariations && <p className="mt-1 text-xs text-ink-400">Multiple variants</p>}
      {duplicate && (
        <p className="mt-1 text-xs text-amber-700" title="EPROLO lists this product more than once, under different ids. Check before importing both.">
          Also listed elsewhere on this page
        </p>
      )}
      {inStore !== undefined ? (
        <p className="mt-3 rounded-lg bg-ink-50 py-2 text-center text-xs text-ink-500">
          {inStore ? `Imported → ${inStore}` : "Imported"}
        </p>
      ) : (
        <label
          className="mt-3 inline-flex cursor-pointer items-center gap-2 rounded-lg border border-ink-200 px-3 py-2 text-sm hover:bg-ink-50"
          title={disabled ? "Choose a store first" : undefined}
        >
          <input type="checkbox" name="pick" value={p.epId} defaultChecked={retry || ticked} disabled={disabled} className="h-4 w-4" />
          {retry ? "Retry this one" : "Select"}
        </label>
      )}
    </Card>
  );
}

function PageLink({
  keyword,
  category,
  storeId,
  page,
  disabled,
  children,
}: {
  keyword: string;
  category?: string;
  storeId: string;
  page: number;
  disabled: boolean;
  children: React.ReactNode;
}) {
  if (disabled) return <span className="text-ink-300">{children}</span>;
  const qs = new URLSearchParams();
  if (keyword) qs.set("q", keyword);
  if (category) qs.set("cat", category);
  if (storeId) qs.set("store", storeId);
  qs.set("page", String(page));
  return (
    <Link href={`/admin/eprolo/browse?${qs}`} className="text-brand-600 hover:underline">
      {children}
    </Link>
  );
}
