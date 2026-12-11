// Which slice of BigBuy's catalogue to pull next — the pure half.
//
// BigBuy's catalogue is not paged, it is divided into first-level TAXONOMIES, and one
// taxonomy is pulled with six parallel calls (products, information, images, variations
// and two stock endpoints — see syncBigBuyTaxonomy in ./catalog). So the unit of work here
// is one taxonomy per tick, not "a few pages" as it is for EPROLO.
//
// Progress needs no table of its own. BigBuyCatalogItem already records the
// `parentTaxonomy` a row was pulled under and its `lastSeenAt`, so "what has been pulled,
// and how long ago" is derivable from the snapshot itself. That keeps this working on a
// live database with no migration, and makes it self-healing: delete rows and they are
// simply pulled again.

/** A taxonomy present in the snapshot, with the freshest row Olozzo holds for it. */
export type PulledTaxonomy = { taxonomy: number; lastSeenAt: Date };

export type TaxonomyPlan = { pull: number } | { pull: null; reason: string };

const DEFAULT_REFRESH_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The next taxonomy to pull, or nothing to do.
 *
 * Breadth before depth: every taxonomy that has NEVER been pulled is taken first, in
 * BigBuy's own order, so the admin sees the catalogue broaden quickly rather than watching
 * one corner of it get re-fetched. Only once they are all present does the stalest one get
 * refreshed, and only after `refreshDays` — a taxonomy pull is six API calls, so churning
 * through them would be an expensive way to find nothing new.
 */
export function pickNextTaxonomy(
  taxonomies: { id: number }[],
  pulled: PulledTaxonomy[],
  opts: { now: Date; refreshDays: number },
): TaxonomyPlan {
  if (taxonomies.length === 0) return { pull: null, reason: "BigBuy returned no taxonomies" };

  // Rows for a taxonomy BigBuy no longer lists are ignored rather than trusted: the live
  // list is the authority on what exists.
  const freshest = new Map<number, Date>();
  for (const row of pulled) {
    const current = freshest.get(row.taxonomy);
    if (!current || row.lastSeenAt > current) freshest.set(row.taxonomy, row.lastSeenAt);
  }

  const never = taxonomies.find((t) => !freshest.has(t.id));
  if (never) return { pull: never.id };

  if (opts.refreshDays <= 0) return { pull: null, reason: "every taxonomy is cached and refreshing is switched off" };

  let stalest: { id: number; at: Date } | null = null;
  for (const t of taxonomies) {
    const at = freshest.get(t.id)!;
    if (!stalest || at < stalest.at) stalest = { id: t.id, at };
  }
  if (!stalest) return { pull: null, reason: "every taxonomy is cached" };

  const dueAt = stalest.at.getTime() + opts.refreshDays * DAY_MS;
  if (opts.now.getTime() < dueAt) {
    return { pull: null, reason: `every taxonomy is cached; the next refresh is due ${new Date(dueAt).toISOString()}` };
  }
  return { pull: stalest.id };
}

/** How old a cached taxonomy may get before it is pulled again. 0 never refreshes. */
export function taxonomyRefreshDays(raw: string | undefined): number {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_REFRESH_DAYS;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return DEFAULT_REFRESH_DAYS;
  return Math.min(365, Math.max(0, Math.floor(n)));
}
