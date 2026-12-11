// The Atlas map's command line (Pulse ISA ISC-489), drawn as /memory/graph draws its own:
// a prompt, the lit count, the mode chip, and a dropdown of the top matches with the typed
// text marked. ↑↓ picks a row and Enter flies to it.
import type { RefObject } from "react";
import { kindColor, kindLabel, matchSpan } from "../../components/cloud/cloud-core";
import { ATLAS_PALETTE, type AtlasNode } from "./atlas-cloud";

const mono = { fontFamily: "var(--font-mono)" } as const;

export interface AtlasCommandLineProps {
  q: string;
  onQ: (q: string) => void;
  /** Every match for the typed text, ranked; the dropdown shows the first `rows`. */
  matches: AtlasNode[];
  sel: number;
  onSel: (i: number) => void;
  onGo: (id: string) => void;
  modeLabel: string;
  litColor: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  rows?: number;
}

export function AtlasCommandLine({ q, onQ, matches, sel, onSel, onGo, modeLabel, litColor, inputRef, rows = 8 }: AtlasCommandLineProps) {
  const results = matches.slice(0, rows);
  const typed = q.trim().length >= 2;
  return (
    // Halo: a hairline-underlined field on the room, no filled band; words in Jura, counts in mono.
    <div className="relative max-w-[1680px] mx-auto w-full flex items-center gap-3 px-4 sm:px-6 py-2.5 border-b border-[color:var(--line-2)]">
      <span className="text-ash text-[14px]" style={mono}>{">"}</span>
      <input ref={inputRef} value={q} onChange={(e) => onQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && results.length) { e.preventDefault(); onSel((sel + 1) % results.length); }
          if (e.key === "ArrowUp" && results.length) { e.preventDefault(); onSel((sel - 1 + results.length) % results.length); }
          if (e.key === "Enter" && results[sel]) { onGo(results[sel].id); inputRef?.current?.blur(); }
        }}
        placeholder="search the estate · key, name or kind"
        aria-label="Search the estate"
        className="flex-1 min-w-0 bg-transparent outline-none text-[14px] text-halo placeholder:text-pewter caret-[color:var(--hand)]" />
      {typed && (
        <span data-count className={"font-mono text-[12.5px] tabular-nums whitespace-nowrap " + (matches.length ? "text-halo" : "text-warn")}>
          {matches.length ? `${matches.length.toLocaleString()} LIT` : "NO MATCH"}
        </span>
      )}
      <span className="hidden md:inline text-[12.5px] font-semibold text-pewter whitespace-nowrap"><span className="font-mono font-normal">/</span> to type · <span className="font-mono font-normal">esc</span> clears</span>
      {/* the mode is a word, not a boxed button */}
      <span className="hidden sm:inline text-[13px] font-semibold whitespace-nowrap" style={{ color: litColor }}>{modeLabel}</span>
      {results.length > 0 && (
        <div className="absolute left-4 right-4 sm:right-auto sm:w-[560px] bottom-full mb-1.5 z-30 glass-raised border border-[color:var(--line-2)]">
          <div className="h-[2px] bg-[color:var(--halo)] opacity-60" />
          <div className="flex items-center justify-between px-3 pt-1.5 pb-1 text-[12px] text-pewter">
            <span><span className="font-mono text-halo">{matches.length.toLocaleString()}</span> {matches.length === 1 ? "match" : "matches"} lit in the cloud</span>
            <span>↑↓ pick · enter flies</span>
          </div>
          {results.map((r, i) => {
            const [a, m, b] = matchSpan(r.title, q);
            const keyHit = !m && r.key.toLowerCase().includes(q.trim().toLowerCase()) ? r.key : null;
            const col = kindColor(ATLAS_PALETTE, r.type);
            return (
              <button key={r.id} data-row={r.id} onMouseEnter={() => onSel(i)} onClick={() => { onGo(r.id); inputRef?.current?.blur(); }}
                className={"relative flex items-center gap-2.5 w-full text-left px-3 py-[5px] text-[12px] " + (i === sel ? "bg-[color:var(--surface-3)] text-halo" : "text-ash")}>
                {i === sel && <span className="absolute left-0 top-0 bottom-0 w-[2px] bg-[color:var(--hand)]" />}
                <span className="w-2 h-2 rounded-full shrink-0" style={{ background: col, boxShadow: i === sel ? `0 0 8px ${col}` : undefined }} />
                <span className="truncate flex-1">{a}{m && <span className="text-[color:var(--abyss)] bg-halo px-[1px]">{m}</span>}{b}{keyHit && <span className="ml-2 text-[12px] text-pewter">{keyHit.slice(0, 40)}</span>}</span>
                <span className="text-[12.5px] font-semibold whitespace-nowrap" style={{ color: col }}>{kindLabel(ATLAS_PALETTE, r.type)}</span>
                <span className="w-[72px] text-right text-[12.5px] text-pewter whitespace-nowrap"><span className="font-mono tabular-nums">{r.backlinkCount}</span> edges</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
