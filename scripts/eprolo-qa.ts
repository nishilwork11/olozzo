// EPROLO integration QA harness — exercises the real API through OUR adapter.
//
// This tests src/lib/eprolo/* against EPROLO's live sandbox, which is what the unit
// tests deliberately cannot do: they prove the parsers handle the DOCUMENTED shapes,
// this proves EPROLO actually behaves that way.
//
// Run (reads .env; the react-server condition is needed so `server-only` resolves):
//   node --conditions=react-server --import tsx --env-file=.env scripts/eprolo-qa.ts
//
// Read-only by default. The two phases that WRITE to the EPROLO account — registering
// a product and creating an order — only run when explicitly asked for:
//   ... scripts/eprolo-qa.ts --write-product
//   ... scripts/eprolo-qa.ts --write-product --write-order
//
// Nothing here funds an order. EPROLO orders are created unpaid, by design.

import {
  epAddProduct,
  epFetchAccountProducts,
  epFetchCatalogPage,
  epFetchOrderStatus,
  epFetchProduct,
  epPing,
  epSubmitOrder,
  eproloContractReady,
  eproloOrdersReady,
} from "../src/lib/eprolo/api";
import { EproloError, eproloConfigured } from "../src/lib/eprolo/client";
import { EPROLO_MAX_STOCK } from "../src/lib/eprolo/parse";
import type { EproloSourceProduct } from "../src/lib/eprolo/types";

const WRITE_PRODUCT = process.argv.includes("--write-product");
const WRITE_ORDER = process.argv.includes("--write-order");

let passed = 0;
let failed = 0;
let skipped = 0;
const failures: string[] = [];

function pass(name: string, detail = "") {
  passed++;
  console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ""}`);
}
function fail(name: string, detail: string) {
  failed++;
  failures.push(`${name}: ${detail}`);
  console.log(`  FAIL  ${name} — ${detail}`);
}
function skip(name: string, why: string) {
  skipped++;
  console.log(`  SKIP  ${name} — ${why}`);
}
function section(title: string) {
  console.log(`\n${title}\n${"-".repeat(title.length)}`);
}
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Run a check that is expected to succeed. */
async function check(name: string, fn: () => Promise<string | void>) {
  try {
    const detail = await fn();
    pass(name, detail || "");
  } catch (err) {
    fail(name, msg(err));
  }
}

/** Run a check that is expected to THROW — proving an error path works. */
async function checkThrows(name: string, fn: () => Promise<unknown>, expect: (e: unknown) => boolean, describe: string) {
  try {
    const result = await fn();
    fail(name, `expected a rejection (${describe}) but it resolved with ${JSON.stringify(result)?.slice(0, 120)}`);
  } catch (err) {
    if (expect(err)) pass(name, msg(err).slice(0, 110));
    else fail(name, `threw, but not as expected (${describe}): ${msg(err)}`);
  }
}

async function main() {
  console.log("EPROLO integration QA");
  console.log("=====================");
  console.log(`base URL        : ${process.env.EPROLO_API_BASE || "(default)"}`);
  console.log(`write product   : ${WRITE_PRODUCT ? "YES" : "no (read-only)"}`);
  console.log(`write order     : ${WRITE_ORDER ? "YES" : "no (read-only)"}`);

  // ── 1. configuration ──────────────────────────────────────────────────────
  section("1. Configuration");
  if (!eproloConfigured()) {
    console.log("  EPROLO_API_KEY / EPROLO_API_SECRET are not both set. Nothing can be tested.");
    process.exit(1);
  }
  pass("credentials present");
  eproloContractReady() ? pass("product API enabled") : skip("product API enabled", "EPROLO_CONTRACT_READY is not true");
  eproloOrdersReady() ? pass("order API enabled") : skip("order API enabled", "EPROLO_ORDERS_ENABLED is not true");

  // ── 2. authentication ─────────────────────────────────────────────────────
  section("2. Authentication and signing");
  await check("epPing() reaches EPROLO with a valid signature", async () => {
    await epPing();
    return "authenticated";
  });

  // Negative test: if a WRONG secret also succeeded, the signature would be decorative.
  const realSecret = process.env.EPROLO_API_SECRET;
  process.env.EPROLO_API_SECRET = "qa-deliberately-wrong-secret";
  await checkThrows(
    "a wrong apiSecret is REJECTED (signature is actually enforced)",
    () => epPing(),
    (e) => e instanceof EproloError,
    "an EproloError",
  );
  process.env.EPROLO_API_SECRET = realSecret;
  await check("the real secret still works after the negative test", async () => {
    await epPing();
    return "re-authenticated";
  });

  // ── 3. catalogue ──────────────────────────────────────────────────────────
  section("3. Catalogue (GET /eprolo_product_list.html)");
  let page1: EproloSourceProduct[] = [];
  await check("page 1 returns products", async () => {
    const res = await epFetchCatalogPage({ page: 1, pageSize: 20 });
    page1 = res.items;
    if (res.items.length === 0) throw new Error("no products returned");
    return `${res.items.length} products, nextPage=${res.nextPage}`;
  });

  await check("page 2 returns DIFFERENT products (paging is 1-based and works)", async () => {
    const res = await epFetchCatalogPage({ page: 2, pageSize: 20 });
    if (res.items.length === 0) throw new Error("page 2 was empty");
    const first = new Set(page1.map((p) => p.epId));
    const overlap = res.items.filter((p) => first.has(p.epId)).length;
    if (overlap === res.items.length) throw new Error("page 2 returned exactly the same products as page 1");
    return `${res.items.length} products, ${overlap} overlapping with page 1`;
  });

  section("4. Parse quality on real data");
  if (page1.length === 0) {
    skip("parse quality", "no catalogue data to inspect");
  } else {
    const stat = (label: string, bad: EproloSourceProduct[]) =>
      bad.length === 0
        ? pass(label, `all ${page1.length} products`)
        : fail(label, `${bad.length}/${page1.length} failed, e.g. ${bad[0].epId}`);

    stat("every product has an id", page1.filter((p) => !p.epId));
    stat("every product has a SKU", page1.filter((p) => !p.epSku));
    stat("every product has a name", page1.filter((p) => !p.name.trim()));
    stat("every product has at least one image", page1.filter((p) => p.images.length === 0));
    stat("every product has a usable cost", page1.filter((p) => p.costCents <= 0));
    stat("no description contains raw HTML", page1.filter((p) => /<[a-z][\s\S]*>/i.test(p.description)));
    stat("every variant has an orderable SKU", page1.filter((p) => p.variants.some((v) => !v.epSku)));
    stat(
      `stock is capped at ${EPROLO_MAX_STOCK} (EPROLO sends unlimited sentinels)`,
      page1.filter((p) => p.variants.some((v) => v.stock > EPROLO_MAX_STOCK)),
    );
    stat("weights are positive", page1.filter((p) => p.variants.some((v) => v.weightGrams <= 0)));

    const sentinel = page1.filter((p) => p.variants.some((v) => v.stock === EPROLO_MAX_STOCK));
    console.log(`  INFO  ${sentinel.length}/${page1.length} products hit the stock cap`);
    const multi = page1.filter((p) => p.variants.length > 1);
    console.log(`  INFO  ${multi.length}/${page1.length} products have multiple variants (max ${Math.max(...page1.map((p) => p.variants.length))})`);
  }

  // ── 5. account products ───────────────────────────────────────────────────
  section("5. Account products (GET /product_list.html)");
  let accountProducts: EproloSourceProduct[] = [];
  await check("account product list responds", async () => {
    accountProducts = await epFetchAccountProducts({ page: 1, pageSize: 20 });
    return `${accountProducts.length} products registered on this account`;
  });

  // ── 6. product detail ─────────────────────────────────────────────────────
  section("6. Product detail (GET /getproduct.html)");
  if (accountProducts.length > 0) {
    const sample = accountProducts[0];
    await check("detail for a product ALREADY on the account", async () => {
      const detail = await epFetchProduct(sample.epId, sample.epId);
      if (!detail) throw new Error("returned null for a product the account owns");
      return `${detail.variants.length} variants, first variantsid=${detail.variants[0]?.epVariantId ?? "none"}`;
    });
  } else {
    skip("detail for an account product", "the account has no registered products yet");
  }

  // This is the documented constraint that shapes the whole import flow. Worth proving.
  if (page1.length > 0) {
    const unregistered = page1[0];
    console.log(`  INFO  probing detail for UNREGISTERED catalogue product ${unregistered.epId}`);
    try {
      const detail = await epFetchProduct(unregistered.epId, unregistered.epId);
      if (detail && detail.variants.length > 0) {
        console.log(`  INFO  EPROLO DID return detail (${detail.variants.length} variants) for an unregistered product.`);
        console.log("        The docs say variantsid must come from detail after registration; this is worth noting.");
      } else {
        pass("unregistered catalogue product yields no orderable detail (as documented)");
      }
    } catch (err) {
      pass("unregistered catalogue product is refused (as documented)", msg(err).slice(0, 90));
    }
  }

  // ── 7. error handling ─────────────────────────────────────────────────────
  section("7. Error handling");
  await check("an unknown order id returns null rather than throwing", async () => {
    const res = await epFetchOrderStatus("0000000000000000000000000");
    if (res !== null) throw new Error(`expected null, got ${JSON.stringify(res)}`);
    return "null";
  });

  // ── 8. writes ─────────────────────────────────────────────────────────────
  section("8. Add catalogue product to account (POST /add_product.html)");
  if (!WRITE_PRODUCT) {
    skip("add a catalogue product to the account", "read-only run; pass --write-product to include it");
  } else if (page1.length === 0) {
    skip("add a catalogue product to the account", "no catalogue product to add");
  } else {
    // Pick a catalogue product that is NOT already on the account, so the test is real.
    const owned = new Set(accountProducts.map((p) => p.epId));
    const candidate = page1.find((p) => !owned.has(p.epId));
    if (!candidate) {
      skip("add a catalogue product to the account", "every catalogue product on page 1 is already on the account");
    } else {
      let added = false;
      await check(`add catalogue product ${candidate.epId} to the account`, async () => {
        const res = await epAddProduct([candidate.epId]);
        added = true;
        return res.length > 0 ? `EPROLO echoed ${res.length} product(s), id=${res[0].epId}` : "accepted, nothing echoed back";
      });

      if (added) {
        await check("the added product now yields ORDERABLE variant ids", async () => {
          const detail = await epFetchProduct(candidate.epId);
          if (!detail) throw new Error("getproduct returned null for the product we just added");
          if (detail.variants.length === 0) throw new Error("no variants came back, so nothing is orderable");
          const catalogueIds = new Set(candidate.variants.map((v) => v.epVariantId));
          const sameIds = detail.variants.every((v) => catalogueIds.has(v.epVariantId));
          return `variantsid=${detail.variants[0].epVariantId} (${sameIds ? "same as" : "DIFFERENT from"} the catalogue ids)`;
        });
      }
    }
  }
  section("9. Order creation (POST /add_order.html)");
  if (!WRITE_ORDER) {
    skip("create an order", "read-only run; pass --write-order to include it");
  } else if (!eproloOrdersReady()) {
    skip("create an order", 'EPROLO_ORDERS_ENABLED is not "true"');
  } else {
    const orderable = accountProducts.find((p) => p.variants.length > 0);
    if (!orderable) {
      skip("create an order", "no registered product with a variant to order");
    } else {
      const reference = `qa-${Date.now()}`;
      let epOrderId = "";
      await check("create a sandbox order", async () => {
        const ack = await epSubmitOrder({
          orderNumber: reference,
          reference,
          name: "QA Tester",
          email: "qa@example.com",
          phone: "0000000000",
          addressLine1: "1 Test Street",
          addressLine2: "",
          city: "Amsterdam",
          postalCode: "1011AB",
          country: "NL",
          lines: [{ epSku: orderable.variants[0].epSku, epVariantId: orderable.variants[0].epVariantId, quantity: 1 }],
        });
        epOrderId = ack.epOrderId;
        return `orderid=${ack.epOrderId}, status=${ack.status}, payment=${ack.paymentStatus}`;
      });

      if (epOrderId) {
        await check("read that order back by its EPROLO id", async () => {
          const status = await epFetchOrderStatus(epOrderId);
          if (!status) throw new Error("the order we just created could not be found");
          return `status=${status.status}, carrier=${status.carrier ?? "none"}, tracking=${status.trackingNumber ?? "none"}`;
        });

        await check("the order is UNPAID (Olozzo never funds a supplier order)", async () => {
          const status = await epFetchOrderStatus(epOrderId);
          if (status?.paymentStatus === "FUNDED") throw new Error("EPROLO reports this order as funded; it should be unpaid");
          return `payment=${status?.paymentStatus}`;
        });
      }
    }
  }

  // ── summary ───────────────────────────────────────────────────────────────
  section("Summary");
  console.log(`  ${passed} passed, ${failed} failed, ${skipped} skipped`);
  if (failures.length > 0) {
    console.log("\n  Failures:");
    for (const f of failures) console.log(`   - ${f}`);
  }
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("\nQA harness crashed:", msg(err));
  process.exit(1);
});
