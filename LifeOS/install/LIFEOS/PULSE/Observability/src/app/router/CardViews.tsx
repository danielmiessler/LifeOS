"use client";

/**
 * The routing card on /router (Pulse ISA ISC-1133, ISC-1134): PREFERENCES § Routing as it reads now and every version
 * the window's turns ran under, each with what it changed in the prompt, word by word. A ◆ card mark on the share chart
 * links here (cardAnchor), so a change line on the chart opens the change it stands for.
 *
 * Under each version: how many of the window's turns started under it, and on how many substantive turns the session
 * chose a second lab. Those are counts beside a version, never a claim that the version caused them.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Panel, PanelHeader } from "@/components/ui/chrome";
import { SectionMark } from "./SampleChip";
import { fmtDateTime } from "@/lib/time";
import { cardAnchor, diffCounts, type CardDiffOp, type CardView } from "./routerData";
import { countWord, noun } from "@/lib/count-words";

// Neutral marks: the page rates nothing (ISC-1116), so a change is lit, never coloured as good or bad.
const EMPTY: CardView[] = [];
const ADD_BG = "color-mix(in oklab, var(--halo) 16%, transparent)";
const DEL_BG = "color-mix(in oklab, var(--pewter) 22%, transparent)";

function DiffLine({ op }: { op: CardDiffOp }) {
  if (op.kind === "fold") return <div data-diff="fold" className="py-0.5 font-mono text-[11px] text-pewter">{"··· " + op.lines + (op.lines === 1 ? " unchanged line" : " unchanged lines")}</div>;
  if (op.kind === "same") return <div data-diff="same" className="whitespace-pre-wrap py-0.5 text-ash">{op.line}</div>;
  if (op.kind === "add") return <div data-diff="add" className="whitespace-pre-wrap rounded px-1 py-0.5 text-halo" style={{ background: ADD_BG }}><span className="mr-1 font-mono text-[11px] text-halo">+</span>{op.line}</div>;
  if (op.kind === "del") return <div data-diff="del" className="whitespace-pre-wrap rounded px-1 py-0.5 text-pewter line-through decoration-[color:var(--pewter)]" style={{ background: DEL_BG }}><span className="mr-1 font-mono text-[11px] text-pewter no-underline">−</span>{op.line}</div>;
  if (op.kind !== "edit") return null;
  return (
    <div data-diff="edit" className="whitespace-pre-wrap py-0.5 text-bone">
      {op.words.map((w, i) =>
        w.kind === "same" ? <span key={i}>{w.run}</span>
          : w.kind === "add" ? <ins key={i} data-word="add" className="rounded-sm text-halo no-underline" style={{ background: ADD_BG }}>{w.run}</ins>
          : <del key={i} data-word="del" className="rounded-sm text-pewter decoration-[color:var(--pewter)]" style={{ background: DEL_BG }}>{w.run}</del>,
      )}
    </div>
  );
}

function statLine(v: CardView): string {
  if (v.turns === 0) return "No turn in these days ran under it.";
  const turns = countWord(v.turns, "turn");
  if (v.substantive === 0) return turns + ", none substantive.";
  return turns + " · a second lab chosen on " + v.chosenSecondLab + " of " + v.substantive + " substantive (" + Math.round((v.chosenSecondLab / v.substantive) * 100) + "%)";
}

function changeWords(v: CardView): string {
  if (!v.diff) return "The oldest version on record here.";
  if (!v.section) return "The routing section was taken out.";
  const c = diffCounts(v.diff);
  // Each count carries its own noun, so "1 line edited, 1 line added" never reads "1 edited, 1 added lines".
  const lines = (n: number, verb: string) => countWord(n, "line") + " " + verb;
  const parts = [c.edit && lines(c.edit, "edited"), c.add && lines(c.add, "added"), c.del && lines(c.del, "taken out")].filter(Boolean);
  return parts.length ? parts.join(", ") : "Only spacing changed.";
}

/** The routing card: its versions on the left, the chosen one's change or full text on the right. */
export function CardSection({ versions }: { versions: CardView[] | undefined }) {
  const list = versions ?? EMPTY;
  const [chosen, setChosen] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  const ref = useRef<HTMLElement>(null);
  const listRef = useRef(list);
  listRef.current = list;
  // A ◆ on the chart links to #card-<time>; the version that time names opens and the panel comes into view.
  const openFromHash = useCallback(() => {
    const h = window.location.hash.slice(1);
    const hit = listRef.current.find((v) => cardAnchor(v.ts) === h);
    if (!hit) return;
    setChosen(hit.ts);
    setFull(false);
    ref.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);
  useEffect(() => {
    window.addEventListener("hashchange", openFromHash);
    return () => window.removeEventListener("hashchange", openFromHash);
  }, [openFromHash]);
  // An address that names a version opens it once, when the versions first arrive; a later refetch never moves the page.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current || list.length === 0) return;
    opened.current = true;
    openFromHash();
  }, [list.length, openFromHash]);
  // Picking a version here writes its anchor into the address without a jump, so the next ◆ clicked always differs from it.
  const pick = (ts: string) => {
    setChosen(ts);
    setFull(false);
    window.history.replaceState(null, "", window.location.pathname + window.location.search + "#" + cardAnchor(ts));
  };
  const v = list.find((x) => x.ts === chosen) ?? list[0];
  return (
    <section ref={ref} id="routing-card" data-card-section className="min-w-0 scroll-mt-6">
      <Panel variant="crystal" className="min-w-0">
        <PanelHeader title="The routing card" meta={list.length ? "Routing guidance · " + countWord(list.length, "version") + " in these days" : undefined} actions={<SectionMark />} />
        {!v ? (
          <p data-card-empty className="mt-3 text-[13.5px] text-pewter">No version of the routing card is in the record for these days.</p>
        ) : (
          <>
            <p className="mt-2 text-[13px] text-ash">
              The routing guidance as it reads now, and every version your recorded turns ran under in these days. Each ◆ on the chart above is one of these
              changes: click it, or a version here, to see what it changed in the prompt.
            </p>
            <div className="mt-4 grid min-w-0 grid-cols-1 gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
              <ol data-card-versions className="grid min-w-0 grid-cols-1 content-start gap-1">
                {list.map((x) => {
                  const on = x.ts === v.ts;
                  return (
                    <li key={x.ts} id={cardAnchor(x.ts)} className="min-w-0">
                      <button
                        type="button"
                        data-card-version={x.hash}
                        aria-pressed={on}
                        onClick={() => pick(x.ts)}
                        className={"block w-full min-w-0 rounded-lg border px-3 py-2 text-left transition-colors " + (on ? "border-[color:var(--line-2)] bg-[color:var(--surface-2)]" : "border-transparent hover:bg-[color:var(--surface-1)]")}
                      >
                        <span className="flex items-baseline justify-between gap-2">
                          <span className="font-mono text-[11.5px] text-pewter">{fmtDateTime(x.ts)}</span>
                          {x.current && <span data-card-current className="rounded border border-[color:var(--line-1)] px-1.5 font-mono text-[10px] uppercase tracking-[0.1em] text-halo">In force</span>}
                        </span>
                        <span data-literal className="mt-0.5 block truncate text-[13px] text-bone" title={x.label}>{x.label}</span>
                        <span data-card-stat className="mt-0.5 block text-[11.5px] text-pewter">{statLine(x)}</span>
                      </button>
                    </li>
                  );
                })}
              </ol>
              <div data-card-detail className="min-w-0">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1.5">
                  <div className="min-w-0">
                    <div data-literal className="text-[14px] font-semibold text-halo">{v.label}</div>
                    <div className="mt-0.5 font-mono text-[11.5px] text-pewter">{fmtDateTime(v.ts) + " · " + changeWords(v) + (v.commits > 1 ? " · " + v.commits + " commits" : "")}</div>
                  </div>
                  <div role="tablist" className="flex shrink-0 rounded-lg border border-[color:var(--line-1)] p-0.5 text-[12px]">
                    {([["change", "What changed"], ["full", "Full text"]] as const).map(([id, label]) => (
                      <button key={id} type="button" role="tab" aria-selected={(id === "full") === full} onClick={() => setFull(id === "full")} className={"whitespace-nowrap rounded-md px-2.5 py-1 " + ((id === "full") === full ? "bg-[color:var(--surface-2)] text-halo" : "text-pewter hover:text-ash")}>{label}</button>
                    ))}
                  </div>
                </div>
                <div data-card-body data-literal className="mt-3 max-h-[560px] overflow-y-auto rounded-lg border border-[color:var(--line-1)] p-3 text-[12.5px] leading-[19px]">
                  {full || !v.diff
                    ? <div data-card-text className="whitespace-pre-wrap text-bone">{v.section || "The routing section was taken out of the preferences in this version."}</div>
                    : v.diff.map((op, i) => <DiffLine key={i} op={op} />)}
                </div>
              </div>
            </div>
          </>
        )}
      </Panel>
    </section>
  );
}
