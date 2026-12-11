#!/usr/bin/env bun
/**
 * @version 1.0.0.2
 * IsDown.ts — Is a site down for everyone, or just you?
 *
 * Probes the site from multiple vantage points and compares:
 *   1. LOCAL  — direct HTTP fetch from this machine
 *   2. --remote — downforeveryoneorjustme.com checks the hostname
 *   3. --deep — check-host.net checks the origin from up to 7 nodes
 *
 * Usage:
 *   bun IsDown.ts <domain-or-url> [--remote] [--deep] [--json] [--timeout <seconds>]
 *
 * Exit codes:
 *   0 = local success (including local-only and mixed results)
 *   1 = down for everyone
 *   2 = down just for you (local fails, world succeeds)
 *   3 = usage / unknown verdict (no comparable external result)
 *
 * Verdict rules:
 *   - A checker node that never reports is "no answer", NOT down — it is
 *     excluded from verdict math (fixed 2026-07-13: pending nodes were
 *     being counted as down, producing false "regional outage" verdicts).
 *   - A single down node among 3+ reporting up nodes is checker noise;
 *     it's shown in the table but doesn't flip the verdict.
 */

interface Check {
  vantage: string; // human label, e.g. "Local (this machine)" or "UK, London"
  scope: "target" | "host" | "origin";
  status: "up" | "down" | "no-answer";
  detail: string; // e.g. "HTTP 200 · 65ms" or error text
}

type Verdict = "up-everywhere" | "down-everywhere" | "just-you" | "mixed" | "local-only" | "unknown";

export {}; // top-level await requires module context

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const positional = args.filter((a) => !a.startsWith("--"));

const timeoutIdx = args.indexOf("--timeout");
const timeoutSec = timeoutIdx !== -1 ? Number(args[timeoutIdx + 1]) || 10 : 10;
if (timeoutIdx !== -1) {
  const v = args[timeoutIdx + 1];
  const i = positional.indexOf(v);
  if (i !== -1) positional.splice(i, 1);
}

function usage(code: number): never {
  console.error(`Usage: isdown <domain-or-url> [--remote] [--deep] [--json] [--timeout <seconds>]

Checks whether a site is down for everyone or just you.
  The default probe runs locally. Use --remote to share the hostname with the remote checker.
  --remote   Check the hostname via downforeveryoneorjustme.com
  --deep     Enable --remote and share the origin with check-host.net for up to 7 more checks
  --json     Machine-readable output
  --timeout  Per-probe timeout in seconds (default 10)`);
  process.exit(code);
}

if (positional.length !== 1 || flags.has("--help")) usage(flags.has("--help") ? 0 : 3);

const raw = positional[0];
const explicitScheme = /^https?:\/\//i.test(raw);
let url: URL;
try {
  url = new URL(explicitScheme ? raw : `https://${raw}`);
} catch {
  console.error("Invalid domain or URL");
  process.exit(3);
}
if (url.username || url.password) {
  console.error("URLs with embedded credentials are refused");
  process.exit(3);
}
const domain = url.hostname;
const origin = url.origin;
url.hash = "";
const originTarget = url.href === `${origin}/`;
const hostTarget = !explicitScheme && !url.port && originTarget;

// Reject garbage that URL() tolerates: hostname must be a dotted name or IP
const validHost =
  /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(domain) || // domain.tld
  /^(\d{1,3}\.){3}\d{1,3}$/.test(domain) || // IPv4
  domain.startsWith("["); // IPv6 literal
if (!validHost) {
  console.error("Invalid domain or URL");
  process.exit(3);
}

const timeoutMs = timeoutSec * 1000;
const UA = { "User-Agent": "Mozilla/5.0 (compatible; isdown-cli)" };

function transportFailure(error: unknown): string {
  return error instanceof Error && error.name === "TimeoutError" ? "request timed out" : "request failed";
}

async function probeLocal(): Promise<Check> {
  const start = performance.now();
  const vantage = "Local (this machine)";
  try {
    const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs), headers: UA });
    const ms = Math.round(performance.now() - start);
    return {
      vantage,
      scope: "target",
      status: res.status < 500 ? "up" : "down",
      detail: `HTTP ${res.status} · ${ms}ms`,
    };
  } catch (error) {
    return { vantage, scope: "target", status: "down", detail: transportFailure(error) };
  }
}

async function probeRemote(): Promise<Check> {
  const vantage = "downforeveryoneorjustme.com";
  try {
    const res = await fetch(`https://downforeveryoneorjustme.com/api/httpcheck/${encodeURIComponent(domain)}`, {
      signal: AbortSignal.timeout(timeoutMs + 5000),
      headers: UA,
    });
    if (!res.ok) return { vantage, scope: "host", status: "no-answer", detail: `checker API returned HTTP ${res.status}` };
    const data = (await res.json()) as { isDown: boolean; statusCode: number };
    return { vantage, scope: "host", status: data.isDown ? "down" : "up", detail: `HTTP ${data.statusCode}` };
  } catch (error) {
    return { vantage, scope: "host", status: "no-answer", detail: transportFailure(error) };
  }
}

async function probeDeep(): Promise<Check[]> {
  const headers = { Accept: "application/json", ...UA };
  const start = await fetch(`https://check-host.net/check-http?host=${encodeURIComponent(origin)}&max_nodes=7`, {
    headers,
    signal: AbortSignal.timeout(timeoutMs + 5000),
  });
  if (!start.ok) throw new Error(`check-host.net returned HTTP ${start.status}`);
  const { request_id, nodes } = (await start.json()) as {
    request_id: string;
    nodes: Record<string, [string, string, string, string, string]>;
  };

  // Poll until all nodes report or ~20s elapses; unreported nodes stay null
  let results: Record<string, any> = {};
  for (let i = 0; i < 10; i++) {
    await Bun.sleep(2000);
    const res = await fetch(`https://check-host.net/check-result/${request_id}`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    results = (await res.json()) as Record<string, any>;
    if (Object.values(results).every((v) => v !== null)) break;
  }

  return Object.entries(nodes).map(([node, info]) => {
    const vantage = `${info[1]}, ${info[2]}`;
    const entry = results[node]?.[0]; // [ok, time, msg, code, ip] — or undefined if node never reported
    if (!Array.isArray(entry)) return { vantage, scope: "origin", status: "no-answer", detail: "node did not report in time" };
    const ok = entry[0] === 1;
    const ms = typeof entry[1] === "number" ? Math.round(entry[1] * 1000) : null;
    return {
      vantage,
      scope: "origin",
      status: ok ? ("up" as const) : ("down" as const),
      detail: ok ? `HTTP ${entry[3]} · ${ms}ms` : "origin unreachable",
    };
  });
}

function verdictOf(local: Check, world: Check[]): { verdict: Verdict; note: string | null } {
  const answered = world.filter((c) => c.status !== "no-answer");
  const reporting = answered.filter((c) => c.scope === "host" ? hostTarget : originTarget);
  const up = reporting.filter((c) => c.status === "up").length;
  const down = reporting.length - up;
  const localUp = local.status === "up";

  if (reporting.length === 0) {
    const note = answered.length
      ? "external checkers answered for a different scope"
      : "no external checker answered";
    return { verdict: localUp ? "local-only" : "unknown", note };
  }
  if (!localUp) {
    if (up === 0) return { verdict: "down-everywhere", note: null };
    return { verdict: "just-you", note: down > 0 ? `${down} external node(s) also failed` : null };
  }
  if (down === 0) return { verdict: "up-everywhere", note: null };
  if (down === 1 && up >= 3) {
    return { verdict: "up-everywhere", note: "1 checker node failed — single-node noise, not an outage signal" };
  }
  if (up === 0) return { verdict: "mixed", note: "up for you but no external node reaches it — geo-block or local cache?" };
  return { verdict: "mixed", note: null };
}

const localP = probeLocal();
const remoteP = flags.has("--remote") || flags.has("--deep") ? probeRemote() : Promise.resolve(null);
const deepP = flags.has("--deep") ? probeDeep().catch(() => "check-host.net probe did not complete") : Promise.resolve(null);

const local = await localP;
const remote = await remoteP;
const deepOut = await deepP;
const deepError = typeof deepOut === "string" ? deepOut : null;
const deep: Check[] = Array.isArray(deepOut) ? deepOut : [];

const world = remote ? [remote, ...deep] : deep;
const { verdict, note } = verdictOf(local, world);
const all = [local, ...world];
const counts = {
  checked: all.length,
  up: all.filter((c) => c.status === "up").length,
  down: all.filter((c) => c.status === "down").length,
  noAnswer: all.filter((c) => c.status === "no-answer").length,
};

const exitCodes: Record<Verdict, number> = {
  "up-everywhere": 0,
  "down-everywhere": 1,
  "just-you": 2,
  mixed: 0,
  "local-only": 0,
  unknown: 3,
};

if (flags.has("--json")) {
  console.log(JSON.stringify({ domain, url: origin, verdict, note, counts, checks: all, deepError }, null, 2));
  process.exit(exitCodes[verdict]);
}

const headline: Record<Verdict, string> = {
  "up-everywhere": `✅ ${domain} is UP for everyone`,
  "down-everywhere": `🔴 ${domain} is DOWN for everyone (not just you)`,
  "just-you": `🟡 ${domain} is down JUST FOR YOU — the rest of the internet reaches it`,
  mixed: `🟠 ${domain} is partially reachable — possible regional outage`,
  "local-only": `✅ ${domain} is reachable locally`,
  unknown: `⚪ The local probe for ${domain} failed and no comparable external result is available`,
};

const icon = { up: "✅", down: "🔴", "no-answer": "⚪" } as const;
const width = Math.max(...all.map((c) => c.vantage.length)) + 2;

console.log(headline[verdict]);
console.log();
console.log(`   ${"VANTAGE POINT".padEnd(width)} SCOPE   RESULT      DETAIL`);
for (const c of all) {
  const label = c.status === "no-answer" ? "no answer" : c.status;
  console.log(`   ${c.vantage.padEnd(width)} ${c.scope.padEnd(7)} ${icon[c.status]} ${label.padEnd(9)} ${c.detail}`);
}
console.log();
const parts = [`${counts.up} up`, `${counts.down} down`];
if (counts.noAnswer > 0) parts.push(`${counts.noAnswer} no answer`);
console.log(`   Checked ${counts.checked} vantage points: ${parts.join(" · ")}`);
if (note) console.log(`   Note: ${note}`);
if (deepError) console.log(`   Note: deep sweep failed (${deepError})`);

process.exit(exitCodes[verdict]);
