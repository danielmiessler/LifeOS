"use client";

import Link from "next/link";
import { wikiPageUrl } from "@/lib/wiki-links";
import { fmtDateParts, fmtDayKeyParts } from "@/lib/time";
import {
  ArrowLeft,
  Clock,
  FileText,
  Star,
  Tag,
  BookOpen,
  Copy,
  User,
  Link as LinkIcon,
  Calendar,
} from "lucide-react";

interface Backlink {
  slug: string;
  title: string;
  category: string;
}

interface WikiMetaProps {
  title: string;
  category: string;
  tags?: string[];
  quality?: number | null;
  /** true when `quality` is a backfilled band, not a human rating */
  qualityInferred?: boolean;
  /** the principal's own stated rating (frontmatter `rating`, or any `<word>_rating` key) */
  rating?: number;
  lastModified?: string;
  wordCount?: number;
  backlinks?: Backlink[];
  filePath?: string;
  author?: string;
  source?: string;
  sourceUrl?: string;
  postDate?: string;
  related?: Backlink[];
}

// Halo: each category is a bead colour from the dimension tokens; text stays Jura.
const CATEGORY_COLORS: Record<string, { color: string }> = {
  "system-doc": { color: "var(--ash)" },
  person: { color: "var(--freedom)" },
  company: { color: "var(--money)" },
  idea: { color: "var(--relationships)" },
  blog: { color: "var(--creative)" },
};

function qualityColor(q: number): string {
  if (q >= 7) return "text-ok";
  if (q >= 4) return "text-warn";
  return "text-ash"; // a low rating is not an alarm: flare stays for failures
}

function readingTime(words: number): string {
  const mins = Math.ceil(words / 200);
  return `${mins} min read`;
}

const categoryLink = wikiPageUrl;

export default function WikiMeta({
  title: _title,
  category,
  tags,
  quality,
  qualityInferred,
  rating,
  lastModified,
  wordCount,
  backlinks,
  filePath,
  author,
  source,
  sourceUrl,
  postDate,
  related,
}: WikiMetaProps) {
  void _title;
  const colors = CATEGORY_COLORS[category] || CATEGORY_COLORS["system-doc"];

  return (
    <aside className="w-56 shrink-0 border-l border-line-1 overflow-y-auto h-[calc(100vh-3.5rem)] p-4 space-y-5">
      {/* Category badge */}
      <div>
        <span
          className="inline-flex items-center gap-1.5 text-[13px] font-bold capitalize"
          style={{ color: colors.color }}
         
        >
          <BookOpen className="w-3.5 h-3.5" strokeWidth={1.6} />
          {category.replace("-", " ")}
        </span>
      </div>

      {/* Author */}
      {author && (
        <div>
          <div className="text-[12.5px] font-semibold text-pewter mb-1.5">
            Author
          </div>
          <div className="flex items-center gap-2 text-[14px] font-semibold text-bone">
            <User className="w-3.5 h-3.5 shrink-0 text-pewter" strokeWidth={1.6} />
            <span>{author}</span>
          </div>
        </div>
      )}

      {/* Source */}
      {(source || sourceUrl) && (
        <div>
          <div className="text-[12.5px] font-semibold text-pewter mb-1.5">
            Source
          </div>
          {source && (
            <div className="flex items-center gap-2 text-[14px] font-semibold text-bone mb-1">
              <BookOpen className="w-3.5 h-3.5 shrink-0 text-pewter" strokeWidth={1.6} />
              <span>{source}</span>
            </div>
          )}
          {sourceUrl && (
            <a
              href={sourceUrl}
              target="_blank"
              rel="noopener"
              className="flex items-center gap-2 font-mono text-[12px] text-ash hover:text-halo hover:underline break-all min-w-0"
             
            >
              <LinkIcon className="w-3.5 h-3.5 shrink-0 text-pewter" strokeWidth={1.6} />
              <span className="truncate">{sourceUrl.replace(/^https?:\/\//, "")}</span>
            </a>
          )}
        </div>
      )}

      {/* Post date (original publication) */}
      {postDate && (
        <div>
          <div className="text-[12.5px] font-semibold text-pewter mb-1.5">
            Published
          </div>
          <div className="flex items-center gap-2 font-mono text-[12.5px] text-halo">
            <Calendar className="w-3.5 h-3.5 shrink-0 text-pewter" strokeWidth={1.6} />
            <span>
              {(() => {
                // A YYYY-MM-DD day has no zone: fmtDayKeyParts draws it in UTC so the principal's zone never shifts the day.
                const opts = { year: "numeric", month: "long", day: "numeric" } as const;
                return /^\d{4}-\d{2}-\d{2}/.test(postDate)
                  ? fmtDayKeyParts(postDate, opts, postDate)
                  : fmtDateParts(postDate, opts, postDate);
              })()}
            </span>
          </div>
        </div>
      )}

      {/* The principal's own rating — only when the note carries one */}
      {rating !== undefined && (
        <div>
          <div className="text-[12.5px] font-semibold text-pewter mb-1.5">
            Your rating
          </div>
          <div className="flex items-center gap-2">
            <Star className={`w-3.5 h-3.5 ${qualityColor(rating)}`} />
            <span className={`font-mono text-[14px] font-semibold ${qualityColor(rating)}`}>
              {rating}/10
            </span>
          </div>
        </div>
      )}

      {/* Quality (knowledge notes only). Inferred = a backfilled band, drawn muted so it never reads as a human rating. */}
      {quality != null && rating === undefined && (
        <div>
          <div className="text-[12.5px] font-semibold text-pewter mb-1.5">
            {qualityInferred ? "Quality · inferred" : "Quality"}
          </div>
          <div className="flex items-center gap-2" title={qualityInferred ? "Estimated by the archive, not your rating" : undefined}>
            {qualityInferred ? (
              <>
                <Star className="w-3.5 h-3.5 text-pewter opacity-60" strokeWidth={1.6} />
                <span className="font-mono text-[14px] text-ash">
                  ~{quality}/10
                </span>
                <span className="text-[12px] font-semibold text-pewter">
                  est.
                </span>
              </>
            ) : (
              <>
                <Star className={`w-3.5 h-3.5 ${qualityColor(quality)}`} />
                <span className={`font-mono text-[14px] font-semibold ${qualityColor(quality)}`}>
                  {quality}/10
                </span>
              </>
            )}
          </div>
        </div>
      )}

      {/* Word count & reading time */}
      {wordCount !== undefined && (
        <div>
          <div className="text-[12.5px] font-semibold text-pewter mb-1.5">
            Length
          </div>
          <div className="flex items-center gap-2 font-mono text-[12.5px] text-halo">
            <FileText className="w-3.5 h-3.5 shrink-0 text-pewter" strokeWidth={1.6} />
            <span>{wordCount.toLocaleString()} words</span>
          </div>
          <div className="flex items-center gap-2 font-mono text-[12px] text-pewter mt-1">
            <Clock className="w-3.5 h-3.5 shrink-0 text-pewter" strokeWidth={1.6} />
            <span>{readingTime(wordCount)}</span>
          </div>
        </div>
      )}

      {/* Last modified */}
      {lastModified && (
        <div>
          <div className="text-[12.5px] font-semibold text-pewter mb-1.5">
            Updated
          </div>
          <div className="font-mono text-[12.5px] text-halo">
            {fmtDateParts(lastModified, {
              year: "numeric",
              month: "short",
              day: "numeric",
            })}
          </div>
        </div>
      )}

      {/* Tags */}
      {tags && tags.length > 0 && (
        <div>
          <div className="text-[12.5px] font-semibold text-pewter mb-1.5">
            Tags
          </div>
          <div className="flex flex-wrap gap-1">
            {tags.map((tag) => (
              <span
                key={tag}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[12.5px] font-semibold rounded-sm text-ash border border-line-1"
               
              >
                <Tag className="w-3 h-3 text-pewter" strokeWidth={1.6} />
                {tag}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Related (frontmatter cross-links) */}
      {related && related.length > 0 && (
        <div>
          <div className="text-[12.5px] font-semibold text-pewter mb-1.5">
            Related ({related.length})
          </div>
          <div className="space-y-1">
            {related.map((rel) => {
              const relColors = CATEGORY_COLORS[rel.category] || CATEGORY_COLORS["system-doc"];
              return (
                <Link
                  key={rel.slug}
                  href={categoryLink(rel.category, rel.slug)}
                  className="flex items-center gap-2 py-1 text-[14px] font-semibold text-bone hover:text-halo transition-colors min-w-0"
                 
                >
                  <span aria-hidden className="w-[5px] h-[5px] rounded-full shrink-0" style={{ background: relColors.color }} />
                  <span className="truncate">{rel.title}</span>
                </Link>
              );
            })}
          </div>
        </div>
      )}

      {/* Backlinks */}
      {backlinks && backlinks.length > 0 && (
        <div>
          <div className="text-[12.5px] font-semibold text-pewter mb-1.5">
            <ArrowLeft className="w-3.5 h-3.5 inline mr-1" strokeWidth={1.6} />
            Linked from ({backlinks.length})
          </div>
          <div className="space-y-1">
            {backlinks.map((bl) => {
              const blColors = CATEGORY_COLORS[bl.category] || CATEGORY_COLORS["system-doc"];
              return (
                <Link
                  key={bl.slug}
                  href={categoryLink(bl.category, bl.slug)}
                  className="flex items-center gap-2 py-1 text-[14px] font-semibold text-bone hover:text-halo transition-colors min-w-0"
                 
                >
                  <span aria-hidden className="w-[5px] h-[5px] rounded-full shrink-0" style={{ background: blColors.color }} />
                  <span className="truncate">{bl.title}</span>
                </Link>
              );
            })}
          </div>
        </div>
      )}

      {/* File path (copy to clipboard) */}
      {filePath && (
        <div>
          <button
            onClick={() => navigator.clipboard.writeText(filePath)}
            className="flex items-center gap-1.5 text-[13px] font-semibold text-pewter hover:text-halo transition-colors"
           
            title="Copy file path"
          >
            <Copy className="w-3.5 h-3.5" strokeWidth={1.6} />
            <span className="truncate max-w-[180px]">Copy path</span>
          </button>
        </div>
      )}
    </aside>
  );
}
