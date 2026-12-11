import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { pickNextTaxonomy, taxonomyRefreshDays } from "./catalog-schedule";

const now = new Date("2026-12-08T12:00:00Z");
const daysAgo = (n: number) => new Date(now.getTime() - n * 24 * 60 * 60 * 1000);
const opts = { now, refreshDays: 14 };
const taxonomies = [{ id: 1 }, { id: 2 }, { id: 3 }];

describe("pickNextTaxonomy", () => {
  it("pulls the first taxonomy when nothing has been pulled yet", () => {
    assert.deepEqual(pickNextTaxonomy(taxonomies, [], opts), { pull: 1 });
  });

  it("works through the taxonomies that have never been pulled, in order", () => {
    const pulled = [{ taxonomy: 1, lastSeenAt: daysAgo(1) }];
    assert.deepEqual(pickNextTaxonomy(taxonomies, pulled, opts), { pull: 2 });
  });

  it("prefers an unpulled taxonomy over refreshing a stale one", () => {
    const pulled = [
      { taxonomy: 1, lastSeenAt: daysAgo(400) },
      { taxonomy: 3, lastSeenAt: daysAgo(1) },
    ];
    assert.deepEqual(pickNextTaxonomy(taxonomies, pulled, opts), { pull: 2 });
  });

  it("stops once every taxonomy is cached and fresh", () => {
    const pulled = taxonomies.map((t) => ({ taxonomy: t.id, lastSeenAt: daysAgo(1) }));
    const plan = pickNextTaxonomy(taxonomies, pulled, opts);
    assert.equal(plan.pull, null);
  });

  it("refreshes the stalest taxonomy once they are all cached and one has aged out", () => {
    const pulled = [
      { taxonomy: 1, lastSeenAt: daysAgo(20) },
      { taxonomy: 2, lastSeenAt: daysAgo(30) },
      { taxonomy: 3, lastSeenAt: daysAgo(1) },
    ];
    assert.deepEqual(pickNextTaxonomy(taxonomies, pulled, opts), { pull: 2 });
  });

  it("never refreshes when refreshing is switched off", () => {
    const pulled = taxonomies.map((t) => ({ taxonomy: t.id, lastSeenAt: daysAgo(900) }));
    assert.equal(pickNextTaxonomy(taxonomies, pulled, { now, refreshDays: 0 }).pull, null);
  });

  it("says so when BigBuy returns no taxonomies at all", () => {
    const plan = pickNextTaxonomy([], [], opts);
    assert.equal(plan.pull, null);
    assert.match("reason" in plan ? plan.reason : "", /no taxonomies/i);
  });

  it("ignores cached rows for taxonomies BigBuy no longer lists", () => {
    const pulled = [{ taxonomy: 99, lastSeenAt: daysAgo(1) }];
    assert.deepEqual(pickNextTaxonomy(taxonomies, pulled, opts), { pull: 1 });
  });
});

describe("taxonomyRefreshDays", () => {
  it("defaults to a fortnight, because a taxonomy pull is six API calls", () => {
    assert.equal(taxonomyRefreshDays(undefined), 14);
  });

  it("takes an admin's number, clamped, and allows zero to switch refreshing off", () => {
    assert.equal(taxonomyRefreshDays("30"), 30);
    assert.equal(taxonomyRefreshDays("0"), 0);
    assert.equal(taxonomyRefreshDays("9999"), 365);
  });
});
