"use client";

import { Suspense } from "react";
import { useApi } from "@/lib/api";
import { useSearchParams } from "next/navigation";
import MarkdownRenderer from "@/components/wiki/MarkdownRenderer";
import WikiMeta from "@/components/wiki/WikiMeta";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import {
  BookOpen,
  Compass,
  Sparkles,
  ArrowRight,
  Folder,
} from "lucide-react";
import Link from "next/link";
import { wikiPageUrl } from "@/lib/wiki-links";
import { fmtDateParts } from "@/lib/time";
import { PageShell, PageHeader, Panel, PanelHeader, StatTile, Pill } from "@/components/ui/chrome";
import { docTitle, isStubDoc, sectionBlurb } from "./doc-titles";
import type { LucideIcon } from "lucide-react";

interface TreeNode {
  label: string;
  slug?: string;
  category?: string;
  children?: TreeNode[];
  count?: number;
}

interface WikiPage {
  slug: string;
  title: string;
  category: string;
  tags?: string[];
  quality?: number | null;
  lastModified: string;
  wordCount: number;
  group?: string;
}

interface WikiIndex {
  tree: TreeNode[];
  recentChanges: WikiPage[];
  stats: { totalSystem: number };
}

interface PageDetail {
  slug: string;
  title: string;
  category: string;
  content: string;
  wordCount: number;
  lastModified: string;
  backlinks: Array<{ slug: string; title: string; category: string }>;
  wikilinks: string[];
  tags?: string[];
  quality?: number | null;
  filePath?: string;
  group?: string;
}

// A Halo entry: a hairline above, words on the room, the rule lights on hover. No box.
const ENTRY_CLASS =
  "group flex flex-col gap-1.5 min-w-0 border-t border-line-1 pt-3 pb-2 transition-colors duration-200 hover:border-line-3";

const START_HERE_SLUGS = [
  {
    slug: "LifeosSystemArchitecture",
    tagline: "The master architecture document — every subsystem in context",
  },
  {
    slug: "LifeOs__LifeOsThesis",
    tagline: "Why LifeOS exists — the Life Operating System thesis",
  },
  {
    slug: "ARCHITECTURE_SUMMARY",
    tagline: "One-page architecture summary — auto-generated, always current",
  },
];

function qualityLabel(quality: number | null | undefined): string | null {
  // null means the page has no rating, and an unrated page says nothing rather than a code on every row (Pulse ISA F67);
  // the scale is 1-10, the same one WikiMeta prints (public issue #2266).
  if (quality == null) return null;
  return `rated ${quality}/10`;
}

/** A page's category in words ("system-doc" reads "System doc"). Pure. */
function categoryWords(category: string): string {
  const s = category.replace(/[-_]+/g, " ").trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : s;
}

function flattenTree(nodes: TreeNode[] | undefined): TreeNode[] {
  if (!nodes) return [];
  const out: TreeNode[] = [];
  for (const n of nodes) {
    out.push(n);
    if (n.children) out.push(...flattenTree(n.children));
  }
  return out;
}

function SectionHeading({ icon: Icon, children, meta }: { icon: LucideIcon; children: React.ReactNode; meta?: React.ReactNode }) {
  return <PanelHeader title={children} icon={Icon} meta={meta} />;
}

function DocsLanding({ data }: { data: WikiIndex }) {
  const documentationNode =
    data.tree.find((n) => n.label.toLowerCase() === "documentation") ?? null;

  const groups: TreeNode[] = documentationNode?.children ?? [];

  const allLeaves = flattenTree(groups).filter((n) => n.slug);

  const slugToNode = new Map<string, TreeNode>();
  for (const leaf of allLeaves) {
    if (leaf.slug) slugToNode.set(leaf.slug, leaf);
  }

  type StartHereEntry = {
    slug: string;
    tagline: string;
    title: string;
    category: string | undefined;
  };

  const startHere: StartHereEntry[] = START_HERE_SLUGS.flatMap((entry) => {
    const node = slugToNode.get(entry.slug);
    if (!node) return [];
    return [{ slug: entry.slug, tagline: entry.tagline, title: node.label, category: node.category }];
  });

  // a moved stub holds a pointer, not documentation, so it never stands in the recent list
  const recent = data.recentChanges.filter((p) => !isStubDoc(p.title));
  const latest = data.recentChanges.map((p) => p.lastModified).filter((t) => Number.isFinite(Date.parse(t))).sort().pop() ?? null;

  return (
    <div className="min-w-0">
      <PageShell>
        <PageHeader
          title="Docs"
          subtitle="LifeOS subsystem architecture, algorithm, and reference"
          icon={BookOpen}
        />

        {/* The answer first: how much documentation there is, in how many sections, and when it last changed. The tiles
            sit on a panel, so they read as one instrument and not as numbers loose on the backdrop (Pulse ISA F67). */}
        <Panel>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-10 gap-y-6">
            <StatTile icon={BookOpen} label="Documents" value={data.stats.totalSystem} />
            <StatTile icon={Folder} label="Sections" value={groups.length} />
            {latest && <StatTile icon={Sparkles} label="Last updated" value={fmtDateParts(latest, { month: "short", day: "numeric" })} />}
          </div>
        </Panel>

        {groups.length === 0 && (
          <EmptyStateGuide
            section="Docs"
            description="The documentation for each LifeOS subsystem (architecture, the algorithm, reference) is listed here, grouped by section. It appears once the documentation folder has pages."
            hideInterview
            daPromptExample="check that my LifeOS documentation is installed"
          />
        )}

        {startHere.length > 0 && (
          <Panel>
            <SectionHeading icon={Sparkles} meta={startHere.length}>Start Here</SectionHeading>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-x-10 gap-y-4">
              {startHere.map((entry) => (
                <Link
                  key={entry.slug}
                  href={wikiPageUrl(entry.category ?? "system-doc", entry.slug)}
                  className={ENTRY_CLASS}
                >
                  <div className="text-[15.5px] font-bold text-halo">{entry.title}</div>
                  <div className="text-[14px] leading-snug text-ash">{entry.tagline}</div>
                  <div className="mt-auto flex items-center gap-3 pt-1.5">
                    <Pill>start here</Pill>
                    <span className="flex items-center gap-1 text-[13px] font-semibold text-ash group-hover:text-halo transition-colors">
                      Open
                      <ArrowRight className="w-3.5 h-3.5 transition-transform group-hover:translate-x-0.5" strokeWidth={1.6} />
                    </span>
                  </div>
                </Link>
              ))}
            </div>
          </Panel>
        )}

        {groups.length > 0 && (
          <Panel>
            {/* no tick rule under the heading: every section was lit, so its ticks said nothing the count does not (F67) */}
            <SectionHeading icon={Compass} meta={groups.length}>Browse by Section</SectionHeading>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-x-10 gap-y-2">
              {groups.map((group) => {
                const firstChild = group.children?.find((c) => c.slug);
                const href =
                  firstChild && firstChild.slug
                    ? wikiPageUrl(firstChild.category ?? "system-doc", firstChild.slug)
                    : "#";

                return (
                  <Link key={group.label} href={href} className={ENTRY_CLASS}>
                    <div className="flex items-baseline justify-between gap-3 min-w-0">
                      <div className="text-[15px] font-bold text-halo truncate">
                        {group.label}
                      </div>
                      {group.count !== undefined && (
                        <span className="font-mono text-[12.5px] text-pewter tabular-nums shrink-0">
                          {group.count}
                        </span>
                      )}
                    </div>
                    {/* the first documents in words; a section whose one document only repeats its name says how many it holds */}
                    <div className="text-[13px] text-ash leading-snug line-clamp-2">
                      {sectionBlurb(group.label, (group.children ?? []).filter((c) => c.slug).map((c) => c.label))
                        ?? <span className="text-pewter">{(group.count ?? 1) === 1 ? "One document" : (group.count ?? 0) + " documents"}</span>}
                    </div>
                  </Link>
                );
              })}
            </div>
          </Panel>
        )}

        {recent.length > 0 && (
          <Panel>
            <SectionHeading icon={Sparkles} meta={Math.min(6, recent.length)}>Recently Updated</SectionHeading>
            <div className="flex flex-col">
              {recent.slice(0, 6).map((page, index) => (
                <Link
                  key={page.slug}
                  href={wikiPageUrl(page.category, page.slug)}
                  className="group flex items-center gap-4 py-2.5 border-b border-line-1 last:border-b-0 hover:border-line-3 transition-colors min-w-0"
                >
                  <span
                    aria-hidden
                    className="block w-[3px] h-[16px] rounded-[1px] shrink-0"
                    style={index === 0 ? { background: "var(--halo)", boxShadow: "0 0 6px color-mix(in srgb, var(--halo) 45%, transparent)" } : { background: index < 3 ? "var(--ash)" : "var(--slate)", height: index < 3 ? 11 : 7 }}
                  />
                  <div className="font-mono text-[13px] text-pewter tabular-nums shrink-0 w-5">
                    {index + 1}
                  </div>
                  <div className="min-w-0 flex-1">
                    {/* a phone wraps the title instead of cutting it; from sm up it holds one line with its full text on hover */}
                    <div title={docTitle(page.title)} className={`break-words sm:truncate ${index === 0 ? "text-[15.5px] font-bold text-halo" : "text-[15px] font-semibold text-bone"}`}>
                      {docTitle(page.title)}
                    </div>
                    <div className="text-[13px] font-semibold text-pewter break-words sm:truncate">
                      {categoryWords(page.category)} · <span className="font-mono font-normal">{page.wordCount.toLocaleString()}</span> words
                      {/* Phone: the date and any rating ride the sub-line so nothing sits on top of the title. */}
                      <span className="sm:hidden"> · <span className="whitespace-nowrap">updated {fmtDateParts(page.lastModified, { month: "short", day: "numeric" })}</span>{qualityLabel(page.quality) ? " · " + qualityLabel(page.quality) : ""}</span>
                    </div>
                  </div>
                  <div className="hidden sm:flex items-center gap-3 shrink-0">
                    <Pill>updated</Pill>
                    <span className="font-mono text-[12.5px] text-ash tabular-nums">
                      {fmtDateParts(page.lastModified, {
                        month: "short",
                        day: "numeric",
                      })}
                    </span>
                  </div>
                  {qualityLabel(page.quality) && (
                    <span className="hidden sm:inline font-mono text-[12.5px] text-ash shrink-0 whitespace-nowrap">
                      {qualityLabel(page.quality)}
                    </span>
                  )}
                </Link>
              ))}
            </div>
          </Panel>
        )}
      </PageShell>
    </div>
  );
}

function DocsPageInner() {
  const searchParams = useSearchParams();
  const docSlug = searchParams.get("doc");
  const isViewing = !!docSlug;

  const { data: indexData, isError: indexError } = useApi<WikiIndex>("/api/wiki", { staleTime: 30_000, enabled: !isViewing });

  const { data: docDetail, isError: docError } = useApi<PageDetail>(isViewing ? `/api/wiki/doc/${encodeURIComponent(docSlug)}` : null);

  if (isViewing && docDetail) {
    return (
      // The document scrolls with the page (no viewport-height panes under the tall shell header).
      // The meta column's own fixed height is released so it runs beside the body; below 1024 px
      // the document and its meta stack: the 224 px column beside the body left a phone almost no reading width.
      <div className="flex items-stretch [&>aside]:h-auto [&>aside]:overflow-visible max-lg:flex-col max-lg:[&>aside]:w-full max-lg:[&>aside]:border-l-0 max-lg:[&>aside]:border-t">
        {/* inline flex: `flex-1` here loses its grow to an unlayered CSS rule and collapses the body to width 0 — inline restores it */}
        <div className="flex-1 p-4 sm:p-6 max-w-4xl" style={{ flex: "1 1 auto", minWidth: 0 }}>
          <MarkdownRenderer content={docDetail.content} />
        </div>
        <WikiMeta
          title={docDetail.title}
          category={docDetail.category}
          tags={docDetail.tags}
          quality={docDetail.quality}
          lastModified={docDetail.lastModified}
          wordCount={docDetail.wordCount}
          backlinks={docDetail.backlinks}
          filePath={docDetail.filePath}
        />
      </div>
    );
  }

  if (!isViewing && indexData) {
    return <DocsLanding data={indexData} />;
  }

  if (isViewing ? docError : indexError) {
    return (
      <div className="flex items-center justify-center py-24 px-6 text-center">
        <div className="text-[14px] font-semibold text-ash">
          {isViewing ? "That document could not be opened." : "The documentation could not be read right now."}{" "}
          {isViewing && <a href="/docs" className="underline underline-offset-4 hover:text-halo">Back to the docs</a>}
        </div>
      </div>
    );
  }

  return (
    <div className="flex items-center justify-center py-24">
      <div className="text-[14px] font-semibold text-pewter">Loading...</div>
    </div>
  );
}

export default function DocsPage() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center py-24">
          <div className="text-[14px] font-semibold text-pewter">Loading...</div>
        </div>
      }
    >
      <DocsPageInner />
    </Suspense>
  );
}
