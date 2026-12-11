"use client";
// The drawn parts of /assay (Pulse ISA F74). Each view takes its data as props so a test renders it without a server;
// page.tsx reads /api/assay (Assay's own overview read) and mounts them. Colours are theme variables only.
// The opening: how far the principal's complaints get on the way to a check that catches them next time.
import { useState, type ReactNode } from "react";
import { CircleStop, Flag, FlaskConical, Gavel, Layers, MessageSquareWarning, Mountain, Play, Receipt } from "lucide-react";
import { BarRow, Capsule, Expander, Legend, QuietState, Region, SegmentBar, Swatch, GOOD, WARN, BAD, QUIET, fmt, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { fmtDateTime } from "@/lib/time";
import { DORMANT_DAYS, blockerWords, callerTone, fileName, funnelStages, missState, pct, splitDormant, type AssayRun, type Funnel, type NotSetUp, type Overview, type RunState, type SuiteRow, type Tone } from "./assayData";

export const TONE_COLOR: Record<Tone, string> = { good: GOOD, thin: WARN, broken: BAD, unset: "var(--pewter)" };

/** A store Assay reported as not set up: its reason, never a zero. */
export function NotSetUpState({ s, what }: { s: NotSetUp; what: string }) {
  return <QuietState tone="warn" title={what + " is not set up"} body={<span data-literal data-not-set-up>{s.reason}</span>} />;
}

/** One suite: its verdict line, and its cases when opened, failing first. */
function SuiteRowView({ x }: { x: SuiteRow }) {
  const [open, setOpen] = useState(false);
  const c = x.passed === true ? GOOD : x.passed === false ? BAD : QUIET;
  const cases = x.caseRows ?? [];
  const canOpen = cases.length > 0;
  return (
    <li data-suite={x.suite} className="min-w-0 border-b border-[color:var(--line-1)] last:border-b-0">
      <button type="button" disabled={!canOpen} aria-expanded={open} onClick={() => setOpen((o) => !o)} title={x.reason ?? undefined}
        className="w-full grid grid-cols-[10px_minmax(0,1fr)_auto] items-start gap-x-2.5 py-1.5 min-w-0 text-left rounded enabled:cursor-pointer enabled:hover:bg-[color:var(--surface-1)] focus-visible:outline focus-visible:outline-2">
        <span className="mt-[6px]"><Swatch color={c} round /></span>
        <span className="flex flex-col min-w-0">
          <span data-literal className="text-[13.5px] text-bone leading-snug break-words">{x.suite}</span>
          <span className="text-[12px] text-ash leading-snug break-words">{x.passed === null ? (x.reason ?? "No verdict") : (x.passed ? "Passed" : "Failed") + (x.score !== null ? ", score " + x.score.toFixed(2) : "") + (x.cases ? ", " + x.cases + " cases" : "")}{canOpen ? (open ? "" : ", tap for cases") : ""}</span>
        </span>
        <span className="text-[12px] text-pewter text-right whitespace-nowrap tabular-nums">{x.ts ? fmtDateTime(x.ts) : "never run"}</span>
      </button>
      {open && (
        <ul data-suite-cases={x.suite} className="ml-5 mb-2 flex flex-col gap-1 min-w-0">
          {cases.map((k) => {
            const p = k.pass_to_k ?? 0;
            const kc = p >= 1 ? GOOD : p <= 0 ? BAD : WARN;
            return (
              <li key={k.id} className="grid grid-cols-[minmax(0,1fr)_minmax(40px,90px)_auto] items-center gap-x-2.5 min-w-0">
                <span data-literal className="text-[12.5px] text-bone break-words min-w-0">{k.id}</span>
                <span aria-hidden className="h-[6px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}><span className="block h-full rounded-full" style={{ width: Math.max(4, p * 100) + "%", background: kc }} /></span>
                <span className="text-[12px] tabular-nums whitespace-nowrap" style={{ color: kc }}>{p >= 1 ? "passes" : p <= 0 ? "fails" : Math.round(p * 100) + "% of trials"}</span>
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
}

/** Live suites by their last verdict, newest run first; dormant ones (no run in 30 days) fold into one line (ISC-1480). */
export function SuitesPanel({ s, now = Date.now() }: { s: Overview["suites"]; now?: number }) {
  const [showDormant, setShowDormant] = useState(false);
  if (s.state !== "ok") return <Region ask={false} name="assay-suites" accent={SERIES[2]} title="Eval suites" icon={<FlaskConical className="w-4 h-4" />}><NotSetUpState s={s} what="The suite results store" /></Region>;
  const { live, dormant } = splitDormant(s.items, now);
  const parts: Part[] = [
    { key: "pass", label: "passing", value: live.filter((x) => x.passed === true).length, color: GOOD },
    { key: "fail", label: "failing", value: live.filter((x) => x.passed === false).length, color: BAD },
    { key: "none", label: "no verdict", value: live.filter((x) => x.passed === null).length, color: QUIET },
  ];
  return (
    <Region ask={false} name="assay-suites" accent={SERIES[2]} title="Eval suites" icon={<FlaskConical className="w-4 h-4" />} meta={live.length + " run in the last " + DORMANT_DAYS + " days"}>
      {live.length === 0 ? <QuietState tone="warn" title={"No suite has run in " + DORMANT_DAYS + " days"} body="Every suite on record is dormant. Start one from Runs, or open the dormant list below." /> : (
        <>
          <SegmentBar name="assay-suites" height={12} parts={parts} label={parts.map((p) => p.value + " " + p.label).join(", ")} />
          <Legend parts={parts} />
          <ul className="flex flex-col min-w-0" data-suites>{live.map((x) => <SuiteRowView key={x.suite} x={x} />)}</ul>
        </>
      )}
      {dormant.length > 0 && (
        <div className="flex flex-col min-w-0" data-dormant>
          <Expander name="assay-dormant" open={showDormant} onToggle={() => setShowDormant((o) => !o)} more={dormant.length + " dormant suites, no run in " + DORMANT_DAYS + " days"} less={"Hide the " + dormant.length + " dormant suites"} />
          {showDormant && <ul className="flex flex-col min-w-0 mt-1 opacity-80">{dormant.map((x) => <SuiteRowView key={x.suite} x={x} />)}</ul>}
        </div>
      )}
    </Region>
  );
}

/** The funnel: how many complaints reach each stage on the way to a check that catches them next time (ISC-1479). */
export function FunnelView({ f }: { f: Funnel }) {
  const stages = funnelStages(f);
  const max = Math.max(1, stages[0]!.value);
  return (
    <ol data-funnel className="flex flex-col gap-1.5 min-w-0">
      {stages.map((s, i) => {
        const c = s.value === 0 ? BAD : i >= 4 ? GOOD : SERIES[3];
        // A log scale, so 7,000 and 10 are both visible; the number beside each bar is the real count.
        const w = s.value <= 0 ? 0 : Math.max(2, (Math.log10(s.value + 1) / Math.log10(max + 1)) * 100);
        return (
          <li key={s.key} data-stage={s.key} className="grid grid-cols-[minmax(0,15ch)_minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,22ch)_minmax(0,1fr)_auto] items-center gap-x-3 min-w-0">
            <span className="text-[13px] text-bone leading-snug break-words min-w-0">{s.label}</span>
            <span aria-hidden className="h-[10px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
              <span className="block h-full rounded-full" style={{ width: w + "%", background: c }} />
            </span>
            <span className="font-sans font-light text-[20px] leading-none tabular-nums text-right min-w-[3ch]" style={{ color: s.value === 0 ? BAD : "var(--halo)" }}>{fmt(s.value)}</span>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * The page's opening (ISC-1479): the funnel, what the existing reply checks can and cannot see, then each complaint a passing
 * check let through in the principal's own words, with what was wrong and the check it became or Errata's reason it cannot
 * become one. The land button runs errata-misses-daily through /api/workflows/run, and is off with its reason when nothing can land.
 */
export function MissesPanel({ m, run, busy, note, onLand, schedule }: {
  m: Overview["misses"]; run: RunState | null; busy: boolean; note: { ok: boolean; text: string } | null; onLand: () => void; schedule?: string | null;
}) {
  const title = "Do your complaints become checks?";
  if (!m) return <Region ask={false} name="assay-misses" accent={BAD} title={title} icon={<MessageSquareWarning className="w-4 h-4" />}><QuietState title="Reading Errata's complaints and the checks they became" body="This takes under a minute after Pulse starts." /></Region>;
  if (m.state !== "ok") return <Region ask={false} name="assay-misses" accent={BAD} title={title} icon={<MessageSquareWarning className="w-4 h-4" />}><NotSetUpState s={m} what="Errata's complaint join" /></Region>;
  const running = !!run?.runId;
  const canLand = m.funnel?.canLand ?? m.items.filter((x) => !x.check && !x.blocker).length;
  const blocked = canLand === 0;
  const why = (m.blockers ?? []).map((b) => b.rows + " because " + blockerWords(b.reason)).join("; ");
  const replies = m.replyChecks ?? [];
  return (
    <Region ask={false} name="assay-misses" accent={BAD} title={title} icon={<MessageSquareWarning className="w-4 h-4" />}
      actions={
        <button type="button" data-land disabled={busy || running || blocked} onClick={onLand} title={blocked ? "Nothing can land: " + why : undefined}
          className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[13px] font-semibold whitespace-nowrap cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2"
          style={{ color: GOOD, background: tint(GOOD, 12), boxShadow: "inset 0 0 0 1px " + tint(GOOD, 34) }}>
          <Play className="w-3.5 h-3.5" />{running ? "Turning them into checks" : busy ? "Starting" : blocked ? "Nothing can become a check" : "Turn " + canLand + " into checks now"}
        </button>
      }>
      <p className="text-[13.5px] text-ash leading-snug max-w-[78ch]">A complaint is done when it becomes a check that would have caught it, so you never say it twice. Here is how far your complaints get on that path.</p>
      {m.funnel && <FunnelView f={m.funnel} />}
      {replies.length > 0 && (
        <div data-reply-checks className="rounded-md px-3 py-2.5 flex flex-col gap-1.5 min-w-0" style={{ background: tint(WARN, 8), boxShadow: "inset 0 0 0 1px " + tint(WARN, 22) }}>
          <p className="text-[13.5px] text-bone leading-snug">The checks that already read every reply cannot tell the replies you complained about from the ones you did not.</p>
          <ul className="flex flex-col gap-0.5 min-w-0">
            {replies.map((r) => (
              <li key={r.check} className="text-[12.5px] text-ash leading-snug break-words"><span data-literal className="text-bone">{r.check}</span>: {r.complained} complaints in {fmt(r.replies)} replies, separation {r.auc === null ? "not measured" : r.auc.toFixed(2)} where 0.50 is a coin flip</li>
            ))}
          </ul>
        </div>
      )}
      {note && <p role={note.ok ? "status" : "alert"} className="text-[13px] leading-snug break-words" style={{ color: note.ok ? GOOD : BAD }}>{note.text}</p>}
      {m.items.length === 0 ? <QuietState tone="good" title="No complaint got past a passing check" body="Every output you called wrong had already been flagged or failed." /> : (
        <>
          <h3 className="text-[14px] font-semibold text-halo">The {m.items.length} that passed their checks, then you called wrong</h3>
          <ol className="flex flex-col gap-2.5 min-w-0" data-misses>
            {m.items.map((x) => {
              const st = missState(x);
              const c = TONE_COLOR[st.tone];
              return (
                <li key={x.erratum_id} data-miss={x.erratum_id} className="min-w-0 rounded-md pl-3.5 pr-3 py-2.5 flex flex-col gap-1.5" style={{ background: tint(c, 5), boxShadow: "inset 3px 0 0 " + c + ", inset 0 0 0 1px " + tint(c, 16) }}>
                  <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5 min-w-0">
                    <blockquote data-complaint className="text-[15px] text-halo leading-snug break-words min-w-0 flex-1 basis-[28ch]">{x.complaint}</blockquote>
                    <Capsule color={c}>{st.word}</Capsule>
                  </div>
                  {x.defect && <p className="text-[13px] text-ash leading-snug break-words max-w-[90ch]"><span className="text-pewter font-semibold">What was wrong: </span>{x.defect}</p>}
                  {!x.check && x.blocker && <p data-blocker className="text-[13px] leading-snug break-words max-w-[90ch]" style={{ color: WARN }}>Why not: {blockerWords(x.blocker)}.</p>}
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-pewter min-w-0">
                    <span data-literal>{x.skill === "(no skill)" ? "No skill named" : x.skill}</span>
                    <span className="whitespace-nowrap">{fmtDateTime(x.ts)}</span>
                    {x.check && <span data-literal className="min-w-0 max-w-full truncate">check {x.check.id}</span>}
                  </div>
                </li>
              );
            })}
          </ol>
        </>
      )}
      <Footer>{running ? "The land run is going now." : run?.lastAt ? "Last land run " + fmtDateTime(run.lastAt) + " (" + run.lastStatus + ")" + (schedule ? "; scheduled " + schedule + "." : ".") : schedule ? "The land run is scheduled " + schedule + "." : ""} Every complaint and its history is on <a className="underline underline-offset-4" href="/errata">Errata</a>.</Footer>
    </Region>
  );
}

const STATUS_COLOR: Record<string, string> = { ok: GOOD, error: BAD, running: SERIES[3], incomplete: WARN, skipped: QUIET, unknown: QUIET };

/** Assay's runs: start one through /api/workflows/run, stop a running one through /api/workflows/stop. Climbs open on Hill Climb. */
export function RunsPanel({ runs, states, busy, note, onStart, onStop }: {
  runs: readonly AssayRun[]; states: Record<string, RunState>; busy: string | null; note: { workflow: string; ok: boolean; text: string } | null;
  onStart: (workflow: string) => void; onStop: (workflow: string, runId: string) => void;
}) {
  return (
    <Region ask={false} name="assay-runs" accent={SERIES[5]} title="Runs" icon={<Play className="w-4 h-4" />} meta={runs.length + " Assay workflows"}>
      <ul className="flex flex-col gap-2.5 min-w-0" data-runs>
        {runs.map((r) => {
          const st = states[r.workflow] ?? { lastAt: null, lastStatus: "unknown", runId: null, startedAt: null };
          const running = !!st.runId;
          const c = running ? STATUS_COLOR.running! : STATUS_COLOR[st.lastStatus] ?? QUIET;
          return (
            <li key={r.workflow} data-run={r.workflow} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1 min-w-0">
              <span className="flex flex-col min-w-0">
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
                  <span data-literal className="text-[13.5px] font-semibold text-bone break-words min-w-0">{r.workflow}</span>
                  <Capsule color={c}>{running ? "running since " + fmtDateTime(st.startedAt!) : st.lastAt ? st.lastStatus + ", " + fmtDateTime(st.lastAt) : "no run recorded"}</Capsule>
                </span>
                <span className="text-[12.5px] text-ash leading-snug break-words">{r.what}</span>
                {note?.workflow === r.workflow && <span role={note.ok ? "status" : "alert"} className="text-[12.5px] leading-snug break-words" style={{ color: note.ok ? GOOD : BAD }}>{note.text}</span>}
              </span>
              {r.kind === "climb" ? (
                <a href="/hillclimb" className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[12.5px] font-semibold text-ash hover:text-halo whitespace-nowrap" style={{ boxShadow: "inset 0 0 0 1px var(--line-2)" }}>
                  <Mountain className="w-3.5 h-3.5" />Open Hill Climb
                </a>
              ) : running ? (
                <button type="button" disabled={busy === r.workflow} onClick={() => onStop(r.workflow, st.runId!)} data-stop={r.workflow}
                  className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[12.5px] font-semibold whitespace-nowrap cursor-pointer disabled:opacity-50 disabled:cursor-wait focus-visible:outline focus-visible:outline-2"
                  style={{ color: BAD, background: tint(BAD, 12), boxShadow: "inset 0 0 0 1px " + tint(BAD, 34) }}>
                  <CircleStop className="w-3.5 h-3.5" />Stop
                </button>
              ) : (
                <button type="button" disabled={busy === r.workflow} onClick={() => onStart(r.workflow)} data-start={r.workflow}
                  className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[12.5px] font-semibold whitespace-nowrap cursor-pointer disabled:opacity-50 disabled:cursor-wait focus-visible:outline focus-visible:outline-2"
                  style={{ color: SERIES[5], background: tint(SERIES[5], 12), boxShadow: "inset 0 0 0 1px " + tint(SERIES[5], 34) }}>
                  <Play className="w-3.5 h-3.5" />{busy === r.workflow ? "Starting" : "Start"}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </Region>
  );
}

/** Receipt coverage by skill: each skill's outputs, the receipted share lit. */
export function ReceiptsPanel({ r, limit = 10 }: { r: Overview["receipts"]; limit?: number }) {
  const [open, setOpen] = useState(false);
  if (r.state !== "ok") return <Region ask={false} name="assay-receipts" accent={SERIES[4]} title="Receipts by skill" icon={<Receipt className="w-4 h-4" />}><NotSetUpState s={r} what="The coverage reconciler" /></Region>;
  const rows = r.bySkill;
  const max = Math.max(1, ...rows.map((x) => x.outputs));
  const shown = open ? rows : rows.slice(0, limit);
  return (
    <Region ask={false} name="assay-receipts" accent={SERIES[4]} title="Receipts by skill" icon={<Receipt className="w-4 h-4" />} meta={"last " + r.window + ", read " + fmtDateTime(r.at)}>
      <p className="text-[13px] text-ash leading-snug">{r.receipted} of {r.reconciled} outputs carried a Proof receipt ({pct(r.receipted, r.reconciled)}). A skill with outputs and none receipted is a gap.</p>
      <div className="flex flex-col min-w-0" data-receipts>
        {shown.map((x) => (
          <div key={x.skill} className="grid grid-cols-[minmax(0,1.2fr)_minmax(48px,1fr)_auto] items-center gap-x-3 py-1 min-w-0" title={x.skill + ": " + x.receipted + " of " + x.outputs + " receipted"}>
            <span data-literal className="text-[13px] text-bone leading-snug break-words min-w-0">{x.skill === "(none)" ? "No skill named" : x.skill}</span>
            <span aria-hidden className="h-[7px] rounded-full overflow-hidden flex" style={{ width: Math.max(4, (x.outputs / max) * 100) + "%", background: x.outputs ? tint(BAD, 55) : "var(--lead)" }}>
              <span style={{ width: (x.receipted / Math.max(1, x.outputs)) * 100 + "%", background: GOOD }} />
            </span>
            <span className="font-mono text-[12.5px] text-right tabular-nums whitespace-nowrap"><span className="text-halo">{x.receipted}</span><span className="text-pewter">/{x.outputs}</span></span>
          </div>
        ))}
      </div>
      {rows.length > limit && <Expander name="assay-receipts" open={open} onToggle={() => setOpen((o) => !o)} more={"All " + rows.length + " skills"} less={"The busiest " + limit} />}
    </Region>
  );
}

/** The judgment callers: which enforce, and on what — earned labels or a waiver that runs out. */
export function CallersPanel({ c, limit = 10 }: { c: Overview["callers"]; limit?: number }) {
  const [open, setOpen] = useState(false);
  if (c.state !== "ok") return <Region ask={false} name="assay-callers" accent={SERIES[7]} title="Judgment callers" icon={<Gavel className="w-4 h-4" />}><NotSetUpState s={c} what="The caller registry" /></Region>;
  const enforce = c.items.filter((x) => x.mode === "enforce");
  const shown = open ? c.items : c.items.slice(0, limit);
  return (
    <Region ask={false} name="assay-callers" accent={SERIES[7]} title="Judgment callers" icon={<Gavel className="w-4 h-4" />} meta={enforce.length + " of " + c.items.length + " enforce"}>
      <ul className="flex flex-col min-w-0" data-callers>
        {shown.map((x) => {
          const tone = callerTone(x);
          const waiver = x.standing ? "standing, not earned" : x.waiver === "none" ? null : x.waiver === "active" ? "waiver, " + (x.waiver_days_left ?? "?") + " days left" : "waiver " + x.waiver;
          return (
            <li key={x.caller} data-caller={x.caller} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 py-1.5 min-w-0 border-b border-[color:var(--line-1)] last:border-b-0">
              <span className="flex flex-col min-w-0">
                <span data-literal className="text-[13.5px] text-bone break-words">{x.caller}</span>
                <span className="text-[12px] text-ash">{x.kind === "product" ? "product model, " : ""}{x.questions} questions{x.enforced ? ", " + x.enforced + " enforced" : ""}{x.reverted ? ", reverted to shadow" : ""}</span>
              </span>
              <span className="flex flex-wrap justify-end gap-1.5">
                <Capsule color={x.standing ? WARN : x.mode === "enforce" ? TONE_COLOR[tone] : QUIET}>{x.mode}</Capsule>
                {waiver && <Capsule color={x.standing ? WARN : TONE_COLOR[tone]} title={x.standing ? "Enforces on your standing decision, not on earned labels" : x.waiver_expires ? "expires " + x.waiver_expires : undefined}>{waiver}</Capsule>}
              </span>
            </li>
          );
        })}
      </ul>
      {c.items.length > limit && <Expander name="assay-callers" open={open} onToggle={() => setOpen((o) => !o)} more={"All " + c.items.length + " callers"} less={"The first " + limit} />}
    </Region>
  );
}

/** Intent suites by skill: how many of a skill's intents hold a saved case, and how many cases. */
export function IntentSuitesPanel({ s, limit = 10 }: { s: Overview["intentSuites"]; limit?: number }) {
  const [open, setOpen] = useState(false);
  if (s.state !== "ok") return <Region ask={false} name="assay-intents" accent={SERIES[1]} title="Intent suites" icon={<Layers className="w-4 h-4" />}><NotSetUpState s={s} what="The intent-suite store" /></Region>;
  const parts: Part[] = [{ key: "with", label: "with a case", value: s.withCases, color: GOOD }, { key: "without", label: "no case yet", value: s.intents - s.withCases, color: QUIET }];
  const rows = s.bySkill.filter((x) => x.cases > 0);
  const shown = open ? rows : rows.slice(0, limit);
  const max = Math.max(1, ...rows.map((x) => x.cases));
  return (
    <Region ask={false} name="assay-intents" accent={SERIES[1]} title="Intent suites" icon={<Layers className="w-4 h-4" />} meta={fmt(s.intents) + " intents in " + s.skills + " skills"}>
      <SegmentBar name="assay-intents" height={12} parts={parts} label={s.withCases + " of " + s.intents + " intents hold a saved case"} />
      <Legend parts={parts} />
      {rows.length === 0 ? <QuietState tone="warn" title="No intent holds a saved case" body="Cases come from receipts that name their intent; until hand-offs do, the suites stay empty." /> : (
        <div className="flex flex-col min-w-0" data-intent-suites>
          {shown.map((x) => <BarRow key={x.skill} label={<span data-literal>{x.skill}</span>} note={x.withCases + " of " + x.intents + " intents"} value={x.cases} max={max} color={GOOD} />)}
        </div>
      )}
      {rows.length > limit && <Expander name="assay-intents" open={open} onToggle={() => setOpen((o) => !o)} more={"All " + rows.length + " skills with cases"} less={"The first " + limit} />}
      {s.unreadable.length > 0 && <p className="text-[12.5px] leading-snug break-words" style={{ color: WARN }}>{s.unreadable.length} suite files could not be read: <span data-literal>{s.unreadable.join(", ")}</span></p>}
    </Region>
  );
}

/** Unearned flags waiting for the principal's call. Read only: a tap may count as his label only through the grant path. */
export function FlagsPanel({ f }: { f: Overview["flags"] }) {
  if (f.state !== "ok") return <Region ask={false} name="assay-flags" accent={WARN} title="Flags waiting on you" icon={<Flag className="w-4 h-4" />}><NotSetUpState s={f} what="The flag queue" /></Region>;
  return (
    <Region ask={false} name="assay-flags" accent={WARN} title="Flags waiting on you" icon={<Flag className="w-4 h-4" />} meta={f.items.length + " shown, closest to their bar first"}>
      <QuietState tone="warn" title="Answering here is not wired yet" body={<span data-grant-blocker>{f.grant.blocker}</span>} />
      {f.items.length === 0 ? <QuietState tone="good" title="No unearned flag is waiting" body="Every recent flag has your label." /> : (
        <ul className="grid grid-cols-1 lg:grid-cols-2 gap-2.5 min-w-0" data-flags>
          {f.items.map((x) => (
            <li key={x.receipt_id + x.check_id} data-flag={x.check_id} className="min-w-0 rounded-md px-3 py-2.5 flex flex-col gap-1" style={{ background: tint(WARN, 6), boxShadow: "inset 0 0 0 1px " + tint(WARN, 18) }}>
              <span className="text-[13.5px] text-bone leading-snug break-words">{x.criterion ?? x.message}</span>
              {x.criterion && <span className="text-[12.5px] text-ash leading-snug break-words line-clamp-3" title={x.message}>{x.message}</span>}
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-pewter min-w-0">
                <span data-literal className="min-w-0 max-w-full truncate" title={fileName(x.artifact)}>{fileName(x.artifact)}</span>
                {x.probability !== null && <Capsule color={SERIES[3]}>p(yes) {x.probability.toFixed(2)}</Capsule>}
                {x.caller && <span data-literal className="min-w-0 max-w-full truncate">{x.caller}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Region>
  );
}

export function Footer({ children }: { children: ReactNode }) {
  return <p className="text-[12.5px] text-pewter break-words">{children}</p>;
}
