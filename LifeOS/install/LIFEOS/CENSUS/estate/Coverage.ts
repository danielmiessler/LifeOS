/**
 * Coverage — Atlas's finder leg into Achilles (security-audit-unification ISC-56, ISC-57; finder manifest `atlas`).
 *
 * The denominator is every public hostname we serve: an active Atlas domain with a fresh observation and a live
 * SERVES edge from a Worker. A host is covered when a curated scanner target MONITORS it, when the scanner's last
 * report checked it by name (discovered targets get generic hygiene), or when the deploy gate's `workersDevExempt`
 * names its prefix with a reason. Everything else is exposure nothing watches, and with `--file` each one is an
 * Achilles entry under source `atlas` that clears itself once a later run sees the host covered.
 *
 * A run that cannot read the scanner's report is `blocked`: it files nothing and clears nothing, because a finder
 * that did not see proves nothing (ISC-2).
 *
 * The graph is Atlas's, read from the record (Observe.ts openStore); Atlas keeps no database (Atlas ISA F7).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getClaudeDir } from "../../TOOLS/Paths.ts";
import type { Store } from "./Store";

export interface Exemption { prefix: string; reason: string }
export interface CoverageInputs {
  served: string[];
  curated: Set<string>;
  scanned: Set<string> | null;
  exempt: Exemption[];
}
export interface CoverageReport {
  status: "complete" | "blocked";
  served: number;
  covered_curated: number;
  covered_scanned: number;
  exempt: number;
  uncovered: string[];
  error?: string;
}

/** Pure: which served hosts no finder reaches. A null scan set means the scanner was unreadable: blocked. */
export function coverage(i: CoverageInputs): CoverageReport {
  const hosts = [...new Set(i.served.map((h) => h.toLowerCase()))].sort();
  if (i.scanned === null) return { status: "blocked", served: hosts.length, covered_curated: 0, covered_scanned: 0, exempt: 0, uncovered: [] };
  let curated = 0, scanned = 0, exempt = 0;
  const uncovered: string[] = [];
  for (const h of hosts) {
    if (i.curated.has(h)) curated++;
    else if (i.scanned.has(h)) scanned++;
    else if (i.exempt.some((e) => h.startsWith(e.prefix))) exempt++;
    else uncovered.push(h);
  }
  return { status: "complete", served: hosts.length, covered_curated: curated, covered_scanned: scanned, exempt, uncovered };
}

export const coverageRef = (host: string) => `atlas:coverage:${host}`;

/** The hosts Atlas's graph says we serve, and the ones a curated scanner target monitors. Pure over the graph. */
export function graphInputs(store: Store): Pick<CoverageInputs, "served" | "curated"> {
  const g = store.graph;
  const served = new Set<string>();
  const curated = new Set<string>();
  for (const e of Object.values(g.edges)) {
    if (e.status !== "active") continue;
    const dst = g.assets[e.dst];
    if (!dst) continue;
    // Served: an active domain with a fresh observation and a live SERVES edge into it.
    if (e.kind === "SERVES" && dst.kind === "domain" && dst.status === "active" && Object.values(dst.obs).some((o) => o.fresh)) served.add(e.dst);
    if (e.kind === "MONITORS" && g.assets[e.src]?.kind === "target") curated.add(dst.name.toLowerCase());
  }
  return { served: [...served].sort().map((k) => g.assets[k]!.name), curated };
}

/** The live inputs: Atlas's graph, the scanner's last report, the deploy gate's exemptions. */
export async function liveInputs(store?: Store): Promise<CoverageInputs & { error?: string }> {
  const { served, curated } = graphInputs(store ?? await (await import("./Observe")).openStore());
  const gate = join(getClaudeDir(), "LIFEOS/USER/CONFIG/deploy-registration-gate.json");
  const exempt = existsSync(gate) ? ((JSON.parse(readFileSync(gate, "utf8")) as { workersDevExempt?: Exemption[] }).workersDevExempt ?? []) : [];
  let scanned: Set<string> | null = null;
  let error: string | undefined;
  try {
    const { scannerConfig } = await import("../../TOOLS/AchillesSync");
    const cfg = scannerConfig();
    if (!cfg) throw new Error("no scanner config");
    const r = await fetch(`${cfg.url}/report`, { headers: { Authorization: `Bearer ${cfg.token}` }, redirect: "error", signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`scanner /report HTTP ${r.status}`);
    const rep = (await r.json()) as { checks?: Array<{ target?: unknown }> };
    if (!Array.isArray(rep.checks) || rep.checks.length === 0) throw new Error("scanner /report has no checks");
    scanned = new Set(rep.checks.map((c) => String(c.target ?? "").toLowerCase()).filter(Boolean));
  } catch (e) {
    error = String((e as Error).message ?? e).slice(0, 200);
  }
  return { served, curated, scanned, exempt, error };
}

/** File each uncovered host, clear each covered one. Only a complete report writes. */
export async function fileCoverage(rep: CoverageReport, allServed: string[]): Promise<{ filed: Array<{ host: string; status: string; id: string }>; cleared: string[] }> {
  const out = { filed: [] as Array<{ host: string; status: string; id: string }>, cleared: [] as string[] };
  if (rep.status !== "complete") return out;
  const A = await import("../../TOOLS/Achilles");
  const r = A.loadRegistry();
  const ctx = { riskMap: A.loadRiskMap(), kev: A.loadKev(), actor: "atlas" };
  for (const host of rep.uncovered) {
    const res = A.addEntry(r, {
      title: `No security finder covers ${host}`,
      description: "A public host we serve that no curated scanner target monitors, the scanner did not check, and no deploy-gate exemption names. Register it as a scanner target (Bunker security plane) or record why it needs none.",
      source: "atlas",
      source_ref: coverageRef(host),
      dedupe_key: `coverage@${host}`,
      category: "technical",
      severity: "medium",
      affected: [host],
      evidence: [`atlas coverage ${new Date().toISOString()}: served, unmonitored, unscanned, unexempt`],
    }, ctx);
    out.filed.push({ host, status: res.status, id: res.id });
  }
  const uncovered = new Set(rep.uncovered);
  for (const host of allServed.map((h) => h.toLowerCase())) {
    if (uncovered.has(host)) continue;
    if (A.clearRef(r, coverageRef(host), `atlas coverage ${new Date().toISOString()}: covered`) === "closed") out.cleared.push(host);
  }
  A.saveRegistry(r);
  return out;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const inputs = await liveInputs();
  const rep = { ...coverage(inputs), ...(inputs.error ? { error: inputs.error } : {}) };
  const filing = args.includes("--file") ? await fileCoverage(rep, inputs.served) : null;
  const out = { ...rep, ...(filing ? { filed: filing.filed, cleared: filing.cleared } : {}) };
  if (args.includes("--json")) console.log(JSON.stringify(out));
  else {
    console.log(`Coverage ${rep.status}: ${rep.served} served hosts · ${rep.covered_curated} curated · ${rep.covered_scanned} scanned · ${rep.exempt} exempt · ${rep.uncovered.length} uncovered`);
    for (const h of rep.uncovered) console.log(`  ✗ ${h}`);
    if (rep.error) console.log(`  blocked: ${rep.error}`);
  }
  process.exit(rep.status === "blocked" ? 2 : 0);
}
