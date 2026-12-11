"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError, apiFetch, apiQuery, observerHidden, useApi } from "@/lib/api";
import {
  Workflow,
  BookOpen,
  Braces,
  FileText,
  GitCommitHorizontal,
  History,
  Pencil,
  RefreshCw,
  ScrollText,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import {
  PageShell,
  PageHeader,
  Panel,
  PanelHeader,
  TabBar,
  TickRule,
  IndexRow,
  Pill,
  EmptyState,
  type Dim,
  type TabSpec,
} from "@/components/ui/chrome";
import { Button } from "@/components/ui/button";
import SampleMark from "@/components/SampleMark";
import { partSample, sampleOf } from "@/lib/samples";import Md from "@/components/Md";
import { ReadingSurface } from "@/components/ReadingSurface";
import { VersionRing } from "./VersionRing";
import { HaloDial, MiniTiles, Region, tint } from "@/app/atlas/atlasMarks";
import ShippedMark from "@/app/skills/ShippedMark";
import { useTemplateMode } from "@/lib/use-template-mode";
import { SERIES } from "@/lib/halo-series";
import { ACCENT, EvalSuiteCards, EvalsGlanceRegion, EvalsStrip, isVerifiedEval, RunsBand, StageStrip, Teeth, type EvalSuiteRow } from "./AlgorithmViews";
import { STAGE_COLOR, stageBytes, type RunLite } from "./algorithmData";

/**
 * Algorithm tab — the complete thinking chain, visible, summarized, editable.
 *
 * RULES & FILES is the primary surface and the landing tab: every file the
 * Algorithm system comprises — system prompt, context hooks, doctrine, ISA
 * system, run-layer hooks, on-demand rules — browsable and editable in one
 * place. Each file carries an AI-generated card: what it performs, when it
 * fires, how it affects the whole system. Editable files save in place
 * (TS syntax-gated for hooks) and git-commit in the file's own repo; the
 * Algorithm is read here and edited on the Constitution card.
 *
 * HOW IT WORKS is the simple explanation: one auto-generated plain-language
 * overview (server regenerates it whenever any chain file changes — the page
 * is never stale by design), the loop visual, and the teeth.
 *
 * Holds ZERO data and ZERO write logic: everything comes from
 * /api/algorithm-tab. The whitelist of what's editable lives server-side;
 * this page can't invent a path.
 */

type Stage = "context" | "doctrine" | "isa" | "run" | "ondemand";

interface ChainFile {
  id: string;
  name: string;
  rel: string;
  role: string;
  loaded: string;
  stage: Stage;
  editable: boolean;
  kind: "markdown" | "code";
  bytes: number;
  mtime: string | null;
  summary: { markdown: string; generated_at: string; stale: boolean } | null;
}
interface AlgoData {
  generated_at: string;
  version: string;
  claims: { total: number; hook: number; check: number; self: number };
  stages: Stage[];
  chain: ChainFile[];
  versions: { version: string; mtime: string }[];
  summary: { generated_at: string; level: string; stale: boolean; markdown: string } | null;
  generating: boolean;
  errors: Record<string, string> | null;
  /** False when this install has no summary workflow, so no explanation is ever written. */
  summary_available?: boolean;
}
interface FilePayload {
  id: string;
  /** Absent when observer mode withholds the file's text (Pulse ISA F73). */
  content?: string;
  mtime: string;
  editable: boolean;
}

type TabId = "files" | "how";
const TABS: TabSpec<TabId>[] = [
  { id: "files", label: "Rules & Files", icon: BookOpen, dim: "blue" },
  { id: "how", label: "How It Works", icon: Workflow, dim: "blue" },
];

const STAGE_META: Record<Stage, { label: string; dim: Dim; desc: string }> = {
  context: { label: "Every turn", dim: "creative", desc: "Loaded before the first token — the standing context and the hooks that inject it." },
  doctrine: { label: "The Algorithm", dim: "money", desc: "The doctrine itself — versioned, never edited in place — and its full history." },
  isa: { label: "ISA system", dim: "freedom", desc: "Where 'done' gets written down, synced, committed, and rendered." },
  run: { label: "During a run", dim: "relationships", desc: "The live layer — nudges and gates that fire while work happens." },
  ondemand: { label: "On demand", dim: "health", desc: "Rule files pulled in when their trigger fires — never resident." },
};

// The loop, as it actually runs. File chips jump to that file.
const FLOW: { name: string; desc: string; dim: Dim; files: string[] }[] = [
  { name: "Load", desc: "Constitution (the system prompt, wins conflicts) + identity files and Preferences via StartupContext.ts + hook-injected context and memory.", dim: "creative", files: ["system-prompt", "operational-preferences", "load-context-hook", "load-memory-hook"] },
  { name: "Judge", desc: "Trivial turn or a run? Discovered from the work, never a rubric. A principal depth directive outranks judgment.", dim: "freedom", files: ["doctrine", "nudge-hook"] },
  { name: "Articulate", desc: "Done gets written down first: an ISA whose criteria each name the probe that would falsify them, plus anti-criteria.", dim: "money", files: ["isa-format", "isa-skill"] },
  { name: "Climb", desc: "Build against the ISA. Skills, agents, research as needed; deterministic nudges fire the moment a question is answerable.", dim: "relationships", files: ["nudge-hook", "isasync-hook"] },
  { name: "Verify", desc: "No criterion closes without tool evidence of the right modality. Hooks block mechanically; 'should work' is forbidden.", dim: "ok", files: ["verification-gate", "verification-expanded", "checkpoint-hook"] },
  { name: "Learn", desc: "The run leaves a trail: ISA deltas, reflections, learnings routed to where they structurally live.", dim: "health", files: ["self-healing", "changelog"] },
  { name: "Respond", desc: "The ONE output format — answer first, CHANGE/VERIFY evidence when work mutated things. Gated on Stop.", dim: "blue", files: ["system-prompt", "format-gate", "stop-gates"] },
];

const REFRESH_MS = 60_000;

/** One colour per step of the loop, in the order the steps run. */
const STEP_COLOR = [SERIES[4], SERIES[7], SERIES[2], SERIES[3], SERIES[5], SERIES[1], SERIES[4]];

/**
 * Markdown flow fixes for the file viewers, applied from outside the shared renderer: fenced blocks wrap
 * inside their own block (a language-less fence otherwise renders as one multi-line inline code whose box
 * spans the lines around it), and inline code becomes an atomic box that wraps inside itself, so a long
 * path never lays one fragment over the text on the next line.
 */
const MD_FLOW =
  "min-w-0 [&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere] [&_pre]:max-w-full " +
  "[&_pre>code]:block [&_pre>code]:p-3 [&_pre>code]:rounded-md [&_pre>code]:leading-relaxed [&_pre>code]:overflow-visible " +
  "[&_:not(pre)>code]:inline-block [&_:not(pre)>code]:max-w-full [&_:not(pre)>code]:py-0 [&_:not(pre)>code]:align-baseline [&_:not(pre)>code]:[overflow-wrap:anywhere] " +
  "[&_li]:[overflow-wrap:anywhere] [&_p]:[overflow-wrap:anywhere] " +
  "[&_table]:w-full [&_table]:table-fixed [&_td]:[overflow-wrap:anywhere] [&_th]:[overflow-wrap:anywhere] [&_td]:align-top";

function ago(ts: string | null | undefined): string {
  if (!ts) return "—";
  const then = new Date(ts).getTime();
  if (Number.isNaN(then)) return "—";
  const s = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}
const kb = (n: number) => (n >= 1024 ? `${(n / 1024).toFixed(1)}k` : `${n}`);

/** Error text as the page showed it: the server's own message when it sent one, else "HTTP <status>". */
function errMsg(e: unknown): string {
  if (e instanceof ApiError) {
    try {
      const out = JSON.parse(e.body);
      if (out?.error) return String(out.error);
    } catch { /* not JSON */ }
    return `HTTP ${e.status}`;
  }
  return String((e as { message?: string } | null)?.message ?? e);
}

export default function AlgorithmPage() {
  const queryClient = useQueryClient();
  // While an explanation regenerate runs, the page polls faster until the server reports it finished.
  const [regenerating, setRegenerating] = useState(false);
  const regenStartedRef = useRef(0);
  const tabQ = useApi<AlgoData>("/api/algorithm-tab", { refetchInterval: regenerating ? 5000 : REFRESH_MS });
  // The runs: every Algorithm run with its phase and criteria (the same feed the Work board reads).
  const runsQ = useApi<{ algorithms?: RunLite[] }>("/api/algorithm", { refetchInterval: REFRESH_MS });
  const runsSample = sampleOf(runsQ.data);
  // A sampled run says whether it is live in `active` (the shipped body has no session process to probe), so a sample's
  // live runs read live here; the reader's own runs keep the server's `alive` as before (Pulse ISA F67).
  const runs = useMemo(() => {
    const list = runsQ.data?.algorithms ?? [];
    return runsSample ? list.map((r) => ({ ...r, alive: r.alive ?? (r as RunLite & { active?: boolean }).active === true })) : list;
  }, [runsQ.data, runsSample]);
  const evalsQ = useApi<{ suites?: EvalSuiteRow[] }>("/api/evals", { refetchInterval: REFRESH_MS });
  const data: AlgoData | null = tabQ.data ?? null;
  const evals = evalsQ.data ? evalsQ.data.suites ?? [] : null;
  const regressedEvals = evals?.filter((s) => isVerifiedEval(s) && !s.passed).length ?? 0;
  // Sources never set up arrive filled from the shipped sample (Pulse ISA F67, ISC-1325): the eval suites whole, and only
  // the overview part of the chain answer. Each surface that draws one carries its mark.
  const evalsSample = sampleOf(evalsQ.data);
  const summarySample = partSample(tabQ.data, "summary");
  // While the overview is the shipped sample, it also carries a sample card for each shipped chain file (Pulse ISA F67), so
  // "What this does" reads as a filled example instead of a bare setup line; a file it has no card for gets one from its
  // stage. The reader's own cards never come from here.
  const sampleCards = summarySample ? ((data?.summary as { cards?: Record<string, string> } | null)?.cards ?? null) : null;
  // On a first install the chain, its doctrine and its versions are the ones LifeOS ships: those cards say so.
  const template = useTemplateMode();
  // Errors from actions (regenerate) clear on the next good refresh; a failed refresh shows until one succeeds.
  const [actionError, setActionError] = useState<string | null>(null);
  const error = actionError ?? (tabQ.isError ? errMsg(tabQ.error) : null);
  useEffect(() => { if (tabQ.data) setActionError(null); }, [tabQ.data, tabQ.dataUpdatedAt]);
  const [tab, setTab] = useState<TabId>("files");

  // files state
  const [selectedId, setSelectedId] = useState<string>("doctrine");
  const [file, setFile] = useState<FilePayload | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [rawView, setRawView] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [doctrineVersion, setDoctrineVersion] = useState<string | null>(null); // a frozen Algorithm version being read; null = current

  // The regenerate poll is the query's faster refetchInterval; it ends when the server says it is done or after 15 minutes.
  useEffect(() => {
    if (!regenerating || !tabQ.data) return;
    if (tabQ.dataUpdatedAt <= regenStartedRef.current) return;
    if (!tabQ.data.generating || Date.now() - regenStartedRef.current > 15 * 60_000) setRegenerating(false);
  }, [regenerating, tabQ.data, tabQ.dataUpdatedAt]);

  const { refetch: refetchTab } = tabQ;
  const load = useCallback(() => { void refetchTab(); }, [refetchTab]);

  useEffect(() => {
    const h = window.location.hash.replace("#", "");
    if (h === "how") setTab("how");
    else if (h) { setSelectedId(h); setTab("files"); }
  }, []);
  const switchTab = (t: TabId) => {
    setTab(t);
    window.history.replaceState(null, "", t === "files" ? window.location.pathname : "#how");
  };

  const isDoctrine = selectedId === "doctrine";

  // ── file loading ──
  const loadFile = useCallback((id: string, version?: string | null) => {
    setFileLoading(true);
    const qs = version ? `?id=${id}&version=${version}` : `?id=${id}`;
    return queryClient
      .fetchQuery<FilePayload>({ ...apiQuery<FilePayload>(`/api/algorithm-tab/file${qs}`), staleTime: 0 })
      .finally(() => setFileLoading(false));
  }, [queryClient]);

  useEffect(() => {
    if (tab !== "files") return;
    setEditing(false);
    setSaveMsg(null);
    loadFile(selectedId, isDoctrine ? doctrineVersion : null)
      .then(setFile)
      .catch((e) => setSaveMsg(errMsg(e)));
  }, [tab, selectedId, doctrineVersion, isDoctrine, loadFile]);

  const selectedSpec = useMemo(() => data?.chain.find((c) => c.id === selectedId) ?? null, [data, selectedId]);

  const selectFile = (id: string) => {
    if (id !== "doctrine") setDoctrineVersion(null);
    setSelectedId(id);
    setTab("files");
    window.history.replaceState(null, "", `#${id}`);
  };

  // ── saves ──
  const saveInPlace = async () => {
    if (!file) return;
    setSaving(true);
    setSaveMsg(null);
    try {
      const out = await apiFetch<any>("/api/algorithm-tab/file", {
        method: "POST",
        body: JSON.stringify({ id: selectedId, content: draft, expectedMtime: file.mtime }),
      });
      setSaveMsg(`Saved · commit ${out.commit?.detail ?? "n/a"}`);
      setEditing(false);
      const fresh = await loadFile(selectedId);
      setFile(fresh);
      load();
    } catch (e) {
      setSaveMsg(errMsg(e));
    } finally {
      setSaving(false);
    }
  };

  const regenerate = async () => {
    regenStartedRef.current = Date.now();
    setRegenerating(true);
    try {
      // 202 Accepted is the normal answer; a 200 with configured: false says explanations are not set up here.
      const out = await apiFetch<{ configured?: boolean; reason?: string } | undefined>("/api/algorithm-tab/summary/regenerate", { method: "POST" });
      if (out && out.configured === false) setRegenerating(false);
      await refetchTab();
    } catch (e) {
      setActionError(e instanceof ApiError ? errMsg(e).replace(/^HTTP (\d+)$/, "regenerate failed: HTTP $1") : errMsg(e));
      setRegenerating(false);
    }
  };

  const editorClass =
    "w-full h-[65vh] bg-surface-1 border border-line-2 rounded-md p-4 text-[13px] leading-relaxed text-halo font-mono resize-y focus:outline-none focus:border-line-3";

  return (
    <PageShell className="max-w-[1400px]">
      <PageHeader
        icon={Workflow}
        title={
          <span className="flex items-center gap-3">
            Algorithm
            {data && <Pill dim="neutral" className="font-mono">v{data.version}</Pill>}
            {data?.generating && (
              <span className="flex items-center gap-1.5 font-mono text-[12px] text-pewter">
                <RefreshCw className="w-3 h-3 animate-spin" /> refreshing explanations…
              </span>
            )}
          </span>
        }
        subtitle="Every rule, hook, and doctrine file the system thinks with — read it, understand it, edit it. The page keeps itself current: change anything and the explanations regenerate."
        actions={runsSample ? <SampleMark sample={runsSample} /> : undefined}
      />

      {/* The answer first: the live doctrine version on its 31-day ring, and the versions frozen before it. */}
      {data && (
        <div className="grid gap-x-14 gap-y-6 lg:grid-cols-[minmax(0,520px)_minmax(0,1fr)] items-center">
          <VersionRing version={data.version} versions={data.versions} files={data.chain.length} now={Date.now()} />
          <Region name="algo-versions" accent={ACCENT.versions} title="Versions" meta={`${data.versions.length >= 20 ? "20+" : data.versions.length} frozen · immutable`}
            actions={template ? <ShippedMark what="doctrine versions" /> : undefined}>
            {/* One version is one tick: a rule of one reads as a stray glyph, so it waits for a second version. */}
            {data.versions.length > 1 && <TickRule total={Math.min(data.versions.length, 40)} lit={1} label={`${data.versions.length} versions, the current one lit`} />}
            {data.versions.slice(0, 6).map((v, i) => (
              <IndexRow
                key={v.version}
                rank={i === 0 ? 0 : i < 3 ? 1 : 2}
                name={<span className="font-mono">v{v.version}{v.version === data.version ? <span className="ml-3 font-sans text-[12.5px] font-semibold text-hand">current</span> : null}</span>}
                readout={ago(v.mtime)}
              />
            ))}
            {/* A young chain has one or two versions: the card says what a version is and what the chain holds, so it is
                not one row in an empty box. */}
            {data.versions.length < 3 && (
              <div data-versions-young className="flex flex-col gap-3 min-w-0">
                <p className="m-0 text-[13px] leading-snug text-ash">Every edit to the doctrine freezes the text before it as a version you can open and read here; the live one is always on top.</p>
                <MiniTiles name="algo-chain" tiles={[
                  { k: "Files in the chain", v: String(data.chain.length), c: ACCENT.versions },
                  { k: "Rules", v: Math.round(data.chain.reduce((n, c) => n + c.bytes, 0) / 1024) + " KB", c: SERIES[3] },
                  { k: "Stages", v: String(data.stages.filter((s) => data.chain.some((c) => c.stage === s)).length), c: SERIES[2] },
                ]} />
              </div>
            )}
          </Region>
        </div>
      )}

      {/* The runs: every run by phase, its criteria closed against open, and how runs moved week by week. */}
      {/* A sampled band: the page header carries its one action, each card a compact mark, inside the calm-sample scope. */}
      <div data-runs-sample={runsSample ? "" : undefined} data-sampled={runsSample ? "" : undefined} className="contents">
        <RunsBand state={runsQ.isError && !runsQ.data ? "failed" : !runsQ.data ? "loading" : "ready"} runs={runs} now={new Date(runsQ.dataUpdatedAt || Date.now())} sample={runsSample} />
      </div>

      <TabBar
        tabs={TABS}
        active={tab}
        onChange={switchTab}
        right={
          <div className="flex items-center gap-2 font-mono text-[12px] text-pewter">
            <span
              className={error ? "inline-block w-1.5 h-1.5 rounded-full" : "inline-block w-1.5 h-1.5 rounded-full animate-pulse"}
              style={{ background: error ? "var(--err)" : "var(--ok)" }}
            />
            <span className="whitespace-nowrap">{error ? "offline" : data ? `updated ${ago(data.generated_at)}` : "loading…"}</span>
          </div>
        }
      />

      {error && <div className="text-warn text-sm">Couldn&apos;t reach the Algorithm API: {error}</div>}
      {!data && !error && <div className="text-pewter text-sm">Loading…</div>}

      {/* ════ RULES & FILES — the primary surface ════ */}
      {data && tab === "files" && (
        <StageStrip
          parts={stageBytes(data.stages, data.chain, Object.fromEntries(data.stages.map((s) => [s, STAGE_META[s].label])) as Record<Stage, string>)}
          counts={Object.fromEntries(data.stages.map((s) => [s, data.chain.filter((c) => c.stage === s).length]))}
        />
      )}
      {data && tab === "files" && (
        <div className="grid lg:grid-cols-[340px_minmax(0,1fr)] gap-x-12 gap-y-8 items-start">
          {/* ── the chain, grouped ── */}
          <div className="flex flex-col gap-5 min-w-0">
            {data.stages.map((stage) => {
              const files = data.chain.filter((c) => c.stage === stage);
              if (!files.length) return null;
              const meta = STAGE_META[stage];
              return (
                <Region key={stage} name={"stage-" + stage} accent={STAGE_COLOR[stage]} title={meta.label} meta={files.length}>
                  {/* On a phone the stage's one-line description stays in the strip's legend; the list keeps only the files. */}
                  <p className="hidden sm:block text-[12.5px] text-ash leading-snug -mt-2">{meta.desc}</p>
                  <div className="flex flex-col">
                    {files.map((f) => {
                      const isSel = selectedId === f.id;
                      return (
                        <button
                          key={f.id}
                          onClick={() => selectFile(f.id)}
                          aria-current={isSel ? "true" : undefined}
                          className={`relative flex items-center gap-2 min-w-0 text-left pl-3 pr-1 min-h-[30px] transition-colors ${isSel ? "text-hand font-bold text-[15px]" : "text-bone font-medium text-[14px] hover:text-halo"}`}
                          title={f.rel}
                        >
                          <span aria-hidden className="absolute left-0 top-1/2 -translate-y-1/2 w-[3px] rounded-[1px]" style={isSel ? { height: 16, background: "var(--hand)" } : { height: 9, background: STAGE_COLOR[stage] }} />
                          {f.kind === "code" ? <Braces className="w-3.5 h-3.5 shrink-0 text-pewter" /> : <FileText className="w-3.5 h-3.5 shrink-0 text-pewter" />}
                          {/* A long name wraps to a second line instead of ending in an ellipsis. */}
                          <span className="flex-1 min-w-0 py-1 leading-snug [overflow-wrap:anywhere]">{f.name}</span>
                          <span className="font-mono text-[12px] font-normal text-pewter">{kb(f.bytes)}B</span>
                        </button>
                      );
                    })}
                  </div>
                </Region>
              );
            })}
            <p className="text-[12.5px] font-semibold text-pewter leading-snug">
              Markdown saves bump freshness and git-commit in the file&apos;s own repo; hook source is
              syntax-checked before it can reach disk. The Algorithm itself is part of the Constitution: edit it on the Constitution card.
            </p>
          </div>

          {/* ── viewer / editor ── */}
          <div className="flex flex-col gap-3 min-w-0">
            {selectedSpec && (
              <>
                {/* per-file understanding card */}
                <ReadingSurface
                  name="file-summary"
                  eyebrow="What this does"
                  icon={<Sparkles className="w-4 h-4" />}
                  title={selectedSpec.name}
                  meta={selectedSpec.summary ? `generated ${ago(selectedSpec.summary.generated_at)}` : undefined}
                  actions={selectedSpec.summary?.stale ? <Pill dim="warn" title="File changed since this card was written — regenerating on the next pass">refreshing</Pill> : !selectedSpec.summary && summarySample ? <SampleMark sample={summarySample} compact /> : undefined}
                  lead={<div data-literal><span className="text-bone font-semibold">{selectedSpec.role}</span> <span className="block mt-1 text-pewter">Loads: {selectedSpec.loaded}.</span></div>}
                >
                  {selectedSpec.summary ? (
                    <div data-literal className={MD_FLOW}><Md content={selectedSpec.summary.markdown} /></div>
                  ) : summarySample ? (
                    <div data-sample-card data-sampled="" data-literal className={MD_FLOW}>
                      {/* The file below is the real shipped one; only this explanation is the shipped example, and it says so. */}
                      <p className="text-[12.5px] text-pewter">An example explanation that ships with Pulse. The file itself, below, is your own copy.</p>
                      <Md content={sampleCards?.[selectedSpec.id] ?? `This file belongs to the ${STAGE_META[selectedSpec.stage].label.toLowerCase()} stage. ${STAGE_META[selectedSpec.stage].desc} Open it below to read it whole, or edit it in place.`} />
                    </div>
                  ) : data.summary_available === false ? (
                    // No explanation workflow on this install, so no pass will write one: say what turns it on, calmly.
                    <div className="text-[13px] text-ash flex items-center gap-2">
                      <Sparkles className="w-3 h-3 shrink-0 text-pewter" />
                      A plain-language card for each file appears here once explanations are set up on the How It Works tab.
                    </div>
                  ) : (
                    <div className="text-[13px] text-pewter flex items-center gap-2">
                      <RefreshCw className={`w-3 h-3 ${data.generating ? "animate-spin" : ""}`} />
                      {data.generating ? "writing this file's summary…" : "summary not generated yet — it will appear on the next refresh pass"}
                    </div>
                  )}
                </ReadingSurface>

                {/* doctrine version chips */}
                {isDoctrine && (
                  <div className="flex flex-wrap items-end gap-x-4 gap-y-1 border-b border-line-1">
                    <span className="text-[12.5px] font-semibold text-pewter mr-1 pb-1.5">Versions</span>
                    {data.versions.slice(0, 12).map((v) => {
                      const isCurrent = v.version === data.version;
                      const isViewing = doctrineVersion ? v.version === doctrineVersion : isCurrent;
                      return (
                        <button
                          key={v.version}
                          onClick={() => setDoctrineVersion(isCurrent ? null : v.version)}
                          aria-pressed={isViewing}
                          className={`font-mono text-[12.5px] pb-1.5 -mb-px border-b-2 transition-colors ${isViewing ? "text-hand border-[color:var(--hand)]" : isCurrent ? "text-halo border-transparent hover:border-[color:var(--halo)]" : "text-ash border-transparent hover:text-halo"}`}
                          title={`frozen ${ago(v.mtime)}`}
                        >
                          v{v.version}{isCurrent ? " ·current" : ""}
                        </button>
                      );
                    })}
                  </div>
                )}

                <ReadingSurface
                  name="file-reader"
                  eyebrow={isDoctrine ? (doctrineVersion ? "Frozen snapshot" : "Live doctrine") : selectedSpec.kind === "code" ? "Hook source" : "The file"}
                  measure={selectedSpec.kind === "code" || rawView || editing ? "none" : "82ch"}
                  icon={selectedSpec.kind === "code" ? <Braces className="w-4 h-4" /> : <ScrollText className="w-4 h-4" />}
                  title={
                      isDoctrine
                        ? doctrineVersion
                          ? `The Algorithm v${doctrineVersion} — frozen snapshot`
                          : `The Algorithm v${data.version} — live doctrine`
                        : selectedSpec.name
                    }
                    meta={<span data-literal>{file ? `${selectedSpec.rel} · disk ${ago(file.mtime)}` : selectedSpec.rel}</span>}
                    actions={
                      <div className="flex flex-wrap items-center gap-2">
                        {template && <ShippedMark what="rules and files" />}
                        {selectedSpec.kind === "markdown" && !editing && (
                          <Button variant="ghost" size="sm" onClick={() => setRawView(!rawView)} aria-pressed={rawView}>
                            {rawView ? "rendered" : "raw"}
                          </Button>
                        )}
                        {!editing && selectedSpec.editable && !doctrineVersion && !(file && observerHidden(file, "content")) && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => { setDraft(file?.content ?? ""); setEditing(true); setSaveMsg(null); }}
                            disabled={!file}
                          >
                            <Pencil className="w-3 h-3" /> edit
                          </Button>
                        )}
                      </div>
                    }
                >
                  {isDoctrine && doctrineVersion && (
                    <div className="text-[12.5px] font-semibold text-pewter mb-3 flex items-center gap-2">
                      <History className="w-3.5 h-3.5" />
                      Tagged versions are immutable — this is history, not the live file. Select v{data.version} to edit.
                    </div>
                  )}

                  {saveMsg && (
                    <div className="font-mono text-[12.5px] mb-3 flex items-center gap-2" style={{ color: saveMsg.startsWith("Saved") || saveMsg.startsWith("v") ? "var(--ok)" : "var(--warn)" }}>
                      <GitCommitHorizontal className="w-3.5 h-3.5" /> {saveMsg}
                    </div>
                  )}

                  {fileLoading && <div className="text-pewter text-sm">Loading…</div>}

                  {/* Observer mode withholds a file's text and ships no example of it (Pulse ISA F73): the card says so. */}
                  {!editing && file && observerHidden(file, "content") && (
                    <p className="text-[13.5px] text-pewter" data-observer-hidden="">The file's text is hidden while observer mode is on.</p>
                  )}

                  {!editing && file && typeof file.content === "string" && (
                    selectedSpec.kind === "code" || rawView ? (
                      <pre data-literal className="text-[12.5px] leading-relaxed text-bone font-mono whitespace-pre-wrap bg-surface-1 border border-line-1 rounded-md p-4 overflow-x-auto max-h-[70vh] overflow-y-auto">
                        {file.content}
                      </pre>
                    ) : (
                      <div>
                      <div>
                        {/* The scroll area's text fades out (a mask, no painted fill) above a hairline, and the
                            bottom padding lets the last line scroll clear of the fade, so the cut reads as
                            "more below", not a broken page. */}
                        <div data-literal className={`max-h-[70vh] overflow-y-auto overflow-x-hidden pr-2 pb-12 [mask-image:linear-gradient(to_bottom,black_calc(100%-3rem),transparent)] ${MD_FLOW}`}>
                          <Md content={file.content} />
                        </div>
                      </div>
                      <p className="mt-2 text-[12.5px] font-semibold text-pewter">The whole file scrolls inside this card.</p>
                      </div>
                    )
                  )}

                  {editing && (
                    <div className="flex flex-col gap-3">
                      <textarea className={editorClass} value={draft} onChange={(e) => setDraft(e.target.value)} spellCheck={false} />
                      <div className="flex items-center gap-3 flex-wrap">
                        <Button size="sm" onClick={saveInPlace} disabled={saving}>
                          <GitCommitHorizontal className="w-3.5 h-3.5" /> {saving ? "saving…" : "save & commit"}
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => setEditing(false)}>
                          <X className="w-3.5 h-3.5" /> cancel
                        </Button>
                        <span className="text-[12.5px] font-semibold text-pewter">
                          {selectedSpec.kind === "code"
                            ? "Syntax-checked server-side — a hook that doesn't parse never reaches disk. Conflict-guarded (409 if changed on disk)."
                            : "Conflict-guarded: if the file changed on disk since load, the save 409s instead of clobbering."}
                        </span>
                      </div>
                    </div>
                  )}
                </ReadingSurface>
              </>
            )}
          </div>
        </div>
      )}

      {/* ════ HOW IT WORKS ════ */}
      {data && tab === "how" && (
        <>
          <Region name="algo-loop" accent={SERIES[3]} title="The loop — how a message becomes verified work" meta={`${FLOW.length} steps`}>
            {/* The loop as a dial: one sector per step in its colour, as wide as the rule files it reads, beside the steps
                as beaded cards in the same colours. */}
            <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)] gap-6 items-center min-w-0">
              <div className="flex flex-col gap-4 min-w-0">
              <HaloDial
                name="algo-loop"
                parts={FLOW.map((s, i) => ({ key: s.name, label: s.name, value: Math.max(1, s.files.filter((f) => data.chain.some((c) => c.id === f)).length), color: STEP_COLOR[i]! }))}
                centre={FLOW.length}
                sub="steps in the loop"
                note={`${new Set(FLOW.flatMap((s) => s.files)).size} rule files`}
                label={"The loop: " + FLOW.map((s) => s.name).join(", then ")}
              />
              <p className="text-[12.5px] font-semibold text-pewter leading-snug">
                Trivial turns skip straight from Judge to Respond — no ISA, no ceremony. Dynamic range is the design goal:
                seconds on almost nothing, or agents + audits + days, discovered from the work and its evidence gates.
              </p>
              </div>
              {/* A rail with one bead per step; the steps flow left to right on wide screens. */}
              <ol className="grid gap-x-5 gap-y-5 sm:grid-cols-2 list-none m-0 p-0">
                {FLOW.map((step, i) => (
                  <li key={step.name} className="relative flex flex-col min-w-0 pt-4 pl-3 pb-2 border-t-2 rounded-b-md" style={{ borderColor: STEP_COLOR[i], background: `linear-gradient(180deg, ${tint(STEP_COLOR[i]!, 12)}, transparent 80%)` }}>
                    <span aria-hidden className="absolute left-0 -top-[6px] w-[10px] h-[10px] rounded-full border-2" style={{ borderColor: STEP_COLOR[i], background: "var(--midnight)" }} />
                    <div className="flex items-baseline gap-2 min-w-0">
                      <span className="font-mono text-[12px]" style={{ color: STEP_COLOR[i] }}>{String(i + 1).padStart(2, "0")}</span>
                      <span className="text-[15.5px] font-bold text-halo truncate">{step.name}</span>
                    </div>
                    <div className="text-[13px] text-ash mt-1 leading-snug flex-1">{step.desc}</div>
                    <div className="flex flex-wrap gap-x-3 gap-y-1 mt-2">
                      {step.files.map((fid) => {
                        const f = data.chain.find((c) => c.id === fid);
                        return f ? (
                          <button
                            key={fid}
                            onClick={() => selectFile(fid)}
                            className="font-mono text-[12px] text-bone underline decoration-[color:var(--line-2)] underline-offset-[3px] hover:text-halo hover:decoration-[color:var(--line-3)] transition-colors text-left"
                            title={f.rel}
                          >
                            {f.name}
                          </button>
                        ) : null;
                      })}
                    </div>
                  </li>
                ))}
              </ol>
            </div>

          </Region>

          <div className="grid grid-cols-1 xl:grid-cols-2 gap-5 min-w-0">
            <Region name="algo-teeth" accent={ACCENT.teeth} icon={<ShieldCheck className="w-4 h-4" />} title="The teeth" meta={`${data.claims.total} criteria`}>
              <p className="text-[13px] text-ash">{`${data.claims.hook + data.claims.check} of ${data.claims.total} criteria are enforced by a hook or a recorded check`}</p>
              <Teeth claims={data.claims} versions={data.versions.length} version={data.version} />
            </Region>
            {evals && <EvalsGlanceRegion suites={evals} sample={evalsSample} />}
          </div>

          {evals && evals.length > 0 && (
            <Region
                name="algo-evals"
                accent={ACCENT.evals}
                title="Evals — verification suites (elected, not required)"
                meta={<>{evals.length} suites{regressedEvals > 0 ? <> · <span className="text-flare">{regressedEvals} regressed</span></> : null}</>}
            >
              {evalsSample && <SampleMark sample={evalsSample} />}
              <EvalsStrip suites={evals} />
              <p className="text-[12.5px] font-semibold text-pewter mb-4">
                pass^k across trials for the behavioural regression class the Algorithm elects. A suite runs when someone runs it; nothing here fires on a config change.
              </p>
              <EvalSuiteCards suites={evals} />
            </Region>
          )}

          <Region
            name="algo-how"
            accent={SERIES[4]}
            icon={<Sparkles className="w-4 h-4" />}
            title="How this system thinks — plain language, always current"
            meta={data.summary ? `generated ${ago(data.summary.generated_at)} from the live files` : undefined}
            actions={
                <div className="flex items-center gap-2">
                  {summarySample && <SampleMark sample={summarySample} />}
                  {data.summary?.stale && (
                    <Pill dim="warn" title="A chain file changed — the server is regenerating this automatically">refreshing</Pill>
                  )}
                  {data.summary_available !== false && (
                    <Button variant="outline" size="sm" onClick={regenerate} disabled={regenerating || data.generating}>
                      <RefreshCw className={`w-3 h-3 ${regenerating || data.generating ? "animate-spin" : ""}`} />
                      {regenerating || data.generating ? "regenerating…" : "force regenerate"}
                    </Button>
                  )}
                </div>
              }
          >
            {data.summary ? (
              <div data-literal className={MD_FLOW}><Md content={data.summary.markdown} /></div>
            ) : (
              data.summary_available === false ? (
                <EmptyState
                  icon={Sparkles}
                  title="Plain-language explanations are not set up"
                  hint="Once the explanation workflow is added to this install, this panel is written from your live rules and files."
                />
              ) : (
                <EmptyState
                  icon={Sparkles}
                  title="Writing the explanation…"
                  hint="The server generates this automatically from the live chain files. If it hasn't appeared in a few minutes, hit force regenerate."
                />
              )
            )}
          </Region>


        </>
      )}

      {data?.errors && (
        <div className="font-mono text-[12px] text-pewter">degraded probes: {Object.keys(data.errors).join(", ")}</div>
      )}
    </PageShell>
  );
}
