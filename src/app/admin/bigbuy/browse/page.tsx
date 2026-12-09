import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft, PackageSearch, Search } from "lucide-react";
import { ImportStoreBar } from "@/components/admin/ImportStoreBar";
import { BulkBar } from "@/components/admin/BulkBar";
import { SubmitButton } from "@/components/client";
import { Badge, Card, EmptyState, Flash, PageHeader, ProductThumb } from "@/components/ui";
import { bbBrowse, type BbBrowseItem } from "@/lib/bigbuy/catalog";
import { BULK_LIMIT, parseRetry, preTicked, selectAllHrefs } from "@/lib/bulk-import";
import { db } from "@/lib/db";
import { importSelectedBigBuyAction, pullFirstBigBuyTaxonomyAction } from "../actions";

export const metadata: Metadata = { title: "Browse BigBuy products · Admin" };

type SP = Promise<{ q?: string; tax?: string; page?: string; store?: string; retry?: string; all?: string; ok?: string; error?: string }>;

const PAGE_SIZE = 24;

export default async function BigBuyBrowse({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const keyword = (sp.q ?? "").trim();
  const taxonomy = Number(sp.tax) || undefined;
  const page = Math.max(1, Number(sp.page) || 1);
  const storeId = (sp.store ?? "").trim();

  // NOTE: this page used to call topUpBigBuyCatalog() here, which pulled a WHOLE BigBuy
  // first-level taxonomy — up to six large API calls and thousands of products — inside the
  // render, with the admin waiting on it. That is a page load measured in minutes and a
  // likely request timeout. BigBuy's catalogue is loaded by /api/cron/bigbuy in the
  // background instead, and the empty state below offers a one-click load for a server with
  // no cron scheduled, where the admin can see what they are asking for.
  const { items, total } = await bbBrowse({ keyword: keyword || undefined, taxonomy, page, pageSize: PAGE_SIZE });

  const cachedTotal = await db.bigBuyCatalogItem.count();
  const importedStores = await importedStoreNames(items.map((i) => i.bbSku));
  const retryIds = parseRetry(sp.retry);
  const allSelected = sp.all === "1";
  const eligible = items.filter((i) => importedStores.get(i.bbSku) === undefined).map((i) => i.bbSku);
  // Tick only what one batch can import, so the page never contradicts the counter.
  const ticked = allSelected ? preTicked(eligible, BULK_LIMIT) : new Set<string>();
  const hrefs = selectAllHrefs("/admin/bigbuy/browse", { q: keyword, tax: taxonomy, store: storeId, page: page > 1 ? page : undefined });

  return (
    <>
      <Link href="/admin/bigbuy" className="mb-3 inline-flex items-center gap-1 text-sm text-ink-500 hover:text-ink-800">
        <ArrowLeft size={14} /> BigBuy
      </Link>
      <PageHeader title="Browse BigBuy products" description="Search the cached BigBuy catalogue and import products into the store you choose." />
      <Flash ok={sp.ok} error={sp.error} />


      {cachedTotal === 0 ? (
        <>
          <EmptyState
            icon={PackageSearch}
            title="No products yet"
            description="BigBuy's catalogue is loaded in the background, one category at a time, by the scheduled job on the BigBuy page. If nothing is arriving, check the connection there — and that the background jobs are running."
          />
          <Card className="mt-4 p-4 text-sm">
            <p className="text-ink-600">
              Nothing scheduled on this server? Load the first category now. BigBuy serves a whole category at a time, so
              this takes several minutes and several large requests — leave the tab open.
            </p>
            <form action={pullFirstBigBuyTaxonomyAction} className="mt-3">
              <SubmitButton className="btn btn-secondary" pendingText="Loading — this takes a few minutes…">
                Load the first category now
              </SubmitButton>
            </form>
          </Card>
        </>
      ) : (
        <>
          <Card className="mb-6 p-4">
            <form className="flex gap-2" action="/admin/bigbuy/browse" method="get">
              {taxonomy ? <input type="hidden" name="tax" value={taxonomy} /> : null}
              {storeId ? <input type="hidden" name="store" value={storeId} /> : null}
              <input name="q" defaultValue={keyword} placeholder="Search by name or SKU…" className="input flex-1" type="search" />
              <SubmitButton className="btn btn-primary inline-flex items-center gap-2" pendingText="Searching…">
                <Search size={16} /> Search
              </SubmitButton>
            </form>
          </Card>

          {items.length === 0 ? (
            <EmptyState icon={PackageSearch} title="No products found" />
          ) : (
            <>
              <p className="mb-3 text-sm text-ink-500">{total.toLocaleString()} results</p>
              {/* One form around the whole grid — see the EPROLO browse page for why. */}
              <form action={importSelectedBigBuyAction}>
                <input type="hidden" name="storeId" value={storeId} />
                {keyword ? <input type="hidden" name="q" value={keyword} /> : null}
                {taxonomy ? <input type="hidden" name="tax" value={taxonomy} /> : null}
                {page > 1 ? <input type="hidden" name="page" value={page} /> : null}

                <BulkBar
                  action={importSelectedBigBuyAction}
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
                      key={p.bbSku}
                      p={p}
                      inStore={importedStores.get(p.bbSku)}
                      retry={retryIds.includes(p.bbSku)}
                      ticked={ticked.has(p.bbSku)}
                      disabled={false}
                    />
                  ))}
                </div>
              </form>

              <div className="mt-6 flex items-center justify-between text-sm">
                <PageLink keyword={keyword} taxonomy={taxonomy} storeId={storeId} page={page - 1} disabled={page <= 1}>
                  ← Previous
                </PageLink>
                <span className="text-ink-500">Page {page}</span>
                <PageLink keyword={keyword} taxonomy={taxonomy} storeId={storeId} page={page + 1} disabled={page * PAGE_SIZE >= total}>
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
 * bbSku → the name of the store the product was imported into ("" when the listing has since
 * been deleted but the BigBuyProduct mapping remains). Absent means "not imported".
 */
async function importedStoreNames(skus: string[]): Promise<Map<string, string>> {
  if (skus.length === 0) return new Map();
  const mapped = await db.bigBuyProduct.findMany({ where: { bbSku: { in: skus } }, select: { bbSku: true, productId: true } });
  if (mapped.length === 0) return new Map();
  const listings = await db.storeProduct.findMany({
    where: { productId: { in: mapped.map((m) => m.productId) } },
    select: { productId: true, store: { select: { name: true } } },
  });
  const byProduct = new Map(listings.map((l) => [l.productId, l.store.name]));
  return new Map(mapped.map((m) => [m.bbSku, byProduct.get(m.productId) ?? ""]));
}

function ProductCard({
  p,
  inStore,
  retry,
  ticked,
  disabled,
}: {
  p: BbBrowseItem;
  inStore: string | undefined;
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
        <span>BigBuy cost ≈ €{(p.costCents / 100).toFixed(2)}</span>
        {p.stock > 0 ? (
          <Badge className="bg-emerald-100 text-emerald-700">{p.stock} in stock</Badge>
        ) : (
          <Badge className="bg-red-100 text-red-700">Out of stock</Badge>
        )}
      </div>
      {inStore !== undefined ? (
        <p className="mt-3 rounded-lg bg-ink-50 py-2 text-center text-xs text-ink-500">
          {inStore ? `Imported → ${inStore}` : "Imported"}
        </p>
      ) : (
        <label
          className="mt-3 inline-flex cursor-pointer items-center gap-2 rounded-lg border border-ink-200 px-3 py-2 text-sm hover:bg-ink-50"
          title={disabled ? "Choose a store first" : undefined}
        >
          <input type="checkbox" name="pick" value={p.bbSku} defaultChecked={retry || ticked} disabled={disabled} className="h-4 w-4" />
          {retry ? "Retry this one" : "Select"}
        </label>
      )}
    </Card>
  );
}

function PageLink({
  keyword,
  taxonomy,
  storeId,
  page,
  disabled,
  children,
}: {
  keyword: string;
  taxonomy?: number;
  storeId: string;
  page: number;
  disabled: boolean;
  children: React.ReactNode;
}) {
  if (disabled) return <span className="text-ink-300">{children}</span>;
  const qs = new URLSearchParams();
  if (keyword) qs.set("q", keyword);
  if (taxonomy) qs.set("tax", String(taxonomy));
  if (storeId) qs.set("store", storeId);
  qs.set("page", String(page));
  return (
    <Link href={`/admin/bigbuy/browse?${qs}`} className="text-brand-600 hover:underline">
      {children}
    </Link>
  );
}
