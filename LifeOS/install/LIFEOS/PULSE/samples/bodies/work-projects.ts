/**
 * The work-projects source's sample (Pulse ISA F67): a whole /api/projects answer for an install whose projects file holds
 * only the placeholder row. Six invented live projects, three TELOS projects and two retired ones, in the shape the Projects
 * tab of /work draws. Every name, path and address is invented; the hosts are example domains.
 */

type Isa = [latest: boolean, missing: string[], checkupDaysAgo: number | null, verdict: string, from: number, to: number];
type Row = [name: string, slug: string, stack: string, badges: string[], openSession: boolean, isa: Isa | null];

const LIVE: Row[] = [
  ["Garden Planner", "garden-planner", "TS, React, SQLite", ["system-of-record"], true, [true, [], 3, "upgraded", 5, 0]],
  ["Trail Journal", "trail-journal", "Swift, SwiftUI", [], false, [false, ["Test strategy", "Decisions"], 11, "red", 7, 4]],
  ["Recipe Shelf", "recipe-shelf", "TS, Hono, D1", [], true, [true, [], 6, "green", 2, 0]],
  ["Focus Bell", "focus-bell", "Swift, macOS", ["in-design"], false, null],
  ["Weather Window", "weather-window", "TS, Workers", [], false, [false, ["Verification"], null, "", 0, 0]],
  ["Reading Notes", "reading-notes", "Markdown, Bun", ["sensitive"], false, null],
];
const TELOS = ["Small tool, first release", "Sleep and training reset", "Cash buffer"];
const RETIRED: Array<[name: string, slug: string, why: string]> = [
  ["Old Link Saver", "old-link-saver", "Superseded by Reading Notes; data migrated."],
  ["Photo Sorter", "photo-sorter", "Concept only; never built."],
];

function projects(now: Date): Record<string, unknown> {
  const day = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString().slice(0, 10);
  const live = LIVE.map(([name, slug, stack, badges, openSession, isa]) => ({
    name, rawName: `**${name}**`, path: `~/code/${slug}`, url: `${slug}.example.com`, href: `https://${slug}.example.com`,
    deploy: "bun run deploy", stack, badges, openSession,
    isa: isa ? {
      path: `~/code/${slug}/ISA.md`, template: "2.30.0", latest: isa[0], missing: isa[1], stamp: isa[0] ? "2.30.0" : "2.29.0",
      checkup: isa[2] === null ? null : `${day(isa[2])} ${isa[3]} ${isa[4]}→${isa[5]}`,
    } : null,
  }));
  const telos = TELOS.map((name, i) => ({
    name, rawName: `- **PR${i}:** ${name}`, path: "", url: "", href: null, deploy: "", stack: "", badges: [], openSession: false, isa: null,
  }));
  const retired = RETIRED.map(([name, slug, why]) => ({
    name, rawName: `**${name}**`, path: `~/code/${slug}`, url: `${slug}.example.com`, href: null, deploy: "—", stack: why,
    badges: why.startsWith("Concept") ? ["concept"] : ["decommissioned"], openSession: false, isa: null,
  }));
  return {
    count: live.length,
    source: "USER/PROJECTS.md",
    generatedAt: now.toISOString(),
    projects: live,
    groups: [
      { key: "live", label: "Live Apps", source: "USER/PROJECTS.md", count: live.length, projects: live },
      { key: "telos", label: "TELOS", source: "USER/TELOS/TELOS.md § Projects", count: telos.length, projects: telos },
      { key: "retired", label: "Retired", source: "USER/PROJECTS_RETIRED.md", count: retired.length, projects: retired },
    ],
  };
}

export const routes = {
  "/api/projects": projects,
};
