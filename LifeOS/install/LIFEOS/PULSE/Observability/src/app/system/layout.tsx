"use client";

import { useEffect, useState } from "react";
import { useApi } from "@/lib/api";
import WikiSidebar from "@/components/wiki/WikiSidebar";
import { openPalette } from "@/lib/palette/events";
import { NARROW_PX, readCollapsed } from "../memory/memory-nav";

interface TreeNode {
  label: string;
  slug?: string;
  category?: string;
  children?: TreeNode[];
  count?: number;
}

export default function LifeosLayout({ children }: { children: React.ReactNode }) {
  // ⌘K is handled globally by CommandPalette (opens WIKI-scoped on this route).
  const { data } = useApi<{ tree: TreeNode[] }>("/api/wiki", { staleTime: 30_000 });

  // Halo at phone width: the 16rem sidebar left the page a 130 px strip, so below 768 px it
  // starts as the rail (the same rule /memory uses). The choice is not remembered here, so a
  // wide screen still opens with the sidebar out, as before.
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    const apply = () => setCollapsed(readCollapsed(null, window.innerWidth));
    apply();
    const mq = window.matchMedia(`(max-width: ${NARROW_PX - 1}px)`);
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);

  // Halo: the section flows with the page. The frame is at least one viewport tall (the floor
  // the app's main element sets), so nothing is clipped at the fold and no void sits under it, and
  // the content pane has no scroll of its own: the window scrolls, the room stays behind.
  return (
    <div className="flex min-h-screen">
      <WikiSidebar
        tree={data?.tree || []}
        onSearchClick={() => openPalette("wiki")}
        collapsed={collapsed}
        onToggleCollapsed={() => setCollapsed((c) => !c)}
      />
      <div className="flex-1 min-w-0 flex flex-col">{children}</div>
    </div>
  );
}
