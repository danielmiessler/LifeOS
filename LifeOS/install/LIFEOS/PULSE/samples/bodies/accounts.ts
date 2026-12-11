/**
 * The accounts source's sample (Pulse ISA F67): whole /api/usage/accounts and /api/usage/codex answers for an install
 * with no assistant accounts tracked. Two invented subscription logins and one coding-plan login, with their usage
 * windows resetting in the reader's next hours and days. Every address is on the reserved example.com domain.
 */

const later = (now: Date, hours: number) => new Date(now.getTime() + hours * 3_600_000).toISOString();

function accounts(now: Date): Record<string, unknown> {
  const fetched = new Date(now.getTime() - 2 * 60_000).toISOString();
  return {
    fetched_at: fetched,
    active_email: "studio@example.com",
    active_slug: "studio",
    stale: false,
    recommendation: null,
    accounts: [
      {
        slug: "studio", email: "studio@example.com", status: "ok", active: true, kind: "personal", org_label: "Personal",
        five_hour: { pct: 34, resets_at: later(now, 2.5), active: false }, seven_day: { pct: 52, resets_at: later(now, 70), active: true },
        headroom: 48, binding: "7d", fetched_at: fetched,
      },
      {
        slug: "spare", email: "spare@example.com", status: "ok", active: false, kind: "personal", org_label: "Personal",
        five_hour: { pct: 6, resets_at: later(now, 4), active: false }, seven_day: { pct: 21, resets_at: later(now, 118), active: true },
        headroom: 79, binding: "7d", fetched_at: fetched,
      },
    ],
  };
}

function codex(now: Date): Record<string, unknown> {
  return {
    accounts: [
      {
        slug: "studio", status: "ok", email: "studio@example.com", plan: "plus", source: "api", limit_reached: false, stale: false,
        fetched_at: new Date(now.getTime() - 4 * 60_000).toISOString(), resets: null,
        windows: [
          { label: "5h", pct: 18, resets_at: later(now, 3) },
          { label: "Weekly", pct: 41, resets_at: later(now, 96) },
        ],
      },
    ],
  };
}

export const routes = {
  "/api/usage/accounts": accounts,
  "/api/usage/codex": codex,
};
