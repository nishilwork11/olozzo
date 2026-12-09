// Spotting the same product listed twice — the pure half.
//
// EPROLO's own catalogue repeats products: the same item appears under several `epId`s
// with different SKUs, and sometimes a different cost. In a 640-row snapshot, 24 rows
// (3.8%) were repeats of a product already in the list. Olozzo dedupes on `epId`, which
// is correct — two ids ARE two listings, and we must not merge them, because their costs
// differ and they may genuinely be different stock. But showing them to the admin as if
// they were unrelated invites importing the same product into the shop twice.
//
// So we flag, we never merge. The admin decides.
//
// Scope: this compares the rows on the browse page being rendered. The snapshot is listed
// name-ascending, so rows with the same name are adjacent and land on the same page in
// almost every case — a repeat split across a page boundary is missed. Catching those
// would need a normalised column in Postgres; this is the cheap 95% of the value.
//
// No imports, so it is unit-tested without a database.

/**
 * A product name reduced to what two listings of the same product agree on: case,
 * spacing, punctuation and `&`-vs-`and` all vary between EPROLO listings of one item.
 */
export function normaliseProductName(name: string): string {
  return name
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/**
 * The ids of rows whose name also belongs to another row in the same list.
 *
 * Rows with no usable name are never flagged: an empty name is missing data, not evidence
 * that two products are the same.
 */
export function flagDuplicateNames<T extends { epId: string; name: string }>(items: T[]): Set<string> {
  const byName = new Map<string, string[]>();
  for (const item of items) {
    const key = normaliseProductName(item.name);
    if (!key) continue;
    byName.set(key, [...(byName.get(key) ?? []), item.epId]);
  }

  const flagged = new Set<string>();
  for (const ids of byName.values()) {
    if (ids.length > 1) for (const id of ids) flagged.add(id);
  }
  return flagged;
}
