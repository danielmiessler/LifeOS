/**
 * System health as Vigil news, posted as source `watcher` (the personal `health` adapter is the principal's body health) (running-work watch ISA, M8). Each tick reads the same verdict the Watcher page draws (LIFEOS/VIGIL/Health.ts)
 * and reports only the checks no other source already reports (ISC-42..43c): a check that reads wrong on two reads in a row is one high event,
 * watch is one medium event, a recovery is one info event (ISC-43d), and a check with no reading says nothing (ISC-43e). Read-only.
 * @version 0.0.1.0
 */
import type { VigilEvent } from "../../REPLAY/lib/refuse";
import { readJson, statePath } from "../../REPLAY/lib/collectState";
import { judge, readCaught, readInputs, type Health, type State } from "../Health";
import { event, withCursor } from "./common";

type Announced = "bad" | "watch" | null;
type Entry = { area: string; state: State; readout: string; detail: string; reads: number; announced: Announced; since: string };
export type Snapshot = { at: string; checks: Record<string, Entry> };
/** Where the principal reads the whole verdict. */
export const PAGE = "http://localhost:31337/watcher";

/** Pure: the next snapshot from one verdict and the last snapshot. A state is announced once it has held for two reads. */
export function step(prev: Snapshot | undefined, h: Health): Snapshot {
  const checks: Record<string, Entry> = {};
  for (const a of h.areas) for (const c of a.checks) {
    if (c.reportedBy !== null) continue;
    const p = prev?.checks?.[c.name], same = p !== undefined && p.state === c.state, reads = same ? p.reads + 1 : 1;
    const announced: Announced = c.state === "unknown" ? (p?.announced ?? null) : c.state === "ok" ? null : reads >= 2 ? c.state : (p?.announced ?? null);
    checks[c.name] = { area: a.title, state: c.state, readout: c.readout, detail: c.detail, reads, announced, since: same ? p.since : h.generated_at };
  }
  return { at: h.generated_at, checks };
}

/** Pure: one event per check whose announced state changed. The first read only sets the baseline. */
export function diff(prev: Snapshot | undefined, next: Snapshot): VigilEvent[] {
  if (!prev) return [];
  const out: VigilEvent[] = [];
  for (const [name, n] of Object.entries(next.checks)) {
    const was = prev.checks?.[name]?.announced ?? null;
    if (was === n.announced) continue;
    const what = `${n.area}, ${name.toLowerCase()}`;
    if (n.announced === "bad") out.push(event("watcher", `watcher:${name}`, "wrong", "high", `Something is wrong: ${what}`, `${n.detail} The Watcher page has the rest.`, "infra", PAGE, n.since));
    else if (n.announced === "watch") out.push(event("watcher", `watcher:${name}`, "watch", "medium", `Needs watching: ${what}`, `${n.detail} The Watcher page has the rest.`, "infra", PAGE, n.since));
    else out.push(event("watcher", `watcher:${name}`, "recovered", "info", `Healthy again: ${what}`, n.detail, "infra", PAGE, next.at));
  }
  return out;
}

export async function live(now: Date = new Date()): Promise<Snapshot> {
  const saved = readJson<Snapshot | undefined>(statePath("cursors", "watcher.json"), undefined), prev = saved && typeof saved.checks === "object" ? saved : undefined;
  let scan: Health extends never ? never : { trees: number; findings: { kind: string; title: string }[] } | null = null;
  try { const { liveScan } = await import("../../TOOLS/RunningScan"); const s = await liveScan(); scan = { trees: s.trees.length, findings: s.findings.map(({ kind, title }) => ({ kind, title })) }; }
  catch { /* the stuck-work check reads as no reading */ }
  return step(prev, judge({ ...readInputs(now), ...readCaught(now), scan }));
}
export const read = () => withCursor("watcher", () => live(), diff);
