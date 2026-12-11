// The tabs of /agents, in order (Pulse ISA F41, ISC-760, ISC-761; it supersedes F26's ISC-586 order). Kept out of page.tsx because a Next
// page file may export only its page. Kanban keeps its id `work` and Native and Team keep `dev` and `teams`, so every old
// `?tab=` link opens what it always opened; Unified is new and has its own id.
import { Activity, Code, Layers, SquareKanban, Users } from "lucide-react";
import type { TabSpec } from "@/components/ui/chrome";

export type AgentsTab = "work" | "activity" | "unified" | "dev" | "teams";

export const AGENTS_TABS: TabSpec<AgentsTab>[] = [
  // No dimension beads: these tabs are not life dimensions, and colour on a tab reads as status.
  { id: "work", label: "Kanban", icon: SquareKanban },
  { id: "activity", label: "Activity", icon: Activity },
  // The Dev group, after a pipe: Unified first (both tracks on one clock), then Native (how dev work runs unless the principal says Team), then Team.
  { id: "unified", label: "Unified", icon: Layers, group: "Dev" },
  { id: "dev", label: "Native", icon: Code, group: "Dev" },
  { id: "teams", label: "Team", icon: Users, group: "Dev" },
];

/** The tab a `?tab=` value names, or null for none or anything unknown. */
export function parseTab(search: string): AgentsTab | null {
  const t = new URLSearchParams(search).get("tab");
  return AGENTS_TABS.some((s) => s.id === t) ? (t as AgentsTab) : null;
}
