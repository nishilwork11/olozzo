import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  cappedStock,
  describeErrorCode,
  EPROLO_MAX_STOCK,
  isSuccessCode,
  parseCategory,
  parseImages,
  parseProduct,
  parseProducts,
  parseVariant,
  variantName,
} from "./parse";

// Fixture taken verbatim from the "Get Product List" Return Example in EPROLO's API
// document, trimmed to the fields under test (body_html shortened, images kept in the
// document's original — deliberately unsorted — order).
const SAMPLE_PRODUCT = {
  id: "7445462",
  title: "LiitoKala Lii-ND4 NiMH / Cd charger",
  handle: "LiitoKala Lii-ND4 NiMH / Cd charger",
  imagesid: null,
  createtime: "2020-05-05 20:38:56.0",
  sort: 1000,
  wareTypeId: ",24,19,",
  wareTypeTwoId: ",37,84,",
  sensitive_type: null,
  isship: 2,
  imagefirst: "http://ae01.alicdn.com/kf/first.jpg",
  body_html: "<p>Features:</p><p>LCD screen to display battery status</p>",
  status: 1,
  updatetime: "2020-05-15 19:36:37.0",
  shop_openid: null,
  variantlist: [
    {
      id: "139661180",
      title: "lii-ND4 and adapter-EU",
      sku: "FDFE90E253AE460282CBB2229FA386E7",
      productid: "7445462",
      option1: "lii-ND4 and adapter",
      option2: "EU",
      option3: null,
      cost: 3.1,
      weight: 150,
      inventory_quantity: 998,
      position: 4,
    },
    {
      id: "139661178",
      title: "lii-ND4 full set-EU",
      sku: "FB86D3E3FFB24E07BB726B7172BDF22B",
      productid: "7445462",
      option1: "lii-ND4 full set",
      option2: "EU",
      option3: null,
      cost: 4.5,
      weight: 250,
      inventory_quantity: 2,
      position: 2,
    },
  ],
  imagelist: [
    { productid: "7445462", id: "49604887", src: "http://ae01.alicdn.com/kf/high-pos.jpg", position: 1002 },
    { productid: "7445462", id: "49604880", src: "http://ae01.alicdn.com/kf/first.jpg", position: 1 },
    { productid: "7445462", id: "49604881", src: "http://ae01.alicdn.com/kf/second.jpg", position: 2 },
  ],
  optionlist: [{ productid: "7445462", id: "14671548", name: "Socket Standard", position: null }],
};

// EPROLO quotes USD; pin the FX settings so cost assertions are deterministic.
const FX_KEYS = ["EPROLO_CURRENCY", "EPROLO_USD_TO_EUR", "EPROLO_FX_BUFFER"] as const;
const savedFx = Object.fromEntries(FX_KEYS.map((k) => [k, process.env[k]]));
process.env.EPROLO_CURRENCY = "EUR"; // no conversion: 3.1 -> 310 cents

afterEach(() => {
  process.env.EPROLO_CURRENCY = "EUR";
  for (const k of ["EPROLO_USD_TO_EUR", "EPROLO_FX_BUFFER"] as const) {
    if (savedFx[k] === undefined) delete process.env[k];
    else process.env[k] = savedFx[k];
  }
});

describe("isSuccessCode", () => {
  it('accepts the string "0" that EPROLO actually returns', () => {
    assert.equal(isSuccessCode("0"), true);
  });

  it("accepts the bare 0 the Error Code page documents", () => {
    assert.equal(isSuccessCode(0), true);
  });

  it("rejects the documented failure codes", () => {
    assert.equal(isSuccessCode("-1"), false);
    assert.equal(isSuccessCode("-10000"), false);
  });

  it("rejects a missing code rather than assuming success", () => {
    assert.equal(isSuccessCode(undefined), false);
    assert.equal(isSuccessCode(null), false);
  });
});

describe("describeErrorCode", () => {
  it("prefers EPROLO's own msg", () => {
    assert.match(describeErrorCode("-1", "order not found"), /order not found/);
  });

  it("falls back to the documented table when msg is absent", () => {
    assert.match(describeErrorCode("-10000", null), /Add\/Edit failed/);
  });

  it("passes an unknown code through without relabelling it", () => {
    assert.equal(describeErrorCode("-42", null), "EPROLO error -42");
  });
});

describe("variantName", () => {
  it("joins the option columns", () => {
    assert.equal(variantName({ option1: "lii-ND4 full set", option2: "EU", option3: null }), "lii-ND4 full set / EU");
  });

  it("supports all three options", () => {
    assert.equal(variantName({ option1: "Red", option2: "M", option3: "Cotton" }), "Red / M / Cotton");
  });

  it("falls back to the title, then the sku", () => {
    assert.equal(variantName({ title: "Only title" }), "Only title");
    assert.equal(variantName({ sku: "SKU123" }), "SKU123");
  });
});

describe("parseVariant", () => {
  it("maps EPROLO's variant fields", () => {
    const v = parseVariant(SAMPLE_PRODUCT.variantlist[0]);
    assert.ok(v);
    assert.equal(v.epVariantId, "139661180");
    assert.equal(v.epSku, "FDFE90E253AE460282CBB2229FA386E7");
    assert.equal(v.name, "lii-ND4 and adapter / EU");
    assert.equal(v.costCents, 310);
    assert.equal(v.stock, 998);
    assert.equal(v.weightGrams, 150);
  });

  it('accepts cost as a string, which the document says it is ("string") even though the example sends a number', () => {
    const v = parseVariant({ id: "1", sku: "S", cost: "3.1" });
    assert.equal(v?.costCents, 310);
  });

  it("drops a variant with no id or no sku — it could not be ordered", () => {
    assert.equal(parseVariant({ sku: "S", cost: 1 }), null);
    assert.equal(parseVariant({ id: "1", cost: 1 }), null);
  });

  it("defaults a missing weight to 500g rather than claiming zero", () => {
    assert.equal(parseVariant({ id: "1", sku: "S" })?.weightGrams, 500);
  });
});

describe("parseImages", () => {
  it("orders by position and puts imagefirst at the front", () => {
    assert.deepEqual(parseImages(SAMPLE_PRODUCT), [
      "http://ae01.alicdn.com/kf/first.jpg",
      "http://ae01.alicdn.com/kf/second.jpg",
      "http://ae01.alicdn.com/kf/high-pos.jpg",
    ]);
  });

  it("does not duplicate the cover image", () => {
    const urls = parseImages(SAMPLE_PRODUCT);
    assert.equal(urls.filter((u) => u === "http://ae01.alicdn.com/kf/first.jpg").length, 1);
  });

  it("works with no imagelist at all", () => {
    assert.deepEqual(parseImages({ imagefirst: "http://x/a.jpg" }), ["http://x/a.jpg"]);
  });
});

describe("parseCategory", () => {
  it('strips EPROLO\'s wrapping commas from ",24,19,"', () => {
    assert.equal(parseCategory(SAMPLE_PRODUCT), "24,19");
  });

  it("returns null when there is no category", () => {
    assert.equal(parseCategory({}), null);
  });
});

describe("parseProduct", () => {
  it("maps the documented Return Example", () => {
    const p = parseProduct(SAMPLE_PRODUCT);
    assert.ok(p);
    assert.equal(p.epId, "7445462");
    assert.equal(p.name, "LiitoKala Lii-ND4 NiMH / Cd charger");
    assert.equal(p.active, true);
    assert.equal(p.variants.length, 2);
  });

  it("takes epSku from the first variant, since products have no SKU of their own", () => {
    assert.equal(parseProduct(SAMPLE_PRODUCT)?.epSku, "FDFE90E253AE460282CBB2229FA386E7");
  });

  it("uses the CHEAPEST variant as the base cost", () => {
    assert.equal(parseProduct(SAMPLE_PRODUCT)?.costCents, 310);
  });

  it("sums variant stock", () => {
    assert.equal(parseProduct(SAMPLE_PRODUCT)?.stock, 1000);
  });

  it("strips HTML out of body_html", () => {
    const description = parseProduct(SAMPLE_PRODUCT)?.description ?? "";
    assert.ok(!description.includes("<p>"));
    assert.match(description, /LCD screen/);
  });

  it("treats status 0 (off the shelf) as inactive", () => {
    assert.equal(parseProduct({ ...SAMPLE_PRODUCT, status: 0 })?.active, false);
  });

  it("treats the cart statuses 3/4/5 from Product Detail as inactive — they are not for sale", () => {
    for (const status of [3, 4, 5]) {
      assert.equal(parseProduct({ ...SAMPLE_PRODUCT, status })?.active, false, `status ${status}`);
    }
  });

  it("returns null for a record with no id", () => {
    assert.equal(parseProduct({ title: "No id" }), null);
    assert.equal(parseProduct(null), null);
    assert.equal(parseProduct("nonsense"), null);
  });

  it("survives a product with no variants", () => {
    const p = parseProduct({ ...SAMPLE_PRODUCT, variantlist: [] });
    assert.ok(p);
    assert.equal(p.epSku, "7445462"); // falls back to the product id
    assert.equal(p.variants.length, 0);
    assert.equal(p.stock, 0);
    assert.equal(p.costCents, 0);
  });

  it("converts cost when EPROLO quotes USD", () => {
    process.env.EPROLO_CURRENCY = "USD";
    process.env.EPROLO_USD_TO_EUR = "0.90";
    process.env.EPROLO_FX_BUFFER = "0.10";
    // 3.1 USD x 0.90 x 1.10 = 3.069 EUR -> 307 cents
    assert.equal(parseProduct(SAMPLE_PRODUCT)?.costCents, 307);
  });
});

describe("parseProducts", () => {
  it("parses the data array and skips unusable records", () => {
    const items = parseProducts([SAMPLE_PRODUCT, { title: "no id" }, null]);
    assert.equal(items.length, 1);
    assert.equal(items[0].epId, "7445462");
  });

  it("accepts a single object, which is what /getproduct.html really returns", () => {
    // The document's Return Example shows detail wrapped in an array; the live API
    // sends a bare object. Treating it as array-only silently returned no product.
    const items = parseProducts(SAMPLE_PRODUCT);
    assert.equal(items.length, 1);
    assert.equal(items[0].epId, "7445462");
  });

  it("returns an empty array for nothing at all", () => {
    assert.deepEqual(parseProducts(null), []);
    assert.deepEqual(parseProducts(undefined), []);
    assert.deepEqual(parseProducts("nonsense"), []);
  });
});

describe("cappedStock", () => {
  it("caps EPROLO's unlimited-stock sentinel seen in real sandbox data", () => {
    assert.equal(cappedStock(999999806), EPROLO_MAX_STOCK);
  });

  it("leaves realistic quantities untouched", () => {
    assert.equal(cappedStock(462), 462);
    assert.equal(cappedStock(2999), 2999);
  });

  it("floors negatives and nonsense at zero", () => {
    assert.equal(cappedStock(-5), 0);
    assert.equal(cappedStock(null), 0);
    assert.equal(cappedStock("abc"), 0);
  });

  it("only ever UNDER-states stock, so the oversell guard stays honest", () => {
    for (const raw of [0, 1, 500, 9999, 10000, 999999806]) {
      assert.ok(cappedStock(raw) <= raw, `${raw}`);
    }
  });
});

describe("parseProduct stock capping", () => {
  it("caps each variant before summing, so the product total stays meaningful", () => {
    const p = parseProduct({
      ...SAMPLE_PRODUCT,
      variantlist: [
        { id: "1", sku: "A", inventory_quantity: 999999806, cost: 1 },
        { id: "2", sku: "B", inventory_quantity: 999999806, cost: 1 },
      ],
    });
    assert.equal(p?.stock, EPROLO_MAX_STOCK * 2);
  });
});
