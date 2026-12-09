import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chunked } from "./chunk";

// A BigBuy taxonomy can be thousands of products, and syncBigBuyTaxonomy wrote them one
// Prisma upsert at a time — one database round trip per product. Writing them in batches
// is the difference between ~20,000 sequential queries and ~80.

describe("chunked", () => {
  it("splits a list into batches of the given size", () => {
    assert.deepEqual(chunked([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  });

  it("returns one batch when everything fits", () => {
    assert.deepEqual(chunked([1, 2, 3], 10), [[1, 2, 3]]);
  });

  it("returns nothing for an empty list, rather than one empty batch", () => {
    assert.deepEqual(chunked([], 10), []);
  });

  it("never produces a zero-sized batch, which would loop for ever", () => {
    assert.deepEqual(chunked([1, 2], 0), [[1, 2]]);
    assert.deepEqual(chunked([1, 2], -5), [[1, 2]]);
  });

  it("splits exactly on a boundary without a trailing empty batch", () => {
    assert.deepEqual(chunked([1, 2, 3, 4], 2), [[1, 2], [3, 4]]);
  });

  it("preserves order across batches", () => {
    const flat = chunked(["a", "b", "c", "d", "e"], 2).flat();
    assert.deepEqual(flat, ["a", "b", "c", "d", "e"]);
  });
});
