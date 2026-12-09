import Link from "next/link";
import { Store } from "lucide-react";
import { AutoSubmitSelect } from "@/components/client";
import { Card } from "@/components/ui";
import { storeOptions } from "@/lib/import-target";
import { listImportStores } from "@/lib/import-target.server";

// "Importing into: <store>" for the supplier browse pages (CJ, BigBuy, EPROLO).
//
// The choice lives in the `?store=` query parameter, the same way these pages already carry
// `q` and `page`, so it survives searching and paging and can be read straight back out of
// searchParams. There is deliberately no default: until a store is picked the select sits on
// its empty placeholder and the caller keeps its Import buttons disabled, because a default
// would silently publish products into a store nobody chose.

export async function ImportStoreBar({ storeId }: { storeId: string }) {
  const stores = await listImportStores();

  if (stores.length === 0) {
    return (
      <Card className="mb-4 flex flex-wrap items-center gap-2 p-4 text-sm">
        <Store size={16} className="text-ink-400" />
        <span className="text-ink-600">No stores exist yet, so there is nowhere to import to.</span>
        <Link href="/admin/stores" className="text-brand-600 hover:underline">
          Manage stores
        </Link>
      </Card>
    );
  }

  // Rendered INSIDE the import form, so the chosen store is submitted with the batch.
  //
  // It used to be its own GET form whose select auto-submitted to put `?store=` in the URL,
  // and the checkboxes and Import button stayed disabled until the server saw it. That made
  // the single most important control on the page depend on the client bundle: when the
  // JavaScript failed to load, picking a store did nothing at all, every checkbox stayed
  // grey, and there was no way to import anything. A plain <select> inside the form the
  // admin is already submitting needs no round trip and no JavaScript — its value simply
  // travels with the batch.
  return (
    <Card className="mb-4 flex flex-wrap items-center gap-2 p-4">
      <Store size={16} className="text-ink-400" />
      <span className="text-sm font-medium text-ink-700">Importing into:</span>
      <select name="storeId" defaultValue={storeId} className="input w-auto py-1.5 text-sm">
        {storeOptions(stores).map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <span className="text-xs text-ink-500">Products you tick below are imported into this store.</span>
    </Card>
  );
}
