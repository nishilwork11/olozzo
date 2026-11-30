import { createHash } from "node:crypto";

// EPROLO request signing, per their "Encryption" page. Kept free of `server-only`,
// DB and network access so it can be unit-tested directly (see sign.test.ts).
//
//   sign      = MD5(apiKey + timestamp + apiSecret) — 32 hex chars, case-insensitive
//   timestamp = current time in milliseconds (13 digits), GMT+00, valid for 1 day
//
// Both are sent as query parameters on every request; the apiKey also goes in a header.

/** `sign` for one request. */
export function eproloSign(apiKey: string, timestamp: string, apiSecret: string): string {
  return createHash("md5").update(`${apiKey}${timestamp}${apiSecret}`).digest("hex");
}

/**
 * A fresh `timestamp`. Date.now() is already epoch-ms in UTC, which is what EPROLO
 * means by GMT+00 — no local-timezone adjustment is wanted here.
 */
export function eproloTimestamp(): string {
  return String(Date.now());
}
