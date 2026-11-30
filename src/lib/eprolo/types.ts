// Normalised EPROLO shapes used by every module in src/lib/eprolo/.
//
// These types are OURS, not EPROLO's. They are the contract between the wire-format
// layer (api.ts and parse.ts, the only modules that know EPROLO's real JSON) and
// everything else (catalog, products, sync, orders, admin UI), none of which ever sees
// an EPROLO field name.
//
// That boundary is what makes EPROLO's quirks survivable: its payloads are unversioned
// and its own document disagrees with its own examples in several places, so when a
// field moves or changes type, only parse.ts changes.
//
// Money note: costCents is EUR cents, matching the rest of Olozzo. EPROLO quotes USD,
// and parse.ts converts (see fx.ts) before producing these shapes.

/** One sellable EPROLO variant, normalised. */
export type EproloSourceVariant = {
  /** EPROLO's variant id — stored in EproloVariant.epVariantId */
  epVariantId: string;
  /** EPROLO's variant SKU — the reference sent on an order line */
  epSku: string;
  /** Human variant name, e.g. "Black / M". Falls back to the SKU when EPROLO gives no attributes. */
  name: string;
  /** Supplier cost, EUR cents */
  costCents: number;
  /** Units available */
  stock: number;
  weightGrams: number;
};

/** One EPROLO catalogue product, normalised. Stored in EproloCatalogItem.raw. */
export type EproloSourceProduct = {
  epId: string;
  epSku: string;
  name: string;
  /** Plain text — api.ts strips HTML via htmlToText() */
  description: string;
  /** Absolute image URLs, cover first */
  images: string[];
  /** Base supplier cost, EUR cents (cheapest variant, or the product price when there are none) */
  costCents: number;
  stock: number;
  weightGrams: number;
  active: boolean;
  /** EPROLO category label or id, for grouping the snapshot */
  category: string | null;
  /** Empty for single-variant products */
  variants: EproloSourceVariant[];
};

/** A page of catalogue results. `nextPage` is null on the last page. */
export type EproloCatalogPage = {
  items: EproloSourceProduct[];
  nextPage: number | null;
  /** Total matching products, when EPROLO reports one */
  total: number | null;
};

/** One line of an order being submitted to EPROLO. */
export type EproloOrderLine = {
  /** EPROLO variant SKU, from EproloVariant.epSku */
  epSku: string;
  /** EPROLO variant id, from EproloVariant.epVariantId */
  epVariantId: string;
  quantity: number;
};

/** Everything EPROLO needs to ship one Olozzo SupplierOrder. */
export type EproloOrderDraft = {
  /** Our Order.number. EPROLO requires it as order_number, separately from order_id. */
  orderNumber: string;
  /**
   * Our own reference: the SupplierOrder.id. Sent to EPROLO as its client/merchant
   * reference if it supports one, so EPROLO can reject a duplicate server-side.
   */
  reference: string;
  name: string;
  email: string;
  phone: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  postalCode: string;
  /** ISO 3166-1 alpha-2 */
  country: string;
  lines: EproloOrderLine[];
};

/**
 * EPROLO's answer to a submission. `epOrderId` must be a real id returned by EPROLO:
 * an ack without one is treated as a failure and retried, never as a success.
 */
export type EproloOrderAck = {
  epOrderId: string;
  /** EPROLO's raw status string, if it returns one */
  status: string | null;
  /**
   * Whether EPROLO considers this order paid/funded. Olozzo never triggers a supplier
   * charge, so this is informational: it is surfaced in admin for a human to act on.
   */
  paymentStatus: string | null;
};

/** Current state of an EPROLO order, for the tracking sync. */
export type EproloOrderStatus = {
  status: string | null;
  carrier: string | null;
  trackingNumber: string | null;
  paymentStatus: string | null;
  /** EPROLO's tracking_url when it gives one (a 17track deep link). */
  trackingUrl?: string | null;
};

