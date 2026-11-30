// Parsing of EPROLO's wire JSON into the normalised shapes in ./types.ts.
//
// Kept pure (no `server-only`, no DB, no network) so every field mapping is unit-tested
// against EPROLO's own documented Return Examples — see parse.test.ts.
//
// Source: the "Get Product List" (/product_list.html) and "Get Product Detail"
// (/getproduct.html) pages of EPROLO's API document. Both return the SAME product
// shape; detail adds `logistics_cost_list`.
//
// Everything is read defensively. EPROLO's document and its own examples disagree in
// places — `cost` is documented `string` but comes back as a number; the field table
// says `warelabelid` while the example says `wareTypeId`; `position` is sometimes null
// and sometimes far out of range (1002). So: accept both types, never assume presence,
// and drop a record rather than emit a half-parsed one.

import { cleanImages, htmlToText } from "./map";
import { eproloCostToEurCents } from "./fx";
import type { EproloOrderStatus, EproloSourceProduct, EproloSourceVariant } from "./types";

/** EPROLO's response envelope: `{ "code": "0", "msg": "success", "data": [...] }`. */
export type EproloEnvelope = {
  code?: string | number | null;
  msg?: string | null;
  data?: unknown;
};

/** `0` means success. The example returns the string "0"; the Error Code page writes 0. */
export function isSuccessCode(code: unknown): boolean {
  if (code === undefined || code === null) return false;
  return String(code).trim() === "0";
}

/**
 * Human text for a non-zero code, using EPROLO's documented Error Code table.
 * Unknown codes are passed through rather than relabelled.
 */
export function describeErrorCode(code: unknown, msg?: unknown): string {
  const known: Record<string, string> = {
    "-1": "Fail",
    "-10000": "Add/Edit failed",
  };
  const key = String(code ?? "").trim();
  const text = typeof msg === "string" && msg.trim() ? msg.trim() : known[key];
  return text ? `EPROLO error ${key}: ${text}` : `EPROLO error ${key}`;
}

// ── field readers ────────────────────────────────────────────────────────────

function str(v: unknown): string | null {
  if (typeof v === "string") return v.trim() || null;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function intOr(v: unknown, fallback: number): number {
  const n = num(v);
  return n === null ? fallback : Math.trunc(n);
}

function rec(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** Sort by EPROLO's `position` ascending; records without one go last, order preserved. */
function byPosition<T>(items: T[], position: (item: T) => number | null): T[] {
  return items
    .map((item, i) => ({ item, pos: position(item), i }))
    .sort((a, b) => {
      if (a.pos === null && b.pos === null) return a.i - b.i;
      if (a.pos === null) return 1;
      if (b.pos === null) return -1;
      return a.pos - b.pos || a.i - b.i;
    })
    .map((x) => x.item);
}

// ── stock ────────────────────────────────────────────────────────────────────

/**
 * The largest stock figure we will record for one variant.
 *
 * EPROLO returns sentinel quantities for "effectively unlimited" — real sandbox data
 * includes `inventory_quantity: 999999806`. Storing that would publish a product
 * claiming a billion units, and summing such values across variants produces a number
 * that means nothing to anyone reading the admin screens.
 *
 * Capping is safe in the direction that matters: it can only ever make us claim LESS
 * stock than EPROLO has, never more, so the oversell guard in markOrderPaid() stays
 * honest. 9,999 is far beyond any realistic order while still being a readable number.
 */
export const EPROLO_MAX_STOCK = 9_999;

/** Variant stock, floored at 0 and capped at EPROLO_MAX_STOCK. */
export function cappedStock(raw: unknown): number {
  const n = intOr(raw, 0);
  if (n <= 0) return 0;
  return Math.min(n, EPROLO_MAX_STOCK);
}

// ── variants ─────────────────────────────────────────────────────────────────

/**
 * Variant display name from EPROLO's option1/2/3, e.g. "lii-ND4 full set / EU".
 * Falls back to the SKU title, then the SKU itself — never empty.
 */
export function variantName(v: Record<string, unknown>): string {
  const options = [str(v.option1), str(v.option2), str(v.option3)].filter((o): o is string => o !== null);
  if (options.length > 0) return options.join(" / ");
  return str(v.title) ?? str(v.sku) ?? str(v.id) ?? "Default";
}

/** One entry of `variantlist`. Returns null when it has no id or SKU — it could not be ordered. */
export function parseVariant(raw: unknown): EproloSourceVariant | null {
  const v = rec(raw);
  if (!v) return null;
  const epVariantId = str(v.id);
  const epSku = str(v.sku);
  if (!epVariantId || !epSku) return null;

  return {
    epVariantId,
    epSku,
    name: variantName(v),
    // `cost` is EPROLO's supplier price in their quoting currency (USD unless
    // EPROLO_CURRENCY says otherwise); fx.ts converts it to EUR cents.
    costCents: eproloCostToEurCents(num(v.cost) ?? 0),
    stock: cappedStock(v.inventory_quantity),
    // Documented "weight (gram, not empty)". Fall back to the same 500g default the
    // schema uses rather than claiming a product weighs nothing.
    weightGrams: Math.max(0, intOr(v.weight, 500)) || 500,
  };
}

// ── products ─────────────────────────────────────────────────────────────────

/** Image URLs, cover first. `imagefirst` leads; `imagelist` follows in `position` order. */
export function parseImages(p: Record<string, unknown>): string[] {
  const list = byPosition(
    arr(p.imagelist)
      .map(rec)
      .filter((i): i is Record<string, unknown> => i !== null),
    (i) => num(i.position),
  )
    .map((i) => str(i.src))
    .filter((s): s is string => s !== null);

  const cover = str(p.imagefirst);
  const ordered = cover ? [cover, ...list.filter((u) => u !== cover)] : list;
  return cleanImages(ordered);
}

/**
 * EPROLO returns categories as comma-wrapped id lists, e.g. `",24,19,"`. Keep the raw
 * string trimmed of its wrapping commas — it is a grouping label for the snapshot, and
 * resolving it to a name needs the Product Category endpoint we have not implemented.
 */
export function parseCategory(p: Record<string, unknown>): string | null {
  const raw = str(p.wareTypeId) ?? str(p.warelabelid) ?? str(p.wareTypeTwoId);
  if (!raw) return null;
  const trimmed = raw.replace(/^,+|,+$/g, "").trim();
  return trimmed || null;
}

/**
 * One product from `data[]`, from either /product_list.html or /getproduct.html.
 * Returns null when it has no id — unkeyable, therefore unusable.
 *
 * `status`: 1 normal, 0 off the shelf. Product Detail documents 3/4/5 as shopping-cart
 * states, which are not "for sale" either, so only 1 counts as active.
 */
export function parseProduct(raw: unknown): EproloSourceProduct | null {
  const p = rec(raw);
  if (!p) return null;
  const epId = str(p.id);
  if (!epId) return null;

  const variants = arr(p.variantlist)
    .map(parseVariant)
    .filter((v): v is EproloSourceVariant => v !== null);

  // EPROLO products carry no product-level SKU. Use the first variant's SKU so the
  // record is orderable; fall back to the product id, which is always present.
  const epSku = variants[0]?.epSku ?? epId;

  const costs = variants.map((v) => v.costCents).filter((c) => c > 0);
  const costCents = costs.length > 0 ? Math.min(...costs) : 0;

  return {
    epId,
    epSku,
    name: str(p.title) ?? str(p.handle) ?? epId,
    description: htmlToText(str(p.body_html) ?? ""),
    images: parseImages(p),
    costCents,
    stock: variants.reduce((sum, v) => sum + v.stock, 0),
    weightGrams: variants[0]?.weightGrams ?? 500,
    active: intOr(p.status, 0) === 1,
    category: parseCategory(p),
    variants,
  };
}

/**
 * Every parseable product in a `data` payload, skipping records we cannot key.
 *
 * Accepts BOTH shapes EPROLO actually uses, because they differ by endpoint and the
 * document does not say so:
 *   - /eprolo_product_list.html and /product_list.html put an ARRAY in `data`;
 *   - /getproduct.html puts a SINGLE OBJECT in `data`, even though its own Return
 *     Example in the document shows it wrapped in an array. Verified against the
 *     sandbox on 2026-11-27 — treating detail as an array silently returned nothing.
 */
export function parseProducts(data: unknown): EproloSourceProduct[] {
  const records = Array.isArray(data) ? data : rec(data) ? [data] : [];
  return records
    .map(parseProduct)
    .filter((p): p is EproloSourceProduct => p !== null);
}

// ── orders ───────────────────────────────────────────────────────────────────

/**
 * EPROLO's numeric order status, from Get Order List.
 *
 * The document lists 0,1,2,3,4,6,7,8 — **5 is absent** and 7 is listed after 8. Only the
 * documented codes are named; anything else is passed through as `STATUS_<n>` rather
 * than guessed at, so an unknown status can never be mistaken for "shipped".
 */
export function orderStatusLabel(code: unknown): string | null {
  const known: Record<string, string> = {
    "1": "UNPAID",
    "2": "PAID",
    "3": "REFUNDED",
    "4": "SOURCING",
    "6": "SHIPPED",
    "7": "PARTIALLY_DELIVERED",
    "8": "CANCELLED",
  };
  const n = num(code);
  if (n === null) return null;
  return known[String(Math.trunc(n))] ?? `STATUS_${Math.trunc(n)}`;
}

/**
 * Payment state inferred from EPROLO's order status. EPROLO exposes no separate
 * payment field: status 1 IS "unpaid". Olozzo never funds an order automatically, so
 * this is surfaced in admin for a human to act on.
 */
export function paymentStatusLabel(code: unknown): string {
  const n = num(code);
  if (n === null) return "UNKNOWN";
  if (Math.trunc(n) === 1) return "UNPAID_PENDING_BALANCE";
  return "FUNDED";
}

/** EPROLO's id for an order it accepted — `orderid`, NOT `order_id` (which is ours). */
export function parseOrderId(order: unknown): string | null {
  const o = rec(order);
  if (!o) return null;
  return str(o.orderid);
}

/**
 * Carrier and tracking from an order's `logistics` array.
 *
 * `logistics` holds one entry per shipment, each covering the `line_items_ids` it
 * ships. We surface the most recent entry that actually carries a tracking number;
 * `stock_status` is 1 = hold, 2 = shipped.
 */
export function parseTracking(order: unknown): { carrier: string | null; trackingNumber: string | null; trackingUrl: string | null } {
  const o = rec(order);
  const shipments = arr(o?.logistics)
    .map(rec)
    .filter((l): l is Record<string, unknown> => l !== null)
    .filter((l) => str(l.tracking_number) !== null);

  // Latest shipment wins: createtime descending, falling back to document order.
  const latest = shipments.sort((a, b) => String(str(b.createtime) ?? "").localeCompare(String(str(a.createtime) ?? "")))[0];
  if (!latest) return { carrier: null, trackingNumber: null, trackingUrl: null };

  return {
    carrier: str(latest.tracking_company),
    trackingNumber: str(latest.tracking_number),
    trackingUrl: str(latest.tracking_url),
  };
}

/** One order record from Get Order List / New Order, normalised for the tracking sync. */
export function parseOrderStatus(order: unknown): EproloOrderStatus | null {
  const o = rec(order);
  if (!o) return null;
  const { carrier, trackingNumber, trackingUrl } = parseTracking(o);
  return {
    status: orderStatusLabel(o.status),
    carrier,
    trackingNumber,
    trackingUrl,
    paymentStatus: paymentStatusLabel(o.status),
  };
}

/**
 * The order list payload. Unlike the product endpoints — whose `data` IS the array —
 * Get Order List wraps it: `data: { total, list: [...] }`. Both shapes are accepted so
 * the same reader works for New Order, whose `data` is a single order object.
 */
export function parseOrderList(data: unknown): Record<string, unknown>[] {
  const d = rec(data);
  if (d && Array.isArray(d.list)) {
    return d.list.map(rec).filter((o): o is Record<string, unknown> => o !== null);
  }
  if (d) return [d]; // New Order returns one order object directly
  return arr(data)
    .map(rec)
    .filter((o): o is Record<string, unknown> => o !== null);
}
