import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { backToBrowse } from "./utils";

function form(fields: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

describe("backToBrowse", () => {
  it("keeps the store, the search and the page the admin was on", () => {
    const url = backToBrowse("/admin/cj/browse", form({ store: "s1", q: "bikini", page: "3" }), ["store", "q", "page"]);
    assert.equal(url, "/admin/cj/browse?store=s1&q=bikini&page=3");
  });

  it("drops keys the form did not carry", () => {
    assert.equal(backToBrowse("/admin/cj/browse", form({ store: "s1" }), ["store", "q", "page"]), "/admin/cj/browse?store=s1");
  });

  it("ignores keys that were submitted empty", () => {
    const url = backToBrowse("/admin/cj/browse", form({ store: "s1", q: "" }), ["store", "q"]);
    assert.equal(url, "/admin/cj/browse?store=s1");
  });

  it("returns the bare path when nothing is worth carrying", () => {
    assert.equal(backToBrowse("/admin/cj/browse", form({}), ["store", "q"]), "/admin/cj/browse");
  });

  it("escapes a search term that would otherwise break the query string", () => {
    const url = backToBrowse("/admin/cj/browse", form({ store: "s1", q: "t&t shirt" }), ["store", "q"]);
    assert.equal(url, "/admin/cj/browse?store=s1&q=t%26t+shirt");
  });

  it("only carries the keys it is asked for", () => {
    const url = backToBrowse("/admin/bigbuy/browse", form({ store: "s1", tax: "7", cat: "shoes" }), ["store", "tax"]);
    assert.equal(url, "/admin/bigbuy/browse?store=s1&tax=7");
  });
});
