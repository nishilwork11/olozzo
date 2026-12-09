import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bigBuyOrderGateReason } from "./gates";

// BigBuy had no order switch of its own. Whether a paid order reached BigBuy depended only
// on whether a key happened to work, and BIGBUY_SANDBOX — a base-URL setting — was the only
// thing standing between a fresh production key and real orders being created on it. EPROLO
// already separates "can talk to the supplier" from "may tell the supplier to ship"; this
// gives BigBuy the same guard.

describe("bigBuyOrderGateReason", () => {
  it("lets orders through when configured and explicitly enabled", () => {
    assert.equal(bigBuyOrderGateReason({ configured: true, ordersEnabled: true, sandbox: false }), null);
  });

  it("names the missing key when BigBuy is not configured", () => {
    const reason = bigBuyOrderGateReason({ configured: false, ordersEnabled: true, sandbox: true });
    assert.match(reason!, /BIGBUY_API_KEY/);
  });

  it("refuses to push until the order switch is turned on", () => {
    const reason = bigBuyOrderGateReason({ configured: true, ordersEnabled: false, sandbox: true });
    assert.match(reason!, /BIGBUY_ORDERS_ENABLED/);
  });

  it("still refuses on production, where an unverified push costs real money", () => {
    const reason = bigBuyOrderGateReason({ configured: true, ordersEnabled: false, sandbox: false });
    assert.match(reason!, /BIGBUY_ORDERS_ENABLED/);
  });

  it("says which environment an enabled push would reach, so nobody is surprised", () => {
    assert.equal(bigBuyOrderGateReason({ configured: true, ordersEnabled: true, sandbox: true }), null);
  });
});
