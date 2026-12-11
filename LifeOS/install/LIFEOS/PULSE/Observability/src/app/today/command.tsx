"use client";

/**
 * The command line on a Today section (Pulse ISA ISC-1396): he types or dictates what he wants done about that section
 * ("add one for picking up groceries tomorrow") and it is handed to the assistant through the two doors Pulse already
 * has. The words are kept as a thread about that section (POST /api/ask with intent "command", which keeps them and
 * runs no model), and that thread is started as a session (POST /api/work/start, kind "ask"), which does the work under
 * the usual permissions. Nothing is changed by this component itself.
 */
import { useState } from "react";
import { usePathname } from "next/navigation";
import { CornerDownLeft } from "lucide-react";
import { ApiError, apiFetch } from "@/lib/api";
import { askBody, useAsk } from "@/components/Ask";

export type CommandState = { step: "idle" } | { step: "sending" } | { step: "starting" } | { step: "started" } | { step: "error"; error: string };

/** The words sent as the ask: his own, led by which section they are about, so the session knows where "one" belongs. */
export const commandQuestion = (section: string, words: string): string => "About the " + section + " section of Today, do this: " + words.trim();

/** The thread id from the answer to a command, or the reason there is none. */
export async function threadOf(res: Response): Promise<{ thread: string } | { error: string }> {
  const body = (await res.json().catch(() => null)) as { thread?: unknown; error?: unknown } | null;
  if (res.ok && typeof body?.thread === "string") return { thread: body.thread };
  return { error: typeof body?.error === "string" ? body.error : "Pulse answered " + res.status };
}

/** `inline` draws it on one line for a section's heading, where it adds no height: where it stands shows beside the box. */
export function SectionCommand({ section, placeholder, inline = false }: { section: string; placeholder: string; inline?: boolean }) {
  const pathname = usePathname() ?? "/";
  const { daName } = useAsk();
  const [words, setWords] = useState("");
  const [state, setState] = useState<CommandState>({ step: "idle" });
  const busy = state.step === "sending" || state.step === "starting";
  const send = async () => {
    const text = words.trim();
    if (!text || busy) return;
    setState({ step: "sending" });
    try {
      const res = await fetch("/api/ask", {
        method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(askBody(pathname, { kind: "section", label: section }, "command", commandQuestion(section, text), null)),
      });
      const got = await threadOf(res);
      if ("error" in got) { setState({ step: "error", error: got.error }); return; }
      setState({ step: "starting" });
      await apiFetch("/api/work/start", { method: "POST", body: JSON.stringify({ kind: "ask", id: got.thread }) });
      setWords("");
      setState({ step: "started" });
    } catch (e) {
      let msg = e instanceof Error ? e.message : String(e);
      if (e instanceof ApiError) { try { msg = (JSON.parse(e.body) as { error?: string }).error ?? msg; } catch { /* keep the status */ } }
      setState({ step: "error", error: msg });
    }
  };
  const said = state.step === "sending" ? "Handing it over…" : state.step === "starting" ? "Starting a session on it…" : state.step === "started" ? "A session has it. It will show under In motion." : state.step === "error" ? "Not sent: " + state.error : "";
  return (
    <form data-section-command={section} {...(inline ? { "data-inline": "" } : {})} onSubmit={(e) => { e.preventDefault(); void send(); }} className={inline ? "flex items-center gap-2.5 min-w-0" : "flex flex-col gap-1 min-w-0"}>
      {inline && state.step !== "idle" && (
        <span data-command-state={state.step} role="status" className="text-[12.5px] whitespace-nowrap" style={{ color: state.step === "error" ? "var(--warn)" : "var(--pewter)" }}>{said}</span>
      )}
      <div className={"flex items-center gap-2 min-w-0 rounded-md px-2.5 " + (inline ? "h-[22px] w-[340px] max-w-full" : "py-1.5")} style={{ background: "var(--surface-1)", boxShadow: "inset 0 0 0 1px var(--line-2)" }}>
        <input type="text" value={words} onChange={(e) => { setWords(e.target.value); if (state.step !== "idle" && !busy) setState({ step: "idle" }); }} disabled={busy}
          aria-label={"Tell " + daName + " what to do about " + section} placeholder={placeholder} maxLength={600}
          className="flex-1 min-w-0 bg-transparent outline-none text-[13.5px] text-halo placeholder:text-pewter" />
        <button type="submit" disabled={busy || !words.trim()} title={"Send to " + daName}
          className="inline-flex items-center gap-1 text-[12.5px] font-semibold text-ash hover:text-halo disabled:opacity-40 cursor-pointer disabled:cursor-default whitespace-nowrap">
          <CornerDownLeft className="w-3.5 h-3.5" strokeWidth={1.8} /> Send
        </button>
      </div>
      {!inline && state.step !== "idle" && (
        <div data-command-state={state.step} role="status" className="text-[12.5px]" style={{ color: state.step === "error" ? "var(--warn)" : "var(--pewter)" }}>{said}</div>
      )}
    </form>
  );
}
