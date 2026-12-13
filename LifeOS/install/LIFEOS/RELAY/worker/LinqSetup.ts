#!/usr/bin/env bun
/**
 * Connects a Linq account to Tex (Relay ISA F28), once LINQ_API_KEY is in .env:
 *
 *   bun LIFEOS/RELAY/worker/LinqSetup.ts events     update the existing subscription to EVENTS in place (Relay F33); the
 *                                                   signing secret, line and URL stay as they are
 *   bun LIFEOS/RELAY/worker/LinqSetup.ts            find our Linq line, subscribe the Worker to its webhooks, store the
 *                                                   signing secret, push the Worker's secrets, and point the bridge config
 *                                                   at the inbox (the transport itself is not switched here)
 *
 * No secret is printed: the API key is read from .env in code, the signing secret goes to Secrets.ts on stdin, and the
 * Worker's copies go through deploy.ts → Airlock on stdin.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getEnvPath, lifeosPath } from "../../TOOLS/Paths.ts";
import { invariant } from "../../TOOLS/Invariant.ts";
import { KEPT_EVENTS, RECORDED_EVENTS } from "./src/classify.ts";

const DIR = import.meta.dir;
// The Worker's URL names the Cloudflare account, so it lives in USER: { "url": "https://lifeos-tex.<subdomain>.workers.dev" }.
// Read in main(), so importing this module (tests) needs no tex-worker.json.
function workerUrl(): string {
  const url: string = JSON.parse(readFileSync(lifeosPath("USER", "RELAY", "tex-worker.json"), "utf8")).url;
  invariant(/^https:\/\/[\w.-]+$/.test(url), "USER/RELAY/tex-worker.json names the Worker's https URL");
  return url;
}

/**
 * F45: the transport the bridge config should name after setup. A fresh install (no transport set, no Photon project
 * in .env) moves to linq, since the bridge would otherwise refuse to start without Photon keys; a set transport is
 * never changed, so a running Photon line only switches when its owner sets it.
 */
export function transportAfterSetup(current: string | undefined, hasPhotonProject: boolean): string | undefined {
  if (current !== undefined) return current;
  return hasPhotonProject ? undefined : "linq";
}
/** The Tex line: the one asked for (--line= or the bridge config's), else the only line; several lines and none asked is a refusal. */
export function pickLine(lines: string[], wanted: string | undefined, from: "--line" | "bridge config" = "bridge config"): { line: string } | { error: string } {
  const real = lines.filter(Boolean);
  if (wanted) return real.includes(wanted) ? { line: wanted } : { error: from === "--line" ? "the number given with --line= is not on this Linq account" : "the line the bridge config names is not on this Linq account; pass --line=<number>" };
  if (real.length === 1) return { line: real[0]! };
  return { error: `this Linq account has ${real.length} lines; pass --line=<number> to say which one Tex uses` };
}

/**
 * Review 2026-12-11: what setup may do with a subscription to the Worker's own URL. The Worker holds one signing
 * secret, and setup replaces it, so every subscription to this URL must be one setup replaces: Tex's line alone, or no
 * filter on a one-line account. Anything else (another line, several lines, no filter on a multi-line account) would
 * stop delivering or stop verifying once the secret changes, so setup refuses before it creates or deletes anything.
 */
export function subscriptionFate(sub: { phone_numbers?: string[] }, line: string, accountLines: number): "replace" | "conflict" {
  const nums = sub.phone_numbers ?? [];
  if (nums.length === 0) return accountLines === 1 ? "replace" : "conflict";
  return nums.every(n => n === line) ? "replace" : "conflict";
}
const API = "https://api.linqapp.com/api/partner/v3";
// One list with the Worker's filter (src/classify.ts), so a subscribed event is never dropped and a kept one never missing.
const EVENTS = [...KEPT_EVENTS, ...RECORDED_EVENTS];

function envValue(key: string): string | undefined {
  for (const line of readFileSync(getEnvPath(), "utf8").split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m?.[1] === key) return m[2]!.replace(/^["']|["']$/g, "");
  }
  return undefined;
}

async function linq(key: string, method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${API}${path}`, { method, headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  if (!res.ok) throw new Error(`Linq ${method} ${path} → ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}

async function main(): Promise<number> {
  const key = envValue("LINQ_API_KEY");
  if (!key) { console.error("LINQ_API_KEY is not in ~/.claude/.env yet"); return 1; }
  const WORKER_URL = workerUrl();

  if (process.argv[2] === "events") {
    const target = `${WORKER_URL}/linq/webhook`;
    const existing = await linq(key, "GET", "/webhook-subscriptions");
    const subs: { id: string; target_url: string }[] = existing.subscriptions ?? existing.data ?? existing.webhook_subscriptions ?? [];
    const ours = subs.filter(s => s.target_url === target);
    if (ours.length !== 1) { console.error(`expected one subscription to the Worker, found ${ours.length}; run the full setup`); return 1; }
    const r = await linq(key, "PUT", `/webhook-subscriptions/${ours[0]!.id}`, { subscribed_events: EVENTS });
    const now: string[] = r.subscribed_events ?? r.subscription?.subscribed_events ?? [];
    invariant(EVENTS.every(e => now.includes(e)), "Linq now sends every event the Worker keeps");
    console.log(`webhook subscription ${ours[0]!.id.slice(0, 8)} now sends: ${now.join(", ")}`);
    return 0;
  }
  const numbers = await linq(key, "GET", "/phone_numbers");
  const list: { phone_number?: string; id?: string }[] = numbers.phone_numbers ?? numbers.data ?? numbers;
  invariant(Array.isArray(list) && list.length > 0, "the Linq account has at least one line");
  // The line Tex already uses stays the line; a new install with several lines must name one, never get list[0] by default.
  const cfgPath0 = lifeosPath("USER", "RELAY", "state", "bridge-config.json");
  const current: string | undefined = (() => { try { return JSON.parse(readFileSync(cfgPath0, "utf8")).linq?.line; } catch { return undefined; } })();
  const named = process.argv.find(a => a.startsWith("--line="))?.slice(7);
  const pick = pickLine(list.map(l => l.phone_number ?? ""), named ?? current, named ? "--line" : "bridge config");
  if ("error" in pick) { console.error(pick.error); return 1; }
  const line = pick.line;
  console.log(`Linq line: ending ${line.slice(-4)}${list.length > 1 ? ` (one of ${list.length})` : ""}`);

  const target = `${WORKER_URL}/linq/webhook`;
  const existing = await linq(key, "GET", "/webhook-subscriptions");
  const subs: { id: string; target_url: string; phone_numbers?: string[] }[] = existing.subscriptions ?? existing.data ?? existing.webhook_subscriptions ?? [];
  // The replacement is created and its secret is live on the Worker before any older subscription is removed, so a
  // failed step leaves the working subscription in place and inbound texting never goes dark.
  // Every subscription to this URL is replaced, and only when each one carries Tex's line alone (subscriptionFate).
  const ours = subs.filter(s => s.target_url === target);
  const conflicts = ours.filter(s => subscriptionFate(s, line, list.length) === "conflict");
  if (conflicts.length) {
    console.error(`${conflicts.length} subscription(s) to this Worker carry lines other than Tex's (${conflicts.map(s => s.id.slice(0, 8)).join(", ")}); replacing the signing secret would cut them off. Nothing was changed. Split or remove them in Linq first.`);
    return 1;
  }
  const older = ours;
  // A one-line account needs no line filter, and a free Shared Line refuses one (403 code 2006); Linq's own CLI never sends it.
  const sub = await linq(key, "POST", "/webhook-subscriptions", { target_url: target, subscribed_events: EVENTS, ...(list.length > 1 ? { phone_numbers: [line] } : {}) });
  invariant(typeof sub.signing_secret === "string" && sub.signing_secret.length > 0, "Linq returned a signing secret");
  console.log(`webhook subscription ${String(sub.id).slice(0, 8)} → ${target} (${EVENTS.join(", ")})`);

  const set = spawnSync("bun", [join(DIR, "../../TOOLS/Secrets.ts"), "set", "LINQ_WEBHOOK_SECRET"], { input: sub.signing_secret, stdio: ["pipe", "inherit", "inherit"] });
  if (set.status !== 0) { console.error("could not store LINQ_WEBHOOK_SECRET"); return 1; }

  // Setup is about texting: it pushes only what texting reads and never touches a call secret (review 2026-12-11).
  const push = spawnSync("bun", [join(DIR, "deploy.ts"), "secrets", "--texting"], { cwd: DIR, stdio: "inherit" });
  if (push.status !== 0) { console.error("could not push the Worker's secrets"); return 1; }
  for (const s of older.filter(s => s.id !== sub.id)) {
    await linq(key, "DELETE", `/webhook-subscriptions/${s.id}`);
    console.log(`removed an older subscription to the same URL (${s.id.slice(0, 8)})`);
  }

  const cfgPath = lifeosPath("USER", "RELAY", "state", "bridge-config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.linq = { inboxUrl: `${WORKER_URL.replace(/^https/, "wss")}/bridge`, line };
  const before = cfg.transport as string | undefined;
  const after = transportAfterSetup(before, !!envValue("PHOTON_PROJECT_ID"));
  if (after !== undefined) cfg.transport = after;
  const tmp = `${cfgPath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, cfgPath);
  console.log(before === undefined && after === "linq"
    ? `bridge config: linq.inboxUrl and linq.line set; transport set to "linq" (no Photon project in .env)`
    : `bridge config: linq.inboxUrl and linq.line set; transport is still "${cfg.transport ?? "photon"}"`);
  return 0;
}

if (import.meta.main) process.exit(await main());
