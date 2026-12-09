// Splitting a taxonomy's products into write batches — the pure half.
//
// BigBuy serves a catalogue taxonomy as whole-list dumps with no paging parameter we can
// confirm (api.bigbuy.eu/rest/doc is unreachable from here and the API key is rejected, so
// neither the parameter names nor a maximum page size could be verified). What CAN be fixed
// without guessing at their API is what Olozzo does with the dump once it has it:
// syncBigBuyTaxonomy wrote one Prisma upsert per product, so a 20,000-product taxonomy was
// 20,000 sequential database round trips. Batching them cuts that to a few dozen.
//
// No imports, so it is unit-tested without a database.

/** The default write batch: big enough to matter, small enough to keep a transaction short. */
export const WRITE_BATCH = 100;

/**
 * `items` split into consecutive batches of at most `size`, in order.
 *
 * A size of zero or less would loop for ever, so it is treated as "one batch".
 */
export function chunked<T>(items: T[], size: number): T[][] {
  if (items.length === 0) return [];
  const step = Math.floor(size);
  if (step <= 0) return [items];

  const out: T[][] = [];
  for (let i = 0; i < items.length; i += step) out.push(items.slice(i, i + step));
  return out;
}
