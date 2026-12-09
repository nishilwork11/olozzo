import { AlarmClockOff, CheckCircle2 } from "lucide-react";
import { Card } from "@/components/ui";
import { cronHealth } from "@/lib/cron-health";
import { type CronSupplier, lastCronRunAt } from "@/lib/cron-health.server";

// "Are the background jobs actually running?" for the supplier admin pages.
//
// Everything a supplier integration does after checkout — forwarding the paid order,
// pulling tracking back, refreshing costs and stock — happens only when something OUTSIDE
// Olozzo calls /api/cron/<supplier> on a schedule. Nothing in the repository sets that up,
// so on a given deployment it may never have been configured, and until now the app gave
// no sign: orders would simply sit unforwarded while every page looked healthy.
//
// The cron routes leave a heartbeat on each tick; this reads the latest one back and says
// so plainly, including the exact command to fix it.

export async function CronStatus({ supplier, path }: { supplier: CronSupplier; path: string }) {
  const health = cronHealth(await lastCronRunAt(supplier));

  if (health.state === "ok") {
    return (
      <p className="mb-6 flex items-center gap-2 text-xs text-ink-500">
        <CheckCircle2 size={14} className="shrink-0 text-emerald-600" />
        {health.detail}
      </p>
    );
  }

  return (
    <Card className="mb-6 border-amber-200 bg-amber-50 p-5">
      <div className="flex items-start gap-3">
        <AlarmClockOff className="mt-0.5 shrink-0 text-amber-600" size={20} />
        <div className="text-sm">
          <p className="font-semibold text-amber-900">Background jobs are not running</p>
          <p className="mt-1 text-amber-800">
            {health.detail} Until something calls this endpoint on a schedule, paid orders are not forwarded to the
            supplier, tracking numbers never arrive, and costs and stock are never refreshed.
          </p>
          <p className="mt-2 text-amber-800">
            Add this to the server&apos;s crontab (every 20 minutes), using the <code className="rounded bg-amber-100 px-1">CRON_SECRET</code>{" "}
            from your environment:
          </p>
          <pre className="mt-2 overflow-x-auto rounded bg-amber-100 p-2 text-xs text-amber-900">
            {`*/20 * * * * curl -fsS -H "Authorization: Bearer $CRON_SECRET" https://olozzo.com${path} >/dev/null`}
          </pre>
        </div>
      </div>
    </Card>
  );
}
