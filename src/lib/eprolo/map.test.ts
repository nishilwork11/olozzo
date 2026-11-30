import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { baseCostCents, cleanImages, htmlToText, orderLines, splitName, totalStock, variantPairs, variantRows } from "./map";
import type { EproloSourceProduct, EproloSourceVariant } from "./types";

function variant(over: Partial<EproloSourceVariant> = {}): EproloSourceVariant {
  return { epVariantId: "v1", epSku: "SKU-1", name: "Black / M", costCents: 1000, stock: 5, weightGrams: 400, ...over };
}

function product(over: Partial<EproloSourceProduct> = {}): EproloSourceProduct {
  return {
    epId: "p1",
    epSku: "SKU",
    name: "Hoodie",
    description: "A hoodie",
    images: ["https://cdn.example/a.jpg"],
    costCents: 1200,
    stock: 7,
    weightGrams: 500,
    active: true,
    category: "Apparel",
    variants: [],
    ...over,
  };
}

describe("htmlToText", () => {
  it("turns supplier HTML into readable plain text", () => {
    const out = htmlToText("<p>Warm &amp; soft</p><ul><li>Cotton</li><li>Unisex</li></ul>");
    assert.equal(out, "Warm & soft\n• Cotton\n• Unisex");
  });

  it("drops images and collapses runaway blank lines", () => {
    assert.equal(htmlToText('<img src="x.jpg"><p>A</p><p></p><p></p><p>B</p>'), "A\n\nB");
  });

  it("returns an empty string for empty or tag-only input", () => {
    assert.equal(htmlToText(""), "");
    assert.equal(htmlToText("<div></div>"), "");
  });
});

describe("cleanImages", () => {
  it("keeps order, drops duplicates, blanks and non-http values", () => {
    const out = cleanImages([
      "https://cdn.example/cover.jpg",
      " https://cdn.example/cover.jpg ",
      "",
      null,
      undefined,
      "javascript:alert(1)",
      "/relative/path.jpg",
      "http://cdn.example/second.jpg",
    ]);
    assert.deepEqual(out, ["https://cdn.example/cover.jpg", "http://cdn.example/second.jpg"]);
  });

  it("returns an empty array when a product has no usable image", () => {
    assert.deepEqual(cleanImages([null, undefined, ""]), []);
  });
});

describe("totalStock", () => {
  it("uses the product's own stock when there are no variants", () => {
    assert.equal(totalStock(product({ stock: 7 })), 7);
  });

  it("sums variant stock when variants exist", () => {
    assert.equal(totalStock(product({ stock: 999, variants: [variant({ stock: 2 }), variant({ stock: 3 })] })), 5);
  });

  it("never reports negative stock", () => {
    assert.equal(totalStock(product({ stock: -5 })), 0);
    assert.equal(totalStock(product({ variants: [variant({ stock: -4 }), variant({ stock: 1 })] })), 1);
  });
});

describe("baseCostCents", () => {
  it("falls back to the product cost with no variants", () => {
    assert.equal(baseCostCents(product({ costCents: 1200 })), 1200);
  });

  it("uses the cheapest variant so the advertised price stays honest", () => {
    const p = product({ costCents: 1200, variants: [variant({ costCents: 1500 }), variant({ costCents: 900 })] });
    assert.equal(baseCostCents(p), 900);
  });

  it("ignores zero-cost variants rather than pricing a product at nothing", () => {
    const p = product({ costCents: 1200, variants: [variant({ costCents: 0 }), variant({ costCents: 1400 })] });
    assert.equal(baseCostCents(p), 1200);
  });

  it("returns 0 when nothing has a usable cost, so the importer can refuse the product", () => {
    assert.equal(baseCostCents(product({ costCents: 0, variants: [variant({ costCents: 0 })] })), 0);
  });
});

describe("variantRows", () => {
  it("creates a single Default row for a product with no variants", () => {
    assert.deepEqual(variantRows(product({ epSku: "SKU", costCents: 1200, stock: 4 })), [
      { name: "Default", sku: "SKU", costPrice: 1200, stock: 4, position: 0 },
    ]);
  });

  it("maps each variant in order, with positions", () => {
    const p = product({
      variants: [variant({ epSku: "A", name: "Black / M", costCents: 1000, stock: 2 }), variant({ epSku: "B", name: "Black / L", costCents: 1100, stock: 0 })],
    });
    const rows = variantRows(p);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], { name: "Black / M", sku: "A", costPrice: 1000, stock: 2, position: 0 });
    assert.deepEqual(rows[1], { name: "Black / L", sku: "B", costPrice: 1100, stock: 0, position: 1 });
  });

  it("falls back to the SKU, then a generated name, when EPROLO gives no variant name", () => {
    const p = product({ variants: [variant({ name: "", epSku: "ONLY-SKU" }), variant({ name: "   ", epSku: "" })] });
    const rows = variantRows(p);
    assert.equal(rows[0].name, "ONLY-SKU");
    assert.equal(rows[1].name, "Variant 2");
    assert.equal(rows[1].sku, "SKU-2", "a variant with no SKU still gets a unique one");
  });

  it("uses the base cost for a variant EPROLO priced at zero, and clamps negative stock", () => {
    const p = product({ costCents: 1200, variants: [variant({ costCents: 0, stock: -3 })] });
    assert.equal(variantRows(p)[0].costPrice, 1200);
    assert.equal(variantRows(p)[0].stock, 0);
  });
});

describe("variantPairs", () => {
  it("keeps rows and EPROLO variants aligned so the import maps the right ids", () => {
    const p = product({ variants: [variant({ epVariantId: "v-a", epSku: "A" }), variant({ epVariantId: "v-b", epSku: "B" })] });
    const pairs = variantPairs(p);
    assert.equal(pairs.length, 2);
    assert.equal(pairs[0].row.sku, "A");
    assert.equal(pairs[0].source?.epVariantId, "v-a");
    assert.equal(pairs[1].source?.epVariantId, "v-b");
  });

  it("pairs the synthetic Default row with no source variant", () => {
    const pairs = variantPairs(product());
    assert.equal(pairs.length, 1);
    assert.equal(pairs[0].row.name, "Default");
    assert.equal(pairs[0].source, null);
  });
});

describe("splitName", () => {
  it("splits a normal name", () => {
    assert.deepEqual(splitName("Ada Lovelace"), { firstName: "Ada", lastName: "Lovelace" });
  });

  it("keeps multi-word surnames together", () => {
    assert.deepEqual(splitName("Jean  Luc  Picard"), { firstName: "Jean", lastName: "Luc Picard" });
  });

  it("repeats a single name and never returns empty parts", () => {
    assert.deepEqual(splitName("Prince"), { firstName: "Prince", lastName: "Prince" });
    assert.deepEqual(splitName("   "), { firstName: "Customer", lastName: "Customer" });
  });
});

describe("orderLines", () => {
  const mapping = new Map([
    ["var-1", { epSku: "EP-1", epVariantId: "v1" }],
    ["var-2", { epSku: "EP-2", epVariantId: "v2" }],
  ]);

  it("builds one line per mapped item", () => {
    const { lines, unmapped } = orderLines(
      [
        { variantId: "var-1", quantity: 2, title: "Hoodie" },
        { variantId: "var-2", quantity: 1, title: "Cap" },
      ],
      mapping,
    );
    assert.deepEqual(unmapped, []);
    assert.deepEqual(lines, [
      { epSku: "EP-1", epVariantId: "v1", quantity: 2 },
      { epSku: "EP-2", epVariantId: "v2", quantity: 1 },
    ]);
  });

  it("reports unmapped items instead of silently shipping short", () => {
    const { lines, unmapped } = orderLines(
      [
        { variantId: "var-1", quantity: 1, title: "Hoodie" },
        { variantId: "unknown", quantity: 1, title: "Mystery item" },
        { variantId: null, quantity: 1, title: "Legacy item" },
      ],
      mapping,
    );
    assert.equal(lines.length, 1);
    assert.deepEqual(unmapped, ["Mystery item", "Legacy item"]);
  });

  it("treats a non-positive quantity as unmapped rather than ordering zero units", () => {
    const { lines, unmapped } = orderLines([{ variantId: "var-1", quantity: 0, title: "Hoodie" }], mapping);
    assert.deepEqual(lines, []);
    assert.deepEqual(unmapped, ["Hoodie"]);
  });
});
