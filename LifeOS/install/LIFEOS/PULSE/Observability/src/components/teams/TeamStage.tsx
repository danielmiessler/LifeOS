"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MemberCard, type MemberTraffic } from "./MemberCard";
import {
  alpha,
  fmtAgo,
  fmtTokens,
  foldLabelParts,
  foldStage,
  groupByWorkflow,
  humanizeSlug,
  isNative,
  linksOf,
  memberLabel,
  nameLabel,
  stateLabel,
  type Link,
  type MemberWire,
  type TeamViewWire,
} from "./model";

/** A link whose newest message is younger than this keeps a stream of light moving along it. */
const HOT_MS = 6 * 60_000;
/** Below this stage width the cards stack in one column and the links run down the left gutter. */
const WIDE_MIN = 860;
/**
 * No card is drawn narrower than this: below it the stat labels, the state chip and the name run over each other
 * (ISC-614, a ten-member team at about 130 px a card). Members past what fits wrap into further rows, on both tracks.
 */
export const CARD_MIN = 260;
/** The gap between cards on a single row. */
const ROW_GAP_X = 20;
/** In wrapped rows the column gutters carry the lines from the lead down to the later rows. */
const WRAP_COL_GAP = 28;
const WRAP_ROW_GAP = 48;

interface Rect { x: number; y: number; w: number; h: number }

interface Drawn {
  link: Link;
  d: string;
  /** The path is drawn from `from` to `to`; a message the other way runs the particles backwards. */
  from: string;
  to: string;
  x1: number; y1: number; x2: number; y2: number;
  /** Where the traffic badge sits; null where a badge would cover a card (lines into later rows). */
  mid: { x: number; y: number } | null;
}

/** Messages `name` sent along this link. */
function sentBy(p: Drawn, name: string): number {
  return name === p.link.a ? p.link.ab : p.link.ba;
}

function cubicPoint(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}

/**
 * How the crew's cards are laid out on a stage this wide (ISC-614). Below `WIDE_MIN` they stack in one column. Else
 * they share one row when every card still gets `CARD_MIN`, and otherwise wrap into as many columns of at least
 * `CARD_MIN` as fit, the lines to later rows running down the column gutters. The same rule for a team and a session.
 */
export function stageLayout(width: number, crew: number): { mode: "column" | "row" | "wrap"; cols: number; cardWidth: number } {
  if (width < WIDE_MIN) return { mode: "column", cols: 1, cardWidth: Math.max(0, width - 26) };
  const fit = Math.max(1, Math.floor((width - WRAP_COL_GAP / 2 + WRAP_COL_GAP) / (CARD_MIN + WRAP_COL_GAP)));
  if (crew <= fit) {
    const n = Math.max(1, crew);
    return { mode: "row", cols: n, cardWidth: (width - ROW_GAP_X * (n - 1)) / n };
  }
  return { mode: "wrap", cols: fit, cardWidth: (width - WRAP_COL_GAP / 2 - WRAP_COL_GAP * (fit - 1)) / fit };
}

/**
 * The team as a constellation: the lead's card above, the members' cards below, and every pair that talked
 * joined by a curve that blends the two members' colors, thicker with traffic, with light running along it
 * in the direction of the newest message while the pair is talking (Team ISA ISC-18, ISC-19, ISC-23).
 *
 * A regular session (Pulse ISA F26) is drawn the same way: the main session as the lead card, each agent it spawned
 * as a member card, the lines its briefs and hand-backs. Past twelve cards the rest fold behind a count (ISC-594),
 * and when the agents outgrow one row they wrap, the lines to later rows running down the column gutters.
 */
export function TeamStage({
  view,
  now,
  live,
  focus,
  onFocus,
}: {
  view: TeamViewWire;
  now: number;
  live: boolean;
  focus: string | null;
  onFocus: (name: string | null) => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const cardRefs = useRef(new Map<string, HTMLElement>());
  const [rects, setRects] = useState<Map<string, Rect>>(new Map());
  const [width, setWidth] = useState(0);
  const [foldOpen, setFoldOpen] = useState(false);

  const native = isNative(view);
  const { lead, shown: crew, folded } = useMemo(() => foldStage(view.members), [view.members]);
  // One row while every card stays readable, wrapped rows past that: for a team exactly as for a session (ISC-614).
  const layout = stageLayout(width, crew.length);
  const wide = layout.mode !== "column";
  const wrap = layout.mode === "wrap";
  const cols = layout.cols;
  const links = useMemo(() => linksOf(view.messages), [view.messages]);
  // The ISA's ticked criteria, so each card counts what it holds the way the band counts the ISA. Absent without items.
  const ticked = useMemo(() => {
    const items = view.criteria?.items;
    return items?.length ? new Set(items.filter((i) => i.ticked ?? i.checked).map((i) => i.id)) : undefined;
  }, [view.criteria]);

  const traffic = useMemo(() => {
    const t = new Map<string, MemberTraffic>();
    for (const m of view.members) t.set(m.name, { sent: 0, received: 0 });
    for (const msg of view.messages) {
      const s = t.get(msg.from);
      if (s) s.sent += 1;
      const r = t.get(msg.to);
      if (r) r.received += 1;
    }
    return t;
  }, [view.members, view.messages]);

  const newestDir = useMemo(() => {
    const dir = new Map<string, { from: string; at: number }>();
    for (const m of view.messages) {
      const [a, b] = [m.from, m.to].sort();
      const at = Date.parse(m.at);
      const prev = dir.get(`${a}|${b}`);
      if (!prev || at >= prev.at) dir.set(`${a}|${b}`, { from: m.from, at });
    }
    return dir;
  }, [view.messages]);

  const measure = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const box = stage.getBoundingClientRect();
    const next = new Map<string, Rect>();
    for (const [name, el] of cardRefs.current) {
      const r = el.getBoundingClientRect();
      next.set(name, { x: r.left - box.left, y: r.top - box.top, w: r.width, h: r.height });
    }
    setWidth(box.width);
    setRects((prev) => {
      if (prev.size === next.size && [...next].every(([k, v]) => {
        const p = prev.get(k);
        return p && Math.abs(p.x - v.x) < 0.5 && Math.abs(p.y - v.y) < 0.5 && Math.abs(p.w - v.w) < 0.5 && Math.abs(p.h - v.h) < 0.5;
      })) return prev;
      return next;
    });
  }, []);

  const shownKey = crew.map((m) => m.name).join("|");
  useLayoutEffect(() => {
    measure();
    const ro = new ResizeObserver(measure);
    if (stageRef.current) ro.observe(stageRef.current);
    for (const el of cardRefs.current.values()) ro.observe(el);
    return () => ro.disconnect();
  }, [measure, shownKey, wide, wrap, foldOpen]);

  const order = useMemo(() => view.members.map((m) => m.name), [view.members]);

  const drawn: Drawn[] = useMemo(() => {
    const out: Drawn[] = [];
    const leadName = lead?.name;
    const crewIndex = new Map(crew.map((m, i) => [m.name, i]));
    const crewTops = crew.flatMap((m) => {
      const r = rects.get(m.name);
      return r ? [r.y] : [];
    });
    const firstRowTop = crewTops.length ? Math.min(...crewTops) : 0;
    const inFirstRow = (r: Rect) => !wrap || Math.abs(r.y - firstRowTop) < 2;
    for (const link of links) {
      const ra = rects.get(link.a);
      const rb = rects.get(link.b);
      if (!ra || !rb) continue;
      if (wide) {
        if (link.a === leadName || link.b === leadName) {
          const other = link.a === leadName ? link.b : link.a;
          const rl = link.a === leadName ? ra : rb;
          const ro = link.a === leadName ? rb : ra;
          const i = crewIndex.get(other) ?? 0;
          const x1 = rl.x + (rl.w * (i + 1)) / (crew.length + 1);
          const y1 = rl.y + rl.h;
          if (inFirstRow(ro)) {
            const x2 = ro.x + ro.w / 2;
            const y2 = ro.y;
            const dy = Math.max(30, (y2 - y1) * 0.55);
            const c1 = { x: x1, y: y1 + dy };
            const c2 = { x: x2, y: y2 - dy };
            out.push({
              link, from: leadName!, to: other, x1, y1, x2, y2,
              d: `M ${x1} ${y1} C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${x2} ${y2}`,
              mid: { x: cubicPoint(x1, c1.x, c2.x, x2, 0.5), y: cubicPoint(y1, c1.y, c2.y, y2, 0.5) },
            });
          } else {
            // A later row: down to the gutter left of the card, along the gutter, then into the card's left edge.
            const gx = ro.x - WRAP_COL_GAP / 2;
            const yA = firstRowTop - 12;
            const dy = Math.max(20, (yA - y1) * 0.55);
            const yIn = ro.y + 40;
            out.push({
              link, from: leadName!, to: other, x1, y1, x2: ro.x, y2: yIn,
              d: `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${gx} ${yA - dy}, ${gx} ${yA} L ${gx} ${yIn - 14} Q ${gx} ${yIn}, ${ro.x} ${yIn}`,
              mid: null,
            });
          }
        } else if (inFirstRow(ra) === inFirstRow(rb) && Math.abs(ra.y - rb.y) < 2) {
          // Two members in one row: an arc under the row, deeper for pairs further apart.
          const ia = crewIndex.get(link.a) ?? 0;
          const ib = crewIndex.get(link.b) ?? 0;
          const [left, right] = ra.x < rb.x ? [ra, rb] : [rb, ra];
          const [lname, rname] = ra.x < rb.x ? [link.a, link.b] : [link.b, link.a];
          const x1 = left.x + left.w * 0.62;
          const x2 = right.x + right.w * 0.38;
          const y1 = left.y + left.h;
          const y2 = right.y + right.h;
          const depth = Math.min(34 + 14 * Math.abs(ia - ib), wrap ? WRAP_ROW_GAP - 8 : Infinity);
          const yc = Math.max(y1, y2) + depth;
          out.push({
            link, from: lname, to: rname, x1, y1, x2, y2,
            d: `M ${x1} ${y1} C ${x1} ${yc}, ${x2} ${yc}, ${x2} ${y2}`,
            mid: { x: (x1 + x2) / 2, y: cubicPoint(y1, yc, yc, y2, 0.5) },
          });
        } else {
          // Two members in different rows: from the upper card's foot to the lower card's head.
          const [up, down] = ra.y < rb.y ? [ra, rb] : [rb, ra];
          const [uname, dname] = ra.y < rb.y ? [link.a, link.b] : [link.b, link.a];
          const x1 = up.x + up.w / 2;
          const y1 = up.y + up.h;
          const x2 = down.x + down.w / 2;
          const y2 = down.y;
          out.push({
            link, from: uname, to: dname, x1, y1, x2, y2,
            d: `M ${x1} ${y1} C ${x1} ${y1 + 36}, ${x2} ${y2 - 36}, ${x2} ${y2}`,
            mid: null,
          });
        }
      } else {
        // One column: arcs in the left gutter, from the upper card's left edge to the lower one's.
        const [top, bottom] = ra.y <= rb.y ? [ra, rb] : [rb, ra];
        const [tname, bname] = ra.y <= rb.y ? [link.a, link.b] : [link.b, link.a];
        const span = Math.abs(order.indexOf(link.a) - order.indexOf(link.b));
        const x = top.x;
        const y1 = top.y + Math.min(48, top.h / 2);
        const y2 = bottom.y + Math.min(48, bottom.h / 2);
        // Pairs further apart bow further out, so stacked arcs stay apart.
        const cx = Math.max(3, x - 10 - (Math.min(span, 4) - 1) * 4);
        out.push({
          link, from: tname, to: bname, x1: x, y1, x2: x, y2,
          d: `M ${x} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x} ${y2}`,
          mid: { x: cx, y: (y1 + y2) / 2 },
        });
      }
    }
    return out;
  }, [links, rects, wide, wrap, lead, crew, order]);

  const hasCrossLinks = wide && links.some((l) => lead && l.a !== lead.name && l.b !== lead.name && rects.has(l.a) && rects.has(l.b));
  const setRef = (name: string) => (el: HTMLElement | null) => {
    if (el) cardRefs.current.set(name, el);
    else cardRefs.current.delete(name);
  };
  const colorOf = (name: string) => view.members.find((m) => m.name === name)?.color ?? "var(--ash)";
  // Names as this track draws them: a regular session's main session is "Session", never a lead (ISC-613).
  const label = (name: string) => nameLabel(name, view.run.track);
  const involves = (name: string) => !focus || focus === name || links.some((l) => (l.a === focus && l.b === name) || (l.b === focus && l.a === name));

  const card = (m: MemberWire) => (
    <MemberCard
      key={m.name}
      ref={setRef(m.name)}
      member={m}
      track={view.run.track}
      traffic={traffic.get(m.name) ?? { sent: 0, received: 0 }}
      now={now}
      leadEdits={m.role === "lead" && !native ? view.leadEdits : undefined}
      ticked={ticked}
      focused={focus === m.name}
      dimmed={!involves(m.name)}
      onFocus={() => onFocus(focus === m.name ? null : m.name)}
    />
  );

  return (
    <>
      <div
        ref={stageRef}
        className="relative"
        style={{ paddingLeft: wide ? (wrap ? WRAP_COL_GAP / 2 : 0) : 26, paddingBottom: hasCrossLinks ? 64 : 0 }}
        data-layout={wide ? (wrap ? "wrap" : "wide") : "column"}
      >
        <svg className="absolute inset-0 w-full h-full pointer-events-none" aria-hidden style={{ overflow: "visible" }}>
          <defs>
            {drawn.map((p) => (
              <linearGradient key={p.link.key} id={`tg-${p.link.key.replace(/[^a-z0-9]/gi, "_")}`} gradientUnits="userSpaceOnUse" x1={p.x1} y1={p.y1} x2={p.x2 + (p.x1 === p.x2 ? 0.01 : 0)} y2={p.y2}>
                <stop offset="0%" stopColor={colorOf(p.from)} />
                <stop offset="100%" stopColor={colorOf(p.to)} />
              </linearGradient>
            ))}
          </defs>
          {drawn.map((p) => {
            const total = p.link.ab + p.link.ba;
            const lastAt = p.link.last ? Date.parse(p.link.last) : 0;
            const hot = live && now - lastAt < HOT_MS;
            const lit = !focus || p.link.a === focus || p.link.b === focus;
            const w = 1.4 + Math.log2(1 + total) * 1.1;
            return (
              <g key={p.link.key} opacity={lit ? 1 : 0.15} style={{ transition: "opacity 300ms" }}>
                <path d={p.d} fill="none" stroke={`url(#tg-${p.link.key.replace(/[^a-z0-9]/gi, "_")})`} strokeWidth={w + 6} strokeOpacity={hot ? 0.16 : 0.06} strokeLinecap="round" />
                <path d={p.d} fill="none" stroke={`url(#tg-${p.link.key.replace(/[^a-z0-9]/gi, "_")})`} strokeWidth={w} strokeOpacity={hot ? 0.95 : 0.55} strokeLinecap="round" />
              </g>
            );
          })}
        </svg>

        {/* Light running along each hot link, toward whoever got the newest message. CSS offset-path: time-based, so frame-rate independent. */}
        <div className="absolute inset-0 pointer-events-none overflow-visible" aria-hidden>
          {drawn.map((p) => {
            const lastAt = p.link.last ? Date.parse(p.link.last) : 0;
            if (!live || now - lastAt >= HOT_MS) return null;
            if (focus && p.link.a !== focus && p.link.b !== focus) return null;
            const dir = newestDir.get(p.link.key);
            const reverse = dir ? dir.from !== p.from : false;
            const color = colorOf(dir?.from ?? p.from);
            return [0, 1, 2].map((k) => (
              <span
                key={`${p.link.key}-${k}`}
                className="team-spark"
                style={{
                  offsetPath: `path("${p.d}")`,
                  animationDelay: `${-k * 0.8}s`,
                  animationDirection: reverse ? "reverse" : "normal",
                  background: color,
                  boxShadow: `0 0 10px 2px ${alpha(color, 0.7)}`,
                }}
              />
            ));
          })}
          {wide && drawn.map((p) => p.mid && (
            <span
              key={`badge-${p.link.key}`}
              className="absolute font-mono text-[12px] rounded-full px-2 py-0.5 whitespace-nowrap"
              title={`${label(p.from)} sent ${sentBy(p, p.from)}, ${label(p.to)} sent ${sentBy(p, p.to)}`}
              style={{
                left: p.mid.x,
                top: p.mid.y,
                transform: "translate(-50%, -50%)",
                background: "var(--surface-1)",
                border: "1px solid var(--line-2)",
                opacity: !focus || p.link.a === focus || p.link.b === focus ? 1 : 0.2,
              }}
            >
              {/* Read along the curve: the upper (or left) member's count, then the other's. */}
              <span style={{ color: colorOf(p.from) }}>{label(p.from).charAt(0)} {sentBy(p, p.from)}</span>
              <span className="text-pewter"> · </span>
              <span style={{ color: colorOf(p.to) }}>{label(p.to).charAt(0)} {sentBy(p, p.to)}</span>
            </span>
          ))}
        </div>

        {wide ? (
          <div className="relative flex flex-col items-center" style={{ gap: 88 }}>
            {lead && <div className="w-full max-w-[600px]">{card(lead)}</div>}
            {crew.length > 0 && (
              <div
                className="w-full grid"
                style={
                  wrap
                    ? { gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, columnGap: WRAP_COL_GAP, rowGap: WRAP_ROW_GAP }
                    : { gridTemplateColumns: `repeat(${Math.max(1, crew.length)}, minmax(0, 1fr))`, gap: ROW_GAP_X }
                }
              >
                {crew.map(card)}
              </div>
            )}
          </div>
        ) : (
          <div className="relative flex flex-col gap-4">
            {lead && card(lead)}
            {crew.map(card)}
          </div>
        )}
      </div>

      {folded.length > 0 && (
        // A followed agent from the fold keeps the fold open, so its marked row stays in sight (ISC-603).
        <StageFold folded={folded} open={foldOpen || folded.some((m) => m.name === focus)} onToggle={() => setFoldOpen((v) => !v)} now={now} focus={focus} onFocus={onFocus} native={native} />
      )}
    </>
  );
}

/**
 * The agents past the stage's twelve cards, behind one count. Opened, they read as a compact list grouped by the
 * workflow run each lane belongs to; picking one follows it in the thread, the same as tapping a card.
 */
function StageFold({
  folded,
  open,
  onToggle,
  now,
  focus,
  onFocus,
  native,
}: {
  folded: MemberWire[];
  open: boolean;
  onToggle: () => void;
  now: number;
  focus: string | null;
  onFocus: (name: string | null) => void;
  native: boolean;
}) {
  const noun = native ? (folded.length === 1 ? "agent" : "agents") : folded.length === 1 ? "member" : "members";
  const done = folded.filter((m) => m.state === "done").length;
  const groups = useMemo(() => groupByWorkflow(folded), [folded]);
  // Each row's label as a head that may truncate and a tail that never does, distinct across the fold (ISC-604).
  const parts = useMemo(() => {
    const labels = folded.map((m) => memberLabel(m.name));
    const split = foldLabelParts(labels);
    return new Map(folded.map((m, i) => [m.name, split[i]]));
  }, [folded]);
  return (
    <div data-stage-fold={folded.length} className="mt-5 border-t border-line-1 pt-3">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-left"
      >
        <span className="text-[14.5px] font-bold text-halo">
          {open ? `Fold the ${folded.length} other ${noun}` : `${folded.length} more ${noun}`}
        </span>
        <span className="font-mono text-[12px] text-pewter">{done} done · {folded.length - done} not done</span>
      </button>
      {open && (
        <div className="mt-3 space-y-4">
          {groups.map((g) => (
            <div key={g.workflow ?? "direct"} data-fold-group={g.workflow ?? "direct"}>
              <div className="text-[12.5px] font-semibold text-pewter mb-1.5">
                {g.workflow ? (
                  <>Workflow run <span className="font-mono text-bone">{g.workflow}</span> · {g.members.length} {g.members.length === 1 ? "lane" : "lanes"}</>
                ) : (
                  <>Spawned by the session · {g.members.length}</>
                )}
              </div>
              <ul className="grid gap-x-6 gap-y-1 grid-cols-1 sm:grid-cols-2 xl:grid-cols-3">
                {g.members.map((m) => {
                  const followed = focus === m.name;
                  const { head, tail } = parts.get(m.name) ?? { head: "", tail: memberLabel(m.name) };
                  return (
                    <li key={m.name} className="min-w-0">
                      <button
                        type="button"
                        onClick={() => onFocus(followed ? null : m.name)}
                        aria-pressed={followed}
                        data-folded-member={m.name}
                        data-followed={followed ? "true" : undefined}
                        className="w-full min-w-0 flex items-start gap-2 py-1 px-1.5 text-left border-b border-line-1 rounded-sm"
                        style={followed ? { background: alpha(m.color, 0.14), boxShadow: `inset 2px 0 0 ${m.color}` } : undefined}
                      >
                        <span aria-hidden className="shrink-0 rounded-full mt-[6px]" style={{ width: 7, height: 7, background: m.color }} />
                        {/* The name wraps between words, never cut inside one (ISC-611); its distinguishing tail is never
                            truncated, only wrapped (ISC-604, ISC-614). A direct agent's type follows it; a workflow lane's type is
                            its group's header. */}
                        <span className="min-w-0 flex-1 text-[13.5px] leading-[18px] font-semibold break-words" style={{ color: followed ? m.color : "var(--bone)" }} title={memberLabel(m.name)}>
                          {head && <>{head} </>}
                          <span data-fold-tail={tail} className="shrink-0">{tail}</span>
                          {followed ? (
                            <span className="ml-2 text-[12px] font-bold whitespace-nowrap" style={{ color: m.color }}>Following</span>
                          ) : m.workflow ? null : (
                            <span className="ml-2 text-[12px] font-semibold text-pewter whitespace-nowrap">{humanizeSlug(m.agent || "agent")}</span>
                          )}
                        </span>
                        <span className="shrink-0 font-mono text-[12px] leading-[18px] text-pewter">
                          {stateLabel(m.state)} · {fmtTokens(m.tokens.total)} · {m.lastActive ? fmtAgo(m.lastActive, now) : "never"}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
