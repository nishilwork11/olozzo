import "server-only";
import { eproloContractReady, eproloOrdersReady } from "./api";
import { logEprolo } from "./log";
import { describeErrorCode, isSuccessCode, type EproloEnvelope } from "./parse";
import { eproloSign, eproloTimestamp } from "./sign";
import { db } from "@/lib/db";

// EPROLO HTTP transport: base URL, credential header, request throttle, timeout and
// error normalisation. Mirrors src/lib/bigbuy/client.ts.
//
// This module is complete — it is the plumbing, and it is independent of which
// endpoints EPROLO exposes. What it deliberately does NOT contain is any endpoint
// path or response shape; those live in api.ts (see that file's header).
//
// Auth, per EPROLO's "Encryption" page (API domain https://openapi.eprolo.com/):
//   1. the request carries an `apiKey` header;
//   2. `sign` = MD5(apiKey + timestamp + apiSecret), 32 hex chars, case-insensitive;
//   3. `timestamp` is the current time in milliseconds (13 digits), GMT+00, and must
//      be within 1 day of EPROLO's clock.
// EPROLO's own examples put `sign` and `timestamp` in the query string on both GET
// and POST, so they are appended to every URL here rather than sent as headers.
// There is no token exchange and nothing to cache.
//
// The key and secret are read inside the request, never at module scope, and never
// reach the browser.

const ACCOUNT_ID = "default";
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_BASE_URL = "https://openapi.eprolo.com";

export function eproloConfigured(): boolean {
  return Boolean(process.env.EPROLO_API_KEY && process.env.EPROLO_API_SECRET);
}

/** The integration only acts when it has BOTH a credential and an implemented api.ts. */
export function eproloReady(): boolean {
  return eproloConfigured() && eproloContractReady();
}

function baseUrl(): string {
  // EPROLO_API_BASE overrides it — point it at the test domain (https://opentest.eprolo.com)
  // while developing against EPROLO's sandbox credentials.
  const base = process.env.EPROLO_API_BASE?.trim() || DEFAULT_BASE_URL;
  return base.replace(/[/]$/, "");
}

export class EproloError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
    this.name = "EproloError";
  }
}

// ── request throttle ─────────────────────────────────────────────────────────
// EPROLO documents no rate limit, so be conservative: serialise calls with a minimum
// gap. Tune EPROLO_MIN_GAP_MS once the real limit is known (access request Q17).
let chain: Promise<unknown> = Promise.resolve();
let lastAt = 0;

function minGapMs(): number {
  const raw = Number(process.env.EPROLO_MIN_GAP_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 600;
}

function throttle<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(async () => {
    const wait = minGapMs() - (Date.now() - lastAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    try {
      return await fn();
    } finally {
      lastAt = Date.now();
    }
  });
  chain = run.catch(() => {});
  return run as Promise<T>;
}

function timeoutMs(): number {
  const raw = Number(process.env.EPROLO_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS;
}

/** The apiKey header plus the freshly signed query parameters every call must carry. */
function authParts(): { headers: Record<string, string>; query: Record<string, string> } {
  const apiKey = process.env.EPROLO_API_KEY?.trim();
  const apiSecret = process.env.EPROLO_API_SECRET?.trim();
  if (!apiKey) throw new EproloError("EPROLO_API_KEY is not configured");
  if (!apiSecret) throw new EproloError("EPROLO_API_SECRET is not configured");
  const timestamp = eproloTimestamp();
  return {
    headers: { apiKey, ContentType: "application/json" },
    query: { sign: eproloSign(apiKey, timestamp, apiSecret), timestamp },
  };
}

async function rawFetch<T>(path: string, init: RequestInit): Promise<T> {
  const { headers: authHeaders, query } = authParts();
  const sep = path.includes("?") ? "&" : "?";
  const url = `${baseUrl()}${path}${sep}${new URLSearchParams(query)}`;
  const signal = AbortSignal.timeout(timeoutMs());
  let res: Response;
  try {
    res = await throttle(() =>
      fetch(url, {
        ...init,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          ...authHeaders,
          ...(init.headers ?? {}),
        },
        cache: "no-store",
        signal,
      }),
    );
  } catch (err) {
    // Network-level failure (DNS, TLS, abort). fetch rejects opaquely, so name the host.
    const host = (() => {
      try {
        return new URL(url).host;
      } catch {
        return "EPROLO";
      }
    })();
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new EproloError(`EPROLO request to ${host} timed out after ${timeoutMs()}ms.`);
    }
    const detail = err instanceof Error && err.cause instanceof Error ? ` (${err.cause.message})` : "";
    throw new EproloError(`Could not reach EPROLO at ${host}${detail}.`);
  }

  const text = await res.text();
  if (res.status === 401 || res.status === 403) {
    throw new EproloError(
      `EPROLO rejected the credentials (HTTP ${res.status}). Check EPROLO_API_KEY and ` +
        `EPROLO_API_SECRET, and that this server's clock is within a day of UTC — the ` +
        `signature embeds a timestamp.`,
      res.status,
    );
  }
  if (res.status === 429) {
    throw new EproloError(`EPROLO rate limit hit (HTTP 429)${retryAfter(res)}`, 429);
  }
  if (!res.ok) {
    throw new EproloError(bodyMessage(text) || `EPROLO request failed (HTTP ${res.status})`, res.status);
  }
  if (!text) return undefined as T;

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new EproloError(`EPROLO returned a non-JSON response (HTTP ${res.status})`, res.status);
  }

  // EPROLO answers HTTP 200 even for application errors, carrying the outcome in an
  // envelope: { "code": "0", "msg": "success", "data": ... }. A non-zero code MUST
  // throw, or callers would treat a failure as an empty result.
  const envelope = body && typeof body === "object" && !Array.isArray(body) ? (body as EproloEnvelope) : null;
  if (envelope && envelope.code !== undefined) {
    if (!isSuccessCode(envelope.code)) {
      throw new EproloError(describeErrorCode(envelope.code, envelope.msg), Number(envelope.code) || undefined);
    }
    return envelope.data as T;
  }
  return body as T;
}

function retryAfter(res: Response): string {
  const h = res.headers.get("retry-after");
  return h ? `; retry after ${h}s` : "";
}

/** Pull a human message out of an error body, without echoing a whole HTML page. */
function bodyMessage(text: string): string | null {
  if (!text) return null;
  try {
    const body = JSON.parse(text) as { message?: string; msg?: string; error?: string; errors?: { message?: string }[] };
    if (body?.message) return body.message;
    if (body?.msg) return body.msg;
    if (body?.error) return body.error;
    if (Array.isArray(body?.errors) && body.errors[0]?.message) return body.errors[0].message;
  } catch {
    /* not JSON */
  }
  return text.slice(0, 300);
}

/** Authenticated GET. Empty params are dropped. */
export async function epGet<T>(path: string, params: Record<string, string | number | boolean | undefined> = {}): Promise<T> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === "" || v === false) continue;
    qs.set(k, String(v));
  }
  const suffix = qs.size > 0 ? `?${qs}` : "";
  return rawFetch<T>(`${path}${suffix}`, { method: "GET" });
}

/** Authenticated POST with a JSON body. */
export async function epPost<T>(path: string, payload: unknown): Promise<T> {
  return rawFetch<T>(path, { method: "POST", body: JSON.stringify(payload) });
}

// ── connection status (admin panel) ──────────────────────────────────────────

async function markStatus(status: string, lastError: string | null): Promise<void> {
  await db.eproloAccount.upsert({
    where: { id: ACCOUNT_ID },
    create: { id: ACCOUNT_ID, status, lastError, lastCheckAt: new Date() },
    update: { status, lastError, lastCheckAt: new Date() },
  });
}

/** Test the connection for the admin panel. Returns a plain result, never throws. */
export async function eproloTestConnection(): Promise<{ ok: boolean; message: string }> {
  if (!eproloConfigured()) {
    await markStatus("DISCONNECTED", "EPROLO_API_KEY/EPROLO_API_SECRET not configured");
    return { ok: false, message: "EPROLO_API_KEY and EPROLO_API_SECRET must both be set in the environment." };
  }
  if (!eproloContractReady()) {
    const message =
      'EPROLO is switched off. The API is implemented — set EPROLO_CONTRACT_READY="true" in .env and restart the ' +
      "server to enable the catalogue, import and stock sync. Order push has its own switch, EPROLO_ORDERS_ENABLED.";
    await markStatus("DISCONNECTED", "Switched off (EPROLO_CONTRACT_READY is not true)");
    return { ok: false, message };
  }
  try {
    const { epPing } = await import("./api");
    await epPing();
    await markStatus("CONNECTED", null);
    await logEprolo("auth", "INFO", "Connection test OK");
    return { ok: true, message: "Connected to EPROLO." };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    await markStatus("ERROR", message);
    await logEprolo("auth", "ERROR", `Connection test failed: ${message}`);
    return { ok: false, message };
  }
}

/** Current connection status for the admin panel. */
export async function eproloStatus() {
  const acc = await db.eproloAccount.findUnique({ where: { id: ACCOUNT_ID } });
  return {
    configured: eproloConfigured(),
    contractReady: eproloContractReady(),
    ordersReady: eproloOrdersReady(),
    baseUrl: baseUrl(),
    status: acc?.status ?? "DISCONNECTED",
    lastError: acc?.lastError ?? null,
    lastCheckAt: acc?.lastCheckAt ?? null,
  };
}
