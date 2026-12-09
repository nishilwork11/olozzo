// Is the background scheduler actually calling us? — the pure half.
//
// Olozzo's supplier integrations depend on something OUTSIDE the app calling
// /api/cron/<supplier> every 15–30 minutes: that is what forwards paid orders to the
// supplier, pulls tracking back, and refreshes costs and stock. The repository holds no
// scheduler config of its own, so on any given deployment this may simply never have been
// set up — and nothing in the app would say so. Orders would quietly sit unfulfilled.
//
// Each cron route now writes a heartbeat to its supplier's sync log, and the admin pages
// read it back through this. No new table: the existing *SyncLog models take a free-text
// `kind`, so this needs no migration on a live database.

/** The log `kind` a cron route writes on every tick. */
export const CRON_HEARTBEAT_KIND = "cron";

/**
 * How long after the last tick to start worrying. A 20-minute schedule is the documented
 * norm, so this leaves room for three missed ticks before crying wolf.
 */
export const CRON_STALE_MINUTES = 60;

export type CronHealth = {
  state: "ok" | "stale" | "never";
  /** One human sentence for the admin page. */
  detail: string;
};

export function cronHealth(lastRunAt: Date | null, now: Date = new Date(), staleMinutes = CRON_STALE_MINUTES): CronHealth {
  if (!lastRunAt) {
    return {
      state: "never",
      detail: "Background jobs have never run. Nothing is calling this server's cron endpoint.",
    };
  }
  // Clamp: a server clock slightly ahead of the database must not read as a failure.
  const minutes = Math.max(0, Math.round((now.getTime() - lastRunAt.getTime()) / 60_000));
  const ago = humanGap(minutes);
  if (minutes > staleMinutes) {
    return { state: "stale", detail: `Background jobs last ran ${ago}, which is longer ago than expected.` };
  }
  return { state: "ok", detail: `Background jobs last ran ${ago}.` };
}

function humanGap(minutes: number): string {
  if (minutes === 0) return "just now";
  if (minutes < 60) return `${minutes} ${plural(minutes, "minute")} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} ${plural(hours, "hour")} ago`;
  const days = Math.round(hours / 24);
  return `${days} ${plural(days, "day")} ago`;
}

const plural = (n: number, word: string) => (n === 1 ? word : `${word}s`);
