"use client";

/**
 * Ask — ask the DA about anything on a Pulse page, and start the work it calls for (Pulse ISA F62).
 *
 * One control at three levels: the page (the app header button, or "." anywhere outside a text box), a section (the
 * PanelHeader and Region titles), and a row that has a real id (an Achilles entry, an Upgrades record, a Review
 * decision). The panel opens with its text box focused so system or mobile dictation can enter text directly.
 * Summarize, Explain and What changed are chips. The answer streams from
 * POST /api/ask (modules/ask.ts), which reads the page's data itself; the browser sends only the page path, the
 * item's kind and id, and the principal's words. Work on this starts a session through /api/work/start: the item itself
 * for an Achilles or Upgrades row, else the ask thread (Work ISA ISC-247).
 *
 * The panel is marked data-sensitive (inert since observer mode works on the data, Pulse ISA F73) and closes the moment Observer turns on.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { usePathname } from "next/navigation";
import { ArrowUp, MessageCircle, X } from "lucide-react";
import Md from "@/components/Md";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import { StartSession, useStarts, type StartKind } from "@/components/StartSession";
import { cn } from "@/lib/utils";
import { useApi } from "@/lib/api";

export type AskSubjectKind = "achilles" | "upgrade" | "decision" | "erratum" | "section";
export interface AskTarget {
  kind?: AskSubjectKind;
  id?: string;
  /** What the button is about, as the page shows it: a section title or a row's title. */
  label?: string;
  /** The item Work on this starts, when it is one Start.ts knows (an Achilles entry or an Upgrades record). */
  start?: { kind: StartKind; id: string };
}
export type AskIntent = "ask" | "summarize" | "explain" | "changed" | "command";
export const CHIPS: { intent: Exclude<AskIntent, "ask">; label: string }[] = [
  { intent: "summarize", label: "Summarize" },
  { intent: "explain", label: "Explain" },
  { intent: "changed", label: "What changed" },
];

/** Pages that carry the header ask only: their own ISA rules keep controls off their sections. */
const HEADER_ONLY = ["/replay", "/hillclimb"];
/** Pages that carry no ask at all. */
const NO_ASK = ["/styleguide", "/background"];
const under = (path: string | null, roots: string[]) => !!path && roots.some((r) => path === r || path.startsWith(r + "/"));
export const headerAskAllowed = (path: string | null) => !under(path, NO_ASK);
export const sectionAskAllowed = (path: string | null) => !under(path, NO_ASK) && !under(path, HEADER_ONLY);

/** The request body for one turn: the page path, what is asked about, and the principal's words. Never page text. */
export function askBody(view: string, target: AskTarget | null, intent: AskIntent, question: string, thread: string | null) {
  const subject = target?.kind ? { kind: target.kind, ...(target.id ? { id: target.id } : {}), ...(target.label ? { label: target.label.slice(0, 120) } : {}) } : undefined;
  return { view: (view.split(/[?#]/)[0] || "/").replace(/(.)\/$/, "$1"), intent, question, ...(subject ? { subject } : {}), ...(thread ? { thread } : {}) };
}

/** Split a server-sent-event buffer into whole events and the unfinished rest. */
export function drainSse(buf: string): { events: { event: string; data: any }[]; rest: string } {
  const blocks = buf.split("\n\n");
  const rest = blocks.pop() ?? "";
  const events: { event: string; data: any }[] = [];
  for (const b of blocks) {
    let event = "message";
    let data = "";
    for (const line of b.split("\n")) {
      if (line.startsWith("event: ")) event = line.slice(7);
      else if (line.startsWith("data: ")) data += line.slice(6);
    }
    if (!data) continue;
    try { events.push({ event, data: JSON.parse(data) }); } catch { /* a malformed event is skipped */ }
  }
  return { events, rest };
}

/** What Work on this starts: the row's own item when Start.ts knows it, else the ask thread. */
export function workTarget(target: AskTarget | null, thread: string | null): { kind: StartKind; id: string } | null {
  if (target?.start) return target.start;
  if (target?.kind === "achilles" && target.id) return { kind: "achilles", id: target.id };
  if (target?.kind === "upgrade" && target.id) return { kind: "upgrade", id: target.id };
  if (target?.kind === "erratum" && target.id) return { kind: "erratum", id: target.id };
  return thread ? { kind: "ask", id: thread } : null;
}

interface Turn { question: string; intent: AskIntent; answer: string; state: "streaming" | "done" | "error"; error?: string }
/** What the DA is called before /api/onboarding/state answers, or when it names no one. */
export const GENERIC_DA_NAME = "your assistant";

/** The DA's name from /api/onboarding/state (the endpoint TemplateOnboarding reads); generic until it answers. */
export function useDaName(): string {
  const { data } = useApi<{ daName?: string } | null>("/api/onboarding/state", { retry: false });
  return data?.daName?.trim() || GENERIC_DA_NAME;
}

/** The provider reads the DA's name once, so a button drawn outside it (or in a test) needs no query client. */
interface AskApi { openAsk: (target?: AskTarget | null) => void; enabled: boolean; daName: string }
export const AskContext = createContext<AskApi>({ openAsk: () => {}, enabled: false, daName: GENERIC_DA_NAME });
export const useAsk = () => useContext(AskContext);

const isTyping = (el: Element | null) => !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || (el as HTMLElement).isContentEditable);

export function AskProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? "/";
  const { observerMode } = useObserverMode();
  const daName = useDaName();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<AskTarget | null>(null);
  const [thread, setThread] = useState<string | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const abort = useRef<AbortController | null>(null);

  const reset = useCallback(() => { abort.current?.abort(); setThread(null); setTurns([]); }, []);
  const close = useCallback(() => { abort.current?.abort(); setOpen(false); }, []);
  const openAsk = useCallback((t?: AskTarget | null) => {
    const next = t ?? null;
    setTarget((prev) => {
      if (JSON.stringify(prev) !== JSON.stringify(next)) reset();
      return next;
    });
    setOpen(true);
  }, [reset]);

  // A new page is a new subject; Observer mode closes the panel at once.
  useEffect(() => { close(); setTarget(null); reset(); }, [pathname, close, reset]);
  useEffect(() => { if (observerMode) close(); }, [observerMode, close]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && open) { e.preventDefault(); close(); return; }
      if (e.key === "." && !e.metaKey && !e.ctrlKey && !e.altKey && !isTyping(document.activeElement) && headerAskAllowed(pathname) && !observerMode) {
        e.preventDefault();
        openAsk(null);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, close, openAsk, pathname, observerMode]);

  const send = useCallback(async (intent: AskIntent, question: string) => {
    abort.current?.abort();
    const ctrl = new AbortController();
    abort.current = ctrl;
    const shown = question.trim() || CHIPS.find((c) => c.intent === intent)?.label || "";
    setTurns((ts) => [...ts, { question: shown, intent, answer: "", state: "streaming" }]);
    const patch = (fn: (t: Turn) => Turn) => setTurns((ts) => ts.map((t, i) => (i === ts.length - 1 ? fn(t) : t)));
    try {
      const res = await fetch("/api/ask", {
        method: "POST", cache: "no-store", signal: ctrl.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(askBody(pathname, target, intent, question, thread)),
      });
      if (!res.ok || !res.body) {
        const why = await res.json().catch(() => null) as { error?: string } | null;
        patch((t) => ({ ...t, state: "error", error: why?.error ?? "Pulse answered " + res.status }));
        return;
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const out = drainSse(buf + dec.decode(value, { stream: true }));
        buf = out.rest;
        for (const ev of out.events) {
          if (ev.event === "thread" && typeof ev.data?.id === "string") setThread(ev.data.id);
          else if (ev.event === "text") patch((t) => ({ ...t, answer: t.answer + String(ev.data?.t ?? "") }));
          else if (ev.event === "done") patch((t) => ({ ...t, state: "done" }));
          else if (ev.event === "error") patch((t) => ({ ...t, state: "error", error: String(ev.data?.error ?? "no answer") }));
        }
      }
      patch((t) => (t.state === "streaming" ? { ...t, state: t.answer ? "done" : "error", error: t.answer ? undefined : "the answer stopped" } : t));
    } catch (e) {
      if (ctrl.signal.aborted) return;
      patch((t) => ({ ...t, state: "error", error: e instanceof Error ? e.message : String(e) }));
    }
  }, [pathname, target, thread]);

  const api = useMemo(() => ({ openAsk, enabled: headerAskAllowed(pathname), daName }), [openAsk, pathname, daName]);
  return (
    <AskContext.Provider value={api}>
      {children}
      {open && !observerMode && typeof document !== "undefined" && createPortal(
        <AskPanel view={pathname} target={target} thread={thread} turns={turns} onSend={send} onClose={close} />,
        document.body,
      )}
    </AskContext.Provider>
  );
}

function subjectLine(view: string, target: AskTarget | null): string {
  if (!target?.kind) return "This page · " + (view === "/" ? "Today" : view.slice(1));
  if (target.kind === "section") return "Section · " + (target.label ?? "");
  return (target.id ?? "") + (target.label ? " · " + target.label : "");
}

export function AskPanel({ view, target, thread, turns, onSend, onClose }: {
  view: string; target: AskTarget | null; thread: string | null; turns: Turn[];
  onSend: (intent: AskIntent, question: string) => void; onClose: () => void;
}) {
  const { daName } = useAsk();
  const [text, setText] = useState("");
  const box = useRef<HTMLTextAreaElement | null>(null);
  const end = useRef<HTMLDivElement | null>(null);
  const streaming = turns.some((t) => t.state === "streaming");
  const last = turns[turns.length - 1];
  const work = last?.state === "done" ? workTarget(target, thread) : null;
  useEffect(() => { box.current?.focus(); }, [target]);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [turns]);
  const submit = () => { if (!text.trim() || streaming) return; onSend("ask", text); setText(""); };
  return (
    <div
      role="dialog" aria-label={"Ask " + daName} data-sensitive data-ask-panel
      className="fixed z-[70] bottom-3 right-3 left-3 sm:left-auto sm:bottom-5 sm:right-5 sm:w-[460px] max-h-[min(78vh,720px)] flex flex-col rounded-xl border border-line-2 bg-midnight shadow-[0_24px_60px_-12px_rgba(0,0,0,0.7)]"
    >
      <div className="flex items-center gap-2 px-4 pt-3 pb-2 border-b border-line-1 min-w-0">
        <MessageCircle className="w-4 h-4 text-halo shrink-0" strokeWidth={1.7} />
        <span className="text-[14px] font-bold text-halo shrink-0 whitespace-nowrap">Ask {daName}</span>
        <span className="text-[12.5px] text-pewter truncate min-w-0" title={subjectLine(view, target)}>{subjectLine(view, target)}</span>
        <button type="button" onClick={onClose} aria-label="Close" title="Close (Esc)" className="ml-auto shrink-0 w-8 h-8 inline-flex items-center justify-center rounded-md text-ash hover:text-halo">
          <X className="w-4 h-4" strokeWidth={1.7} />
        </button>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3 flex flex-col gap-4">
        {turns.length === 0 && (
          <p className="text-[13.5px] text-ash leading-relaxed">Ask anything about {target?.kind ? "this" : "this page"}, or pick one below. I read the data myself, and Work on this opens a session in Rex.</p>
        )}
        {turns.map((t, i) => (
          <div key={i} className="flex flex-col gap-1.5 min-w-0" data-ask-turn={t.state}>
            <div className="self-end max-w-[85%] rounded-lg px-3 py-1.5 text-[13.5px] font-semibold text-halo" style={{ background: "color-mix(in srgb, var(--halo) 12%, transparent)" }}>{t.question}</div>
            {t.answer && <Md content={t.answer} className="min-w-0 break-words" />}
            {t.state === "streaming" && !t.answer && <span className="text-[13px] text-pewter">Reading the page…</span>}
            {t.state === "error" && <span className="text-[13px] font-semibold text-err">{t.error}</span>}
          </div>
        ))}
        {work && <WorkOnThis kind={work.kind} id={work.id} />}
        <div ref={end} />
      </div>
      <div className="px-3 pb-3 pt-2 border-t border-line-1 flex flex-col gap-2">
        <div className="flex flex-wrap gap-1.5">
          {CHIPS.map((c) => (
            <button key={c.intent} type="button" data-ask-chip={c.intent} disabled={streaming} onClick={() => onSend(c.intent, "")}
              className="px-2.5 py-1 rounded-full text-[12.5px] font-semibold text-ash hover:text-halo disabled:opacity-50"
              style={{ boxShadow: "inset 0 0 0 1px var(--line-2)" }}>
              {c.label}
            </button>
          ))}
        </div>
        <div className="flex items-end gap-2">
          <textarea
            ref={box} value={text} rows={2} data-ask-input
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); } }}
            placeholder="Type or dictate a question"
            className="flex-1 min-w-0 resize-none rounded-lg bg-transparent px-3 py-2 text-[16px] sm:text-[14px] text-bone placeholder:text-pewter outline-none"
            style={{ boxShadow: "inset 0 0 0 1px var(--line-2)" }}
          />
          <button type="button" onClick={submit} disabled={!text.trim() || streaming} aria-label="Send" title="Send (Enter)"
            className="shrink-0 w-10 h-10 inline-flex items-center justify-center rounded-lg text-halo disabled:opacity-40"
            style={{ background: "color-mix(in srgb, var(--halo) 16%, transparent)" }}>
            <ArrowUp className="w-4 h-4" strokeWidth={2} />
          </button>
        </div>
      </div>
    </div>
  );
}

function WorkOnThis({ kind, id }: { kind: StartKind; id: string }) {
  const starts = useStarts();
  return (
    <div className="flex flex-wrap items-center gap-2 text-[12.5px] font-semibold text-ash" data-ask-work={kind + ":" + id}>
      <StartSession kind={kind} id={id} starts={starts.data?.launches} label="Work on this" />
    </div>
  );
}

/** The small ask button for a page, section or row. */
export function AskButton({ target, className, size = 14 }: { target?: AskTarget | null; className?: string; size?: number }) {
  const { openAsk, daName } = useAsk();
  const what = target?.kind === "section" ? "this section" : target?.kind ? (target.id ?? "this") : "this page";
  return (
    <button
      type="button"
      data-ask={target?.kind ? target.kind + ":" + (target.id ?? target.label ?? "") : "page"}
      onClick={(e) => { e.stopPropagation(); e.preventDefault(); openAsk(target ?? null); }}
      aria-label={"Ask " + daName + " about " + what}
      title={"Ask " + daName + " about " + what}
      className={cn("inline-flex items-center justify-center shrink-0 rounded-md text-pewter hover:text-halo transition-colors", className)}
    >
      <MessageCircle style={{ width: size, height: size }} strokeWidth={1.7} />
    </button>
  );
}

/** A section's ask, drawn beside its title; nothing on pages that keep controls off their sections. */
export function SectionAsk({ label }: { label?: ReactNode }) {
  const pathname = usePathname();
  if (typeof label !== "string" || !label.trim() || !sectionAskAllowed(pathname)) return null;
  return <AskButton target={{ kind: "section", label }} className="w-6 h-6 opacity-70 hover:opacity-100" />;
}
