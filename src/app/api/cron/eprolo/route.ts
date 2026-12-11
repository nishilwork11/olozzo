import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { recordCronRun } from "@/lib/cron-health.server";
import { eproloContractReady } from "@/lib/eprolo/api";
import { crawlEproloCatalogForCron } from "@/lib/eprolo/catalog";
import { eproloConfigured } from "@/lib/eprolo/client";
import { pushPendingEproloOrders, syncEproloTracking } from "@/lib/eprolo/orders";
import { syncEproloCatalog } from "@/lib/eprolo/sync";

// EPROLO background jobs: forward paid orders to EPROLO, pull tracking, refresh cost/stock,
// and walk a few more pages of the EPROLO catalogue into the local snapshot.
// Guarded by the same CRON_SECRET as /api/cron/cj, /api/cron/bigbuy and /api/cron/payments.
// Call every 15–30 min, e.g. via Vercel Cron:
//   { "crons": [{ "path": "/api/cron/eprolo", "schedule": "*/20 * * * *" }] }
//   curl -fsS -H "Authorization: Bearer $CRON_SECRET" https://<your-domain>/api/cron/eprolo
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 501 });
  if (!sameSecret(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  // Heartbeat FIRST, before any gate: the admin page uses it to answer "is anything calling
  // this endpoint at all?", which stays true even on a tick that goes on to skip.
  await recordCronRun("eprolo", "Cron tick");

  if (!eproloConfigured()) return NextResponse.json({ skipped: "EPROLO not configured" });
  if (!eproloContractReady()) {
    // Inert until the integration is switched on; see .env.example.
    return NextResponse.json({ skipped: "EPROLO is switched off (EPROLO_CONTRACT_READY is not true)" });
  }

  // Run sequentially: they all share the EPROLO request throttle anyway. The catalogue
  // crawl goes LAST and on purpose: it is the only job here with no deadline, so the jobs
  // a customer is waiting on (order push, tracking, stock) get the tick's time first.
  const orders = await pushPendingEproloOrders();
  const tracking = await syncEproloTracking();
  const catalog = await syncEproloCatalog();
  const catalogCrawl = await crawlEproloCatalogForCron();
  return NextResponse.json({ orders, tracking, catalog, catalogCrawl });
}

function sameSecret(given: string, expected: string): boolean {
  const hash = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(hash(given), hash(expected));
}
