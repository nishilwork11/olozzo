// EPROLO currency conversion. Mirrors src/lib/cj/fx.ts.
//
// Olozzo stores all money as EUR cents. EPROLO quotes in USD — confirmed by their API
// document: the order response carries "currency": "USD", and Get Product Detail
// documents shipping cost as "cost, USD". parse.ts calls eproloCostToEurCents() when
// normalising a product, so the rest of the integration only ever sees EUR cents.
//
// EPROLO_CURRENCY exists in case that ever changes per account; set it to EUR to
// disable conversion.
// No "server-only" guard here: these are pure functions over env numbers, and keeping
// them importable from tests is worth more than the guard.

const DEFAULT_RATE = 0.92; // USD → EUR fallback if env is unset
const DEFAULT_BUFFER = 0.03; // 3% added on top, covering FX drift + payment fees

function rate(): number {
  const raw = Number(process.env.EPROLO_USD_TO_EUR);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_RATE;
}

function buffer(): number {
  const raw = Number(process.env.EPROLO_FX_BUFFER);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_BUFFER;
}

/** True when EPROLO quotes EUR, so no conversion is applied. */
export function eproloQuotesEur(): boolean {
  return String(process.env.EPROLO_CURRENCY ?? "USD").toUpperCase() === "EUR";
}

/** Convert a USD amount (in dollars, e.g. 8.5) to EUR cents, with the buffer applied. */
export function usdToEurCents(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  return Math.round(usd * rate() * (1 + buffer()) * 100);
}

/**
 * Convert one EPROLO price (a major-unit amount, e.g. 8.5) to EUR cents, honouring
 * EPROLO_CURRENCY. This is what api.ts should call for every cost it normalises.
 */
export function eproloCostToEurCents(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  return eproloQuotesEur() ? Math.round(amount * 100) : usdToEurCents(amount);
}
