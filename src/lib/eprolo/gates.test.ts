import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { orderApiLabel, orderGateReason } from "./gates";

// The EPROLO order API has been implemented since 2026-11; before that it was a stub, and
// the "not implemented yet" copy from those days stayed behind in the skip reason and the
// admin badge. It told anyone reading the cron output or the admin page that the work was
// unfinished, when in fact it was finished and deliberately switched off.

describe("orderGateReason", () => {
  it("has nothing to say when order push is enabled", () => {
    assert.equal(orderGateReason({ configured: true, contractReady: true, ordersReady: true }), null);
  });

  it("names the missing credentials when EPROLO is not configured", () => {
    const reason = orderGateReason({ configured: false, contractReady: false, ordersReady: false });
    assert.match(reason!, /EPROLO_API_KEY/);
  });

  it("names the product switch when the whole integration is off", () => {
    const reason = orderGateReason({ configured: true, contractReady: false, ordersReady: false });
    assert.match(reason!, /EPROLO_CONTRACT_READY/);
  });

  it("names the order switch when only order push is off", () => {
    const reason = orderGateReason({ configured: true, contractReady: true, ordersReady: false });
    assert.match(reason!, /EPROLO_ORDERS_ENABLED/);
  });

  it("never claims the order API is unimplemented, whatever the gate", () => {
    for (const contractReady of [true, false]) {
      for (const ordersReady of [true, false]) {
        for (const configured of [true, false]) {
          const reason = orderGateReason({ configured, contractReady, ordersReady });
          if (reason) assert.doesNotMatch(reason, /not implemented|unimplemented/i);
        }
      }
    }
  });
});

describe("orderApiLabel", () => {
  it("says enabled when order push is on", () => {
    assert.equal(orderApiLabel({ configured: true, contractReady: true, ordersReady: true }), "Enabled");
  });

  it("says switched off — not unimplemented — when the switch is off", () => {
    assert.equal(orderApiLabel({ configured: true, contractReady: true, ordersReady: false }), "Switched off");
  });

  it("says not configured when there are no credentials", () => {
    assert.equal(orderApiLabel({ configured: false, contractReady: false, ordersReady: false }), "Not configured");
  });
});
