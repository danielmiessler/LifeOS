#!/usr/bin/env bun
/**
 * SitePresets.ts — the look each site is tested in, held in one place.
 *
 * A site that stores a reader choice in localStorage (a theme, say) renders however the
 * Interceptor test profile last left it, so state from one run can affect later tests and screenshots. The presets file names the
 * values each site is always tested under; `apply` puts them back in every open
 * test-profile tab of a matching site and reloads only the tabs it corrected.
 *
 * Data: <configRoot>/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Interceptor/SitePresets.json
 *   { "sites": { "<host | host:port>": { "localStorage": { "<key>": "<value>" } } } }
 * A bare host matches its subdomains and every port; host:port matches that origin only.
 *
 * Usage:
 *   bun SitePresets.ts apply      # fix every open test-profile tab; advisory, always exits 0
 *   bun SitePresets.ts show <url> # print the preset a URL is tested under
 * INTERCEPTOR_SKIP_PRESETS=1 skips apply, for a run that deliberately tests another look.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { invariant } from "./Invariant.ts";
import { getClaudeDir } from "./Paths.ts";

type Preset = { localStorage?: Record<string, string> };
export type SitePresets = { sites: Record<string, Preset> };

const CONFIG_ROOT = getClaudeDir();
export const PRESETS_PATH =
  process.env.INTERCEPTOR_SITE_PRESETS || join(CONFIG_ROOT, "LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Interceptor/SitePresets.json");

export function loadSitePresets(path = PRESETS_PATH): SitePresets {
  if (!existsSync(path)) return { sites: {} };
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<SitePresets>;
  const sites = raw.sites ?? {};
  for (const [site, p] of Object.entries(sites)) {
    for (const [k, v] of Object.entries(p.localStorage ?? {})) {
      invariant(typeof v === "string", `SitePresets ${site}.${k} must be a string`);
    }
  }
  return { sites };
}

/** The localStorage values `url` is tested under: every entry whose host (or host:port) matches it. */
export function presetFor(url: string, presets: SitePresets = loadSitePresets()): Record<string, string> {
  let u: URL;
  try { u = new URL(url); } catch { return {}; }
  if (!/^https?:$/.test(u.protocol)) return {};
  const host = u.hostname.toLowerCase();
  const origin = u.port ? `${host}:${u.port}` : host;
  const out: Record<string, string> = {};
  for (const [site, p] of Object.entries(presets.sites)) {
    const s = site.toLowerCase();
    const hit = s.includes(":") ? origin === s : host === s || host.endsWith(`.${s}`);
    if (hit) Object.assign(out, p.localStorage ?? {});
  }
  return out;
}

/** The page script that writes a preset; returns how many keys it changed. */
export function applyScript(preset: Record<string, string>): string {
  return `(() => { const p = ${JSON.stringify(preset)}; let n = 0; for (const [k, v] of Object.entries(p)) if (localStorage.getItem(k) !== v) { localStorage.setItem(k, v); n++; } return n; })()`;
}

async function cli(args: string[]): Promise<{ ok: boolean; data: unknown }> {
  const p = Bun.spawn(["interceptor", ...args, "--json"], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(p.stdout).text();
  await p.exited;
  try {
    const j = JSON.parse(out.slice(out.indexOf("{")));
    return { ok: j.success === true, data: j.data };
  } catch {
    return { ok: false, data: null };
  }
}

async function apply(): Promise<void> {
  if (process.env.INTERCEPTOR_SKIP_PRESETS === "1") return;
  const ctx = process.env.INTERCEPTOR_TEST_CONTEXT_ID;
  if (!ctx) return;
  const presets = loadSitePresets();
  if (!Object.keys(presets.sites).length) return;
  const tabs = await cli(["tabs", "--context", ctx]);
  if (!tabs.ok || !Array.isArray(tabs.data)) return;
  for (const t of tabs.data as { id: number; url: string }[]) {
    const preset = presetFor(t.url, presets);
    if (!Object.keys(preset).length) continue;
    const r = await cli(["eval", applyScript(preset), "--main", "--tab", String(t.id), "--context", ctx]);
    if (!r.ok || typeof r.data !== "number" || r.data === 0) continue;
    await cli(["eval", "location.reload()", "--main", "--tab", String(t.id), "--context", ctx]);
    console.error(`[SitePresets] reset ${r.data} stored value(s) on ${new URL(t.url).host} and reloaded tab ${t.id}`);
  }
}

if (import.meta.main) {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === "apply") {
    await apply().catch((e) => console.error(`[SitePresets] skipped: ${e instanceof Error ? e.message : e}`));
  } else if (cmd === "show" && arg) {
    console.log(JSON.stringify(presetFor(arg)));
  } else {
    console.error("usage: SitePresets.ts apply | show <url>");
    process.exit(2);
  }
}
