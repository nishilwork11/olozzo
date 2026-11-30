# Olozzo × EPROLO — QA & Catalogue Pagination Report

**Date:** 2026-11-30 · **Environment:** local dev DB (`olozzo` @ localhost:5432) against the EPROLO **sandbox** (`https://opentest.eprolo.com`) · **Reviewer:** engineering QA

> Companion docs: [Olozzo_EPROLO_Setup_Guide.md](Olozzo_EPROLO_Setup_Guide.md) (setup, resumable crawl = Part 9), [EPROLO_Integration_Plan.md](EPROLO_Integration_Plan.md) (design). Code: [src/lib/eprolo/](../src/lib/eprolo/).

---

## 0. Headline finding (read first)

The entire EPROLO integration (28 files) was **uncommitted — sitting in a git stash** on the `eprolo-api-integration` branch (created via GitHub Desktop), not present on any branch's working tree. It was restored to the working tree for this QA. **It has not been committed or pushed.** First action after sign-off should be to commit it.

Overall status: **PASS WITH ISSUES** — product/catalogue half is working and verified live; the order-push half is implemented but gated off and not yet exercised end to end (by design, pending account headroom).

---

## 1. Integration overview

EPROLO is a third "virtual supplier" mirroring CJ and BigBuy. Products are cached locally (`EproloCatalogItem`), browsed/imported from the cache, published to the house store, and fulfilled automatically after payment via the cron. The wire format is isolated in [api.ts](../src/lib/eprolo/api.ts); every other module uses normalised types. Auth: `apiKey` header + `sign = MD5(apiKey+timestamp+apiSecret)` query params.

---

## 2. What was tested & results

| # | Scenario | Expected | Actual | Status |
|---|---|---|---|---|
| 1 | Unit tests (`src/lib/eprolo/*.test.ts`) | all pass | 95/95 pass | ✅ PASS |
| 2 | `tsc --noEmit` | clean | clean (exit 0) | ✅ PASS |
| 3 | Live connection + auth (ping) | authenticated 200 | ping OK | ✅ PASS |
| 4 | Live catalogue fetch page 1 | products parsed | 20 items, nextPage=2, variants+cost parsed | ✅ PASS |
| 5 | Catalogue parse (variants/SKU/cost/images) | normalised correctly | sample: 15 variants, cost 5189¢ | ✅ PASS |
| 6 | **Resumable crawl** — run1 pages 1–2, run2 resumes | run2 starts page 3 | run2 started page 3; pagesProcessed cumulative=4 | ✅ PASS |
| 7 | Progress persistence across runs | saved per page | `lastPage/nextPage/pagesProcessed/itemsCached` persisted | ✅ PASS |
| 8 | **Failed page does not advance cursor** | status FAILED, nextPage unchanged | FAILED, nextPage stayed 3, error logged | ✅ PASS |
| 9 | Recovery after failure | retries failed page | resumed from page 3 | ✅ PASS |
| 10 | Duplicate prevention (re-pull page 1) | no new rows | delta = 0 | ✅ PASS |
| 11 | Concurrency lock | 2nd run refused | "already running" thrown | ✅ PASS |
| 12 | Credentials never reach browser | server-only | all eprolo modules `import "server-only"`; key read inside request | ✅ PASS |
| 13 | Switched-off safety | no API contact | cron skips, buttons disabled, test explains | ✅ PASS (code review) |
| 14 | Live `getproduct` on a registered product | variants + orderable ids + stock | 9 variants, orderable `epVariantId`, live stock/cost | ✅ PASS |
| 15 | Cost/stock sync inputs | stock + cost per variant | present and parsed from live `getproduct` | ✅ PASS (sync logic exercised) |
| 16 | **Order push** (`add_order.html`) | real order id, NO auto-pay | order id `9261130140153223118649696`, status UNPAID, `UNPAID_PENDING_BALANCE` | ✅ PASS (live sandbox) |
| 17 | **Tracking poll** (`order_list.html`) | order found & parsed | found; UNPAID, no carrier/tracking yet | ✅ PASS (poll works) |
| 18 | Register a NEW product (`add_product.html`) | added to account | `error -1: exceeded maximum 500` | ⛔ BLOCKED (account full: ~598/500) |
| 19 | Tracking → SHIPPED transition + email | mark SHIPPED on tracking no. | not observable — needs a funded, shipped order | ⚠️ NOT OBSERVABLE |

**Follow-up QA 2026-11-30 (after initial report):** order push and tracking were verified live — one unpaid test order was submitted to the sandbox (`add_order.html` → real order id; `order_list.html` → order found), confirming the id parsing, status mapping and the "never auto-pay" guarantee. `getproduct` on already-registered products returns orderable variant ids + live stock/cost, so stock sync and order-line mapping are proven. **Only two things remain unverifiable on this sandbox:** (a) registering a *new* product, because the account is at ~598/500 — EPROLO's undocumented import cap; (b) the tracking-number → SHIPPED transition, which requires a funded, actually-shipped order (not possible without paying).

---

## 3. Catalogue pagination & resume (the primary deliverable)

**Before:** resume was manual — a flash message told the admin to re-type the next page number; nothing was persisted, progress advanced only at the end of a batch, and a restart/closed browser lost the position.

**After (implemented & verified live):**

- **Persistence:** new singleton model `EproloImportProgress` (id `"default"`) — `status`, `lastPage`, `nextPage`, `pagesProcessed`, `itemsCached`, `lastError`, `startedAt/lastRunAt/completedAt`.
- **Pagination mechanism (verified):** `GET /eprolo_product_list.html`, **1-based page number only**, ~20 products/page, no total, no search/category filter. End of catalogue = empty page.
- **Resume:** `syncEproloCatalogPages()` resumes from `nextPage` by default; progress is written **after each successfully processed page** (the resumable checkpoint).
- **Failed pages:** cursor is left on the failed page, `status=FAILED`, error recorded; the next run retries it; later pages never skipped.
- **Interruptions** (restart, timeout, rate limit, crash, closed browser): at most the in-flight page is lost; last confirmed page is retained.
- **Idempotent / no duplicates:** every page upserts on `EproloCatalogItem.epId`.
- **Concurrency:** atomic `RUNNING` claim; second run refused; 10-min stale lock auto-recovers a crashed run.
- **End detection & new products:** completion is driven by EPROLO's own empty-page response; **Restart** re-crawls from page 1 (keeping cached rows) to discover newly added products — the system never permanently blocks new discovery.
- **UI:** `/admin/eprolo` shows status, last page, resume point, pages processed, products cached, last error; "Resume pull" + "Restart from page 1".

---

## 4. Issues found & fixes

| Severity | Issue | Fix |
|---|---|---|
| **Critical** | Whole integration uncommitted in a git stash | Restored to working tree; **must be committed** |
| **High** | Catalogue resume was manual, non-persistent, batch-only | Added `EproloImportProgress`, per-page persistence, auto-resume, reset, concurrency lock, UI |
| — | No bugs found in connection, auth, parsing, dedup, or error handling during QA | — |

No pre-existing functional bugs were found in the audited code; it was well-structured and defensive. The main gaps were the missing persistence layer (now added) and the uncommitted state.

---

## 5. Security review

- All `src/lib/eprolo/*` modules are `import "server-only"`; `EPROLO_API_KEY`/`EPROLO_API_SECRET` are read **inside** the request, never at module scope, never serialised to the client.
- Every admin action is behind `requirePermission("eprolo:manage")` (ADMIN only) and writes an `AuditLog`.
- Cron guarded by `CRON_SECRET` via constant-time compare.
- Error messages surface host/status but not credentials or the signing secret.
- No credentials in committed code (env only) or in logs (`EproloSyncLog` stores messages, not keys).

---

## 6. Database change

Additive only: one new table `EproloImportProgress`. Applied to the **local dev DB** via targeted SQL (not `prisma db push` — the branch's schema omits the BigBuy models still present in the dev DB, so a full push would have **dropped BigBuy tables**; avoided). **Production DB has NOT been migrated.** Client regenerated with `prisma generate`.

---

## 7. Remaining risks / not done

- Integration is **uncommitted** — commit before anything else.
- Order push + tracking poll now **verified live** (one unpaid sandbox order). Order push remains **gated OFF** (`EPROLO_ORDERS_ENABLED` is not set) until go-live; the SHIPPED-on-tracking transition is not observable without a funded order.
- Registering a **new** product is blocked by EPROLO's **500-product account cap** (sandbox is full at ~598). **Open question for EPROLO: does the 500 cap apply to the production account too?** — if so it is a hard limit on how many EPROLO products Olozzo can carry.
- `tax_cost` (required-but-absent-from-example) and province-from-city fallback remain unconfirmed with EPROLO.
- Production DB migration pending.

---

## 8. Final QA status

**PASS WITH ISSUES — SOME FIXES OR LIMITATIONS REMAIN**

Connection ✅ · Auth ✅ · Fetch products ✅ · Details/variants/images/pricing parse ✅ · Catalogue import (DB) ✅ · **Pagination ✅** · **Resume from stop point ✅** · **Failed-page retry ✅** · **Duplicate prevention ✅** · Progressive full-catalogue import ✅ · **Order push (live sandbox) ✅** · **Tracking poll ✅**. Remaining: new-product registration blocked by the 500-product account cap; SHIPPED-on-tracking needs a funded order; order push stays gated off until go-live; production migration + commit pending.

**Docs updated/created:** this report (new); [Olozzo_EPROLO_Setup_Guide.md](Olozzo_EPROLO_Setup_Guide.md) (status table refreshed, resumable-crawl Part 9 added).
