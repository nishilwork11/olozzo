// Importing many supplier products at once — the shared, pure half.
//
// Every supplier browse card used to carry its own form, its own single-product action and
// its own redirect, so importing fifty products was fifty clicks and fifty full page loads.
// The importers themselves were already the right shape — idempotent, single-product, with
// their own rollback — so what was missing was only the layer above them: a selection, a
// bound on the batch, an aggregated result, and a way to retry just the failures.
//
// That layer is identical for CJ, BigBuy and EPROLO, so it lives here once rather than three
// times. No imports, so it is unit-tested without a database.

/**
 * The most products one batch may carry, for BigBuy and EPROLO.
 *
 * The admin waits on the request, so the batch has to finish inside a sane request timeout.
 * A BigBuy import reads an already-cached snapshot row, and an EPROLO import is two calls at
 * a 600 ms throttle, so twenty-five of either is well under a minute.
 */
export const BULK_LIMIT = 25;

/**
 * The same, for CJdropshipping, which is much slower per product and so gets a lower cap.
 *
 * Measured, not estimated: a batch of CJ products took ~10 seconds EACH (two product calls
 * plus one stock call per variant, all serialised behind CJ's 1100 ms throttle). At 25 that
 * is over four minutes and the request is cut off mid-batch — observed, with half the batch
 * imported and no summary ever reaching the admin. Ten keeps a CJ batch near 90 seconds.
 *
 * This is the ceiling for work done inside one HTTP request. Importing hundreds of products
 * wants a queue drained by /api/cron/<supplier>, which is a larger piece of work.
 */
export const CJ_BULK_LIMIT = 10;

export type Selection = {
  /** The ids to import, in the order offered, de-duplicated and capped. */
  ids: string[];
  /** Set when nothing usable was selected. */
  error?: string;
  /** Set when the selection was larger than BULK_LIMIT. */
  skippedNotice?: string;
};

/** The ticked boxes, cleaned up: blanks dropped, duplicates removed, batch capped. */
export function parseSelection(raw: string[], limit: number = BULK_LIMIT): Selection {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const value of raw) {
    const id = value.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }

  if (ids.length === 0) return { ids, error: "Select at least one product to import." };
  if (ids.length > limit) {
    const dropped = ids.length - limit;
    return {
      ids: ids.slice(0, limit),
      skippedNotice: `only the first ${limit} were imported — ${dropped} more were left selected, import them in another batch`,
    };
  }
  return { ids };
}

export type BulkOutcome = { id: string; ok: true } | { id: string; ok: false; error: string };

export type BulkSummary = {
  succeeded: number;
  failed: number;
  failedIds: string[];
  kind: "ok" | "error";
  message: string;
};

/**
 * What to tell the admin, and which products to offer a retry for.
 *
 * Reasons are grouped: a batch that fails for one reason should say that reason once with a
 * count, not repeat it twenty-five times. A partial batch is reported as an error even
 * though some products imported — "23 of 25" needs to look like something to act on.
 */
export function bulkSummary(outcomes: BulkOutcome[], skippedNotice?: string): BulkSummary {
  const failures = outcomes.filter((o): o is Extract<BulkOutcome, { ok: false }> => !o.ok);
  const succeeded = outcomes.length - failures.length;

  const byReason = new Map<string, number>();
  for (const f of failures) byReason.set(f.error, (byReason.get(f.error) ?? 0) + 1);

  const parts: string[] = [];
  parts.push(
    failures.length === 0
      ? `Imported ${succeeded} ${succeeded === 1 ? "product" : "products"}.`
      : `Imported ${succeeded} of ${outcomes.length}; ${failures.length} failed.`,
  );
  for (const [reason, count] of byReason) {
    parts.push(count === 1 ? reason : `${reason} (${count} products)`);
  }
  if (skippedNotice) parts.push(skippedNotice);

  return {
    succeeded,
    failed: failures.length,
    failedIds: failures.map((f) => f.id),
    kind: failures.length === 0 ? "ok" : "error",
    message: parts.join(" "),
  };
}

/** The `?retry=` value that re-offers exactly the failures, or "" when there are none. */
export function retryQuery(failedIds: string[]): string {
  return failedIds.join(",");
}

/** Ids from a `?retry=` value. */
export function parseRetry(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * The same browse URL with and without `all=1`, for the select-all / clear link.
 *
 * Selection lives in the URL so that it works without JavaScript and cannot drift out of
 * step with the checkboxes the server actually rendered.
 */
export function selectAllHrefs(
  path: string,
  params: Record<string, string | number | undefined>,
): { selectAll: string; clear: string } {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "" && v !== 0) qs.set(k, String(v));
  }
  const clear = qs.toString() ? `${path}?${qs}` : path;
  qs.set("all", "1");
  return { selectAll: `${path}?${qs}`, clear };
}

/**
 * Which eligible products "select all on this page" should tick.
 *
 * Capped at the batch limit, because ticking more than one batch can carry makes the page
 * contradict itself: twenty boxes ticked above a counter reading "10 selected", and ten of
 * the admin's ticks silently dropped on submit. What is ticked is what will be imported.
 */
export function preTicked(eligibleIds: string[], limit: number): Set<string> {
  return new Set(eligibleIds.slice(0, Math.max(0, Math.floor(limit))));
}
