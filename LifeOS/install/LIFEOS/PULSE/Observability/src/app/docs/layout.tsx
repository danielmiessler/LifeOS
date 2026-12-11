"use client";

import { useEffect, useState } from "react";
import { useApi } from "@/lib/api";
import WikiSidebar from "@/components/wiki/WikiSidebar";
import { openPalette } from "@/lib/palette/events";

interface TreeNode {
  label: string;
  slug?: string;
  category?: string;
  children?: TreeNode[];
  count?: number;
}

function filterDocsTree(tree: TreeNode[]): TreeNode[] {
  return tree.filter((node) => {
    const label = node.label?.toLowerCase() ?? "";
    return label === "documentation";
  });
}

// Halo: on a phone the 256 px sidebar left the docs a 130 px column, so below 768 px it
// starts as the slim rail. The viewer's own choice is remembered (per browser only).
const SIDEBAR_KEY = "pulse.docs.sidebar";
const NARROW_PX = 768;

function readCollapsed(width: number): boolean {
  try {
    const v = window.localStorage.getItem(SIDEBAR_KEY);
    if (v === "collapsed") return true;
    if (v === "open") return false;
  } catch { /* private window or blocked storage: fall back to width */ }
  return width < NARROW_PX;
}

function writeCollapsed(collapsed: boolean): void {
  try { window.localStorage.setItem(SIDEBAR_KEY, collapsed ? "collapsed" : "open"); } catch { /* not remembered; still works */ }
}

export default function DocsLayout({ children }: { children: React.ReactNode }) {
  // ⌘K is handled globally by CommandPalette (opens WIKI-scoped on this route).
  const { data } = useApi<{ tree: TreeNode[] }>("/api/wiki", { staleTime: 30_000 });

  const docsTree = data?.tree ? filterDocsTree(data.tree) : [];

  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    const apply = () => setCollapsed(readCollapsed(window.innerWidth));
    apply();
    const mq = window.matchMedia(`(max-width: ${NARROW_PX - 1}px)`);
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);
  const toggle = () => setCollapsed((c) => { writeCollapsed(!c); return !c; });

  // Halo: the docs scroll with the document, not inside a viewport-height pane. A fixed-height
  // frame under the tall (wrapping) shell header clipped the landing mid-grid and left a band of
  // empty room below it. The sidebar stretches with the content, so its hairline runs the full length.
  return (
    <div className="flex items-stretch min-w-0">
      <WikiSidebar
        tree={docsTree}
        onSearchClick={() => openPalette("wiki")}
        collapsed={collapsed}
        onToggleCollapsed={toggle}
      />
      <div className="flex-1 min-w-0">{children}</div>
    </div>
  );
}
