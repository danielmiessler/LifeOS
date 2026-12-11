/**
 * Upgrade cards (Work ISA F9, ISC-143..145). Review owns the decision on a change to LifeOS and the check on whether
 * it helped; Work owns carrying it out. A yes becomes one card on the board that names its Upgrades record, and closing
 * that card records the change applied in the Ledger, which is what Review's proof and watch checks read from then on.
 *
 * @version 1.0.0.0
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import { getClaudeDir } from "../../TOOLS/Paths";
import { getPrincipalName } from "../../../hooks/lib/identity";
import { createCard, moveCard, type WorkCtx } from "./work";

/** The label every upgrade card carries, so its card is found with one page read, never the whole board. */
export const UPGRADE_LABEL = "upgrade-card";
export const UPGRADE_MARK = "Upgrades record: ";
const ID = /^Upgrades record: (\d{8}-\d{6}_[a-z0-9-]{1,120})\s*$/m;

/** The Upgrades record a card names, from the marker line in its body; null for any other card. */
export function upgradeIdOf(body: string | null | undefined): string | null {
  return ID.exec(body ?? "")?.[1] ?? null;
}

/** Finds the open card that names the record, or creates one, and moves it to in-progress (ISC-143). Returns its number.
 *  The card body names the principal from the install's identity config, never a name of its own. */
export async function ensureUpgradeCard(ctx: WorkCtx, id: string, title: string, principal: string = getPrincipalName()): Promise<number> {
  invariant(/^\d{8}-\d{6}_[a-z0-9-]{1,120}$/.test(id), `an upgrade card names one Upgrades record: ${id}`);
  const open = await ctx.gh.listOpenWithLabel(UPGRADE_LABEL);
  const hit = open.find((i) => upgradeIdOf(i.body) === id);
  const n = hit ? hit.number : (await createCard(ctx, {
    title: `[Upgrade] ${title.replace(/\s+/g, " ").trim()}`.slice(0, 200),
    body: `${UPGRADE_MARK}${id}\n\n${principal} said yes to this change. The session working it closes this card; closing it records the change applied in the Ledger, and Review then checks whether it helped.\n\nBefore closing, add one line saying what the proof needs, to this body or the closing summary: \`Proof: regression miss=<answer> test=<file> name=\"<case carrying the miss>\" pre-fix=<commit> fixed=<commit>\` or \`Proof: none: <why no proof applies>\`.`,
    labels: [UPGRADE_LABEL],
  })).number;
  // ISC-145: the card is the session's, so the dispatcher never picks it up beside the session.
  invariant(!(hit?.labels ?? []).includes(ctx.dispatchLabel), `upgrade card #${n} does not carry the dispatch label`);
  if (!hit?.labels.includes("Status:in-progress")) await moveCard(ctx, n, "in-progress");
  return n;
}

/** A regression plan as the Upgrades store takes it (Review ISA ISC-269); kept structural so this module never loads the store. */
export interface ProofPlanLike { kind: "regression"; miss: string; test: string; name: string; pre_fix: string; fixed: string }

/**
 * What a closing card says its proof needs (Work ISC-248, Review ISA ISC-270): the last `Proof:` line in the closing
 * summary, else in the card body. `Proof: none: <why>` gives a no-proof reason; `Proof: regression miss=… test=…
 * name="…" pre-fix=… fixed=…` gives a plan. No line, or one that does not parse, closes with a reason naming the card,
 * so the record reads proof owed for that reason rather than landing with nothing said. Pure.
 */
export function proofFromCard(card: { number: number; body: string }, summary: string): { proof_plan: ProofPlanLike } | { no_proof: string } {
  const line = [summary, card.body].map((t) => [...(t ?? "").matchAll(/^\s*`?Proof:\s*(.+?)`?\s*$/gm)].at(-1)?.[1]).find(Boolean);
  if (line && /^none\b/i.test(line)) {
    const why = line.replace(/^none\s*[:\-—]?\s*/i, "").trim();
    if (why.length >= 8) return { no_proof: why.slice(0, 300) };
  }
  if (line && /^regression\b/i.test(line)) {
    const kv: Record<string, string> = {};
    for (const m of line.matchAll(/([a-z-]+)=("([^"]*)"|\S+)/g)) kv[m[1]!] = m[3] ?? m[2]!;
    if (kv.miss && kv.test && kv.name && kv["pre-fix"] && kv.fixed) return { proof_plan: { kind: "regression", miss: kv.miss, test: kv.test, name: kv.name, pre_fix: kv["pre-fix"], fixed: kv.fixed } };
  }
  return { no_proof: `closed from Work card #${card.number} with no Proof line` };
}

export interface UpgradeDoneDeps {
  status: (id: string) => string | null;
  /** Writes the Ledger entry that marks the record applied (CreateUpdate.ts --upgrade-id). */
  ledger: (entry: { title: string; upgrade_id: string; purpose: string; proof_plan?: ProofPlanLike; no_proof?: string }) => void;
}

const realDoneDeps = (): UpgradeDoneDeps => ({
  status: (id) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getUpgrade } = require("../../TOOLS/Upgrades") as typeof import("../../TOOLS/Upgrades");
    return getUpgrade(id)?.status ?? null;
  },
  ledger: (entry) => {
    const r = spawnSync("bun", [join(getClaudeDir(), "LIFEOS/TOOLS/CreateUpdate.ts"), "--stdin"], {
      input: JSON.stringify({ ...entry, significance: "minor", change_type: "multi_area", expected_improvement: `What Upgrades record ${entry.upgrade_id} recommended` }),
      encoding: "utf8", timeout: 60_000,
    });
    if (r.status !== 0) throw new Error(`CreateUpdate failed for ${entry.upgrade_id}: ${(r.stderr || r.stdout || "").trim().slice(0, 300)}`);
  },
});

/**
 * After a card closes (ISC-144): a card that names an Upgrades record still accepted gets that record applied through a
 * Ledger entry. Any other card, or a record already applied, rejected or gone, is left as it is. Returns what it did.
 */
export function afterCardDone(card: { number: number; body: string }, summary: string, deps: UpgradeDoneDeps = realDoneDeps()): "applied" | "skipped" {
  const id = upgradeIdOf(card.body);
  if (!id || deps.status(id) !== "accepted") return "skipped";
  deps.ledger({ title: `Applied improvement from Work card ${card.number}`, upgrade_id: id, purpose: summary.trim().slice(0, 500) || `Work card ${card.number} closed`, ...proofFromCard(card, summary) });
  return "applied";
}
