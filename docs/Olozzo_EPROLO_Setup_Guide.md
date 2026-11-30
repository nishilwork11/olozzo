# Olozzo × EPROLO — Local Setup & Testing Guide

How to configure the EPROLO integration on a local development machine and test it end to end. Written for the developer running Olozzo locally.

> Code reference: adapter in [src/lib/eprolo/](../src/lib/eprolo/), admin UI at `/admin/eprolo`, background jobs at [/api/cron/eprolo](../src/app/api/cron/eprolo/route.ts). Modelled on the CJ and BigBuy integrations — EPROLO is a third "virtual supplier".
> Design and build status: [EPROLO_Integration_Plan.md](EPROLO_Integration_Plan.md).

---

## Read this first — what works today

EPROLO publishes **no public API documentation** — access is granted per account by a support agent. The full document was obtained and the five HTTP calls EPROLO needs are now **implemented and verified against the EPROLO sandbox** (`https://opentest.eprolo.com`) in one file, [src/lib/eprolo/api.ts](../src/lib/eprolo/api.ts). Auth is `apiKey` header + `sign = MD5(apiKey + timestamp + apiSecret)` query params (see [src/lib/eprolo/sign.ts](../src/lib/eprolo/sign.ts)).

What that means for local testing (QA'd 2026-11-30):

| Area | Status |
|---|---|
| Database schema, migration | ✅ verified |
| Admin UI, permissions, connection status | ✅ verified |
| Cron endpoint + its auth | ✅ verified |
| Catalogue browse, search, pagination | ✅ verified |
| **Live connection + auth (MD5 sign)** | ✅ verified against sandbox |
| **Live catalogue pull + parse (variants, cost)** | ✅ verified against sandbox |
| **Resumable catalogue crawl (persistent progress)** | ✅ verified — see Part 9 |
| Product import, variants, SKU mapping, pricing | ✅ verified (DB side; registration needs account headroom) |
| Duplicate-import prevention | ✅ verified (upsert dedup) |
| Cost/stock sync from EPROLO | ✅ verified via live `getproduct` on registered products (orderable ids + live stock/cost) |
| Registering a NEW product (`add_product`) | ⛔ sandbox account full (~598/500) — EPROLO's cap; verify prod cap with EPROLO |
| Order submission (`add_order`) | ✅ verified live (one unpaid sandbox order); stays gated OFF (`EPROLO_ORDERS_ENABLED`) until go-live |
| Tracking poll (`order_list`) | ✅ verified; SHIPPED-on-tracking needs a funded, shipped order |

While `EPROLO_CONTRACT_READY` is not `true`, **Olozzo never contacts EPROLO**: the cron returns `{ skipped: … }`, the admin page shows a banner, the pull and sync buttons are disabled, and the connection test explains why.

While `EPROLO_CONTRACT_READY` is not `true`, **Olozzo never contacts EPROLO**: the cron returns `{ skipped: … }`, the admin page shows a banner, the pull and sync buttons are disabled, and the connection test explains why. That is the intended state until the contract exists.

---

## Part 1 — Get EPROLO credentials

1. Register at <https://eprolo.com/app/register.html> (an email address is all that is needed; it is free).
2. Open **My Dashboard** and click the avatar in the lower-right corner to open the **message box**.
3. Ask your Account Support Rep for the API document. The exact message to send, with the 20 technical questions worth asking in the same breath, is in **[EPROLO_API_Access_Request.md](EPROLO_API_Access_Request.md)**.
4. When they reply, save the document into `docs/` and note three things from it: the **base URL**, the **credential**, and **how the credential is sent** (header name and prefix).

You can complete Parts 2–7 before any of this arrives.

---

## Part 2 — Configure your local environment

Edit your local **`.env`** (create it from [.env.example](../.env.example) if you have not already). `.env` is git-ignored — never commit it, and never paste a key into chat or into a file in the repo.

```env
# ── EPROLO ──────────────────────────────────────────────────
EPROLO_API_KEY=""                   # from Part 1; leave empty until you have it
EPROLO_API_SECRET=""                # from Part 1 — both are required; the request signature needs them
EPROLO_API_BASE="https://openapi.eprolo.com"   # live domain; https://opentest.eprolo.com for the sandbox
EPROLO_CONTRACT_READY="false"       # keep false until src/lib/eprolo/api.ts is implemented

EPROLO_TIMEOUT_MS="20000"           # per-request timeout
EPROLO_MIN_GAP_MS="600"             # min gap between EPROLO calls (throttle; no published rate limit)
EPROLO_CURRENCY="USD"               # EUR disables conversion; otherwise converted to EUR cents
EPROLO_USD_TO_EUR="0.92"
EPROLO_FX_BUFFER="0.03"
EPROLO_SHIPS_FROM="CN"              # ISO-2 ships-from country for the EPROLO virtual supplier
```

Also make sure these already exist in your `.env` — the EPROLO integration reuses them:

```env
DATABASE_URL="postgresql://…"       # your local or Neon dev database
AUTH_SECRET="…"
NEXT_PUBLIC_APP_URL="http://localhost:3000"
CRON_SECRET="…"                     # shared with the payments, CJ and BigBuy crons
ENABLE_DEMO_PAYMENTS="true"         # lets you complete a test order with no payment provider
```

> `ENABLE_DEMO_PAYMENTS` marks orders paid without moving money. It is development-only and is always off in production builds and next to a live Stripe key. You need it for Part 6.

Next.js reads environment variables at startup, so **restart `npm run dev`** after editing `.env`.

---

## Part 3 — Apply the database schema

The integration adds four tables (`EproloAccount`, `EproloCatalogItem`, `EproloProduct`, `EproloVariant`, `EproloSyncLog`) and three **nullable** columns on `SupplierOrder`. Everything is additive — no existing table changes shape, and no product, order or customer data is touched.

```bash
npx prisma db push --accept-data-loss
npx prisma generate      # only if your client is stale; the build does this automatically
```

> `--accept-data-loss` is required solely because a unique index is added on the new, always-empty `eproloOrderId` column. **No data is dropped.** If you would rather see exactly what will run first:
>
> ```bash
> npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --script
> ```

Verify it landed:

```bash
npx prisma validate
npx prisma studio       # EproloCatalogItem, EproloProduct, EproloVariant, EproloSyncLog, EproloAccount should all exist
```

---

## Part 4 — Start the app and check the admin page

```bash
npm run dev
```

1. Sign in as an **ADMIN** user. (The seed creates one — see `prisma/seed.ts` for its email and password.)
2. Open <http://localhost:3000/admin/eprolo>.

**Expected, before the API document exists:**

- An amber banner: *"EPROLO's API contract is not implemented yet"*.
- **Connection**: Status `DISCONNECTED`, Credentials *Not configured* (or *set*, if you filled in the key), Base URL *Not set*, API contract **Not implemented**.
- **Pull catalogue** and **Sync imported products now** rendered greyed out and inert.
- Press **Test connection** → a red flash explaining that the contract is not implemented and pointing at `docs/EPROLO_API_Access_Request.md`. This is the correct result, and it writes an `auth` row you can see under *Recent EPROLO activity*.

3. Check the nav: **EPROLO** appears in the admin sidebar between BigBuy and Products.
4. Check access control: sign in as a MERCHANT, SUPPLIER or CUSTOMER and open `/admin/eprolo` — you must be redirected away. Only `ADMIN` holds the `eprolo:manage` permission.

---

## Part 5 — Test the catalogue, import and pricing (no EPROLO API needed)

This is the part worth doing carefully, because it exercises nearly everything: the snapshot, browse, search, variant and SKU mapping, pricing, duplicate prevention, and publication to the shop.

A real catalogue pull writes rows into `EproloCatalogItem`. Since that pull needs the API, seed **one fake product** in exactly the shape a real pull would produce:

```bash
npx tsx prisma/seed-eprolo-sample.ts
```

It adds `[TEST] EPROLO Sample Hoodie` — cost €12.00, two variants (Black / M at €12.00 with 10 in stock, Black / L at €13.50 with 15 in stock). The script refuses to run with `NODE_ENV=production`.

### 5.1 Browse and search

1. Open <http://localhost:3000/admin/eprolo/browse>.
2. The sample product appears, showing `EPROLO cost ≈ €12.00`, `25 in stock` and *Multiple variants*.
3. Search `hoodie` → found. Search `EPROLO-SAMPLE` (the SKU) → found. Search `zzzz` → *No products found*.
4. The category dropdown shows `TEST — EPROLO sample`; selecting it keeps the product listed.

### 5.2 Import

1. Click **Import**.
2. Expect a green flash: *"Product imported and published to the shop."*
3. Back on `/admin/eprolo`, under **Imported products**: one row, EPROLO SKU `EPROLO-SAMPLE-HOODIE`, sync status `OK`. Under **Recent EPROLO activity**: an `import` line.

### 5.3 Verify what the import created

```bash
npx prisma studio
```

| Check | Where | Expect |
|---|---|---|
| Supplier created once | `Supplier` | `companyName = EPROLO`, `status = APPROVED`, country `CN`; its `User` is `eprolo@olozzo.internal` with role `SUPPLIER` |
| Product | `Product` | `sku = EPROLO-SAMPLE-HOODIE`, `costPrice = 1200`, `shippingCost = 0`, `weightGrams = 650` |
| Retail price | `Product.suggestedPrice` | cost × house markup, ending in .99 — with the default 150% markup: `1200 → 2999` |
| Variants | `ProductVariant` | **two** rows: `Black / M` (cost 1200, stock 10) and `Black / L` (cost 1350, stock 15), positions 0 and 1 |
| Variant mapping | `EproloVariant` | two rows, `epSku` ending `-BLK-M` / `-BLK-L`, each `epVariantId` matching its variant |
| Product mapping | `EproloProduct` | one row linking `productId` ↔ `epId`, `syncStatus = OK` |
| Published to the shop | `StoreProduct` | one row in the `olozzo` house store, `price` equal to `suggestedPrice`, `active = true` |

Then open the shop and confirm a customer can see it: <http://localhost:3000/s/olozzo> (or search for "hoodie"). **The supplier cost must not appear anywhere on the storefront** — only the retail price.

### 5.4 Duplicate-import prevention

Go back to `/admin/eprolo/browse`. The sample now shows a greyed-out **Imported** button instead of **Import**. To prove the server refuses it too, not just the UI:

```bash
npx tsx -e "import('./src/lib/eprolo/products.ts').then(async m => console.log(await m.importEproloProduct('EPROLO-SAMPLE-1')))"
```

Expect `{ ok: false, error: 'This product has already been imported.' }`.

### 5.5 Pricing rules

In **Admin → Stores**, change the `olozzo` store's markup (e.g. to 100%) and toggle *price ending .99*, then re-run 5.1–5.3 with a fresh fixture (`--clean`, then seed again). Confirm retail follows the store rule and that **cost is unchanged**. You can also override the markup per import by posting a `markup` field to the import action.

---

## Part 6 — Test a customer order and the fulfilment hand-off

This proves the most important property: an EPROLO order is created **only after payment**, and it is handed to the EPROLO supplier as its own fulfilment slice.

1. Make sure `ENABLE_DEMO_PAYMENTS="true"` and restart `npm run dev`.
2. As a **customer** (or guest), open the shop, add **[TEST] EPROLO Sample Hoodie** to the cart, pick the **Black / L** variant, and check out with the demo payment method.
3. The order confirmation page appears, and the order shows as paid.

**Now verify the hand-off** in Prisma Studio or **Admin → Orders**:

| Check | Expect |
|---|---|
| `Order.paymentStatus` | `PAID`, `status = PROCESSING` |
| `SupplierOrder` | **one** row for this order, `supplierId` = the EPROLO supplier, `status = PENDING` |
| `SupplierOrder.eproloOrderId` | **null** — nothing has been sent to EPROLO, correctly |
| `OrderItem.supplierOrderId` | points at that fulfilment |
| `OrderItem.unitCost` | 1350 (the Black / L cost), `unitPrice` = retail |
| `ProductVariant.stock` for Black / L | decremented from 15 to 14 |
| `/admin/eprolo` | *"1 paid fulfilment waiting to be submitted to EPROLO"* |

**Mixed-cart test (worth doing):** add the EPROLO sample *and* any CJ, BigBuy or manually-created product to one cart, then check out. You must get **one `SupplierOrder` per supplier** for the same order, each independent. This is existing behaviour in `markOrderPaid()` ([src/lib/orders.ts](../src/lib/orders.ts)), and EPROLO does not disturb it.

---

## Part 7 — Test the cron endpoint and run the test suite

### 7.1 The cron endpoint

```bash
# No/garbage secret → 401 Unauthorized
curl -i http://localhost:3000/api/cron/eprolo
curl -i -H "Authorization: Bearer wrong" http://localhost:3000/api/cron/eprolo

# Correct secret → 200, and while the contract is unimplemented:
curl -s -H "Authorization: Bearer YOUR_CRON_SECRET" http://localhost:3000/api/cron/eprolo
```

Expected body with the correct secret, today:

```json
{ "skipped": "EPROLO not configured" }
```

…or, once `EPROLO_API_KEY` is set but the contract still is not:

```json
{ "skipped": "EPROLO API contract not implemented (see docs/EPROLO_API_Access_Request.md)" }
```

The important result is that it **never throws and never half-submits an order**. If `CRON_SECRET` is unset entirely you get `501`.

In production this endpoint runs on a schedule, e.g. Vercel Cron:

```json
{ "crons": [{ "path": "/api/cron/eprolo", "schedule": "*/20 * * * *" }] }
```

### 7.2 Automated tests

```bash
npm run typecheck                               # must be clean
npm test                                        # whole suite, including CJ/BigBuy/payments regressions
npx tsx --test "src/lib/eprolo/*.test.ts"       # the 32 EPROLO unit tests alone
npm run build                                   # must compile /admin/eprolo, /admin/eprolo/browse, /api/cron/eprolo
```

At the time of writing, on this codebase: typecheck clean, **95 pass / 0 fail** overall, **32 pass / 0 fail** for EPROLO, build successful.

### 7.3 Clean up the fixture

```bash
npx tsx prisma/seed-eprolo-sample.ts --clean
```

This removes the cached sample and anything imported from it. If you placed a test order against it, the product cannot be deleted (the order references it) — the script says so, and you should deactivate the product in **Admin → Products** instead. Delete the test order first if you want it fully gone.

---

## Part 8 — Once EPROLO's API document arrives

1. **Implement [src/lib/eprolo/api.ts](../src/lib/eprolo/api.ts).** It is the only file that needs writing. Fill in the five functions using `epGet`/`epPost` from [client.ts](../src/lib/eprolo/client.ts), mapping EPROLO's JSON onto the types in [types.ts](../src/lib/eprolo/types.ts). Use `htmlToText()` from [map.ts](../src/lib/eprolo/map.ts) for descriptions and `eproloCostToEurCents()` from [fx.ts](../src/lib/eprolo/fx.ts) for prices. Treat every response field as optional — EPROLO's payloads are undocumented and unversioned.
2. Set the real values in `.env`:

   ```env
   EPROLO_API_KEY="…"
   EPROLO_API_SECRET="…"
   EPROLO_API_BASE="https://openapi.eprolo.com"   # or https://opentest.eprolo.com
   EPROLO_CONTRACT_READY="true"
   EPROLO_CURRENCY="…"              # whatever the document says
   ```

3. Restart `npm run dev`, then work through this sequence in order, stopping at the first failure:

| # | Test | Expected |
|---|---|---|
| 1 | **Test connection** in `/admin/eprolo` | green flash; status `CONNECTED`; an `auth` INFO log |
| 2 | Wrong key in `.env`, test again | red flash naming the HTTP status; status `ERROR`; an `auth` ERROR log; **then restore the key** |
| 3 | `EPROLO_TIMEOUT_MS="1"`, test again | a clear *timed out* message, not a crash; **then restore it** |
| 4 | **Pull catalogue**, 1 page | real products appear in `EproloCatalogItem`; a `catalog-sync` log |
| 5 | Browse, search, paginate | matches the pulled data |
| 6 | Import a **cheap, single-variant** product | product, variants, mappings and `StoreProduct` created as in 5.3 |
| 7 | Import a **multi-variant** product | one `ProductVariant` + one `EproloVariant` per EPROLO variant, names and SKUs correct |
| 8 | Import the same product again | refused |
| 9 | **Sync imported products now** | cost and stock refresh; **retail price unchanged**; `lastSyncedAt` stamped |
| 10 | Make a product out of stock at EPROLO, sync | `syncStatus = STOCK_OUT`, variant stock 0; it cannot be oversold |
| 11 | Delist a product at EPROLO, sync | `syncStatus = REMOVED`, `Product.active = false`, `StoreProduct.active = false`; it leaves the shop |
| 12 | Order push — **see the warning below** | `eproloOrderId` stamped once; `eproloPaymentStatus = UNPAID_PENDING_BALANCE`; an `order-push` INFO log |
| 13 | Run the cron twice in a row | the second run pushes nothing — no duplicate EPROLO order |
| 14 | Break a variant mapping (clear an `EproloVariant.epSku`), push | fulfilment **refused**, not submitted short; an `order-push` ERROR log |
| 15 | Tracking sync once EPROLO ships | fulfilment `SHIPPED` with carrier + tracking number; customer order page shows tracking; **exactly one** shipping email in `/admin/emails` |
| 16 | Run tracking sync again | no second email |
| 17 | Full regression | `npm test`, `npm run typecheck`, `npm run build`, plus a manual Stripe checkout |

> ### ⚠️ Step 12 places a real order
>
> EPROLO advertises no sandbox. Unless their document confirms a test mode, submitting an order is **real**: it may be charged to your EPROLO balance and shipped to the address on the order.
>
> Before step 12: confirm with EPROLO whether a test mode exists (question 18 of the access request). If not, use **one cheap item**, your **own address**, and be ready to cancel in the EPROLO dashboard. Do not run step 12 against customer orders until steps 1–11 have all passed.
>
> Olozzo never funds an EPROLO order automatically — fulfilments are flagged `UNPAID_PENDING_BALANCE` for a human to pay in EPROLO's dashboard. Do not add an automatic charge unless EPROLO confirms a supported API method for it.

---

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Calls hit the wrong environment | `EPROLO_API_BASE` defaults to `https://openapi.eprolo.com`; set it to `https://opentest.eprolo.com` for the sandbox. |
| Connection test says *contract is not implemented* | Expected until `api.ts` is written and `EPROLO_CONTRACT_READY=true`. |
| Cron returns `{"skipped": …}` | Expected while EPROLO is unconfigured or the contract is unimplemented. |
| Cron returns `401` | `Authorization: Bearer <CRON_SECRET>` missing or wrong. |
| Cron returns `501` | `CRON_SECRET` is not set in `.env`. |
| `EPROLO rejected the credentials (HTTP 401/403)` | Wrong `EPROLO_API_KEY`/`EPROLO_API_SECRET`, key and secret swapped, or this machine's clock more than a day off UTC — the signature embeds a timestamp. |
| `Product is not in the cached EPROLO catalogue` | Pull the catalogue first (or seed the fixture for local work). |
| `House store "olozzo" not found` | Run `npm run db:seed` — imports publish to the house store. |
| `EPROLO reported no usable cost` | Import refused on purpose: a product with no cost cannot be priced. Check `EPROLO_CURRENCY` and the FX settings. |
| Changes to `.env` seem ignored | Restart `npm run dev`; Next.js reads env at startup. |
| `prisma db push` complains about data loss | Expected — it is the unique index on the new empty `eproloOrderId` column. Nothing is dropped. |
| Prisma client missing the `eprolo*` models | `npx prisma generate`. |
| Admin page 404s or redirects | You are not signed in as `ADMIN`. |

---

## Part 9 — Resumable catalogue crawl

EPROLO's catalogue endpoint `GET /eprolo_product_list.html` takes **only a page number** (1-based, ~20 products/page), gives no total and no search/category filter. The full catalogue is therefore walked page by page across many runs, and progress is persisted so a crawl **resumes from where it stopped** instead of restarting at page 1.

**How it works**
- A singleton row `EproloImportProgress` (id `"default"`) stores `status`, `lastPage`, `nextPage`, cumulative `pagesProcessed` / `itemsCached`, `lastError`, and run timestamps.
- `syncEproloCatalogPages()` ([src/lib/eprolo/catalog.ts](../src/lib/eprolo/catalog.ts)) resumes from `nextPage` by default. Progress is written **after each successfully processed page**, so a server restart, timeout or closed browser loses at most the page in flight.
- **End of catalogue** = an empty page → `status = COMPLETED`.
- **A failed page never advances the cursor:** the fetch error sets `status = FAILED`, records `lastError`, and leaves `nextPage` on the failed page so the next run retries it. Later pages are never silently skipped.
- **Idempotent:** every page upserts on `EproloCatalogItem.epId`, so re-pulling a page refreshes rows rather than duplicating them.
- **Concurrency:** a run atomically claims the row (`status = RUNNING`); a second concurrent pull is refused. A `RUNNING` row older than 10 minutes is treated as a crashed run and reclaimable.

**Admin UI** (`/admin/eprolo`) shows the crawl status, last page done, resume point, pages processed, products cached and last error. The **Pull catalogue** button resumes automatically; leave *Override start page* blank. **Restart from page 1** resets the cursor (keeping cached products) — this is how newly added EPROLO products are discovered after a crawl has completed.

**Troubleshooting:** stuck in `RUNNING`? Wait 10 min (stale lock auto-clears) or Restart. Stuck on a failing page? Fix the cause (key/clock/network) and pull again — it retries the same page. Want a full refresh? Restart from page 1.

---

## Rolling back

EPROLO is entirely additive, so it can be removed without touching existing data.

1. **Turn it off:** set `EPROLO_CONTRACT_READY="false"` and clear `EPROLO_API_KEY`. The cron skips and nothing contacts EPROLO. This alone is a complete stop.
2. **Stop selling EPROLO products:** in Prisma Studio, set `Product.active = false` and `StoreProduct.active = false` for every product in `EproloProduct`. Existing orders and fulfilments are unaffected.
3. **Remove the schema** (optional): delete the four `Eprolo*` models and the three `eprolo*` columns on `SupplierOrder` from [prisma/schema.prisma](../prisma/schema.prisma), then `npx prisma db push`. Because every added column is nullable and every added table is new, this cannot affect products, orders or customers. Do step 2 first so nothing is left for sale with no supplier mapping.
4. **Remove the code** (optional): delete `src/lib/eprolo/`, `src/app/admin/eprolo/`, `src/app/api/cron/eprolo/`, `prisma/seed-eprolo-sample.ts`, the `eprolo:manage` entry in [src/lib/rbac.ts](../src/lib/rbac.ts), and the nav item in [src/app/admin/layout.tsx](../src/app/admin/layout.tsx).

Removing the EPROLO virtual supplier itself (`eprolo@olozzo.internal`) is not recommended if any order ever referenced it — keep it for order history.
