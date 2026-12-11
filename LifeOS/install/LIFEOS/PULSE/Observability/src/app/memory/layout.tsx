"use client";

// Pulse ISA F17: one layout for the whole Cortex section. The wiki sidebar sits on
// the left of both the graph and the notes, and collapses to a rail.
import { Suspense, useEffect, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { useApi } from "@/lib/api";
import WikiSidebar from "@/components/wiki/WikiSidebar";
import { openPalette } from "@/lib/palette/events";
import { NARROW_PX, readCollapsed, sidebarHidden, writeCollapsed } from "./memory-nav";

interface TreeNode {
  label: string;
  slug?: string;
  category?: string;
  children?: TreeNode[];
  count?: number;
}

const MEMORY_LABELS = new Set([
  "people", "companies", "ideas", "blogs", "books", "research", "isas", "lessons", "wisdom",
]);

function filterMemoryTree(tree: TreeNode[]): TreeNode[] {
  return tree.filter((node) => MEMORY_LABELS.has(node.label?.toLowerCase() ?? ""));
}

function storage(): Storage | null {
  try { return typeof window === "undefined" ? null : window.localStorage; } catch { return null; }
}

function MemoryShell({ children }: { children: React.ReactNode }) {
  // ⌘K is handled globally by CommandPalette (opens WIKI-scoped on /memory/knowledge).
  const pathname = usePathname() ?? "";
  const params = useSearchParams();
  const hidden = sidebarHidden(pathname, new URLSearchParams(params.toString()));
  // /memory/health shows counts only (Pulse ISC-1152), so its sidebar keeps the links and never loads the note titles.
  const healthPage = pathname.startsWith("/memory/health");
  const { data } = useApi<{ tree: TreeNode[] }>(healthPage ? null : "/api/wiki", { staleTime: 30_000 });
  const memoryTree = !healthPage && data?.tree ? filterMemoryTree(data.tree) : [];

  const [collapsed, setCollapsed] = useState(false);
  // Until the viewer picks, the default follows the width as it changes (narrow = collapsed).
  useEffect(() => {
    const apply = () => setCollapsed(readCollapsed(storage(), window.innerWidth));
    apply();
    const mq = window.matchMedia(`(max-width: ${NARROW_PX - 1}px)`);
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);
  const toggle = () => setCollapsed((c) => { writeCollapsed(storage(), !c); return !c; });

  // Halo: the section flows with the page. The frame is at least one viewport tall (the floor
  // the app's main element sets), so nothing is clipped at the fold and no void sits under it, and
  // the content pane has no scroll of its own: the window scrolls, the room stays behind.
  return (
    <div className="flex min-h-screen">
      {/* Below 640 px the graph gives its whole width to the cloud: the rail would take 44 px of a
          390 px phone, and the graph has its own type tabs and the header search. The wiki keeps it. */}
      {!hidden && (
        <div className={pathname.startsWith("/memory/graph") ? "hidden sm:flex" : "flex"}>
          <WikiSidebar
            tree={memoryTree}
            onSearchClick={() => openPalette("wiki")}
            collapsed={collapsed}
            onToggleCollapsed={toggle}
          />
        </div>
      )}
      <div className="flex-1 min-w-0">{children}</div>
    </div>
  );
}

export default function MemoryLayout({ children }: { children: React.ReactNode }) {
  return (
    <Suspense fallback={null}>
      <MemoryShell>{children}</MemoryShell>
    </Suspense>
  );
}
