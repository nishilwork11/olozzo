import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cronHealth, CRON_STALE_MINUTES } from "./cron-health";

const now = new Date("2026-12-08T12:00:00Z");
const minsAgo = (n: number) => new Date(now.getTime() - n * 60_000);

describe("cronHealth", () => {
  it("reports a recent run as healthy", () => {
    const h = cronHealth(minsAgo(5), now);
    assert.equal(h.state, "ok");
    assert.match(h.detail, /5 minutes ago/);
  });

  it("treats a run inside the window as healthy even at the edge", () => {
    assert.equal(cronHealth(minsAgo(CRON_STALE_MINUTES), now).state, "ok");
  });

  it("flags a run older than the window as stale", () => {
    const h = cronHealth(minsAgo(CRON_STALE_MINUTES + 1), now);
    assert.equal(h.state, "stale");
  });

  it("explains that nobody has ever called the endpoint", () => {
    const h = cronHealth(null, now);
    assert.equal(h.state, "never");
    assert.match(h.detail, /never/i);
  });

  it("describes the gap in hours once it is long", () => {
    assert.match(cronHealth(minsAgo(200), now).detail, /3 hours ago/);
  });

  it("describes the gap in days once it is very long", () => {
    assert.match(cronHealth(minsAgo(60 * 24 * 2), now).detail, /2 days ago/);
  });

  it("says 'just now' rather than '0 minutes ago'", () => {
    assert.match(cronHealth(minsAgo(0), now).detail, /just now/i);
  });

  it("never reports a clock-skewed future run as stale", () => {
    assert.equal(cronHealth(new Date(now.getTime() + 60_000), now).state, "ok");
  });
});
