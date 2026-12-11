import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { flagDuplicateNames, normaliseProductName } from "./duplicates";

describe("normaliseProductName", () => {
  it("ignores case", () => {
    assert.equal(normaliseProductName("Long Sleeved Fleece Hoodie"), normaliseProductName("long sleeved fleece hoodie"));
  });

  it("ignores runs of whitespace", () => {
    assert.equal(normaliseProductName("3D  Double   Bell"), normaliseProductName("3D Double Bell"));
  });

  it("ignores punctuation EPROLO varies between listings", () => {
    assert.equal(normaliseProductName("Red & Green Ornaments, 72 Pcs"), normaliseProductName("Red and Green Ornaments 72 Pcs"));
  });

  it("keeps genuinely different names apart", () => {
    assert.notEqual(normaliseProductName("Fleece Hoodie"), normaliseProductName("Velvet Hoodie"));
  });
});

describe("flagDuplicateNames", () => {
  it("flags both rows of a repeated product", () => {
    const flagged = flagDuplicateNames([
      { epId: "1", name: "3D Wooden Cuckoo Clock Puzzle" },
      { epId: "2", name: "3D Wooden Cuckoo Clock Puzzle" },
    ]);
    assert.deepEqual([...flagged].sort(), ["1", "2"]);
  });

  it("leaves a unique product unflagged", () => {
    const flagged = flagDuplicateNames([
      { epId: "1", name: "Fleece Hoodie" },
      { epId: "2", name: "Velvet Sweatshirt" },
    ]);
    assert.equal(flagged.size, 0);
  });

  it("flags every member of a larger repeat group", () => {
    const flagged = flagDuplicateNames([
      { epId: "a", name: "Children's vest cotton base shirt" },
      { epId: "b", name: "children's vest cotton base shirt" },
      { epId: "c", name: "Children's  vest cotton base shirt " },
      { epId: "d", name: "Something else" },
    ]);
    assert.deepEqual([...flagged].sort(), ["a", "b", "c"]);
  });

  it("does not flag anything in an empty list", () => {
    assert.equal(flagDuplicateNames([]).size, 0);
  });

  it("ignores rows with no usable name rather than grouping them together", () => {
    const flagged = flagDuplicateNames([
      { epId: "1", name: "" },
      { epId: "2", name: "   " },
    ]);
    assert.equal(flagged.size, 0);
  });
});
