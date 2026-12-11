"use client";

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData } from "@tanstack/react-query";
import { useApi } from "@/lib/api";
import { sampleOf } from "@/lib/samples";
import SampleMark from "@/components/SampleMark";
import {
  Zap,
  Bot,
  Layers,
  Workflow,
  Plug,
  Globe,
  Terminal,
  MessageSquare,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

// ─── Capability Strip ───
//
// Top-of-agents-page telemetry: which harness capabilities are actually in
// use — skills, agent dispatches, parallel bursts, orchestrator (Workflow),
// MCP tools, web tools. Fed by /api/capabilities, which parses hook-written
// JSONL (tool-activity, subagent-events). Zero tokens: pure log parsing.
//
// Dynamic pass: chips order themselves by recency —
// whatever fired last leads the strip — fresh use (<2 min) pulses, a
// sparkline carries tool-call volume across the window, and capabilities
// with zero use collapse into one quiet trailing group instead of a row of
// dead zeros. The strip now READS as live ecosystem telemetry.
//
// On an install where no session has ever run, the answer is the shipped sample (Pulse ISA F67): the strip draws its
// chips under the Sample mark, which leads the row.

interface CapabilitiesData {
  generated_at: string;
  window_minutes: number;
  totals: {
    tool_calls: number;
    sessions: number;
    skills: number;
    agent_dispatches: number;
    workflow_runs: number;
    send_messages: number;
    tool_searches: number;
    web_searches: number;
    web_fetches: number;
  };
  skills: Array<{ name: string; count: number }>;
  agents: {
    dispatches: number;
    models: Record<string, number>;
    types: Record<string, number>;
    fanouts: number;
    max_fanout: number;
  };
  parallel: { bursts: number; max_width: number };
  mcp: Array<{ server: string; count: number }>;
  tools: Array<{ name: string; count: number }>;
  /** ms-epoch of the newest event per capability key (server-computed). */
  last_used: Record<string, number>;
  /** Tool-call volume across the window, oldest bucket first. */
  series: { buckets: number[]; bucket_minutes: number };
}

const WINDOWS = [
  { minutes: 60, label: "1h" },
  { minutes: 360, label: "6h" },
  { minutes: 1440, label: "24h" },
];

/** Fresh = fired inside the last 2 minutes — the chip pulses. */
const FRESH_MS = 2 * 60 * 1000;

function agoShort(ts: number): string {
  const min = Math.floor((Date.now() - ts) / 60000);
  if (min < 1) return "now";
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// ─── Sparkline — tool-call volume over the window ───

function Sparkline({ buckets }: { buckets: number[] }) {
  const max = Math.max(...buckets, 1);
  const w = 120;
  const h = 18;
  const step = w / (buckets.length - 1 || 1);
  const points = buckets
    .map((v, i) => `${(i * step).toFixed(1)},${(h - 2 - (v / max) * (h - 4)).toFixed(1)}`)
    .join(" ");
  return (
    <svg width={w} height={h} className="shrink-0 opacity-90" aria-hidden>
      <polyline
        points={points}
        fill="none"
        stroke="var(--ash)"
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      {/* live edge dot — the newest bucket */}
      <circle
        cx={w}
        cy={h - 2 - (buckets[buckets.length - 1] / max) * (h - 4)}
        r="2"
        fill="var(--halo)"
      />
    </svg>
  );
}

interface ChipDef {
  key: string;
  icon: LucideIcon;
  label: string;
  value: string;
  count: number;
  lastUsed: number | null;
  tooltip?: string[];
  /** The value as the tab line shows it (Pulse ISA F49): a bare count; the full value moves into the title. */
  short?: string;
  /** The full value, for the title, when `value` is not it. */
  full?: string;
}

function Chip({ chip, inline = false, off = false }: { chip: ChipDef; inline?: boolean; off?: boolean }) {
  const fresh = chip.lastUsed != null && Date.now() - chip.lastUsed < FRESH_MS;
  const Icon = chip.icon;
  if (inline) {
    const title = [`${chip.label}: ${chip.full ?? chip.value}`, ...(chip.tooltip ?? [])].join("\n");
    return (
      // `off`: the chip does not fit the one line (it wrapped, or alone runs past the line's end); it is counted in "+N" and
      // drawn invisible rather than cut part-way.
      <div data-cap-chip={chip.key} title={title} aria-hidden={off || undefined} className="flex items-center gap-1.5 shrink-0 whitespace-nowrap h-6" style={off ? { visibility: "hidden" } : undefined}>
        {fresh && <span className="w-[5px] h-[5px] rounded-full bg-hand shrink-0" />}
        <Icon className={`w-3.5 h-3.5 shrink-0 ${fresh ? "text-halo" : "text-pewter"}`} strokeWidth={1.6} />
        <span className="text-[12.5px] font-semibold text-ash">{chip.label}</span>
        <span className="text-[12.5px] font-mono text-halo">{chip.short ?? chip.value}</span>
        {chip.lastUsed != null && (
          <span className={`text-[11.5px] font-mono ${fresh ? "text-hand" : "text-pewter"}`}>{agoShort(chip.lastUsed)}</span>
        )}
      </div>
    );
  }
  return (
    <div className="group relative flex items-center gap-1.5 shrink-0 whitespace-nowrap">
      {fresh && <span className="w-[5px] h-[5px] rounded-full bg-hand shrink-0" />}
      <Icon className={`w-3.5 h-3.5 shrink-0 ${fresh ? "text-halo" : "text-pewter"}`} strokeWidth={1.6} />
      <span className="text-[13px] font-semibold text-ash whitespace-nowrap">{chip.label}</span>
      <span className="text-[13px] font-mono whitespace-nowrap text-halo">
        {chip.value}
      </span>
      {chip.lastUsed != null && (
        <span className={`text-[12px] font-mono ${fresh ? "text-hand" : "text-pewter"}`}>
          {agoShort(chip.lastUsed)}
        </span>
      )}
      {chip.tooltip && chip.tooltip.length > 0 && (
        <div className="absolute top-full left-0 mt-1.5 px-2.5 py-1.5 rounded-md glass-raised text-[13px] text-ash opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none z-30 min-w-[160px] max-w-[320px] whitespace-nowrap">
          {chip.tooltip.map((line, i) => (
            <div key={i} className="leading-snug font-mono">
              {line}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function CapabilityStrip({ inline = false }: { inline?: boolean } = {}) {
  const [windowMin, setWindowMin] = useState(60);
  // Inline (the /agents tab line, Pulse ISA F49): one line of chips; any chip that does not fit is hidden whole
  // and counted in a "+N" mark whose title names it, so nothing is cut through its text and nothing is lost.
  const rowRef = useRef<HTMLDivElement>(null);
  const [hidden, setHidden] = useState<string[]>([]);

  // Keeps the previous window's data on screen while a window switch loads, and a failed refetch keeps the last good data.
  const { data: fetched } = useApi<CapabilitiesData>(`/api/capabilities?window=${windowMin}`, {
    refetchInterval: 10000,
    placeholderData: keepPreviousData,
  });
  const data = fetched ?? null;
  const sample = sampleOf(data);

  const { active, quiet } = useMemo(() => {
    if (!data) return { active: [] as ChipDef[], quiet: [] as ChipDef[] };
    const t = data.totals;
    const lu = data.last_used ?? {};
    const modelEntries = Object.entries(data.agents.models);
    const webTotal = t.web_searches + t.web_fetches;

    const chips: ChipDef[] = [
      {
        key: "skills",
        icon: Zap,
        label: "Skills",
        value:
          data.skills.length > 0
            ? `${t.skills} (${data.skills
                .slice(0, 2)
                .map((s) => s.name)
                .join(", ")}${data.skills.length > 2 ? "…" : ""})`
            : "0",
        count: t.skills,
        short: `${t.skills}`,
        lastUsed: lu.skills ?? null,
        tooltip: data.skills.map((s) => `${s.name} ×${s.count}`),
      },
      {
        key: "agents",
        icon: Bot,
        label: "Agents",
        value:
          t.agent_dispatches > 0
            ? `${t.agent_dispatches}${
                modelEntries.length > 0
                  ? ` (${modelEntries.map(([m, c]) => `${m}×${c}`).join(", ")})`
                  : ""
              }`
            : "0",
        count: t.agent_dispatches,
        short: `${t.agent_dispatches}`,
        lastUsed: lu.agents ?? null,
        tooltip: [
          ...modelEntries.map(([m, c]) => `${m} ×${c}`),
          ...(data.agents.max_fanout >= 2 ? [`fan-out max ×${data.agents.max_fanout}`] : []),
        ],
      },
      {
        key: "parallel",
        icon: Layers,
        label: "Parallel",
        value:
          data.parallel.bursts > 0
            ? `${data.parallel.bursts} bursts, max ×${data.parallel.max_width}`
            : "0",
        count: data.parallel.bursts,
        short: `×${data.parallel.max_width}`,
        // Bursts carry no per-event recency; they sort by count among peers.
        lastUsed: null,
        tooltip:
          data.parallel.bursts > 0
            ? [`${data.parallel.bursts} same-second bursts`, `widest ×${data.parallel.max_width}`]
            : undefined,
      },
      {
        key: "workflow",
        icon: Workflow,
        label: "Orchestrator",
        value: `${t.workflow_runs}`,
        count: t.workflow_runs,
        lastUsed: lu.workflow ?? null,
      },
      {
        key: "send_messages",
        icon: MessageSquare,
        label: "Agent msgs",
        value: `${t.send_messages}`,
        count: t.send_messages,
        lastUsed: lu.send_messages ?? null,
      },
      {
        key: "mcp",
        icon: Plug,
        label: "MCP",
        value: data.mcp.length > 0 ? data.mcp.map((m) => m.server).join(", ") : "0",
        count: data.mcp.reduce((s, m) => s + m.count, 0),
        short: data.mcp.length > 1 ? `${data.mcp[0].server} +${data.mcp.length - 1}` : undefined,
        lastUsed: lu.mcp ?? null,
        tooltip: data.mcp.map((m) => `${m.server} ×${m.count}`),
      },
      {
        key: "web",
        icon: Globe,
        label: "Web",
        value: `${webTotal}`,
        count: webTotal,
        lastUsed: lu.web ?? null,
      },
      {
        key: "tools",
        icon: Terminal,
        label: "Tool calls",
        value: `${t.tool_calls} · ${t.sessions} sess`,
        count: t.tool_calls,
        short: `${t.tool_calls.toLocaleString("en-US")}`,
        lastUsed: lu.tool_call ?? null,
        tooltip: data.tools.map((x) => `${x.name} ×${x.count}`),
      },
    ];

    // Recency owns the order: what fired last leads. Recency-less actives
    // (parallel) fall back behind timestamped ones, ordered by volume.
    const active = chips
      .filter((c) => c.count > 0)
      .sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0) || b.count - a.count);
    const quiet = chips.filter((c) => c.count === 0);
    return { active, quiet };
  }, [data]);

  const chipKeys = active.map((x) => x.key).join(",");
  useLayoutEffect(() => {
    if (!inline) return;
    const row = rowRef.current;
    if (!row) return;
    const measure = () => {
      const kids = Array.from(row.querySelectorAll<HTMLElement>("[data-cap-chip]"));
      const box = row.getBoundingClientRect();
      const off = kids.filter((k) => { const b = k.getBoundingClientRect(); return b.top - box.top > 4 || b.right > box.right + 1; }).map((k) => k.dataset.capChip ?? "");
      setHidden((prev) => (prev.join(",") === off.join(",") ? prev : off));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(row);
    return () => ro.disconnect();
  }, [inline, chipKeys]);

  if (!data) return null;

  if (inline) {
    const off = active.filter((x) => hidden.includes(x.key));
    const moreTitle = [
      ...off.map((x) => `${x.label}: ${x.full ?? x.value}`),
      ...(quiet.length > 0 ? [`quiet: ${quiet.map((x) => x.label).join(" · ")}`] : []),
    ].join("\n");
    return (
      <div data-cap-inline className="flex flex-wrap items-center gap-x-4 gap-y-1 min-w-0 flex-1 basis-[320px] pb-1.5 pt-1">
        {/* On a phone the mark takes its own line, so it never narrows the one line the chips share (Pulse ISA F73). */}
        {sample && <span className="inline-flex max-sm:basis-full"><SampleMark sample={sample} compact /></span>}
        {data.series?.buckets?.length > 1 && (
          <span title={`Capabilities: tool calls across the last ${WINDOWS.find((w) => w.minutes === windowMin)?.label}`} className="hidden sm:inline-flex shrink-0">
            <Sparkline buckets={data.series.buckets} />
          </span>
        )}
        <div ref={rowRef} className="flex flex-wrap items-center gap-x-4 h-6 overflow-hidden min-w-0 flex-1 basis-0">
          {active.map((chip) => (
            <Chip key={chip.key} chip={chip} inline off={hidden.includes(chip.key)} />
          ))}
        </div>
        {moreTitle && (
          <span data-cap-more title={moreTitle} className="shrink-0 text-[12px] font-mono text-pewter whitespace-nowrap cursor-help">
            {off.length > 0 ? `+${off.length}` : "quiet"}
          </span>
        )}
        <div className="flex items-center gap-2.5 shrink-0">
          {WINDOWS.map((w) => (
            <button
              key={w.minutes}
              onClick={() => setWindowMin(w.minutes)}
              className={`border-b-2 text-[12.5px] font-mono transition-colors ${
                windowMin === w.minutes
                  ? "text-hand font-bold border-[color:var(--hand)]"
                  : "text-ash border-transparent hover:text-halo"
              }`}
            >
              {w.label}
            </button>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="flex items-center flex-wrap gap-x-5 gap-y-1 px-4 py-1.5 border-b border-line-1 shrink-0 min-w-0">
      <span className="text-[15.5px] font-bold text-halo shrink-0">
        Capabilities
      </span>
      {sample && <SampleMark sample={sample} compact />}

      {data.series?.buckets?.length > 1 && <Sparkline buckets={data.series.buckets} />}

      {active.map((chip) => (
        <Chip key={chip.key} chip={chip} />
      ))}

      {quiet.length > 0 && (
        <span
          className="text-[12.5px] font-semibold text-pewter shrink-0 whitespace-nowrap"
          title="No use inside the selected window"
        >
          quiet: {quiet.map((c) => c.label).join(" · ")}
        </span>
      )}

      {/* Window toggle */}
      <div className="flex items-end gap-3 ml-auto shrink-0">
        {WINDOWS.map((w) => (
          <button
            key={w.minutes}
            onClick={() => setWindowMin(w.minutes)}
            className={`pb-0.5 border-b-2 text-[13px] font-mono transition-colors ${
              windowMin === w.minutes
                ? "text-hand font-bold border-[color:var(--hand)]"
                : "text-ash border-transparent hover:text-halo"
            }`}
          >
            {w.label}
          </button>
        ))}
      </div>
    </div>
  );
}
