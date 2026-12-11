/**
 * The Achilles registry → `finding` RES (record authority), species `vuln`,
 * state from the entry's status verbatim. Reads through Achilles's own
 * loadRegistry (which only migrates in memory).
 *
 * A technical finding links `affects` to every owned asset its affected names
 * resolve to (security-audit-unification ISC-114..116): an exact match on an
 * Atlas asset's name or key, else, for a platform name such as "Ubuntu", every
 * owned machine whose recorded details name it as a whole word. The link names
 * the asset by its `atlas:<canonical key>` alias, which the resolver maps to the
 * asset's RES, so the asset's "links in" are the findings open against it. A
 * name nothing matches is counted on the finding, never dropped.
 */
import { loadRegistry } from "../../TOOLS/Achilles";
import { ATLAS_KIND_MAP } from "../genera";
import { readAtlasSnapshot } from "./atlas";
import type { Adapter, Link } from "./common";
import { clip, compact } from "./common";

/** RES kinds a weakness can sit on. */
const ESTATE = new Set(["domain", "service", "machine", "app"]);

export interface EstateIndex {
  /** lowercased name, key or key tail → canonical keys */
  exact: Map<string, string[]>;
  /** owned machines, for platform names */
  machines: Array<{ key: string; name: string }>;
}

/** Owned, unexpired Atlas assets of an estate kind, indexed for name resolution, from Atlas's snapshot. Read-only. */
export function estateIndex(snapshotPath: string): EstateIndex | null {
  const snap = readAtlasSnapshot(snapshotPath);
  if (!snap) return null;
  {
    const exact = new Map<string, string[]>();
    const machines: EstateIndex["machines"] = [];
    const add = (k: string, key: string) => {
      const n = k.trim().toLowerCase();
      if (!n) return;
      const list = exact.get(n) ?? exact.set(n, []).get(n)!;
      if (!list.includes(key)) list.push(key);
    };
    // Currently observed only: an asset whose every observation went unfresh is on its way out (Atlas retires it after
    // two days), and a finding must not link to something the last full collector run no longer saw. A snapshot without
    // observations (a minimal one) has no freshness to read, so status alone decides there.
    const fresh = snap.observations ? new Set(snap.observations.filter((o) => o.fresh === 1).map((o) => o.asset_id)) : null;
    const rows = snap.assets.filter((a) => a.status !== "expired" && (fresh === null || fresh.has(a.id)));
    for (const a of rows) {
      const m = Object.prototype.hasOwnProperty.call(ATLAS_KIND_MAP, a.kind) ? ATLAS_KIND_MAP[a.kind] : undefined;
      if (!m || "skip" in m || !ESTATE.has(m.kind)) continue;
      let role = "";
      try { role = String((JSON.parse(a.attrs ?? "{}") as { role?: unknown }).role ?? ""); } catch { /* attrs unreadable: name only */ }
      add(a.display_name ?? "", a.canonical_key);
      add(role, a.canonical_key);
      add(a.canonical_key, a.canonical_key);
      add(a.canonical_key.split(":").pop() ?? "", a.canonical_key);
      // A gear device's role is its name ("Studio") and its display name is its details, where the platform is written.
      if (m.kind === "machine") machines.push({ key: a.canonical_key, name: `${role} ${a.display_name ?? ""}` });
    }
    return { exact, machines };
  }
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The canonical keys an affected name resolves to: exact first, then a whole-word platform match on owned machines. */
export function resolveAffected(name: string, idx: EstateIndex): string[] {
  const n = name.trim().toLowerCase();
  if (n.length < 2) return [];
  const exact = idx.exact.get(n);
  if (exact?.length) return exact;
  if (n.length < 3) return [];
  const word = new RegExp(`(^|[^a-z0-9])${escapeRe(n)}([^a-z0-9]|$)`, "i");
  return idx.machines.filter((m) => word.test(m.name)).map((m) => m.key);
}

export const achilles: Adapter = {
  name: "achilles",
  kinds: ["finding"],
  read(ctx, sink) {
    const reg = loadRegistry(ctx.paths.achillesRegistry);
    const idx = estateIndex(ctx.paths.atlasSnapshot);
    for (const e of reg.entries) {
      const links: Link[] = [];
      if (e.risk_ref) links.push({ rel: "risk", to: `risk:${e.risk_ref}` });
      let unresolved = 0;
      if (idx && e.category === "technical") {
        for (const name of e.affected ?? []) {
          const keys = resolveAffected(name, idx);
          if (!keys.length) unresolved++;
          for (const k of keys) if (!links.some((l) => l.to === `atlas:${k}`)) links.push({ rel: "affects", to: `atlas:${k}` });
        }
      }
      sink.res(e.id, {
        kind: "finding",
        key: e.id,
        title: clip(e.title) || e.id,
        state: e.status,
        links: links.length ? links : undefined,
        data: compact({
          species: "vuln",
          category: e.category,
          severity: e.severity,
          source_kind: e.source,
          first_seen: e.first_seen,
          closed_at: e.closed_at,
          fix_class: e.fix_class,
          work_issue: e.work_issue,
          cves: e.cves?.length || undefined,
          affected_unresolved: unresolved || undefined,
        }),
      });
    }
  },
};
