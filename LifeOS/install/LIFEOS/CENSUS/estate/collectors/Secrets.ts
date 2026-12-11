/**
 * Secrets collector — credentials as first-class assets, and which assets hold them.
 *
 * This is the join that makes incident response answerable. The credential registry knows
 * what each secret is and how bad losing it would be; the asset graph knows what exists.
 * Neither alone answers what a compromised machine can expose. A HOLDS edge from
 * holder → credential answers it in both directions:
 *
 *   atlas exposed <asset>       outbound HOLDS — what that asset would leak
 *   atlas blast credential:X    inbound  HOLDS — what breaks when you rotate X
 *
 * Values are never read. The registry tool emits names + classification only, and
 * credential attrs are stripped from the Pulse snapshot (Store.exportSnapshot).
 *
 * This collector owns two holder edges: this machine (the env file lives here, so the machine
 * holds every credential in it) and the config repo (the env file is tracked, so a repo
 * compromise IS an env compromise). Worker credentials come from the Cloudflare collector,
 * which reads `secret_text` bindings straight from the provider — the authority, versus
 * grepping source, which misses everything pushed via `wrangler secret put`.
 *
 * Known gap, deliberately not faked: credentials living only at a vendor (OAuth grants,
 * dashboard-issued tokens never written anywhere local) are invisible to every collector.
 * Those need the vendor's own audit surface.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { hostname } from "node:os";
import { getClaudeDir } from "../../../TOOLS/Paths";
import { loadLifeosConfig } from "../../../TOOLS/LifeosConfig";
import type { AssetObs, CollectResult, Collector, EdgeObs } from "../Store";

function collectorTools(): { registry: string | null; detector: string | null } {
  let integration: unknown;
  try { integration = loadLifeosConfig().integrations.credentialInventory; } catch { /* optional integration */ }
  const tool = (key: string): string | null => {
    if (!integration || typeof integration !== "object") return null;
    const path = (integration as Record<string, unknown>)[key];
    return typeof path === "string" && path.endsWith(".ts") ? resolve(getClaudeDir(), path) : null;
  };
  return { registry: tool("registryTool"), detector: tool("detectorTool") };
}

interface RegistryKey {
  name: string;
  priority: string;
  cadence: string;
  vendor: string;
  classification: string;
  dependencies: string;
}

interface OverlayRule {
  pattern: string;
  priority: string;
  cadence: string;
  dependencies: string;
  isGlob: boolean;
}

async function readRegistry(tool: string): Promise<{ keys: RegistryKey[]; orphans: string[]; rules: OverlayRule[] } | null> {
  const proc = Bun.spawn(["bun", tool, "--json"], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) return null;
  try {
    return JSON.parse(out);
  } catch {
    return null;
  }
}

/**
 * Compromise-tier membership for credentials the registry has never classified — the ones
 * that exist only in deployed infrastructure. Without this they'd carry no priority and an
 * exposure report would rank the most dangerous credentials LAST, which is worse than not
 * ranking at all. The tier shapes live in exactly one place (the detector); this asks it
 * rather than restating them.
 */
async function tierMembership(tool: string | null): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!tool || !existsSync(tool)) return out;
  const proc = Bun.spawn(["bun", tool, "--format", "json"], { stdout: "pipe", stderr: "pipe" });
  const raw = await new Response(proc.stdout).text();
  await proc.exited; // exit 1 just means "nothing matched" — stdout is still valid
  try {
    for (const c of (JSON.parse(raw).critical ?? []) as Array<{ name: string; tier: string }>) {
      out.set(c.name, c.tier);
    }
  } catch {
    /* detector unavailable — registry classification only */
  }
  return out;
}

function configRepoKey(): string | null {
  try {
    const cfg = readFileSync(join(getClaudeDir(), ".git", "config"), "utf8");
    // A repo name can start with a dot, so the owner/name
    // capture must allow dots and strip a trailing .git rather than excluding dots outright.
    const m = cfg.match(/url\s*=\s*\S*github\.com[:/]([^/\s]+\/\S+?)(?:\.git)?\s*$/m);
    return m ? `github:repo:${m[1]}` : null;
  } catch {
    return null;
  }
}

/** True when the env file is tracked in the config repo — i.e. a repo compromise is an env compromise. */
function envIsTracked(): boolean {
  const proc = Bun.spawnSync(["git", "-C", getClaudeDir(), "ls-files", "--error-unmatch", ".env"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return proc.exitCode === 0;
}

export const secrets: Collector = {
  name: "secrets",
  async collect(): Promise<CollectResult> {
    // Skip collection when the optional registry tool is absent.
    const tools = collectorTools();
    if (!tools.registry || !existsSync(tools.registry)) {
      return { complete: false, skipped: true, assets: [], edges: [] };
    }
    const registry = await readRegistry(tools.registry);
    if (!registry) {
      // Tool IS present but failed or returned garbage: that is a real fault. Emit
      // nothing rather than a half-graph — an incomplete credential list read as
      // complete is worse than no list.
      throw new Error("credential registry tool failed — refusing partial credential graph");
    }

    const assets: AssetObs[] = [];
    const edges: EdgeObs[] = [];
    const tiers = await tierMembership(tools.detector);
    const classified = new Set(registry.keys.map((k) => k.name));

    // Deployed-only credentials — worker secrets pushed with `wrangler secret put` — never
    // touch the env file, so the registry's derived key list misses them entirely. The
    // curated overlay still has an opinion about them, and applying it here is what keeps an
    // exposure report ranked instead of alphabetical. Only EXPLICIT overlay rows are used: a
    // glob like `*_URL` exists to catch env-file config and must not silently classify a
    // deployed secret nobody has looked at. Emitted first so the tier and env passes below
    // overwrite anything they also know about.
    const rules = registry.rules ?? [];
    for (const rule of rules) {
      if (rule.isGlob || classified.has(rule.pattern)) continue;
      assets.push({
        kind: "credential",
        key: `credential:${rule.pattern}`,
        name: rule.pattern,
        attrs: {
          priority: rule.priority,
          cadence: rule.cadence,
          vendor: "Cloudflare",
          classification: "worker secret (deployed only, not in the env file)",
          dependencies: rule.dependencies,
        },
      });
    }

    // Graph-only credentials the tier shapes flag as critical. Without this they'd carry no
    // priority and an exposure report would rank the most dangerous credentials LAST.
    for (const [name, tier] of tiers) {
      if (classified.has(name)) continue;
      assets.push({
        kind: "credential",
        key: `credential:${name}`,
        name,
        attrs: {
          priority: "CRITICAL",
          tier,
          vendor: "—",
          classification: "compromise-tier by shape",
          dependencies: "not in the env file — classify in RegistryOverlay.md",
        },
      });
    }

    for (const k of registry.keys) {
      // Identifiers are not credentials, but some are bound into workers as secret_text,
      // so the Cloudflare collector has already put them in the graph. Stamp them as
      // identifiers rather than skipping: an unstamped stub reads as "unclassified secret"
      // and pulls attention that belongs on real credentials.
      if (k.classification === "identifier") {
        assets.push({
          kind: "credential",
          key: `credential:${k.name}`,
          name: k.name,
          attrs: { vendor: k.vendor, classification: "identifier (not a secret)", priority: "LOW" },
        });
        continue;
      }
      assets.push({
        kind: "credential",
        key: `credential:${k.name}`,
        name: k.name,
        attrs: {
          priority: k.priority,
          cadence: k.cadence,
          vendor: k.vendor,
          classification: k.classification,
          dependencies: k.dependencies,
        },
      });
    }
    // Only env-file credentials are held by this machine and the config repo.
    const credentialKeys = assets.filter((a) => classified.has(String(a.name))).map((a) => a.key);

    // 1. This machine holds the env file, therefore every credential in it.
    const machineKey = `machine:${hostname()}`;
    assets.push({ kind: "machine", key: machineKey, name: hostname() });
    for (const key of credentialKeys) {
      edges.push({ kind: "HOLDS", srcKey: machineKey, dstKey: key, srcKind: "machine", dstKind: "credential" });
    }

    // 2. The config repo, when the env file is tracked in it.
    const repoKey = configRepoKey();
    if (repoKey && envIsTracked()) {
      for (const key of credentialKeys) {
        edges.push({ kind: "HOLDS", srcKey: repoKey, dstKey: key, srcKind: "repo", dstKind: "credential" });
      }
    }

    // Orphans: names in env history no longer present. Tracked so a compromise triage can
    // still name them — they may be live at the vendor with nothing watching them.
    for (const name of registry.orphans) {
      assets.push({
        kind: "credential",
        key: `credential:${name}`,
        name,
        attrs: { priority: "ORPHAN", status: "not in current env — verify revoked at vendor" },
      });
    }

    return { complete: true, assets, edges };
  },
};
