import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CHOOSE_STORE_LABEL, importSuccessMessage, missingHouseStoreMessage, storeOptions } from "./import-target";

const live = { id: "s1", name: "Urban Nest", slug: "urban-nest", published: true, listed: true };
const dark = { id: "s2", name: "Glow & Go", slug: "glow-and-go", published: false, listed: false };
// Published, but the shop lists only the house store, so nothing here reaches a shopper.
const unlisted = { id: "s3", name: "Urban Nest", slug: "urban-nest", published: true, listed: false };

describe("storeOptions", () => {
  it("puts an empty placeholder first so nothing is selected by default", () => {
    const opts = storeOptions([live]);
    assert.deepEqual(opts[0], { value: "", label: CHOOSE_STORE_LABEL });
  });

  it("labels a store with its name and storefront path", () => {
    assert.deepEqual(storeOptions([live])[1], { value: "s1", label: "Urban Nest — /s/urban-nest" });
  });

  it("marks an unpublished store as offline", () => {
    assert.equal(storeOptions([dark])[1].label, "Glow & Go — /s/glow-and-go (offline)");
  });

  it("marks a published store the shop does not list", () => {
    assert.equal(storeOptions([unlisted])[1].label, "Urban Nest — /s/urban-nest (not shown on the shop)");
  });

  it("returns only the placeholder when there are no stores", () => {
    assert.equal(storeOptions([]).length, 1);
  });
});

describe("importSuccessMessage", () => {
  it("names the store it imported into", () => {
    assert.equal(importSuccessMessage(live), "Imported into Urban Nest.");
  });

  it("warns that an offline store will not show the product", () => {
    assert.equal(
      importSuccessMessage(dark),
      "Imported into Glow & Go — that store is offline, so the product is not visible on the shop yet.",
    );
  });

  it("warns when the store is live but the shop lists only the house store", () => {
    assert.equal(
      importSuccessMessage(unlisted),
      "Imported into Urban Nest — the shop currently lists only the olozzo house store, so this product will not appear on it.",
    );
  });
});

describe("missingHouseStoreMessage", () => {
  it("names the missing store and says what to do", () => {
    assert.equal(missingHouseStoreMessage("olozzo"), 'Store "olozzo" not found. Choose a store to import into.');
  });
});
