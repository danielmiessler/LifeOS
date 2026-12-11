"use client";
// The views of /books (Pulse ISA F44, ISC-863): the top shelf of starred and rated books drawn as covers, the shelf
// at a glance, the years the books came out, the authors on the shelf more than once, the themes, and every list
// with a spine per book and its books behind an expander. Each view takes its data as props, so
// tests/glow-books.test.tsx renders them without a server; page.tsx only reads /api/books and mounts them.
// Colours are theme variables only (HALO-13): the series palette for accents, the ink ladder for text.
import { createContext, useContext, useState, type ReactNode } from "react";
import { BookOpen, CalendarRange, ChevronDown, ChevronUp, Library, PenLine, Star, Tags, type LucideIcon } from "lucide-react";
import { Panel } from "@/components/ui/chrome";
import SampleMark from "@/components/SampleMark";
import SampleChip from "@/components/SampleChip";
import type { SampleTag } from "@/lib/samples";
import { tint } from "@/app/work/workPalette";
import {
  ACCENT,
  allBooks,
  authorCounts,
  daysSince,
  hashOf,
  listAccent,
  listAnchor,
  summarize,
  themeAccent,
  themeCounts,
  topShelf,
  yearBuckets,
  readYears,
  filterRead,
  type BooksData,
  type ReadBook,
  type ReadingLibrary,
  type ShelfSummary,
  type ShelvedBook,
} from "./booksData";

/** A list with its place on the page, so every view draws it in the same accent. */
interface PlacedList { category: string; books: ShelvedBook[]; accent: string; index: number }

/** Lists of more than this many books draw as their own card with a spine shelf; the rest share one card. */
export const SHORT_LIST = 5;
/** How many books a long list shows before its expander. */
export const LIST_PREVIEW = 10;

const plural = (n: number, one: string, many = one + "s") => n + " " + (n === 1 ? one : many);

/** The expander under every book read: "Show 12 more" when that is the rest, "Show 48 more (112 left)" when it is not. Pure. */
export function showMoreLabel(next: number, left: number): string {
  return next >= left ? "Show " + left + " more" : "Show " + next + " more (" + left + " left)";
}

// ────────── Marks ──────────

/**
 * True while the favourites are the shipped sample: every card drawn from them says Sample in its own header and sits in
 * the calm-sample scope, so a scrolled view still shows the mark (Pulse ISA F67). The page's one action stays in its header.
 */
export const BooksSampled = createContext(false);

/** A coloured section: a glass card with its accent along the top, a faint wash of it, and its heading. */
function Region({ name, accent, title, icon: Icon, meta, children, className, id }: {
  name: string; accent: string; title: ReactNode; icon: LucideIcon; meta?: ReactNode; children: ReactNode; className?: string; id?: string;
}) {
  const sampled = useContext(BooksSampled);
  return (
    <section id={id} data-region={name} data-accent={accent} className={"min-w-0 scroll-mt-28 " + (className ?? "")} {...(sampled ? { "data-sampled": "" } : {})}>
      <Panel
        variant="crystal"
        className="h-full relative flex flex-col gap-4"
        style={{ backgroundImage: "linear-gradient(160deg, " + tint(accent, 10) + ", transparent 55%)", boxShadow: "inset 0 0 0 1px " + tint(accent, 20) }}
      >
        <span aria-hidden className="absolute left-0 right-0 top-0 h-[2px] rounded-t-lg" style={{ background: "linear-gradient(90deg, " + accent + ", " + tint(accent, 0) + ")" }} />
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 min-w-0">
          <span className="flex items-start gap-2.5 min-w-0">
            <Icon className="w-4 h-4 shrink-0 mt-[3px]" strokeWidth={1.8} style={{ color: accent }} />
            <h2 className="text-[17px] leading-[22px] font-bold text-halo min-w-0">{title}</h2>
          </span>
          {(meta || sampled) && (
            <span className="ml-auto flex flex-wrap items-center gap-2 min-w-0">
              {meta && <span className="font-mono text-[12px] text-pewter">{meta}</span>}
              {sampled && <SampleChip className="self-center" />}
            </span>
          )}
        </div>
        {children}
      </Panel>
    </section>
  );
}

/** A word in a colour on a faint wash of it. */
function Capsule({ color, children, title }: { color: string; children: ReactNode; title?: string }) {
  return (
    <span
      title={title}
      className="inline-flex items-center gap-1 rounded-full px-2 py-px text-[12px] font-semibold leading-[18px]"
      style={{ color, backgroundColor: tint(color, 14), boxShadow: "inset 0 0 0 1px " + tint(color, 30) }}
    >
      {children}
    </span>
  );
}

/** A rating out of ten as ten pips, the lit ones in the star colour, and the number. */
export function RatingPips({ rating }: { rating: number | undefined }) {
  if (typeof rating !== "number") return <span className="text-[12.5px] text-pewter">not rated</span>;
  const lit = Math.max(0, Math.min(10, Math.round(rating)));
  return (
    <span data-rating={rating} className="inline-flex items-center gap-2 whitespace-nowrap" title={"Rated " + rating + " out of 10"}>
      <span aria-hidden className="inline-flex gap-[2px]">
        {Array.from({ length: 10 }, (_, i) => (
          <span key={i} className="w-[5px] h-[11px] rounded-[1px]" style={{ background: i < lit ? ACCENT.star : "var(--lead)" }} />
        ))}
      </span>
      <span className="font-mono text-[13px] font-semibold tabular-nums" style={{ color: ACCENT.star }}>
        {rating}<span className="text-pewter font-normal">/10</span>
      </span>
    </span>
  );
}

/** A share as a ring in a colour, the number inside. */
function ShareRing({ part, whole, color, label, size = 56 }: { part: number; whole: number; color: string; label: string; size?: number }) {
  const r = size / 2 - 5, c = 2 * Math.PI * r;
  const frac = whole > 0 ? Math.max(0, Math.min(1, part / whole)) : 0;
  return (
    <svg data-ring={part + "/" + whole} width={size} height={size} viewBox={"0 0 " + size + " " + size} className="shrink-0" role="img" aria-label={label}>
      <title>{label}</title>
      <circle cx={size / 2} cy={size / 2} r={r} fill={tint(color, 8)} stroke={tint(color, 22)} strokeWidth={4} />
      {frac > 0 && (
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={4} strokeLinecap={frac < 1 ? "round" : "butt"}
          strokeDasharray={(frac * c).toFixed(2) + " " + c.toFixed(2)} transform={"rotate(-90 " + size / 2 + " " + size / 2 + ")"} />
      )}
      <text x={size / 2} y={size / 2 + 4.5} textAnchor="middle" fontSize={13} fontWeight={700} fill="var(--halo)" fontFamily="var(--mono)">{part}</text>
    </svg>
  );
}

/** How old the list is: an arc that fills over a year. */
function AgeArc({ days }: { days: number | null }) {
  const r = 6, c = 2 * Math.PI * r;
  const frac = days === null ? 0 : Math.min(1, days / 365);
  return (
    <svg width={15} height={15} viewBox="0 0 16 16" aria-hidden className="shrink-0">
      <circle cx={8} cy={8} r={r} fill="none" stroke="var(--lead)" strokeWidth={2} />
      {frac > 0 && <circle cx={8} cy={8} r={r} fill="none" stroke="var(--ash)" strokeWidth={2} strokeDasharray={(c * frac).toFixed(2) + " " + c.toFixed(2)} transform="rotate(-90 8 8)" />}
    </svg>
  );
}

/** A small book drawn as a cover in its list's colour, with a spine down its left edge. */
function MiniCover({ accent, seed }: { accent: string; seed: string }) {
  const angle = 140 + (hashOf(seed) % 50);
  return (
    <span aria-hidden className="relative shrink-0 w-[22px] h-[32px] mt-0.5 rounded-[2px_4px_4px_2px]"
      style={{ backgroundImage: "linear-gradient(" + angle + "deg, " + tint(accent, 55) + ", " + tint(accent, 20) + ")", boxShadow: "inset 0 0 0 1px " + tint(accent, 50) }}>
      <span className="absolute left-0 top-0 bottom-0 w-[4px] rounded-l-[2px]" style={{ background: tint(accent, 85) }} />
    </span>
  );
}

// ────────── Header ──────────

export function BooksHeaderStats({ summary, lastUpdated, now }: { summary: ShelfSummary; lastUpdated: string | null; now: number }) {
  const days = daysSince(lastUpdated, now);
  const stats: Array<{ k: string; v: string; c: string }> = [
    { k: "books", v: String(summary.total), c: ACCENT.shelf },
    { k: "lists", v: String(summary.lists), c: ACCENT.overview },
  ];
  if (summary.canon) stats.push({ k: "starred", v: String(summary.canon), c: ACCENT.star });
  if (summary.rated) stats.push({ k: "rated", v: summary.rated + (summary.avgRating !== null ? " · avg " + summary.avgRating : ""), c: ACCENT.authors });
  return (
    <div data-header-stats={stats.length} className="flex flex-wrap items-center gap-x-4 gap-y-1.5 font-mono text-[12.5px]">
      {stats.map((s) => (
        <span key={s.k} data-header-stat={s.k} className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <span aria-hidden className="w-1.5 h-1.5 rounded-full" style={{ background: s.c, boxShadow: "0 0 6px " + tint(s.c, 60) }} />
          <span className="text-pewter">{s.k}</span>
          <span className="text-halo font-semibold">{s.v}</span>
        </span>
      ))}
      {lastUpdated && (
        <span data-header-stat="updated" className="inline-flex items-center gap-1.5 whitespace-nowrap" title={days === null ? undefined : days + " days ago"}>
          <AgeArc days={days} />
          <span className="text-pewter">updated</span>
          <span className="text-halo font-semibold">{lastUpdated}</span>
        </span>
      )}
    </div>
  );
}

// ────────── Top shelf ──────────

/** One starred or rated book as a cover, with its rating, list and themes under it. */
function BookCover({ book, accent }: { book: ShelvedBook; accent: string }) {
  const angle = 135 + (hashOf(book.title) % 50);
  return (
    <figure data-cover={book.title} className="m-0 flex flex-col gap-2.5 min-w-0 w-full max-w-[240px] mx-auto">
      <div className="relative flex flex-col justify-between gap-4 min-h-[188px] rounded-[3px_10px_10px_3px] pl-5 pr-3 pt-3.5 pb-3"
        style={{
          backgroundImage: "linear-gradient(" + angle + "deg, " + tint(accent, 40) + ", " + tint(accent, 12) + " 78%)",
          boxShadow: "inset 0 0 0 1px " + tint(accent, 45) + ", 0 12px 20px -14px " + tint(accent, 80),
        }}>
        <span aria-hidden className="absolute left-0 top-0 bottom-0 w-[7px] rounded-l-[3px]" style={{ background: tint(accent, 80) }} />
        <span aria-hidden className="absolute left-[10px] top-0 bottom-0 w-px" style={{ background: tint(accent, 50) }} />
        {book.canonical && (
          <span className="absolute top-2.5 right-2.5 inline-flex" title="Starred: one of the favourites">
            <Star className="w-4 h-4" strokeWidth={1.6} fill="currentColor" style={{ color: ACCENT.star }} />
          </span>
        )}
        <div className={"flex flex-col gap-2 min-w-0 " + (book.canonical ? "pr-5" : "")}>
          <span aria-hidden className="h-[2px] w-7 rounded" style={{ background: accent }} />
          <span className="text-[15.5px] font-bold leading-[1.22] text-halo">{book.title}</span>
        </div>
        <div className="flex flex-col gap-0.5 min-w-0">
          <span aria-hidden className="h-px w-full" style={{ background: tint(accent, 40) }} />
          {book.author && <span className="pt-1 text-[13px] font-semibold leading-snug text-bone">{book.author}</span>}
          {typeof book.year === "number" && <span className="font-mono text-[12px] text-ash">{book.year}</span>}
        </div>
      </div>
      <figcaption className="flex flex-col gap-1.5 min-w-0">
        <RatingPips rating={book.rating} />
        {book.note && <span className="text-[13px] leading-snug text-ash">{book.note}</span>}
        {(book.themes?.length ?? 0) > 0 && (
          <span className="text-[12.5px] leading-snug text-pewter">{book.themes!.join(" · ")}</span>
        )}
      </figcaption>
    </figure>
  );
}

export function TopShelf({ books, accentOf, summary }: { books: ShelvedBook[]; accentOf: (b: ShelvedBook) => string; summary: ShelfSummary }) {
  const meta = [summary.canon ? plural(summary.canon, "starred", "starred") : null, summary.rated ? summary.rated + " rated" : null].filter(Boolean).join(" · ");
  return (
    <Region name="top-shelf" accent={ACCENT.shelf} title="Top shelf" icon={Star} meta={meta || undefined}>
      {books.length === 0 ? (
        <p className="text-[14px] text-ash">No book is starred or rated yet, so the top shelf is empty. Every list is below.</p>
      ) : (
        <>
          <p className="text-[13.5px] leading-snug text-ash -mt-1">The starred books first, then the rated ones, highest rating first. Each cover is drawn in the colour of its list.</p>
          <div data-top-shelf={books.length} className="grid gap-x-4 gap-y-5" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))" }}>
            {books.map((b) => <BookCover key={b.title + "|" + (b.author ?? "")} book={b} accent={accentOf(b)} />)}
          </div>
        </>
      )}
    </Region>
  );
}

// ────────── The shelf at a glance ──────────

/** The lists as one ring, a segment each as long as its share of the books, the total inside. */
function ListDonut({ lists, total }: { lists: PlacedList[]; total: number }) {
  const size = 124, sw = 13, r = size / 2 - sw / 2 - 1, c = 2 * Math.PI * r;
  const sum = lists.reduce((s, l) => s + l.books.length, 0);
  const gap = lists.length > 1 ? 2.5 : 0;
  let at = 0;
  const label = "The lists: " + lists.map((l) => l.category + " " + l.books.length).join(", ");
  return (
    <svg data-donut={lists.length} width={size} height={size} viewBox={"0 0 " + size + " " + size} role="img" aria-label={label} className="shrink-0">
      <title>{label}</title>
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--lead)" strokeWidth={sw} />
      {sum > 0 && lists.map((l) => {
        const len = (l.books.length / sum) * c;
        const seg = (
          <circle key={l.category} cx={size / 2} cy={size / 2} r={r} fill="none" stroke={l.accent} strokeWidth={sw}
            strokeDasharray={Math.max(0.5, len - gap).toFixed(2) + " " + c.toFixed(2)} strokeDashoffset={(-at).toFixed(2)}
            transform={"rotate(-90 " + size / 2 + " " + size / 2 + ")"} />
        );
        at += len;
        return seg;
      })}
      <text x={size / 2} y={size / 2 + 3} textAnchor="middle" fontSize={26} fontWeight={300} fill="var(--halo)">{total}</text>
      <text x={size / 2} y={size / 2 + 20} textAnchor="middle" fontSize={12} fill="var(--pewter)" fontFamily="var(--mono)">books</text>
    </svg>
  );
}

/** The rated books by their rating, highest first. */
export function ratingSpread(books: readonly ShelvedBook[]): Array<{ rating: number; books: ShelvedBook[] }> {
  const by = new Map<number, ShelvedBook[]>();
  for (const b of books) if (typeof b.rating === "number") by.set(b.rating, [...(by.get(b.rating) ?? []), b]);
  return [...by.entries()].sort((a, b) => b[0] - a[0]).map(([rating, books]) => ({ rating, books }));
}

export function ShelfOverview({ lists, summary, books }: { lists: PlacedList[]; summary: ShelfSummary; books: ShelvedBook[] }) {
  const max = Math.max(1, ...lists.map((l) => l.books.length));
  const spread = ratingSpread(books);
  const most = Math.max(1, ...spread.map((s) => s.books.length));
  return (
    <Region name="overview" accent={ACCENT.overview} title="The shelf" icon={Library} meta={plural(lists.length, "list")}>
      <div className="flex flex-wrap items-center gap-4 min-w-0">
        <ListDonut lists={lists} total={summary.total} />
        <dl className="grid grid-cols-[auto_auto] items-baseline gap-x-2.5 gap-y-1.5 min-w-0">
          {[
            { n: String(summary.canon), k: "starred", c: ACCENT.star },
            { n: String(summary.rated), k: "rated", c: ACCENT.authors },
            ...(summary.avgRating !== null ? [{ n: String(summary.avgRating), k: "avg rating", c: ACCENT.star }] : []),
            { n: String(summary.authors), k: "authors", c: ACCENT.years },
          ].map((s) => (
            <div key={s.k} data-shelf-stat={s.k} className="contents">
              <dt className="text-right font-mono text-[18px] font-semibold leading-none tabular-nums" style={{ color: s.c }}>{s.n}</dt>
              <dd className="text-[13px] text-ash whitespace-nowrap">{s.k}</dd>
            </div>
          ))}
        </dl>
      </div>
      <ul className="flex flex-col gap-2 min-w-0">
        {lists.map((l) => (
          <li key={l.category} data-legend={l.category} className="min-w-0">
            <a href={"#" + listAnchor(l.category)} className="group flex items-start gap-2 min-w-0">
              <span aria-hidden className="w-2.5 h-2.5 mt-[5px] rounded-sm shrink-0" style={{ background: l.accent }} />
              <span className="flex-1 min-w-0 flex flex-col gap-1">
                <span className="flex items-start justify-between gap-2 min-w-0">
                  <span className="text-[13.5px] leading-snug text-bone group-hover:text-halo">{l.category}</span>
                  <span className="font-mono text-[12.5px] text-halo tabular-nums shrink-0">{l.books.length}</span>
                </span>
                <span aria-hidden className="block h-[4px] rounded-full w-full" style={{ background: "var(--lead)" }}>
                  <span className="block h-full rounded-full" style={{ width: Math.max(3, (l.books.length / max) * 100) + "%", background: l.accent }} />
                </span>
              </span>
            </a>
          </li>
        ))}
      </ul>
      {spread.length > 0 && (
        <div data-ratings={spread.length} className="flex flex-col gap-2 pt-3 border-t border-[color:var(--line-1)] min-w-0">
          <span className="text-[12.5px] font-semibold text-pewter">How the rated books scored</span>
          {spread.map((s) => (
            <div key={s.rating} data-rating-row={s.rating} className="grid grid-cols-[34px_minmax(0,1fr)] gap-x-2.5 gap-y-1 items-center min-w-0">
              <span className="font-mono text-[13px] font-semibold tabular-nums" style={{ color: ACCENT.star }}>{s.rating}<span className="text-pewter font-normal text-[12px]">/10</span></span>
              <span className="flex items-center gap-2 min-w-0">
                <span aria-hidden className="h-[8px] rounded-full" style={{ width: Math.max(6, (s.books.length / most) * 70) + "%", background: "linear-gradient(90deg, " + ACCENT.star + ", " + tint(ACCENT.star, 55) + ")" }} />
                <span className="font-mono text-[12.5px] text-halo tabular-nums shrink-0">{s.books.length}</span>
              </span>
              <span className="col-start-2 text-[12.5px] leading-snug text-ash">{s.books.map((b) => b.title).join(" · ")}</span>
            </div>
          ))}
        </div>
      )}
    </Region>
  );
}

// ────────── Across the years ──────────

export function YearsCard({ books, lists, summary }: { books: ShelvedBook[]; lists: PlacedList[]; summary: ShelfSummary }) {
  const buckets = yearBuckets(books);
  const max = Math.max(1, ...buckets.map((b) => b.books.length));
  const listOf = (b: ShelvedBook) => lists.find((l) => l.category === b.lists[0]);
  return (
    <Region name="years" accent={ACCENT.years} title="Across the years" icon={CalendarRange} meta="by decade">
      {buckets.length === 0 ? (
        <p className="text-[14px] text-ash">No book on the list has a year yet.</p>
      ) : (
        <div data-years={buckets.length} className="flex-1 flex flex-col gap-1.5 min-h-[190px]">
          <div className="flex-1 flex items-stretch gap-1.5">
            {buckets.map((bk) => {
              const parts = lists.map((l) => ({ l, n: bk.books.filter((b) => listOf(b) === l).length })).filter((p) => p.n > 0);
              const words = bk.books.length + " from the " + (bk.from === -Infinity ? "years before 1900" : bk.from + "s");
              return (
                <div key={bk.key} data-bucket={bk.key} className="flex-1 min-w-0 flex flex-col items-center justify-end gap-1" title={words}>
                  <span className="font-mono text-[12px] text-halo tabular-nums">{bk.books.length}</span>
                  <div className="w-full max-w-[38px] flex flex-col-reverse rounded-t-[3px] overflow-hidden" style={{ height: "calc((100% - 22px) * " + Math.max(0.03, bk.books.length / max).toFixed(3) + ")", minHeight: 5 }}
                    role="img" aria-label={words}>
                    {parts.map((p) => <span key={p.l.category} style={{ flexGrow: p.n, background: p.l.accent }} />)}
                  </div>
                </div>
              );
            })}
          </div>
          <div aria-hidden className="h-px w-full" style={{ background: "var(--line-2)" }} />
          <div className="flex gap-1.5">
            {buckets.map((bk) => (
              <span key={bk.key} className="flex-1 min-w-0 text-center font-mono text-[12px] text-pewter whitespace-nowrap">{bk.label}</span>
            ))}
          </div>
        </div>
      )}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[13px] min-w-0">
        {summary.oldest && (<><dt className="text-pewter">Oldest</dt><dd className="text-bone min-w-0">{summary.oldest.title} <span className="font-mono text-[12px] text-ash">{summary.oldest.year}</span></dd></>)}
        {summary.newest && (<><dt className="text-pewter">Newest</dt><dd className="text-bone min-w-0">{summary.newest.title} <span className="font-mono text-[12px] text-ash">{summary.newest.year}</span></dd></>)}
        {summary.median !== null && (<><dt className="text-pewter">Middle year</dt><dd className="text-bone min-w-0"><span className="font-mono">{summary.median}</span> <span className="text-ash">half came out after it</span></dd></>)}
        {summary.undated > 0 && (<><dt className="text-pewter">No year</dt><dd className="text-bone min-w-0">{plural(summary.undated, "book")}</dd></>)}
      </dl>
    </Region>
  );
}

// ────────── Authors ──────────

export function AuthorsCard({ books, lists }: { books: ShelvedBook[]; lists: PlacedList[] }) {
  const all = authorCounts(books);
  const twice = all.filter((a) => a.books.length > 1);
  const shown = twice.slice(0, 6);
  const accentOf = (b: ShelvedBook) => lists.find((l) => l.category === b.lists[0])?.accent ?? "var(--slate)";
  return (
    <Region name="authors" accent={ACCENT.authors} title="Authors read twice" icon={PenLine} meta={plural(all.length, "author")}>
      {twice.length === 0 ? (
        <p className="text-[14px] text-ash">Every book is by a different author{all.length ? ", " + all.length + " in all" : ""}.</p>
      ) : (
        <ul className="flex flex-col gap-3 min-w-0">
          {shown.map((a) => (
            <li key={a.name} data-author={a.name} className="flex flex-col gap-1 min-w-0">
              <span className="flex items-center gap-2 min-w-0">
                <span className="text-[14px] font-semibold text-bone min-w-0">{a.name}</span>
                <span aria-hidden className="ml-auto inline-flex gap-[3px] shrink-0">
                  {a.books.map((b) => <span key={b.title} className="w-[7px] h-[14px] rounded-[1px]" style={{ background: accentOf(b) }} />)}
                </span>
                <span className="font-mono text-[12.5px] text-halo tabular-nums shrink-0">{a.books.length}</span>
              </span>
              <span className="text-[12.5px] leading-snug text-ash">{a.books.map((b) => b.title).join(" · ")}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="text-[12.5px] text-pewter">
        {twice.length > shown.length ? (twice.length - shown.length) + " more with two or more books. " : ""}
        {all.length - twice.length} with one book on the shelf.
      </p>
    </Region>
  );
}

// ────────── Themes ──────────

export function ThemesCard({ books, summary }: { books: ShelvedBook[]; summary: ShelfSummary }) {
  const themes = themeCounts(books);
  return (
    <Region name="themes" accent={ACCENT.themes} title="What they're about" icon={Tags} meta={plural(themes.length, "theme")}>
      {themes.length === 0 ? (
        <p className="text-[14px] text-ash">No book carries a theme yet.</p>
      ) : (
        <>
          <div className="flex items-center gap-3 min-w-0">
            <ShareRing part={summary.themed} whole={books.length} color={ACCENT.themes} label={summary.themed + " of " + books.length + " books carry themes"} />
            <span className="text-[13px] leading-snug text-ash min-w-0"><span className="text-halo font-semibold">{summary.themed} of {books.length}</span> books carry themes</span>
          </div>
          <ul className="flex flex-wrap gap-1.5 min-w-0">
            {themes.map((t, i) => (
              <li key={t.theme} data-theme-tag={t.theme} className="min-w-0">
                <Capsule color={themeAccent(i)} title={t.books.map((b) => b.title).join(" · ")}>
                  {t.theme}{t.books.length > 1 && <span className="font-mono opacity-80">×{t.books.length}</span>}
                </Capsule>
              </li>
            ))}
          </ul>
          <p className="text-[12.5px] leading-snug text-pewter">Each book's themes are under its cover and in its list.</p>
        </>
      )}
    </Region>
  );
}

// ────────── The lists ──────────

/** One book as a row: a small cover in its list's colour, the title, author and year, its rating and themes. */
export function BookRow({ book, accent }: { book: ShelvedBook; accent: string }) {
  return (
    <li data-book={book.title} className="flex items-start gap-3 py-2.5 border-b border-[color:var(--line-1)] min-w-0">
      <MiniCover accent={accent} seed={book.title} />
      <div className="flex-1 min-w-0 flex flex-col gap-0.5">
        <span className="flex items-start gap-1.5 min-w-0">
          {book.canonical && <Star className="w-3.5 h-3.5 mt-[3px] shrink-0" strokeWidth={1.6} fill="currentColor" style={{ color: ACCENT.star }} aria-label="starred" />}
          <span className={"text-[14.5px] leading-snug " + (book.canonical ? "font-bold text-halo" : "font-semibold text-bone")}>{book.title}</span>
        </span>
        {(book.author || typeof book.year === "number") && (
          <span className="text-[13px] leading-snug text-ash">
            {book.author}
            {typeof book.year === "number" && <span className="font-mono text-[12px] text-pewter">{book.author ? " · " : ""}{book.year}</span>}
          </span>
        )}
        {book.note && <span className="text-[13px] leading-snug text-pewter">{book.note}</span>}
        {(book.themes?.length ?? 0) > 0 && (
          <span className="flex flex-wrap gap-1 pt-1">
            {book.themes!.map((t) => <Capsule key={t} color={accent}>{t}</Capsule>)}
          </span>
        )}
      </div>
      {typeof book.rating === "number" && (
        <span className="shrink-0 font-mono text-[13px] font-semibold tabular-nums" style={{ color: ACCENT.star }} title={"Rated " + book.rating + " out of 10"}>
          {book.rating}<span className="text-pewter font-normal">/10</span>
        </span>
      )}
    </li>
  );
}

/** One spine per book, as tall as its title is long, the starred ones capped with a star dot and the rated ones banded. */
export function SpineShelf({ list }: { list: PlacedList }) {
  const label = list.category + ": one spine per book, " + list.books.length + " in all";
  return (
    <div data-spines={list.books.length} className="flex flex-col gap-0 min-w-0" role="img" aria-label={label}>
      <div className="flex items-end gap-[3px] h-[86px] min-w-0">
        {list.books.map((b) => {
          const h = hashOf(b.title);
          const height = 52 + Math.min(30, b.title.length) + (h % 5);
          return (
            <span key={b.title + "|" + (b.author ?? "")} title={b.title + (b.author ? " by " + b.author : "")}
              className="relative flex-1 min-w-[4px] max-w-[46px] rounded-t-[2px]"
              style={{ height: Math.min(86, height), background: "linear-gradient(90deg, " + tint(list.accent, 70 + (h % 25)) + ", " + tint(list.accent, 38 + (h % 20)) + ")" }}>
              {typeof b.rating === "number" && <span className="absolute left-0 right-0 top-[18%] h-[3px]" style={{ background: ACCENT.star }} />}
              {b.canonical && <span className="absolute left-1/2 -translate-x-1/2 top-[3px] w-[4px] h-[4px] rounded-full" style={{ background: "var(--halo)" }} />}
            </span>
          );
        })}
      </div>
      <span aria-hidden className="h-[4px] rounded-sm" style={{ background: tint(list.accent, 40) }} />
    </div>
  );
}

function ListCard({ list, className, open, onToggle }: { list: PlacedList; className?: string; open: boolean; onToggle: () => void }) {
  const long = list.books.length > LIST_PREVIEW;
  const shown = long ? list.books.slice(0, LIST_PREVIEW) : list.books;
  const rated = list.books.filter((b) => typeof b.rating === "number").length;
  const starred = list.books.filter((b) => b.canonical).length;
  return (
    <Region id={listAnchor(list.category)} name={"list:" + list.category} accent={list.accent} title={list.category} icon={BookOpen}
      meta={plural(list.books.length, "book")} className={className}>
      <SpineShelf list={list} />
      {(rated > 0 || starred > 0) && (
        <p className="-mt-1 flex flex-wrap gap-x-5 gap-y-1 text-[12.5px] text-pewter">
          {starred > 0 && <span className="whitespace-nowrap"><span aria-hidden className="inline-block align-middle mr-1.5 w-[5px] h-[5px] rounded-full" style={{ background: "var(--halo)" }} />{starred + " starred, a dot on the spine"}</span>}
          {rated > 0 && <span className="whitespace-nowrap"><span aria-hidden className="inline-block align-middle mr-1.5 w-3 h-[3px]" style={{ background: ACCENT.star }} />{rated + " rated, a band on the spine"}</span>}
        </p>
      )}
      <ul className="grid gap-x-6 sm:grid-cols-2 min-w-0">
        {shown.map((b) => <BookRow key={b.title + "|" + (b.author ?? "")} book={b} accent={list.accent} />)}
      </ul>
      {long && (
        <button type="button" aria-expanded={open} aria-controls={listAnchor(list.category) + "-rest"} onClick={onToggle}
          className="self-start inline-flex items-center gap-1.5 text-[13px] font-semibold cursor-pointer border-b pb-px"
          style={{ color: list.accent, borderColor: tint(list.accent, 45) }}>
          {open ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          {open ? "Hide the other " + (list.books.length - LIST_PREVIEW) : "Show all " + list.books.length + " books"}
        </button>
      )}
    </Region>
  );
}

/**
 * The books of a long list past its first ones, opened from its card. It draws full width under the row of list
 * cards, so opening one list never leaves the card beside it standing half empty.
 */
export function RestOfList({ list, onClose }: { list: PlacedList; onClose: () => void }) {
  const rest = list.books.slice(LIST_PREVIEW);
  return (
    <section id={listAnchor(list.category) + "-rest"} data-region={"rest:" + list.category} data-accent={list.accent} className="min-w-0">
      <Panel variant="crystal" className="relative flex flex-col gap-3"
        style={{ backgroundImage: "linear-gradient(160deg, " + tint(list.accent, 8) + ", transparent 55%)", boxShadow: "inset 0 0 0 1px " + tint(list.accent, 20) }}>
        <span aria-hidden className="absolute left-0 top-0 bottom-0 w-[3px] rounded-l-lg" style={{ background: list.accent }} />
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 min-w-0">
          <h3 className="text-[15px] leading-snug font-bold text-halo min-w-0">{list.category}<span className="font-normal text-ash">, the other {rest.length}</span></h3>
          <span className="ml-auto font-mono text-[12px] text-pewter">{LIST_PREVIEW + 1}–{list.books.length} of {list.books.length}</span>
        </div>
        <ul className="grid gap-x-6 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 min-w-0">
          {rest.map((b) => <BookRow key={b.title + "|" + (b.author ?? "")} book={b} accent={list.accent} />)}
        </ul>
        <button type="button" aria-expanded onClick={onClose}
          className="self-start inline-flex items-center gap-1.5 text-[13px] font-semibold cursor-pointer border-b pb-px"
          style={{ color: list.accent, borderColor: tint(list.accent, 45) }}>
          <ChevronUp className="w-3.5 h-3.5" />Hide the other {rest.length}
        </button>
      </Panel>
    </section>
  );
}

/** The lists of a few books each, side by side in one card. */
function ShortLists({ lists }: { lists: PlacedList[] }) {
  const total = lists.reduce((s, l) => s + l.books.length, 0);
  return (
    <Region name="short-lists" accent={ACCENT.overview} title="Shorter lists" icon={Library} meta={plural(lists.length, "list") + " · " + plural(total, "book")}>
      <div className={"grid gap-x-6 gap-y-5 min-w-0 sm:grid-cols-2 " + (lists.length >= 4 ? "xl:grid-cols-4" : lists.length === 3 ? "xl:grid-cols-3" : "")}>
        {lists.map((l) => (
          <div key={l.category} id={listAnchor(l.category)} data-short-list={l.category} className="flex flex-col gap-1 min-w-0 scroll-mt-28">
            <div className="flex items-start gap-2 pb-1.5 border-b-2 min-w-0" style={{ borderColor: l.accent }}>
              <span className="text-[15px] font-bold leading-snug text-halo min-w-0">{l.category}</span>
              <span className="ml-auto font-mono text-[12.5px] text-pewter shrink-0">{l.books.length}</span>
            </div>
            <ul className="flex flex-col min-w-0">
              {l.books.map((b) => <BookRow key={b.title + "|" + (b.author ?? "")} book={b} accent={l.accent} />)}
            </ul>
          </div>
        ))}
      </div>
    </Region>
  );
}

export function ListsSection({ lists }: { lists: PlacedList[] }) {
  const big = lists.filter((l) => l.books.length > SHORT_LIST);
  const small = lists.filter((l) => l.books.length <= SHORT_LIST);
  const total = lists.reduce((s, l) => s + l.books.length, 0);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (category: string) => setOpen((prev) => {
    const next = new Set(prev);
    if (next.has(category)) next.delete(category);
    else next.add(category);
    return next;
  });
  return (
    <section data-region="lists" className="flex flex-col gap-4 min-w-0">
      <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
        <h2 className="text-[17px] leading-[22px] font-bold text-halo">Every list</h2>
        <span className="ml-auto font-mono text-[12px] text-pewter">{plural(lists.length, "list")} · {plural(total, "book")}</span>
      </div>
      {big.length > 0 && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 items-stretch">
          {big.map((l, i) => (
            <ListCard key={l.category} list={l} open={open.has(l.category)} onToggle={() => toggle(l.category)}
              className={big.length % 2 === 1 && i === big.length - 1 ? "lg:col-span-2" : ""} />
          ))}
        </div>
      )}
      {big.filter((l) => l.books.length > LIST_PREVIEW && open.has(l.category)).map((l) => (
        <RestOfList key={l.category} list={l} onClose={() => toggle(l.category)} />
      ))}
      {small.length > 0 && <ShortLists lists={small} />}
    </section>
  );
}

// ────────── The page body ──────────

/** Everything under the header, from the payload; the lists keep the order the payload gives them. */
export function BooksBody({ data, sampled = false }: { data: BooksData; sampled?: boolean }) {
  const books = allBooks(data);
  const summary = summarize(data, books);
  const byKey = new Map(books.map((b) => [b.title.trim().toLowerCase() + "|" + (b.author ?? "").trim().toLowerCase(), b]));
  const lists: PlacedList[] = data.groups.map((g, index) => ({
    category: g.category,
    index,
    accent: listAccent(index),
    books: g.books.map((b) => byKey.get(b.title.trim().toLowerCase() + "|" + (b.author ?? "").trim().toLowerCase())!),
  }));
  if (lists.length === 0 || books.length === 0) return <BooksEmpty />;
  const accentOf = (b: ShelvedBook) => lists.find((l) => l.category === b.lists[0])?.accent ?? ACCENT.shelf;
  return (
    <BooksSampled.Provider value={sampled}>
      <TopShelf books={topShelf(books)} accentOf={accentOf} summary={summary} />
      <div className="grid grid-cols-1 gap-6 md:grid-cols-2 xl:grid-cols-3 items-stretch">
        <ShelfOverview lists={lists} summary={summary} books={books} />
        <YearsCard books={books} lists={lists} summary={summary} />
        <div className="flex flex-col gap-6 min-w-0 md:col-span-2 md:grid md:grid-cols-2 xl:col-span-1 xl:flex">
          <AuthorsCard books={books} lists={lists} />
          <ThemesCard books={books} summary={summary} />
        </div>
      </div>
      <ListsSection lists={lists} />
    </BooksSampled.Provider>
  );
}

/** No list has a book in it yet: a plain-words state. */
export function BooksEmpty() {
  return (
    <Region name="empty" accent={ACCENT.shelf} title="No favourite books yet" icon={BookOpen}>
      <p className="text-[14px] leading-relaxed text-ash max-w-[60ch]">
        When books join your favourites they show up here: the starred and rated ones on the top shelf, and every list
        with a spine for each of its books.
      </p>
    </Region>
  );
}

/** While the list is being read. */
export function BooksLoading() {
  return (
    <Region name="loading" accent={ACCENT.shelf} title="Top shelf" icon={Star}>
      <p className="text-[14px] text-ash">Reading your book list…</p>
    </Region>
  );
}


// ────────── Every book read (ISC-1309) ──────────

/** How many books the full list draws before its "show more" button. */
export const READ_PAGE = 48;
const DATED: Record<string, string> = { listened: "listened", finished: "finished", bought: "bought", read: "read", acquired: "got" };

/** One book read: its cover (or a drawn one), title linked to its page, authors, and when. */
function ReadRow({ book }: { book: ReadBook }) {
  const h = hashOf(book.title);
  const accent = listAccent(h % 6);
  const [broken, setBroken] = useState(false);
  return (
    <li data-read-book={book.title} className="flex items-start gap-3 min-w-0 py-2 border-b border-[var(--lead)]">
      {book.cover && !broken ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={book.cover} alt="" loading="lazy" decoding="async" onError={() => setBroken(true)}
          className="w-[38px] h-[56px] shrink-0 rounded-[3px] object-cover" style={{ boxShadow: "0 6px 12px -8px " + tint(accent, 80) }} />
      ) : (
        <span aria-hidden className="w-[38px] h-[56px] shrink-0 rounded-[2px_6px_6px_2px]"
          style={{ backgroundImage: "linear-gradient(150deg, " + tint(accent, 45) + ", " + tint(accent, 14) + ")", boxShadow: "inset 3px 0 0 " + tint(accent, 75) }} />
      )}
      <div className="flex flex-col gap-0.5 min-w-0">
        <a href={book.url} target="_blank" rel="noopener noreferrer" className="text-[14px] leading-snug font-semibold text-halo hover:underline break-words">
          {book.title}
        </a>
        {book.authors.length > 0 && <span className="text-[13px] leading-snug text-ash break-words">{book.authors.join(", ")}</span>}
        <span className="font-mono text-[12px] text-pewter">
          {(DATED[book.dated] ?? book.dated) + " " + book.when}{book.series ? " · " + book.series + (book.seq ? " " + book.seq : "") : ""}
        </span>
      </div>
    </li>
  );
}

/**
 * Every book read, the same list the public reading-list page shows: searchable, filterable by year. While no reading
 * list was ever connected the list is the shipped sample, drawn under its mark (Pulse ISA F67).
 */
export function ReadingListSection({ library, sample = null }: { library: ReadingLibrary | null; sample?: SampleTag | null }) {
  const [query, setQuery] = useState("");
  const [year, setYear] = useState<string | null>(null);
  const [shown, setShown] = useState(READ_PAGE);
  const accent = ACCENT.years;
  if (!library || library.books.length === 0) {
    return (
      <Region id="read" name="read" accent={accent} title="Every book read" icon={Library}>
        <p className="text-[14px] leading-relaxed text-ash max-w-[60ch]">
          No reading list yet. It fills from your Audible library and reading history once the first library pull runs.
        </p>
      </Region>
    );
  }
  const years = readYears(library.books);
  const peak = Math.max(1, ...years.map((y) => y.count));
  const hits = filterRead(library.books, query, year);
  const visible = hits.slice(0, shown);
  const pick = (y: string | null) => { setYear(y); setShown(READ_PAGE); };
  return (
    <Region id="read" name="read" accent={accent} title="Every book read" icon={Library}
      meta={library.count.toLocaleString("en-US") + " books" + (library.updated ? " · updated " + library.updated : "")}>
      {sample && <SampleMark sample={sample} className="-mt-1" />}
      <p className="-mt-1 text-[13px] text-pewter">The same list your public reading-list page shows, newest first.</p>
      <div data-read-years={years.length} className="flex items-end gap-[3px] h-[64px] min-w-0 overflow-x-auto" role="group" aria-label="Books read per year">
        {years.slice().reverse().map((y) => (
          <button key={y.year} type="button" onClick={() => pick(year === y.year ? null : y.year)} aria-pressed={year === y.year}
            title={y.year + ": " + plural(y.count, "book")}
            className="flex-1 min-w-[8px] rounded-t-[2px] cursor-pointer"
            style={{ height: Math.max(4, Math.round((y.count / peak) * 60)), background: year === null || year === y.year ? accent : tint(accent, 30) }} />
        ))}
      </div>
      <div aria-hidden className="-mt-3 flex justify-between font-mono text-[11.5px] text-pewter">
        <span>{years[years.length - 1]?.year}</span><span>{years[0]?.year}</span>
      </div>
      <div className="flex flex-wrap items-center gap-3 min-w-0">
        <input type="search" value={query} onChange={(e) => { setQuery(e.target.value); setShown(READ_PAGE); }}
          placeholder="Search title, author or series" aria-label="Search books read"
          className="min-w-0 flex-1 max-w-[420px] rounded-md bg-transparent px-3 py-1.5 text-[14px] text-halo placeholder:text-pewter"
          style={{ boxShadow: "inset 0 0 0 1px " + tint(accent, 35) }} />
        {year && <Capsule color={accent}><button type="button" onClick={() => pick(null)} className="cursor-pointer">{year} ✕</button></Capsule>}
        <span data-read-count={hits.length} className="ml-auto font-mono text-[12.5px] text-pewter">{hits.length.toLocaleString("en-US") + (hits.length === 1 ? " book" : " books")}</span>
      </div>
      {hits.length === 0 ? (
        <p className="text-[14px] text-ash">No book matches that.</p>
      ) : (
        <ul className="grid gap-x-6 sm:grid-cols-2 lg:grid-cols-3 min-w-0">
          {visible.map((b, i) => <ReadRow key={b.url + "|" + b.title + "|" + i} book={b} />)}
        </ul>
      )}
      {hits.length > shown && (
        <button type="button" onClick={() => setShown((n) => n + READ_PAGE * 4)}
          className="self-start inline-flex items-center gap-1.5 text-[13px] font-semibold cursor-pointer border-b pb-px"
          style={{ color: accent, borderColor: tint(accent, 45) }}>
          <ChevronDown className="w-3.5 h-3.5" />{showMoreLabel(Math.min(READ_PAGE * 4, hits.length - shown), hits.length - shown)}
        </button>
      )}
    </Region>
  );
}
