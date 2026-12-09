import "server-only";
import { epFetchOrderStatus, epSubmitOrder, eproloContractReady, eproloOrdersReady } from "./api";
import { eproloConfigured } from "./client";
import { orderGateReason } from "./gates";
import { logEprolo } from "./log";
import { orderLines } from "./map";
import { EPROLO_SUPPLIER_EMAIL } from "./products";
import type { EproloOrderDraft } from "./types";
import { trackingUrlFor } from "@/lib/carriers";
import { db } from "@/lib/db";
import { notifyParcelShipped } from "@/lib/email/notify";

// Order push & tracking sync for EPROLO-fulfilled SupplierOrders. Run from /api/cron/eprolo.
//
// Safety properties, all enforced here rather than trusted to EPROLO:
//
// 1. POST-PAYMENT ONLY. This only ever reads SupplierOrder rows, and those are created
//    by markOrderPaid() (src/lib/orders.ts) after a payment is confirmed. There is no
//    code path from checkout to EPROLO.
// 2. NO DUPLICATE SUPPLIER ORDERS. Three layers:
//      a. only rows with eproloOrderId = null are selected;
//      b. the id is stamped with a conditional updateMany({ where: { eproloOrderId: null } }),
//         so two concurrent cron runs cannot both claim the same fulfilment;
//      c. SupplierOrder.eproloOrderId is @unique in the schema, so the database refuses a
//         second row carrying the same EPROLO order id;
//      d. the fulfilment id travels as the draft's `reference` for server-side dedupe too.
// 3. NO ASSUMED SUCCESS. Nothing is stamped unless EPROLO returned a real order id. A
//    throw, a timeout or an empty ack all leave the row untouched to be retried.
// 4. NO PARTIAL SHIPMENTS. If any line cannot be mapped to an EPROLO variant, the whole
//    fulfilment is skipped and logged — never submitted short.
// 5. NO SUPPLIER CHARGE. The order is created and flagged for funding; Olozzo never
//    triggers a wallet/balance payment (docs §6, decision 6).
// 6. ISOLATION. One failing EPROLO fulfilment cannot affect the CJ, BigBuy or manual
//    slices of the same customer order, because each supplier has its own SupplierOrder.

/** EPROLO virtual supplier id, or null if nothing has been imported yet. */
export async function eproloSupplierId(): Promise<string | null> {
  const s = await db.supplier.findFirst({ where: { user: { email: EPROLO_SUPPLIER_EMAIL } }, select: { id: true } });
  return s?.id ?? null;
}

export async function pushPendingEproloOrders(limit = 20): Promise<{ pushed: number; failed: number; skipped?: string }> {
  // The order API IS implemented; it is gated. Say which switch, not "not implemented".
  const gate = orderGateReason({
    configured: eproloConfigured(),
    contractReady: eproloContractReady(),
    ordersReady: eproloOrdersReady(),
  });
  if (gate) return { pushed: 0, failed: 0, skipped: gate };
  const supplierId = await eproloSupplierId();
  if (!supplierId) return { pushed: 0, failed: 0 };

  const pending = await db.supplierOrder.findMany({
    where: { supplierId, eproloOrderId: null, status: { in: ["PENDING", "ACCEPTED"] } },
    include: { order: true, items: true },
    take: limit,
  });

  let pushed = 0;
  let failed = 0;

  for (const so of pending) {
    try {
      // Map each line item's Olozzo variant to its EPROLO variant.
      const variantIds = so.items.map((i) => i.variantId).filter((v): v is string => Boolean(v));
      const maps = await db.eproloVariant.findMany({ where: { variantId: { in: variantIds } } });
      const mapping = new Map(maps.map((m) => [m.variantId, { epSku: m.epSku, epVariantId: m.epVariantId }]));
      const { lines, unmapped } = orderLines(so.items, mapping);

      if (unmapped.length > 0 || lines.length === 0) {
        failed++;
        await logEprolo(
          "order-push",
          "ERROR",
          `Fulfilment ${so.id} not submitted: no EPROLO variant mapping for ${unmapped.join(", ") || "any line"}. ` +
            `Submitting would ship the customer less than they paid for.`,
          { refId: so.id },
        );
        continue;
      }

      const o = so.order;
      const draft: EproloOrderDraft = {
        orderNumber: o.number,
        reference: so.id, // our fulfilment id = EPROLO's idempotency reference
        name: o.name,
        email: o.email,
        phone: o.phone ?? "",
        addressLine1: o.addressLine1,
        addressLine2: o.addressLine2 ?? "",
        city: o.city,
        postalCode: o.postalCode,
        country: o.country,
        lines,
      };

      const ack = await epSubmitOrder(draft);
      if (!ack?.epOrderId) {
        failed++;
        await logEprolo("order-push", "ERROR", `Fulfilment ${so.id}: EPROLO returned no order id; will retry`, { refId: so.id });
        continue;
      }

      // Stamp atomically; a concurrent run that already claimed it changes nothing.
      const claimed = await db.supplierOrder.updateMany({
        where: { id: so.id, eproloOrderId: null },
        data: {
          eproloOrderId: ack.epOrderId,
          eproloOrderStatus: ack.status ?? "CREATED",
          // Olozzo never charges the supplier automatically: flag it for a human.
          eproloPaymentStatus: ack.paymentStatus ?? "UNPAID_PENDING_BALANCE",
        },
      });
      if (claimed.count > 0) {
        pushed++;
        await logEprolo("order-push", "INFO", `EPROLO order ${ack.epOrderId} created for fulfilment ${so.id} (fund it in EPROLO)`, {
          refId: so.id,
        });
      } else {
        await logEprolo("order-push", "WARN", `Fulfilment ${so.id} was already claimed by another run; ignoring ${ack.epOrderId}`, {
          refId: so.id,
        });
      }
    } catch (err) {
      failed++;
      const msg = err instanceof Error ? err.message : "order push failed";
      await logEprolo("order-push", "ERROR", `Push failed for fulfilment ${so.id}: ${msg}`, { refId: so.id });
    }
  }

  return { pushed, failed };
}

/** Fallback tracking page for carriers Olozzo has no direct URL for. */
function eproloTrackingUrl(carrier: string, trackingNumber: string): string {
  return trackingUrlFor(carrier, trackingNumber) ?? `https://t.17track.net/en#nums=${encodeURIComponent(trackingNumber)}`;
}

/**
 * Pull EPROLO order status/tracking for open EPROLO fulfilments. When a tracking number
 * first appears, mark the fulfilment SHIPPED and send the customer the shipping email.
 *
 * The email is sent through the existing outbox, whose unique key guarantees one send
 * per fulfilment+tracking number however often this runs.
 */
export async function syncEproloTracking(limit = 30): Promise<{ updated: number; shipped: number; skipped?: string }> {
  const gate = orderGateReason({
    configured: eproloConfigured(),
    contractReady: eproloContractReady(),
    ordersReady: eproloOrdersReady(),
  });
  if (gate) return { updated: 0, shipped: 0, skipped: gate };
  const supplierId = await eproloSupplierId();
  if (!supplierId) return { updated: 0, shipped: 0 };

  const open = await db.supplierOrder.findMany({
    where: { supplierId, eproloOrderId: { not: null }, status: { in: ["PENDING", "ACCEPTED", "SHIPPED"] } },
    take: limit,
  });

  let updated = 0;
  let shipped = 0;

  for (const so of open) {
    try {
      const detail = await epFetchOrderStatus(so.eproloOrderId!);
      if (!detail) continue;
      const track = detail.trackingNumber?.trim();
      const carrier = detail.carrier?.trim() || "EPROLO";

      if (track && so.status !== "SHIPPED" && so.status !== "DELIVERED") {
        await db.supplierOrder.update({
          where: { id: so.id },
          data: {
            status: "SHIPPED",
            carrier,
            trackingNumber: track,
            trackingUrl: eproloTrackingUrl(carrier, track),
            shippedAt: new Date(),
            eproloOrderStatus: detail.status ?? "SHIPPED",
            ...(detail.paymentStatus ? { eproloPaymentStatus: detail.paymentStatus } : {}),
          },
        });
        shipped++;
        await notifyParcelShipped(so.id);
        await logEprolo("track-sync", "INFO", `Tracking ${track} (${carrier}) added for fulfilment ${so.id}`, { refId: so.id });
      } else if (detail.status && detail.status !== so.eproloOrderStatus) {
        await db.supplierOrder.update({
          where: { id: so.id },
          data: {
            eproloOrderStatus: detail.status,
            ...(detail.paymentStatus ? { eproloPaymentStatus: detail.paymentStatus } : {}),
          },
        });
        updated++;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "track sync failed";
      await logEprolo("track-sync", "ERROR", `Tracking sync failed for fulfilment ${so.id}: ${msg}`, { refId: so.id });
    }
  }

  return { updated, shipped };
}
