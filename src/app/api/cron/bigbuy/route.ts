import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { recordCronRun } from "@/lib/cron-health.server";
import { crawlBigBuyCatalogForCron } from "@/lib/bigbuy/catalog";
import { bigBuyConfigured } from "@/lib/bigbuy/client";
import { pushPendingBigBuyOrders, syncBigBuyTracking } from "@/lib/bigbuy/orders";
import { syncBigBuyCatalog } from "@/lib/bigbuy/sync";

// BigBuy background jobs: forward paid orders to BigBuy, pull tracking, refresh cost/stock on
// imported products, and load one more first-level category into the browsable snapshot.
// Guarded by the same CRON_SECRET as /api/cron/cj and /api/cron/payments. Call every 15–30 min,
// e.g. via Vercel Cron:
//   { "crons": [{ "path": "/api/cron/bigbuy", "schedule": "*/20 * * * *" }] }
//   curl -fsS -H "Authorization: Bearer $CRON_SECRET" https://<your-domain>/api/cron/bigbuy
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 501 });
  if (!sameSecret(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  // Heartbeat FIRST, before any gate: the admin page uses it to answer "is anything calling
  // this endpoint at all?", which stays true even on a tick that goes on to skip.
  await recordCronRun("bigbuy", "Cron tick");

  if (!bigBuyConfigured()) return NextResponse.json({ skipped: "BigBuy not configured" });

  // Run sequentially: they all share the BigBuy request throttle anyway. The catalogue
  // crawl goes LAST and on purpose: it is the only job here with no deadline, so the jobs
  // a customer is waiting on (order push, tracking, stock) get the tick's time first.
  const orders = await pushPendingBigBuyOrders();
  const tracking = await syncBigBuyTracking();
  const catalog = await syncBigBuyCatalog();
  const catalogCrawl = await crawlBigBuyCatalogForCron();
  return NextResponse.json({ orders, tracking, catalog, catalogCrawl });
}

function sameSecret(given: string, expected: string): boolean {
  const hash = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(hash(given), hash(expected));
}
