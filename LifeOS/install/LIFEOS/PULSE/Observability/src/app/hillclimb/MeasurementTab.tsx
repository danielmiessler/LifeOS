"use client";
// Pulse ISA ISC-1484: Hill Climb's Measurement tab. A climb is only as good as what measures it, so this tab says how much of
// the system is measured at all: which outputs carried a Proof receipt, which judgment callers enforce and on what basis, and
// how many intents hold a saved case to climb against. The data is Assay's own overview read (/api/assay, LIFEOS/ASSAY/
// Overview.ts); this file computes nothing Assay did not report, it only decides how each number reads.
import { useState } from "react";
import { Gavel, Layers, Receipt, Ruler } from "lucide-react";
import { BarRow, Capsule, Expander, Legend, QuietState, Region, SegmentBar, GOOD, WARN, BAD, QUIET, fmt, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { fmtDateTime } from "@/lib/time";

type NotSetUp = { state: "not-set-up"; reason: string };
type Section<T> = ({ state: "ok" } & T) | NotSetUp;
export type CallerRow = { caller: string; kind: "judgment" | "product"; mode: "shadow" | "enforce"; questions: number; enforced: number; waiver: "active" | "pending" | "expired" | "invalid" | "none"; waiver_expires: string | null; waiver_days_left: number | null; reverted: boolean; standing?: boolean };
export type SkillCoverage = { skill: string; outputs: number; receipted: number; coverage: number | null };
export type IntentSkillRow = { skill: string; intents: number; withCases: number; cases: number };
/** The slice of /api/assay this tab reads. */
export interface MeasurementRead {
  receipts?: Section<{ at: string; window: string; reconciled: number; receipted: number; bySkill: SkillCoverage[] }>;
  callers?: Section<{ items: CallerRow[] }>;
  intentSuites?: Section<{ skills: number; intents: number; withCases: number; cases: number; bySkill: IntentSkillRow[]; unreadable: string[] }>;
}
export const MEASUREMENT_PATH = "/api/assay";

/** What a caller's enforcement rests on: labels it earned, a waiver that runs out, the principal's standing word, or nothing yet. */
export type Basis = "earned" | "waiver" | "standing" | "broken" | "shadow";
export function basisOf(c: CallerRow): Basis {
  if (c.mode !== "enforce") return "shadow";
  if (c.standing) return "standing";
  if (c.waiver === "expired" || c.waiver === "invalid") return "broken";
  if (c.waiver === "active" || c.waiver === "pending") return "waiver";
  return "earned";
}
export const BASIS_WORD: Record<Basis, string> = { earned: "earned on labels", waiver: "on a waiver", standing: "standing, not earned", broken: "waiver lapsed", shadow: "shadow only" };
const BASIS_COLOR: Record<Basis, string> = { earned: GOOD, waiver: WARN, standing: WARN, broken: BAD, shadow: QUIET };
const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) + "%" : "none");

/** The one-line answer the tab opens on: how much of what Hill Climb climbs is measured at all. */
export function measurementSentence(r: MeasurementRead): string | null {
  const bits: string[] = [];
  if (r.receipts?.state === "ok") bits.push(r.receipts.receipted + " of " + fmt(r.receipts.reconciled) + " outputs in the last " + r.receipts.window + " carried a receipt");
  if (r.callers?.state === "ok") {
    const enforce = r.callers.items.filter((c) => c.mode === "enforce");
    bits.push(enforce.filter((c) => basisOf(c) === "earned").length + " of " + enforce.length + " enforcing callers earned it on labels");
  }
  if (r.intentSuites?.state === "ok") bits.push(r.intentSuites.withCases + " of " + fmt(r.intentSuites.intents) + " intents hold a saved case");
  return bits.length ? bits.join("; ") + "." : null;
}

const Unset = ({ s, what }: { s: NotSetUp; what: string }) => <QuietState tone="warn" title={what + " is not set up"} body={<span data-literal>{s.reason}</span>} />;

export function ReceiptsRegion({ r, limit = 10 }: { r: MeasurementRead["receipts"]; limit?: number }) {
  const [open, setOpen] = useState(false);
  const head = { name: "hc-receipts", accent: SERIES[4], title: "Which outputs were checked", icon: <Receipt className="w-4 h-4" /> };
  if (!r) return null;
  if (r.state !== "ok") return <Region ask={false} {...head}><Unset s={r} what="The coverage reconciler" /></Region>;
  const rows = r.bySkill.filter((x) => x.outputs > 0);
  const max = Math.max(1, ...rows.map((x) => x.outputs));
  const shown = open ? rows : rows.slice(0, limit);
  return (
    <Region ask={false} {...head} meta={"last " + r.window + ", read " + fmtDateTime(r.at)}>
      <p className="text-[13.5px] text-ash leading-snug">{r.receipted} of {fmt(r.reconciled)} outputs carried a Proof receipt ({pct(r.receipted, r.reconciled)}). An output with no receipt was never checked, so no climb can learn from it.</p>
      <div className="flex flex-col min-w-0" data-receipts>
        {shown.map((x) => (
          <div key={x.skill} data-skill={x.skill} className="grid grid-cols-[minmax(0,1.2fr)_minmax(48px,1fr)_auto] items-center gap-x-3 py-1 min-w-0" title={x.skill + ": " + x.receipted + " of " + x.outputs + " receipted"}>
            <span data-literal className="text-[13px] text-bone leading-snug break-words min-w-0">{x.skill === "(none)" ? "No skill named" : x.skill}</span>
            <span aria-hidden className="h-[7px] rounded-full overflow-hidden flex" style={{ width: Math.max(4, (x.outputs / max) * 100) + "%", background: tint(BAD, 55) }}>
              <span style={{ width: (x.receipted / Math.max(1, x.outputs)) * 100 + "%", background: GOOD }} />
            </span>
            <span className="font-mono text-[12.5px] text-right tabular-nums whitespace-nowrap"><span className="text-halo">{x.receipted}</span><span className="text-pewter">/{x.outputs}</span></span>
          </div>
        ))}
      </div>
      {rows.length > limit && <Expander name="hc-receipts" open={open} onToggle={() => setOpen((o) => !o)} more={"All " + rows.length + " skills"} less={"The busiest " + limit} />}
    </Region>
  );
}

export function CallersRegion({ c }: { c: MeasurementRead["callers"] }) {
  const head = { name: "hc-callers", accent: SERIES[7], title: "What may block on its own", icon: <Gavel className="w-4 h-4" /> };
  if (!c) return null;
  if (c.state !== "ok") return <Region ask={false} {...head}><Unset s={c} what="The caller registry" /></Region>;
  const enforce = c.items.filter((x) => x.mode === "enforce").sort((a, b) => (a.waiver_days_left ?? 1e9) - (b.waiver_days_left ?? 1e9));
  const shadow = c.items.length - enforce.length;
  return (
    <Region ask={false} {...head} meta={enforce.length + " of " + c.items.length + " enforce"}>
      <p className="text-[13.5px] text-ash leading-snug">A judgment caller that enforces acts without asking you. It should rest on labels it earned; a waiver runs out, and your standing word is never earned.</p>
      {enforce.length === 0 ? <QuietState title="Nothing enforces yet" body={shadow + " callers run in shadow: they record what they would have done and block nothing."} /> : (
        <ul className="flex flex-col min-w-0" data-callers>
          {enforce.map((x) => {
            const b = basisOf(x);
            return (
              <li key={x.caller} data-caller={x.caller} data-basis={b} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 py-1.5 min-w-0 border-b border-[color:var(--line-1)] last:border-b-0">
                <span className="flex flex-col min-w-0">
                  <span data-literal className="text-[13.5px] text-bone break-words">{x.caller}</span>
                  <span className="text-[12px] text-ash">{x.kind === "product" ? "product model, " : ""}{x.enforced} of {x.questions} questions enforced{x.reverted ? ", reverted to shadow once" : ""}</span>
                </span>
                <Capsule color={BASIS_COLOR[b]} title={x.waiver_expires ? "waiver ends " + x.waiver_expires : undefined}>{b === "waiver" && x.waiver_days_left !== null ? "waiver, " + Math.floor(x.waiver_days_left) + " days left" : BASIS_WORD[b]}</Capsule>
              </li>
            );
          })}
        </ul>
      )}
      {enforce.length > 0 && shadow > 0 && <p className="text-[12.5px] text-pewter">{shadow} more run in shadow and block nothing.</p>}
    </Region>
  );
}

export function CasesRegion({ s, limit = 10 }: { s: MeasurementRead["intentSuites"]; limit?: number }) {
  const [open, setOpen] = useState(false);
  const head = { name: "hc-cases", accent: SERIES[1], title: "What a climb can be measured against", icon: <Layers className="w-4 h-4" /> };
  if (!s) return null;
  if (s.state !== "ok") return <Region ask={false} {...head}><Unset s={s} what="The intent-suite store" /></Region>;
  const parts: Part[] = [{ key: "with", label: "with a saved case", value: s.withCases, color: GOOD }, { key: "without", label: "no case yet", value: s.intents - s.withCases, color: QUIET }];
  const rows = s.bySkill.filter((x) => x.cases > 0);
  const shown = open ? rows : rows.slice(0, limit);
  const max = Math.max(1, ...rows.map((x) => x.cases));
  return (
    <Region ask={false} {...head} meta={fmt(s.cases) + " cases in " + s.skills + " skills"}>
      <p className="text-[13.5px] text-ash leading-snug">A saved case is a real past output with its verdict. An intent with none has nothing to climb against.</p>
      <SegmentBar name="hc-cases" height={12} parts={parts} label={s.withCases + " of " + s.intents + " intents hold a saved case"} />
      <Legend parts={parts} />
      {rows.length === 0 ? <QuietState tone="warn" title="No intent holds a saved case" body="Cases come from receipts that name their intent." /> : (
        <div className="flex flex-col min-w-0" data-intent-cases>
          {shown.map((x) => <BarRow key={x.skill} label={<span data-literal>{x.skill}</span>} note={x.withCases + " of " + x.intents + " intents"} value={x.cases} max={max} color={GOOD} />)}
        </div>
      )}
      {rows.length > limit && <Expander name="hc-cases" open={open} onToggle={() => setOpen((o) => !o)} more={"All " + rows.length + " skills with cases"} less={"The first " + limit} />}
      {s.unreadable.length > 0 && <p className="text-[12.5px] leading-snug break-words" style={{ color: WARN }}>{s.unreadable.length} suite files could not be read: <span data-literal>{s.unreadable.join(", ")}</span></p>}
    </Region>
  );
}

export function MeasurementTab({ read, failed = false }: { read: MeasurementRead | undefined; failed?: boolean }) {
  if (!read) return <QuietState tone={failed ? "warn" : "quiet"} icon={<Ruler className="w-4 h-4" />} title={failed ? "Assay's read did not answer" : "Reading what is measured"} body={failed ? "It draws here when Pulse answers." : undefined} />;
  const line = measurementSentence(read);
  return (
    <div className="flex flex-col gap-5 min-w-0" data-measurement>
      {line && <p data-measurement-line className="text-[15px] text-halo leading-snug max-w-[90ch]">{line}</p>}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-5 items-start min-w-0">
        <ReceiptsRegion r={read.receipts} />
        <div className="flex flex-col gap-5 min-w-0">
          <CallersRegion c={read.callers} />
          <CasesRegion s={read.intentSuites} />
        </div>
      </div>
    </div>
  );
}
