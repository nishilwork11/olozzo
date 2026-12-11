import "server-only";
import { CRON_HEARTBEAT_KIND } from "./cron-health";
import { db } from "@/lib/db";

// The database half of cron-health: each supplier's cron route leaves a heartbeat, and its
// admin page reads the latest one back. Written to the existing per-supplier *SyncLog
// tables under kind = "cron", so this needs no schema change and no migration on live.
//
// Each operation switches on the supplier rather than picking a delegate up front: Prisma's
// model delegates are separate types, and a union of them is not callable.

export type CronSupplier = "cj" | "bigbuy" | "eprolo";

/**
 * Record that the cron endpoint was called. Written on EVERY authorised tick, including
 * one that skips because the supplier is not configured — the question this answers is
 * "is anything calling us at all?", which is the failure that otherwise goes unnoticed.
 *
 * Never throws: a heartbeat must not be able to fail the jobs it is reporting on.
 */
export async function recordCronRun(supplier: CronSupplier, summary: string): Promise<void> {
  const data = { kind: CRON_HEARTBEAT_KIND, level: "INFO", message: summary };
  try {
    if (supplier === "cj") await db.cjSyncLog.create({ data });
    else if (supplier === "bigbuy") await db.bigBuySyncLog.create({ data });
    else await db.eproloSyncLog.create({ data });
  } catch {
    // swallow
  }
}

/** When this supplier's cron last ran, or null if it never has. */
export async function lastCronRunAt(supplier: CronSupplier): Promise<Date | null> {
  const query = { where: { kind: CRON_HEARTBEAT_KIND }, orderBy: { createdAt: "desc" }, select: { createdAt: true } } as const;
  const row =
    supplier === "cj"
      ? await db.cjSyncLog.findFirst(query)
      : supplier === "bigbuy"
        ? await db.bigBuySyncLog.findFirst(query)
        : await db.eproloSyncLog.findFirst(query);
  return row?.createdAt ?? null;
}
