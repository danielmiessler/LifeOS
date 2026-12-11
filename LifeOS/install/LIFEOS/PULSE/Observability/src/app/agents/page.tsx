"use client";

import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import SystemHealthVitals from "@/components/activity/insights/SystemHealthVitals";
import CapabilityStrip from "@/components/activity/CapabilityStrip";
import IsaDossier from "@/components/activity/IsaDossier";
import { PageShell, TabBar } from "@/components/ui/chrome";
import { AGENTS_TABS, parseTab, type AgentsTab } from "./agents-tabs";

// The tab bodies are the heavy code on this route — WorkBoard pulls framer-motion,
// ObservabilityDashboard pulls the live chart. Loading them eagerly made /agents
// ~8× heavier than any other Pulse page (74 kB route). Split each into its own
// chunk so the shell (vitals + strip + tabs) paints instantly and the active
// tab's code streams in; the inactive tab never downloads until it's opened.
const TabFallback = () => (
  <div className="flex items-center justify-center h-64 text-ink-3 text-sm">Loading…</div>
);
const WorkBoard = dynamic(() => import("@/components/activity/WorkBoard"), {
  ssr: false,
  loading: TabFallback,
});
const ObservabilityDashboard = dynamic(() => import("@/components/activity/ObservabilityDashboard"), {
  ssr: false,
  loading: TabFallback,
});
const TeamsBoard = dynamic(() => import("@/components/teams/TeamsBoard"), {
  ssr: false,
  loading: TabFallback,
});
const DevBoard = dynamic(() => import("@/components/dev/DevBoard"), {
  ssr: false,
  loading: TabFallback,
});
const UnifiedBoard = dynamic(() => import("@/components/unified/UnifiedBoard"), {
  ssr: false,
  loading: TabFallback,
});

// ─── Agents Page ───
//
// The page opens on Unified with no ?tab (Pulse ISA ISC-761, 2026-11-30); Kanban is ?tab=work.
//
// 2026-07-14 redesign: the mode-tab structure (Iterate/Optimize/Loop/Native)
// died with the mode system (retired 2026-07-11). The surfaces, in tab order (F41, 2026-11-27):
//
//   KANBAN   — the board (id `work`): tracked runs as climbs (criteria closing on evidence),
//              untracked sessions as liveness. Data: /api/algorithm.
//   ACTIVITY — the live event layer: every tool call credited to the agent that made it.
//              Data: /api/events/recent.
//   | then the Dev group:
//   UNIFIED  — both tracks at once, Native sessions and Team runs on one clock. Data: /api/dev
//              and /api/teams. ?tab=unified.
//   NATIVE   — (id `dev`) regular work done without a team: a session's main thread
//              and the agents it spawned, drawn with Team Development's own
//              components. Read-only. Data: /api/dev (Pulse ISA F26). ?tab=dev.
//   TEAM — (id `teams`) agent-team runs on the Team track: the lead and members
//              as live cards, the messages between them, decisions, the road to
//              done. Data: /api/teams (Team ISA F2, Pulse ISA F23). Its id stays
//              `teams`, so ?tab=teams opens it as it always has.
//
// Phase visualization doctrine: lifecycle is DERIVED from run data
// (src/lib/lifecycle.ts); nothing here renders declared phase stations.

type Tab = AgentsTab;

/** Put the open tab in the address (`?tab=dev`) without a navigation, so a copied link opens the same tab. */
function writeTab(t: Tab): void {
  const url = new URL(window.location.href);
  if (t === "unified") url.searchParams.delete("tab");
  else url.searchParams.set("tab", t);
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
}

function readTab(): Tab | null {
  return parseTab(window.location.search);
}

// Wall mode: ?wall=lanes | ?wall=spotlight renders one slice of the board with
// no page chrome, for an embedder (Pulse Dashboard) that frames it. Read after
// mount — the static export pre-renders this page with no location.
type Wall = "lanes" | "spotlight" | null;
function readWall(): Wall {
  const w = new URLSearchParams(window.location.search).get("wall");
  return w === "lanes" || w === "spotlight" ? w : null;
}

/** Masks for a tab row that scrolls sideways: the side with more tabs fades out, so the row reads as scrollable. */
const TAB_FADE_CSS = `
.agents-tabs[data-fade-right] > :first-child { mask-image: linear-gradient(to right, black calc(100% - 40px), transparent); }
.agents-tabs[data-fade-left] > :first-child { mask-image: linear-gradient(to right, transparent, black 40px); }
.agents-tabs[data-fade-left][data-fade-right] > :first-child { mask-image: linear-gradient(to right, transparent, black 40px, black calc(100% - 40px), transparent); }
`;

/**
 * Which ends of the tab row hide tabs, kept up to date as the row scrolls or the window resizes. Read from the row
 * itself (the wrapper's first child), so it needs nothing from the shared TabBar.
 */
function useTabFade() {
  const ref = useRef<HTMLDivElement>(null);
  const [fade, setFade] = useState<{ left: boolean; right: boolean }>({ left: false, right: false });
  useEffect(() => {
    const row = ref.current?.firstElementChild;
    if (!(row instanceof HTMLElement)) return;
    const measure = () => {
      const hidden = row.scrollWidth - row.clientWidth;
      setFade({ left: row.scrollLeft > 1, right: hidden - row.scrollLeft > 1 });
    };
    measure();
    row.addEventListener("scroll", measure, { passive: true });
    window.addEventListener("resize", measure);
    // The row's width changes after mount too (web fonts, the strip beside it), so measure again when it does: a fade
    // decided at first paint left the last tab cut at the phone's edge with nothing saying the row scrolls.
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(row);
    let live = true;
    document.fonts?.ready.then(() => live && measure());
    return () => {
      live = false;
      ro?.disconnect();
      row.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    };
  }, []);
  return { ref, fade };
}

export default function AgentsPage() {
  const [tab, setTab] = useState<Tab>("unified");
  const [wall, setWall] = useState<Wall>(null);
  const tabFade = useTabFade();
  useEffect(() => {
    setWall(readWall());
    const t = readTab();
    if (t) setTab(t);
  }, []);

  if (wall) {
    return (
      <div className="fixed inset-0 z-[60] flex flex-col bg-ground" data-wall={wall}>
        <WorkBoard wall={wall} />
      </div>
    );
  }

  return (
    <PageShell fullBleed>
      {/* The full-bleed board keeps its own inner padding (12–16 px); this inset brings every section,
          the kanban included, onto the page gutter: 16 px on a phone, 32 px from sm up. */}
      <div className="flex flex-col flex-1 min-h-0 min-w-0 px-1 sm:px-5">
        {/* The Dossier band: the title row, then the ISA being climbed standing on
            the lit table rim as a tilted glass page, the Criteria panel as its numbered index, and the 24-hour
            clock timing the climb. About 300 px below the title at 1440, so the board still starts high. */}
        {/* F49 (2026-11-28): the health marks ride the title line and the capability chips the tab line, so no text
            band of their own stands between the title and each tab's graphics. */}
        <IsaDossier foldable={tab === "work" || tab === "unified" || tab === "dev" || tab === "teams"} aside={<SystemHealthVitals />} />

        {/* One line of tabs at every width: each label stays whole and, on a phone, the row scrolls sideways inside
            itself instead of wrapping "Team Development" onto a second line. */}
        <div data-agents-tabline className="flex flex-wrap items-end gap-x-6 border-b border-[color:var(--line-1)] shrink-0 min-w-0">
        <div
          ref={tabFade.ref}
          className="agents-tabs shrink-0 min-w-0 max-w-full"
          data-fade-left={tabFade.fade.left ? "" : undefined}
          data-fade-right={tabFade.fade.right ? "" : undefined}
        >
          <TabBar
            className="px-4 pt-3 shrink-0 flex-nowrap overflow-x-auto overflow-y-hidden [scrollbar-width:none] border-b-0"
            tabs={AGENTS_TABS}
            active={tab}
            onChange={(t) => {
              setTab(t);
              writeTab(t);
            }}
          />
          <style>{TAB_FADE_CSS}</style>
        </div>
          <div className="flex min-w-0 flex-1 basis-[320px] px-4">
            <CapabilityStrip inline />
          </div>
        </div>

        {tab === "work" && <WorkBoard />}
        {tab === "activity" && <ObservabilityDashboard />}
        {tab === "unified" && <UnifiedBoard />}
        {tab === "dev" && <DevBoard />}
        {tab === "teams" && <TeamsBoard />}
      </div>
    </PageShell>
  );
}
