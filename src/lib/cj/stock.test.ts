import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cjStockFromRows } from "./stock";

// CJ variants were imported with a hardcoded stock of 999 and never refreshed, so every CJ
// product stayed sellable for ever and could be oversold. CJ does expose real stock, but not
// on /product/variant/query (inventoryNum comes back null there) — it is on
// /product/stock/queryByVid, one row per warehouse.

describe("cjStockFromRows", () => {
  it("reads the live total from a single warehouse", () => {
    assert.equal(cjStockFromRows([{ totalInventoryNum: 10960 }]), 10960);
  });

  it("adds up every warehouse holding the variant", () => {
    assert.equal(cjStockFromRows([{ totalInventoryNum: 100 }, { totalInventoryNum: 50 }]), 150);
  });

  it("falls back to CJ plus factory stock when no total is given", () => {
    assert.equal(cjStockFromRows([{ cjInventoryNum: 40, factoryInventoryNum: 60 }]), 100);
  });

  it("is zero for a variant CJ holds nothing of", () => {
    assert.equal(cjStockFromRows([{ totalInventoryNum: 0 }]), 0);
  });

  it("is zero when CJ returns no warehouse rows at all", () => {
    assert.equal(cjStockFromRows([]), 0);
  });

  it("never returns a negative stock, whatever CJ sends", () => {
    assert.equal(cjStockFromRows([{ totalInventoryNum: -5 }]), 0);
  });

  it("ignores unparseable quantities rather than counting them as stock", () => {
    assert.equal(cjStockFromRows([{ totalInventoryNum: "nonsense" as unknown as number }, { totalInventoryNum: 7 }]), 7);
  });

  it("accepts numeric strings, which CJ mixes with numbers", () => {
    assert.equal(cjStockFromRows([{ totalInventoryNum: "250" as unknown as number }]), 250);
  });
});
