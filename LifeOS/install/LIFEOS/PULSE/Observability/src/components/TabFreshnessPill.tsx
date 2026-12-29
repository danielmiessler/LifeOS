"use client";

// Universal per-tab freshness pill. Shown in the AppHeader top-right on every
// Pulse tab. Calls /api/tab-freshness?tab=<id> and renders the existing
// FreshnessIndicator. Tab id is inferred from the active pathname; the home /
// route renders the Today page (app/page.tsx), so it shows Today's pill.

import { usePathname } from "next/navigation";
import { useApi } from "@/lib/api";
import { useTemplateMode } from "@/lib/use-template-mode";
import { FreshnessIndicator, type FreshnessData } from "./FreshnessIndicator";

const TAB_FROM_PATH: Array<{ prefix: string; tabId: string }> = [
  { prefix: "/telos", tabId: "telos" },
  { prefix: "/work", tabId: "work" },
  { prefix: "/health", tabId: "health" },
  { prefix: "/finances", tabId: "finances" },
  { prefix: "/business", tabId: "business" },
  { prefix: "/local", tabId: "local" },
  { prefix: "/agents", tabId: "agents" },
  { prefix: "/memory/knowledge", tabId: "knowledge" },
  { prefix: "/memory/health", tabId: "memory-health" },
  { prefix: "/docs", tabId: "docs" },
  { prefix: "/skills", tabId: "skills" },
  { prefix: "/hooks", tabId: "hooks" },
  { prefix: "/workflows", tabId: "workflows" },
  { prefix: "/security", tabId: "security" },
  { prefix: "/risk", tabId: "risk" },
  { prefix: "/performance", tabId: "performance" },
  { prefix: "/today", tabId: "today" },
  { prefix: "/algorithm", tabId: "algorithm" },
  { prefix: "/synapse", tabId: "synapse" },
  { prefix: "/fleet", tabId: "fleet" },
  { prefix: "/hillclimb", tabId: "hillclimb" },
  { prefix: "/replay", tabId: "replay" },
  { prefix: "/campaigns", tabId: "campaigns" },
  { prefix: "/ledger", tabId: "ledger" },
  { prefix: "/gear", tabId: "gear" },
  { prefix: "/atlas", tabId: "atlas" },
  { prefix: "/apps", tabId: "apps" },
  { prefix: "/router", tabId: "router" },
  { prefix: "/usage", tabId: "usage" },
  { prefix: "/velocity", tabId: "velocity" },
  { prefix: "/vigil", tabId: "vigil" },
  { prefix: "/watcher", tabId: "watcher" },
];

function activeTabId(pathname: string | null): string | null {
  if (!pathname) return null;
  if (pathname === "/") return "today";
  for (const m of TAB_FROM_PATH) {
    if (pathname === m.prefix || pathname.startsWith(`${m.prefix}/`)) return m.tabId;
  }
  return null;
}

export function TabFreshnessPill({ className = "" }: { className?: string }) {
  const pathname = usePathname();
  const tabId = activeTabId(pathname);
  const { data: fetched, isError } = useApi<
    FreshnessData & { tabId?: string; perFile?: FreshnessData["perFile"] },
    FreshnessData
  >(tabId ? `/api/tab-freshness?tab=${encodeURIComponent(tabId)}` : null, {
    select: (payload) => ({
      dataDate: payload.dataDate ?? null,
      label: payload.label ?? "",
      daysOld: payload.daysOld ?? null,
      tier: payload.tier ?? "unknown",
      perFile: Array.isArray(payload.perFile) ? payload.perFile : [],
    }),
  });

  // While Pulse draws the shipped template, the tab's files are the template's, dated by the install, so a pill would call
  // invented content "Fresh · today" (Pulse ISA F67); it draws nothing until the reader's own data is there.
  const template = useTemplateMode();
  // A failed read says nothing about the data's age, so it draws nothing rather than a pill that would read "never";
  // nor does a read still on its way.
  if (!tabId || isError || !fetched || template) return null;
  return <FreshnessIndicator freshness={fetched} className={className} compact />;
}
