"use client";

import { useState } from "react";
import { Brain, Check, X, Pencil, ArrowRightLeft } from "lucide-react";
import { useApi, apiSend, ApiError } from "@/lib/api";
import { Panel, PanelHeader, Pill } from "@/components/ui/chrome";
import { Expander } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { AccentLine, accentStyle, readerText } from "@/app/review/ReviewViews";
import { refLabel } from "@/lib/plain-text";
import { sampleOf } from "@/lib/samples";
import SampleMark from "@/components/SampleMark";

/** How many proposals show before "Show all": the rest stay one click away. */
const FIRST = 4;

// Halo buttons: hairline, no fills. Accept reads halo, the rest ash.
const BTN = "px-3.5 py-1.5 text-[13px] font-semibold rounded-md flex items-center gap-1.5 min-h-[34px] border border-line-2 transition-colors hover:border-line-3 hover:text-halo disabled:opacity-50";

/**
 * Memory proposals — the open queue the memory reviewer files for a human decision, with the four decisions the
 * ProposalDecide CLI offers (accept, reject, edit, applied elsewhere) as buttons. Zero logic here: every
 * transition happens in the daemon through /api/memory/proposals. (public issue #2142, @drpaulobernardy)
 *
 * On an install whose memory reviewer never ran, the dashboard lays the shipped sample over the queue (Pulse ISA F67):
 * the sample's proposals draw under the Sample mark, and their decision buttons stay drawn but disabled, since there is
 * nothing real to decide and a sample id would only be refused.
 */

interface Proposal {
  id: string;
  status: string;
  target_file: string;
  target_kind?: string;
  edit: string;
  confidence: number;
  rationale: string;
  ts: string;
}
interface ProposalsResponse { count: number; proposals: Proposal[] }

type Verb = "accept" | "reject" | "edit" | "applied-elsewhere";

/** Why a sample proposal's buttons are disabled. */
const SAMPLE_ROW = "A sample proposal: there is nothing to decide until your own memory review files one.";

const shortPath = (p: string) => p.replace(/^.*\/LIFEOS\//, "LIFEOS/");
/** The target file as words; a two-letter capitals part of its name (DA in DA_MEMORY.md) stays an acronym, not "Da". */
/** Memory files a new reader knows by what they hold, not by their file names (Pulse ISA F67, wave 9 /review). */
const KNOWN_FILES: Record<string, string> = { "DA_MEMORY.md": "Assistant memory", "PRINCIPAL_MEMORY.md": "Your memory" };

const targetLabel = (p: string) => {
  const known = KNOWN_FILES[p.split("/").pop() ?? ""];
  if (known) return known;
  const acronyms = new Set((p.split("/").pop() ?? "").split(/[_.-]+/).filter((w) => /^[A-Z]{2}$/.test(w)));
  return refLabel(shortPath(p)).split(" ").map((w) => (acronyms.has(w.toUpperCase()) ? w.toUpperCase() : w)).join(" ");
};

export function MemoryProposals() {
  const { data, error, refetch } = useApi<ProposalsResponse>("/api/memory/proposals");
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [mode, setMode] = useState<Record<string, "edit" | "elsewhere" | undefined>>({});
  const [all, setAll] = useState(false);

  const sample = sampleOf(data);
  const decide = async (id: string, verb: Verb, payload?: Record<string, string>) => {
    if (sample) return;
    setBusy((b) => ({ ...b, [id]: true }));
    setErrors((e) => { const { [id]: _drop, ...rest } = e; return rest; });
    try {
      await apiSend(`/api/memory/proposals/${encodeURIComponent(id)}/${verb}`, "POST", payload ?? {});
      await refetch();
    } catch (e) {
      const msg = e instanceof ApiError ? (() => { try { return JSON.parse(e.body).error as string; } catch { return `HTTP ${e.status}`; } })() : String((e as Error).message || e);
      setErrors((m) => ({ ...m, [id]: msg }));
    } finally {
      setBusy((b) => ({ ...b, [id]: false }));
    }
  };

  const rows = data?.proposals ?? [];
  // A 404 means this install carries no memory module, which is not a failure: the queue is empty, quietly.
  const absent = error instanceof ApiError && error.status === 404;
  const failed = !!error && !absent;
  return (
    <section className="halo-section flex flex-col gap-3" data-part="memory-proposals">
      <PanelHeader icon={Brain} title="Memory proposals" meta={rows.length} actions={sample ? <SampleMark sample={sample} /> : undefined} />
      {failed && <Panel className="text-warn text-[14px] font-semibold">Couldn&apos;t reach the memory proposals: {String(error)}</Panel>}
      {(absent || (!error && data && rows.length === 0)) && (
        <Panel className="py-3 text-[14px] font-medium text-pewter">No memory proposals are waiting for a decision.</Panel>
      )}
      <div className="flex flex-col gap-6">
        {(all ? rows : rows.slice(0, FIRST)).map((p, i) => (
          <Panel key={p.id} variant="crystal" className="space-y-2 min-w-0 relative overflow-hidden max-sm:px-3.5" style={accentStyle(SERIES[(i % 4) + 4]!)}>
            <AccentLine color={SERIES[(i % 4) + 4]!} />
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-pewter min-w-0">
              {/* The label names the file in words; a bare kind token beside it read as a leaked internal label. */}
              {!p.target_kind && <Pill dim="neutral">proposal</Pill>}
              <span className="text-[12.5px] font-semibold text-ash break-words" title={shortPath(p.target_file)}>{targetLabel(p.target_file)}</span>
              <span className="font-mono text-[12px] tabular-nums">confidence {Math.round(p.confidence * 100)}%</span>
            </div>
            <p className="text-[15.5px] font-bold text-halo whitespace-pre-wrap break-words">{readerText(p.edit)}</p>
            {p.rationale && <p className="text-[13px] font-semibold text-ash break-words">Why: {readerText(p.rationale)}</p>}

            {mode[p.id] ? (
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={drafts[p.id] ?? (mode[p.id] === "edit" ? p.edit : "")}
                  onChange={(e) => setDrafts((d) => ({ ...d, [p.id]: e.target.value }))}
                  placeholder={mode[p.id] === "edit" ? "Replacement wording" : "Where it landed"}
                  aria-label={mode[p.id] === "edit" ? "Replacement wording" : "Where it landed"}
                  className="flex-1 min-w-[12rem] px-2.5 py-1.5 text-[13px] rounded-md bg-surface-1 border border-line-2 text-halo placeholder:text-pewter focus:border-line-3 outline-none"
                />
                <button
                  disabled={!!busy[p.id]}
                  onClick={() => {
                    const text = drafts[p.id] ?? (mode[p.id] === "edit" ? p.edit : "");
                    void (mode[p.id] === "edit" ? decide(p.id, "edit", { text }) : decide(p.id, "applied-elsewhere", { note: text }));
                  }}
                  className={`${BTN} text-halo`}
                >
                  Save
                </button>
                <button onClick={() => setMode((m) => ({ ...m, [p.id]: undefined }))} className="px-3 py-1.5 text-[13px] font-semibold text-pewter hover:text-halo min-h-[34px]">Cancel</button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <button disabled={!!busy[p.id] || !!sample} title={sample ? SAMPLE_ROW : undefined} onClick={() => void decide(p.id, "accept")} className={`${BTN} text-halo`}>
                  <Check size={12} /> Accept
                </button>
                <button disabled={!!busy[p.id] || !!sample} title={sample ? SAMPLE_ROW : undefined} onClick={() => void decide(p.id, "reject")} className={`${BTN} text-ash`}>
                  <X size={12} /> Reject
                </button>
                <button disabled={!!busy[p.id] || !!sample} title={sample ? SAMPLE_ROW : undefined} onClick={() => setMode((m) => ({ ...m, [p.id]: "edit" }))} className={`${BTN} text-ash`}>
                  <Pencil size={12} /> Edit
                </button>
                <button disabled={!!busy[p.id] || !!sample} title={sample ? SAMPLE_ROW : undefined} onClick={() => setMode((m) => ({ ...m, [p.id]: "elsewhere" }))} className={`${BTN} text-ash`}>
                  <ArrowRightLeft size={12} /> Applied elsewhere
                </button>
              </div>
            )}
            {errors[p.id] && <div className="text-flare text-[12.5px] font-semibold break-words">{errors[p.id]}</div>}
          </Panel>
        ))}
        {rows.length > FIRST && <Expander name="memory-proposals" open={all} onToggle={() => setAll((v) => !v)} more={"Show all " + rows.length} less={"Show the first " + FIRST} />}
      </div>
    </section>
  );
}
