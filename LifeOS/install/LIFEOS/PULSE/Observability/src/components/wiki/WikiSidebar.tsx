"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";
import { wikiPageUrl, WIKI_GRAPH_URL, WIKI_HEALTH_URL } from "@/lib/wiki-links";
import {
  ChevronRight,
  BookOpen,
  Cpu,
  Layers,
  Server,
  FileText,
  FlaskConical,
  GraduationCap,
  Users,
  Building2,
  Lightbulb,
  Search,
  Network,
  HeartPulse,
  Library,
  BookCopy,
  Sparkles,
  Workflow,
  Folder,
  Compass,
  ShieldCheck,
  Webhook,
  TreePine,
  Zap,
  Bot,
  Heart,
  Database,
  Bell,
  Eye,
  Activity,
  Wrench,
  GitBranch,
  Radio,
  PanelLeftClose,
  PanelLeftOpen,
} from "lucide-react";

interface TreeNode {
  label: string;
  slug?: string;
  category?: string;
  children?: TreeNode[];
  count?: number;
  icon?: string;
}

interface WikiSidebarProps {
  tree: TreeNode[];
  onSearchClick: () => void;
  /** Pulse ISA F17 (ISC-543): when given, the sidebar collapses to a rail and expands again. */
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
}

const CATEGORY_ICONS: Record<string, typeof BookOpen> = {
  // Top-level tree nodes
  "Knowledge Archive": Library,
  Documentation: BookCopy,
  // Documentation groups (one per LIFEOS/DOCUMENTATION/ subfolder + Overview)
  Overview: Compass,
  Agents: Bot,
  Algorithm: Cpu,
  Config: Wrench,
  Delegation: GitBranch,
  Fabric: Layers,
  Feed: Radio,
  Hooks: Webhook,
  LifeOs: Heart,
  Memory: Database,
  Notifications: Bell,
  Observability: Eye,
  Pulse: Activity,
  Security: ShieldCheck,
  Skills: Zap,
  Tools: Server,
  Workflows: TreePine,
  // Memory object types
  People: Users,
  Companies: Building2,
  Ideas: Lightbulb,
  Blogs: FileText,
  Books: BookOpen,
  Research: FlaskConical,
  ISAs: Workflow,
  Lessons: GraduationCap,
  Wisdom: Sparkles,
  // Fallback
  Other: Folder,
};

const CATEGORY_COLORS: Record<string, string> = {
  "Knowledge Archive": "text-dim-health",
  Documentation: "text-dim-rhythms",
  Overview: "text-dim-health",
  Agents: "text-dim-relationships",
  Algorithm: "text-dim-rhythms",
  Config: "text-ash",
  Delegation: "text-dim-money",
  Fabric: "text-dim-relationships",
  Feed: "text-dim-freedom",
  Hooks: "text-dim-money",
  LifeOs: "text-dim-creative",
  Memory: "text-dim-relationships",
  Notifications: "text-dim-money",
  Observability: "text-dim-freedom",
  Pulse: "text-dim-health",
  Security: "text-dim-creative",
  Skills: "text-dim-money",
  Tools: "text-ash",
  Workflows: "text-dim-health",
  People: "text-dim-freedom",
  Companies: "text-dim-money",
  Ideas: "text-dim-relationships",
  Books: "text-dim-creative",
  Research: "text-dim-rhythms",
  ISAs: "text-dim-health",
  Lessons: "text-dim-money",
  Wisdom: "text-dim-relationships",
  Other: "text-pewter",
};

function TreeItem({ node, depth = 0 }: { node: TreeNode; depth?: number }) {
  const [expanded, setExpanded] = useState(false);
  const pathname = usePathname();
  const hasChildren = node.children && node.children.length > 0;
  const Icon = CATEGORY_ICONS[node.label] || FileText;
  const color = CATEGORY_COLORS[node.label] || "text-ash";

  const linkPath = node.slug && node.category
    ? wikiPageUrl(node.category, node.slug)
    : undefined;

  const isActive = linkPath && pathname === linkPath;

  if (hasChildren) {
    return (
      <div>
        <button
          onClick={() => setExpanded(!expanded)}
          className={cn(
            "flex items-center gap-2 w-full px-2 py-1.5 text-[14px] font-semibold rounded-sm transition-colors group",
            "text-bone hover:text-halo"
          )}
          style={{ paddingLeft: `${depth * 12 + 8}px` }}
        >
          <ChevronRight
            className={cn(
              "w-3.5 h-3.5 text-pewter transition-transform shrink-0",
              expanded && "rotate-90"
            )}
          />
          <Icon className={cn("w-3.5 h-3.5 shrink-0", color)} strokeWidth={1.6} />
          <span className="truncate">{node.label}</span>
          {node.count !== undefined && (
            <span className="ml-auto font-mono text-[12px] text-pewter tabular-nums">{node.count}</span>
          )}
        </button>
        {expanded && (
          <div className="mt-0.5">
            {node.children!.map((child, i) => (
              <TreeItem key={child.slug || child.label + i} node={child} depth={depth + 1} />
            ))}
          </div>
        )}
      </div>
    );
  }

  // Leaf node
  return (
    <Link
      href={linkPath || "#"}
      className={cn(
        "flex items-center gap-2 px-2 py-1 text-[13.5px] font-medium rounded-sm transition-colors border-l-2 min-w-0",
        isActive
          ? "text-hand font-bold border-[color:var(--hand)]"
          : "text-ash border-transparent hover:text-halo"
      )}
      style={{ paddingLeft: `${depth * 12 + 8}px` }}
    >
      <span className="w-1 h-1 rounded-full bg-current shrink-0 opacity-40" />
      <span className="truncate">{node.label}</span>
    </Link>
  );
}

export default function WikiSidebar({ tree, onSearchClick, collapsed = false, onToggleCollapsed }: WikiSidebarProps) {
  const pathname = usePathname();
  const graphActive = pathname === WIKI_GRAPH_URL;
  const healthActive = !!pathname?.startsWith(WIKI_HEALTH_URL);

  if (onToggleCollapsed && collapsed) {
    return (
      <aside className="w-11 shrink-0 border-r border-line-1 my-3 self-stretch bg-surface-2 flex flex-col items-center gap-1 py-2" aria-label="Memory sidebar (collapsed)">
        <button
          onClick={onToggleCollapsed}
          title="Show sidebar"
          aria-label="Show sidebar"
          className="p-2 rounded-md text-pewter hover:text-halo transition-colors"
        >
          <PanelLeftOpen className="w-4 h-4" />
        </button>
        <button
          onClick={onSearchClick}
          title="Search (⌘K)"
          aria-label="Search"
          className="p-2 rounded-md text-pewter hover:text-halo transition-colors"
        >
          <Search className="w-4 h-4" />
        </button>
        <Link
          href={WIKI_GRAPH_URL}
          title="Graph"
          aria-label="Graph"
          className={cn("p-2 rounded-md transition-colors", graphActive ? "text-hand" : "text-pewter hover:text-halo")}
        >
          <Network className="w-4 h-4" />
        </Link>
        <Link
          href={WIKI_HEALTH_URL}
          title="Memory health"
          aria-label="Memory health"
          className={cn("p-2 rounded-md transition-colors", healthActive ? "text-hand" : "text-pewter hover:text-halo")}
        >
          <HeartPulse className="w-4 h-4" />
        </Link>
      </aside>
    );
  }

  return (
    // Phone: a fixed 256 px rail leaves ~120 px for the page at 390 (docs, system).
    // Layouts that manage their own narrow state pass onToggleCollapsed and keep
    // full control; for the rest the rail hides below md (⌘K search and the
    // page's own section list stay reachable).
    // bg-surface-2: the near-opaque crystal, so the room's grid floor never runs through the list (ThemeISA HALO-15).
    // The panel is as tall as its list and stays in view as the page scrolls, so it never draws a long empty column
    // beside a tall page (Pulse ISA F67, 1440 dead space on /memory and /system).
    <aside className={cn("w-64 shrink-0 border-r border-line-1 my-3 overflow-y-auto self-start sticky top-3 max-h-[calc(100vh-24px)] rounded-r-md bg-surface-2", !onToggleCollapsed && "hidden md:block")}>
      {/* Search trigger */}
      <div className="p-3 border-b border-line-1 flex items-center gap-2">
        {onToggleCollapsed && (
          <button
            onClick={onToggleCollapsed}
            title="Hide sidebar"
            aria-label="Hide sidebar"
            className="p-1.5 rounded-md text-pewter hover:text-halo transition-colors shrink-0"
          >
            <PanelLeftClose className="w-4 h-4" />
          </button>
        )}
        <button
          onClick={onSearchClick}
          className="flex items-center gap-2 w-full px-1 py-2 text-[13.5px] font-semibold text-ash border-b border-line-2 hover:border-line-3 hover:text-halo transition-colors"
        >
          <Search className="w-3.5 h-3.5" />
          <span>Search...</span>
          <kbd className="ml-auto font-mono text-[12px] text-pewter">
            ⌘K
          </kbd>
        </button>
      </div>

      {/* Graph link — one graph over the whole memory corpus */}
      <div className="px-3 pt-3 pb-1">
        <Link
          href={WIKI_GRAPH_URL}
          aria-current={graphActive ? "page" : undefined}
          className={cn(
            "flex items-center gap-2 px-2 py-1 text-[13.5px] font-medium rounded-sm transition-colors border-l-2 min-w-0",
            graphActive ? "text-hand font-bold border-[color:var(--hand)]" : "text-ash border-transparent hover:text-halo"
          )}
        >
          <Network className="w-3.5 h-3.5" />
          <span>Graph</span>
        </Link>
        {/* Health link — whether memory is updating, healthy and learning (Pulse ISA F59) */}
        <Link
          href={WIKI_HEALTH_URL}
          aria-current={healthActive ? "page" : undefined}
          className={cn(
            "flex items-center gap-2 px-2 py-1 text-[13.5px] font-medium rounded-sm transition-colors border-l-2 min-w-0",
            healthActive ? "text-hand font-bold border-[color:var(--hand)]" : "text-ash border-transparent hover:text-halo"
          )}
        >
          <HeartPulse className="w-3.5 h-3.5" />
          <span>Health</span>
        </Link>
      </div>

      {/* Tree navigation — memory object types render directly, no section
          header (it's all just objects in memory). */}
      <nav className="p-3 space-y-1">
        {(() => {
          const docNodes = tree.filter((n) => n.label === "Documentation");
          const memoryNodes = tree.filter((n) => n.label !== "Documentation");
          return (
            <>
              {docNodes.length > 0 && (
                <div className="mb-3">
                  <div
                    className="text-[12.5px] font-semibold text-pewter px-2 mb-2"
                  >
                    Documentation
                  </div>
                  {docNodes.map((node, i) => (
                    <TreeItem key={node.label + i} node={node} />
                  ))}
                </div>
              )}

              {memoryNodes.map((node, i) => (
                <TreeItem key={node.label + i} node={node} />
              ))}
            </>
          );
        })()}
      </nav>
    </aside>
  );
}
