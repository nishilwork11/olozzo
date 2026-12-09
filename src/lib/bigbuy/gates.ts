// May Olozzo tell BigBuy to ship? — the pure half.
//
// CJ and EPROLO both separate "can we talk to this supplier" from "may we create an order
// there". BigBuy did not: pushPendingBigBuyOrders ran whenever a key was configured, and the
// only thing between a freshly issued PRODUCTION key and real BigBuy orders being created
// was BIGBUY_SANDBOX — a base-URL setting, not a safety switch, and one that was set to
// "false" in the working .env while the integration had never made a single successful call.
//
// Creating a BigBuy order is irreversible and spends the prepaid balance, so it now needs
// its own deliberate switch, exactly like EPROLO_ORDERS_ENABLED. Default off.
//
// Note this cannot be enforced by pointing at the sandbox instead: api.sandbox.bigbuy.eu
// does not accept connections from here (DNS resolves, TCP times out), so "just use the
// sandbox" is not an available safety measure.
//
// No imports, so it is unit-tested without a database.

export type BigBuyOrderGates = {
  /** BIGBUY_API_KEY is present. */
  configured: boolean;
  /** BIGBUY_ORDERS_ENABLED — the deliberate switch for creating orders at BigBuy. */
  ordersEnabled: boolean;
  /** BIGBUY_SANDBOX — which host an enabled push would reach. */
  sandbox: boolean;
};

/** Why order push is skipped, or null when it is allowed. */
export function bigBuyOrderGateReason(gates: BigBuyOrderGates): string | null {
  if (!gates.configured) return "BigBuy is not configured (set BIGBUY_API_KEY)";
  if (!gates.ordersEnabled) {
    const where = gates.sandbox ? "the BigBuy sandbox" : "BigBuy PRODUCTION";
    return (
      `BigBuy order push is switched off (set BIGBUY_ORDERS_ENABLED="true"). ` +
      `Turning it on would create real orders at ${where}, funded from the prepaid balance.`
    );
  }
  return null;
}
