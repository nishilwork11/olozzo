// Why EPROLO order push is not running — the pure half.
//
// EPROLO's order API is IMPLEMENTED (src/lib/eprolo/api.ts: epSubmitOrder,
// epFetchOrderStatus) and was verified against EPROLO's sandbox: a real order id came
// back, the order stayed UNPAID, and Olozzo never funds it. It is switched off on purpose,
// because creating a supplier order is the one irreversible thing this integration does.
//
// "Switched off on purpose" and "not written yet" are very different things to tell an
// admin, and until now the code said the second: both the cron skip reason and the admin
// badge read "not implemented", left over from before the API existed. Anyone reading the
// cron output would conclude the integration was unfinished and go looking for work that
// is already done.
//
// So the reason is derived from the actual gates, and names the switch to flip. No imports,
// so it is unit-tested without a database.

export type EproloGates = {
  /** EPROLO_API_KEY and EPROLO_API_SECRET are both present. */
  configured: boolean;
  /** EPROLO_CONTRACT_READY — the master switch for every EPROLO call. */
  contractReady: boolean;
  /** EPROLO_ORDERS_ENABLED — the separate switch for order push and tracking. */
  ordersReady: boolean;
};

/** Why order push is skipped, or null when it is enabled. */
export function orderGateReason(gates: EproloGates): string | null {
  if (!gates.configured) {
    return "EPROLO is not configured (set EPROLO_API_KEY and EPROLO_API_SECRET)";
  }
  if (!gates.contractReady) {
    return 'EPROLO is switched off (set EPROLO_CONTRACT_READY="true")';
  }
  if (!gates.ordersReady) {
    return 'EPROLO order push is switched off (set EPROLO_ORDERS_ENABLED="true" once a sandbox order has been checked end to end)';
  }
  return null;
}

/** The admin panel's one-word state for the order API. */
export function orderApiLabel(gates: EproloGates): "Enabled" | "Switched off" | "Not configured" {
  if (!gates.configured) return "Not configured";
  return gates.ordersReady ? "Enabled" : "Switched off";
}
