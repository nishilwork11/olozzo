// CJ variant stock — the pure half.
//
// Imported CJ variants used to be given a flat stock of 999 and were never refreshed:
// syncCjCatalog updated costPrice only, and never set STOCK_OUT. So a CJ product stayed
// sellable for ever, the oversell guard in markOrderPaid could never fire for it, and a
// customer could pay for something CJ no longer had.
//
// Real stock is NOT on /product/variant/query — `inventoryNum` comes back null there
// (verified live). It is on GET /product/stock/queryByVid?vid=<vid>, which answers with one
// row per warehouse holding that variant, e.g.
//   [{ vid, areaId: "1", areaEn: "China Warehouse", countryCode: "CN",
//      storageNum: 10960, totalInventoryNum: 10960, cjInventoryNum: 0,
//      factoryInventoryNum: 10960, stock: [] }]
// (/product/stock/queryByPid does not exist — CJ answers "Interface not found".)
//
// No imports, so it is unit-tested without a database or the network.

export type CjStockRow = {
  totalInventoryNum?: number;
  cjInventoryNum?: number;
  factoryInventoryNum?: number;
};

/** A quantity from CJ, which mixes numbers and numeric strings. Anything else is 0. */
function qty(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Units of one variant CJ can ship, summed across every warehouse that holds it.
 *
 * `totalInventoryNum` is CJ's own total for a warehouse; when it is missing we add CJ's own
 * stock to the factory's, which is what that total is made of. Factory stock is included
 * because CJ will fulfil from it — it only means a longer handling time, not unavailability.
 */
export function cjStockFromRows(rows: CjStockRow[]): number {
  let total = 0;
  for (const row of rows) {
    const reported = qty(row.totalInventoryNum);
    total += reported > 0 ? reported : qty(row.cjInventoryNum) + qty(row.factoryInventoryNum);
  }
  return total;
}
