"use client";

import { useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import type { Project, Telos, Work } from "./data";
import { SERIES } from "@/lib/halo-series";
import { useTelosIds, useTelosSample } from "./sample-context";
import { PartLine, useNarrow, ACCENT, AgeArc, Capsule, DimCapsules, GlowBand, SegmentBar, StatCell, STATUS_TONE, STATUS_WORD, ageDays, cardStyle, Edge, Ring, tint, type Part } from "./glow";

// Projects and Work (Pulse ISA ISC-819): each project is a card in its status colour with its threads drawn inside it,
// the big work queue spreads across the band's full width, and the quiet projects with nothing open sit as one cloud of
// capsules, so no column of the band stands empty. Every project, thread, age, owner and strategy the table showed stays.

type Status = Project["status"];

interface WorkCellProps {
  w: Work;
  onHover: (strategy: string | null) => void;
  hoverStrat: string | null;
  showIds: boolean;
  onOpenItem?: (id: string) => void;
}

interface WhatProps {
  telos: Telos;
  showIds: boolean;
  onOpenItem?: (id: string) => void;
}

function statusLabel(s: Status) { return STATUS_WORD[s]; }

function StatusDot({ s, title }: { s: Status; title?: string }) {
  return <span className="tg-dot" role="img" aria-label={title ?? statusLabel(s)} title={title} style={{ display: "inline-block", width: 7, height: 7, borderRadius: 999, flexShrink: 0, background: STATUS_TONE[s], boxShadow: `0 0 6px ${tint(STATUS_TONE[s], 70)}` }} />;
}

/** The strategy a project serves, in words on the sample ("Strategy 1", as every other card says it), its id on a reader's own TELOS. */
function StrategyCapsule({ id }: { id: string }) {
  const ids = useTelosIds();
  const words = ids.long(id);
  return <Capsule color={ACCENT.strategies} mono={words === id} title={`serves ${words === id ? "strategy " + id : words.toLowerCase()}`}>{words}</Capsule>;
}

/** Keyboard and pointer wiring for something that opens an item. */
function opener(onOpenItem: ((id: string) => void) | undefined, id: string) {
  if (!onOpenItem) return {};
  return {
    role: "button" as const,
    tabIndex: 0,
    onClick: (e: ReactMouseEvent) => { e.stopPropagation(); onOpenItem(id); },
    onKeyDown: (e: ReactKeyboardEvent) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); onOpenItem(id); }
    },
  };
}

/** A thread in the big queue: its status, title, age arc, the strategy it serves and its owner. */
function WorkCell({ w, onHover, hoverStrat, showIds, onOpenItem }: WorkCellProps) {
  const dim = !!hoverStrat && hoverStrat !== w.strategy;
  const tone = STATUS_TONE[w.status];
  return (
    <div
      className={"tg-work" + (dim ? " dim" : "")}
      data-work={w.id}
      data-status={w.status}
      {...opener(onOpenItem, w.id)}
      style={{ ...cardStyle(tone, { faded: dim }), padding: "9px 11px 9px 14px", cursor: onOpenItem ? "pointer" : "default" }}
      onMouseEnter={() => onHover(w.strategy)}
      onMouseLeave={() => onHover(null)}
    >
      <Edge accent={tone} />
      <div style={{ display: "flex", gap: 8, alignItems: "flex-start", minWidth: 0 }}>
        <span style={{ marginTop: 6 }}><StatusDot s={w.status} title={statusLabel(w.status)} /></span>
        <span style={{ fontSize: 13.5, fontWeight: 600, lineHeight: 1.4, color: "var(--bone)", overflowWrap: "break-word", minWidth: 0 }}>{w.title}</span>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6, minWidth: 0, flexWrap: "wrap" }}>
        {w.eta && <AgeArc eta={w.eta} accent={tone} />}
        <span className="mono" title={`strategy ${w.strategy || "none"}`} style={{ fontSize: 11.5, color: ACCENT.strategies }}>{showIds ? w.strategy : "↳"}</span>
        <span style={{ marginLeft: "auto", fontSize: 12, color: "var(--ash)", fontFamily: "var(--mono)" }}>{w.owner}</span>
      </div>
    </div>
  );
}

/** A project's threads as compact capsules: the status dot, the title, the age when known. */
function WorkChip({ w, onHover, hoverStrat, showOwner, onOpenItem }: { w: Work; onHover: (s: string | null) => void; hoverStrat: string | null; showOwner: boolean; onOpenItem?: (id: string) => void }) {
  const dim = !!hoverStrat && hoverStrat !== w.strategy;
  const tone = STATUS_TONE[w.status];
  return (
    <span
      data-work={w.id}
      data-status={w.status}
      {...opener(onOpenItem, w.id)}
      title={`${w.title} · ${statusLabel(w.status)}${w.eta ? ` · ${w.eta}` : ""} · ${w.owner}`}
      onMouseEnter={() => onHover(w.strategy)}
      onMouseLeave={() => onHover(null)}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        maxWidth: "100%",
        borderRadius: 6,
        padding: "2px 8px",
        fontSize: 12.5,
        lineHeight: "18px",
        fontWeight: 600,
        color: "var(--bone)",
        background: tint(tone, 11),
        boxShadow: `inset 0 0 0 1px ${tint(tone, 26)}`,
        opacity: dim ? 0.3 : 1,
        cursor: onOpenItem ? "pointer" : "default",
        overflowWrap: "break-word",
        whiteSpace: w.title.length <= 32 ? "nowrap" : "normal",
      }}
    >
      <StatusDot s={w.status} title={statusLabel(w.status)} />
      {w.title}
      {w.eta && <span className="mono" style={{ fontSize: 11, color: "var(--ash)", fontWeight: 500 }}>{w.eta}</span>}
      {showOwner && <span className="mono" style={{ fontSize: 11, color: "var(--pewter)", fontWeight: 500 }}>↳ {w.owner}</span>}
    </span>
  );
}

function workParts(work: readonly Work[]): Part[] {
  return (["green", "amber", "red"] as const).map((s) => ({ key: s, label: statusLabel(s), value: work.filter((w) => w.status === s).length, color: STATUS_TONE[s] }));
}

function ProjectHead({ p, showIds, onOpenItem, big, dimensions }: { p: Project; showIds: boolean; onOpenItem?: (id: string) => void; big?: boolean; dimensions: Telos["dimensions"] }) {
  const tone = STATUS_TONE[p.status];
  const parts = workParts(p.work);
  return (
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px 12px", minWidth: 0 }}>
      <Ring value={parts[0]!.value} max={p.work.length} accent={tone} size={big ? 46 : 38} center={<tspan fontSize={big ? 13 : 11.5}>{p.work.length}</tspan>} title={`${p.work.length} threads, ${parts[0]!.value} moving`} />
      <div style={{ minWidth: 0, flex: "1 1 160px" }}>
        <div {...opener(onOpenItem, p.id)} className="tg-project-title" style={{ fontSize: big ? 17 : 15, fontWeight: 700, color: "var(--halo)", overflowWrap: "break-word", cursor: onOpenItem ? "pointer" : "default" }}>{p.title}</div>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, marginTop: 3 }}>
          <Capsule color={tone} dot name="project-status">{statusLabel(p.status)}</Capsule>
          {p.strategy && <StrategyCapsule id={p.strategy} />}
          <DimCapsules ids={p.dims} dimensions={dimensions} />
          {showIds && <span className="mono" style={{ fontSize: 11.5, color: "var(--pewter)" }}>{p.id}</span>}
        </div>
      </div>
      {p.work.length > 0 && (
        <div style={{ flex: "1 1 160px", minWidth: 0 }}>
          <SegmentBar parts={parts} name={`project-${p.id}`} height={6} />
          <div className="mono" style={{ fontSize: 11.5, color: "var(--ash)", marginTop: 4 }}><PartLine items={parts.filter((x) => x.value > 0).map((x) => `${x.value} ${x.label}`)} style={{ marginTop: 0 }} /></div>
        </div>
      )}
    </div>
  );
}

interface GroupProps {
  p: Project;
  /** The TELOS dimensions, so a project's dimension ids draw by their names. */
  dimensions: Telos["dimensions"];
  showIds: boolean;
  onOpenItem?: (id: string) => void;
  hoverStrat: string | null;
  setHoverStrat: (s: string | null) => void;
}

/** On a phone: how many project cards and quiet-project pills show before their expand. */
const PHONE_CARDS = 6;
const PHONE_PILLS = 12;

/** How many of the big queue's threads show before "Show all". */
export const QUEUE_TOP = 8;

/** The big queue: its head and status bar, the first few threads, the rest one click away. */
function BigQueue({ p, showIds, onOpenItem, hoverStrat, setHoverStrat, dimensions }: GroupProps) {
  const [all, setAll] = useState(false);
  const top = useNarrow() ? 3 : QUEUE_TOP;
  const shown = all ? p.work : p.work.slice(0, top);
  return (
    <div className="tg-project tg-project-big" data-project={p.id} data-status={p.status} style={{ ...cardStyle(STATUS_TONE[p.status]), cursor: "default", padding: "14px 16px 16px 18px", marginBottom: 14 }}>
      <Edge accent={STATUS_TONE[p.status]} />
      <ProjectHead p={p} showIds={showIds} onOpenItem={onOpenItem} big dimensions={dimensions} />
      <div className="tg-work-grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(250px, 100%), 1fr))", gap: 8, marginTop: 14 }}>
        {shown.map((w) => (
          <WorkCell key={w.id} w={w} onHover={setHoverStrat} hoverStrat={hoverStrat} showIds={showIds} onOpenItem={onOpenItem} />
        ))}
      </div>
      {p.work.length > top && (
        <button type="button" data-queue-toggle aria-expanded={all} onClick={() => setAll((v) => !v)}
          style={{ display: "block", marginTop: 10, fontSize: 13, fontWeight: 600, color: "var(--ash)", borderBottom: "1px solid var(--line-2)", cursor: "pointer", textAlign: "left", whiteSpace: "nowrap" }}>
          {all ? `Show the first ${top}` : `Show all ${p.work.length} threads (${p.work.length - top} more)`}
        </button>
      )}
    </div>
  );
}

/** A project with open threads as one compact card: its count ring, status and strategy, a status bar, and its
 *  threads behind a toggle. */
function ProjectCompact({ p, showIds, onOpenItem, hoverStrat, setHoverStrat, dimensions }: GroupProps) {
  const [open, setOpen] = useState(false);
  const tone = STATUS_TONE[p.status];
  const parts = workParts(p.work);
  const owners1 = new Set(p.work.map((w) => w.owner));
  const sole = owners1.size === 1 ? [...owners1][0]! : null;
  return (
    <div className="tg-project" data-project={p.id} data-status={p.status} style={{ ...cardStyle(tone), cursor: "default", padding: "10px 12px 10px 14px", gridColumn: open ? "1 / -1" : undefined }}>
      <Edge accent={tone} />
      <div style={{ display: "flex", gap: 10, alignItems: "center", minWidth: 0 }}>
        <Ring value={parts[0]!.value} max={p.work.length} accent={tone} size={34} center={<tspan fontSize={11}>{p.work.length}</tspan>} title={`${p.work.length} threads, ${parts[0]!.value} moving`} />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div {...opener(onOpenItem, p.id)} className="tg-project-title" style={{ fontSize: 14, fontWeight: 700, color: "var(--halo)", overflowWrap: "break-word", cursor: onOpenItem ? "pointer" : "default" }}>{p.title}</div>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 5, marginTop: 3 }}>
            <Capsule color={tone} dot name="project-status">{statusLabel(p.status)}</Capsule>
            {p.strategy && <StrategyCapsule id={p.strategy} />}
            <DimCapsules ids={p.dims} dimensions={dimensions} />
            {showIds && <span className="mono" style={{ fontSize: 11.5, color: "var(--pewter)" }}>{p.id}</span>}
          </div>
        </div>
      </div>
      <SegmentBar parts={parts} name={`project-${p.id}`} height={5} className="tg-project-bar" />
      <button type="button" data-threads-toggle={p.id} aria-expanded={open} onClick={() => setOpen((v) => !v)}
        style={{ display: "flex", gap: 6, alignItems: "baseline", marginTop: 6, fontSize: 12, color: "var(--ash)", cursor: "pointer", textAlign: "left" }}>
        <span aria-hidden>{open ? "▾" : "▸"}</span>
        <span className="mono" style={{ display: "inline-flex", flexWrap: "wrap", gap: "0 8px" }}>
          {parts.filter((x) => x.value > 0).map((x) => <span key={x.key} style={{ whiteSpace: "nowrap" }}>{`${x.value} ${x.label}`}</span>)}
          {sole && <span style={{ whiteSpace: "nowrap" }}>{`↳ ${sole}`}</span>}
        </span>
      </button>
      {open && (
        <div className="tg-chips" style={{ display: "flex", flexWrap: "wrap", gap: 5, marginTop: 8 }}>
          {p.work.map((w) => (
            <WorkChip key={w.id} w={w} onHover={setHoverStrat} hoverStrat={hoverStrat} showOwner={!sole} onOpenItem={onOpenItem} />
          ))}
        </div>
      )}
    </div>
  );
}

/** Ages as the work feed writes them, bucketed, so the band shows how old the open work is. */
const AGE_BUCKETS: Array<{ key: string; label: string; short: string; max: number }> = [
  { key: "day", label: "< 1 day", short: "<1d", max: 1 },
  { key: "week", label: "1–7 days", short: "1–7d", max: 7 },
  { key: "month", label: "1–4 weeks", short: "1–4w", max: 30 },
  { key: "two", label: "1–2 months", short: "1–2mo", max: 60 },
  { key: "old", label: "2 months +", short: "2mo+", max: Infinity },
];

function AgeHistogram({ work }: { work: readonly Work[] }) {
  const days = work.map((w) => ageDays(w.eta)).filter((d): d is number => d !== null);
  const counts = AGE_BUCKETS.map((b, i) => days.filter((d) => d < b.max && (i === 0 || d >= AGE_BUCKETS[i - 1]!.max)).length);
  const max = Math.max(1, ...counts);
  return (
    <div data-age-histogram role="img" aria-label={AGE_BUCKETS.map((b, i) => `${counts[i]} ${b.label}`).join(", ")} style={{ display: "flex", alignItems: "flex-end", gap: 6, height: 58 }}>
      {AGE_BUCKETS.map((b, i) => (
        <div key={b.key} title={`${counts[i]} open ${b.label}`} style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", gap: 2, minWidth: 0 }}>
          <span className="mono" style={{ fontSize: 10.5, color: "var(--ash)" }}>{counts[i]}</span>
          <span style={{ width: "100%", height: Math.max(2, (counts[i]! / max) * 26), borderRadius: 3, background: i >= 3 ? "var(--warn)" : ACCENT.projects, opacity: 0.55 + 0.45 * (counts[i]! / max) }} />
          <span className="mono" style={{ fontSize: 10, color: "var(--pewter)", whiteSpace: "nowrap" }}>{b.short}</span>
        </div>
      ))}
    </div>
  );
}

export function What({ telos, showIds, onOpenItem }: WhatProps) {
  const sample = useTelosSample();
  const [hoverStrat, setHoverStrat] = useState<string | null>(null);
  const [allCards, setAllCards] = useState(false);
  const [allQuiet, setAllQuiet] = useState(false);
  const narrow = useNarrow();
  const A = ACCENT.projects;
  const totals = {
    green: telos.projects.filter((p) => p.status === "green").length,
    amber: telos.projects.filter((p) => p.status === "amber").length,
    red: telos.projects.filter((p) => p.status === "red").length,
  };
  const allWork = telos.projects.flatMap((p) => p.work);
  const projParts: Part[] = (["green", "amber", "red"] as const).map((s) => ({ key: s, label: s === "amber" ? "need a look" : statusLabel(s), value: totals[s], color: STATUS_TONE[s] }));
  const owners = Array.from(new Set(allWork.map((w) => w.owner))).map((o) => ({ o, n: allWork.filter((w) => w.owner === o).length })).sort((a, b) => b.n - a.n);
  // The big queue (a project carrying a fifth of all threads or more) spreads full width; the rest are cards; the
  // projects with nothing open gather as capsules.
  const isBig = (p: Project) => p.work.length >= 12 && p.work.length >= allWork.length / 5;
  const big = telos.projects.filter(isBig);
  const withWork = telos.projects.filter((p) => p.work.length > 0 && !isBig(p));
  const quiet = telos.projects.filter((p) => p.work.length === 0);

  return (
    <GlowBand
      id="sec-projects"
      name="projects"
            accent={A}
      title="Projects and Work"
      meta={`${telos.projects.length} projects · ${allWork.length} threads`}
      sub={<>
        What’s moving right now. Each work item traces back to the strategy it serves.
        {telos.workNarrative && <span className="hero-work-narrative" style={{ display: "block", marginTop: 6, fontSize: 12.5, color: "var(--pewter)", overflowWrap: "break-word" }}>{telos.workNarrative.summary}</span>}
      </>}
      actions={
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {/* The shipped sample names only the states it holds, so an all-moving example shows no "0 stuck" alarm (Pulse ISA F67). */}
          {(!sample || totals.green > 0) && <Capsule color={STATUS_TONE.green} dot>{`${totals.green} moving`}</Capsule>}
          {(!sample || totals.amber > 0) && <Capsule color={STATUS_TONE.amber} dot>{`${totals.amber} need a look`}</Capsule>}
          {(!sample || totals.red > 0) && <Capsule color={STATUS_TONE.red} dot>{`${totals.red} stuck`}</Capsule>}
        </div>
      }
      stats={telos.projects.length > 0 && (
        <>
          <StatCell name="projects" label="projects" value={telos.projects.length} accent={A} note={<><SegmentBar parts={projParts} name="projects-status" /><PartLine items={projParts.filter((p) => p.value > 0).map((p) => `${p.value} ${p.label}`)} /></>} />
          <StatCell name="threads" label="threads in flight" value={allWork.length} accent={A} note={<><SegmentBar parts={workParts(allWork)} name="threads-status" /><PartLine items={workParts(allWork).filter((p) => p.value > 0).map((p) => `${p.value} ${p.label}`)} /></>} />
          <StatCell name="ages" label="threads by age" value={allWork.filter((w) => ageDays(w.eta) !== null).length} accent={A} note={<AgeHistogram work={allWork} />} />
          <StatCell name="owners" label="by owner" value={owners.length} accent={A} note={<span style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>{owners.map(({ o, n }, i) => <Capsule key={o} color={i === 0 ? A : SERIES[(i + 3) % 8]!} mono>{`${o} ${n}`}</Capsule>)}</span>} />
        </>
      )}
    >
      {telos.projects.length === 0 && (
        <p className="muted">Nothing in flight — the work registry and app monitor feed this table.</p>
      )}

      {big.map((p) => (
        <BigQueue key={p.id} p={p} showIds={showIds} onOpenItem={onOpenItem} hoverStrat={hoverStrat} setHoverStrat={setHoverStrat} dimensions={telos.dimensions} />
      ))}

      {withWork.length > 0 && (
        <div data-project-cards style={{ marginBottom: 12 }}>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: 10, margin: "4px 0 10px" }}>
            <span style={{ fontSize: 14, fontWeight: 700, color: "var(--halo)" }}>Projects with open threads</span>
            <span className="mono" style={{ fontSize: 12, color: "var(--ash)", whiteSpace: "nowrap" }}>{`${withWork.length} projects · ${withWork.reduce((a, p) => a + p.work.length, 0)} threads`}</span>
            <span style={{ fontSize: 12, color: "var(--pewter)", whiteSpace: "nowrap" }}>open a card for its list</span>
          </div>
          {/* A sample's few projects stretch across the row instead of leaving its right third empty (Pulse ISA F67). */}
          <div className="tg-project-cols" style={{ display: "grid", gridTemplateColumns: `repeat(${sample ? "auto-fit" : "auto-fill"}, minmax(min(250px, 100%), 1fr))`, gap: 8, alignItems: "start" }}>
            {(narrow && !allCards ? withWork.slice(0, PHONE_CARDS) : withWork).map((p) => (
              <ProjectCompact key={p.id} p={p} showIds={showIds} onOpenItem={onOpenItem} hoverStrat={hoverStrat} setHoverStrat={setHoverStrat} dimensions={telos.dimensions} />
            ))}
          </div>
          {narrow && withWork.length > PHONE_CARDS && (
            <button type="button" data-cards-toggle aria-expanded={allCards} onClick={() => setAllCards((v) => !v)}
              style={{ display: "block", marginTop: 10, fontSize: 13, fontWeight: 600, color: "var(--ash)", borderBottom: "1px solid var(--line-2)", cursor: "pointer", textAlign: "left" }}>
              {allCards ? `Show the first ${PHONE_CARDS}` : `Show all ${withWork.length} projects (${withWork.length - PHONE_CARDS} more)`}
            </button>
          )}
        </div>
      )}

      {quiet.length > 0 && (
        <div data-quiet-projects style={{ marginTop: 6, borderRadius: 10, padding: "12px 14px", background: tint(A, 5), boxShadow: `inset 0 0 0 1px ${tint(A, 18)}` }}>
          {(["green", "amber", "red"] as const).filter((s) => quiet.some((p) => p.status === s)).map((s) => {
            const group = quiet.filter((p) => p.status === s);
            return (
              <div key={s} style={{ marginBottom: 8 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                  <StatusDot s={s} />
                  <span style={{ fontSize: 13, fontWeight: 700, color: STATUS_TONE[s] }}>{statusLabel(s)}</span>
                  <span className="mono" style={{ fontSize: 12, color: "var(--ash)", whiteSpace: "nowrap" }}>{`${group.length} with no open work`}</span>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                  {(narrow && !allQuiet ? group.slice(0, PHONE_PILLS) : group).map((p) => (
                    <span key={p.id} className="tg-quiet" data-project={p.id} data-status={p.status} {...opener(onOpenItem, p.id)} title={`${p.title} · ${statusLabel(p.status)}${p.strategy ? ` · ${p.strategy}` : ""}`}
                      style={{ display: "inline-flex", alignItems: "center", gap: 6, maxWidth: "100%", borderRadius: 999, padding: "2px 10px", fontSize: 12.5, fontWeight: 600, lineHeight: "20px", color: "var(--bone)", background: tint(STATUS_TONE[p.status], 10), boxShadow: `inset 0 0 0 1px ${tint(STATUS_TONE[p.status], 24)}`, cursor: onOpenItem ? "pointer" : "default", overflowWrap: "break-word", whiteSpace: p.title.length <= 36 ? "nowrap" : "normal" }}>
                      <StatusDot s={p.status} title={statusLabel(p.status)} />
                      {p.title}
                      {showIds && <span className="mono" style={{ fontSize: 11, color: "var(--pewter)" }}>{p.id}</span>}
                    </span>
                  ))}
                </div>
              </div>
            );
          })}
          {narrow && quiet.length > PHONE_PILLS && (
            <button type="button" data-quiet-toggle aria-expanded={allQuiet} onClick={() => setAllQuiet((v) => !v)}
              style={{ display: "block", fontSize: 13, fontWeight: 600, color: "var(--ash)", borderBottom: "1px solid var(--line-2)", cursor: "pointer", textAlign: "left" }}>
              {allQuiet ? "Show fewer" : `Show all ${quiet.length} quiet projects`}
            </button>
          )}
        </div>
      )}
    </GlowBand>
  );
}
