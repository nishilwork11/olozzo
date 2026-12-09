import type { Metadata } from "next";
import Link from "next/link";
import { Database, FileWarning, PackageSearch, PlugZap, RefreshCw } from "lucide-react";
import { CronStatus } from "@/components/admin/CronStatus";
import { SubmitButton } from "@/components/client";
import { Badge, Card, CardHeader, EmptyState, Flash, PageHeader, StatusBadge } from "@/components/ui";
import { db } from "@/lib/db";
import { getEproloImportProgress } from "@/lib/eprolo/catalog";
import { eproloStatus } from "@/lib/eprolo/client";
import { orderApiLabel } from "@/lib/eprolo/gates";
import { formatDateTime } from "@/lib/utils";
import { pullEproloCatalogAction, resetEproloCatalogAction, syncEproloNowAction, testEproloConnection } from "./actions";

export const metadata: Metadata = { title: "EPROLO · Admin" };

export default async function AdminEprolo({ searchParams }: { searchParams: Promise<{ ok?: string; error?: string }> }) {
  const flash = await searchParams;
  const [status, imported, logs, cachedCount, pendingPush, progress] = await Promise.all([
    eproloStatus(),
    db.eproloProduct.findMany({ orderBy: { createdAt: "desc" }, take: 50 }),
    db.eproloSyncLog.findMany({ orderBy: { createdAt: "desc" }, take: 15 }),
    db.eproloCatalogItem.count(),
    db.supplierOrder.count({ where: { eproloOrderId: null, supplier: { user: { email: "eprolo@olozzo.internal" } } } }),
    getEproloImportProgress(),
  ]);
  const products = await db.product.findMany({
    where: { id: { in: imported.map((e) => e.productId) } },
    select: { id: true, title: true },
  });
  const titleOf = new Map(products.map((p) => [p.id, p.title]));

  return (
    <>
      <PageHeader
        title="EPROLO"
        description="Browse EPROLO's catalogue and add the products you want to your shop. Once a customer pays, EPROLO orders are handled automatically — your normal checkout is unaffected."
      />
      <Flash {...flash} />

      <CronStatus supplier="eprolo" path="/api/cron/eprolo" />

      {!status.contractReady && (
        <Card className="mb-6 border-amber-200 bg-amber-50 p-5">
          <div className="flex items-start gap-3">
            <FileWarning className="mt-0.5 shrink-0 text-amber-600" size={20} />
            <div className="text-sm">
              <p className="font-semibold text-amber-900">EPROLO is not switched on yet</p>
              <p className="mt-1 text-amber-800">
                The EPROLO API is implemented — catalogue, import, stock sync, order push and tracking. It stays inert
                until you turn it on, so nothing here contacts EPROLO and the background jobs skip.
              </p>
              <p className="mt-2 text-amber-800">
                Set <code className="rounded bg-amber-100 px-1">EPROLO_CONTRACT_READY=true</code> for the product calls.
                Order push has its own switch,{" "}
                <code className="rounded bg-amber-100 px-1">EPROLO_ORDERS_ENABLED</code>, which stays off until a sandbox
                order has been checked end to end. Funding an EPROLO order is always a human action.
              </p>
            </div>
          </div>
        </Card>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="p-6 lg:col-span-1">
          <div className="flex items-center gap-2">
            <PlugZap className="text-brand-600" size={18} />
            <h2 className="font-semibold">Connection</h2>
          </div>
          <div className="mt-4 space-y-2 text-sm">
            <div className="flex items-center justify-between">
              <span className="text-ink-500">Status</span>
              <StatusBadge status={status.status} />
            </div>
            <div className="flex items-center justify-between">
              <span className="text-ink-500">Credentials</span>
              <Badge className={status.configured ? "bg-emerald-100 text-emerald-700" : "bg-amber-100 text-amber-700"}>
                {status.configured ? "Key + secret set" : "Not configured"}
              </Badge>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-ink-500">Base URL</span>
              <span className="text-xs text-ink-500">{status.baseUrl}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-ink-500">Product API</span>
              <Badge className={status.contractReady ? "bg-emerald-100 text-emerald-700" : "bg-amber-100 text-amber-700"}>
                {status.contractReady ? "Implemented" : "Not enabled"}
              </Badge>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-ink-500">Order API</span>
              <Badge className={status.ordersReady ? "bg-emerald-100 text-emerald-700" : "bg-amber-100 text-amber-700"}>
                {orderApiLabel(status)}
              </Badge>
            </div>
            {status.lastCheckAt && (
              <div className="flex items-center justify-between">
                <span className="text-ink-500">Last checked</span>
                <span>{formatDateTime(status.lastCheckAt)}</span>
              </div>
            )}
            {status.lastError && <p className="rounded-lg bg-red-50 p-2 text-xs text-red-700">{status.lastError}</p>}
          </div>
          {!status.configured && (
            <p className="mt-3 text-xs text-ink-500">
              Set <code className="rounded bg-ink-100 px-1">EPROLO_API_KEY</code> and{" "}
              <code className="rounded bg-ink-100 px-1">EPROLO_API_SECRET</code> in your environment (see{" "}
              <code className="rounded bg-ink-100 px-1">.env.example</code>), then test the connection.
            </p>
          )}
          <form action={testEproloConnection} className="mt-4">
            <SubmitButton className="btn btn-primary w-full" pendingText="Testing…">Test connection</SubmitButton>
          </form>
          <Link href="/admin/eprolo/browse" className="btn btn-secondary mt-2 flex w-full items-center justify-center gap-2">
            <PackageSearch size={16} /> Browse EPROLO products
          </Link>
        </Card>

        <Card className="p-6 lg:col-span-2">
          <div className="flex items-center gap-2">
            <Database className="text-brand-600" size={18} />
            <h2 className="font-semibold">Catalogue</h2>
          </div>
          {/* EPROLO's catalogue endpoint takes only a page number: no search, no total (see
              src/lib/eprolo/catalog-schedule.ts). A local snapshot is therefore unavoidable,
              but filling it is not the admin's job — the cron and the browse page both do it.
              So this panel reports, and the controls below are a troubleshooting fallback. */}
          <p className="mt-2 text-sm text-ink-500">
            <span className="font-medium text-ink-700">{cachedCount.toLocaleString()}</span> EPROLO products are ready to
            search and add to your shop
            {progress.completedAt ? " — that is EPROLO's whole catalogue." : ", and more load on their own as you browse."}{" "}
            Nothing to do here: go to <strong>Browse EPROLO products</strong> and add the ones you want.
          </p>
          <Link href="/admin/eprolo/browse" className="btn btn-primary mt-3 inline-flex items-center gap-2">
            <PackageSearch size={16} /> Browse EPROLO products
          </Link>

          <details className="mt-4 text-sm">
            <summary className="cursor-pointer text-xs text-ink-500 hover:text-ink-700">
              Loading details and manual controls
            </summary>
            <p className="mt-2 text-xs text-ink-400">
              EPROLO hands its catalogue over about 20 products at a time and offers no way to search it, so Olozzo keeps
              its own copy and fills it gradually — in the background, and as you browse. You should not need anything
              here; it is for checking progress or forcing a load when something has gone wrong.
            </p>
            <div className="mt-3 rounded-lg border border-ink-100 bg-ink-50 p-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-ink-700">How far you&apos;ve got</span>
                <StatusBadge status={progress.status} />
              </div>
              <dl className="mt-2 grid grid-cols-2 gap-x-6 gap-y-1 text-xs text-ink-600 sm:grid-cols-4">
                <div><dt className="text-ink-400">Last page finished</dt><dd className="font-medium">{progress.lastPage || "—"}</dd></div>
                <div><dt className="text-ink-400">Next load starts at</dt><dd className="font-medium">{progress.completedAt ? "all done" : `page ${progress.nextPage}`}</dd></div>
                <div><dt className="text-ink-400">Pages done in total</dt><dd className="font-medium">{progress.pagesProcessed}</dd></div>
                {/* The live row count, not the loader's running total: the total counts products
                    gained, so it resets with the crawl and cannot be the answer to "how many do
                    I have?" after a restart. */}
                <div><dt className="text-ink-400">Products copied</dt><dd className="font-medium">{cachedCount.toLocaleString()}</dd></div>
              </dl>
              {progress.lastRunAt && <p className="mt-1 text-xs text-ink-400">Last used {formatDateTime(progress.lastRunAt)}</p>}
              {progress.lastError && <p className="mt-2 rounded bg-red-50 p-2 text-xs text-red-700">{progress.lastError}</p>}
            </div>

            <form action={pullEproloCatalogAction} className="mt-3 flex flex-wrap items-end gap-2">
              {/* EPROLO's catalogue endpoint takes only a page number — it has no keyword
                  or category filter — so offering those boxes here would be a lie. Search
                  happens on the Browse page, against the cache this fills. */}
              <label className="text-sm">
                <span className="mb-1 block text-ink-500">How many pages this time</span>
                <input name="pages" type="number" min="1" max="50" defaultValue="5" className="input w-24" />
              </label>
              <label className="text-sm">
                <span className="mb-1 block text-ink-500">Start page (leave blank)</span>
                <input name="startPage" type="number" min="1" placeholder="auto" className="input w-28" />
              </label>
              <p className="w-full text-xs text-ink-400">
                Loads more pages immediately instead of waiting. &ldquo;Start page&rdquo; is only for re-trying one page
                that failed; leave it blank otherwise. Nothing is ever loaded twice.
              </p>
              {status.contractReady ? (
                <SubmitButton className="btn btn-secondary" pendingText="Loading…">
                  Load more now
                </SubmitButton>
              ) : (
                <button type="button" disabled className="btn btn-secondary cursor-default opacity-60">
                  Load more now
                </button>
              )}
            </form>
            {status.contractReady && (progress.lastPage > 0 || progress.completedAt) && (
              <form action={resetEproloCatalogAction} className="mt-2">
                <SubmitButton className="btn btn-ghost text-xs" pendingText="Restarting…">
                  Re-check the whole catalogue from page 1 (deletes nothing)
                </SubmitButton>
              </form>
            )}
          </details>
          <hr className="my-4 border-ink-100" />
          <form action={syncEproloNowAction}>
            {status.contractReady ? (
              <SubmitButton className="btn btn-secondary inline-flex items-center gap-2" pendingText="Syncing…">
                <RefreshCw size={15} /> Sync imported products now
              </SubmitButton>
            ) : (
              <button type="button" disabled className="btn btn-secondary inline-flex cursor-default items-center gap-2 opacity-60">
                <RefreshCw size={15} /> Sync imported products now
              </button>
            )}
          </form>
          <p className="mt-2 text-xs text-ink-400">
            Checks EPROLO for the latest cost and stock on the products you&apos;ve already added, and hides any that EPROLO
            has stopped selling. It never changes your own selling prices. This also runs on its own in the background.
          </p>
          {pendingPush > 0 && (
            <p className="mt-3 rounded-lg bg-ink-50 p-2 text-xs text-ink-600">
              <span className="font-medium">{pendingPush}</span> paid fulfilment{pendingPush === 1 ? "" : "s"} waiting to be
              submitted to EPROLO. They are pushed by <code className="rounded bg-ink-100 px-1">/api/cron/eprolo</code>.
            </p>
          )}
        </Card>
      </div>

      <Card className="mt-6">
        <CardHeader title={`Imported products (${imported.length})`} />
        {imported.length === 0 ? (
          <EmptyState icon={PackageSearch} title="Nothing imported yet" />
        ) : (
          <table className="table-base">
            <thead>
              <tr>
                <th>Product</th>
                <th>EPROLO SKU</th>
                <th>Sync</th>
                <th>Last synced</th>
                <th>Imported</th>
              </tr>
            </thead>
            <tbody>
              {imported.map((e) => (
                <tr key={e.id}>
                  <td>{titleOf.get(e.productId) ?? <span className="text-ink-400">(removed)</span>}</td>
                  <td className="font-mono text-xs">{e.epSku}</td>
                  <td>
                    <StatusBadge status={e.syncStatus} />
                  </td>
                  <td className="text-xs text-ink-500">{e.lastSyncedAt ? formatDateTime(e.lastSyncedAt) : "—"}</td>
                  <td className="text-xs text-ink-500">{formatDateTime(e.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Card className="mt-6">
        <CardHeader title="Recent EPROLO activity" />
        {logs.length === 0 ? (
          <EmptyState icon={PlugZap} title="No EPROLO activity logged yet" />
        ) : (
          <ul className="divide-y divide-ink-100 text-sm">
            {logs.map((l) => (
              <li key={l.id} className="flex items-center justify-between px-5 py-2">
                <span>
                  <Badge
                    className={
                      l.level === "ERROR"
                        ? "bg-red-100 text-red-700"
                        : l.level === "WARN"
                          ? "bg-amber-100 text-amber-700"
                          : "bg-ink-100 text-ink-600"
                    }
                  >
                    {l.kind}
                  </Badge>{" "}
                  {l.message}
                </span>
                <span className="shrink-0 pl-3 text-xs text-ink-400">{formatDateTime(l.createdAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}
