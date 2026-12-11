#!/usr/bin/env bun
/**
 * census estate — the estate half of Census, the asset management system: collectors and the graph queries
 * (formerly the Atlas CLI; Census ISA F15). Atlas is the map Pulse draws from this graph.
 *
 *   census estate sync [collector ...] [--targeted <scope>]   reconcile (default: all collectors)
 *   census estate tick                                        events-then-hourly entry for the atlas workflow
 *   census estate status                                      per-collector runs + asset/edge counts
 *   census estate owns <key>                                  what deleting <key> orphans (OWNS closure)
 *   census estate blast <key>                                 what operationally relies on <key>
 *   census estate exposed <key>                               which credentials <key> would leak if compromised
 *   census estate stale                                       assets no longer observed
 *   census estate unregistered                                active domains missing security-plane coverage
 *   census estate injection                                   ingestion surfaces by trust class + control coverage
 *   census estate reach <key>                                 what an injection at <key> could ultimately drive
 *   census estate models [--json] [--scope <s>] [--stale]      every model, where it is used, each use's status, source coverage
 *   census estate insights [--refresh [--force]]             structural metrics; --refresh writes them and the narrative cache
 *   census estate list [--kind k,..] [--status s] [--collector c] [--fresh] [--bare] [--match text]
 *                                                     assets with their attrs, filtered
 *   census estate edges <key> [--kind K] [--in]               the edges out of <key> (into it with --in)
 *   census estate credentials                                 every credential name with the assets actively holding it
 *   census estate export                                      write the redacted Pulse snapshot
 *
 * Atlas keeps no database (ISA F7): the graph is the Replay record's fold, read by every command
 * and written back one collector run at a time (Observe.ts). `census estate sql` is retired with the SQLite
 * store; `list`, `edges` and `credentials` answer what it was used for.
 *
 * Atlas is DERIVED EVIDENCE. For destructive ops the provider's authority API remains
 * the authority; `census estate owns` runs alongside it, never instead of it (Verification.md rule 6, restore parity).
 */

import { existsSync, readFileSync, renameSync } from "node:fs";
// ported from public PR #1740, @elhoim
import { atomicWriteText } from "../../PULSE/lib/atomic-write";
import { EVENTS_PATH, SNAPSHOT_PATH, Store, type Collector } from "./Store";
import { logObserve, openStore, readAtlas, runCollector } from "./Observe";
import type { GraphState } from "./Graph";
import { cloudflare } from "./collectors/Cloudflare";
import { github } from "./collectors/Github";
import { projects } from "./collectors/Projects";
import { infraInventory } from "./collectors/InfraInventory";
import { launchd } from "./collectors/Launchd";
import { systemd } from "./collectors/Systemd";
import { gear } from "./collectors/Gear";
import { secrets } from "./collectors/Secrets";
import { injection } from "./collectors/Injection";
import { docker } from "./collectors/Docker";
import { modelCollectors } from "./collectors/Models";
import { modelsView, renderModels, type UseStatus } from "./ModelsView";
import { atlasModelsEvent, emitSafe } from "../../TOOLS/ModelEstateVigil";
import { refreshInsights } from "./Insights";

// The two service collectors are platform-exclusive: exactly one is ever registered,
// so a macOS install's collector set is byte-for-byte what it was before systemd
// existed, and `census estate sync systemd` there fails loud as an unknown collector rather
// than quietly reporting an incomplete run for a backend the machine cannot have.
// ported from public PR #1743, @schmetti-dev
const SERVICE_COLLECTOR = process.platform === "linux" ? systemd : launchd;

// Docker registers only when the CLI is on PATH: a machine without docker gets
// no docker rows at all rather than a permanently PARTIAL sync, and
// `census estate sync docker` there fails loud as an unknown collector — the same
// shape as the platform-exclusive service collectors above.
// ported from public PR #2046, @asdf8675309
const OPTIONAL_COLLECTORS: Collector[] = Bun.which("docker") ? [docker] : [];

const COLLECTORS: Record<string, Collector> = Object.fromEntries(
  [cloudflare, github, projects, infraInventory, SERVICE_COLLECTOR, gear, secrets, injection, ...modelCollectors, ...OPTIONAL_COLLECTORS].map((c) => [c.name, c]),
);

const FULL_SYNC_INTERVAL_MS = 60 * 60 * 1000;

async function runSync(names: string[], scope: string): Promise<number> {
  let failures = 0;
  // The graph as the record holds it after the last run that applied: what the snapshot is exported from.
  let graph: GraphState | null = null;
  for (const name of names) {
    const collector = COLLECTORS[name];
    if (!collector) {
      console.error(`unknown collector: ${name} (have: ${Object.keys(COLLECTORS).join(", ")})`);
      failures++;
      continue;
    }
    // Collect, then commit to the record; a failed collector writes NOTHING, so prior graph state stays intact.
    // Once the run has applied, its write step can never fail it: a write failure is a Replay event (ISC-65).
    const run = await runCollector(collector, scope, {
      onApplied: ({ runId, swept, result }) => console.log(
        `✓ ${name}: ${result.assets.length} assets, ${result.edges.length} edges ` +
        `(run ${runId}, ${result.complete ? "complete" : "PARTIAL"}${swept ? ", swept" : ""})`,
      ),
    });
    if (!run.ok) {
      failures++;
      console.error(`✗ ${name}: ${run.error}`);
      continue;
    }
    graph = run.graph;
    logObserve(name, run.observe);
  }
  const store = new Store(graph ?? (await readAtlas()).graph);
  atomicWriteText(SNAPSHOT_PATH, JSON.stringify(store.exportSnapshot()));
  // Every run that included the model collectors leaves one Vigil line, quiet runs included (Model Estate ISC-47).
  const modelRuns = names.filter((n) => n.startsWith("models-"));
  if (modelRuns.length) emitSafe(atlasModelsEvent(modelsView(store), modelRuns, `${scope}:${new Date().toISOString().slice(0, 13)}:${modelRuns.join(",")}`));
  return failures;
}

/** Consume hint events (from the PostToolUse hook) → targeted syncs. Hints never write facts. */
async function processEvents(): Promise<boolean> {
  if (!existsSync(EVENTS_PATH)) return false;
  const claimed = `${EVENTS_PATH}.processing`;
  renameSync(EVENTS_PATH, claimed); // atomic claim; new hints start a fresh file
  const lines = readFileSync(claimed, "utf8").split("\n").filter(Boolean);
  const sources = new Set<string>();
  for (const line of lines) {
    try {
      const evt = JSON.parse(line) as { source?: string };
      if (evt.source && COLLECTORS[evt.source]) sources.add(evt.source);
    } catch { /* malformed hint = ignored; reconciliation heals */ }
  }
  if (sources.size === 0) return false;
  console.log(`events: ${lines.length} hints → targeted sync of [${[...sources].join(", ")}]`);
  // Targeted scope: full re-collect of the hinted source, but scope != 'full' so it can never sweep.
  await runSync([...sources], "targeted:events");
  return true;
}

/** The value after `flag` in the arguments, if any. */
function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

const [cmd, ...rest] = process.argv.slice(2);

switch (cmd) {
  case "sync": {
    const targetedIdx = rest.indexOf("--targeted");
    const scope = targetedIdx >= 0 ? `targeted:${rest[targetedIdx + 1] ?? "manual"}` : "full";
    // `models` names the whole model-estate group (one collector per source, so each sweeps on its own).
    const names = rest.filter((a, i) => !a.startsWith("--") && (targetedIdx < 0 || i !== targetedIdx + 1))
      .flatMap((n) => (n === "models" ? modelCollectors.map((c) => c.name) : [n]));
    process.exit(await runSync(names.length ? names : Object.keys(COLLECTORS), scope));
  }
  case "tick": {
    const handled = await processEvents();
    const due = Date.now() - (await openStore()).lastFullSyncAt() > FULL_SYNC_INTERVAL_MS;
    if (due) process.exit(await runSync(Object.keys(COLLECTORS), "full"));
    if (!handled) console.log("tick: nothing to do");
    process.exit(0);
  }
  case "status": {
    console.log(JSON.stringify((await openStore()).status(), null, 2));
    break;
  }
  case "owns":
  case "blast": {
    const key = rest[0];
    if (!key) { console.error(`usage: census estate ${cmd} <canonical-key>`); process.exit(2); }
    const store = await openStore();
    const rows = cmd === "owns" ? store.owns(key) : store.blast(key);
    if (!store.assetByKey(key)) console.error(`⚠️ ${key} not in graph — check the key, or sync first`);
    console.log(JSON.stringify(rows, null, 2));
    console.log(`${rows.length} asset(s). Derived evidence only — confirm against the provider authority API before destructive ops.`);
    break;
  }
  case "exposed": {
    const key = rest[0];
    if (!key) { console.error("usage: census estate exposed <canonical-key>"); process.exit(2); }
    const store = await openStore();
    if (!store.assetByKey(key)) console.error(`⚠️ ${key} not in graph — check the key, or sync first`);
    const rows = store.exposed(key).map((r) => {
      let attrs: Record<string, unknown> = {};
      try { attrs = JSON.parse(String(r.attrs ?? "{}")); } catch { /* keep empty */ }
      return { credential: r.display_name, priority: attrs.priority ?? "UNKNOWN", vendor: attrs.vendor ?? "—", dependencies: attrs.dependencies ?? "—" };
    });
    const order = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "DEFER", "ORPHAN", "UNKNOWN"];
    rows.sort((a, b) => order.indexOf(String(a.priority)) - order.indexOf(String(b.priority)) || String(a.credential).localeCompare(String(b.credential)));
    console.log(JSON.stringify(rows, null, 2));
    const crit = rows.filter((r) => r.priority === "CRITICAL").length;
    console.log(`${rows.length} credential(s) exposed, ${crit} compromise-tier. Rotation order is this list, top down.`);
    console.log("Contain the asset BEFORE rotating — rotating into a live foothold just hands over the new value.");
    break;
  }
  case "stale": {
    console.log(JSON.stringify((await openStore()).stale(), null, 2));
    break;
  }
  case "unregistered": {
    console.log(JSON.stringify((await openStore()).unregistered(), null, 2));
    break;
  }
  case "injection": {
    const store = await openStore();
    const surfaces = store.injectionSurfaces();
    if (surfaces.length === 0) {
      console.error("no ingestion surfaces in graph — run `census estate sync injection` first");
      process.exit(1);
    }
    const band = (r: Record<string, unknown>) =>
      Number(r.blocking) > 0 ? "governed" : Number(r.advisory) > 0 ? "advisory-only" : "UNGOVERNED";
    const rows = surfaces.map((r) => ({
      surface: r.canonical_key,
      trust: r.trust,
      channel: r.channel,
      persists: !!r.persists,
      band: band(r),
      controls: r.controls ?? "—",
      notes: r.notes,
    }));
    console.log(JSON.stringify({ surfaces: rows, capabilities: store.injectionCapabilities() }, null, 2));
    const untrusted = rows.filter((r) => r.trust === "untrusted");
    const ungoverned = untrusted.filter((r) => r.band === "UNGOVERNED");
    const durable = untrusted.filter((r) => r.persists && r.band !== "governed");
    console.log(`${rows.length} surface(s), ${untrusted.length} untrusted, ${ungoverned.length} ungoverned.`);
    console.log(`${durable.length} untrusted+persistent surface(s) with nothing blocking — injected text there outlives the session.`);
    console.log("Every surface reaches every capability; the control column is the only thing that varies. Rank remediation by it.");
    break;
  }
  case "reach": {
    const key = rest[0];
    if (!key) { console.error("usage: census estate reach <ingest:...|capability:...>"); process.exit(2); }
    const store = await openStore();
    if (!store.assetByKey(key)) console.error(`⚠️ ${key} not in graph — check the key, or sync first`);
    const rows = store.injectionReach(key);
    console.log(JSON.stringify(rows, null, 2));
    const caps = rows.filter((r) => r.kind === "capability");
    const irrev = caps.filter((r) => String(r.attrs ?? "").includes('"reversible":false')).length;
    console.log(`${caps.length} capability/ies reachable, ${irrev} of them irreversible.`);
    break;
  }
  case "models": {
    const store = await openStore();
    const view = modelsView(store, { scope: flagValue(rest, "--scope"), status: rest.includes("--stale") ? "stale" : (flagValue(rest, "--status") as UseStatus | undefined) });
    if (Object.keys(view.coverage).length === 0) { console.error("no model sources in graph — run `census estate sync models` first"); process.exit(1); }
    console.log(rest.includes("--json") ? JSON.stringify(view, null, 2) : renderModels(view));
    break;
  }
  case "credentials": {
    // Names and holder keys only, never attrs: what DetectCriticalKeys joins against the env file's names.
    console.log(JSON.stringify((await openStore()).credentialHolders(), null, 2));
    break;
  }
  case "list": {
    const kinds = flagValue(rest, "--kind")?.split(",").map((k) => k.trim()).filter(Boolean);
    const status = flagValue(rest, "--status");
    const collector = flagValue(rest, "--collector");
    const match = flagValue(rest, "--match")?.toLowerCase();
    const store = await openStore();
    const rows = store.keys().flatMap((key) => {
      const a = store.graph.assets[key]!;
      if (kinds && !kinds.includes(a.kind)) return [];
      if (status && a.status !== status) return [];
      if (collector && !a.obs[collector]) return [];
      if (rest.includes("--fresh") && !(collector ? a.obs[collector]!.fresh : Object.values(a.obs).some((o) => o.fresh))) return [];
      if (rest.includes("--bare") && Object.keys(a.attrs).length > 0) return [];
      if (match && !key.toLowerCase().includes(match) && !a.name.toLowerCase().includes(match)) return [];
      return [{ kind: a.kind, canonical_key: key, display_name: a.name, status: a.status, attrs: a.attrs }];
    });
    console.log(JSON.stringify(rows, null, 2));
    break;
  }
  case "edges": {
    const key = rest[0];
    if (!key || key.startsWith("--")) { console.error("usage: census estate edges <canonical-key> [--kind K] [--in]"); process.exit(2); }
    const kind = flagValue(rest, "--kind");
    const inbound = rest.includes("--in");
    const store = await openStore();
    if (!store.assetByKey(key)) console.error(`⚠️ ${key} not in graph — check the key, or sync first`);
    const rows = Object.values(store.graph.edges)
      .filter((e) => (inbound ? e.dst : e.src) === key && (!kind || e.kind === kind))
      .map((e) => {
        const other = inbound ? e.src : e.dst;
        const o = store.graph.assets[other];
        return { kind: e.kind, status: e.status, canonical_key: other, other_kind: o?.kind ?? null, display_name: o?.name ?? null };
      })
      .sort((x, y) => (x.kind < y.kind ? -1 : x.kind > y.kind ? 1 : x.canonical_key < y.canonical_key ? -1 : x.canonical_key > y.canonical_key ? 1 : 0));
    console.log(JSON.stringify(rows, null, 2));
    break;
  }
  case "sql": {
    console.error("census estate sql is retired: Atlas keeps no database (ISA F7). Use `census estate list`, `census estate edges`, `census estate credentials` or a named query.");
    process.exit(2);
  }
  case "insights": {
    const metrics = (await openStore()).insights();
    if (!rest.includes("--refresh")) {
      console.log(JSON.stringify(metrics, null, 2));
      break;
    }
    // The atlas workflow's second step (Pulse ISC-56): one JSON value on stdout, exit 1 when the narrative call failed.
    // `--force` also arrives on stdin as the workflow input {"force":true} when the Pulse Regenerate button starts the workflow.
    let force = rest.includes("--force");
    if (!force && !process.stdin.isTTY) {
      try {
        // The workflow step passes its input as {"input": <workflow input>}; a bare {"force": true} works too.
        const stdin = JSON.parse((await Bun.stdin.text()) || "null") as { force?: unknown; input?: { force?: unknown } | null } | null;
        force = stdin?.input?.force === true || stdin?.force === true;
      } catch { /* no input */ }
    }
    const result = await refreshInsights(metrics, { force });
    console.log(JSON.stringify(result));
    process.exit(result.ok ? 0 : 1);
  }
  case "export": {
    atomicWriteText(SNAPSHOT_PATH, JSON.stringify((await openStore()).exportSnapshot()));
    console.log(`snapshot → ${SNAPSHOT_PATH}`);
    break;
  }
  default:
    console.log("census estate: sync | tick | status | models | owns <key> | blast <key> | exposed <key> | injection | reach <key> | stale | unregistered | insights [--refresh [--force]] | list | edges <key> | credentials | export");
    process.exit(cmd ? 2 : 0);
}
