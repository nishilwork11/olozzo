import "server-only";
import { EproloError, epGet, epPost } from "./client";
import { parseOrderId, parseOrderList, parseOrderStatus, parseProducts } from "./parse";
import { countryName } from "@/lib/eu";
import type {
  EproloCatalogPage,
  EproloOrderAck,
  EproloOrderDraft,
  EproloOrderStatus,
  EproloSourceProduct,
} from "./types";

/* ─────────────────────────────────────────────────────────────────────────────
 * THE EPROLO WIRE-FORMAT BOUNDARY — the only module that knows EPROLO's real JSON.
 *
 * Implemented against EPROLO's account-gated API document (ShowDoc, read 2026-11-27).
 * Every other module works against the normalised types in ./types.ts and never sees
 * an EPROLO field name.
 *
 * Endpoints used here:
 *   GET  /eprolo_product_list.html   EPROLO's catalogue          (page is 1-BASED)
 *   GET  /product_list.html          the account's own products  (page_index is 0-BASED)
 *   GET  /getproduct.html            product detail + orderable variant ids
 *   POST /add_product.html           add a catalogue product to the account
 *   POST /add_order.html             create an order
 *   GET  /order_list.html            order status, carrier and tracking
 *
 * Three things about this API are easy to get wrong, and each is a silent bug:
 *
 * 1. EPROLO answers HTTP 200 even for failures, putting the outcome in an envelope
 *    { code, msg, data }. ./client.ts throws on a non-zero code — do not bypass it.
 * 2. The two product endpoints page DIFFERENTLY (1-based vs 0-based). Both appear
 *    below; do not copy one convention onto the other.
 * 3. Variant ids from the catalogue are NOT orderable. New Order requires a
 *    variantsid from /getproduct.html, which only answers for products already
 *    registered on the account. products.ts handles this at import time.
 *
 * Still not implemented, because Olozzo does not need them: Product Category (ids are
 * stored unresolved), Shipping Rate Inquiry (checkout is unchanged), the webhook
 * endpoints (tracking is polled by the cron instead), and sub-customers.
 *
 * Response fields are read defensively — see ./parse.ts, which is pure and unit-tested
 * against EPROLO's own Return Examples. Keep every field optional when parsing: the
 * document and its examples disagree in several places.
 * ───────────────────────────────────────────────────────────────────────────── */

/**
 * Master switch for the product half of the integration.
 *
 * An explicit env flag rather than something inferred, so EPROLO is never contacted by
 * accident. Every entry point (cron, admin actions, connection test) checks it.
 */
export function eproloContractReady(): boolean {
  return String(process.env.EPROLO_CONTRACT_READY ?? "").toLowerCase() === "true";
}

/**
 * Whether the ORDER half of the contract may run.
 *
 * Separate from the product half on purpose. Pushing an order is the one irreversible
 * thing this integration does — it tells a supplier to ship goods — so it has its own
 * switch, defaulting to OFF even when the product calls are enabled. Turn it on only
 * after a sandbox order has been verified end to end.
 */
export function eproloOrdersReady(): boolean {
  if (!eproloContractReady()) return false;
  return String(process.env.EPROLO_ORDERS_ENABLED ?? "").toLowerCase() === "true";
}

/**
 * Cheapest authenticated call, used by the admin "Test connection" button.
 *
 * Uses /product_list.html with the smallest possible page: it is a plain GET, it needs
 * no ids, and a wrong key or a stale clock fails it at the signature. A successful call
 * proves domain + apiKey + sign + timestamp are all correct.
 */
export async function epPing(): Promise<void> {
  await epGet<unknown>("/product_list.html", { page_index: 0, page_size: 1 });
}

/**
 * One page of EPROLO's catalogue ("Get All Products on EPROLO").
 *
 * `keyword` and `category` are IGNORED: this endpoint takes only `page`, with no
 * search or category filter of any kind. Search is served from the local snapshot
 * instead (see catalog.ts), which is why the snapshot exists.
 *
 * `page` here is 1-BASED, unlike /product_list.html's zero-based `page_index`. Both
 * appear in this file; do not copy one convention onto the other.
 *
 * ⚠️ The variant ids returned here are NOT orderable. New Order requires a
 * `variantsid` from Get Product Detail, which only answers once the product has been
 * registered on the account with epAddProduct(). The importer does that.
 */
export async function epFetchCatalogPage(opts: {
  keyword?: string;
  category?: string;
  page: number;
  pageSize: number;
}): Promise<EproloCatalogPage> {
  const page = Math.max(1, opts.page);
  const data = await epGet<unknown>("/eprolo_product_list.html", { page });

  const items = parseProducts(data);
  // No total, no has-more flag and no page_size parameter: EPROLO decides the page
  // size. Stop only on an empty page; catalog.ts caps how many pages are walked.
  const nextPage = items.length > 0 ? page + 1 : null;
  return { items, nextPage, total: null };
}

/**
 * The products already registered on the EPROLO account (/product_list.html).
 *
 * Distinct from the catalogue above. Used by the connection test, and useful for
 * reconciling what EPROLO thinks we have listed.
 *
 * `page_index` is ZERO-based here. `status`: 1 = imported, 3 = still in the import list.
 */
export async function epFetchAccountProducts(opts: {
  page: number;
  pageSize: number;
  category?: string;
}): Promise<EproloSourceProduct[]> {
  const data = await epGet<unknown>("/product_list.html", {
    page_index: Math.max(1, opts.page) - 1,
    page_size: Math.min(200, Math.max(1, opts.pageSize)),
    wareTypeId: opts.category,
    status: 1,
  });
  return parseProducts(data);
}

/**
 * Add EPROLO catalogue products to the account (POST /add_product.html, titled
 * "Import Products from platform to Store API" in the document).
 *
 * This is the prerequisite for ordering. Get Product List says: "You must use the
 * 'add_product.html' interface to add EPROLO products to your account", and New Order
 * says a `variantsid` "must be obtained from Get Product Detail", which only answers
 * for products on the account.
 *
 * ⚠️ Not to be confused with /insert_product.html ("Add Product" in the sidebar), which
 * runs the OTHER WAY — it pushes your own store's products into EPROLO for sourcing.
 * Olozzo does not use it.
 *
 * Takes EPROLO's own product ids and returns the account's view of them, so the ids we
 * already hold from the catalogue stay valid afterwards.
 */
export async function epAddProduct(epIds: string[]): Promise<EproloSourceProduct[]> {
  if (epIds.length === 0) return [];
  const data = await epPost<unknown>("/add_product.html", { ids: epIds });
  return parseProducts(data);
}

/**
 * Full detail for one product, or null if EPROLO no longer lists it (used by the
 * stock/cost sync).
 *
 * Verified against the sandbox (2026-11-27):
 * - `product_id` is documented as required but is in fact IGNORED. Only `id` selects
 *   the product; `product_id` alone returns "No data". It is still sent when known,
 *   since the document asks for it and it costs nothing.
 * - This endpoint answers ONLY for products registered on the account. An unregistered
 *   catalogue product returns "No data" — which is exactly why import must call
 *   epAddProduct() first.
 * - Its `data` is a single OBJECT, not the array the document's example shows.
 *   parseProducts() handles both.
 */
export async function epFetchProduct(epId: string, storeProductId?: string): Promise<EproloSourceProduct | null> {
  const data = await epGet<unknown>("/getproduct.html", {
    id: epId,
    product_id: storeProductId,
  });
  const [product] = parseProducts(data);
  return product ?? null;
}

/**
 * Submit one order to EPROLO (POST /add_order.html).
 *
 * - `order_id` carries our SupplierOrder.id. The document calls it "customer order ID,
 *   unique value", which gives us the server-side duplicate guard the push loop wants.
 * - The ack is returned ONLY when EPROLO gave a real `orderid`; anything else throws,
 *   so the caller retries rather than recording a phantom order.
 * - No payment is triggered. EPROLO creates the order with status 1 (unpaid) and
 *   funding it stays a human action, consistent with the CJ and BigBuy suppliers.
 *
 * Province: EPROLO marks `shipping_province` and `shipping_province_code` required,
 * but Olozzo's Order has no province column. The document's own instruction for that
 * case is "use city if no provinces", so the city is sent. This is EPROLO's documented
 * fallback, not an invention.
 *
 * `tax_cost` is marked required in the parameter table yet is absent from EPROLO's own
 * request example, and we have no tax figure to declare for a supplier order. It is
 * omitted, matching their example; if EPROLO rejects that, the error surfaces verbatim.
 */
export async function epSubmitOrder(draft: EproloOrderDraft): Promise<EproloOrderAck> {
  const data = await epPost<unknown>("/add_order.html", {
    order_id: draft.reference,
    order_number: draft.orderNumber,
    shipping_name: draft.name,
    email: draft.email,
    shipping_phone: draft.phone,
    shipping_address: draft.addressLine1,
    shipping_address2: draft.addressLine2,
    shipping_city: draft.city,
    shipping_province: draft.city,
    shipping_province_code: draft.city,
    shipping_post_code: draft.postalCode,
    shipping_country_code: draft.country,
    // EPROLO wants the country NAME here and the two-letter code in the field above.
    shipping_country: countryName(draft.country),
    orderItemlist: draft.lines.map((line) => ({
      variantsid: line.epVariantId,
      quantity: line.quantity,
    })),
  });

  const [order] = parseOrderList(data);
  const epOrderId = parseOrderId(order);
  if (!epOrderId) {
    // Never fabricate success: without EPROLO's own order id we cannot track, cancel
    // or reconcile this order, so the caller must treat it as not submitted.
    throw new EproloError("EPROLO accepted the request but returned no order id; treating the push as failed.");
  }
  const status = parseOrderStatus(order);
  return {
    epOrderId,
    status: status?.status ?? null,
    paymentStatus: status?.paymentStatus ?? null,
  };
}

/**
 * Status, carrier and tracking for a submitted order; null when EPROLO has no record.
 *
 * Looked up by `eOrderCodes` (EPROLO's own order id) with `status: 0` = all states,
 * since we want the order whatever stage it has reached.
 */
export async function epFetchOrderStatus(epOrderId: string): Promise<EproloOrderStatus | null> {
  const data = await epGet<unknown>("/order_list.html", {
    status: 0,
    eOrderCodes: epOrderId,
    page: 1,
    page_size: 1,
  });
  const [order] = parseOrderList(data);
  if (!order) return null;
  return parseOrderStatus(order);
}
