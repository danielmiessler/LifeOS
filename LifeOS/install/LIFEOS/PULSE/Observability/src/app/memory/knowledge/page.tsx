"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { useApi, apiFetch } from "@/lib/api";
import { useRouter, useSearchParams } from "next/navigation";
import MarkdownRenderer from "@/components/wiki/MarkdownRenderer";
import WikiMeta from "@/components/wiki/WikiMeta";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import { Users, Building2, Lightbulb, Clock, Search, X, FileText, BookOpen, Newspaper, FlaskConical, GraduationCap, Sparkles, Workflow } from "lucide-react";
import Link from "next/link";
import { wikiPageUrl } from "@/lib/wiki-links";
import { fmtDateParts } from "@/lib/time";
import { PageShell, PageHeader, Panel, Pill, type Dim } from "@/components/ui/chrome";
import { TYPE_BY_KEY, FALLBACK_COLOR } from "../graph/cloud-model";
import { Region, Swatch } from "@/app/atlas/atlasMarks";
import { BAND_ACCENT, MemorySystemBand } from "../MemoryMarks";
import SampleMark from "@/components/SampleMark";
import { partSample } from "@/lib/samples";
import { OBSERVER_MASK } from "../../../../../samples/overlay";

/** A kind's colour: the same series colour the graph's cloud draws it in (F44 ISC-982). */
const kindColor = (key: string) => TYPE_BY_KEY[key]?.color ?? FALLBACK_COLOR;

interface WikiPage {
  slug: string;
  title: string;
  category: string;
  tags?: string[];
  quality?: number;
  lastModified: string;
  wordCount: number;
  author?: string;
  source?: string;
  sourceUrl?: string;
  postDate?: string;
}

interface WikiIndex {
  tree: unknown[];
  recentChanges: WikiPage[];
  /** Parts the index files as never set up (Pulse ISA F67): `memory` when no note of the reader's own exists. */
  unavailable?: Record<string, { reason?: string }>;
  /** The memory part drawn from the shipped sample while memory was never set up. */
  memory?: Pick<WikiIndex, "recentChanges" | "stats">;
  stats: {
    totalPages: number;
    totalPeople: number;
    totalCompanies: number;
    totalIdeas: number;
    totalBlogs: number;
    totalBooks: number;
    totalResearch?: number;
    totalIsas?: number;
    totalLessons?: number;
    totalWisdom?: number;
  };
}

interface PageDetail {
  slug: string;
  title: string;
  category: string;
  content: string;
  wordCount: number;
  lastModified: string;
  backlinks: Array<{ slug: string; title: string; category: string }>;
  related?: Array<{ slug: string; title: string; category: string }>;
  wikilinks: string[];
  tags?: string[];
  quality?: number;
  qualityInferred?: boolean;
  rating?: number;
  filePath?: string;
  author?: string;
  source?: string;
  sourceUrl?: string;
  postDate?: string;
}

const CATEGORY_ICONS: Record<string, typeof Users> = {
  person: Users,
  company: Building2,
  idea: Lightbulb,
  blog: Newspaper,
  book: BookOpen,
  research: FlaskConical,
  isa: Workflow,
  lesson: GraduationCap,
  wisdom: Sparkles,
};

const CATEGORY_DIMENSIONS: Record<string, Dim> = {
  identity: "creative",
  voice: "creative",
  mind: "freedom",
  taste: "neutral",
  shape: "rhythms",
  ops: "money",
  domain: "health",
  person: "neutral", // Halo has no purple: people take the neutral bead, not lavender
  company: "money",
  idea: "freedom",
  blog: "creative",
  book: "creative",
  research: "freedom",
  isa: "rhythms",
  lesson: "health",
  wisdom: "freedom",
};

interface SearchHit {
  slug: string;
  title: string;
  category: string;
  excerpt: string;
  score: number;
  author?: string;
  source?: string;
  sourceUrl?: string;
  postDate?: string;
}

const SEARCH_CATEGORY_ICONS: Record<string, typeof FileText> = {
  "system-doc": BookOpen,
  person: Users,
  company: Building2,
  idea: Lightbulb,
  blog: Newspaper,
  book: BookOpen,
  research: FlaskConical,
  isa: Workflow,
  lesson: GraduationCap,
  wisdom: Sparkles,
};

const SEARCH_CATEGORY_LABELS: Record<string, string> = {
  "system-doc": "System",
  person: "People",
  company: "Companies",
  idea: "Ideas",
  blog: "Blogs",
  book: "Books",
  research: "Research",
  isa: "ISAs",
  lesson: "Lessons",
  wisdom: "Wisdom",
};

/* ── The Cortex ring: the archive as one instrument ──
 * The ring is every entry in memory. Each kind is a halo band whose sweep is its real share
 * of the total; neighbouring bands alternate full and 55% weight and are split by a gap, and
 * the kind code inside the ticks names each one (the instrument is white, never a palette).
 * Ticks mark every 5% of the archive, majors at quarters. The kind the list is filtered to
 * is current: its band widens, the rest fall to the 34% past weight, and a chartreuse leader
 * marks it. Geometry from the Halo guide: phi clockwise from twelve. */

const RP = (cx: number, cy: number, r: number, phi: number) =>
  [cx + r * Math.sin((phi * Math.PI) / 180), cy - r * Math.cos((phi * Math.PI) / 180)] as const;
const rarc = (cx: number, cy: number, r: number, a0: number, a1: number) => {
  const [x0, y0] = RP(cx, cy, r, a0), [x1, y1] = RP(cx, cy, r, a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
};

interface RingKind { key: string; code: string; label: string; count: number }

function CortexRing({ kinds, total, active }: { kinds: RingKind[]; total: number; active: string | null }) {
  const C = 200, R = 150;
  const sum = kinds.reduce((s, k) => s + Math.max(0, k.count), 0);
  // entries outside these nine kinds (if any) leave the rest of the ring as an unlit track
  const scale = Math.max(total, sum, 1);
  const GAP = 1.4;
  let acc = 0;
  const bands = kinds.map((k) => {
    const a0 = (acc / scale) * 360;
    acc += Math.max(0, k.count);
    const a1 = (acc / scale) * 360;
    return { ...k, a0, a1, mid: (a0 + a1) / 2, sweep: a1 - a0 };
  });
  const ticks = Array.from({ length: 20 }, (_, i) => ({ phi: i * 18, major: i % 5 === 0 }));
  const anyActive = active !== null;
  return (
    <svg viewBox="0 0 400 400" className="block w-full max-w-[400px] mx-auto" role="img"
      aria-label={`${total.toLocaleString()} entries in memory, ${kinds.filter((k) => k.count > 0).map((k) => `${k.label} ${k.count.toLocaleString()}`).join(", ")}`}>
      {/* the track and the ring */}
      <circle cx={C} cy={C} r={R} fill="none" stroke="var(--lead)" strokeWidth={10} />
      <circle cx={C} cy={C} r={R} fill="none" stroke="var(--halo)" strokeOpacity={0.5} strokeWidth={1.2} />
      {/* one tick per 5% of the archive */}
      {ticks.map((t) => {
        const [a, b] = [RP(C, C, 128, t.phi), RP(C, C, t.major ? 142 : 136, t.phi)];
        return <line key={t.phi} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]}
          stroke={t.major ? "var(--halo)" : "var(--freedom)"} strokeOpacity={t.major ? 1 : 0.34} strokeWidth={t.major ? 2 : 1} />;
      })}
      {/* one band per kind */}
      {bands.filter((b) => b.count > 0).map((b) => {
        const on = active === b.key;
        const op = anyActive ? (on ? 1 : 0.34) : 1;
        const col = kindColor(b.key);
        if (b.sweep >= 359.5) {
          return <circle key={b.key} cx={C} cy={C} r={R} fill="none" stroke={col} strokeOpacity={op} strokeWidth={on ? 16 : 12} />;
        }
        const g = b.sweep > GAP * 2 ? GAP / 2 : 0;
        return (
          <path key={b.key} d={rarc(C, C, R, b.a0 + g, Math.max(b.a0 + g + 0.4, b.a1 - g))} fill="none"
            stroke={col} strokeOpacity={op} strokeWidth={on ? 16 : 12} />
        );
      })}
      {/* kind codes inside the ticks, upright, for bands wide enough to carry one */}
      {bands.map((b) => {
        if (b.sweep < 16) return null;
        const [x, y] = RP(C, C, 112, b.mid);
        return (
          <text key={`c-${b.key}`} x={x} y={y} textAnchor="middle" dominantBaseline="central"
            className="font-mono" fontSize={13} fill={active === b.key ? "var(--halo)" : "var(--ash)"}>{b.code}</text>
        );
      })}
      {/* the current filter: a chartreuse leader out from its band */}
      {bands.map((b) => {
        if (active !== b.key || b.count <= 0) return null;
        const [a, c] = [RP(C, C, R + 9, b.mid), RP(C, C, R + 30, b.mid)];
        return <line key={`h-${b.key}`} x1={a[0]} y1={a[1]} x2={c[0]} y2={c[1]} stroke="var(--hand)" strokeWidth={2.6} strokeLinecap="round" />;
      })}
      {/* the readout */}
      <text x={C} y={198} textAnchor="middle" className="font-sans" fontWeight={300} fontSize={48} fill="var(--halo)">
        {total.toLocaleString()}
      </text>
      <text x={C} y={230} textAnchor="middle" className="font-sans" fontWeight={400} fontSize={17} fill="var(--ash)">
        entries
      </text>
    </svg>
  );
}

function KnowledgeHeroSearch({ totalPages }: { totalPages: number }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const router = useRouter();

  // The search still takes focus on arrival, but without scrolling: a bare autoFocus scrolled
  // the window past the header on a phone, so the page opened on a void with the nav hidden.
  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!query.trim()) {
      setResults([]);
      return;
    }
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const data = await apiFetch<{ results?: SearchHit[] }>(`/api/wiki/search?q=${encodeURIComponent(query)}&limit=40`);
        setResults(data.results || []);
      } catch {
        // ignore
      } finally {
        setLoading(false);
      }
    }, 150);
    return () => clearTimeout(timer);
  }, [query]);

  const grouped = results.reduce<Record<string, SearchHit[]>>((acc, r) => {
    const cat = r.category;
    if (!acc[cat]) acc[cat] = [];
    acc[cat].push(r);
    return acc;
  }, {});

  return (
    <div className="space-y-3">
      {/* the search line: a hairline under the words, brighter while focused */}
      <div className="flex items-center gap-3 pb-3 border-b border-line-2 focus-within:border-line-3 transition-colors">
        <Search className="w-5 h-5 shrink-0 text-ash" strokeWidth={1.6} />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setQuery("");
              inputRef.current?.blur();
            } else if (e.key === "Enter" && results[0]) {
              e.preventDefault();
              router.push(wikiPageUrl(results[0].category, results[0].slug));
            }
          }}
          placeholder={`Search ${totalPages.toLocaleString()} entries — people, companies, ideas, blogs, books…`}
          className="flex-1 min-w-0 bg-transparent outline-none font-sans text-[18px] font-medium text-halo placeholder:text-pewter caret-halo"
        />
        {query && (
          <button
            onClick={() => {
              setQuery("");
              inputRef.current?.focus();
            }}
            className="text-ash hover:text-halo shrink-0 transition-colors"
            aria-label="Clear search"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      {query.trim() && (
        <Panel variant="crystal" className="p-0 overflow-hidden">
          {loading && results.length === 0 && (
            <div className="px-5 py-6 text-[14px] font-semibold text-ash">Searching…</div>
          )}
          {!loading && results.length === 0 && (
            <div className="px-5 py-6 text-[14px] font-semibold text-ash">
              No results for &ldquo;{query}&rdquo;
            </div>
          )}
          {results.length > 0 && (
            <div className="max-h-[60vh] overflow-y-auto">
              {Object.entries(grouped).map(([cat, items]) => {
                const Icon = SEARCH_CATEGORY_ICONS[cat] || FileText;
                const label = SEARCH_CATEGORY_LABELS[cat] || cat;
                return (
                  <div key={cat}>
                    <div className="flex items-center gap-2 px-5 pt-3 pb-1.5 text-[12.5px] font-semibold border-b border-line-1 text-pewter">
                      <Icon className="w-3.5 h-3.5" strokeWidth={1.7} />
                      {label}
                      <span className="ml-auto font-mono text-[12px] font-normal text-pewter">{items.length}</span>
                    </div>
                    {items.map((r) => (
                      <Link
                        key={r.slug + r.category}
                        href={wikiPageUrl(r.category, r.slug)}
                        className="flex flex-col gap-1 px-5 py-2.5 hover:bg-surface-3 transition-colors border-b border-line-1 min-w-0"
                      >
                        <div className="flex items-baseline gap-2 min-w-0">
                          <span className="flex-1 min-w-0 truncate text-[14.5px] font-semibold text-bone">
                            {r.title}
                          </span>
                          {r.author && (
                            <span className="shrink-0 truncate max-w-[200px] text-[13px] font-medium text-ash">
                              {r.author}
                            </span>
                          )}
                        </div>
                        {r.excerpt && (
                          <span className="line-clamp-1 text-[13px] font-medium text-ash">
                            {r.excerpt}
                          </span>
                        )}
                      </Link>
                    ))}
                  </div>
                );
              })}
            </div>
          )}
        </Panel>
      )}
    </div>
  );
}

const MEMORY_CATEGORIES = new Set([
  "person", "company", "idea", "blog", "book", "research", "isa", "lesson", "wisdom",
]);

/** One kind's readout: its name, its count large, its share of every entry as a bar. A button: it filters Recent changes. */
function KindReadout({ label, value, sub, active, onClick }: { label: React.ReactNode; value: number; sub: React.ReactNode; active: boolean; onClick: () => void }) {
  return (
    <button type="button" aria-pressed={active} onClick={onClick}
      className="relative flex flex-col gap-1.5 min-w-0 text-left rounded-md -mx-2 px-2 py-1.5 hover:bg-[color:var(--surface-1)] transition-colors">
      <span aria-hidden className="absolute left-2 top-0 h-[2px] w-8 rounded-full transition-opacity" style={{ background: "var(--hand)", opacity: active ? 1 : 0 }} />
      <span className="text-[12.5px] font-semibold text-pewter">{label}</span>
      <span className="font-sans text-[26px] leading-[30px] font-light tabular-nums text-halo">{value.toLocaleString()}</span>
      <span className="text-[12px] font-mono text-pewter">{sub}</span>
    </button>
  );
}

/** A sample row: the shape of a Recent changes link, opening nothing, since the sample's notes do not exist. */
function SampleRow({ className, children }: { href: string; className?: string; children: React.ReactNode }) {
  return <div data-sample-row className={className}>{children}</div>;
}

function KnowledgeLanding({ data }: { data: WikiIndex }) {
  const [filter, setFilter] = useState<string | null>(null);
  // Memory never set up: the kinds and the newest changes come from the shipped sample, drawn under its mark (Pulse ISA
  // F67). The sample's notes do not exist, so its rows open nothing and the hero search, which searches the real index,
  // stays hidden. The index's own tree, changes and counts keep serving the documentation pages.
  const memSample = partSample(data, "memory");
  const view = memSample && data.memory ? data.memory : { recentChanges: data.recentChanges, stats: data.stats };
  const allEntries = view.recentChanges.filter((p) => MEMORY_CATEGORIES.has(p.category));
  const knowledgeEntries = filter ? allEntries.filter((p) => p.category === filter) : allEntries;

  const isFreshInstall = view.stats.totalPages === 0 || (!!data.unavailable?.memory && !memSample);

  // Halo: the readouts are the instrument, so every numeral is halo; labels and icons tell the kinds apart.
  const kinds = [
    { label: "People", count: view.stats.totalPeople, category: "person", code: "per" },
    { label: "Companies", count: view.stats.totalCompanies, category: "company", code: "com" },
    { label: "Ideas", count: view.stats.totalIdeas, category: "idea", code: "ide" },
    { label: "Blogs", count: view.stats.totalBlogs ?? 0, category: "blog", code: "blg" },
    { label: "Books", count: view.stats.totalBooks ?? 0, category: "book", code: "bok" },
    { label: "Research", count: view.stats.totalResearch ?? 0, category: "research", code: "res" },
    { label: "ISAs", count: view.stats.totalIsas ?? 0, category: "isa", code: "isa" },
    { label: "Lessons", count: view.stats.totalLessons ?? 0, category: "lesson", code: "les" },
    { label: "Wisdom", count: view.stats.totalWisdom ?? 0, category: "wisdom", code: "wis" },
  ];

  return (
    // flows with the page: the window scrolls, so nothing is clipped at the fold
    <div>
      <PageShell>
        <PageHeader
          title="Cortex"
          subtitle="The memory system — everything we know, searchable, browsable, one graph"
          actions={memSample ? <SampleMark sample={memSample} /> : undefined}
        />

        {isFreshInstall && (
          <EmptyStateGuide
            section="Cortex"
            description="Everything the system knows (people, companies, ideas, research, work sessions, lessons and wisdom) appears here, searchable and connected, as notes are written to your MEMORY folder."
            hideInterview
            daPromptExample="help me start my memory archive"
          />
        )}

        {!isFreshInstall && !memSample && <KnowledgeHeroSearch totalPages={view.stats.totalPages} />}

        {/* The ring (the whole archive) beside its readouts, which double as the ring's key and the list filter */}
        {!isFreshInstall && (
        <Region name="memory-kinds" accent={BAND_ACCENT} icon={<Sparkles size={16} />} title="Everything in memory" meta={(typeof view.stats.totalPages === "number" ? view.stats.totalPages.toLocaleString() : OBSERVER_MASK) + " entries in " + kinds.length + " kinds · pick one to filter the changes below"}>
        <div className="grid gap-x-14 gap-y-8 lg:grid-cols-[minmax(0,360px)_minmax(0,1fr)] items-center">
          <CortexRing
            kinds={kinds.map((k) => ({ key: k.category, code: k.code, label: k.label, count: k.count }))}
            total={view.stats.totalPages}
            active={filter}
          />
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-8 gap-y-5 min-w-0">
            {kinds.map(({ label, count, category }) => (
              <KindReadout
                key={label}
                label={<span className="inline-flex items-center gap-1.5"><Swatch color={kindColor(category)} round />{label}</span>}
                value={count}
                sub={
                  <span className="flex items-center gap-2 min-w-0" title={label + ": " + ((count / Math.max(1, view.stats.totalPages)) * 100).toFixed(1) + "% of every entry"}>
                    <span aria-hidden className="block h-[5px] flex-1 rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
                      <span className="block h-full rounded-full" style={{ width: Math.max(2, (count / Math.max(1, view.stats.totalPages)) * 100) + "%", background: kindColor(category) }} />
                    </span>
                    <span className="tabular-nums">{((count / Math.max(1, view.stats.totalPages)) * 100).toFixed(count / Math.max(1, view.stats.totalPages) < 0.01 ? 1 : 0)}%</span>
                  </span>
                }
                active={filter === category}
                onClick={() => setFilter(filter === category ? null : category)}
              />
            ))}
          </div>
        </div>
        </Region>
        )}

        {!isFreshInstall && <MemorySystemBand />}

        {/* Recent changes */}
        {!isFreshInstall && (
        <Region name="memory-recent" accent={BAND_ACCENT} icon={<Clock size={16} />} title="Recent changes" meta={(filter ? kinds.find((x) => x.category === filter)?.label + " · " : "") + Math.min(20, knowledgeEntries.length) + " newest"}
          actions={memSample ? <SampleMark sample={memSample} /> : undefined}>
          <div>
            {knowledgeEntries.slice(0, 20).map((page) => {
              const Icon = CATEGORY_ICONS[page.category] || Lightbulb;
              const dim = CATEGORY_DIMENSIONS[page.category] || "freedom";
              const Row = memSample ? SampleRow : Link;
              return (
                <Row
                  key={page.slug + page.category}
                  href={wikiPageUrl(page.category, page.slug)}
                  className="flex items-center gap-3 min-h-[36px] py-1.5 border-b border-line-1 hover:bg-surface-1 transition-colors group min-w-0"
                >
                  <Icon className="w-4 h-4 shrink-0 text-pewter" strokeWidth={1.6} />
                  <Pill dim={dim} className="shrink-0 w-[76px] sm:w-[84px]">{page.category}</Pill>
                  <span title={page.title} className="truncate min-w-0 flex-1 text-[14.5px] font-semibold text-bone group-hover:text-halo transition-colors">
                    {page.title}
                  </span>
                  {page.author && (
                    <span title={page.author} className="hidden sm:inline shrink-0 truncate max-w-[180px] text-[13px] font-medium text-ash">
                      {page.author}
                    </span>
                  )}
                  <span className="shrink-0 tabular-nums font-mono text-[12.5px] text-pewter">
                    {fmtDateParts(page.lastModified, { month: "short", day: "numeric" })}
                  </span>
                </Row>
              );
            })}
          </div>
        </Region>
        )}
      </PageShell>
    </div>
  );
}

function KnowledgePageInner() {
  const searchParams = useSearchParams();
  const category = searchParams.get("category");
  const slug = searchParams.get("slug");
  const isViewingKnowledge = !!category && !!slug;
  const isViewing = isViewingKnowledge;

  const { data: indexData, isError: indexError } = useApi<WikiIndex>("/api/wiki", { staleTime: 30_000, enabled: !isViewing });

  const { data: knowledgeDetail, isError: detailError } = useApi<PageDetail>(
    isViewingKnowledge ? `/api/wiki/knowledge/${encodeURIComponent(category)}/${encodeURIComponent(slug)}` : null,
  );

  if (isViewingKnowledge && knowledgeDetail) {
    return (
      <div className="flex h-full">
        {/* inline flex: `flex-1` here loses its grow to an unlayered CSS rule and collapses the body to width 0 — inline restores it */}
        <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-6 max-w-4xl" style={{ flex: "1 1 auto", minWidth: 0 }}>
          <MarkdownRenderer content={knowledgeDetail.content} />
        </div>
        <WikiMeta
          title={knowledgeDetail.title}
          category={knowledgeDetail.category}
          tags={knowledgeDetail.tags}
          quality={knowledgeDetail.quality}
          qualityInferred={knowledgeDetail.qualityInferred}
          rating={knowledgeDetail.rating}
          lastModified={knowledgeDetail.lastModified}
          wordCount={knowledgeDetail.wordCount}
          backlinks={knowledgeDetail.backlinks}
          filePath={knowledgeDetail.filePath}
          author={knowledgeDetail.author}
          source={knowledgeDetail.source}
          sourceUrl={knowledgeDetail.sourceUrl}
          postDate={knowledgeDetail.postDate}
          related={knowledgeDetail.related}
        />
      </div>
    );
  }

  if (!isViewing && indexData) {
    return <KnowledgeLanding data={indexData} />;
  }

  if (indexError || detailError) {
    return (
      <div className="flex items-center justify-center h-full p-6 text-center">
        <div className="text-[14px] font-semibold text-ash">
          {detailError ? "That note could not be opened." : "The memory index could not be read right now."}{" "}
          <Link href="/memory/knowledge" className="underline underline-offset-4 hover:text-halo">Back to Cortex</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="flex items-center justify-center h-full">
      <div className="text-[14px] font-semibold text-ash">Loading...</div>
    </div>
  );
}

export default function KnowledgePage() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center h-full">
          <div className="text-[14px] font-semibold text-ash">Loading...</div>
        </div>
      }
    >
      <KnowledgePageInner />
    </Suspense>
  );
}
