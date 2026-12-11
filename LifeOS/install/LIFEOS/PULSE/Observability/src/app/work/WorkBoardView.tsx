"use client";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { X, ExternalLink, Link2, Plus } from "lucide-react";
import { useApi, apiSend, ApiError } from "@/lib/api";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import { sampleOf, type SampleTag } from "@/lib/samples";
import { VendorMark } from "@/components/ui/VendorMark";
import { vendorOf } from "@/lib/vendor";
import { PRIORITY_WORD, priorityRank } from "./workStats";
import { boardSetupLine } from "./boardSetup";
import { PRIORITY_ACCENT, statusAccent, tint } from "./workPalette";

// The dispatchable board (Work ISA F5), drawn per Pulse ISA F42: each column in its status colour, its cards edged
// in it, and an empty column folded to a slim rail that still takes a drop (ISC-801), as Kanban does (ISC-788). Columns, cards and history are derived server-side by the core Work library's
// board module; this view only renders them. Every move goes through POST /api/work/move, which calls the library's
// moveCard. This file never talks to GitHub.

interface CardView {
  number: number; title: string; url: string; status: string | null; column: string;
  agent: string | null; children: string | null; childrenDone: boolean; blockReason: string | null;
  age: string; dispatchable: boolean; session: string | null; parent: number | null; labels: string[];
}
interface BoardData {
  setup_required?: boolean; reason?: string; repo?: string;
  columns?: { key: string; label: string; cards: CardView[] }[];
  total?: number; shown?: number; showAll?: boolean;
  /** The shipped sample's tag while no work repo was ever bound (Pulse ISA F67). */
  sample?: SampleTag;
}
interface Run { agent: string; session: string; start: string; duration: string; outcome: string }
interface CardDetail { number: number; title: string; url: string; status: string | null; body: string; history: Run[] }

/** The status a card gets when dropped on (or menu-moved to) a column. Blocked needs a kind and a reason, so the route refuses it. */
const TARGET: Record<string, string> = { triage: "needs-triage", queued: "queued", ready: "ready", running: "in-progress", review: "in-review", blocked: "blocked", done: "done" };
/** A column's accent: its status colour, shared with State of work and the Backlog (workPalette). */
export const columnAccent = (key: string) => statusAccent(key);
/** How wide an empty column's rail is drawn from md up (ISC-801, as Kanban's ISC-788). */
export const RAIL_PX = 44;
/** The grid track of each column: a rail for an empty one, a share of the width for one with cards. */
export function columnTemplate(cols: { key: string; cards: unknown[] }[], composing = false): string {
  return cols.map((c) => (c.cards.length > 0 || (composing && c.key === "triage") ? "minmax(150px,1fr)" : `${RAIL_PX}px`)).join(" ");
}

function Drawer({ n, onClose }: { n: number; onClose: () => void }) {
  const { data, error } = useApi<CardDetail>(`/api/work/card/${n}`, { retry: false });
  return (
    <div className="fixed inset-y-0 right-0 z-50 w-full sm:w-[460px] glass-raised border-y-0 border-r-0 overflow-y-auto p-5" role="dialog" aria-label={`Card ${n}`}>
      <div className="flex items-start gap-2 mb-3">
        <div className="flex-1 min-w-0">
          <div className="font-mono text-[12.5px] text-pewter">#{n}</div>
          <div className="text-[17px] font-bold text-halo leading-snug" data-sensitive>{data?.title ?? (error ? "Could not load card" : "Loading…")}</div>
        </div>
        <button onClick={onClose} aria-label="Close" className="p-1 text-pewter hover:text-halo"><X className="w-4 h-4" /></button>
      </div>
      {data && (
        <>
          <a href={data.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-ash hover:text-halo mb-4"><ExternalLink className="w-3.5 h-3.5" /> Open on GitHub</a>
          <h3 className="text-[15px] font-bold text-halo mb-2 pt-3 border-t border-line-1">Run history</h3>
          {data.history.length === 0 ? (
            <p className="text-[14px] text-pewter mb-4">No runs recorded for this card.</p>
          ) : (
            <table className="w-full text-[13px] mb-4">
              <thead><tr className="text-pewter text-left text-[12.5px]"><th className="pr-2 pb-1 font-semibold">Agent</th><th className="pr-2 pb-1 font-semibold">Session</th><th className="pr-2 pb-1 font-semibold">Start</th><th className="pr-2 pb-1 font-semibold">Took</th><th className="pb-1 font-semibold">Outcome</th></tr></thead>
              <tbody>
                {data.history.map((r, i) => (
                  <tr key={i} className="border-t border-line-1 align-top">
                    <td className="pr-2 py-1 font-semibold text-bone">{r.agent || "—"}</td>
                    <td className="pr-2 py-1 font-mono text-[12.5px]">{r.session ? <a href={`/agents?session=${encodeURIComponent(r.session)}`} className="text-halo underline decoration-[color:var(--line-2)] underline-offset-2 hover:decoration-[color:var(--halo)]">{r.session.slice(0, 8)}</a> : "—"}</td>
                    <td className="pr-2 py-1 font-mono text-[12.5px] text-ash">{new Date(r.start).toLocaleString()}</td>
                    <td className="pr-2 py-1 font-mono text-[12.5px] text-ash">{r.duration}</td>
                    <td className="py-1 text-bone">{r.outcome}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <h3 className="text-[15px] font-bold text-halo mb-2 pt-3 border-t border-line-1">Body</h3>
          <pre className="whitespace-pre-wrap break-words font-mono text-[12.5px] leading-relaxed text-ash" data-sensitive>{data.body || "(empty)"}</pre>
        </>
      )}
    </div>
  );
}

function BoardCard({ c, columns, onMove, onOpen, busy, accent, readOnly = false }: { c: CardView; columns: { key: string; label: string }[]; onMove: (n: number, col: string) => void; onOpen: (n: number) => void; busy: boolean; accent: string; readOnly?: boolean }) {
  const rank = priorityRank(c.labels);
  const prio = rank < 4 ? `P${rank}` : null;
  const prioColor = prio ? PRIORITY_ACCENT[prio.toLowerCase()]! : "var(--pewter)";
  const kids = c.children?.match(/(\d+)\s*\/\s*(\d+)/);
  const kidFrac = kids && Number(kids[2]) > 0 ? Number(kids[1]) / Number(kids[2]) : null;
  const maker = c.agent ? vendorOf(c.agent) : "unknown";
  return (
    <div
      draggable
      onDragStart={(e) => { e.dataTransfer.setData("text/plain", String(c.number)); e.dataTransfer.effectAllowed = "move"; }}
      onClick={() => onOpen(c.number)}
      className={`relative rounded-md pl-3 pr-2 py-2 cursor-pointer transition-[filter] hover:brightness-110 ${busy ? "opacity-50" : ""}`}
      style={{ background: `linear-gradient(135deg, ${tint(accent, 11)}, ${tint(accent, 2)} 75%)`, boxShadow: `inset 0 0 0 1px ${tint(accent, 22)}` }}
      data-card={c.number}
    >
      <span aria-hidden data-card-edge className="absolute left-0 top-0 bottom-0 w-[3px] rounded-l-md" style={{ backgroundColor: accent }} />
      {/* The header wraps: a narrow column moves the progress and age to a second line rather than past the card's edge. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[12px] text-pewter mb-1 min-w-0">
        <span>#{c.number}</span>
        {prio && (
          <span data-card-priority={prio} className="rounded-sm px-1 font-semibold leading-[16px] whitespace-nowrap" style={{ color: prioColor, backgroundColor: tint(prioColor, 16) }} title={`Priority ${prio}: ${PRIORITY_WORD[prio]}`}>{prio} · {PRIORITY_WORD[prio]}</span>
        )}
        {c.children && (
          <span className={`inline-flex items-center gap-1 whitespace-nowrap ${c.childrenDone ? "text-ok" : "text-ash"}`} title="Children done / total">
            {kidFrac !== null && (
              <span aria-hidden className="w-6 h-[4px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
                <span className="block h-full" style={{ width: `${kidFrac * 100}%`, background: c.childrenDone ? "var(--ok)" : accent }} />
              </span>
            )}
            {c.children}
          </span>
        )}
        <span className="ml-auto whitespace-nowrap">{c.age}</span>
      </div>
      <div className="text-[14px] font-semibold leading-snug text-bone mb-1" data-sensitive>{c.title}</div>
      {c.blockReason && <div className="text-[13px] mb-1 text-flare">Blocked: {c.blockReason}</div>}
      {(c.agent || c.session) && (
        <div className="flex items-center justify-between gap-2 font-mono text-[12px] text-pewter min-w-0">
          <span className="inline-flex items-center gap-1.5 text-ash min-w-0">
            {c.agent && maker !== "unknown" && <VendorMark vendor={maker} size={14} className="text-ash" />}
            {c.agent && <span className="truncate" title={`@${c.agent}`}>@{c.agent}</span>}
          </span>
          {c.session && (
            <a href={`/agents?session=${encodeURIComponent(c.session)}`} onClick={(e) => e.stopPropagation()} className="inline-flex items-center gap-1 text-hand hover:underline shrink-0" title="Open the live session">
              <Link2 className="w-3 h-3" /> live
            </a>
          )}
        </div>
      )}
      {/* Phone: a move menu instead of drag (touch has no HTML5 drag). A sample card moves nowhere, so it has none. */}
      {!readOnly && <select
        aria-label={`Move card ${c.number}`}
        className="md:hidden mt-1.5 bg-transparent border-0 border-b border-line-2 rounded-none pl-0 pr-1 py-1 text-[13px] font-semibold text-ash focus:text-halo focus:border-[color:var(--halo)] outline-none [&>option]:bg-[color:var(--navy)]"
        value={c.column}
        onClick={(e) => e.stopPropagation()}
        onChange={(e) => onMove(c.number, e.target.value)}
      >
        {columns.map((col) => <option key={col.key} value={col.key}>{col.label}</option>)}
      </select>}
    </div>
  );
}

/** Drop a rough task on the board (ISC-94): it lands in Triage through the Work tool and is not handed to an agent. */
/** What keeps an empty Triage open as a full column: the rail's "+" was pressed, or the box holds a draft. */
export interface Composer { asked: boolean; draft: boolean }
export const COMPOSER_IDLE: Composer = { asked: false, draft: false };
/** One move of the New card box. Leaving it empty folds Triage back to a rail; a draft keeps it open so it stays on screen. */
export function composer(s: Composer, e: "ask" | "typed" | "cleared" | "left" | "created"): Composer {
  if (e === "created") return COMPOSER_IDLE;
  if (e === "ask") return { ...s, asked: true };
  if (e === "typed") return s.draft ? s : { ...s, draft: true };
  if (e === "cleared") return s.draft ? { ...s, draft: false } : s;
  return s.draft || !s.asked ? s : { ...s, asked: false };
}
export const triageOpen = (s: Composer): boolean => s.asked || s.draft;

function NewCard({ onCreated, autoFocus = false, onDraft, onIdle }: { onCreated: () => void; autoFocus?: boolean; onDraft?: (has: boolean) => void; onIdle?: () => void }) {
  const [title, setTitle] = useState("");
  const box = useRef<HTMLInputElement>(null);
  const has = title.trim() !== "";
  useEffect(() => { onDraft?.(has); }, [has]); // eslint-disable-line react-hooks/exhaustive-deps
  // The box stays mounted when Triage opens from its rail, so the focus is given here, not by the mount.
  useEffect(() => { if (autoFocus) box.current?.focus(); }, [autoFocus]);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [added, setAdded] = useState<number | null>(null);
  const submit = async () => {
    const t = title.trim();
    if (!t || saving) return;
    setSaving(true); setErr(null);
    try {
      const r = await apiSend("/api/work/create", "POST", { title: t }) as { number?: number };
      setTitle(""); setAdded(typeof r?.number === "number" ? r.number : null); onCreated();
    }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setSaving(false); }
  };
  return (
    <form className="mb-2" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <input
        aria-label="New card"
        ref={box}
        autoFocus={autoFocus}
        onBlur={() => { if (!has && !saving) onIdle?.(); }}
        className="w-full bg-transparent border-0 border-b border-line-2 focus:border-[color:var(--hand)] focus:outline-none px-1 py-1.5 text-[13.5px] text-bone placeholder:text-pewter"
        placeholder={saving ? "Adding…" : "+ New card (rough task)"}
        value={title}
        disabled={saving}
        onChange={(e) => setTitle(e.target.value)}
      />
      {added !== null && !err && <div className="mt-1 font-mono text-[12px] text-ok">Added #{added} to Triage</div>}
      {err && <div className="mt-1 text-[12px] text-flare">{err}</div>}
    </form>
  );
}

export interface BoardColumn { key: string; label: string; cards: CardView[] }

/** An empty column folded to a rail: its accent, a 0 and its name standing on end; it takes a drop like any column. */
function ColumnRail({ col, accent, onCompose }: { col: BoardColumn; accent: string; onCompose?: () => void }) {
  return (
    <div className="flex md:flex-col items-center gap-2 px-2 py-1.5 md:px-0 md:py-2 md:h-full min-h-[64px] rounded-t-sm" style={{ background: `linear-gradient(180deg, ${tint(accent, 12)}, transparent 70%)` }}>
      <span aria-hidden className="w-[7px] h-[7px] rounded-full shrink-0" style={{ background: accent }} />
      <span data-column-count={0} className="text-[12px] font-mono font-semibold shrink-0" style={{ color: accent }}>0</span>
      <span className="text-[13px] font-semibold text-ash whitespace-nowrap md:[writing-mode:vertical-rl]">{col.label}</span>
      {onCompose && (
        <button type="button" onClick={onCompose} aria-label="New card in Triage" title="New card in Triage" data-compose
          className="md:mt-1 inline-flex items-center justify-center w-7 h-7 rounded-full text-hand shrink-0 hover:brightness-125"
          style={{ background: tint("var(--hand)", 14), boxShadow: `inset 0 0 0 1px ${tint("var(--hand)", 40)}` }}>
          <Plus className="w-4 h-4" />
        </button>
      )}
    </div>
  );
}

/** The columns themselves, hook-free but for the drop highlight and the Triage composer, so the tests render them as they are. */
export function BoardColumns({ cols, showAll, busy, onMove, onOpen, onBacklog, onCreated, readOnly = false }: {
  cols: BoardColumn[];
  showAll: boolean;
  busy: number | null;
  onMove: (n: number, col: string) => void;
  onOpen: (n: number) => void;
  onBacklog?: () => void;
  onCreated: () => void;
  /** A sample board (Pulse ISA F67): drawn in full, with no New card box, since nothing on it is the reader's to change. */
  readOnly?: boolean;
}) {
  const [over, setOver] = useState<string | null>(null);
  const [compose, setCompose] = useState<Composer>(COMPOSER_IDLE);
  const composing = triageOpen(compose);
  const template = columnTemplate(cols, composing);
  // Both branches below keep the New card box at the same child slot, so a fold or an unfold never drops what was typed.
  const boxMoves = {
    onDraft: (has: boolean) => setCompose((s) => composer(s, has ? "typed" : "cleared")),
    onIdle: () => setCompose((s) => composer(s, "left")),
  };
  // A card that was added closes the composer: the box is disabled while it saves, so no later blur would.
  const created = () => { setCompose((s) => composer(s, "created")); onCreated(); };
  const emptyOthers = cols.filter((c) => c.cards.length === 0 && c.key !== "triage");
  return (
    <>
      {/* Phone: empty columns fold into one line so the cards are on screen; phone moves use the card menu, not drops. */}
      {emptyOthers.length > 0 && (
        <div className="md:hidden mb-2 flex flex-wrap gap-x-3 gap-y-1 text-[12px] font-mono text-pewter" data-empty-columns>
          {emptyOthers.map((c) => (
            <span key={c.key} className="inline-flex items-center gap-1.5 whitespace-nowrap">
              <span aria-hidden className="w-[6px] h-[6px] rounded-full" style={{ background: columnAccent(c.key) }} />
              {c.label} 0
            </span>
          ))}
        </div>
      )}
      {/* Phone: the columns stack full width; from md they share the row, an empty one a slim rail. */}
      <div
        className="grid grid-cols-1 gap-y-4 md:gap-x-2.5 md:[grid-template-columns:var(--board-cols)] md:overflow-x-auto pb-3 items-stretch md:items-start"
        style={{ ["--board-cols" as string]: template } as CSSProperties}
        data-board
      >
        {cols.map((col) => {
          const accent = columnAccent(col.key);
          const empty = col.cards.length === 0;
          const rail = empty && !(composing && col.key === "triage");
          const ranked = showAll ? [...col.cards].sort((a, b) => priorityRank(a.labels) - priorityRank(b.labels)) : col.cards;
          const visible = showAll ? ranked.slice(0, COLUMN_CAP) : ranked;
          const hidden = col.cards.length - visible.length;
          return (
            <div
              key={col.key}
              data-column={col.key}
              data-accent={accent}
              onDragOver={(e) => { e.preventDefault(); setOver(col.key); }}
              onDragLeave={() => setOver((o) => (o === col.key ? null : o))}
              onDrop={(e) => { e.preventDefault(); setOver(null); const n = Number(e.dataTransfer.getData("text/plain")); if (n) onMove(n, col.key); }}
              data-rail={rail ? "" : undefined}
              title={rail ? `${col.label}: no cards` : undefined}
              className={`min-w-0 border-t-2 rounded-t-sm transition-colors ${rail && col.key !== "triage" ? "hidden md:block" : ""} ${rail ? "md:min-h-[120px]" : ""}`}
              style={{ borderTopColor: rail ? tint(accent, 70) : accent, background: over === col.key ? tint(accent, 10) : undefined }}
            >
              {rail ? (
                <>
                  <ColumnRail col={col} accent={accent} onCompose={col.key === "triage" && !readOnly ? () => setCompose((s) => composer(s, "ask")) : undefined} />
                  {col.key === "triage" && !readOnly && <div className="md:hidden px-1 pb-1"><NewCard onCreated={created} {...boxMoves} /></div>}
                </>
              ) : (
                <>
                  <div data-column-head className="flex items-center gap-2 mb-2 px-2 py-2 min-w-0" style={{ background: `linear-gradient(180deg, ${tint(accent, 14)}, transparent)` }}>
                    <span aria-hidden className="w-[7px] h-[7px] rounded-full shrink-0" style={{ background: accent }} />
                    <span className="text-[14px] font-bold text-halo whitespace-nowrap">{col.label}</span>
                    <span data-column-count={col.cards.length} className="ml-auto text-[12px] font-mono font-semibold rounded-full px-1.5 min-w-[22px] text-center shrink-0" style={{ color: accent, backgroundColor: tint(accent, 16) }}>
                      {col.cards.length}
                    </span>
                  </div>
                  {col.key === "triage" && !readOnly && <div className="px-1"><NewCard onCreated={created} autoFocus={compose.asked && empty} {...boxMoves} /></div>}
                  <div className="space-y-2 px-0.5">
                    {visible.map((c) => <BoardCard key={c.number} c={c} columns={cols} onMove={onMove} onOpen={onOpen} busy={busy === c.number} accent={accent} readOnly={readOnly} />)}
                  </div>
                  {hidden > 0 && (
                    <button type="button" onClick={onBacklog} className="w-full text-left text-[12.5px] font-semibold px-1 py-1.5 text-ash hover:text-halo">+{hidden} more in Backlog</button>
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

/** With every open issue shown, a column lists at most this many cards (P0 first); the rest are in Backlog (Pulse ISA ISC-556). */
const COLUMN_CAP = 12;

export default function WorkBoardView({ onBacklog }: { onBacklog?: () => void } = {}) {
  const [showAll, setShowAll] = useState(false);
  const { data, error, refetch } = useApi<BoardData>(`/api/work/board${showAll ? "?all=1" : ""}`, { refetchInterval: 30_000, retry: false });
  const [open, setOpen] = useState<number | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  // A move shows at once; the board read that follows confirms it or puts the card back.
  const [pending, setPending] = useState<Record<number, string>>({});

  useEffect(() => {
    const n = Number(new URLSearchParams(window.location.search).get("card"));
    if (Number.isInteger(n) && n > 0) setOpen(n);
  }, []);

  const move = async (n: number, col: string) => {
    const to = TARGET[col];
    if (!to) return;
    setMsg(null);
    setBusy(n);
    setPending((p) => ({ ...p, [n]: col }));
    try {
      await apiSend("/api/work/move", "POST", { card: n, to });
      await refetch();
      setPending((p) => { const q = { ...p }; delete q[n]; return q; });
    } catch (e) {
      let text = e instanceof Error ? e.message : String(e);
      if (e instanceof ApiError) { try { text = JSON.parse(e.body).error ?? text; } catch { /* keep text */ } }
      setMsg(text);
      setPending((p) => { const q = { ...p }; delete q[n]; return q; });
      await refetch();
    } finally {
      setBusy(null);
    }
  };

  if (error) return <p className="text-[14px] text-flare">Failed to load /api/work/board: {String(error)}</p>;
  if (!data) return <div className="text-[14px] text-pewter">Loading board…</div>;
  const setup = boardSetupLine(data);
  if (setup || !data.columns) {
    if (!setup) return null;
    return setup.quiet
      ? <p className="text-[14px] text-pewter">{setup.text}</p>
      : <p className="text-[14px] text-ash"><span className="text-halo font-semibold mr-2">Setup</span>{setup.text}</p>;
  }
  // No work repo was ever bound: the shipped sample board draws under its mark, and no card moves, opens or is added.
  const sample = sampleOf(data);
  const moved = Object.keys(pending).length;
  const cols = !moved ? data.columns : (() => {
    const all = data.columns.flatMap((c) => c.cards.map((card) => ({ card, from: c.key })));
    return data.columns.map((c) => ({ ...c, cards: all.filter((x) => (pending[x.card.number] ?? x.from) === c.key).map((x) => ({ ...x.card, column: c.key })) }));
  })();

  return (
    <div {...sampledScope(sample)}>
      <div className="flex items-center gap-x-4 gap-y-1 mb-4 flex-wrap text-[13px] text-pewter">
        <label className="inline-flex items-center gap-2 cursor-pointer font-semibold text-ash hover:text-halo">
          <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} className="accent-[color:var(--halo)]" />
          All open issues (top 12 per column)
        </label>
        <span className="font-mono text-[12px]">{data.shown} of {data.total} cards{showAll ? "" : " · board cards and their parents"}</span>
        {msg && <span className="text-warn">{msg}</span>}
        {/* The page header holds the one action that connects the reader's work; the board carries the compact mark. */}
        {sample && <SampleMark sample={sample} compact className="ml-auto" />}
      </div>
      <BoardColumns
        cols={cols}
        showAll={showAll}
        busy={busy}
        onMove={sample ? () => {} : (n, col) => void move(n, col)}
        onOpen={sample ? () => {} : setOpen}
        onBacklog={onBacklog}
        onCreated={() => void refetch()}
        readOnly={!!sample}
      />
      {open !== null && !sample && <Drawer n={open} onClose={() => setOpen(null)} />}
    </div>
  );
}
