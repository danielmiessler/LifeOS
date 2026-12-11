/**
 * @version 1.0.0.0
 * owned-hosts — "is this host one we own?" for LIFEOS/TOOLS/SecurityHarvest.ts, which labels past tool
 * calls in the security ledger as owned or non-owned. It classifies; it holds and refuses nothing.
 *
 * Split out of taint.ts when that file's mark/read/clear functions lost their last caller (TaintGuard was
 * retired 2026-10-24; injection-defense-one-system ISC-11). The resolution rules are unchanged.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getLifeosDir } from "./paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord

const LOCAL_HOST_RE =
  /^(?:localhost|127\.(?:\d{1,3}\.){2}\d{1,3}|0\.0\.0\.0|\[::1\]|::1|10\.(?:\d{1,3}\.){2}\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|(?:[A-Za-z0-9-]+\.)+(?:lan|local|internal|home))$/i;

let ownedCache: { dir: string; set: Set<string> } | null = null;

/**
 * Domains we own: the curated infra inventory (private, may be absent on a
 * public install) plus an optional JSON list. Absent sources contribute
 * nothing — a public install treats every remote host as not-owned.
 */
function ownedDomains(): Set<string> {
  const dir = getLifeosDir();
  if (ownedCache && ownedCache.dir === dir) return ownedCache.set;
  const out = new Set<string>();
  try {
    const inv = join(dir, "USER", "CUSTOMIZATIONS", "WORKFLOWS", "Shared", "infra-inventory.ts");
    if (existsSync(inv)) {
      const src = readFileSync(inv, "utf-8");
      for (const m of src.matchAll(/domain:\s*"([^"]+)"/g)) out.add(m[1]!.toLowerCase());
    }
  } catch {
    /* no owned domains from the inventory */
  }
  try {
    const extra = join(dir, "USER", "SECURITY", "owned-hosts.json");
    if (existsSync(extra)) {
      const arr = JSON.parse(readFileSync(extra, "utf-8"));
      if (Array.isArray(arr)) for (const d of arr) if (typeof d === "string") out.add(d.toLowerCase());
    }
  } catch {
    /* no extra list */
  }
  ownedCache = { dir, set: out };
  return out;
}

/** True for local/LAN hosts, our own domains and their subdomains, and our workers.dev names. */
export function isOwnedHost(hostWithPort: string): boolean {
  const host = hostWithPort.split(/[$`]/, 1)[0]!.replace(/:\d+$/, "").toLowerCase();
  // A shell-expanded host with no literal prefix is unresolved, not foreign.
  if (!host) return true;
  if (LOCAL_HOST_RE.test(host)) return true;
  for (const d of ownedDomains()) {
    if (host === d || host.endsWith(`.${d}`)) return true;
  }
  return false;
}

const URL_RE = /https?:\/\/([^\s/'"`)]+)/gi;

/** True when the text names at least one URL whose host we do not own. */
export function hasNonOwnedUrl(text: string): boolean {
  for (const m of text.matchAll(URL_RE)) {
    if (!isOwnedHost(m[1] ?? "")) return true;
  }
  return false;
}

