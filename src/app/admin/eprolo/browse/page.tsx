import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft, PackageSearch, Search } from "lucide-react";
import { SubmitButton } from "@/components/client";
import { Badge, Card, EmptyState, Flash, PageHeader, ProductThumb } from "@/components/ui";
import { db } from "@/lib/db";
import { epBrowse, epCategories, type EpBrowseItem } from "@/lib/eprolo/catalog";
import { importEproloProductAction } from "../actions";

export const metadata: Metadata = { title: "Browse EPROLO products · Admin" };

type SP = Promise<{ q?: string; cat?: string; page?: string; ok?: string; error?: string }>;

const PAGE_SIZE = 24;

export default async function EproloBrowse({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const keyword = (sp.q ?? "").trim();
  const category = (sp.cat ?? "").trim() || undefined;
  const page = Math.max(1, Number(sp.page) || 1);

  const [{ items, total }, categories, cachedTotal] = await Promise.all([
    epBrowse({ keyword: keyword || undefined, category, page, pageSize: PAGE_SIZE }),
    epCategories(),
    db.eproloCatalogItem.count(),
  ]);

  const importedIds = new Set(
    items.length
      ? (await db.eproloProduct.findMany({ where: { epId: { in: items.map((i) => i.epId) } }, select: { epId: true } })).map(
          (e) => e.epId,
        )
      : [],
  );

  return (
    <>
      <Link href="/admin/eprolo" className="mb-3 inline-flex items-center gap-1 text-sm text-ink-500 hover:text-ink-800">
        <ArrowLeft size={14} /> EPROLO
      </Link>
      <PageHeader
        title="Browse EPROLO products"
        description="Search the cached EPROLO catalogue and import products into the Olozzo shop."
      />
      <Flash ok={sp.ok} error={sp.error} />

      {cachedTotal === 0 ? (
        <EmptyState
          icon={PackageSearch}
          title="No cached products yet"
          description="Use “Pull catalogue” on the EPROLO page to fill the cache. That needs EPROLO switched on: set EPROLO_CONTRACT_READY=&quot;true&quot; in .env and restart the server."
        />
      ) : (
        <>
          <Card className="mb-6 p-4">
            <form className="flex flex-wrap gap-2" action="/admin/eprolo/browse" method="get">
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
                    <option key={c} value={c}>
                      {c}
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
              <p className="mb-3 text-sm text-ink-500">{total.toLocaleString()} results</p>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {items.map((p) => (
                  <ProductCard key={p.epId} p={p} imported={importedIds.has(p.epId)} />
                ))}
              </div>

              <div className="mt-6 flex items-center justify-between text-sm">
                <PageLink keyword={keyword} category={category} page={page - 1} disabled={page <= 1}>
                  ← Previous
                </PageLink>
                <span className="text-ink-500">Page {page}</span>
                <PageLink keyword={keyword} category={category} page={page + 1} disabled={page * PAGE_SIZE >= total}>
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

function ProductCard({ p, imported }: { p: EpBrowseItem; imported: boolean }) {
  return (
    <Card className="flex flex-col p-4">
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
      {imported ? (
        <button type="button" disabled className="btn btn-secondary mt-3 w-full cursor-default opacity-60">
          Imported
        </button>
      ) : (
        <form action={importEproloProductAction.bind(null, p.epId)} className="mt-3">
          <SubmitButton className="btn btn-primary w-full" pendingText="Importing…">
            Import
          </SubmitButton>
        </form>
      )}
    </Card>
  );
}

function PageLink({
  keyword,
  category,
  page,
  disabled,
  children,
}: {
  keyword: string;
  category?: string;
  page: number;
  disabled: boolean;
  children: React.ReactNode;
}) {
  if (disabled) return <span className="text-ink-300">{children}</span>;
  const qs = new URLSearchParams();
  if (keyword) qs.set("q", keyword);
  if (category) qs.set("cat", category);
  qs.set("page", String(page));
  return (
    <Link href={`/admin/eprolo/browse?${qs}`} className="text-brand-600 hover:underline">
      {children}
    </Link>
  );
}
