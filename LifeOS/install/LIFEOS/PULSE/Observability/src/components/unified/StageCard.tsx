"use client";

import { Fragment, type ReactNode } from "react";
import { VendorMark } from "@/components/ui/VendorMark";
import { alpha, basename, fmtAgo, fmtTokens, humanizeSlug, modelLabel, nameLabel, stateLabel, toolLabel, type MemberWire, type MessageWire, type Track } from "@/components/teams/model";
import { callsOf, memberCalls10m, TOOL_WINDOW_MS } from "./unified-model";

/**
 * One agent on Unified's stage (Pulse ISA F41, ISC-780, ISC-785), drawn in the Team stage's language and sized to the
 * room the stage gives it: a glass body with the agent's colour on its rail and rim, a ring avatar with its initial,
 * a state pill, the stats (model with its maker's mark, tokens, tools, messages), two gauges (its share of the run's
 * tokens, and its tool calls minute by minute over the last ten), the tool it is on now in its colour, the trail of
 * its earlier calls with their times, the criteria it holds and the files it touched. A card with less height drops
 * the later sections first; a compact card keeps its name, state, model, current tool and call marks.
 */

export interface CardTraffic {
  sent: number;
  received: number;
}

const HEAD_FULL = 64;
const HEAD_COMPACT = 46;
const STATS_ROW = 50;
const GAUGES = 40;
const NOW_BLOCK = 58;
const TRAIL_ROW = 18;
const TRAIL_HEAD = 8;
const HELD = 46;
const FILES = 46;
const FILE_ROW = 20;
const TOKENS = 46;
const TALK_HEAD = 28;
const TALK_ROW = 20;
const TALK_LINE = 17;
const LANE = 20;
const RAIL = 3;
const BOTTOM = 10;
/** Below this a card is compact: one line each for the model, the current tool and the call marks. */
export const CARD_COMPACT_BELOW = 196;
/** Below this a card is a micro card: its avatar, name and state on one line, then its current tool and its call marks. */
export const CARD_MICRO_BELOW = 112;

/** Which sections a card of this size draws, in order of what is dropped last. */
export function cardSections(h: number, w: number, m: Pick<MemberWire, "recentTools" | "files" | "criteria" | "lane">, opts: { lead: boolean; talk?: number }): {
  compact: boolean;
  micro: boolean;
  statsCols: 2 | 4;
  gauges: boolean;
  trail: number;
  held: boolean;
  files: boolean;
  /** Lines of file chips the card has room for. */
  fileRows: number;
  lane: boolean;
  /** The split of its tokens: input, output, cache write and cache read. */
  tokens: boolean;
  /** Its newest messages, briefs and hand-backs, and how many lines of text each shows. */
  talk: number;
  talkLines: number;
} {
  const statsCols: 2 | 4 = w >= 330 ? 4 : 2;
  if (h < CARD_COMPACT_BELOW) return { compact: true, micro: h < CARD_MICRO_BELOW, statsCols, gauges: false, trail: 0, held: false, files: false, fileRows: 0, lane: false, tokens: false, talk: 0, talkLines: 1 };
  let left = h - RAIL - HEAD_FULL - (statsCols === 4 ? STATS_ROW : STATS_ROW * 2 - 10) - NOW_BLOCK - BOTTOM;
  const take = (cost: number) => {
    if (left < cost) return false;
    left -= cost;
    return true;
  };
  const gauges = take(GAUGES);
  const earlier = Math.max(0, Math.min(4, (m.recentTools?.length ?? 0) - 1));
  let trail = 0;
  if (earlier > 0 && take(TRAIL_HEAD)) while (trail < earlier && take(TRAIL_ROW)) trail += 1;
  const held = !opts.lead && (m.criteria?.held?.length ?? 0) > 0 && take(HELD);
  const files = take(FILES);
  const lane = !!m.lane && take(LANE);
  const tokens = take(TOKENS);
  let talk = 0;
  const said = opts.talk ?? 0;
  if (said > 0 && take(TALK_HEAD)) while (talk < Math.min(8, said) && take(TALK_ROW)) talk += 1;
  // What height is left goes to the files, a line at a time (about three file names a line).
  let fileRows = files ? 1 : 0;
  while (files && (m.files?.length ?? 0) > fileRows * 3 && fileRows < 8 && take(FILE_ROW)) fileRows += 1;
  // Height still left opens each message to more of its text, up to eight lines.
  let talkLines = 1;
  while (talk > 0 && talkLines < 8 && take(talk * TALK_LINE)) talkLines += 1;
  return { compact: false, micro: false, statsCols, gauges, trail, held, files, fileRows, lane, tokens, talk, talkLines };
}

function StatePill({ state, color }: { state: MemberWire["state"]; color: string }) {
  const tone = state === "working" ? color : state === "stalled" ? "var(--flare)" : state === "done" ? "var(--ok)" : state === "idle" ? "var(--ash)" : "var(--pewter)";
  return (
    <span className="shrink-0 inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[12px] font-bold whitespace-nowrap" style={{ color: tone, background: alpha(tone, 0.12), border: `1px solid ${alpha(tone, 0.35)}` }}>
      <span aria-hidden className={state === "working" ? "uv-breathe" : undefined} style={{ width: 7, height: 7, borderRadius: 99, background: state === "not-started" ? "transparent" : tone, border: state === "not-started" ? `1px dashed ${tone}` : "none" }} />
      {stateLabel(state)}
    </span>
  );
}

/** A micro card's state: a lit dot alone, so the name keeps the width; the word is its accessible name and tooltip. */
function MicroState({ state, color }: { state: MemberWire["state"]; color: string }) {
  const tone = state === "working" ? color : state === "stalled" ? "var(--flare)" : state === "done" ? "var(--ok)" : "var(--pewter)";
  return (
    <span role="img" aria-label={stateLabel(state)} title={stateLabel(state)} className={`shrink-0 ${state === "working" ? "uv-breathe" : ""}`} style={{ width: 9, height: 9, borderRadius: 99, background: tone, boxShadow: state === "working" ? `0 0 0 3px ${alpha(color, 0.3)}` : "none" }} />
  );
}

/** Ten minutes of an agent's calls: a bar per minute, newest at the right, and a mark per call. */
export function CallGauge({ m, now, color, height = 18 }: { m: MemberWire; now: number; color: string; height?: number }) {
  const calls = callsOf(m).filter((c) => {
    const ago = now - Date.parse(c.at);
    return Number.isFinite(ago) && ago >= 0 && ago < TOOL_WINDOW_MS;
  });
  const per = Array.from({ length: 10 }, () => 0);
  for (const c of calls) per[9 - Math.min(9, Math.floor((now - Date.parse(c.at)) / 60_000))] += 1;
  const peak = Math.max(1, ...per);
  return (
    <svg viewBox="0 0 100 20" preserveAspectRatio="none" className="block w-full" style={{ height }} aria-hidden>
      {per.map((v, i) => (
        <rect key={i} x={i * 10 + 1} y={20 - (v ? 4 + (v / peak) * 12 : 1)} width={8} height={v ? 4 + (v / peak) * 12 : 1} rx={1} fill={alpha(color, v ? 0.35 : 0.18)} />
      ))}
      {calls.map((c, i) => {
        const x = 100 - ((now - Date.parse(c.at)) / TOOL_WINDOW_MS) * 100;
        return <rect key={`${c.at}-${i}`} data-mark x={Math.max(0, x - 0.7)} y={0} width={1.4} height={20} rx={0.5} fill={color} />;
      })}
    </svg>
  );
}

function Stat({ label, children, title }: { label: string; children: ReactNode; title?: string }) {
  return (
    <div className="min-w-0" title={title}>
      <dt className="text-[12px] font-semibold text-pewter leading-tight">{label}</dt>
      <dd className="font-mono text-[14px] text-halo flex items-center gap-1.5 min-w-0 leading-tight mt-0.5">{children}</dd>
    </div>
  );
}

/**
 * A name split where it may wrap: after ":", "-", "_", "/" or ".", at a space, and where a lower-case letter meets a
 * capital ("RedTeam"). The name's box never breaks inside a word (overflow-wrap normal), so a line breaks only at those
 * points; past two lines it ends in an ellipsis, and the card's title holds the whole name.
 */
export function nameParts(name: string): Array<{ text: string; space: boolean }> {
  const out: Array<{ text: string; space: boolean }> = [];
  let cur = "";
  let space = false;
  for (let i = 0; i < name.length; i++) {
    const ch = name[i]!;
    if (/\s/.test(ch)) {
      if (cur) out.push({ text: cur, space });
      cur = "";
      space = true;
      continue;
    }
    const prev = name[i - 1] ?? "";
    if (cur && /[a-z0-9]/.test(prev) && /[A-Z]/.test(ch)) {
      out.push({ text: cur, space });
      cur = "";
      space = false;
    }
    cur += ch;
    if (/[:\-_/.]/.test(ch) && i < name.length - 1) {
      out.push({ text: cur, space });
      cur = "";
      space = false;
    }
  }
  if (cur) out.push({ text: cur, space });
  return out;
}

function NameText({ name }: { name: string }) {
  return (
    <>
      {nameParts(name).map((p, i) => (
        <Fragment key={i}>
          {i > 0 && (p.space ? " " : <wbr />)}
          {p.text}
        </Fragment>
      ))}
    </>
  );
}

export function StageCard({
  m,
  track,
  now,
  box,
  traffic,
  share,
  ticked,
  lead = false,
  talk = [],
}: {
  m: MemberWire;
  track: Track;
  now: number;
  /** The card's box on the stage; omitted in the narrow column, where the card takes its natural height. */
  box?: { x: number; y: number; w: number; h: number };
  traffic: CardTraffic;
  /** This agent's share of the run's tokens, 0 to 1. */
  share: number;
  ticked?: ReadonlySet<string>;
  lead?: boolean;
  /** Messages, briefs and hand-backs this agent sent or received, newest first. */
  talk?: MessageWire[];
}) {
  const c = m.color || "var(--ash)";
  const working = m.state === "working";
  const stalled = m.state === "stalled";
  const name = nameLabel(m.name, track);
  const tag = track === "native" ? (lead ? null : humanizeSlug(m.agent || "agent")) : lead ? "Lead" : m.proves ? "Prover" : "Builder";
  const s = box ? cardSections(box.h, box.w, m, { lead, talk: talk.length }) : { compact: false, micro: false, statsCols: 2 as const, gauges: true, trail: Math.max(0, Math.min(4, (m.recentTools?.length ?? 0) - 1)), held: !lead && (m.criteria?.held?.length ?? 0) > 0, files: true, fileRows: 2, lane: !!m.lane, tokens: false, talk: Math.min(3, talk.length), talkLines: 2 };
  const calls = memberCalls10m(m, now);
  const last = m.lastTool;
  const nowText = last ? `${toolLabel(last.name)}${last.summary ? ` · ${last.summary}` : ""}` : m.spawned ? "No tool calls yet" : "Not spawned yet";
  const held = m.criteria?.held ?? [];
  const tickedN = ticked ? held.filter((id) => ticked.has(id)).length : m.criteria?.closed ?? 0;
  const avatar = s.micro ? 24 : s.compact ? 30 : 42;
  // A narrow card gives its name the header's width: the role moves under the name, the state pill becomes a dot, and a
  // long name wraps to a second line instead of being cut to its first letter.
  const narrow = !!box && box.w < 280 && !s.micro;
  // Compact and narrow cards wrap a long name onto a second line, between its words; a wide card has the room for one.
  // A short compact card keeps its name to one line (cut with an ellipsis, whole in the card's title), so the model and
  // the current tool below it stay whole.
  // A card with no box stands in the narrow column (a phone) and takes its natural height, so its name always wraps to a
  // second line and its role sits under it, keeping titles readable (Pulse ISA F67, wave 7).
  const free = !box;
  const wrapName = free || ((narrow || s.compact) && !(s.compact && !!box && box.h < 92));

  return (
    <article
      data-stage-agent={m.name}
      data-state={m.state}
      data-tier={s.compact ? "compact" : "full"}
      className="glass rounded-lg overflow-hidden min-w-0 flex flex-col"
      title={`${name} · ${modelLabel(m.model)} · ${stateLabel(m.state)} · ${nowText}`}
      style={{
        ...(box ? { position: "absolute", left: box.x, top: box.y, width: box.w, height: box.h } : {}),
        border: stalled ? "1px dashed var(--flare)" : `1px solid ${alpha(c, working ? 0.55 : 0.22)}`,
        background: `linear-gradient(165deg, ${alpha(c, working ? 0.2 : 0.09)} 0%, transparent 46%), var(--surface-2)`,
        boxShadow: working ? `0 0 0 1px ${alpha(c, 0.2)}, 0 0 34px ${alpha(c, 0.22)}, inset 0 1px 0 ${alpha(c, 0.35)}` : "inset 0 1px 0 var(--glass-edge), var(--glass-shadow)",
        opacity: m.state === "done" ? 0.82 : m.state === "not-started" ? 0.7 : 1,
      }}
    >
      <div aria-hidden className={working ? "uv-live" : undefined} style={{ height: working ? RAIL : 1, flex: "none", background: working ? `linear-gradient(90deg, transparent, ${c}, transparent)` : alpha(c, 0.5) }} />
      <header className={`flex items-center min-w-0 ${s.micro ? "gap-2 px-2.5 pt-1.5" : s.compact ? "gap-3 px-3 pt-2" : "gap-3 px-3.5 pt-3"}`}>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2 min-w-0">
            <span data-name title={name} className={`min-w-0 font-bold text-halo leading-tight ${wrapName ? "line-clamp-2 [overflow-wrap:normal] [word-break:normal]" : "truncate"}`} style={{ fontSize: s.compact ? 14 : lead ? 18 : 16 }}>
              {wrapName ? <NameText name={name} /> : name}
            </span>
            {tag && !s.compact && !narrow && !free && (
              <span className="min-w-0 shrink-[3] truncate text-[12px] font-semibold text-ash whitespace-nowrap" title={tag}>
                {tag}
              </span>
            )}
          </span>
          {tag && !s.compact && (narrow || free) && (
            <span className="block mt-0.5 truncate text-[12px] font-semibold text-ash" title={tag}>
              {tag}
            </span>
          )}
          {s.compact && (
            <span className="flex items-center gap-1.5 min-w-0 mt-0.5 font-mono text-[12px] text-ash">
              <VendorMark model={m.model} size={14} />
              <span data-model={m.model ? "" : "unknown"} className="shrink-0 whitespace-nowrap">{m.model ? modelLabel(m.model) : "model not reported yet"}</span>
              <span className="min-w-0 truncate" title={`${modelLabel(m.model)} · ${fmtTokens(m.tokens?.total ?? 0)} tokens`}>{`· ${fmtTokens(m.tokens?.total ?? 0)}`}</span>
            </span>
          )}
        </span>
        {/* The avatar comes after the name in the page and is moved ahead of it by `order`, so the card's text opens on the agent's name. */}
        <span aria-hidden className="relative shrink-0 grid place-items-center rounded-full order-first" style={{ width: avatar, height: avatar, border: `1.5px solid ${alpha(c, 0.8)}`, color: c, fontWeight: 300, fontSize: s.compact ? 15 : 20, background: alpha(c, 0.1), boxShadow: working ? `0 0 14px ${alpha(c, 0.45)}` : "none" }}>
          {name.charAt(0)}
          {working && <span className="uv-ring absolute inset-[-4px] rounded-full" style={{ border: `1.5px solid ${alpha(c, 0.6)}` }} />}
        </span>
        {s.micro || narrow ? <MicroState state={m.state} color={c} /> : <StatePill state={m.state} color={c} />}
      </header>

      {s.lane && <p className="mx-3.5 mt-1 text-[12.5px] font-semibold text-pewter truncate" title={m.lane}>{m.lane}</p>}

      {/* Two columns give the model its own width, so its name and version are never cut; the other figures take the rest. */}
      {!s.compact && (
        <dl className="grid gap-x-3 gap-y-1.5 mx-3.5 mt-2.5 pt-2 border-t border-line-1" style={{ gridTemplateColumns: s.statsCols === 2 ? "max-content minmax(0, 1fr)" : "max-content repeat(3, minmax(0, 1fr))" }}>
          <Stat label="Model" title={modelLabel(m.model)}>
            <VendorMark model={m.model} size={16} />
            <span data-model={m.model ? "" : "unknown"} className="whitespace-nowrap">{m.model ? modelLabel(m.model) : "not reported yet"}</span>
          </Stat>
          <Stat label="Tokens" title={`${fmtTokens(m.tokens?.total ?? 0)}: ${(m.tokens?.total ?? 0).toLocaleString()} tokens billed fresh`}>
            <span className="truncate">{fmtTokens(m.tokens?.total ?? 0)}</span>
          </Stat>
          <Stat label="Tools" title={`${m.tools} tool calls`}>
            <span className="truncate">{m.tools}</span>
          </Stat>
          <Stat label="Messages" title={`${traffic.sent}↑ ${traffic.received}↓: ${traffic.sent} sent, ${traffic.received} received`}>
            <span className="truncate">{`${traffic.sent}↑ ${traffic.received}↓`}</span>
          </Stat>
        </dl>
      )}

      {s.gauges && (
        <div className="mx-3.5 mt-2.5 grid grid-cols-2 gap-3" data-gauges>
          <div className="min-w-0">
            <div className="flex justify-between text-[12px] font-semibold text-pewter leading-tight">
              <span>Token share</span>
              <span className="font-mono" style={{ color: c }}>{`${Math.round(share * 100)}%`}</span>
            </div>
            <div className="mt-1 h-[7px] rounded-full overflow-hidden" style={{ background: alpha(c, 0.14) }}>
              <div style={{ width: `${Math.max(2, share * 100)}%`, height: "100%", background: `linear-gradient(90deg, ${alpha(c, 0.55)}, ${c})`, boxShadow: `0 0 8px ${alpha(c, 0.6)}` }} />
            </div>
          </div>
          <div className="min-w-0">
            <div className="flex justify-between text-[12px] font-semibold text-pewter leading-tight">
              <span>Calls · 10 min</span>
              <span className="font-mono" style={{ color: calls.count ? c : "var(--pewter)" }}>{`${calls.count}${calls.floor ? "+" : ""}`}</span>
            </div>
            <div className="mt-0.5"><CallGauge m={m} now={now} color={c} height={16} /></div>
          </div>
        </div>
      )}

      <div className={`${s.micro ? "mx-2.5 mt-1" : s.compact ? "mx-3.5 mt-1.5" : "mx-3.5 mt-2.5 pt-2 border-t border-line-1"} min-w-0`}>
        {!s.compact && (
          <div className="flex items-baseline justify-between gap-2 text-[12px] font-semibold text-pewter leading-tight">
            <span>{working ? "Current tool" : "Last tool"}</span>
            {last && <span className="font-mono">{fmtAgo(last.at, now)}</span>}
          </div>
        )}
        <div data-tool className="min-w-0 truncate leading-snug" title={nowText} style={{ fontSize: s.compact ? 12.5 : 14 }}>
          {last ? (
            <>
              <span className="font-bold" style={{ color: working ? c : "var(--halo)" }}>{toolLabel(last.name)}</span>
              {last.summary && <span className="font-mono text-ash" style={{ fontSize: 12 }}>{` · ${last.summary}`}</span>}
            </>
          ) : (
            <span className="text-pewter font-semibold">{nowText}</span>
          )}
        </div>
        {s.compact && <div className="mt-1"><CallGauge m={m} now={now} color={c} height={s.micro ? 9 : 12} /></div>}
      </div>

      {s.trail > 0 && (
        <ol className="mx-3.5 mt-1.5 pl-2 border-l space-y-0" style={{ borderColor: alpha(c, 0.35) }} aria-label="Earlier tools">
          {(m.recentTools ?? []).slice(1, 1 + s.trail).map((t, i) => (
            <li key={`${t.at}-${i}`} data-trail-tool={t.name} className="flex items-baseline gap-2 min-w-0 text-[12px]" style={{ lineHeight: `${TRAIL_ROW}px`, opacity: 1 - i * 0.12 }}>
              <span className="font-semibold text-halo whitespace-nowrap shrink-0">{toolLabel(t.name)}</span>
              <span className="font-mono text-ash truncate min-w-0 flex-1" title={t.summary}>{t.summary}</span>
              <span className="font-mono text-pewter whitespace-nowrap shrink-0">{fmtAgo(t.at, now)}</span>
            </li>
          ))}
        </ol>
      )}

      {s.held && (
        <div className="mx-3.5 mt-2 pt-1.5 border-t border-line-1 min-w-0" data-held={held.join(",")}>
          <div className="flex justify-between text-[12px] font-semibold text-pewter leading-tight">
            <span>{track === "native" ? "Briefed on" : "Holds"}</span>
            <span className="font-mono" style={{ color: tickedN === held.length ? "var(--ok)" : "var(--ash)" }}>{`${tickedN}/${held.length}`}</span>
          </div>
          <div className="mt-1 flex gap-1 min-w-0" title={held.join(", ")}>
            {held.slice(0, 12).map((id) => {
              const on = ticked ? ticked.has(id) : false;
              return <span key={id} aria-hidden className="h-[8px] flex-1 rounded-sm" style={{ maxWidth: 28, background: on ? c : alpha(c, 0.15), border: `1px solid ${alpha(c, 0.5)}` }} />;
            })}
          </div>
        </div>
      )}

      {s.files && (
        <div className="mx-3.5 mt-2 pt-1.5 border-t border-line-1 min-w-0">
          <div className="flex justify-between text-[12px] font-semibold text-pewter leading-tight">
            <span className="whitespace-nowrap">{`Files touched · ${m.files.length}`}</span>
            <span className="font-mono whitespace-nowrap">{m.lastActive ? `active ${fmtAgo(m.lastActive, now)}` : "not active"}</span>
          </div>
          <div className="mt-1 flex flex-wrap gap-x-3 min-w-0 overflow-hidden" style={{ maxHeight: s.fileRows * FILE_ROW, lineHeight: `${FILE_ROW}px` }} title={m.files.map(basename).join(" ") || "No files edited"}>
            {m.files.length === 0 ? (
              <span className="text-[12.5px] font-semibold text-pewter">No files edited yet</span>
            ) : (
              // A space between chips keeps the names apart in the text, as in the tooltip; the flex gap lays them out.
              m.files.slice(0, s.fileRows * 4).flatMap((f, i) => [i > 0 ? " " : null,
                <span key={f} className="inline-flex items-center gap-1.5 min-w-0 max-w-full font-mono text-[12.5px] text-bone">
                  <span aria-hidden className="shrink-0 rounded-full" style={{ width: 5, height: 5, background: c }} />
                  <span className="truncate">{basename(f)}</span>
                </span>
              ])
            )}
          </div>
        </div>
      )}
      {s.tokens && <TokenSplit m={m} color={c} />}

      {s.talk > 0 && (
        <div className="mx-3.5 mt-2 pt-1.5 border-t border-line-1 min-w-0" data-talk={s.talk}>
          <div className="flex justify-between text-[12px] font-semibold text-pewter leading-tight">
            <span className="whitespace-nowrap">{track === "native" ? "Briefs and hand-backs" : "Messages"}</span>
            <span className="font-mono whitespace-nowrap">{`${traffic.sent}↑ ${traffic.received}↓`}</span>
          </div>
          <ol className="mt-1">
            {talk.slice(0, s.talk).map((msg) => {
              const out = msg.from === m.name;
              const other = nameLabel(out ? msg.to : msg.from, track);
              // One line reads best as the summary; with room for more, the message's own words.
              const text = (s.talkLines > 1 ? msg.text || msg.summary || "" : msg.summary || msg.text).replace(/\s+/g, " ");
              const line = `${out ? "to" : "from"} ${other} · ${text}`;
              return (
                <li key={msg.id} className="flex items-baseline gap-2 min-w-0 text-[12px]" style={{ lineHeight: `${s.talkLines > 1 ? TALK_LINE : TALK_ROW}px`, marginBottom: s.talkLines > 1 ? 3 : 0 }}>
                  <span aria-hidden className="shrink-0 font-bold" style={{ color: out ? c : "var(--ash)" }}>{out ? "↗" : "↙"}</span>
                  <span
                    className={`min-w-0 flex-1 text-bone ${s.talkLines > 1 ? "overflow-hidden [overflow-wrap:anywhere]" : "truncate"}`}
                    title={line}
                    style={s.talkLines > 1 ? { display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: s.talkLines } : undefined}
                  >
                    {line}
                  </span>
                  <span className="shrink-0 font-mono text-pewter whitespace-nowrap">{fmtAgo(msg.at, now)}</span>
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </article>
  );
}

/** Where an agent's tokens went: input, output and cache writes (billed fresh), and cache reads, as one split bar. */
function TokenSplit({ m, color }: { m: MemberWire; color: string }) {
  const t = m.tokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  const parts = [
    { k: "in", v: t.input, a: 1 },
    { k: "out", v: t.output, a: 0.75 },
    { k: "cache write", v: t.cacheWrite, a: 0.5 },
    { k: "cache read", v: t.cacheRead, a: 0.2 },
  ];
  const sum = Math.max(1, parts.reduce((s, p) => s + p.v, 0));
  return (
    <div className="mx-3.5 mt-2 pt-1.5 border-t border-line-1 min-w-0" data-token-split>
      <div className="flex h-[8px] rounded-full overflow-hidden" style={{ background: alpha(color, 0.1) }}>
        {parts.map((p) => <span key={p.k} style={{ width: `${(p.v / sum) * 100}%`, background: alpha(color, p.a) }} />)}
      </div>
      <div className="mt-1 flex flex-wrap gap-x-3 font-mono text-[12px] text-pewter overflow-hidden" style={{ maxHeight: 20 }} title={parts.map((p) => `${p.k} ${fmtTokens(p.v)}`).join(" ")}>
        {parts.map((p, i) => (
          <Fragment key={p.k}>
            {i > 0 && " "}
            <span className="whitespace-nowrap">{`${p.k} ${fmtTokens(p.v)}`}</span>
          </Fragment>
        ))}
      </div>
    </div>
  );
}
