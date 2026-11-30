import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { eproloSign, eproloTimestamp } from "./sign";

describe("eproloSign", () => {
  it("is the MD5 of apiKey + timestamp + apiSecret", () => {
    const expected = createHash("md5").update("KEY1589522227553SECRET").digest("hex");
    assert.equal(eproloSign("KEY", "1589522227553", "SECRET"), expected);
  });

  it("returns 32 lowercase hex characters", () => {
    assert.match(eproloSign("abc", "1589522227553", "def"), /^[0-9a-f]{32}$/);
  });

  it("changes when the timestamp changes", () => {
    assert.notEqual(eproloSign("abc", "1589522227553", "def"), eproloSign("abc", "1589522227554", "def"));
  });

  it("does not confuse the key and the secret", () => {
    assert.notEqual(eproloSign("abc", "1589522227553", "def"), eproloSign("def", "1589522227553", "abc"));
  });
});

describe("eproloTimestamp", () => {
  it("is 13-digit epoch milliseconds", () => {
    assert.match(eproloTimestamp(), /^\d{13}$/);
  });

  it("is UTC-based, within a second of Date.now()", () => {
    assert.ok(Math.abs(Number(eproloTimestamp()) - Date.now()) < 1000);
  });
});
