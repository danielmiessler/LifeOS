/** Socrates verdict-transition adapter: keys each answer by its own question_id and instance_key, never its position in the snapshot's answers list. @version 0.0.4.0 */
import { homedir } from "node:os"; import { join } from "node:path";
import { SEVERITIES, type VigilEvent } from "../../REPLAY/lib/refuse"; import { clock, event, jsonFile, need, withCursor } from "./common";
import { plainClause } from "../../TOOLS/TextFormat";
import { loadQuestions } from "../../SOCRATES/Registry";
import { alertSays } from "../../SOCRATES/Alert";
type Answer = { id: number; question_id: string; instance_key?: string; ts?: string; verdict: string; value?: string | null; evidence?: string | null };
type Alerting = { name: string; says?: string };
type Question = { id: string; text?: string; severity?: string; ideal?: string; domain?: string; alert?: Alerting };
export type Verdict = { verdict: string; answer: number; qid?: string; instance?: string; at?: string; value?: string; evidence?: string };
export type Snapshot = { verdicts: Record<string, Verdict>; questions: Record<string, { text: string; severity: string; ideal?: string; domain?: string; alert?: Alerting }> };
/** Health and money answers carry measurements; the event says the verdict and where to look, never the value. */
const PRIVATE_DOMAINS = new Set(["health", "money", "finance", "finances"]);
/** The all-clear of a texted security fail is texted too. The "Achilles is working it" tail is gone; decisions are Achilles' own escalation texts. */
const TEXTED = new Set(["critical", "high"]);
/** A cursor written before 0.3.0 is keyed by list position ("0", "1", ...): comparing against it would pair unrelated questions, so it counts as no cursor (ISC-86). */
const positional = (s?: Snapshot) => !!s && Object.keys(s.verdicts).length > 0 && Object.keys(s.verdicts).every((k) => /^\d+$/.test(k));
const identity = (key: string, v: Verdict) => { const cut = key.indexOf("|"); return { qid: v.qid ?? (cut < 0 ? key : key.slice(0, cut)), instance: v.instance ?? (cut < 0 ? "" : key.slice(cut + 1)) }; };
export function diff(prev: Snapshot | undefined, next: Snapshot): VigilEvent[] {
  const before = positional(prev) ? {} : prev?.verdicts ?? {};
  // public issue #2684, @glitchking1337: with a previous snapshot, a first fail/unknown on a new key is a transition from nothing; with no cursor at all stay silent (no flood on first run).
  const havePrev = !!prev && !positional(prev);
  return Object.entries(next.verdicts).flatMap(([key, v]) => {
    const now = v.verdict, was = before[key]?.verdict, bad = (x?: string) => x === "fail" || x === "unknown";
    if (!was ? !(havePrev && bad(now)) : was === now || !(bad(now) || now === "pass" && bad(was))) return [];
    const { qid, instance } = identity(key, v), q = next.questions[qid] ?? { text: "question not in the snapshot", severity: "medium" };
    const security = String(q.domain ?? "").toLowerCase() === "security";
    const severity: VigilEvent["severity"] = now === "pass" ? (security && was === "fail" && TEXTED.has(q.severity) ? "high" : "info") : now === "unknown" ? "medium" : SEVERITIES.includes(q.severity as never) ? q.severity as VigilEvent["severity"] : "medium";
    // Plain words on the phone (PREFERENCES § Urgent notifications → Relay): the question itself, what changed and when, and what
    // it should be. The question id, its instance, the measured value, the evidence and the show command are machinery: the record keeps them.
    const quiet = PRIVATE_DOMAINS.has(String(q.domain ?? "").toLowerCase());
    const question = plainClause(q.text, 120, 2) ?? "One of your standing checks";
    const lead = now === "pass" ? "Fixed" : now === "unknown" ? "Can't tell" : "Failing";
    const when = v.at ? ` at ${clock(v.at)}` : "";
    const changed = now === "pass" ? `It passes again${when}.` : now === "unknown" ? `It could not be answered${when}.` : `It ${was ? "started failing" : "failed its first check"}${when}.`;
    const ideal = now !== "pass" && q.ideal ? plainClause(q.ideal, 200) : null;
    const facts = [changed, ideal ? `It should be: ${ideal.replace(/[.…]$/, "")}.` : "", quiet && now !== "pass" ? "The measured value stays private." : ""];
    // The check's name is the title on top beside the emoji; what is at risk goes on the line under it, in the check's own alert
    // words when it has them, never the raw question.
    const name = q.alert?.name ?? (q.domain ? `${q.domain} check` : "standing check");
    const says = now === "fail" && q.alert?.says ? alertSays({ id: qid, domain: String(q.domain ?? ""), text: q.text, ideal: q.ideal ?? "", alert: { name, says: q.alert.says } }, instance || null, quiet ? null : v.value ?? null) : null;
    const what = now === "pass" ? "" : says ? says.replace(/\.?\s*$/, ".") : `${lead}: ${question}`;
    const e = event("socrates", key, now, severity, `Socrates ${name}`, [what, ...facts].filter(Boolean).join(" "), "ai", null, String(v.answer));
    // The record keeps what the text leaves out: which question and instance, and the command that shows it.
    return [{ ...e, meta: { ...(e.meta ?? {}), question: qid, ...(instance ? { instance } : {}), look: `bun LIFEOS/SOCRATES/Socrates.ts show ${qid}` } }];
  });
}
export async function live(): Promise<Snapshot> {
  const s = jsonFile<{ answers?: Answer[] | Record<string, Answer>; questions?: Question[] }>(join(homedir(), ".local/state/lifeos/socrates/snapshot.json"));
  need(s.answers && typeof s.answers === "object" && Array.isArray(s.questions), "socrates snapshot answers and questions list");
  const verdicts: Record<string, Verdict> = {};
  for (const a of Object.values(s.answers)) {
    need(typeof a?.verdict === "string" && typeof a.id === "number" && typeof a.question_id === "string" && (a.instance_key === undefined || a.instance_key === null || typeof a.instance_key === "string"), "socrates answer verdict, id, question_id and instance_key");
    const key = `${a.question_id}|${a.instance_key ?? ""}`, have = verdicts[key];
    if (have && (have.at ?? "") > (a.ts ?? "") || have && have.at === a.ts && have.answer >= a.id) continue;
    verdicts[key] = { verdict: a.verdict, answer: a.id, qid: a.question_id, instance: a.instance_key ?? "", ...(a.ts ? { at: a.ts } : {}), ...(a.value ? { value: String(a.value) } : {}), ...(a.evidence ? { evidence: String(a.evidence) } : {}) };
  }
  let alerts = new Map<string, Alerting>();
  try { alerts = new Map(loadQuestions().flatMap((y) => (y.alert?.name ? [[y.id, { name: y.alert.name, ...(y.alert.says ? { says: y.alert.says } : {}) }] as [string, Alerting]] : []))); } catch { /* the snapshot's own fields still read */ }
  return { verdicts, questions: Object.fromEntries(s.questions.map((q) => { const alert = q.alert?.name ? q.alert : alerts.get(q.id); return [q.id, { text: String(q.text ?? q.id), severity: String(q.severity ?? "medium"), ...(q.ideal ? { ideal: String(q.ideal) } : {}), ...(q.domain ? { domain: String(q.domain) } : {}), ...(alert ? { alert } : {}) }]; })) };
}
export const read = () => withCursor("socrates", live, diff);
