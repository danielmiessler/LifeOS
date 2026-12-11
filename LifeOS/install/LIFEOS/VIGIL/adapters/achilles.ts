/**
 * Achilles new high-severity finding adapter: the event carries the registry entry's own description, affected items, first-seen time and work issue.
 * A critical texts on registration. A high goes to the digest (ISC-66): it reaches the phone only through the remediation loop's one
 * batched escalation text, when the loop cannot fix it or needs a decision, so one weakness is never texted twice. @version 0.0.4.0
 */
import { homedir } from "node:os"; import { join } from "node:path"; import type { VigilEvent } from "../../REPLAY/lib/refuse"; import { clip, event, jsonFile, need, withCursor } from "./common";
import { readFileSync } from "node:fs";
import { getClaudeDir } from "../../TOOLS/Paths";
import type { RemediationState } from "../../TOOLS/AchillesRemediate";
import { registryPath } from "../../TOOLS/Achilles";
import { plainClause } from "../../TOOLS/TextFormat";
import { alertText, type AlertQuestion } from "../../SOCRATES/Alert";
import { loadQuestions } from "../../SOCRATES/Registry";

/** ISC-79: cancellation follows a queued copy to the send boundary. Unknown or unreadable intent
 * stays live: only matched, persisted evidence may suppress a decision the principal still needs to hear. */
export function stillLive(e: VigilEvent, path = join(getClaudeDir(), "LIFEOS/USER/SECURITY/ACHILLES/remediation.json")): boolean {
  if (!e.ref?.startsWith("achilles-escalation:") || typeof e.meta?.key !== "string") return true;
  try {
    const st = JSON.parse(readFileSync(path, "utf8")) as RemediationState;
    const text = st.texts?.find((t) => t.key === e.meta!.key);
    if (!text) return true;
    if (text.cancelled) return false;
    if (!text.entries.length) return true;
    return !text.entries.every((entry) => {
      const r = st.escalations?.find((r) => r.id === entry.id && r.kind === entry.kind && r.at === entry.at);
      return r?.dropped === "entry_closed" || !!r?.delivered;
    });
  } catch { return true; }
}
type Entry = { id?: string; key?: string; title?: string; severity?: string; description?: string; evidence?: string[]; affected?: string[]; first_seen?: string; work_issue?: number | null; ul_issue?: number | null; source_ref?: string; category?: string; status?: string };
type Registry = { entries?: Entry[]; findings?: Entry[] } | Entry[];
/** owner/name of the work repo, resolved in live() from the install's work config; null keeps the issue number and drops the link. */
let workRepo: string | null = null;
/** The linked work-issue number; `ul_issue` is the key registries carried before 2026-10-13. */
const issueOf = (x: Entry): number | null => typeof x.work_issue === "number" ? x.work_issue : typeof x.ul_issue === "number" ? x.ul_issue : null;
const rows = (x?: Registry) => Array.isArray(x) ? x : Array.isArray(x?.entries) ? x.entries : Array.isArray(x?.findings) ? x.findings : [];
/**
 * The text the principal reads (PREFERENCES § Urgent notifications → Relay): the entry's own words made plain, when it was found, and
 * that it is being worked. Affected hosts and paths, evidence, the source record, the work issue number and the show command are
 * machinery: they stay in the registry and in meta, and the 🔗 line carries the issue link.
 */
/** A Socrates finding texts as the check's name and the thing at risk, never "standing question SOC-NNNN failed N ticks". */
let questionCache: Map<string, AlertQuestion> | null = null;
export function socratesAlert(x: Entry, questions?: AlertQuestion[]): { title: string; body: string } | null {
  const m = x.source_ref?.match(/^socrates:(SOC-\d+)\|([^#]*)#/);
  if (!m) return null;
  let q: AlertQuestion | undefined;
  if (questions) q = questions.find((y) => y.id === m[1]);
  else {
    try { questionCache ??= new Map(loadQuestions().map((y) => [y.id, y])); } catch { questionCache = new Map(); }
    q = questionCache.get(m[1]!);
  }
  if (!q) return null;
  const value = x.description?.match(/Last value: (.+?)\.?$/)?.[1] ?? null;
  return alertText(q, m[2] || x.affected?.[0] || null, value);
}
export function plainTitleOf(x: Entry): string {
  const soc = socratesAlert(x);
  if (soc) return soc.title;
  return plainClause(x.title ?? "", 100, 2) ?? (x.description ? plainClause(x.description, 100) : null) ?? `A ${x.severity === "critical" ? "critical" : "serious"} security weakness`;
}
export function summarize(x: Entry, _id: string): string {
  const soc = socratesAlert(x);
  // A Socrates check alert is the check name as title and this one line under it, nothing appended.
  if (soc) return soc.body;
  const said = x.description ? plainClause(x.description, 240) : null;
  // Every Achilles alert is the same card: its name as the title and what is at risk under it, with no "Found at … I'm working on it"
  // tail.
  return said && said !== plainTitleOf(x) ? said : `A ${x.severity === "critical" ? "critical" : "serious"} security weakness, being fixed now.`;
}
const RANK: Record<string, number> = { info: 0, informational: 0, low: 1, medium: 2, high: 3, critical: 4 };
/** Only a live finding is news: remediated, accepted, informational and false-positive entries never announce as new (entries without a status are treated as open). */
const isOpen = (x?: Entry) => !!x && (x.status === undefined || x.status === "open");
export function diff(prev: Registry | undefined, next: Registry, repo: string | null = workRepo): VigilEvent[] {
  const before = new Map(rows(prev).map((x) => [String(x.id ?? x.key), x]));
  return rows(next).flatMap((x) => {
    const id = String(x.id ?? x.key ?? x.title ?? "finding"), sev = x.severity?.toLowerCase() ?? "", was = before.get(id), wasSev = was?.severity?.toLowerCase() ?? "";
    if (!isOpen(x) || (RANK[sev] ?? 0) < RANK.high!) return [];
    // A high raised to critical is news on its own: the high never texted (ISC-66), so the rise is the first text.
    const state = !was ? "open" : !isOpen(was) ? "reopened" : (RANK[wasSev] ?? 0) < (RANK[sev] ?? 0) ? "escalated" : "";
    if (!state) return [];
    const title = `${state === "open" ? "" : state === "reopened" ? "Back again: " : `Now ${sev}: `}${plainTitleOf(x)}`;
    const e = event("achilles", id, state, sev === "critical" ? "critical" : "medium", sev === "critical" || state === "escalated" ? title : `High: ${title}`, summarize(x, id), "security", issueOf(x) !== null && repo ? `https://github.com/${repo}/issues/${issueOf(x)}` : null, state === "open" ? undefined : `${state}:${x.first_seen ?? ""}:${sev}`);
    // ISC-47: bound the complete phone body, including Vigil's severity/title prefix. Overflow stays in the registry entry,
    // and the show command rides in meta for the terminal and the dashboard, never on the phone.
    const budget = 399 - `${e.severity.toUpperCase()}: ${e.title} — `.length;
    const summary = sev === "critical" && e.summary.length > budget ? clip(e.summary, budget) : e.summary;
    return [{ ...e, summary, meta: { ...(e.meta ?? {}), registered_severity: sev, entry: id, look: `bun LIFEOS/TOOLS/Achilles.ts show ${id}` } }];
  });
}
async function resolveWorkRepo(): Promise<string | null> { try { const base = getClaudeDir(); const { loadWorkConfig } = await import(join(base, "hooks/lib/work-config.ts")); const repo = loadWorkConfig().repo; return typeof repo === "string" && repo.includes("/") ? repo : null; } catch { return null; } }
export async function live(): Promise<Registry> { workRepo = await resolveWorkRepo(); const registry = jsonFile<Registry>(registryPath()); need(Array.isArray(registry) || Array.isArray(registry.entries) || Array.isArray(registry.findings), "achilles registry entries or findings array"); need(rows(registry).every((row) => typeof row.id === "string" || typeof row.key === "string"), "achilles finding id or key"); return registry; }
export const read = () => withCursor("achilles", live, diff);
