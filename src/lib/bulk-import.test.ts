import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BULK_LIMIT, bulkSummary, CJ_BULK_LIMIT, parseSelection, preTicked, retryQuery } from "./bulk-import";

// Admins had to import supplier products one at a time: every browse card carried its own
// form and its own redirect, so fifty products meant fifty clicks and fifty page reloads.
// This is the shared decision layer behind the three suppliers' batch actions.

describe("parseSelection", () => {
  it("keeps the selected ids in the order they were offered", () => {
    assert.deepEqual(parseSelection(["a", "b", "c"]).ids, ["a", "b", "c"]);
  });

  it("drops blanks and whitespace, which an unticked box can still submit", () => {
    assert.deepEqual(parseSelection(["a", "", "  ", "b"]).ids, ["a", "b"]);
  });

  it("de-duplicates, so one product cannot be imported twice in a batch", () => {
    assert.deepEqual(parseSelection(["a", "b", "a"]).ids, ["a", "b"]);
  });

  it("reports nothing selected rather than importing nothing silently", () => {
    const sel = parseSelection([]);
    assert.equal(sel.ids.length, 0);
    assert.match(sel.error!, /select/i);
  });

  it("caps an oversized batch instead of holding the request open for ever", () => {
    const many = Array.from({ length: BULK_LIMIT + 10 }, (_, i) => `p${i}`);
    const sel = parseSelection(many);
    assert.equal(sel.ids.length, BULK_LIMIT);
    assert.match(sel.skippedNotice!, new RegExp(String(BULK_LIMIT)));
  });

  it("has no cap notice for a batch within the limit", () => {
    assert.equal(parseSelection(["a"]).skippedNotice, undefined);
  });
});

describe("bulkSummary", () => {
  const ok = (id: string) => ({ id, ok: true as const });
  const bad = (id: string, error: string) => ({ id, ok: false as const, error });

  it("counts a clean batch", () => {
    const s = bulkSummary([ok("a"), ok("b")]);
    assert.equal(s.succeeded, 2);
    assert.equal(s.failed, 0);
    assert.equal(s.kind, "ok");
    assert.match(s.message, /2/);
  });

  it("reports a partial batch as an error, not a success", () => {
    const s = bulkSummary([ok("a"), bad("b", "already imported")]);
    assert.equal(s.succeeded, 1);
    assert.equal(s.failed, 1);
    assert.equal(s.kind, "error");
    assert.deepEqual(s.failedIds, ["b"]);
  });

  it("names the reasons so the admin need not hunt the log", () => {
    const s = bulkSummary([bad("b", "EPROLO refused this product")]);
    assert.match(s.message, /EPROLO refused this product/);
  });

  it("groups one repeated reason rather than printing it per product", () => {
    const s = bulkSummary([bad("a", "out of stock"), bad("b", "out of stock"), bad("c", "out of stock")]);
    assert.equal(s.message.match(/out of stock/g)?.length, 1);
    assert.match(s.message, /3/);
  });

  it("carries the cap notice through to the admin", () => {
    const s = bulkSummary([ok("a")], "only the first 25 were imported");
    assert.match(s.message, /only the first 25 were imported/);
  });
});

describe("retryQuery", () => {
  it("lists the failures so a retry imports only those", () => {
    assert.equal(retryQuery(["a", "b"]), "a,b");
  });

  it("is empty when nothing failed, so no retry control is offered", () => {
    assert.equal(retryQuery([]), "");
  });
});

describe("per-supplier batch limits", () => {
  it("caps a CJ batch lower than the others, because a CJ import is far slower", () => {
    assert.ok(CJ_BULK_LIMIT < BULK_LIMIT, "CJ's limit must be the smaller one");
  });

  it("honours a supplier's own limit when capping", () => {
    const many = Array.from({ length: 30 }, (_, i) => `p${i}`);
    assert.equal(parseSelection(many, CJ_BULK_LIMIT).ids.length, CJ_BULK_LIMIT);
  });

  it("reports the supplier's own limit in the notice, not the default", () => {
    const many = Array.from({ length: 30 }, (_, i) => `p${i}`);
    assert.match(parseSelection(many, CJ_BULK_LIMIT).skippedNotice!, new RegExp(String(CJ_BULK_LIMIT)));
  });
});

describe("preTicked", () => {
  it("ticks every eligible product when the page fits in one batch", () => {
    assert.deepEqual([...preTicked(["a", "b"], 10)].sort(), ["a", "b"]);
  });

  it("ticks only as many as the batch can actually import", () => {
    const ids = Array.from({ length: 20 }, (_, i) => `p${i}`);
    assert.equal(preTicked(ids, 10).size, 10);
  });

  it("ticks the first ones on the page, in the order shown", () => {
    assert.deepEqual([...preTicked(["a", "b", "c"], 2)], ["a", "b"]);
  });

  it("ticks nothing when there is nothing eligible", () => {
    assert.equal(preTicked([], 10).size, 0);
  });
});
