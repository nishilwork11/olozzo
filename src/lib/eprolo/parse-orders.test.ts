import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { orderStatusLabel, parseOrderId, parseOrderList, parseOrderStatus, parseTracking, paymentStatusLabel } from "./parse";

// Fixture from the "Get Order List" Return Example in EPROLO's API document, trimmed to
// the fields under test. Note `orderid` (EPROLO's id) vs `order_id` (ours) — confusing
// them would make every tracking lookup miss.
const SHIPPED_ORDER = {
  order_id: "6666666742",
  order_no: "667",
  orderid: "9200522171302265680932964",
  status: 6,
  currency: "USD",
  ship_method: null,
  shiptime: "10-20 days",
  logistics: [
    {
      orderid: "9200607223000771680937909",
      tracking_number: "NU099835706GB",
      tracking_company: "4PX",
      createtime: "2020-06-08 12:16:10.0",
      stock_status: "1",
      stock_time: null,
      tracking_url: "https://t.17track.net/en#nums=NU099835706GB&fc=190094",
      line_items_ids: ["2200607223000771680933509"],
    },
  ],
};

describe("orderStatusLabel", () => {
  it("maps every status the document lists", () => {
    assert.equal(orderStatusLabel(1), "UNPAID");
    assert.equal(orderStatusLabel(2), "PAID");
    assert.equal(orderStatusLabel(3), "REFUNDED");
    assert.equal(orderStatusLabel(4), "SOURCING");
    assert.equal(orderStatusLabel(6), "SHIPPED");
    assert.equal(orderStatusLabel(7), "PARTIALLY_DELIVERED");
    assert.equal(orderStatusLabel(8), "CANCELLED");
  });

  it("does NOT invent a meaning for 5, which the document skips", () => {
    assert.equal(orderStatusLabel(5), "STATUS_5");
  });

  it("passes any other unknown code through rather than guessing", () => {
    assert.equal(orderStatusLabel(99), "STATUS_99");
  });

  it("returns null when there is no status at all", () => {
    assert.equal(orderStatusLabel(undefined), null);
    assert.equal(orderStatusLabel(null), null);
  });

  it("accepts a numeric string, since EPROLO quotes numbers inconsistently", () => {
    assert.equal(orderStatusLabel("6"), "SHIPPED");
  });
});

describe("paymentStatusLabel", () => {
  it("treats status 1 as unpaid, needing a human to fund it", () => {
    assert.equal(paymentStatusLabel(1), "UNPAID_PENDING_BALANCE");
  });

  it("treats a paid or later status as funded", () => {
    assert.equal(paymentStatusLabel(2), "FUNDED");
    assert.equal(paymentStatusLabel(6), "FUNDED");
  });

  it("says UNKNOWN rather than guessing when there is no status", () => {
    assert.equal(paymentStatusLabel(null), "UNKNOWN");
  });
});

describe("parseOrderId", () => {
  it("takes `orderid` (EPROLO's), NOT `order_id` (ours)", () => {
    assert.equal(parseOrderId(SHIPPED_ORDER), "9200522171302265680932964");
  });

  it("returns null when EPROLO gave no id, so the push is treated as failed", () => {
    assert.equal(parseOrderId({ order_id: "ours-only" }), null);
    assert.equal(parseOrderId(null), null);
  });
});

describe("parseTracking", () => {
  it("reads carrier, number and url from the logistics array", () => {
    const t = parseTracking(SHIPPED_ORDER);
    assert.equal(t.carrier, "4PX");
    assert.equal(t.trackingNumber, "NU099835706GB");
    assert.match(t.trackingUrl ?? "", /17track/);
  });

  it("returns nulls when nothing has shipped yet", () => {
    assert.deepEqual(parseTracking({ logistics: [] }), { carrier: null, trackingNumber: null, trackingUrl: null });
    assert.deepEqual(parseTracking({}), { carrier: null, trackingNumber: null, trackingUrl: null });
  });

  it("ignores a logistics entry that carries no tracking number", () => {
    const t = parseTracking({ logistics: [{ tracking_company: "4PX", tracking_number: null }] });
    assert.equal(t.trackingNumber, null);
    assert.equal(t.carrier, null);
  });

  it("picks the most recent shipment when an order ships in parts", () => {
    const t = parseTracking({
      logistics: [
        { tracking_number: "OLD", tracking_company: "A", createtime: "2020-06-01 10:00:00.0" },
        { tracking_number: "NEW", tracking_company: "B", createtime: "2020-06-08 12:16:10.0" },
      ],
    });
    assert.equal(t.trackingNumber, "NEW");
    assert.equal(t.carrier, "B");
  });
});

describe("parseOrderStatus", () => {
  it("normalises the documented shipped order", () => {
    const s = parseOrderStatus(SHIPPED_ORDER);
    assert.deepEqual(s, {
      status: "SHIPPED",
      carrier: "4PX",
      trackingNumber: "NU099835706GB",
      trackingUrl: "https://t.17track.net/en#nums=NU099835706GB&fc=190094",
      paymentStatus: "FUNDED",
    });
  });

  it("returns null for a non-object", () => {
    assert.equal(parseOrderStatus(null), null);
    assert.equal(parseOrderStatus("nope"), null);
  });
});

describe("parseOrderList", () => {
  it('unwraps Get Order List\'s { total, list: [...] }, which differs from the product endpoints', () => {
    const orders = parseOrderList({ total: 1, list: [SHIPPED_ORDER] });
    assert.equal(orders.length, 1);
    assert.equal(orders[0].orderid, "9200522171302265680932964");
  });

  it("accepts New Order's single object, which is not wrapped in a list", () => {
    const orders = parseOrderList(SHIPPED_ORDER);
    assert.equal(orders.length, 1);
    assert.equal(parseOrderId(orders[0]), "9200522171302265680932964");
  });

  it("accepts a bare array too", () => {
    assert.equal(parseOrderList([SHIPPED_ORDER]).length, 1);
  });

  it("returns an empty list for nothing", () => {
    assert.deepEqual(parseOrderList(null), []);
    assert.deepEqual(parseOrderList({ total: 0, list: [] }), []);
  });
});
