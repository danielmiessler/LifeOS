/**
 * Child process for modules/hillclimb.ts (Pulse ISA F35, ISC-691): reads the HillClimb ledger, each climb's idea
 * generations and the open Upgrades records HillClimb filed, and prints them as one JSON object. Run apart from the
 * Pulse event loop because the Upgrades store parses every record file synchronously.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ledgerDir, listClimbs, loadExperiments } from "../../../skills/HillClimb/Tools/HillClimb.ts";
import { listUpgrades } from "../../TOOLS/Upgrades";

function gens(id: string) {
  const dir = join(ledgerDir(), id, "ideate");
  if (!existsSync(dir)) return [];
  const out: unknown[] = [];
  for (const f of readdirSync(dir).filter((f) => /^gen-\d+\.json$/.test(f))) {
    try { const g = JSON.parse(readFileSync(join(dir, f), "utf8")) as { proposals?: unknown }; if (Array.isArray(g.proposals)) out.push(g); } catch { /* skip a broken generation file */ }
  }
  return out;
}

const climbs = listClimbs().map((climb) => { let exps: unknown[] = []; try { exps = loadExperiments(climb.id); } catch { exps = []; } return { climb, exps, gens: gens(climb.id) }; });
let review: unknown[] = [];
try {
  review = listUpgrades({ source: "hillclimb" }).filter((r) => r.status === "recommended" || r.status === "accepted")
    .map((r) => ({ id: r.id, claim: String(r.claim ?? "").replace(/\s+/g, " ").trim().slice(0, 400), status: r.status, created: r.created, target: (r as { target?: string }).target ?? null }))
    .sort((a, b) => b.created.localeCompare(a.created));
} catch { review = []; }
process.stdout.write(JSON.stringify({ climbs, review }));
