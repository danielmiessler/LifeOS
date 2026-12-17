export interface UsageWindow { pct: number; resets_at: string | null }
export interface UsageReading { five_hour: UsageWindow | null; seven_day: UsageWindow }
export type UsageResult = { ok: true; reading: UsageReading } | { ok: false; why: string }

const PREFIX = "anthropic-ratelimit-unified-";
const FIVE_PREFIX = `${PREFIX}5h-`;

function normalize(h: Headers | Record<string, string | string[] | undefined>): Map<string, string> {
  const out = new Map<string, string>();
  if (h instanceof Headers) {
    h.forEach((v, k) => out.set(k.toLowerCase(), v));
    return out;
  }
  for (const [k, v] of Object.entries(h)) {
    const first = Array.isArray(v) ? v[0] : v;
    out.set(k.toLowerCase(), first ?? "");
  }
  return out;
}

function finite(raw: string | undefined): number | null {
  const s = (raw ?? "").trim();
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function pct(raw: string | undefined): number | null {
  const f = finite(raw);
  if (f === null) return null;
  return Math.min(100, Math.max(0, Math.floor(f * 100)));
}

// WHY: a reset without a usable epoch is a valid reading with no reset time, never a failure.
function resetIso(raw: string | undefined): string | null {
  const secs = finite(raw);
  if (secs === null) return null;
  const d = new Date(secs * 1000);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function usageFromHeaders(h: Headers | Record<string, string | string[] | undefined>): UsageResult {
  const m = normalize(h);
  let five: UsageWindow | null = null;
  // WHY: presence of any 5h header claims the window exists; a partial set must fail, not read as "no 5-hour window".
  const hasFive = [...m.keys()].some((k) => k.startsWith(FIVE_PREFIX));
  if (hasFive) {
    const p = pct(m.get(`${FIVE_PREFIX}utilization`));
    if (p === null) return { ok: false, why: "5h headers present without a finite 5h utilization" };
    five = { pct: p, resets_at: resetIso(m.get(`${FIVE_PREFIX}reset`)) };
  }
  const sp = pct(m.get(`${PREFIX}7d-utilization`));
  if (sp === null) return { ok: false, why: "missing or non-finite 7d utilization header" };
  return {
    ok: true,
    reading: { five_hour: five, seven_day: { pct: sp, resets_at: resetIso(m.get(`${PREFIX}7d-reset`)) } },
  };
}
