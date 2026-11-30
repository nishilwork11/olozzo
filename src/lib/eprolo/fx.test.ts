import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { eproloCostToEurCents, eproloQuotesEur, usdToEurCents } from "./fx";

const KEYS = ["EPROLO_CURRENCY", "EPROLO_USD_TO_EUR", "EPROLO_FX_BUFFER"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("usdToEurCents", () => {
  it("converts at the configured rate with the configured buffer", () => {
    process.env.EPROLO_USD_TO_EUR = "0.90";
    process.env.EPROLO_FX_BUFFER = "0.10";
    // 10 USD × 0.90 × 1.10 = 9.90 EUR
    assert.equal(usdToEurCents(10), 990);
  });

  it("falls back to sane defaults when env is unset or nonsense", () => {
    process.env.EPROLO_USD_TO_EUR = "not-a-number";
    delete process.env.EPROLO_FX_BUFFER;
    // 10 × 0.92 × 1.03 = 9.476 → 948 cents
    assert.equal(usdToEurCents(10), 948);
  });

  it("refuses a negative or zero rate rather than inverting prices", () => {
    process.env.EPROLO_USD_TO_EUR = "-2";
    assert.equal(usdToEurCents(10), 948, "negative rate falls back to the default");
  });

  it("returns 0 for junk input instead of NaN cents", () => {
    assert.equal(usdToEurCents(0), 0);
    assert.equal(usdToEurCents(-5), 0);
    assert.equal(usdToEurCents(Number.NaN), 0);
    assert.equal(usdToEurCents(Number.POSITIVE_INFINITY), 0);
  });
});

describe("eproloCostToEurCents", () => {
  it("applies no conversion when EPROLO quotes EUR", () => {
    process.env.EPROLO_CURRENCY = "eur";
    assert.equal(eproloQuotesEur(), true);
    assert.equal(eproloCostToEurCents(8.5), 850);
  });

  it("converts when EPROLO quotes USD (the default assumption)", () => {
    delete process.env.EPROLO_CURRENCY;
    process.env.EPROLO_USD_TO_EUR = "0.90";
    process.env.EPROLO_FX_BUFFER = "0";
    assert.equal(eproloQuotesEur(), false);
    assert.equal(eproloCostToEurCents(10), 900);
  });

  it("rounds to whole cents, never fractional", () => {
    process.env.EPROLO_CURRENCY = "EUR";
    assert.equal(eproloCostToEurCents(1.006), 101);
    assert.equal(eproloCostToEurCents(1.004), 100);
    // 1.005 * 100 is 100.4999… in IEEE 754, so it rounds down. Documented, not a bug:
    // a half-cent either way cannot matter once the store markup is applied.
    assert.equal(eproloCostToEurCents(1.005), 100);
    assert.equal(Number.isInteger(eproloCostToEurCents(3.333)), true);
  });

  it("returns 0 for a missing or invalid price so the importer can refuse the product", () => {
    assert.equal(eproloCostToEurCents(0), 0);
    assert.equal(eproloCostToEurCents(Number.NaN), 0);
  });
});
