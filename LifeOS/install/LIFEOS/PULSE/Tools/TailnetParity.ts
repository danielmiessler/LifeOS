#!/usr/bin/env bun
/**
 * TailnetParity: does Pulse answer the principal's other devices the way it answers this Mac?
 * (Pulse ISA ISC-627, ISC-1333.)
 *
 * Every /api path the dashboard source names is fetched twice, once through loopback and once
 * through this machine's first tailnet name from the access list, so the second request passes
 * through `tailscale serve` with this Mac's own identity, exactly as a listed laptop or phone would.
 * One camera frame is fetched the same way with the camera page's header. Any path whose status
 * differs is re-fetched once, and a difference that holds is reported. Each run writes one Replay
 * event: info when everything matches, high when anything differs, so Vigil can text the principal.
 *
 * Read-only on Pulse: GET only, the same requests the dashboard itself sends.
 * Usage: bun LIFEOS/PULSE/tools/TailnetParity.ts [--json] [--no-event]
 */
import { join } from "node:path";
import { pulsePort } from "../lib/module-caller.ts";
import { loadTailnetAccess } from "../lib/tailnet-identity.ts";

const SRC = join(import.meta.dir, "..", "Observability", "src");
const API_PATH = /["'`](\/api\/[A-Za-z0-9_\/-]+)/g;
const PREVIEW = { "x-pulse-camera-preview": "1" };

export interface Probe { path: string; headers?: Record<string, string> }
export interface Mismatch { path: string; local: number; tailnet: number }

/** The /api paths named in dashboard source text, deduplicated, trailing slash dropped, sorted. */
export function apiPathsIn(texts: string[]): string[] {
  const found = new Set<string>();
  for (const text of texts) for (const m of text.matchAll(API_PATH)) found.add(m[1].replace(/\/+$/, ""));
  return [...found].filter(Boolean).sort();
}

/** Paths whose status differs between the two hosts; 0 means no answer. Equal outcomes are parity. */
export function mismatches(local: Map<string, number>, tailnet: Map<string, number>): Mismatch[] {
  const out: Mismatch[] = [];
  for (const [path, l] of local) {
    const t = tailnet.get(path);
    if (t !== undefined && t !== l) out.push({ path, local: l, tailnet: t });
  }
  return out;
}

async function status(origin: string, probe: Probe): Promise<number> {
  try {
    const r = await fetch(origin + probe.path, { headers: probe.headers, redirect: "manual", signal: AbortSignal.timeout(20_000) });
    await r.body?.cancel();
    return r.status;
  } catch { return 0; }
}

async function sourceTexts(): Promise<string[]> {
  const texts: string[] = [];
  for await (const f of new Bun.Glob("**/*.{ts,tsx}").scan(SRC)) {
    if (/\.test\.tsx?$/.test(f)) continue;
    texts.push(await Bun.file(join(SRC, f)).text());
  }
  return texts;
}

async function cameraProbe(origin: string): Promise<Probe | null> {
  try {
    const r = await fetch(origin + "/api/homesecurity", { signal: AbortSignal.timeout(20_000) });
    if (!r.ok) return null;
    const live = ((await r.json()) as { cameras?: { id: string; state: string }[] }).cameras?.find((c) => c.state === "live");
    return live ? { path: `/api/homesecurity/frame?id=${encodeURIComponent(live.id)}`, headers: PREVIEW } : null;
  } catch { return null; }
}

async function sweep(origins: [string, string], probes: Probe[]) {
  const local = new Map<string, number>(), tailnet = new Map<string, number>();
  for (let i = 0; i < probes.length; i += 8) {
    await Promise.all(probes.slice(i, i + 8).map(async (p) => {
      const [l, t] = await Promise.all([status(origins[0], p), status(origins[1], p)]);
      local.set(p.path, l); tailnet.set(p.path, t);
    }));
  }
  return { local, tailnet };
}

async function main() {
  const argv = process.argv.slice(2);
  const port = pulsePort();
  const access = loadTailnetAccess(port);
  const host = [...access.hosts][0];
  const out: Record<string, unknown> = { ok: true, at: new Date().toISOString() };
  let differ: Mismatch[] = [];
  let checked = 0;
  if (!host || access.problem) {
    out.skipped = access.problem ?? "no tailnet name in the access list";
  } else {
    const origins: [string, string] = [`http://localhost:${port}`, `http://${host}`];
    const probes: Probe[] = apiPathsIn(await sourceTexts()).map((path) => ({ path }));
    const cam = await cameraProbe(origins[0]);
    if (cam) probes.push(cam);
    checked = probes.length;
    const first = await sweep(origins, probes);
    const suspects = mismatches(first.local, first.tailnet).map((m) => probes.find((p) => p.path === m.path)!);
    const again = await sweep(origins, suspects);
    differ = mismatches(again.local, again.tailnet);
    Object.assign(out, { checked, camera: cam !== null, differ });
  }
  if (!argv.includes("--no-event")) {
    const { writeEvent } = await import("../../REPLAY/lib/event.ts");
    const day = new Date().toISOString().slice(0, 10);
    const r = writeEvent({
      source: "pulse", ts: new Date().toISOString(), kind: "infra", severity: differ.length ? "high" : "info",
      title: differ.length ? "Some Pulse pages answer your other devices differently than this Mac" : "Pulse answers your other devices the same as this Mac",
      summary: out.skipped ? `Check skipped: ${out.skipped}.` : `${differ.length} of ${checked} dashboard requests differ over the tailnet.`,
      ref: "pulse-tailnet-parity", privacy_class: "personal",
      dedup_key: `pulse:tailnet-parity:${day}:${differ.map((d) => d.path).join(",") || "clean"}`,
    });
    out.event = r.ok ? r.event_id : `refused: ${r.refused}`;
  }
  console.log(argv.includes("--json") ? JSON.stringify(out) : JSON.stringify(out, null, 2));
}

if (import.meta.main) await main();
