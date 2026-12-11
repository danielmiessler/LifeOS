"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { alpha, fmtAgo, fmtClock, isNative, nameLabel, segmentText, type MessageWire, type TeamViewWire } from "./model";

/** A message taller than this folds behind "Show the whole message"; the full text stays in the page either way. */
const FOLD_PX = 260;
/** A brief (a whole task handed to an agent) folds to a few lines: the thread is for following, the brief is one click away. */
const BRIEF_FOLD_PX = 110;
/**
 * The thread draws at most this many messages, the newest, until the reader asks for all; a thread at or under it
 * draws every message. The same at every width (ISC-602): on a phone the list scrolls in its own box instead of
 * being cut shorter, so the page stays short and the count never changes with the window.
 */
export const THREAD_LIMIT = 100;

/** The messages a thread draws: every one at or under `THREAD_LIMIT`, else the newest `THREAD_LIMIT` until asked for all. */
export function visibleMessages<T>(shown: T[], showAll: boolean): T[] {
  return showAll || shown.length <= THREAD_LIMIT ? shown : shown.slice(-THREAD_LIMIT);
}

/** What a line on a regular session's thread is. */
function kindLabel(m: MessageWire): string {
  return m.kind === "brief" ? "Brief" : m.kind === "handback" ? "Hand-back" : "Message";
}

/**
 * The team's conversation, room by room: every message with its full text, sender and recipient in their
 * colors, criteria ids and file names drawn as chips (Team ISA ISC-19, ISC-23).
 */
export function RoomThread({
  view,
  now,
  focus,
  onClearFocus,
}: {
  view: TeamViewWire;
  now: number;
  focus: string | null;
  onClearFocus: () => void;
}) {
  const [room, setRoom] = useState<string>("all");
  const [showAll, setShowAll] = useState(false);
  const listRef = useRef<HTMLOListElement>(null);
  // The box opens at its top, as its "oldest first" says, so no message header starts clipped. Once the reader
  // scrolls to the bottom, the newest message is followed as it arrives.
  const pinned = useRef(false);
  const color = (name: string) => view.run.roster.find((r) => r.name === name)?.color ?? "var(--ash)";

  const shown = useMemo(
    () =>
      view.messages.filter(
        (m) => (room === "all" || m.room === room) && (!focus || m.from === focus || m.to === focus),
      ),
    [view.messages, room, focus],
  );
  const drawn = visibleMessages(shown, showAll);
  const hiddenCount = shown.length - drawn.length;
  const native = isNative(view);

  // Follow the newest message while the reader sits at the bottom of the list; leave them alone anywhere else.
  useEffect(() => {
    const el = listRef.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [shown.length]);

  const rooms = [
    { id: "all", title: "All rooms", count: view.messages.length },
    ...view.rooms.map((r) => ({ id: r.id, title: r.title, count: r.messages })),
  ];

  return (
    <section aria-labelledby="team-thread-title" className="halo-section flex flex-col min-w-0">
      <header className="px-4 pt-4 pb-3 border-b border-line-1">
        <div className="flex items-baseline justify-between gap-3 flex-wrap">
          <h3 id="team-thread-title" className="team-section-title">{native ? "Thread" : "Room Threads"}</h3>
          {/* One count (ISC-610): how many are drawn, out of how many this filter holds, out of the thread. */}
          <span data-thread-count className="font-mono text-[12px] text-pewter">
            {hiddenCount > 0
              ? `Newest ${drawn.length} of ${shown.length}`
              : shown.length < view.messages.length
                ? `${shown.length} of ${view.messages.length}`
                : `${shown.length}`}{" "}
            {native ? "briefs, messages and hand-backs" : "messages"} · oldest first
          </span>
        </div>
        {/* A regular session has one room, the session itself, so it needs no room tabs. */}
        {!native && <div role="tablist" aria-label="Rooms" className="mt-3 flex flex-wrap gap-x-4 gap-y-1 border-b border-line-1">
          {rooms.map((r) => {
            const active = room === r.id;
            return (
              <button
                key={r.id}
                role="tab"
                aria-selected={active}
                type="button"
                onClick={() => setRoom(r.id)}
                // Halo TabBar: text tabs; the current room is chartreuse with a 2 px underline.
                className="-mb-px pb-1.5 pt-1 text-[13.5px] font-semibold transition-colors hover:text-halo"
                style={{
                  background: "transparent",
                  borderBottom: `2px solid ${active ? "var(--hand)" : "transparent"}`,
                  color: active ? "var(--hand)" : "var(--ash)",
                }}
              >
                {r.id !== "all" && <span className="font-mono text-[12px] text-pewter mr-1.5">{r.id}</span>}
                {r.title}
                <span className="font-mono text-[12px] text-pewter ml-1.5">{r.count}</span>
              </button>
            );
          })}
        </div>}
        {focus && (
          <div className="mt-2.5 flex items-center gap-2 text-[13px] text-ash">
            <span style={{ width: 8, height: 8, borderRadius: 99, background: color(focus) }} aria-hidden />
            Only messages to or from {nameLabel(focus, view.run.track)}
            <button type="button" onClick={onClearFocus} className="ml-1 underline decoration-dotted text-halo">Show everyone</button>
          </div>
        )}
      </header>

      <ol
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        className="flex-1 px-3 py-3 space-y-2.5 max-h-[70vh] overflow-y-auto lg:max-h-[880px]"
      >
        {(hiddenCount > 0 || (showAll && shown.length > THREAD_LIMIT)) && (
          // The count lives in the header; this row only offers the toggle.
          <li className="flex items-center justify-end gap-2 px-1 text-[13px] text-pewter">
            <button
              type="button"
              data-thread-toggle
              onClick={() => setShowAll((v) => !v)}
              className="rounded-md px-2.5 py-1 border border-line-2 text-halo"
            >
              {hiddenCount > 0 ? `Show all ${shown.length} messages` : `Show the newest ${THREAD_LIMIT}`}
            </button>
          </li>
        )}
        {shown.length === 0 ? (
          <li className="px-2 py-10 text-center text-pewter text-[14px]">
            {view.messages.length === 0
              ? native
                ? "No agent has been briefed yet. The first brief lands here the moment the session sends it."
                : "No one has sent a message yet. The first one lands here the moment it is sent."
              : native
                ? "Nothing to or from this agent yet."
                : "No messages in this room for this filter."}
          </li>
        ) : (
          drawn.map((m) => <MessageItem key={m.id} m={m} now={now} color={color} native={native} roomTitle={view.rooms.find((r) => r.id === m.room)?.title ?? m.room} />)
        )}
      </ol>
    </section>
  );
}

function MessageItem({ m, now, color, roomTitle, native }: { m: MessageWire; now: number; color: (n: string) => string; roomTitle: string; native: boolean }) {
  const foldPx = m.kind === "brief" ? BRIEF_FOLD_PX : FOLD_PX;
  const [open, setOpen] = useState(false);
  // A long brief starts folded before it is measured, so a thread of hundreds never paints every brief in full first.
  const [tall, setTall] = useState(() => m.kind === "brief" && (m.text.length > 360 || m.text.split("\n").length > 5));
  const bodyRef = useRef<HTMLDivElement>(null);
  const c = color(m.from);
  const segments = useMemo(() => segmentText(m.text, m.refs?.files ?? []), [m.text, m.refs]);

  useEffect(() => {
    const el = bodyRef.current;
    if (el) setTall(el.scrollHeight > foldPx + 24);
  }, [m.text, foldPx]);

  return (
    <li id={`team-msg-${m.id}`} data-message={m.id} data-kind={m.kind} data-folded={!open && tall ? "true" : undefined} className="team-msg relative pl-4 pr-1 py-2.5 border-b border-line-1">
      <span aria-hidden className="absolute left-0 top-2 bottom-2 rounded-full" style={{ width: 3, background: c }} />
      <div className="flex items-center gap-x-2 gap-y-1 flex-wrap text-[13px]">
        <span className="font-bold" style={{ color: c }}>{nameLabel(m.from, native ? "native" : "team")}</span>
        <span className="text-pewter" aria-label="to">→</span>
        <span className="font-bold" style={{ color: color(m.to) }}>{nameLabel(m.to, native ? "native" : "team")}</span>
        {native ? (
          <span className="text-[12.5px] font-semibold text-ash">{kindLabel(m)}</span>
        ) : (
          <span className="font-mono text-[12px] text-pewter" title={roomTitle}>{m.room} · {roomTitle}</span>
        )}
        <span className="ml-auto font-mono text-[12px] text-pewter" title={m.at}>{fmtClock(m.at)} · {fmtAgo(m.at, now)}</span>
      </div>
      {m.summary && <div className="mt-1 text-[14px] text-halo font-bold leading-snug">{m.summary}</div>}
      <div
        ref={bodyRef}
        className="mt-1 text-[14.5px] leading-[1.55] text-ash whitespace-pre-wrap break-words relative"
        style={!open && tall ? { maxHeight: foldPx, overflow: "hidden", maskImage: "linear-gradient(180deg, #000 70%, transparent)" } : undefined}
      >
        {segments.map((s, i) =>
          s.kind === "text" ? (
            <span key={i}>{s.text}</span>
          ) : s.kind === "criterion" ? (
            <span key={i} data-criterion={s.text} className="font-mono text-[12px] rounded px-1 py-px mx-px whitespace-nowrap" style={{ color: "var(--halo)", border: "1px solid var(--line-2)" }}>{s.text}</span>
          ) : s.kind === "file" ? (
            <span key={i} title={s.path} className="font-mono text-[12.5px] mx-px break-all underline underline-offset-4" style={{ color: "var(--bone)", textDecorationColor: alpha(c, 0.6) }}>{s.text}</span>
          ) : (
            <span key={i} className="font-mono text-[12.5px] text-halo rounded px-1 bg-surface-1">{s.text}</span>
          ),
        )}
      </div>
      {tall && (
        <button type="button" onClick={() => setOpen((v) => !v)} className="mt-1.5 text-[12.5px] text-accent-soft underline decoration-dotted" style={{ color: "var(--ash)" }}>
          {open ? (m.kind === "brief" ? "Fold the brief" : "Fold the message") : m.kind === "brief" ? "Show the whole brief" : "Show the whole message"}
        </button>
      )}
    </li>
  );
}
