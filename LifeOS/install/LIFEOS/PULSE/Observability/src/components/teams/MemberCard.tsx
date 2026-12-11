"use client";

import { forwardRef, useState, type ReactNode } from "react";
import { VendorMark } from "@/components/ui/VendorMark";
import { vendorOf } from "@/lib/vendor";
import {
  alpha,
  basename,
  fmtAgo,
  fmtDuration,
  fmtTokens,
  nameLabel,
  modelLabel,
  stateLabel,
  humanizeSlug,
  toolLabel,
  verdictTone,
  type MemberView,
  type MemberWire,
  type Track,
  type VendorRun,
} from "./model";

export interface MemberTraffic {
  sent: number;
  received: number;
}

/**
 * One member of the team as a live card: its color carried on the border, monogram, role tag and file chips;
 * state, model, tokens, tool count, the tool it is on now, every file it touched (Agents ISA ISC-18, ISC-23), the
 * criteria it holds with how many are closed (ISC-59), and the vendor runs it launched through Worker.ts (ISC-102).
 * A prover holds none and says so.
 */
export const MemberCard = forwardRef<
  HTMLElement,
  {
    member: MemberWire;
    traffic: MemberTraffic;
    /** Which tab's words apply: a team's builder holds criteria; a regular session's agent was briefed on them. */
    track?: Track;
    now: number;
    /** Product files a team's lead edited during the run; shown on its card so a lead doing the work is visible. Never on a regular session. */
    leadEdits?: string[];
    /**
     * Criterion ids ticked in the ISA. With it, the card counts the criteria this member holds (or was briefed on) by
     * ticks, as the band does, with evidence second; without it, it counts closed ones only.
     */
    ticked?: ReadonlySet<string>;
    focused: boolean;
    dimmed: boolean;
    onFocus: () => void;
  }
>(function MemberCard({ member, traffic, now, track = "team", leadEdits, ticked, focused, dimmed, onFocus }, ref) {
  const [showAllFiles, setShowAllFiles] = useState(false);
  const c = member.color;
  const working = member.state === "working";
  const stalled = member.state === "stalled";
  const fileCap = 5;
  const files = showAllFiles ? member.files : member.files.slice(0, fileCap);
  const hidden = member.files.length - files.length;
  const native = track === "native";
  const label = nameLabel(member.name, track);
  // A team member is a lead, a builder or a prover. A regular session's agent is named by its type; the session's
  // own card is already titled "Session", so it carries no second tag (ISC-613).
  const tag = native
    ? member.role === "lead" ? null : humanizeSlug(member.agent || "agent")
    : member.role === "lead" ? "Lead" : member.proves ? "Prover" : "Builder";

  return (
    <article
      ref={ref}
      data-member={member.name}
      data-state={member.state}
      data-workflow={member.workflow}
      className="team-card glass relative rounded-lg overflow-hidden transition-[opacity,transform,box-shadow] duration-300"
      style={{
        // Halo: the card is the crystal (glass over the stage); the member colour rides only on its rim.
        // A stalled member must never look busy: a dashed warning edge replaces its color.
        // The rim is a neutral glass hairline; the member colour shows on the rim only while focused.
        border: stalled ? "1px dashed var(--flare)" : focused ? `1px solid ${alpha(c, 0.9)}` : "1px solid var(--line-2)",
        boxShadow: focused
          ? `0 0 0 1px ${alpha(c, 0.5)}, var(--glass-shadow)`
          : working
            ? `inset 0 1px 0 ${alpha(c, 0.18)}, var(--glass-shadow)`
            : "inset 0 1px 0 var(--glass-edge), var(--glass-shadow)",
        opacity: dimmed ? 0.42 : member.state === "not-started" ? 0.72 : 1,
      }}
    >
      {/* Color rail across the top: solid while working, a hairline otherwise. */}
      <div aria-hidden className={working ? "team-rail-live" : ""} style={{ height: working ? 3 : 1, background: working ? `linear-gradient(90deg, transparent, ${c}, transparent)` : alpha(c, 0.5) }} />

      <button
        type="button"
        onClick={onFocus}
        aria-pressed={focused}
        aria-label={`${focused ? "Stop showing" : "Show"} only messages with ${label}`}
        className="w-full text-left px-4 pt-3.5 pb-3 flex items-start gap-3 cursor-pointer"
      >
        <span
          aria-hidden
          className="shrink-0 grid place-items-center rounded-full"
          style={{ width: 40, height: 40, border: `1.4px solid ${alpha(c, 0.7)}`, color: c, fontWeight: 300, fontSize: 20 }}
        >
          {label.charAt(0)}
        </span>
        <span className="min-w-0 flex-1">
          {/* Name, tag and state share one wrapping row: when the name needs the room the state chip drops to its own
              line instead of printing over the name (ISC-614). The name wraps between words, never under the chip. */}
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 text-halo font-bold leading-tight text-[17px] break-words">{label}</span>
            {tag && (
              <span
                className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold whitespace-nowrap"
                style={{ color: "var(--ash)" }}
              >
                {native && vendorOf(member.agent) !== "unknown" && <VendorMark vendor={vendorOf(member.agent)} size={14} />}
                {tag}
              </span>
            )}
            <span className="ml-auto">
              <StateBadge state={member.state} color={c} />
            </span>
          </span>
          <span className="mt-1 text-pewter font-semibold text-[13px] leading-snug line-clamp-2 break-words">{member.lane}</span>
        </span>
      </button>

      {member.workflow && (
        <div className="mx-4 -mt-1 mb-2.5 flex items-baseline gap-1.5 min-w-0 text-[12px] font-semibold text-ash" title={`A lane of workflow run ${member.workflow}`}>
          <span className="shrink-0 whitespace-nowrap">Lane of workflow</span>
          <span className="font-mono text-bone truncate">{member.workflow}</span>
        </div>
      )}

      {stalled && (
        <div role="status" className="mx-4 mb-3 border-l-2 pl-3 py-1 text-[13px] font-semibold leading-snug" style={{ borderColor: "var(--flare)", color: "var(--flare)" }}>
          Stalled: mid-turn and silent since {member.lastActive ? fmtAgo(member.lastActive, now) : "it started"}.{native ? "" : " It may need a nudge from the lead."}
        </div>
      )}

      {/* Four stats side by side on a card wide enough, two by two on a narrower one. Decided by the card's own width
          (a container query in the tab's styles), never the window's: a 1440 window once gave a 130 px card four columns. */}
      <dl className="team-stats grid grid-cols-2 gap-x-3 gap-y-2 mx-4 pt-2 border-t border-line-1">
        <Stat label="Model" value={modelLabel(member.model)} small={!member.model} mark={<VendorMark model={member.model} size={16} />} />
        <Stat label="Tokens" value={fmtTokens(member.tokens.total)} title={`${member.tokens.total.toLocaleString()} tokens billed fresh: ${member.tokens.input.toLocaleString()} in, ${member.tokens.output.toLocaleString()} out, ${member.tokens.cacheWrite.toLocaleString()} cache write. ${member.tokens.cacheRead.toLocaleString()} cache read, not counted.`} />
        <Stat label="Tools" value={String(member.tools)} />
        <Stat label="Messages" value={`${traffic.sent}↑ ${traffic.received}↓`} title={`${traffic.sent} sent, ${traffic.received} received`} />
      </dl>

      {member.role === "member" && <HeldCriteria member={member} color={c} native={native} ticked={ticked} />}

      {member.vendorRuns && member.vendorRuns.length > 0 && <VendorRuns runs={member.vendorRuns} color={c} />}

      <div className="mx-4 mt-3 pt-2 border-t border-line-1 min-h-[58px]">
        <div className="flex flex-wrap items-baseline justify-between gap-x-2">
          <span className="text-[12.5px] font-semibold text-pewter whitespace-nowrap">
            {working ? "Current tool" : "Last tool"}
          </span>
          {member.lastTool && <span className="font-mono text-pewter text-[12px] whitespace-nowrap">{fmtAgo(member.lastTool.at, now)}</span>}
        </div>
        {member.lastTool ? (
          <div className="mt-1 min-w-0">
            <span className="text-[14px] font-bold" style={{ color: working ? c : "var(--halo)" }}>{toolLabel(member.lastTool.name)}</span>
            {member.lastTool.summary && (
              <span className="block font-mono text-ash text-[12px] truncate" title={member.lastTool.summary}>{member.lastTool.summary}</span>
            )}
            {/* The live trail (Pulse ISA ISC-631): a working card's four earlier tool calls, newest first. */}
            {working && (member.recentTools?.length ?? 0) > 1 && (
              <ol className="mt-1.5 pl-2 border-l border-line-1 space-y-0.5" aria-label="Earlier tools">
                {member.recentTools.slice(1, 5).map((t, i) => (
                  <li key={`${t.at}-${i}`} data-trail-tool={t.name} className="flex items-baseline gap-2 min-w-0 text-[12px] leading-[18px]">
                    <span className="font-semibold text-halo whitespace-nowrap shrink-0">{toolLabel(t.name)}</span>
                    <span className="font-mono text-ash truncate min-w-0 flex-1" title={t.summary}>{t.summary}</span>
                    <span className="font-mono text-pewter whitespace-nowrap shrink-0">{fmtAgo(t.at, now)}</span>
                  </li>
                ))}
              </ol>
            )}
          </div>
        ) : (
          <div className="mt-1 text-pewter font-semibold text-[13px]">{member.spawned ? "No tool calls yet" : "Not spawned yet"}</div>
        )}
      </div>

      <div className="mx-4 mt-3 pt-2 pb-3.5 border-t border-line-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-2">
          <span className="text-[12.5px] font-semibold text-pewter whitespace-nowrap">
            Files touched · {member.files.length}
          </span>
          <span className="font-mono text-pewter text-[12px] whitespace-nowrap">{member.lastActive ? `Active ${fmtAgo(member.lastActive, now)}` : "Not active yet"}</span>
        </div>
        {member.files.length === 0 ? (
          <div className="mt-1.5 text-pewter font-semibold text-[13px]">No files edited yet</div>
        ) : (
          <ul className="mt-1.5 flex flex-wrap gap-x-3.5 gap-y-1">
            {files.map((f) => (
              <li key={f} className="min-w-0 max-w-full">
                <FileChip path={f} color={c} />
              </li>
            ))}
            {hidden > 0 || showAllFiles ? (
              <li>
                <button
                  type="button"
                  onClick={() => setShowAllFiles((v) => !v)}
                  className="font-mono text-[12.5px] text-ash hover:text-halo underline decoration-[color:var(--line-2)] underline-offset-4"
                >
                  {showAllFiles ? "Show fewer" : `${hidden} more`}
                </button>
              </li>
            ) : null}
          </ul>
        )}
        {/* A team's lead doing a member's work is worth a warning; a regular session's files are its own work (ISC-613). */}
        {!native && leadEdits && leadEdits.length > 0 && (
          <div className="mt-2.5 border-l-2 pl-2.5 py-1 text-[12.5px] font-semibold" style={{ borderColor: "var(--warn)", color: "var(--warn)" }}>
            The lead edited {leadEdits.length} product {leadEdits.length === 1 ? "file" : "files"} itself:{" "}
            <span className="font-mono">{leadEdits.slice(0, 3).map(basename).join(", ")}{leadEdits.length > 3 ? ` and ${leadEdits.length - 3} more` : ""}</span>
          </div>
        )}
      </div>
    </article>
  );
});

/**
 * The criteria a builder holds, closed ones ticked; a prover's line says it proves the builders' criteria. A regular
 * session's agent holds nothing: these are the criteria its brief named, so it reads "Briefed on".
 */
function HeldCriteria({ member, color, native, ticked }: { member: MemberView; color: string; native: boolean; ticked?: ReadonlySet<string> }) {
  const held = member.criteria?.held ?? [];
  if (member.proves && !native) {
    return (
      <div data-held="prover" className="mx-4 mt-3 pt-2 border-t border-line-1 text-[13px] font-semibold text-pewter">
        Proves the builders' criteria with the ISA's evals; never builds
      </div>
    );
  }
  if (held.length === 0) return null;
  const closed = member.criteria?.closed ?? 0;
  const tickedN = ticked ? held.filter((id) => ticked.has(id)).length : null;
  return (
    <div data-held={held.join(",")} className="mx-4 mt-3 pt-2 border-t border-line-1">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <span className="text-[12.5px] font-semibold text-pewter whitespace-nowrap">{native ? "Briefed on" : "Holds"} · {held.length}</span>
        {tickedN !== null ? (
          <span className="font-mono text-[12px] whitespace-nowrap" style={{ color: tickedN === held.length ? "var(--ok)" : "var(--ash)" }}>
            {tickedN}/{held.length} ticked
            {closed !== tickedN && <span className="text-pewter"> · {closed} with evidence</span>}
          </span>
        ) : (
          <span className="font-mono text-[12px] whitespace-nowrap" style={{ color: closed === held.length ? "var(--ok)" : "var(--ash)" }}>{closed}/{held.length} closed</span>
        )}
      </div>
      <ul className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1">
        {held.map((id) => (
          <li key={id} className="font-mono text-[12.5px] text-bone inline-flex items-center gap-1.5">
            <span aria-hidden className="shrink-0 rounded-full" style={{ width: 5, height: 5, background: color }} />
            {id}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The non-Anthropic runs this member launched through Worker.ts (Agents ISA ISC-102): the lane, the model that served,
 * the verdict and the duration, as the lane's result file had them when the view was read. A run with no result file
 * says so; nothing is shown in its place. The result file holds no token count, so none is drawn.
 */
function VendorRuns({ runs, color }: { runs: VendorRun[]; color: string }) {
  return (
    <div data-vendor-runs={runs.length} className="mx-4 mt-3 pt-2 border-t border-line-1">
      <span className="text-[12.5px] font-semibold text-pewter whitespace-nowrap">Vendor runs · {runs.length}</span>
      <ul className="mt-1.5 space-y-0.5">
        {runs.map((r) => (
          <li
            key={`${r.lane}/${r.slug}`}
            data-vendor-run={r.lane}
            data-verdict={r.result?.verdict ?? "none"}
            className="flex items-center gap-2 min-w-0 text-[12.5px] leading-[18px]"
          >
            <span aria-hidden className="shrink-0 rounded-full" style={{ width: 5, height: 5, background: color }} />
            <span className="font-semibold text-halo whitespace-nowrap shrink-0">{humanizeSlug(r.lane)}</span>
            {r.result ? (
              <>
                <span className="flex items-center gap-1.5 font-mono text-bone min-w-0 flex-1" title={`${r.result.model ?? "model not recorded"} · slug ${r.slug}`}>
                  <VendorMark model={r.result.model ?? r.lane} size={16} />
                  <span className="truncate min-w-0">{modelLabel(r.result.model)}</span>
                </span>
                <span className="font-semibold whitespace-nowrap shrink-0" style={{ color: verdictTone(r.result.verdict) }}>
                  {humanizeSlug(r.result.verdict)}
                </span>
                {r.result.durationMs !== null && <span className="font-mono text-pewter whitespace-nowrap shrink-0">{fmtDuration(r.result.durationMs)}</span>}
              </>
            ) : (
              <span
                className="text-pewter font-semibold truncate min-w-0 flex-1"
                title={`No ${r.lane}-result.json for slug ${r.slug}: the run is still going, never started, or a later run on the slug cleared it`}
              >
                No readable result
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function FileChip({ path, color }: { path: string; color: string }) {
  return (
    // Halo Pill: a bead in the member colour and the file name in bone, no capsule.
    <span title={path} className="font-mono inline-flex items-center gap-1.5 max-w-full min-w-0 align-bottom text-[12.5px] text-bone">
      <span aria-hidden className="shrink-0 rounded-full" style={{ width: 5, height: 5, background: color }} />
      <span className="truncate">{basename(path)}</span>
    </span>
  );
}

function Stat({ label, value, title, small, mark }: { label: string; value: string; title?: string; small?: boolean; mark?: ReactNode }) {
  return (
    <div className="min-w-0" title={title}>
      <dt className="text-[12px] font-semibold text-pewter">{label}</dt>
      <dd className={`font-mono flex items-center gap-1.5 min-w-0 ${small ? "text-[12px] text-pewter" : "text-[14px] text-halo"}`}>
        {mark}
        <span className="truncate min-w-0">{value}</span>
      </dd>
    </div>
  );
}

function StateBadge({ state, color }: { state: MemberView["state"]; color: string }) {
  const tone =
    state === "working"
      ? color
      : state === "stalled"
        ? "var(--flare)"
        : state === "done"
          ? "var(--ok)"
          : state === "idle"
            ? "var(--ash)"
            : "var(--pewter)";
  return (
    <span className="shrink-0 flex items-center gap-1.5 text-[12.5px] font-bold whitespace-nowrap" style={{ color: tone }}>
      <span
        aria-hidden
        className={state === "working" ? "team-dot-live" : ""}
        style={{
          width: 8,
          height: 8,
          borderRadius: 999,
          background: state === "not-started" ? "transparent" : tone,
          border: state === "not-started" ? `1px dashed ${tone}` : "none",
          boxShadow: state === "working" ? `0 0 0 3px ${alpha(color, 0.25)}` : "none",
        }}
      />
      {stateLabel(state)}
    </span>
  );
}
