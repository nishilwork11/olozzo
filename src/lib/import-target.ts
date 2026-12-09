// Which store a supplier product is imported into — the pure half.
//
// Imports used to be hardwired to the house store (HOUSE_STORE_SLUG), which does not exist on
// every deployment — on live there is none, so every import failed. The admin now picks the
// target store on the browse page and it travels through the action into the importer.
//
// Every decision and every piece of user-facing copy lives here, with no imports at all, so the
// unit tests run without a database. The Prisma lookup is in ./import-target.server.

export type ImportStore = {
  id: string;
  name: string;
  slug: string;
  published: boolean;
  /**
   * Whether products listed in this store actually reach a shopper. The shop shows only the
   * house store whenever a published one exists (listingScope in src/lib/catalog.ts), so a
   * perfectly live merchant store can still be a dead end for an import.
   */
  listed: boolean;
};
export type StoreOption = { value: string; label: string };

/** Placeholder option. Its empty value is what keeps the Import buttons disabled until a real pick. */
export const CHOOSE_STORE_LABEL = "Choose a store…";

export const NO_STORE_CHOSEN = "Choose a store to import into first.";
export const UNKNOWN_STORE = "That store no longer exists. Pick another one.";

export function missingHouseStoreMessage(slug: string): string {
  return `Store "${slug}" not found. Choose a store to import into.`;
}

/** Options for the target-store <select>: the placeholder first, then the stores as given. */
export function storeOptions(stores: ImportStore[]): StoreOption[] {
  return [
    { value: "", label: CHOOSE_STORE_LABEL },
    ...stores.map((s) => ({
      value: s.id,
      label: `${s.name} — /s/${s.slug}${storeSuffix(s)}`,
    })),
  ];
}

/** Why an import into this store would not be visible, or "" when it would be. */
function storeSuffix(store: ImportStore): string {
  if (!store.published) return " (offline)";
  if (!store.listed) return " (not shown on the shop)";
  return "";
}

/** Success flash. A store can take the product and still show it to nobody, so say which. */
export function importSuccessMessage(store: ImportStore): string {
  if (!store.published) {
    return `Imported into ${store.name} — that store is offline, so the product is not visible on the shop yet.`;
  }
  if (!store.listed) {
    return `Imported into ${store.name} — the shop currently lists only the olozzo house store, so this product will not appear on it.`;
  }
  return `Imported into ${store.name}.`;
}
