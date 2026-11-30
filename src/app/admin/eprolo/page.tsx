import type { Metadata } from "next";
import Link from "next/link";
import { Database, FileWarning, PackageSearch, PlugZap, RefreshCw } from "lucide-react";
import { SubmitButton } from "@/components/client";
import { Badge, Card, CardHeader, EmptyState, Flash, PageHeader, StatusBadge } from "@/components/ui";
import { db } from "@/lib/db";
import { getEproloImportProgress } from "@/lib/eprolo/catalog";
import { eproloStatus } from "@/lib/eprolo/client";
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
        description="Copy EPROLO's products into Olozzo, then browse them and add the ones you want to your shop. Once a customer pays, EPROLO orders are handled automatically — your normal checkout is unaffected."
      />
      <Flash {...flash} />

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
                {status.ordersReady ? "Implemented" : "Not implemented"}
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
            <h2 className="font-semibold">Catalogue cache</h2>
          </div>
          <p className="mt-2 text-sm text-ink-500">
            This is where you copy EPROLO&apos;s products into Olozzo so you can look through them and add the ones you want
            to your shop. So far <span className="font-medium text-ink-700">{cachedCount.toLocaleString()}</span> products
            have been copied over.
          </p>
          {/* Persistent crawl progress — resumes automatically across sessions. */}
          <div className="mt-4 rounded-lg border border-ink-100 bg-ink-50 p-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-ink-700">How far you&apos;ve got</span>
              <StatusBadge status={progress.status} />
            </div>
            <dl className="mt-2 grid grid-cols-2 gap-x-6 gap-y-1 text-xs text-ink-600 sm:grid-cols-4">
              <div><dt className="text-ink-400">Last page finished</dt><dd className="font-medium">{progress.lastPage || "—"}</dd></div>
              <div><dt className="text-ink-400">Next click starts at</dt><dd className="font-medium">{progress.completedAt ? "all done" : `page ${progress.nextPage}`}</dd></div>
              <div><dt className="text-ink-400">Pages done in total</dt><dd className="font-medium">{progress.pagesProcessed}</dd></div>
              <div><dt className="text-ink-400">Products copied</dt><dd className="font-medium">{progress.itemsCached}</dd></div>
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
            <div className="w-full space-y-2 text-xs text-ink-500">
              <p>
                <strong>What this does:</strong> it copies EPROLO&apos;s products into Olozzo so you can add them to your shop.
                EPROLO only hands them over about 20 at a time (one &ldquo;page&rdquo;), so you bring them in a few pages at a
                time by clicking the button below.
              </p>
              <p>
                <strong>You don&apos;t have to finish in one go.</strong> Olozzo remembers where you stopped, so each time you
                click <strong>Resume pull</strong> it simply carries on from the next page — even if you close this tab or come
                back tomorrow. Nothing is ever copied twice. Just keep clicking it now and then until the box above says
                &ldquo;all done&rdquo;.
              </p>
              <p>
                <strong>Leave both boxes as they are.</strong> &ldquo;How many pages this time&rdquo; (5) is how much to bring
                in per click &mdash; raise it to copy more at once. Leave &ldquo;Start page&rdquo; empty; it&apos;s only for
                re-trying one specific page if something went wrong.
              </p>
              <p>
                Use <strong>Restart from page 1</strong> only when you&apos;ve finished the whole catalogue and want to check
                for brand-new EPROLO products &mdash; it won&apos;t delete anything you already have. To search what
                you&apos;ve copied and add products to the shop, go to <strong>Browse EPROLO products</strong>.
              </p>
            </div>
            {status.contractReady ? (
              <SubmitButton className="btn btn-primary" pendingText="Pulling…">
                {progress.lastPage > 0 && !progress.completedAt ? "Resume pull" : "Pull catalogue"}
              </SubmitButton>
            ) : (
              <button type="button" disabled className="btn btn-primary cursor-default opacity-60">
                Pull catalogue
              </button>
            )}
          </form>
          {status.contractReady && (progress.lastPage > 0 || progress.completedAt) && (
            <form action={resetEproloCatalogAction} className="mt-2">
              <SubmitButton className="btn btn-ghost text-xs" pendingText="Resetting…">
                Restart from page 1 (keeps cached products)
              </SubmitButton>
            </form>
          )}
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
