"use client";

/**
 * The To do card (Pulse ISA F70, ISC-1391): the reminders and follow-ups the assistant is tracking for him, as the list he
 * would otherwise keep in a reminders app. It reads `todos` from /api/today, which reads the follow-up workflow
 * definitions; the card keeps no list of its own and draws it in the order the server ranked it (todoTier): what is due
 * today, a reply that came in, what is due in two days, earlier reminders, overdue waits, then the rest.
 */
import { useState } from "react";
import Link from "next/link";
import { ListChecks, Maximize2, Minimize2 } from "lucide-react";
import { countWord } from "@/lib/count-words";
import { fmtDayKeyParts } from "@/lib/time";
import { SERIES } from "@/lib/halo-series";
import SampleMark from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";
import { Dot, Section, SectionHead } from "./marks";
import { ErrorLine, MORE_CLASS, type Unavailable } from "./sections";
import { useAsk } from "@/components/Ask";
import { RowMenu, type RowAction } from "./menu";
import { SectionCommand } from "./command";

export interface TodoItem {
  key: string; title: string; detail: string; kind: "reminder" | "waiting" | "watching";
  when: string | null; days: number | null; state: "upcoming" | "reminded" | "waiting" | "overdue" | "answered" | "watching";
}
export interface Todos { items: TodoItem[]; older: number; watching: number }

export const TODO_ACCENT = SERIES[7]!;
/** Rows drawn before "Show more". */
export const TODO_MAX = 10;

const day = (when: string) => fmtDayKeyParts(when, { day: "numeric", month: "short" }, when.slice(0, 10));

/** What a row says at its end, and in which tone: when it is due, or where it stands. Pure. */
export function todoEnd(i: TodoItem): { text: string; color: string } {
  const time = i.when && i.when.length > 10 ? " · " + i.when.slice(11, 16) : "";
  const d = i.when ? (i.days === 0 ? "Today" : i.days === 1 ? "Tomorrow" : i.days === -1 ? "Yesterday" : day(i.when)) : "";
  switch (i.state) {
    // A whole word, so the row never reads as a label missing its value ("Reply in" read as "Reply in …", Pulse ISA F73).
    case "answered": return { text: "Replied", color: "var(--hand)" };
    case "overdue": return { text: "No reply · " + d, color: "var(--warn)" };
    case "reminded": return { text: "Reminded " + d, color: "var(--ash)" };
    case "upcoming": return { text: d + time, color: i.days !== null && i.days <= 1 ? "var(--warn)" : "var(--bone)" };
    case "waiting": return { text: "Waiting · " + d, color: "var(--pewter)" };
    default: return { text: "Watching", color: "var(--pewter)" };
  }
}

const DOT: Record<TodoItem["state"], string> = {
  answered: "var(--hand)", overdue: "var(--warn)", reminded: SERIES[3]!, upcoming: TODO_ACCENT, waiting: "var(--slate)", watching: "var(--slate)",
};

/** What a to-do's menu offers (ISC-1395): mark it done, delete it, or ask about it. A sampled row offers nothing. Pure but for the callbacks. */
export function todoActions(i: TodoItem, on: { close?: (key: string, action: "done" | "delete") => void; ask?: (i: TodoItem) => void }, sample = false): RowAction[] {
  if (sample) return [];
  return [
    ...(on.close ? [{ id: "done", label: "Mark done", run: () => on.close!(i.key, "done") }, { id: "delete", label: "Delete", tone: "danger" as const, run: () => on.close!(i.key, "delete") }] : []),
    ...(on.ask ? [{ id: "ask", label: "Ask about this", run: () => on.ask!(i) }] : []),
  ];
}

export interface TodoCardProps {
  todos: Todos | null | undefined; error?: string; unavailable?: Unavailable; sample?: SampleTag | null; className?: string;
  /** Closes one follow-up as done or deleted; without it the rows offer no such action. */
  onClose?: (key: string, action: "done" | "delete") => void;
  /** The key being closed right now, and the last failure to close one. */
  closing?: string | null; closeError?: string | null;
  /** Opens with every row and its description showing. */
  expanded?: boolean;
}

export function TodoCard({ todos, error, unavailable, sample, className, onClose, closing = null, closeError = null, expanded: initiallyExpanded = false }: TodoCardProps) {
  const [all, setAll] = useState(false);
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const { openAsk, enabled: askEnabled } = useAsk();
  // An install with no Workflows at all sends neither a list nor a reason: the card is not part of that page.
  if (!todos && !error && !unavailable) return null;
  const items = todos?.items ?? [];
  const shown = all || expanded ? items : items.slice(0, TODO_MAX);
  const more = items.length - shown.length;
  return (
    <Section name="todo" accent={TODO_ACCENT} id="today-todo" sampled={!!sample} className={className}>
      <SectionHead title="To do" icon={ListChecks} accent={TODO_ACCENT}
        meta={todos ? <span className="text-[11px] whitespace-nowrap">{countWord(items.length, "open", "open")}</span> : undefined}
        actions={
          <>
            {sample && <SampleMark sample={sample} compact />}
            {todos && items.length > 0 && (
              <button type="button" data-expand aria-expanded={expanded} aria-label={expanded ? "Collapse To do" : "Expand To do"} onClick={() => setExpanded((v) => !v)} title={expanded ? "Collapse the list" : "Expand: every row, with its details"}
                className="inline-flex items-center gap-1 text-[12.5px] font-semibold text-ash hover:text-halo cursor-pointer whitespace-nowrap">
                {expanded ? <Minimize2 className="w-3.5 h-3.5" strokeWidth={1.8} /> : <Maximize2 className="w-3.5 h-3.5" strokeWidth={1.8} />} <span className="hidden sm:inline">{expanded ? "Collapse" : "Expand"}</span>
              </button>
            )}
          </>
        } />
      {!todos && <ErrorLine msg={error} feed="Follow-ups" />}
      {closeError && <ErrorLine msg={closeError} feed="To do" still="The list below is what stands." />}
      {!todos && !error && unavailable && <div data-testid="not-set-up" className="text-ash text-[14px]">{unavailable.title}{unavailable.message ? ". " + unavailable.message : ""}</div>}
      {todos && items.length === 0 && <div className="text-ash text-[14px]">Nothing is being tracked for you right now.</div>}
      {shown.length > 0 && (
        <ul data-list="todo" className={"flex flex-col min-w-0" + (expanded ? " max-h-[640px] overflow-y-auto pr-1" : "")}>
          {shown.map((i) => {
            const end = todoEnd(i);
            const actions = todoActions(i, { close: onClose, ask: askEnabled ? (t) => openAsk({ kind: "section", label: "To do · " + t.title }) : undefined }, !!sample);
            return (
              // One line: the title, cut with its whole text and description in the title, and where it stands at the end.
              // Expanded, the title runs free and the description sits under it. Right-click, or the ⋯ button, opens its actions.
              <li key={i.key} data-todo={i.state} {...(closing === i.key ? { "data-closing": "" } : {})} title={expanded ? undefined : i.title + (i.detail && i.detail !== i.title ? "\n" + i.detail : "")} style={closing === i.key ? { opacity: 0.45 } : undefined}>
                <RowMenu actions={actions} label={i.title}>
                  <div className={"grid grid-cols-[10px_minmax(0,1fr)_auto] gap-x-2 min-w-0 " + (expanded ? "items-start py-1" : "items-center")}>
                    <Dot color={DOT[i.state]} glow={i.state === "answered" || i.state === "overdue" || (i.days === 0 && (i.state === "upcoming" || i.state === "reminded"))} className={expanded ? "mt-[8px]" : ""} />
                    <span className="flex flex-col min-w-0">
                      <span data-todo-title className={"min-w-0 text-[13.5px] font-semibold text-bone " + (expanded ? "leading-[19px]" : "truncate leading-[23px]")}>{i.title}</span>
                      {/* Two lines of its description; the whole of it is a hover away. A follow-up's description can run to a paragraph. */}
                      {expanded && i.detail && i.detail !== i.title && <span data-todo-detail title={i.detail} className="text-[12.5px] leading-[17px] text-pewter line-clamp-2">{i.detail}</span>}
                    </span>
                    <span data-todo-end className={"font-mono text-[12px] whitespace-nowrap " + (expanded ? "leading-[19px]" : "")} style={{ color: end.color }}>{end.text}</span>
                  </div>
                </RowMenu>
              </li>
            );
          })}
        </ul>
      )}
      {(more > 0 || (todos && (todos.older > 0 || todos.watching > 0))) && (
        // One line: the rest of the list, then what is not listed at all.
        <div data-todo-foot className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5 min-w-0">
          {more > 0 && <button type="button" data-show-more onClick={() => setAll(true)} className={MORE_CLASS + " whitespace-nowrap"}>Show {more} more</button>}
          {todos && (todos.older > 0 || todos.watching > 0) && (
            <Link href="/workflows" data-todo-rest className="text-[12.5px] text-pewter hover:text-halo whitespace-nowrap">
              {[todos.older > 0 ? todos.older + " old to clear" : "", todos.watching > 0 ? todos.watching + " more watched" : ""].filter(Boolean).join(" · ")}
            </Link>
          )}
        </div>
      )}
      {!sample && todos && <SectionCommand section="To do" placeholder="Add one: groceries tomorrow" />}
    </Section>
  );
}
