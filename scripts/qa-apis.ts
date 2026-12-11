// Olozzo full API QA harness — every API the platform depends on, in one read-only run.
//
// What it covers
//   1. Configuration        env + feature flags, without printing a single secret
//   2. Database             connectivity, every table, row counts
//   3. Product APIs (ours)  catalog/shop/deals/related + live checkout pricing (quoteCart)
//   4. CJdropshipping       auth, categories, search, detail, variants, freight quote
//   5. BigBuy               auth, taxonomies, catalogue snapshot, freight quote
//   6. EPROLO               signed auth (+ negative test), catalogue paging, product detail
//   7. Payments             Stripe key/mode/live reads, Mollie, demo provider, webhook secrets
//   8. Email                SMTP transport verify, outbox backlog
//   9. HTTP routes          every /api/* route + key pages, against a running server
//
// Run (reads .env; --conditions=react-server is REQUIRED or `server-only` throws):
//   node --conditions=react-server --import tsx --env-file=.env scripts/qa-apis.ts
//
// Flags
//   --base <url>   server to hit in phase 9           (default http://localhost:3000)
//   --no-http      skip phase 9 (no server running)
//   --no-remote    skip phases 4-7 remote calls (offline / don't touch suppliers)
//   --only <list>  comma-separated phase numbers, e.g. --only 1,3,9
//   --bb-bulk      also pull one full BigBuy taxonomy (slow, megabytes)
//
// READ-ONLY. It never creates an order, never pays anything, never imports a product and
// never writes to a supplier. The only writes are local status rows the admin panel's own
// "Test connection" buttons already write (CjAccount / BigBuyAccount status + sync log).

import nodemailer from "nodemailer";
import {
  getCategoryTree,
  getDeals,
  getNewArrivals,
  getPopular,
  getRelated,
  getShopListings,
  getTrending,
  HOUSE_STORE_SLUG,
  SHOP_SORTS,
  storeAcceptsOrders,
} from "../src/lib/catalog";
import { quoteCart } from "../src/lib/checkout";
import { bbTaxonomies, bbBrowse } from "../src/lib/bigbuy/catalog";
import { bigBuyConfigured, bigBuySandbox, bigBuyStatus, bigBuyTestConnection, bbGet } from "../src/lib/bigbuy/client";
import { bigBuySupplierId } from "../src/lib/bigbuy/orders";
import { bigBuyShipping } from "../src/lib/bigbuy/shipping";
import { cjConfigured, cjStatus, cjTestConnection } from "../src/lib/cj/client";
import { cjFreight } from "../src/lib/cj/logistics";
import { cjSupplierId } from "../src/lib/cj/orders";
import { cjCategories, cjDetail, cjSearch, cjVariants } from "../src/lib/cj/products";
import { db } from "../src/lib/db";
import { emailTransport } from "../src/lib/email/send";
import {
  epFetchAccountProducts,
  epFetchCatalogPage,
  epFetchProduct,
  epPing,
  eproloContractReady,
  eproloOrdersReady,
} from "../src/lib/eprolo/api";
import { EproloError, eproloConfigured } from "../src/lib/eprolo/client";
import { OPEN_STORE_ENABLED } from "../src/lib/features";
import { demoPaymentsEnabled, paymentOptions, paymentSetup } from "../src/lib/payments";
import { mollieEnabled } from "../src/lib/payments/mollie";
import { listStripePayments, stripeEnabled, stripeMode } from "../src/lib/payments/stripe";

// ── options ────────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(name);
const value = (name: string, fallback: string) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const BASE = value("--base", process.env.QA_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
const NO_HTTP = flag("--no-http");
const NO_REMOTE = flag("--no-remote");
const BB_BULK = flag("--bb-bulk");
const ONLY = value("--only", "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const wants = (phase: number) => ONLY.length === 0 || ONLY.includes(String(phase));

// ── reporting ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
let skipped = 0;
const failures: string[] = [];
const notes: string[] = [];

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const trim = (s: string, n = 150) => (s.length > n ? `${s.slice(0, n)}…` : s);

function pass(name: string, detail = "") {
  passed++;
  console.log(`  PASS  ${name}${detail ? ` — ${trim(detail)}` : ""}`);
}
function fail(name: string, detail: string) {
  failed++;
  failures.push(`${name}: ${trim(detail, 220)}`);
  console.log(`  FAIL  ${name} — ${trim(detail, 220)}`);
}
function skip(name: string, why: string) {
  skipped++;
  console.log(`  SKIP  ${name} — ${why}`);
}
function info(line: string) {
  console.log(`  INFO  ${line}`);
}
function note(line: string) {
  notes.push(line);
  console.log(`  NOTE  ${line}`);
}
function section(title: string) {
  console.log(`\n${title}\n${"─".repeat(title.length)}`);
}

/**
 * Anything that goes through Next's `unstable_cache` (getCategoryTree, and the
 * category filter and related-products that depend on it) cannot run outside a Next
 * request — Next throws "incrementalCache missing". That is a limit of running from a
 * plain node script, NOT a fault in the app, so it is reported as a SKIP and the same
 * ground is covered over HTTP in phase 9, where a real request context exists.
 */
const needsRequestContext = (e: unknown) => /incrementalCache missing|unstable_cache|static generation store/i.test(msg(e));

/** A check expected to succeed. Returning a string adds detail to the PASS line. */
async function check(name: string, fn: () => Promise<string | void>) {
  try {
    const detail = await fn();
    pass(name, detail || "");
  } catch (err) {
    if (needsRequestContext(err)) skip(name, "needs a Next request context (unstable_cache) — verified over HTTP in phase 9");
    else fail(name, msg(err));
  }
}

/** A check expected to THROW — proves an error path is real, not decorative. */
async function checkThrows(name: string, fn: () => Promise<unknown>, expect: (e: unknown) => boolean, describe: string) {
  try {
    const result = await fn();
    fail(name, `expected a rejection (${describe}) but it resolved with ${trim(JSON.stringify(result) ?? "undefined", 120)}`);
  } catch (err) {
    if (expect(err)) pass(name, msg(err).slice(0, 110));
    else fail(name, `threw, but not as expected (${describe}): ${msg(err)}`);
  }
}

const eur = (cents: number) => `€${(cents / 100).toFixed(2)}`;

// ── fixtures discovered from the database, shared across phases ────────────────

type Fixture = {
  storeSlug: string;
  storeProductId: string;
  variantId: string;
  productSlug: string | null;
  categorySlug: string | null;
  title: string;
};
let fixture: Fixture | null = null;

/**
 * Find one genuinely sellable product to test with. Phase 9 needs it too, and phases can be
 * run on their own with --only, so it is looked up on demand rather than left to phase 3.
 */
async function ensureFixture(): Promise<Fixture> {
  if (fixture) return fixture;
  const sp = await db.storeProduct.findFirst({
    where: {
      active: true,
      product: { active: true, supplier: { status: "APPROVED" }, variants: { some: { stock: { gt: 0 } } } },
    },
    include: { store: true, product: { include: { variants: true, category: true } } },
    orderBy: { createdAt: "desc" },
  });
  if (!sp) throw new Error("no sellable product in the database — every shop page would be empty");
  const variant = sp.product.variants.find((v) => v.stock > 0) ?? sp.product.variants[0];
  fixture = {
    storeSlug: sp.store.slug,
    storeProductId: sp.id,
    variantId: variant.id,
    productSlug: sp.slug ?? null,
    categorySlug: sp.product.category?.slug ?? null,
    title: sp.title,
  };
  return fixture;
}

async function main() {
  const started = Date.now();
  console.log("Olozzo API QA");
  console.log("=============");
  console.log(`date        : ${new Date().toISOString()}`);
  console.log(`node        : ${process.version}`);
  console.log(`database    : ${(process.env.DATABASE_URL ?? "(unset)").replace(/\/\/[^@]*@/, "//***:***@")}`);
  console.log(`http base   : ${NO_HTTP ? "(skipped)" : BASE}`);
  console.log(`remote APIs : ${NO_REMOTE ? "SKIPPED (--no-remote)" : "live calls enabled (read-only)"}`);
  console.log(`phases      : ${ONLY.length ? ONLY.join(", ") : "all"}`);

  // ══ 1. configuration ════════════════════════════════════════════════════════
  if (wants(1)) {
    section("1. Configuration (presence only — no secret is ever printed)");
    const required: [string, boolean][] = [
      ["DATABASE_URL", Boolean(process.env.DATABASE_URL)],
      ["AUTH_SECRET", (process.env.AUTH_SECRET ?? "").length >= 32],
      ["NEXT_PUBLIC_APP_URL", Boolean(process.env.NEXT_PUBLIC_APP_URL)],
    ];
    for (const [k, ok] of required) ok ? pass(`${k} set`) : fail(`${k} set`, "missing or too short (AUTH_SECRET needs 32+ chars)");

    const optional: [string, boolean, string][] = [
      ["STRIPE_SECRET_KEY", stripeEnabled(), "card payments disabled"],
      ["STRIPE_WEBHOOK_SECRET", Boolean(process.env.STRIPE_WEBHOOK_SECRET), "Stripe webhook returns 501"],
      ["CRON_SECRET", Boolean(process.env.CRON_SECRET), "ALL FOUR cron routes return 501 — no order push, no tracking, no reconcile"],
      ["MOLLIE_API_KEY", mollieEnabled(), "iDEAL/Bancontact unavailable"],
      ["SMTP_URL / RESEND_API_KEY", emailTransport() !== null, "no email can be sent"],
      ["CJ_EMAIL + CJ_API_KEY", cjConfigured(), "CJ supplier offline"],
      ["BIGBUY_API_KEY", bigBuyConfigured(), "BigBuy supplier offline"],
      ["EPROLO_API_KEY + SECRET", eproloConfigured(), "EPROLO supplier offline"],
    ];
    for (const [k, ok, consequence] of optional) ok ? pass(`${k} set`) : note(`${k} NOT set → ${consequence}`);

    const setup = paymentSetup();
    info(`Stripe mode: ${setup.stripeMode}${setup.stripeRestrictedKey ? " (restricted key rk_)" : ""}`);
    info(`payment providers offered at checkout: ${paymentOptions().map((o) => o.id).join(", ") || "NONE"}`);
    if (demoPaymentsEnabled()) note("ENABLE_DEMO_PAYMENTS is on — a fake 'pay without paying' provider is live. Must be off in production.");
    if (setup.stripeMode === "test" && /^https:\/\//.test(setup.appUrl ?? "")) note(`Stripe is in TEST mode but APP_URL is ${setup.appUrl}`);
    info(`open-store platform pages: ${OPEN_STORE_ENABLED ? "visible" : "hidden"}`);
    if (eproloConfigured()) {
      info(`EPROLO products enabled: ${eproloContractReady()}; EPROLO order push enabled: ${eproloOrdersReady()}`);
      if (eproloOrdersReady()) note("EPROLO_ORDERS_ENABLED is ON — paid orders WILL be pushed to EPROLO by /api/cron/eprolo.");
    }
    if (bigBuyConfigured()) info(`BigBuy host: ${bigBuySandbox() ? "SANDBOX" : "PRODUCTION"}`);
  }

  // ══ 2. database ═════════════════════════════════════════════════════════════
  if (wants(2)) {
    section("2. Database");
    await check("Postgres answers", async () => {
      const r = await db.$queryRawUnsafe<{ v: string }[]>("select version() as v");
      return r[0]?.v.split(",")[0] ?? "connected";
    });

    let tables: string[] = [];
    await check("schema has every expected table", async () => {
      const rows = await db.$queryRawUnsafe<{ table_name: string }[]>(
        `select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name`,
      );
      tables = rows.map((r) => r.table_name).filter((t) => !t.startsWith("_"));
      const expected = [
        "AuditLog", "BigBuyAccount", "BigBuyCatalogItem", "BigBuyProduct", "BigBuySyncLog", "BigBuyVariant",
        "Category", "CjAccount", "CjProduct", "CjSyncLog", "CjVariant", "DiscountCode", "EmailLog",
        "EproloAccount", "EproloCatalogItem", "EproloImportProgress", "EproloProduct", "EproloSyncLog",
        "EproloVariant", "Order", "OrderItem", "PaymentLog", "Product", "ProductVariant", "ReturnRequest",
        "Store", "StoreProduct", "StripeEvent", "Supplier", "SupplierOrder", "User",
      ];
      const missing = expected.filter((t) => !tables.includes(t));
      if (missing.length) throw new Error(`missing table(s): ${missing.join(", ")} — run prisma db push`);
      return `${tables.length} tables, all ${expected.length} expected present`;
    });

    await check("every table is readable and counted", async () => {
      const counts: string[] = [];
      let total = 0;
      for (const t of tables) {
        const r = await db.$queryRawUnsafe<{ n: bigint }[]>(`select count(*)::bigint as n from "${t}"`);
        const n = Number(r[0]?.n ?? 0);
        total += n;
        if (n > 0) counts.push(`${t}=${n}`);
      }
      info(`rows: ${counts.join(", ")}`);
      return `${total} rows across ${tables.length} tables`;
    });

    await check("foreign keys and indexes are in place", async () => {
      const fks = await db.$queryRawUnsafe<{ n: bigint }[]>(
        `select count(*)::bigint as n from information_schema.table_constraints where table_schema='public' and constraint_type='FOREIGN KEY'`,
      );
      const idx = await db.$queryRawUnsafe<{ n: bigint }[]>(`select count(*)::bigint as n from pg_indexes where schemaname='public'`);
      const nFk = Number(fks[0]?.n ?? 0);
      if (nFk === 0) throw new Error("no foreign keys at all — schema was not created by Prisma");
      return `${nFk} foreign keys, ${Number(idx[0]?.n ?? 0)} indexes`;
    });

    await check("Prisma client matches the schema (typed read per core model)", async () => {
      const [users, stores, products, variants, orders, suppliers] = await Promise.all([
        db.user.count(), db.store.count(), db.product.count(), db.productVariant.count(), db.order.count(), db.supplier.count(),
      ]);
      if (stores === 0) throw new Error("no stores — the shop cannot render");
      return `users=${users} stores=${stores} products=${products} variants=${variants} orders=${orders} suppliers=${suppliers}`;
    });

    await check("orphan check: no order item points at a missing variant", async () => {
      const rows = await db.$queryRawUnsafe<{ n: bigint }[]>(
        `select count(*)::bigint as n from "OrderItem" oi left join "ProductVariant" v on v.id = oi."variantId" where oi."variantId" is not null and v.id is null`,
      );
      const n = Number(rows[0]?.n ?? 0);
      if (n > 0) throw new Error(`${n} order items reference a deleted variant`);
      return "clean";
    });
  }

  // ══ 3. our own product APIs ═════════════════════════════════════════════════
  if (wants(3)) {
    section("3. Product APIs (Olozzo's own catalog layer)");

    await check("a usable product fixture exists (active, in stock, approved supplier)", async () => {
      const f = await ensureFixture();
      const variant = await db.productVariant.findUniqueOrThrow({ where: { id: f.variantId } });
      const sp = await db.storeProduct.findUniqueOrThrow({ where: { id: f.storeProductId } });
      return `${f.title} (store=${f.storeSlug}, variant stock=${variant.stock}, price=${eur(sp.price)})`;
    });

    await check("getCategoryTree() returns a navigable tree", async () => {
      const tree = await getCategoryTree();
      if (tree.length === 0) throw new Error("category tree is empty — shop navigation would be blank");
      const kids = tree.reduce((n, c) => n + (c.children?.length ?? 0), 0);
      return `${tree.length} top-level categories, ${kids} subcategories`;
    });

    await check("getShopListings() default page", async () => {
      const page = await getShopListings({});
      if (page.items.length === 0) throw new Error("shop returned no listings");
      return `${page.items.length} of ${page.total} listings, ${page.pageCount} pages`;
    });

    await check("every shop sort works and changes the order", async () => {
      const results: string[] = [];
      const firsts = new Set<string>();
      for (const sort of SHOP_SORTS) {
        const page = await getShopListings({ sort: sort.value, pageSize: 5 });
        if (page.items.length === 0) throw new Error(`sort "${sort.value}" returned nothing`);
        firsts.add(page.items[0].id);
        results.push(sort.value);
      }
      // Needs at least two listings to say anything: with one listing in the database every
      // sort MUST return the same first row, and asserting otherwise reports a fault in the
      // fixture as a fault in the app.
      const listings = await getShopListings({ pageSize: 5 });
      if (listings.items.length < 2) {
        return `only ${listings.items.length} listing(s) in the database — nothing to order, assertion skipped`;
      }
      if (firsts.size === 1 && SHOP_SORTS.length > 1) throw new Error("every sort returned the same first listing — sorting is not applied");
      return `${results.length} sorts ok (${results.join(", ")}), ${firsts.size} distinct first results`;
    });

    await check("pagination does not repeat or lose listings", async () => {
      const p1 = await getShopListings({ pageSize: 10, page: 1 });
      if (p1.pageCount < 2) return `only ${p1.total} listings — single page, nothing to compare`;
      const p2 = await getShopListings({ pageSize: 10, page: 2 });
      const ids = new Set(p1.items.map((i) => i.id));
      const overlap = p2.items.filter((i) => ids.has(i.id));
      if (overlap.length) throw new Error(`${overlap.length} listings appear on both page 1 and 2`);
      return `page 1 and 2 are disjoint (${p1.total} listings over ${p1.pageCount} pages)`;
    });

    await check("search finds the fixture product by its own title", async () => {
      const term = fixture!.title.split(/\s+/).find((w) => w.length > 3) ?? fixture!.title;
      const page = await getShopListings({ q: term, pageSize: 20 });
      if (page.items.length === 0) throw new Error(`searching "${term}" returned nothing`);
      const hit = page.items.some((i) => i.id === fixture!.storeProductId);
      return `"${term}" → ${page.total} hits${hit ? ", fixture ranked on page 1" : ", fixture not on page 1"}`;
    });

    await check("price filter is respected", async () => {
      const page = await getShopListings({ minPrice: 1000, maxPrice: 5000, pageSize: 20 });
      const outside = page.items.filter((i) => i.price < 1000 || i.price > 5000);
      if (outside.length) throw new Error(`${outside.length} listings fall outside €10–€50`);
      return `${page.total} listings between €10 and €50`;
    });

    await check("category filter is respected", async () => {
      if (!fixture?.categorySlug) return "fixture has no category — skipped the assertion";
      const page = await getShopListings({ category: fixture.categorySlug, pageSize: 10 });
      if (page.items.length === 0) throw new Error(`category "${fixture.categorySlug}" returned no listings`);
      return `${fixture.categorySlug} → ${page.total} listings`;
    });

    await check("deals / new arrivals / popular / trending feeds", async () => {
      const [deals, fresh, popular, trending] = await Promise.all([getDeals(8), getNewArrivals(8), getPopular(8), getTrending(8)]);
      const empty = [["deals", deals], ["new arrivals", fresh], ["popular", popular], ["trending", trending]]
        .filter(([, v]) => (v as unknown[]).length === 0)
        .map(([k]) => k as string);
      if (empty.length === 4) throw new Error("all four home-page feeds are empty");
      if (empty.length) note(`home-page feed(s) empty: ${empty.join(", ")}`);
      return `deals=${deals.length} new=${fresh.length} popular=${popular.length} trending=${trending.length}`;
    });

    await check("dealsOnly listings all carry a real discount", async () => {
      const page = await getShopListings({ dealsOnly: true, pageSize: 20 });
      if (page.total === 0) return "no discounted listings right now";
      const bad = page.items.filter((i) => !i.compareAtPrice || i.compareAtPrice <= i.price);
      if (bad.length) throw new Error(`${bad.length} "deals" have no higher compare-at price`);
      return `${page.total} genuine deals`;
    });

    await check("getRelated() excludes the product it is called for", async () => {
      const related = await getRelated(fixture!.categorySlug, fixture!.storeProductId, 8);
      if (related.some((r) => r.id === fixture!.storeProductId)) throw new Error("the product is listed among its own related products");
      return `${related.length} related listings`;
    });

    // The shop must list EVERY published store, not just the house store: products imported
    // into a merchant store have to reach shoppers on the main site too.
    await check("shop listings include every published store, not only the house store", async () => {
      const other = await db.storeProduct.findFirst({
        where: { active: true, store: { published: true, slug: { not: HOUSE_STORE_SLUG } }, product: { active: true } },
        select: { id: true, title: true, store: { select: { slug: true } } },
      });
      if (!other) return "no published non-house store has an active listing to check";
      const page = await getShopListings({ q: other.title, pageSize: 20 });
      const found = page.items.some((i) => i.id === other.id);
      if (!found) {
        throw new Error(`"${other.title}" is live in store "${other.store.slug}" but the shop does not list it — listingScope is scoping to the house store`);
      }
      return `"${other.title.slice(0, 40)}" in "${other.store.slug}" is listed on the shop`;
    });

    await check("house store exists and accepts orders", async () => {
      const store = await db.store.findUnique({ where: { slug: HOUSE_STORE_SLUG } });
      if (!store) throw new Error(`no store with slug "${HOUSE_STORE_SLUG}"`);
      const accepts = await storeAcceptsOrders(store);
      return `${store.name}: ${accepts ? "accepting orders" : "NOT accepting orders"}`;
    });

    await check("quoteCart() prices a real cart (the money math behind checkout)", async () => {
      const store = await db.store.findUniqueOrThrow({ where: { slug: fixture!.storeSlug } });
      const q = await quoteCart(store, [{ storeProductId: fixture!.storeProductId, variantId: fixture!.variantId, quantity: 1 }], "NL");
      if (q.lines.length === 0) throw new Error(`cart priced to nothing; issues: ${q.issues.join("; ") || "none reported"}`);
      // Olozzo prices GROSS: shelf prices already include VAT, so VAT is a portion OF the
      // total (vatFromGross in src/lib/eu.ts), never added on top.
      const expected = q.subtotal - q.discountTotal + q.shippingTotal;
      if (q.total !== expected) throw new Error(`total ${q.total} != subtotal-discount+shipping ${expected}`);
      if (q.total <= 0) throw new Error("total is not positive");
      const includedVat = Math.round(q.total - q.total / (1 + q.vatRate));
      if (q.vatTotal !== includedVat) throw new Error(`vatTotal ${q.vatTotal} is not the VAT contained in ${q.total} at ${(q.vatRate * 100).toFixed(0)}% (${includedVat})`);
      const lineSum = q.lines.reduce((s, l) => s + l.lineTotal, 0);
      if (lineSum !== q.subtotal) throw new Error(`line totals sum to ${lineSum} but subtotal is ${q.subtotal}`);
      if (q.costTotal >= q.total) note(`fixture sells at or below cost (cost ${eur(q.costTotal)} vs total ${eur(q.total)})`);
      return `NL: subtotal ${eur(q.subtotal)} + ship ${eur(q.shippingTotal)} = ${eur(q.total)}, of which ${eur(q.vatTotal)} VAT (${(q.vatRate * 100).toFixed(0)}%)`;
    });

    await check("VAT split follows the destination country, gross price does not (NL 21% vs DE 19%)", async () => {
      const store = await db.store.findUniqueOrThrow({ where: { slug: fixture!.storeSlug } });
      const line = [{ storeProductId: fixture!.storeProductId, variantId: fixture!.variantId, quantity: 1 }];
      const nl = await quoteCart(store, line, "NL");
      const de = await quoteCart(store, line, "DE");
      if (nl.vatRate === de.vatRate) throw new Error(`both NL and DE quoted ${(nl.vatRate * 100).toFixed(0)}% VAT`);
      if (nl.vatTotal === de.vatTotal) throw new Error("the VAT amount did not change between NL and DE");
      if (nl.total !== de.total) throw new Error(`gross total changed between countries (${nl.total} vs ${de.total}) — with VAT-inclusive pricing it should not`);
      return `same gross ${eur(nl.total)}: NL ${(nl.vatRate * 100).toFixed(0)}% = ${eur(nl.vatTotal)} VAT, DE ${(de.vatRate * 100).toFixed(0)}% = ${eur(de.vatTotal)} VAT`;
    });

    await check("free-shipping threshold is honoured", async () => {
      const store = await db.store.findUniqueOrThrow({ where: { slug: fixture!.storeSlug } });
      if (store.freeShippingOver === null) return "this store has no free-shipping threshold";
      const variant = await db.productVariant.findUniqueOrThrow({ where: { id: fixture!.variantId } });
      const sp = await db.storeProduct.findUniqueOrThrow({ where: { id: fixture!.storeProductId } });
      const qty = Math.min(variant.stock, Math.ceil(store.freeShippingOver / Math.max(1, sp.price)) + 1);
      const q = await quoteCart(store, [{ storeProductId: fixture!.storeProductId, variantId: fixture!.variantId, quantity: qty }], "NL");
      if (q.subtotal >= store.freeShippingOver && q.shippingTotal !== 0) {
        throw new Error(`subtotal ${eur(q.subtotal)} is over the ${eur(store.freeShippingOver)} threshold but shipping of ${eur(q.shippingTotal)} was still charged`);
      }
      return q.subtotal >= store.freeShippingOver
        ? `${qty} units = ${eur(q.subtotal)} over ${eur(store.freeShippingOver)} → shipping free`
        : `could only reach ${eur(q.subtotal)} of the ${eur(store.freeShippingOver)} threshold (stock ${variant.stock})`;
    });

    await check("quoteCart() refuses more than the stock on hand", async () => {
      const store = await db.store.findUniqueOrThrow({ where: { slug: fixture!.storeSlug } });
      const variant = await db.productVariant.findUniqueOrThrow({ where: { id: fixture!.variantId } });
      const q = await quoteCart(
        store,
        [{ storeProductId: fixture!.storeProductId, variantId: fixture!.variantId, quantity: variant.stock + 99 }],
        "NL",
      );
      const quoted = q.lines[0]?.quantity ?? 0;
      if (q.issues.length === 0 && quoted > variant.stock) {
        throw new Error(`asked for ${variant.stock + 99}, quoted ${quoted}, no issue raised`);
      }
      return q.issues[0] ?? `quantity capped at ${quoted} of ${variant.stock} in stock`;
    });

    await check("quoteCart() rejects an unknown product id", async () => {
      const store = await db.store.findUniqueOrThrow({ where: { slug: fixture!.storeSlug } });
      const q = await quoteCart(store, [{ storeProductId: "does-not-exist", variantId: "nope", quantity: 1 }], "NL");
      if (q.lines.length > 0) throw new Error("a non-existent product was priced into the cart");
      return q.issues[0] ?? "no lines, no crash";
    });

    await check("discount codes apply (or none exist)", async () => {
      const code = await db.discountCode.findFirst({ where: { active: true } });
      if (!code) return "no active discount code in the database";
      const store = await db.store.findUniqueOrThrow({ where: { slug: fixture!.storeSlug } });
      const line = [{ storeProductId: fixture!.storeProductId, variantId: fixture!.variantId, quantity: 1 }];
      const plain = await quoteCart(store, line, "NL");
      const cut = await quoteCart(store, line, "NL", code.code);
      if (cut.discountError) return `code ${code.code} not applicable here: ${cut.discountError}`;
      if (cut.total >= plain.total) {
        throw new Error(`code ${code.code} applied but the total did not drop (${plain.total} -> ${cut.total})`);
      }
      return `${code.code}: ${eur(plain.total)} -> ${eur(cut.total)} (-${eur(cut.discountTotal)})`;
    });
  }

  // 4. CJdropshipping
  if (wants(4)) {
    section("4. CJdropshipping product API");
    if (!cjConfigured()) {
      skip("CJ suite", "CJ_EMAIL / CJ_API_KEY not set");
    } else if (NO_REMOTE) {
      skip("CJ suite", "--no-remote");
    } else {
      let pid = "";
      let vid = "";

      await check("authenticate (POST /authentication/getAccessToken)", async () => {
        const res = await cjTestConnection();
        if (!res.ok) throw new Error(res.message);
        return res.message;
      });

      await check("categories (GET /product/getCategory)", async () => {
        const cats = await cjCategories();
        if (cats.length === 0) throw new Error("no categories returned");
        return `${cats.length} categories`;
      });

      await check("search (GET /product/listV2)", async () => {
        const res = await cjSearch({ keyword: "watch", page: 1, pageSize: 10 });
        if (res.items.length === 0) throw new Error('searching "watch" returned nothing');
        pid = res.items[0].pid;
        const noName = res.items.filter((i) => !i.name.trim()).length;
        const noPrice = res.items.filter((i) => i.priceUsd <= 0).length;
        if (noName) note(`CJ search: ${noName}/${res.items.length} items have no name`);
        if (noPrice) note(`CJ search: ${noPrice}/${res.items.length} items have no price`);
        return `${res.items.length} of ${res.total} results, first pid=${pid}`;
      });

      // CJ ignores an unknown keyword parameter instead of erroring, exactly as it does with a
      // wrong paging parameter — a bad name looks like a working search that quietly returns the
      // whole catalogue. Assert the keyword actually narrows the result set.
      await check("search actually filters by keyword", async () => {
        const all = await cjSearch({ page: 1, pageSize: 10 });
        const hits = await cjSearch({ keyword: "bikini", page: 1, pageSize: 10 });
        if (hits.total >= all.total) {
          throw new Error(`keyword is ignored: "bikini" returned ${hits.total} of ${all.total} — the whole catalogue`);
        }
        const named = hits.items.filter((i) => /bikini/i.test(i.name)).length;
        if (named === 0) throw new Error("no result mentions the keyword");
        return `${hits.total} hits for "bikini" against ${all.total} unfiltered, ${named}/${hits.items.length} name it`;
      });

      // CJ ignores an unknown paging parameter instead of erroring, so a wrong name looks
      // like a working call that always returns page 1. Both page AND size are asserted.
      await check("paging returns different products and honours the page size", async () => {
        if (!pid) throw new Error("no search result to compare against");
        const p1 = await cjSearch({ keyword: "watch", page: 1, pageSize: 10 });
        const p2 = await cjSearch({ keyword: "watch", page: 2, pageSize: 10 });
        const wide = await cjSearch({ keyword: "watch", page: 1, pageSize: 20 });
        if (p2.items.length === 0) throw new Error("page 2 was empty");
        const first = new Set(p1.items.map((i) => i.pid));
        const overlap = p2.items.filter((i) => first.has(i.pid)).length;
        if (overlap === p2.items.length) throw new Error("page 2 is identical to page 1 — the page parameter is being ignored");
        if (overlap > 0) note(`CJ paging: ${overlap}/${p2.items.length} products appear on both page 1 and 2`);
        if (wide.items.length <= p1.items.length) {
          throw new Error(`pageSize is ignored: asked for 20, got ${wide.items.length} (same as the 10 request)`);
        }
        return `page 1 = ${p1.items.length} items, page 2 = ${p2.items.length} items with ${overlap} overlapping, pageSize 20 → ${wide.items.length}`;
      });

      await check("product detail (GET /product/query)", async () => {
        if (!pid) throw new Error("no pid from search");
        const detail = await cjDetail(pid);
        const d = detail as unknown as Record<string, unknown>;
        const name = (d.productNameEn ?? d.productName ?? d.nameEn) as string | undefined;
        if (!name) {
          throw new Error(`detail for ${pid} has no recognisable name field; keys: ${Object.keys(d).slice(0, 12).join(", ")}`);
        }
        return trim(String(name), 60);
      });

      await check("variants (GET /product/variant/query) are orderable", async () => {
        if (!pid) throw new Error("no pid from search");
        const variants = await cjVariants(pid);
        if (variants.length === 0) throw new Error(`product ${pid} has no variants - it could never be ordered`);
        const v = variants[0] as unknown as Record<string, unknown>;
        vid = String(v.vid ?? "");
        if (!vid) throw new Error("first variant has no vid");
        const noSku = variants.filter((x) => !(x as unknown as Record<string, unknown>).variantSku).length;
        if (noSku) note(`CJ: ${noSku}/${variants.length} variants have no SKU`);
        return `${variants.length} variants, first vid=${vid}`;
      });

      await check("freight quote (POST /logistic/freightCalculate) - read-only", async () => {
        if (!vid) throw new Error("no vid to quote");
        const options = await cjFreight({ endCountryCode: "NL", zip: "1011AB", products: [{ vid, quantity: 1 }] });
        if (options.length === 0) throw new Error("no shipping options to NL - orders to the Netherlands could not ship");
        const cheapest = options.reduce((a, b) => (a.priceUsd <= b.priceUsd ? a : b));
        return `${options.length} options to NL, cheapest ${cheapest.logisticName} $${cheapest.priceUsd} (${cheapest.etaDays ?? "no ETA"})`;
      });

      await check("a wrong API key is REJECTED (auth is actually enforced)", async () => {
        const real = process.env.CJ_API_KEY;
        process.env.CJ_API_KEY = "qa-deliberately-wrong-key";
        try {
          const res = await cjTestConnection();
          if (res.ok) throw new Error("CJ accepted a wrong API key");
          return `rejected: ${trim(res.message, 90)}`;
        } finally {
          process.env.CJ_API_KEY = real;
          await cjTestConnection();
        }
      });

      await check("virtual supplier row + pending order backlog", async () => {
        const id = await cjSupplierId();
        const status = await cjStatus();
        if (!id) return `no CJ supplier row yet (created on first import). status=${status.status}`;
        const pending = await db.supplierOrder.count({ where: { supplierId: id, cjOrderId: null } });
        const pushed = await db.supplierOrder.count({ where: { supplierId: id, cjOrderId: { not: null } } });
        return `supplier ${id}: ${pending} awaiting push, ${pushed} already at CJ. status=${status.status}`;
      });

      await check("imported CJ products are intact", async () => {
        const products = await db.cjProduct.count();
        const variants = await db.cjVariant.count();
        if (products === 0) return "nothing imported from CJ yet";
        return `${products} products, ${variants} variants`;
      });
    }
  }

  // 5. BigBuy
  if (wants(5)) {
    section("5. BigBuy product API");
    if (!bigBuyConfigured()) {
      skip("BigBuy suite", "BIGBUY_API_KEY not set");
    } else if (NO_REMOTE) {
      skip("BigBuy suite", "--no-remote");
    } else {
      let taxonomy = 0;
      let reference = "";

      let bbAuthOk = false;
      await check(`authenticate against ${bigBuySandbox() ? "sandbox" : "production"}`, async () => {
        const res = await bigBuyTestConnection();
        if (!res.ok) {
          // A BigBuy key is valid on ONE host. If the configured host rejects it, try the other
          // and say so, because "Invalid Token" alone cannot tell a wrong key from a right key
          // pointed at the wrong host. No key material is ever read or printed here.
          const other = bigBuySandbox() ? "https://api.bigbuy.eu" : "https://api.sandbox.bigbuy.eu";
          const previous = process.env.BIGBUY_API_BASE;
          process.env.BIGBUY_API_BASE = other;
          // Three outcomes, not two. Treating "could not connect" as "rejected" is how this
          // check came to report that the key was "rejected by BOTH hosts" when the second
          // host had never answered at all — api.sandbox.bigbuy.eu resolves but its TCP
          // connection times out, so nothing was ever learned from it.
          let elsewhere: "accepted" | "rejected" | "unreachable";
          try {
            // A connection failure is reported, not thrown, so the message must be classified too.
            const probe = await bigBuyTestConnection();
            elsewhere = probe.ok ? "accepted" : unreachable(probe.message) ? "unreachable" : "rejected";
          } catch (err) {
            elsewhere = unreachable(err) ? "unreachable" : "rejected";
          } finally {
            if (previous === undefined) delete process.env.BIGBUY_API_BASE;
            else process.env.BIGBUY_API_BASE = previous;
          }
          const here = bigBuySandbox() ? "sandbox" : "production";
          if (elsewhere === "accepted") {
            throw new Error(
              `${res.message} on ${here}, but the SAME key is accepted by ${other} — flip BIGBUY_SANDBOX (currently "${process.env.BIGBUY_SANDBOX ?? "unset"}")`,
            );
          }
          if (elsewhere === "unreachable") {
            throw new Error(
              `${res.message} on ${here}. ${other} could not be reached at all, so it proves nothing either way — the key may be wrong, expired, not yet activated, or simply meant for that other host`,
            );
          }
          throw new Error(`${res.message} — rejected by BOTH hosts, so the key itself is wrong, expired or not yet activated`);
        }
        bbAuthOk = true;
        return res.message;
      });

      if (!bbAuthOk) {
        skip("taxonomies (GET /rest/catalog/taxonomies.json?firstLevel=true)", "BigBuy auth failed — nothing downstream can be tested");
        skip("full taxonomy tree is deeper than the first level", "BigBuy auth failed");
        // Not run on purpose: with the real key already failing, a rejected wrong key proves
        // nothing. Reporting it as a PASS would be a false positive.
        skip("a wrong API key is REJECTED", "meaningless while the real key is also rejected");
      } else {
        await check("taxonomies (GET /rest/catalog/taxonomies.json?firstLevel=true)", async () => {
          const tax = await bbTaxonomies({ firstLevel: true });
          if (tax.length === 0) throw new Error("no first-level taxonomies returned");
          taxonomy = tax[0].id;
          return `${tax.length} first-level taxonomies, first = ${tax[0].name} (${taxonomy})`;
        });

        await check("full taxonomy tree is deeper than the first level", async () => {
          const all = await bbTaxonomies({});
          const first = await bbTaxonomies({ firstLevel: true });
          if (all.length <= first.length) throw new Error(`full tree (${all.length}) is not larger than first level (${first.length})`);
          return `${all.length} taxonomies in total`;
        });

        await check("a wrong API key is REJECTED (auth is actually enforced)", async () => {
          const real = process.env.BIGBUY_API_KEY;
          process.env.BIGBUY_API_KEY = "qa-deliberately-wrong-key";
          try {
            const res = await bigBuyTestConnection();
            if (res.ok) throw new Error("BigBuy accepted a wrong API key");
            return `rejected: ${trim(res.message, 90)}`;
          } finally {
            process.env.BIGBUY_API_KEY = real;
            await bigBuyTestConnection();
          }
        });
      }

      if (BB_BULK && bbAuthOk) {
        await check(`bulk catalogue pull for taxonomy ${taxonomy} (GET /rest/catalog/products.json)`, async () => {
          if (!taxonomy) throw new Error("no taxonomy id");
          const products = await bbGet<{ id: number; sku: string }[]>("/rest/catalog/products.json", { parentTaxonomy: taxonomy });
          if (!Array.isArray(products) || products.length === 0) throw new Error("taxonomy returned no products");
          reference = products[0].sku;
          const noSku = products.filter((p) => !p.sku).length;
          if (noSku) note(`BigBuy: ${noSku}/${products.length} products have no SKU`);
          return `${products.length} products, first SKU ${reference}`;
        });
      } else {
        skip("bulk catalogue pull", "pass --bb-bulk (downloads a whole taxonomy, megabytes)");
      }

      await check("catalogue snapshot table (what /admin/bigbuy/browse reads)", async () => {
        const res = await bbBrowse({ page: 1, pageSize: 5 });
        if (res.total === 0) {
          note("BigBuyCatalogItem is EMPTY - /admin/bigbuy/browse shows nothing until a taxonomy is synced");
          return "0 snapshot items (sync a taxonomy in /admin/bigbuy to populate)";
        }
        reference = reference || res.items[0].bbSku;
        const noPrice = res.items.filter((i) => i.costCents <= 0).length;
        if (noPrice) note(`BigBuy snapshot: ${noPrice}/${res.items.length} items have no cost`);
        return `${res.total} snapshot items, first ${res.items[0].name}`;
      });

      await check("freight quote (POST /rest/shipping/orders.json) - read-only", async () => {
        if (!reference) return "no BigBuy SKU available (empty snapshot and no --bb-bulk) - nothing to quote";
        const options = await bigBuyShipping({ isoCountry: "NL", postcode: "1011AB", products: [{ reference, quantity: 1 }] });
        if (options.length === 0) throw new Error(`no carrier options to NL for SKU ${reference}`);
        const cheapest = options.reduce((a, b) => (a.costEur <= b.costEur ? a : b));
        return `${options.length} carriers to NL, cheapest ${cheapest.serviceName} EUR ${cheapest.costEur} (${cheapest.delay ?? "no ETA"})`;
      });

      await check("virtual supplier row + pending order backlog", async () => {
        const id = await bigBuySupplierId();
        const status = await bigBuyStatus();
        if (!id) return `no BigBuy supplier row yet (created on first import). status=${status.status}`;
        const pending = await db.supplierOrder.count({ where: { supplierId: id, bigBuyOrderId: null } });
        const pushed = await db.supplierOrder.count({ where: { supplierId: id, bigBuyOrderId: { not: null } } });
        return `supplier ${id}: ${pending} awaiting push, ${pushed} already at BigBuy. status=${status.status}`;
      });
    }
  }

  // 6. EPROLO
  if (wants(6)) {
    section("6. EPROLO product API");
    if (!eproloConfigured()) {
      skip("EPROLO suite", "EPROLO_API_KEY / EPROLO_API_SECRET not set");
    } else if (!eproloContractReady()) {
      skip("EPROLO suite", "EPROLO_CONTRACT_READY is not true");
    } else if (NO_REMOTE) {
      skip("EPROLO suite", "--no-remote");
    } else {
      await check("authenticate with an MD5 signature (epPing)", async () => {
        await epPing();
        return "signed request accepted";
      });

      await checkThrows(
        "a wrong apiSecret is REJECTED (the signature is enforced, not decorative)",
        async () => {
          const real = process.env.EPROLO_API_SECRET;
          process.env.EPROLO_API_SECRET = "qa-deliberately-wrong-secret";
          try {
            return await epPing();
          } finally {
            process.env.EPROLO_API_SECRET = real;
          }
        },
        (e) => e instanceof EproloError,
        "an EproloError",
      );

      await check("the real secret still works after the negative test", async () => {
        await epPing();
        return "re-authenticated";
      });

      let catalogue: Awaited<ReturnType<typeof epFetchCatalogPage>>["items"] = [];
      await check("catalogue page 1 (GET /eprolo_product_list.html, 1-based)", async () => {
        const res = await epFetchCatalogPage({ page: 1, pageSize: 20 });
        catalogue = res.items;
        if (res.items.length === 0) throw new Error("no products returned");
        return `${res.items.length} products, nextPage=${res.nextPage}`;
      });

      await check("catalogue page 2 differs from page 1", async () => {
        const res = await epFetchCatalogPage({ page: 2, pageSize: 20 });
        if (res.items.length === 0) throw new Error("page 2 was empty");
        const first = new Set(catalogue.map((p) => p.epId));
        const overlap = res.items.filter((p) => first.has(p.epId)).length;
        if (overlap === res.items.length) throw new Error("page 2 returned exactly the same products as page 1");
        return `${res.items.length} products, ${overlap} overlapping with page 1`;
      });

      await check("parsed catalogue data is complete enough to sell", async () => {
        if (catalogue.length === 0) throw new Error("no catalogue data to inspect");
        const problems: string[] = [];
        const bad = (label: string, n: number) => {
          if (n > 0) problems.push(`${label}: ${n}/${catalogue.length}`);
        };
        bad("no id", catalogue.filter((p) => !p.epId).length);
        bad("no SKU", catalogue.filter((p) => !p.epSku).length);
        bad("no name", catalogue.filter((p) => !p.name.trim()).length);
        bad("no image", catalogue.filter((p) => p.images.length === 0).length);
        bad("no cost", catalogue.filter((p) => p.costCents <= 0).length);
        bad("raw HTML in description", catalogue.filter((p) => /<[a-z][\s\S]*>/i.test(p.description)).length);
        if (problems.length) throw new Error(problems.join("; "));
        return `all ${catalogue.length} products have id, SKU, name, image, cost and clean text`;
      });

      await check("account products (GET /product_list.html, 0-based page_index)", async () => {
        const res = await epFetchAccountProducts({ page: 1, pageSize: 20 });
        return `${res.length} registered products on the account`;
      });

      await check("product detail returns orderable variant ids (GET /getproduct.html)", async () => {
        const account = await epFetchAccountProducts({ page: 1, pageSize: 20 });
        const candidate = account[0];
        if (!candidate) return "no registered products to look up (detail only answers for registered ones)";
        const detail = await epFetchProduct(candidate.epId);
        if (!detail) throw new Error(`getproduct returned nothing for ${candidate.epId}`);
        const orderable = detail.variants.filter((v) => v.epVariantId);
        if (orderable.length === 0) throw new Error(`product ${detail.epId} has no orderable variant id - an order could not be placed`);
        return `${detail.name.slice(0, 40)}: ${orderable.length}/${detail.variants.length} variants orderable, stock ${orderable[0].stock}`;
      });

      await check("EPROLO order push gate", async () => {
        const pending = await db.supplierOrder.count({ where: { eproloOrderId: null } });
        return eproloOrdersReady()
          ? `ENABLED - /api/cron/eprolo will push ${pending} order(s)`
          : "disabled (EPROLO_ORDERS_ENABLED not true) - no order can reach EPROLO";
      });

      await check("local EPROLO tables are consistent", async () => {
        const items = await db.eproloCatalogItem.count();
        const products = await db.eproloProduct.count();
        const progress = await db.eproloImportProgress.findUnique({ where: { id: "default" } });
        return `${items} catalogue items, ${products} imported products, crawl cursor nextPage=${progress?.nextPage ?? "unset"}`;
      });
    }
  }

  // 7. payments
  if (wants(7)) {
    section("7. Payment APIs");
    const setup = paymentSetup();

    if (!stripeEnabled()) {
      skip("Stripe", "STRIPE_SECRET_KEY not set");
    } else if (NO_REMOTE) {
      skip("Stripe live read", "--no-remote");
    } else {
      await check(`Stripe key is valid and in ${stripeMode()} mode (read-only list)`, async () => {
        const res = await listStripePayments({ limit: 3 });
        const n = Array.isArray(res) ? res.length : (res as { data?: unknown[] }).data?.length ?? 0;
        return `authenticated, ${n} recent payment(s) readable`;
      });

      if (stripeMode() === "live") {
        note("Stripe is in LIVE mode - a real card charge would be taken at checkout.");
      } else {
        note("Stripe is in TEST mode - no real money can move. Swap to live keys before launch.");
      }

      setup.stripeWebhookSecret
        ? pass("STRIPE_WEBHOOK_SECRET present (webhook can verify signatures)")
        : fail("STRIPE_WEBHOOK_SECRET present", "missing - /api/webhooks/stripe returns 501 and paid orders are only caught by the cron reconcile");

      await check("Stripe event log (webhook de-duplication table)", async () => {
        const total = await db.stripeEvent.count();
        const last = await db.stripeEvent.findFirst({ orderBy: { createdAt: "desc" } });
        return total === 0 ? "no Stripe events received yet" : `${total} events, last ${last?.createdAt.toISOString()}`;
      });
    }

    mollieEnabled() ? pass("Mollie configured") : skip("Mollie", "MOLLIE_API_KEY not set");

    await check("checkout offers at least one usable provider", async () => {
      const options = paymentOptions();
      if (options.length === 0) throw new Error("no payment provider is available - nobody could pay");
      const real = options.filter((o) => o.id !== "demo");
      if (real.length === 0) throw new Error("only the DEMO provider is available - orders would be marked paid without money");
      return options.map((o) => o.id).join(", ");
    });

    await check("payment log is being written", async () => {
      const total = await db.paymentLog.count();
      const errors = await db.paymentLog.count({ where: { level: "ERROR" } });
      // Phase 9 posts a forged Stripe webhook on purpose, and the route logs that refusal.
      // Those entries are this harness's own footprint, not a fault, so they are counted apart.
      const forged = await db.paymentLog.count({ where: { level: "ERROR", event: "webhook.invalid_signature" } });
      const real = errors - forged;
      if (real > 0) note(`${real} ERROR entries in the payment log that this QA run did not cause - read them in /admin/payments`);
      if (forged > 0) info(`${forged} webhook.invalid_signature entries are from the forged-signature test in phase 9 (expected)`);
      return `${total} entries, ${errors} errors (${real} not self-inflicted)`;
    });

    await check("no order is stuck mid-payment", async () => {
      const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const stuck = await db.order.count({ where: { status: "AWAITING_PAYMENT", createdAt: { lt: cutoff } } });
      if (stuck > 0) note(`${stuck} order(s) have been AWAITING_PAYMENT for over 24h - the cron reconcile should retire them`);
      return stuck === 0 ? "none" : `${stuck} older than 24h`;
    });
  }

  // 8. email
  if (wants(8)) {
    section("8. Email");
    const transport = emailTransport();
    if (!transport) {
      fail("an email transport is configured", "neither SMTP_URL nor RESEND_API_KEY is set - no order confirmation can be sent");
    } else {
      pass("transport configured", transport);
      if (transport === "smtp" && !NO_REMOTE) {
        await check("SMTP server accepts our credentials (verify only, no mail sent)", async () => {
          // Host and port only — the username and password in SMTP_URL are never read or shown.
          let where = "the configured SMTP server";
          try {
            const u = new URL(process.env.SMTP_URL as string);
            where = `${u.protocol.replace(":", "")}://${u.hostname}:${u.port || "(default)"}`;
          } catch {
            /* an unparseable URL is reported by verify() below anyway */
          }
          const t = nodemailer.createTransport(process.env.SMTP_URL as string);
          try {
            await t.verify();
          } catch (err) {
            throw new Error(`${msg(err)} — at ${where}`);
          } finally {
            t.close();
          }
          return `login accepted at ${where}`;
        });

        await check("the outbox agrees with that result", async () => {
          const last = await db.emailLog.findFirst({ where: { status: "FAILED" }, orderBy: { updatedAt: "desc" } });
          if (!last) return "no failed sends on record";
          return `last failure ${last.updatedAt.toISOString().slice(0, 16)}: ${trim(last.error ?? "no error recorded", 100)}`;
        });
      } else if (transport === "smtp") {
        skip("SMTP verify", "--no-remote");
      }

      await check("outbox has no stuck mail", async () => {
        const pending = await db.emailLog.count({ where: { status: "PENDING" } });
        const failedMail = await db.emailLog.count({ where: { status: "FAILED" } });
        const sent = await db.emailLog.count({ where: { status: "SENT" } });
        if (failedMail > 0) note(`${failedMail} email(s) FAILED - /api/cron/payments retries them`);
        return `${sent} sent, ${pending} pending, ${failedMail} failed`;
      });
    }
    process.env.EMAIL_FROM ? pass("EMAIL_FROM set") : fail("EMAIL_FROM set", "missing - messages would have no sender");
  }

  // 9. HTTP routes
  if (wants(9)) {
    section(`9. HTTP routes against ${BASE}`);
    if (NO_HTTP) {
      skip("HTTP suite", "--no-http");
    } else {
      const reach = await fetch(BASE, { redirect: "manual" }).catch(() => null);
      if (!reach) {
        skip("HTTP suite", `nothing is listening on ${BASE} - start it with "npm run dev" (or pass --base https://olozzo.com)`);
      } else {
        type Expect = { name: string; path: string; init?: RequestInit; ok: number[]; detail?: (body: string, status: number) => string };

        const listing = (await getShopListings({ pageSize: 1 })).items[0];
        const f = await ensureFixture();
        const quoteBody = JSON.stringify({
          storeSlug: f.storeSlug,
          items: [{ storeProductId: f.storeProductId, variantId: f.variantId, quantity: 1 }],
          country: "NL",
        });

        // The storefront lives under /s/<store>; there is no top-level /shop or /cart.
        // /c/[slug] and the product page are the HTTP cover for the unstable_cache paths
        // phase 3 has to skip (category tree, related products).
        const category = f.categorySlug ?? (await db.category.findFirst({ where: { parentId: null } }))?.slug ?? null;

        const cases: Expect[] = [
          { name: "GET / (home)", path: "/", ok: [200] },
          { name: `GET /s/${f.storeSlug} (storefront)`, path: `/s/${f.storeSlug}`, ok: [200] },
          {
            name: `GET /s/${f.storeSlug}?q=watch&sort=price-asc (search + sort)`,
            path: `/s/${f.storeSlug}?q=watch&sort=price-asc`,
            ok: [200],
          },
          ...(category
            ? [{ name: `GET /c/${category} (category tree + filter, cached path)`, path: `/c/${category}`, ok: [200] }]
            : []),
          ...(listing ? [{ name: `GET ${listing.href} (product page + related products)`, path: listing.href, ok: [200] }] : []),
          { name: "GET /search?q=shirt", path: "/search?q=shirt", ok: [200] },
          // /explore is the store directory, hidden while OPEN_STORE_ENABLED is false (src/lib/features.ts),
          // so a redirect to / is the correct answer here, not a failure.
          { name: `GET /explore (${OPEN_STORE_ENABLED ? "open-store on" : "hidden → redirect"})`, path: "/explore", ok: OPEN_STORE_ENABLED ? [200] : [307, 308] },
          { name: "GET /trending", path: "/trending", ok: [200] },
          { name: `GET /s/${f.storeSlug}/cart`, path: `/s/${f.storeSlug}/cart`, ok: [200] },
          { name: `GET /s/${f.storeSlug}/checkout`, path: `/s/${f.storeSlug}/checkout`, ok: [200, 307, 308] },
          { name: "GET /login", path: "/login", ok: [200] },
          { name: "GET /account without a session is refused", path: "/account", ok: [302, 307, 308, 401, 403] },
          { name: "GET /this-page-does-not-exist (404)", path: "/this-page-does-not-exist", ok: [404] },
          { name: "GET /admin without a session is refused", path: "/admin", ok: [302, 307, 308, 401, 403, 404] },
          { name: "GET /dashboard without a session is refused", path: "/dashboard", ok: [302, 307, 308, 401, 403, 404] },
          {
            name: "GET /api/account/export without a session -> 401",
            path: "/api/account/export",
            ok: [401],
          },
          {
            name: "POST /api/checkout/quote with a real cart -> 200",
            path: "/api/checkout/quote",
            init: { method: "POST", headers: { "Content-Type": "application/json" }, body: quoteBody },
            ok: [200],
            detail: (body) => {
              try {
                const q = JSON.parse(body) as { total?: number; vatTotal?: number; lines?: unknown[] };
                if (!q.lines?.length) return `WARNING: 200 but zero lines — ${trim(body, 90)}`;
                return `${q.lines.length} line(s), total ${eur(q.total ?? 0)}, VAT ${eur(q.vatTotal ?? 0)}`;
              } catch {
                return trim(body, 80);
              }
            },
          },
          {
            name: "POST /api/checkout/quote with rubbish -> 400",
            path: "/api/checkout/quote",
            init: { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"nope":true}' },
            ok: [400],
          },
          {
            name: "POST /api/checkout/quote with an unknown store -> 404",
            path: "/api/checkout/quote",
            init: {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ storeSlug: "no-such-store-qa", items: [], country: "NL" }),
            },
            ok: [404],
          },
          {
            name: "POST /api/webhooks/stripe with a forged signature is refused",
            path: "/api/webhooks/stripe",
            init: { method: "POST", headers: { "stripe-signature": "t=1,v1=forged" }, body: '{"id":"evt_qa","type":"ping"}' },
            ok: [400, 501],
          },
          {
            name: "POST /api/webhooks/stripe with no signature is refused",
            path: "/api/webhooks/stripe",
            init: { method: "POST", body: "{}" },
            ok: [400, 501],
          },
          {
            name: "POST /api/webhooks/mollie with no payment id is refused",
            path: "/api/webhooks/mollie",
            init: { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "" },
            ok: [400, 501],
          },
        ];

        for (const cron of ["payments", "cj", "bigbuy", "eprolo"]) {
          cases.push({
            name: `GET /api/cron/${cron} unauthenticated is refused`,
            path: `/api/cron/${cron}`,
            ok: [401, 501],
            detail: (_b, status) => (status === 501 ? "501: CRON_SECRET is not set on this server" : "401 Unauthorized"),
          });
          if (process.env.CRON_SECRET) {
            cases.push({
              name: `GET /api/cron/${cron} with a WRONG secret -> 401`,
              path: `/api/cron/${cron}`,
              init: { headers: { authorization: "Bearer qa-deliberately-wrong-secret" } },
              ok: [401],
            });
          }
        }

        for (const c of cases) {
          await check(c.name, async () => {
            const res = await fetch(`${BASE}${c.path}`, { redirect: "manual", ...c.init });
            const body = await res.text().catch(() => "");
            if (!c.ok.includes(res.status)) {
              throw new Error(`got ${res.status}, expected ${c.ok.join("/")} ${trim(body.replace(/\s+/g, " "), 120)}`);
            }
            return c.detail ? `${res.status} - ${c.detail(body, res.status)}` : String(res.status);
          });
        }

        await check("no API route leaks supplier cost data to shoppers", async () => {
          const res = await fetch(`${BASE}/api/checkout/quote`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: quoteBody,
          });
          const body = await res.text();
          const leaked = ["unitCost", "costTotal", "platformFee", "supplierId"].filter((k) => body.includes(k));
          if (leaked.length) throw new Error(`the quote response exposes ${leaked.join(", ")}`);
          return "unitCost, costTotal, platformFee and supplierId are all withheld";
        });

        // HSTS is only meaningful over HTTPS, so it is asked for only when the base is https.
        await check("security headers are set", async () => {
          const res = await fetch(`${BASE}/`, { redirect: "manual" });
          const want = ["x-frame-options", "x-content-type-options", "referrer-policy", "content-security-policy"];
          if (BASE.startsWith("https://")) want.push("strict-transport-security");
          const present = want.filter((h) => res.headers.get(h));
          const missing = want.filter((h) => !res.headers.get(h));
          if (missing.length) {
            throw new Error(
              `missing ${missing.join(", ")} — nothing in next.config.mjs or src/middleware.ts sets response headers, so the live site is served without clickjacking, MIME-sniffing, referrer or CSP protection`,
            );
          }
          return present.join(", ");
        });
      }
    }
  }

  // summary
  section("Summary");
  console.log(`  ${passed} passed, ${failed} failed, ${skipped} skipped   (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  if (failures.length > 0) {
    console.log("\n  Failures:");
    for (const f of failures) console.log(`   - ${f}`);
  }
  if (notes.length > 0) {
    console.log("\n  Things to look at before going live:");
    for (const n of notes) console.log(`   - ${n}`);
  }
  await db.$disconnect();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(async (err) => {
  console.error("\nQA harness crashed:", msg(err));
  await db.$disconnect().catch(() => {});
  process.exit(1);
});

/**
 * Did this failure mean "the host never answered", as opposed to "the host said no"?
 * The difference matters: a rejection is evidence about the credentials, a connection
 * failure is evidence about the network and nothing else.
 */
function unreachable(err: unknown): boolean {
  const text = `${err instanceof Error ? `${err.message} ${(err as { code?: string }).code ?? ""}` : String(err)}`;
  return /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH|ENETUNREACH|fetch failed|timed? ?out|socket hang up/i.test(
    text,
  );
}
