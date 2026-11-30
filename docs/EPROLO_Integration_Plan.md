# EPROLO × Olozzo — Integration Planning Document

**Status:** **Built and implemented end to end.** All modules, admin UI, cron, schema and the EPROLO wire format are written and tested (152 tests, typecheck and production build clean). The integration ships **switched off**: `EPROLO_CONTRACT_READY` gates the product calls and `EPROLO_ORDERS_ENABLED` gates order push (§3.5). Not yet exercised against EPROLO's sandbox — see §3.6 for the handful of fields that need a live call to confirm.
**Date:** 2026-11-27
**Audience:** Olozzo developer + project manager.
**Blocked on:** nothing. The API document has been read in full (§3.3). The schema is applied to the local dev database; **production has not been pushed**. No packages were installed — the integration uses `fetch` and `node:crypto` only.

> **Confidence legend:** ✅ *Confirmed* from the Olozzo codebase or an official EPROLO page · ⚠️ *Needs confirmation* from EPROLO's API document · ❓ *Assumption* to validate.

---

## 1. Project Overview

Olozzo will add EPROLO as a **third product supplier and fulfilment partner**, alongside the existing CJdropshipping and BigBuy integrations. Admins browse EPROLO's catalogue in the Olozzo admin panel, import selected products with a configurable markup, and publish them to the shop. Customers buy and pay through the **existing, unchanged Stripe/Mollie checkout**. After payment, Olozzo forwards the EPROLO slice of the order to EPROLO via API, EPROLO ships it, and tracking flows back into the customer's order page.

**Key architectural insight (unchanged from CJ/BigBuy):** Olozzo's data model already describes this flow. `markOrderPaid()` creates **one `SupplierOrder` per supplier** on payment ([src/lib/orders.ts:54](../src/lib/orders.ts#L54)). ✅

➡️ **EPROLO is modelled as one "virtual supplier."** EPROLO products become `Product` rows owned by that supplier; the `SupplierOrder` belonging to the EPROLO supplier is the single hook point for EPROLO's order API. **This is an adapter, not a rebuild.**

---

## 2. Existing Architecture Analysis (Phase 1) — complete ✅

| # | Area | What exists today | Reuse / Add |
|---|------|-------------------|-------------|
| 1 | Frontend | Next.js 15 App Router, React 19, Tailwind 3, server components + server actions | **Reuse.** Add admin screens only. |
| 2 | Backend | Server actions + route handlers; `src/lib/*` service layer; `server-only` guards | **Reuse.** Add `src/lib/eprolo/`. |
| 3 | Database | Prisma 6.19 on PostgreSQL; `cuid()` ids; money as **integer EUR cents** | **Add additive tables** (§5). |
| 4 | Product model | `Product` (supplier catalogue) → `ProductVariant` → `StoreProduct` (published to a store); `Category` 2-level tree; images as a JSON-string array | **Reuse as-is**; map via join tables. |
| 5 | Inventory | `ProductVariant.stock` / `.costPrice`; stock **held** during an open payment, decremented in `markOrderPaid()` with an oversell guard | **Reuse.** Sync writes `stock`/`costPrice` only. |
| 6 | Pricing | `Store.markupPercent` + `priceEnding99`; [src/lib/pricing.ts](../src/lib/pricing.ts) `retailFromCost()` / `variantRetailPrice()` | **Reuse the math directly.** |
| 7 | Cart & checkout | `src/app/s/[slug]/cart` + `checkout`, `/api/checkout`, [src/lib/checkout.ts](../src/lib/checkout.ts) | **Reuse unchanged — do not touch.** |
| 8 | Orders | `Order` → `OrderItem` → `SupplierOrder`; full lifecycle, refunds, returns in [src/lib/orders.ts](../src/lib/orders.ts) | **Reuse.** EPROLO hooks into `SupplierOrder`. |
| 9 | Payments | Stripe + Mollie, webhooks, `StripeEvent` / `PaymentLog`, reconcile cron | **Do not touch.** EPROLO is strictly post-payment. |
| 10 | Email | `EmailLog` outbox with a unique `key` (send-once), retried by `/api/cron/payments`; `notifyParcelShipped()` | **Reuse** for the shipping email. |
| 11 | RBAC | `ADMIN/MERCHANT/SUPPLIER/CUSTOMER` in [src/lib/rbac.ts](../src/lib/rbac.ts); `requirePermission()` | **Reuse**; add `eprolo:manage`. |
| 12 | Background jobs | Route handlers under `/api/cron/*`, guarded by `CRON_SECRET` with `timingSafeEqual` | **Reuse the pattern.** Add `/api/cron/eprolo`. |
| 13 | Audit | `AuditLog` via `audit()`; per-integration sync logs (`CjSyncLog`, `BigBuySyncLog`) | **Reuse**; add `EproloSyncLog`. |
| 14 | House store | All shop products are published to the `olozzo` store (`HOUSE_STORE_SLUG`) so there is one cart | **Reuse.** Import publishes there. |

**Reuse (no rebuild):** storefront, cart, checkout, Stripe/Mollie, order lifecycle, email outbox, pricing engine, category tree, audit log, cron auth, RBAC, oversell guard.
**New:** EPROLO API adapter, EPROLO catalogue browser + importer in admin, EPROLO↔Olozzo mapping tables, EPROLO order-push + tracking-sync jobs.

### Proven precedent

The same job has been done twice in this repo. Both follow an identical shape, which this plan mirrors:

| Concern | CJdropshipping | BigBuy | EPROLO (planned) |
|---|---|---|---|
| Adapter | [src/lib/cj/](../src/lib/cj/) | [src/lib/bigbuy/](../src/lib/bigbuy/) | `src/lib/eprolo/` |
| Auth | email + API key → access/refresh token, cached in `CjAccount` | static Bearer key in env | ⚠️ unknown |
| Catalogue | live search (`listV2`) | no search → local snapshot table | ⚠️ unknown (§6) |
| Admin | `/admin/cj` + `/browse` | `/admin/bigbuy` + `/browse` | `/admin/eprolo` + `/browse` |
| Cron | `/api/cron/cj` | `/api/cron/bigbuy` | `/api/cron/eprolo` |
| Order link | `SupplierOrder.cjOrderId` | `SupplierOrder.bigBuyOrderId` | `SupplierOrder.eproloOrderId` |
| Supplier funding | wallet — **not** automated | prepaid balance — **not** automated | ⚠️ unknown, **not** to be automated without confirmation |

---

## 3. EPROLO API — research and implementation (Phase 2) — **DONE** ✅

> **Update, 2026-11-27 — see §3.1.** The account-gated API document has been reached. Its **Encryption** page confirms the API domain and the authentication scheme, which are now implemented in [client.ts](../src/lib/eprolo/client.ts). The **endpoint** sections (Product, Order, webhook, sub-customer) have not been transcribed yet, so [api.ts](../src/lib/eprolo/api.ts) is still unimplemented and the integration is still inert. The research record below is kept as written — it describes what is **public**, and that has not changed.

**Finding: EPROLO publishes no public API documentation.** Verified 2026-11-27 against their own API page, <https://eprolo.com/eprolo-api/>.

That page's entire technical content is an access procedure, quoted verbatim:

1. *"Registering EPROLO is simple."* — sign up at <https://eprolo.com/app/register.html> (email only).
2. *"Go to My Dashboard and contact your Account Support Rep via the message box. You can send your API request to him/her directly."*
3. *"Check the message box by clicking the avatar in the lower right corner. Your support agent will send the API document to you."*

What does **not** exist publicly, each checked:

| Needed for | Public availability |
|---|---|
| Base URL / endpoint list | ❌ none |
| Authentication scheme (key, token, OAuth, signing) | ❌ none |
| Product list / search / detail endpoints | ❌ none |
| Variant & SKU structure | ❌ none |
| Inventory & price endpoints | ❌ none |
| Order create / submit | ❌ none |
| Order payment model | ❌ none |
| Shipping methods & costs | ❌ none |
| Tracking & order status | ❌ none |
| Webhooks / callbacks | ❌ none |
| Rate limits | ❌ none |
| Sandbox / test environment | ❌ none |
| SDK, code samples, changelog | ❌ none |

Also checked and ruled out as sources: no developer portal; no OpenAPI/Postman/Apidog collection; no public GitHub client. The public **WooCommerce plugin is not a source** — it runs the opposite direction (EPROLO calls *your* store's WooCommerce REST API with a key you generate), so it contains no EPROLO-side endpoints.

### Consequence for this project

The implementation rules for this project forbid inventing endpoints, parameters, auth methods or capabilities (brief §2, §13.9) and forbid placeholder implementations (§13.14). Both are correct here: guessing EPROLO's auth scheme or order payload is exactly the "fundamental order-processing rework" this project is meant to avoid.

**Therefore brief §§3–7 (auth/config, product import, inventory sync, order integration, shipping/tracking) cannot be implemented until EPROLO's API document is in hand.** Everything else in this plan is specified and ready.

➡️ **Action required:** request the document. The exact message and the capability questionnaire to send are in [EPROLO_API_Access_Request.md](EPROLO_API_Access_Request.md).

### 3.1 Confirmed from the API document — Encryption ✅

Source: the **Encryption** page of EPROLO's account-gated API document (2026-11-27).

| Item | Value |
|---|---|
| API domain | `https://openapi.eprolo.com` ✅ |
| Test domain | `https://opentest.eprolo.com` (sandbox apiKey/apiSecret are printed in the document) ✅ |
| Credential | `apiKey` sent as a **request header** ✅ |
| Signature | `sign = MD5(apiKey + timestamp + apiSecret)` — 32 hex characters, case-insensitive ✅ |
| Timestamp | epoch **milliseconds**, 13 digits, **GMT+00**, valid for **1 day** ✅ |
| Where sign/timestamp go | query parameters, per EPROLO's own GET example ✅ |
| Content type | `application/json` ✅ |
| Token exchange | none — the signature is computed per request, so there is nothing to cache ✅ |

**Implemented in Olozzo:**

- [src/lib/eprolo/sign.ts](../src/lib/eprolo/sign.ts) — `eproloSign()` and `eproloTimestamp()`, pure and unit-tested ([sign.test.ts](../src/lib/eprolo/sign.test.ts)).
- [src/lib/eprolo/client.ts](../src/lib/eprolo/client.ts) — signs **every** request, sends the `apiKey` header, and defaults `EPROLO_API_BASE` to the live domain.
- Env: `EPROLO_API_SECRET` added; `EPROLO_AUTH_HEADER` / `EPROLO_AUTH_PREFIX` removed — the scheme is no longer a guess, so it is no longer configurable.

**Still needed before `EPROLO_CONTRACT_READY=true`:** response shapes for the endpoints in §3.2, and whether order funding can be triggered over the API (question 12 of the access request).

### 3.2 Confirmed from the API document — endpoint inventory 🟡

Source: the **Product**, **Order** and **Error Code** pages of the document, hosted on ShowDoc (2026-11-27). Paths are written as `xx.com/<path>` in the document; `xx.com` stands for the API domain in §3.1.

**Error envelope** ✅ — every response carries a code:

| Code | Meaning |
|---|---|
| `0` | Succeed |
| `-1` | Fail |
| `-10000` | Add / Edit failed |

⚠️ The *field name* carrying this code, and the envelope around `data`, are not yet transcribed. `client.ts` currently treats only HTTP status as failure, so a `200 OK` carrying `-1` would slip through — see §3.3.

**Product section:**

| Document page | Path | Method | Use in Olozzo |
|---|---|---|---|
| Product Category | ⚠️ not transcribed | ⚠️ | category filter in Browse |
| Product Category Level 2 | ⚠️ | ⚠️ | second-level category filter |
| Get Product List | `/product_list.html` | GET ✅ | **NOT the catalogue** — see below |
| Get All Products on EPROLO | ⚠️ | ⚠️ | **the real catalogue browse** → `epFetchCatalogPage()` |
| Get Product Detail | ⚠️ | ⚠️ | → `epFetchProduct()` |
| Add Product | `/add_product.html` ✅ | ⚠️ | **required at import time** — see below |
| Shipping Rate Inquiry API | ⚠️ | ⚠️ | not used; Olozzo's checkout is unchanged |
| Import AliExpress products | ⚠️ | ⚠️ | out of scope |
| Import Products from platform | ⚠️ | ⚠️ | out of scope |

`Get Product List` parameters ✅: `page_index` (int, default 0 — **zero-based**), `page_size` (int, default 20, max 200), `wareTypeId` (string, catalog id), `begin_time` / `end_time` (created-at range), `begin_update_time` / `end_update_time` (updated-at range). All optional.

> ### ⚠️ Design impact: `add_product.html` is a prerequisite
>
> The document states: *"You must use the 'add_product.html' interface to add EPROLO products to your account, and then call the 'product_list.html' interface, and the data will be returned."*
>
> So EPROLO has **two** product scopes: their **whole catalogue** (browse), and **your account's products** (`product_list.html`), and a product only moves from the first to the second via `add_product.html`.
>
> **Consequence for Olozzo's importer:** importing a product must call `add_product.html` on EPROLO *before* the product can be ordered. Today [products.ts](../src/lib/eprolo/products.ts) only writes Olozzo rows. This adds a sixth API call to [api.ts](../src/lib/eprolo/api.ts) — `epAddProduct()` — and makes import a two-sided operation that must be idempotent (re-importing must not duplicate on EPROLO's side).
>
> This matches CJ's model and is an adapter change, not a rebuild. **Decision needed** before implementing.

**Order section:**

| Document page | Path | Method | Use in Olozzo |
|---|---|---|---|
| Get Order List | `/order_list.html` ✅ | GET ✅ | → `epFetchOrderStatus()` |
| New Order | ⚠️ | ⚠️ | → `epSubmitOrder()` — **the critical one** |
| New Order Subitem of Origin… | ⚠️ | ⚠️ | ⚠️ unclear; may matter for multi-item orders |
| Cancel Order | ⚠️ | ⚠️ | not used initially |
| Edit Order Note / Address | ⚠️ | ⚠️ | not used initially |
| Delete / Edit Order Subitem | ⚠️ | ⚠️ | not used initially |
| Block Order | ⚠️ | ⚠️ | not used |
| Get the Order Price API | ⚠️ | ⚠️ | possibly needed to fund an order — see Q12 |
| product inventory data | ⚠️ | ⚠️ | possible alternative stock source |

`Get Order List` parameters ✅: `status` (int, **required** — `0` all, `1` unpaid, `2` paid, `3` refunded, `4` sourcing, `6` shipped, `7` partially delivered, `8` cancelled), `eOrderCodes` (comma-separated EPROLO order ids), `order_id` (customer order id), `order_number`, `shop_open_id` (subuser id), `page`, `page_size` (default 20, max 200).

> **Note the status gap:** the document lists 0,1,2,3,4,6,7,8 — **`5` is absent**, and `7` ("partially delivered") is listed *after* `8`. Treat the status map as untrusted: match the codes we know and pass anything else through as unknown rather than assuming a meaning.
>
> `eOrderCodes` and `order_id` give us two ways to look an order up — `order_id` ("order ID (customer)") is likely where `SupplierOrder.id` should be sent on New Order, which would give the server-side duplicate guard the order-push contract asks for. ⚠️ Confirm on the New Order page.

**Also present, not yet reviewed:** a **webhook** section (if it carries shipment events it could replace tracking polling in the cron) and a **sub-customer** section (not needed — Olozzo is a single account).

### 3.3 Implemented — the full wire format ✅

The complete API document was read on 2026-11-27 (ShowDoc; the `.md` export of each page is public, and `llms.txt` indexes all 31 pages). [api.ts](../src/lib/eprolo/api.ts) is implemented.

| Call | Endpoint | Method |
|---|---|---|
| `epPing()` | `/product_list.html?page_index=0&page_size=1` | GET |
| `epFetchCatalogPage()` | `/eprolo_product_list.html` | GET |
| `epFetchAccountProducts()` | `/product_list.html` | GET |
| `epFetchProduct()` | `/getproduct.html` | GET |
| `epAddProduct()` | `/add_product.html` | POST |
| `epSubmitOrder()` | `/add_order.html` | POST |
| `epFetchOrderStatus()` | `/order_list.html` | GET |

Parsing lives in [parse.ts](../src/lib/eprolo/parse.ts) — pure, with 51 tests across [parse.test.ts](../src/lib/eprolo/parse.test.ts) and [parse-orders.test.ts](../src/lib/eprolo/parse-orders.test.ts) written against EPROLO's own Return Examples.

#### Traps in this API, each a silent bug if missed

1. **HTTP 200 on failure.** The outcome is in `{ code, msg, data }`, with `code` as a *string*. Without the envelope check a failure reads as an empty result. Handled in [client.ts](../src/lib/eprolo/client.ts).
2. **The two product endpoints page differently.** `/eprolo_product_list.html` takes `page`, **1-based**; `/product_list.html` takes `page_index`, **0-based**.
3. **Catalogue variant ids are not orderable.** New Order: *"variantsid must be obtained from Get Product Detail instead of Get All Products on EPROLO"*, and Get Product Detail answers only for products already on the account. See §3.4.
4. **`orderid` vs `order_id`.** `orderid` is EPROLO's; `order_id` is the one we sent. Confusing them breaks every tracking lookup.
5. **Order status 5 does not exist** in the documented map (0,1,2,3,4,6,7,8). Unknown codes become `STATUS_<n>` rather than being guessed at, so nothing unknown can be read as "shipped".
6. **Envelope shape differs by endpoint.** Product endpoints put the array straight in `data`; Get Order List wraps it as `data: { total, list: [...] }`; New Order returns a single object.
7. **No paging metadata.** No total, no has-more flag. Paging stops on the first empty/short page, capped by catalog.ts.
8. Products have **no product-level SKU** (take the first variant's); `cost` is documented `string` but sent as a number; categories are comma-wrapped **id** lists, not names.

#### Documented but deliberately not used

Product Category / Level 2 (ids are stored unresolved), Shipping Rate Inquiry (checkout is unchanged), the four webhook endpoints (tracking is polled by the cron instead), sub-customers, and the order-editing endpoints (Cancel, Edit Note/Address, Block, subitem edits).

### 3.4 Import is a two-sided operation ⚠️

EPROLO separates **its catalogue** from **your account's products**, and only the latter can be ordered. Importing therefore writes to both sides, in [products.ts](../src/lib/eprolo/products.ts):

1. Create the Olozzo `Product`, variants and `StoreProduct` (one transaction).
2. `POST /add_product.html` with `{"ids": ["<eprolo product id>"]}` — add it to the EPROLO account.
3. `GET /getproduct.html` — read back the **orderable** `variantsid` values.
4. Rewrite the `EproloVariant` mappings, matching by SKU.

Steps 2–4 run **outside** the transaction: holding one open across two network calls would pin a database connection for seconds.

> ### ⚠️ Two endpoints, opposite directions — do not confuse them
>
> | Endpoint | Sidebar title | Direction |
> |---|---|---|
> | `POST /add_product.html` | "Import Products from platform to Store API" | EPROLO's catalogue → **your account**. ✅ This is what Olozzo uses. |
> | `POST /insert_product.html` | "Add Product" | **your** store's products → EPROLO, for sourcing. Not used. |
>
> The sidebar naming invites exactly the wrong choice: the page called "Add Product" is *not* the one that adds EPROLO products to your account. Get Product List names `add_product.html` explicitly.

**Variant matching.** Olozzo variant SKUs are EPROLO's own `epSku` values ([map.ts](../src/lib/eprolo/map.ts) `variantRows()`), so matching is exact. The one exception is a catalogue entry that arrives with an empty `variantlist`: the import then creates a synthetic "Default" row keyed on the product id, and no SKU can match. Where both sides have exactly one variant that pairing is unambiguous and is mapped positionally — deliberately limited to the 1:1 case, since a wrong guess with several variants would ship the customer the wrong item.

> **Fail closed.** If registration or read-back fails, the product is **deactivated** in both `Product` and `StoreProduct` and `EproloProduct.syncStatus` becomes `UNREGISTERED`. A product that cannot be fulfilled must never sit in the shop looking buyable. The import reports the failure instead of claiming success.

### 3.5 Two switches, not one 🔒

| Flag | Covers | Default |
|---|---|---|
| `EPROLO_CONTRACT_READY` | catalogue, import, stock/cost sync | `false` |
| `EPROLO_ORDERS_ENABLED` | order push + tracking sync | `false` |

Order push is the one **irreversible** thing here — it tells a supplier to ship goods — so it has its own switch and stays off even when the product calls are on. `eproloOrdersReady()` requires both.

**Unchanged policy:** Olozzo never funds an EPROLO order. EPROLO creates orders with status `1` (unpaid); fulfilments are stamped `UNPAID_PENDING_BALANCE` for a human, matching the CJ wallet and BigBuy balance stance.

### 3.6 Verified against the sandbox — 2026-11-27 ✅

Run with [scripts/eprolo-qa.ts](../scripts/eprolo-qa.ts):

```
node --conditions=react-server --import tsx --env-file=.env scripts/eprolo-qa.ts
```

**20 read-only checks pass.** Confirmed live, not merely from the document:

| Check | Result |
|---|---|
| Signature is actually enforced | a wrong apiSecret gets `sign error` |
| Catalogue paging is 1-based | page 2 had **0 overlap** with page 1 |
| Parse quality on 20 real products | no missing id, SKU, name, image or cost; no raw HTML left in descriptions |
| Multi-variant handling | 16/20 products have several variants, up to 36 |
| Stock sentinels | 8/20 products return EPROLO's unlimited sentinel; the cap holds |
| Detail for an UNREGISTERED catalogue product | `No data` — registration really is a prerequisite |
| Unknown order id | returns null, no crash |

#### Three things the live API contradicted

1. **`/getproduct.html` returns `data` as a single OBJECT**, not the array its own Return Example shows. `parseProducts()` accepted arrays only, so detail silently returned nothing — that would have broken every import and the whole stock/cost sync **without raising an error**. Fixed; both shapes are accepted.
2. **`product_id` is ignored.** The document marks it required on `/getproduct.html`; in practice only `id` selects a product, and `product_id` alone returns `No data`. It is still sent when known.
3. **Variant stock can be a sentinel** — real data returns `inventory_quantity: 999999806` for unlimited stock. Capped at `EPROLO_MAX_STOCK` (9,999). The cap can only ever understate stock, so the oversell guard stays honest.

#### Still unverified — and why

| Path | Status |
|---|---|
| `POST /add_product.html` | **Blocked by quota.** The sandbox account returns *"The number of imported products has exceeded the maximum number of imported products:500"* — an **undocumented 500-product cap per account**. The request passes signature, shape and parameter validation and reaches EPROLO's business rules, so the payload is sound, but a successful add has not been observed. Free slots on the account and re-run with `--write-product`. |
| `POST /add_order.html` | Not exercised — it writes a real order to the account. `tax_cost` (required in the table, absent from EPROLO's own example) and the province-from-city fallback stay unconfirmed until the first order. |
| `logistics[]` tracking | No shipped order exists to read, so this is covered only by unit tests against the documented example. |

**Everything downstream of those three is verified**: auth, catalogue, paging, parsing, account listing, product detail, error handling and the switches.

> **Operational note:** the 500-product cap bounds how many products Olozzo can list from one EPROLO account. Import fails closed when the cap is hit — the product is deactivated rather than left unfulfillable — so it degrades safely, but it should be watched.

## 4. Approaches considered

| Approach | What it means | Verdict |
|---|---|---|
| **A. Generic multi-supplier abstraction** — refactor CJ + BigBuy + EPROLO behind one `SupplierAdapter` interface | Cleanest in theory; one sync/push engine for all three | **Rejected.** Requires rewriting two working, shipped integrations (brief §13.11/§13.12), and the three APIs differ so much (token vs key, live search vs snapshot, USD vs EUR) that the interface would be mostly escape hatches. Revisit only if a fourth supplier arrives. |
| **B. Mirror the BigBuy/CJ adapter shape** — a self-contained `src/lib/eprolo/` plus its own tables, nothing shared changed | Slight code duplication across the three adapters, but each is independently debuggable and a bug in one cannot break the others | **Chosen.** It is the proven pattern in this repo, it is purely additive, and the duplication is the deliberate price of isolation. |
| **C. Build scaffolding now, guess the API, correct later** | Fastest apparent start | **Rejected** — forbidden by brief §2/§13.9, and the schema shape itself depends on unknowns (§5). |
| **D. Skip EPROLO** | Rely on CJ + BigBuy | **Not chosen**, but noted: EPROLO's value over the two existing suppliers is worth confirming, since it is the only one of the three with no public API contract. |

**Chosen: B**, gated on the API document. Decided 2026-11-27.

---

## 5. Database Changes (Phase 3) — specified, additive, reversible

All new tables; the only change to an existing table is **nullable** columns on `SupplierOrder`, exactly as CJ and BigBuy already do. No existing column changes type, no data is migrated, no customer or order data is touched. ✅

```prisma
// ─────────────────────────────────────────────────────────────────────────────
// EPROLO integration (see src/lib/eprolo/). EPROLO is a third "virtual supplier",
// exactly like CJ and BigBuy. Everything here is additive.
// ─────────────────────────────────────────────────────────────────────────────

// The single EPROLO connection (one row, id = "default"). Secrets stay in env;
// only cached tokens (if the auth scheme needs them) and status live here.
model EproloAccount {
  id           String    @id @default("default")
  accessToken  String?   // only if EPROLO issues tokens; drop if it is a static key
  tokenExpires DateTime?
  status       String    @default("DISCONNECTED") // CONNECTED | ERROR | DISCONNECTED
  lastError    String?
  lastCheckAt  DateTime?
  updatedAt    DateTime  @default(now()) @updatedAt
}

// Maps one imported Olozzo Product to its EPROLO source product.
// @unique on both sides prevents importing the same EPROLO product twice.
model EproloProduct {
  id           String    @id @default(cuid())
  productId    String    @unique // -> Product.id (not a relation: keeps Product untouched)
  epId         String    @unique // EPROLO product id
  epSku        String    @unique // EPROLO product SKU
  lastSyncedAt DateTime?
  syncStatus   String    @default("OK") // OK | STOCK_OUT | REMOVED | ERROR
  raw          Json?     // last EPROLO detail payload, for debugging
  createdAt    DateTime  @default(now())
  updatedAt    DateTime  @updatedAt

  @@index([syncStatus])
}

// Maps one Olozzo ProductVariant to its EPROLO variant (stock sync + order line items).
model EproloVariant {
  id          String @id @default(cuid())
  variantId   String @unique // -> ProductVariant.id
  epVariantId String // EPROLO variant id
  epSku       String // EPROLO variant SKU — sent as the order line reference

  @@index([epSku])
}

// Audit of every EPROLO API operation (mirrors CjSyncLog / BigBuySyncLog / PaymentLog).
model EproloSyncLog {
  id        String   @id @default(cuid())
  kind      String // auth | catalog-sync | import | order-push | track-sync
  refId     String? // productId / supplierOrderId / eprolo order id
  level     String // INFO | WARN | ERROR
  message   String
  data      Json?
  createdAt DateTime @default(now())

  @@index([kind, createdAt])
  @@index([level, createdAt])
}
```

Added to the existing `SupplierOrder` model (all nullable — manual, CJ and BigBuy fulfilments unaffected):

```prisma
  eproloOrderId       String? @unique // EPROLO order id; the unique index is the duplicate-push guard
  eproloOrderStatus   String? // EPROLO's raw order status
  eproloPaymentStatus String? // whether the EPROLO order has been funded
```

⚠️ **One table may be needed and cannot yet be decided:** `EproloCatalogItem`, a local catalogue snapshot. Required **only if** EPROLO has no live keyword-search endpoint (the situation that forced `BigBuyCatalogItem`). If EPROLO supports live search like CJ's `listV2`, the admin browser queries the API directly and no snapshot table exists. **This is the single schema decision that depends on the API document** — question 4 in the request.

**Migration:** `npx prisma db push` (the repo's convention — it has no migrations directory). `--accept-data-loss` will be required only because unique indexes are added on new, always-empty columns; no data is dropped.
**Rollback:** drop the four new tables and the three `SupplierOrder` columns. Because every added column is nullable and every added table is new, reverting the schema cannot affect existing products, orders or customers. Deactivate imported EPROLO products first (`Product.active = false`) so the shop stops selling them.

---

## 6. Architecture & Files (Phase 4)

### New files

| File | Responsibility |
|---|---|
| `src/lib/eprolo/client.ts` | Base URL, auth, request throttle, timeout, `EproloError`, `epGet`/`epPost`, `eproloTestConnection()`, `eproloStatus()` |
| `src/lib/eprolo/log.ts` | `logEprolo(kind, level, message, { refId, data })` — never throws |
| `src/lib/eprolo/catalog.ts` | Catalogue browse/search and, if needed, snapshot sync |
| `src/lib/eprolo/products.ts` | `ensureEproloSupplier()`, `importEproloProduct()` — dedupe, variants, images, pricing |
| `src/lib/eprolo/fx.ts` | ⚠️ Only if EPROLO quotes USD — copy of [src/lib/cj/fx.ts](../src/lib/cj/fx.ts) with `EPROLO_USD_TO_EUR` / `EPROLO_FX_BUFFER` |
| `src/lib/eprolo/orders.ts` | `pushPendingEproloOrders()`, `syncEproloTracking()`, `eproloSupplierId()` |
| `src/lib/eprolo/shipping.ts` | ⚠️ Shipping-method/cost lookup if EPROLO exposes one |
| `src/lib/eprolo/sync.ts` | `syncEproloCatalog()` — refresh cost + stock for imported products |
| `src/app/admin/eprolo/page.tsx` | Connection status, manual sync, imported products, recent activity |
| `src/app/admin/eprolo/actions.ts` | Server actions, each behind `requirePermission("eprolo:manage")` + `audit()` |
| `src/app/admin/eprolo/browse/page.tsx` | Browse/search/paginate, per-product import with markup override |
| `src/app/api/cron/eprolo/route.ts` | `CRON_SECRET`-guarded: push orders → sync tracking → sync catalogue |

### Modified files (minimal, additive)

| File | Change |
|---|---|
| [prisma/schema.prisma](../prisma/schema.prisma) | §5 |
| [src/lib/rbac.ts](../src/lib/rbac.ts) | add `"eprolo:manage"` to `PERMISSIONS` (ADMIN gets it via `ALL`) |
| [src/app/admin/layout.tsx](../src/app/admin/layout.tsx) | one `NAV` entry for `/admin/eprolo` |
| [.env.example](../.env.example) | documented EPROLO block |
| [docs/README.md](README.md) | index the new documents |

Nothing else is touched. Checkout, payments, order lifecycle, email and the storefront are not modified. ✅

### Key design decisions (proposed, for review)

1. **Virtual supplier identity** — `eprolo@olozzo.internal`, role `SUPPLIER`, status `APPROVED`, random password hash (API-only, cannot be logged into), `country` ⚠️ depends on EPROLO's shipping-from warehouses (CJ uses `CN`).
2. **Supplier cost never reaches the customer.** Cost lives on `Product.costPrice` / `ProductVariant.costPrice`; retail comes from `retailFromCost()`. No admin-only field is ever selected into a storefront query — the existing `src/lib/catalog.ts` projections already enforce this. Brief §5/§12. ✅
3. **Sync is conservative.** Catalogue sync refreshes **cost and stock only** and deactivates delisted products; it **never rewrites retail price**, because merchants own retail. Same policy as CJ and BigBuy. This is the "clearly defined rule" brief §4 asks for.
4. **Order push is post-payment only.** Nothing is pushed until `markOrderPaid()` has created the `SupplierOrder`; the cron picks up `supplierId = <eprolo>, eproloOrderId = null`. There is no code path from checkout to EPROLO. Brief §6. ✅
5. **Idempotency, three layers** — (a) `eproloOrderId @unique`; (b) the push claims the row with a conditional `updateMany({ where: { id, eproloOrderId: null } })`, so a concurrent cron cannot double-stamp; (c) `SupplierOrder.id` is sent as EPROLO's own client-reference field if it has one (⚠️ question 11), giving server-side dedupe too. Mirrors [src/lib/bigbuy/orders.ts](../src/lib/bigbuy/orders.ts).
6. **Supplier payment is never automated** without written confirmation of the mechanism. On a successful create, the fulfilment is stamped `eproloPaymentStatus = "UNPAID_PENDING_BALANCE"` and surfaced in admin for a human to fund — the same stance as CJ's wallet and BigBuy's prepaid balance. Brief §6. ⚠️ question 12.
7. **Failure handling** — a failed push logs `ERROR` to `EproloSyncLog`, leaves `eproloOrderId` null, and is retried by the next cron run; it never marks the order shipped and never throws into the storefront. Partial failures are per-`SupplierOrder`, so a failed EPROLO slice cannot affect the CJ, BigBuy or manual slices of the same order. Brief §6/§10. ✅
8. **Mixed carts need no new code** — `markOrderPaid()` already splits by supplier. A cart with an EPROLO item, a BigBuy item and a manual-supplier item produces three independent fulfilments today. ✅
9. **Rate limiting** — the serialised min-gap throttle from [src/lib/bigbuy/client.ts](../src/lib/bigbuy/client.ts) (`EPROLO_MIN_GAP_MS`), plus explicit HTTP 429 surfacing and `Retry-After`. ⚠️ Tune once real limits are known (question 17).
10. **Secrets** — server-only via `import "server-only"`; credentials read from `process.env` inside the request function, never module scope, never sent to the browser, never written to `EproloSyncLog` (log `data` carries selected response fields only). Brief §3/§12. ✅

---

## 7. Workflows

**Product import:** admin browses (live search ⚠️ or snapshot) → clicks Import → `importEproloProduct()` checks `EproloProduct` for a duplicate → `ensureEproloSupplier()` → inside one `$transaction`: create `Product` + `ProductVariant[]`, create `EproloProduct` + `EproloVariant[]` maps, create `StoreProduct` in the house store with a store-unique slug → log `import`. Retail = `retailFromCost(cost, store.markupPercent, store.priceEnding99)`, overridable per import.

**Inventory & price sync:** `/api/cron/eprolo` → `syncEproloCatalog(limit)` takes the oldest-synced imported products → refreshes `costPrice` and per-variant `stock` → delisted/inactive products get `syncStatus = REMOVED`, `Product.active = false`, `StoreProduct.active = false` so they leave the shop → stamps `lastSyncedAt` and `OK | STOCK_OUT | ERROR`. Webhooks replace polling **only if** EPROLO supports them with a verifiable signature (question 16); polling is the safe default either way.

**Order fulfilment:** customer pays → Stripe webhook → `markOrderPaid()` → one `SupplierOrder` per supplier → cron `pushPendingEproloOrders()` maps each `OrderItem.variantId` to its `EproloVariant.epSku`, builds the shipping address from the `Order`, submits, and on a **confirmed** response stamps `eproloOrderId` atomically. No confirmed id means nothing is stamped and it retries next run.

**Shipping & tracking:** cron `syncEproloTracking()` polls open EPROLO fulfilments; on the first tracking number it sets `status = SHIPPED`, `carrier`, `trackingNumber`, `trackingUrl` (via the existing [src/lib/carriers.ts](../src/lib/carriers.ts), falling back to 17track) and `shippedAt`, then calls `notifyParcelShipped()` — the existing `EmailLog` unique key guarantees one email. Tracking then shows on the customer's order page through the existing UI, with no storefront changes. ✅

---

## 8. Testing Strategy (Phase 5)

The repo's test runner is `node --test` with `tsx` (`npm test`, pattern `src/**/*.test.ts`) — see [src/lib/order-access.test.ts](../src/lib/order-access.test.ts) for the house style. Typecheck is `npm run typecheck`.

| Area | Test | How |
|---|---|---|
| Connection | valid key, invalid key, timeout, 429 | unit tests against a stubbed `fetch`; real `Test connection` in admin |
| Mapping | EPROLO payload → `Product`/`ProductVariant`; missing images; missing variants; malformed fields | unit tests on the pure mapper (no network) |
| Import | first import, duplicate import blocked, multi-variant, SKU mapping, slug collision | integration against a dev database |
| Sync | stock change, out of stock, variant-level change, cost change, delisted product | integration; assert retail is **unchanged** |
| Order push | push once, concurrent double-push blocked, unmapped variant, API error, timeout, mixed-supplier order | integration with a stubbed client; assert `eproloOrderId` is stamped exactly once |
| Tracking | first tracking number gives SHIPPED + one email; repeat run gives no second email; status-only change | integration |
| Regression | checkout, Stripe webhook, existing CJ + BigBuy pushes, admin product management, customer order page | `npm test` + `npm run typecheck` + a manual pass with demo payments (`ENABLE_DEMO_PAYMENTS`) |

⚠️ **Live supplier orders:** EPROLO publishes no sandbox. Until one is confirmed (question 18), order-create is tested against a stubbed client only. **No real EPROLO order will be placed without explicit go-ahead.** Brief §11.

No test will be reported as passing unless it was executed and its output shown. Brief §11/§13.15.

---

## 9. Staged Delivery

| Stage | Contents | Gate |
|---|---|---|
| 0 | This document + the API-access request | ⛔ **waiting on EPROLO's API document** |
| 1 | Capability verification: every brief requirement marked supported / unsupported / needs-workaround against the real document; schema decision on `EproloCatalogItem` finalised | review |
| 2 | Schema + `client.ts` + `log.ts` + admin connection page + `eprolo:manage` + env + `db push` | connection test green |
| 3 | Catalogue browse + import + mapping tables | products imported and visible in the shop |
| 4 | Cost/stock sync + cron | sync run with before/after evidence |
| 5 | Order push (stubbed, then live on explicit go-ahead) | idempotency tests pass |
| 6 | Tracking sync + customer-facing tracking | shipping email verified once |
| 7 | Docs (Connect API Guide + Setup Guide, matching the CJ/BigBuy pair) + testing report | handover |

Each stage is tested before the next begins. Brief §13.7/§13.8.

---

## 10. Known limitations and open risks

1. **No public API contract.** The integration's entire wire format rests on a document delivered privately by a support agent, with no published versioning or changelog. Unlike Stripe or BigBuy, a breaking change may arrive with no notice. Mitigation: defensive parsing (every response field optional, as in [src/lib/bigbuy/catalog.ts](../src/lib/bigbuy/catalog.ts)), `EproloSyncLog` on every call, and admin-visible errors.
2. **No sandbox** is advertised. Order-create may only be testable in production, against real money.
3. **Supplier funding model unknown.** Nothing will be auto-charged.
4. **Catalogue access model unknown** — this drives one schema decision (§5) and the shape of the browse UI.
5. **Rate limits unknown** — conservative throttling until measured.
6. **Possible overlap** — EPROLO, CJ and BigBuy may list the same goods. Dedupe across suppliers is **out of scope** and not requested; each supplier's products are distinct `Product` rows, as today.

---

## 11. Approval

- [ ] §2 architecture analysis matches your understanding of Olozzo
- [x] §4 approach **B** (mirror the CJ/BigBuy adapter) — implemented
- [x] §5 schema changes — implemented (the `EproloCatalogItem` question was settled: see §12)
- [ ] §6 design decisions 1–10, in particular **#6: supplier payment is never automated**
- [ ] [EPROLO_API_Access_Request.md](EPROLO_API_Access_Request.md) has been sent to EPROLO and the document received

---

## 12. Implementation status — 2026-11-27

Built on the decision to implement everything that does not depend on EPROLO's wire format, with the unknown calls isolated in one place rather than guessed.

### The single seam

`src/lib/eprolo/api.ts` holds the five operations that need EPROLO's API document and nothing else:

| Function | Purpose |
|---|---|
| `epPing()` | connection test |
| `epFetchCatalogPage()` | one page of catalogue, normalised |
| `epFetchProduct()` | product detail for the cost/stock sync |
| `epSubmitOrder()` | submit one fulfilment |
| `epFetchOrderStatus()` | status, carrier, tracking number |

Each throws `EproloContractError` with instructions. `eproloContractReady()` reads `EPROLO_CONTRACT_READY` and gates every entry point, so **EPROLO is never contacted** until the flag is set: the cron returns `{ skipped }`, the admin page shows a banner, the pull/sync buttons are disabled, and the connection test explains why.

Every other module is written against the normalised types in `src/lib/eprolo/types.ts`, so implementing `api.ts` is the only remaining code change.

### Schema decision settled

`EproloCatalogItem` **is** included. The admin browser reads the local snapshot rather than the live API, which works whichever way EPROLO exposes its catalogue — keyword search, bulk feed or paged crawl all just fill the snapshot. Browsing then costs no API calls and cannot hit an unknown rate limit. This removes the one open question in §5 without depending on the answer.

### Files

**New:** `src/lib/eprolo/{types,api,client,log,fx,map,catalog,products,sync,orders}.ts`, `src/lib/eprolo/{map,fx}.test.ts`, `src/app/admin/eprolo/{page.tsx,actions.ts}`, `src/app/admin/eprolo/browse/page.tsx`, `src/app/api/cron/eprolo/route.ts`, `prisma/seed-eprolo-sample.ts` (dev-only test fixture), [Olozzo_EPROLO_Setup_Guide.md](Olozzo_EPROLO_Setup_Guide.md) + PDF.

**Modified (additive only):** `prisma/schema.prisma` (4 new models + 3 nullable `SupplierOrder` columns), `src/lib/rbac.ts` (`eprolo:manage`), `src/app/admin/layout.tsx` (one nav item), `.env.example`, `docs/README.md`.

Checkout, payments, order lifecycle, email, storefront, and the CJ and BigBuy adapters were not touched.

### Testing report

| Check | Command | Result |
|---|---|---|
| Typecheck | `npm run typecheck` | ✅ clean |
| Full suite (incl. all pre-existing tests) | `npm test` | ✅ **95 pass, 0 fail** |
| EPROLO tests alone | `npx tsx --test "src/lib/eprolo/*.test.ts"` | ✅ **32 pass, 0 fail** |
| Production build | `npm run build` | ✅ compiled; `/admin/eprolo`, `/admin/eprolo/browse`, `/api/cron/eprolo` all emitted |
| Prisma schema | `npx prisma validate` | ✅ valid |

The 32 EPROLO tests cover the logic most likely to break on real supplier data: HTML descriptions, missing/duplicate/relative image URLs, zero and negative costs and stock, cheapest-variant base pricing, single-variant products, unnamed variants, variant↔EPROLO id alignment, name splitting, currency conversion with and without a buffer, invalid FX config, and order-line mapping — including that an unmappable line is **refused rather than shipped short**.

Two tests failed on first run; both were wrong expectations in the tests, not defects (`</p>` emits one newline, not two; `1.005 × 100` is `100.4999…` in IEEE 754 so it rounds down). Both expectations were corrected and the IEEE 754 case documented in the test.

**Not tested, and cannot be:** every code path that calls `api.ts` — connection test, catalogue pull, product import from a live payload, cost/stock sync, order submission, tracking sync. Their orchestration is written and typechecked, but no assertion about EPROLO's real behaviour can be made without the API document and, ideally, a sandbox. These are the tests in §8 that remain outstanding.

### Remaining steps

1. **`npx prisma db push`** — not run. It alters the live database (`--accept-data-loss` is needed for the unique indexes on the new, always-empty columns), so it is left to you.
2. Request EPROLO's API document — [EPROLO_API_Access_Request.md](EPROLO_API_Access_Request.md).
3. Implement `src/lib/eprolo/api.ts` against it; set `EPROLO_API_BASE`, `EPROLO_API_KEY`, the auth header/prefix if they differ from bearer, and `EPROLO_CONTRACT_READY=true`.
4. Work through the §8 test matrix — the runnable version is Part 8 of the [Setup Guide](Olozzo_EPROLO_Setup_Guide.md) — then write the business-owner Connect API Guide to match the CJ/BigBuy pair.

Local setup and the tests that **can** be run today (including the full import → shop → order → fulfilment path, using the `prisma/seed-eprolo-sample.ts` fixture in place of a catalogue pull) are in Parts 2–7 of the [Setup Guide](Olozzo_EPROLO_Setup_Guide.md).

### Honest caveat

Brief §13.14 asks for no placeholder implementations. `api.ts` is a deliberate exception, taken on your instruction to start with the codebase work. It is one file, it is documented in place, it fails loudly rather than silently, and the env gate keeps it from running in production. Everything that calls it is complete — but **the integration cannot fulfil a single real order until that file is written**, and no part of it has been exercised against EPROLO.
