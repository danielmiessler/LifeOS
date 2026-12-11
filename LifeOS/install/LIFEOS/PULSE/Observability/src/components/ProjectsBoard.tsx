"use client";

import { useMemo, useState } from "react";
import { ExternalLink, Terminal, FolderClosed, RotateCw, FolderGit2 } from "lucide-react";
import AppsPointer from "@/app/apps/AppsPointer";
import { Panel, Pill, EmptyState } from "@/components/ui/chrome";
import type { Dim } from "@/components/ui/chrome";

/**
 * ProjectsBoard — renders one project group (a tab's worth) from /api/projects.
 * Pure view: the parent owns the fetch and passes the group in. Zero data in this
 * component; every card is derived from the USER source files at request time
 * (code/content separation — nothing about any specific project is hardcoded).
 */

type Badge = "system-of-record" | "sensitive" | "in-design" | "decommissioned" | "concept";

export interface Project {
  name: string;
  rawName: string;
  path: string;
  url: string;
  href: string | null;
  deploy: string;
  stack: string;
  badges: Badge[];
  openSession: boolean;
  /** The project ISA's standing, computed server-side at request time; null when there is no ISA. */
  isa?: ProjectIsa | null;
  /** Only on the Apple Apps group (Pulse ISA F48); /apps draws these apps now (F52), so this board no longer does. */
  app?: AppInfo;
}

export interface AppInfo {
  bundle: string | null;
  platform: "macos" | "ios" | "tvos";
  version: string | null;
  ships: "testflight" | "direct";
  installed: { path: string; version: string | null } | null;
}

/** -1, 0 or 1 by dotted number, or null when either side is not a version (kept for its ISC-900 test). */
export function compareVersions(a: string | null, b: string | null): number | null {
  if (!a || !b || !/^\d+(\.\d+)*$/.test(a) || !/^\d+(\.\d+)*$/.test(b)) return null;
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** (Kept for its ISC-897 test.) The Mac-app part of a deploy cell: the segment labelled app, mac or surfaces when the cell lists several, else the first; label and notes dropped. */
export function installLine(path: string, deploy: string): string {
  const segs = deploy.split(/\s+·\s+/).map((s) => s.trim()).filter(Boolean);
  const labelled = segs.find((s) => /^(app|mac|surfaces)\s/i.test(s));
  const seg = (labelled ?? segs[0] ?? "").replace(/^(app|mac|surfaces)\s+/i, "").replace(/\s*\(.*$/, "").trim();
  return `cd ${path.split(/\s/)[0]} && ${seg}`;
}

export interface ProjectIsa {
  path: string;
  template: string;
  latest: boolean;
  missing: string[];
  stamp: string | null;
  checkup: string | null;
}

/** `2026-10-11 red 5→2` → `Checkup 2026-10-11 · red 5→2`; anything else is shown as-is after "Checkup". */
function checkupLabel(checkup: string | null): string {
  if (!checkup) return "No checkup yet";
  const m = checkup.match(/^(\d{4}-\d{2}-\d{2}) (\S+) (\d+)→(\d+)$/);
  return m ? `Checkup ${m[1]} · ${m[2]} ${m[3]}→${m[4]}` : `Checkup ${checkup}`;
}

/** The two ISA chips on a card: template standing and last checkup. Nothing when there is no ISA. */
function IsaChips({ isa }: { isa: ProjectIsa }) {
  const templateTitle = isa.latest
    ? `Meets ISA template ${isa.template}`
    : `Missing for template ${isa.template}:\n${isa.missing.map((m) => `• ${m}`).join("\n")}`;
  return (
    <div className="flex flex-wrap gap-1.5">
      <Pill dim={isa.latest ? "ok" : "warn"} title={templateTitle} className="shrink-0">
        <span>
          Latest template ({isa.template}): {isa.latest ? "Yes" : "No"}
        </span>
      </Pill>
      <Pill dim="neutral" title={isa.checkup ? `Checkup frontmatter: ${isa.checkup}` : "The ISA has no checkup: key yet"} className="shrink-0">
        <span>{checkupLabel(isa.checkup)}</span>
      </Pill>
    </div>
  );
}

export interface ProjectGroup {
  key: string;
  label: string;
  source: string;
  count: number;
  projects: Project[];
  error?: string;
}

const BADGE_META: Record<Badge, { label: string; dim: Dim }> = {
  "system-of-record": { label: "System of Record", dim: "money" },
  // Halo: flare is for failures only, so a sensitive tag reads amber.
  sensitive: { label: "Sensitive", dim: "warn" },
  "in-design": { label: "In Design", dim: "blue" },
  decommissioned: { label: "Decommissioned", dim: "neutral" },
  concept: { label: "Concept", dim: "relationships" },
};

export default function ProjectsBoard({ group }: { group: ProjectGroup }) {
  const [q, setQ] = useState("");

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return group.projects;
    return group.projects.filter((p) =>
      [p.name, p.stack, p.path, p.url].some((f) => f?.toLowerCase().includes(needle)),
    );
  }, [group, q]);

  // The Apple apps have their own page, /apps (Pulse ISA F52, ISC-964): this tab points there instead of drawing cards.
  if (group.key === "apps") return <AppsPointer count={group.count} />;

  // An empty group used to render a near-blank card that never said what fed it,
  // so there was no way to tell a missing file from an empty one, or to find the
  // file you were supposed to edit (public issue #1792, @waveman2020-sudo).
  // Every group knows its own source path, so the empty state can just say it.
  if (group.projects.length === 0) {
    const sourcePath = `~/.claude/LIFEOS/${group.source}`;
    return (
      <EmptyState
        icon={FolderGit2}
        title={group.error ? `Couldn't read ${group.source}` : `No projects in ${group.label} yet`}
        hint={
          <>
            {group.error ? `${group.error}. ` : ""}
            This board is generated from{" "}
            <code className="font-mono text-[12.5px] text-bone">{sourcePath}</code> — add a row there, or ask your DA to
            &ldquo;add this project to my projects file&rdquo;.
          </>
        }
      />
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="font-mono text-[12px] text-pewter">
          <code className="text-ash">{group.source}</code> · <span className="text-halo">{group.count}</span>
        </div>
        <input
          type="text"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Filter by name, stack, path…"
          className="w-full sm:w-64 px-3 py-1.5 rounded-md bg-surface-1 border border-line-2 text-[14px] font-medium text-halo placeholder:text-pewter focus:outline-none focus:border-line-3"
        />
      </div>

      <div className="grid gap-x-10 gap-y-8 sm:grid-cols-2 xl:grid-cols-3">
        {filtered.map((p, i) => (
          <Panel key={`${p.name}-${i}`} hover className="flex flex-col gap-2 min-w-0">
            {/* Title row */}
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[15.5px] font-bold text-halo truncate" title={p.name}>{p.name}</div>
                {p.href ? (
                  <a
                    href={p.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-mono text-[12.5px] text-ash hover:text-halo mt-0.5 truncate max-w-full"
                  >
                    <ExternalLink className="w-3.5 h-3.5 shrink-0 text-pewter" strokeWidth={1.6} />
                    <span className="truncate min-w-0" title={p.url}>{p.url}</span>
                  </a>
                ) : (
                  p.url && p.url !== "—" && <div className="font-mono text-[12.5px] text-pewter mt-0.5 truncate" title={p.url}>{p.url}</div>
                )}
              </div>
              {p.openSession && (
                <span className="inline-flex items-center gap-1.5 text-[12.5px] font-bold text-hand whitespace-nowrap shrink-0">
                  <RotateCw className="w-3.5 h-3.5" strokeWidth={1.8} />
                  Resume
                </span>
              )}
            </div>

            {/* Badges */}
            {p.badges.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {p.badges.map((b) => (
                  <Pill key={b} dim={BADGE_META[b].dim}>
                    {BADGE_META[b].label}
                  </Pill>
                ))}
              </div>
            )}

            {/* ISA standing — only when the project's path holds an ISA */}
            {p.isa && <IsaChips isa={p.isa} />}

            {/* Stack / description */}
            {p.stack && <div className="text-[14px] font-medium text-ash leading-snug line-clamp-3" title={p.stack}>{p.stack}</div>}

            {/* Path + deploy — sensitive (local paths, deploy commands may carry
                secrets). Observer mode withholds them at the daemon (Pulse ISA F73); data-sensitive is inert. */}
            {(p.path || (p.deploy && p.deploy !== "—")) && (
              <div className="flex flex-col gap-1 mt-auto pt-1 font-mono text-[12px]">
                {p.path && (
                  <div className="flex items-center gap-1.5 text-pewter min-w-0">
                    <FolderClosed className="w-3.5 h-3.5 shrink-0" strokeWidth={1.6} />
                    <code className="truncate" data-sensitive title={p.path}>
                      {p.path}
                    </code>
                  </div>
                )}
                {p.deploy && p.deploy !== "—" && (
                  <div className="flex items-center gap-1.5 text-pewter min-w-0">
                    <Terminal className="w-3.5 h-3.5 shrink-0" strokeWidth={1.6} />
                    <code className="truncate" data-sensitive title={p.deploy}>
                      {p.deploy}
                    </code>
                  </div>
                )}
              </div>
            )}
          </Panel>
        ))}
      </div>
    </div>
  );
}
