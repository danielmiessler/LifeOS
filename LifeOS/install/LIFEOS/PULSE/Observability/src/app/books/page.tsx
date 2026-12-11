"use client";
// /books: the principal's favourite books (Pulse ISA F44, ISC-863). The views are in BooksViews.tsx and take their
// data as props; this page only reads GET /api/books (which reads the books list) and mounts them.
import { BookOpen } from "lucide-react";
import { useApi } from "@/lib/api";
import SampleMark from "@/components/SampleMark";
import { partSample } from "@/lib/samples";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import { FeedContext, FeedFailed, plainError } from "@/app/today/sections";
import { cleanBooks, cleanLibrary, summarize } from "./booksData";
import { BooksBody, BooksHeaderStats, BooksLoading, ReadingListSection } from "./BooksViews";

export default function BooksPage() {
  const books = useApi<unknown>("/api/books");
  const data = books.data ? cleanBooks(books.data) : null;
  const summary = data ? summarize(data) : null;
  const library = books.data ? cleanLibrary(books.data) : null;
  // A part never set up arrives filled from the shipped sample (Pulse ISA F67): each draws under its own mark, and the
  // subtitle's counts, which read as the reader's own, leave a sampled part out.
  const favSample = partSample(books.data, "favorites");
  const libSample = partSample(books.data, "library");
  const ownLibrary = libSample ? null : library;
  const ownFavs = favSample ? null : data;

  const subtitle =
    "Favorite books, and every book read." +
    (ownLibrary?.count ? ` ${ownLibrary.count.toLocaleString()} read, ` : " ") +
    (ownFavs?.count ? `${ownFavs.count} favorites.` : "") +
    (ownFavs?.lastUpdated ? ` Updated ${ownFavs.lastUpdated}.` : "");

  return (
    <PageShell>
      <PageHeader
        icon={BookOpen}
        title="Books"
        subtitle={subtitle}
        actions={data && summary ? (
          <span className="flex flex-wrap items-center gap-x-4 gap-y-2 min-w-0">
            {favSample && <SampleMark sample={favSample} />}
            <BooksHeaderStats summary={summary} lastUpdated={data.lastUpdated} now={Date.now()} />
          </span>
        ) : undefined}
      />
      {books.error && (
        <FeedContext.Provider value={{
          onRetry: () => void books.refetch(),
          retrying: books.isFetching,
          checkedAt: books.errorUpdatedAt ? new Date(books.errorUpdatedAt).toISOString() : null,
        }}>
          <FeedFailed
            feed="Your book list"
            still={data ? "The list below is the one last read." : "Nothing else on this page depends on it, so the shelf stays empty until it reads."}
            detail={plainError(books.error.message) || undefined}
          />
        </FeedContext.Provider>
      )}
      {!data && !books.error && <BooksLoading />}
      {data && <a href="#read" className="self-start -mt-2 text-[13px] font-semibold text-ash hover:text-halo">Jump to every book read ↓</a>}
      {data && <BooksBody data={data} sampled={!!favSample} />}
      {books.data !== undefined && !books.error && <ReadingListSection library={library} sample={libSample} />}
    </PageShell>
  );
}
