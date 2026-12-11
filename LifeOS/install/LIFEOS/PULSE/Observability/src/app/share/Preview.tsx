"use client";

import { useEffect, useRef, useState } from "react";
import { FileVideo, FileAudio, FileText, FileArchive, File as FileIcon, Image as ImageIcon, Play } from "lucide-react";

/**
 * The big preview on each Share library card (Pulse ISA F11, ISC-478..480).
 *
 * Images load from <url>/raw, so a GIF, animated WebP or APNG moves on its own. Videos play from
 * <url>/raw (range-capable, counts no view), muted and looping, only while the card is on screen;
 * a visitor who asks for reduced motion gets the still frame and plays it on hover. Anything else
 * shows the CLI's /og content thumbnail when one exists, else a type icon. The bare preview URL is
 * never a media source, because opening it counts a view.
 */

export type Kind = "image" | "video" | "audio" | "pdf" | "text" | "archive" | "other";

export interface PreviewRow {
  slug: string;
  filename: string;
  mime: string;
  og: number;
  url: string;
}

export function kindOf(mime: string, filename: string): Kind {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime === "application/pdf") return "pdf";
  if (mime.startsWith("text/") || /json|xml|yaml/.test(mime)) return "text";
  if (/zip|gzip|tar|bzip|xz|7z|rar|diskimage|iso/.test(mime) || /\.(zip|tgz|tar|gz|dmg)$/i.test(filename)) return "archive";
  return "other";
}

const KIND_ICON: Record<Kind, typeof FileIcon> = {
  image: ImageIcon,
  video: FileVideo,
  audio: FileAudio,
  pdf: FileText,
  text: FileText,
  archive: FileArchive,
  other: FileIcon,
};

export type PreviewPlan =
  | { as: "video"; src: string; poster: string | null }
  | { as: "image"; src: string; animated: boolean }
  | { as: "icon"; kind: Kind };

/** Which element draws a row's preview, and from which URL. Pure, so the tests can pin it. */
export function previewPlan(row: PreviewRow): PreviewPlan {
  const kind = kindOf(row.mime, row.filename);
  const og = row.og === 1 ? `${row.url}/og` : null;
  if (kind === "video") return { as: "video", src: `${row.url}/raw`, poster: og };
  if (kind === "image") {
    const animated = /gif|webp|apng/.test(row.mime) || /\.(gif|apng)$/i.test(row.filename);
    return { as: "image", src: `${row.url}/raw`, animated };
  }
  if (og) return { as: "image", src: og, animated: false };
  return { as: "icon", kind };
}

function prefersReducedMotion(): boolean {
  try {
    return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function LoopingVideo({ src, poster, onFail }: { src: string; poster: string | null; onFail: () => void }) {
  const ref = useRef<HTMLVideoElement | null>(null);
  const [still, setStill] = useState(false);

  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    const reduced = prefersReducedMotion();
    setStill(reduced);
    if (reduced || typeof IntersectionObserver === "undefined") return;
    // Play only while on screen, so a long library never streams every video at once.
    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) void v.play().catch(() => {});
        else v.pause();
      },
      { rootMargin: "200px 0px" },
    );
    io.observe(v);
    return () => io.disconnect();
  }, []);

  return (
    <>
      <video
        ref={ref}
        src={src}
        poster={poster ?? undefined}
        muted
        loop
        playsInline
        preload={still ? "metadata" : "none"}
        onError={onFail}
        onMouseEnter={(e) => {
          if (still) void e.currentTarget.play().catch(() => {});
        }}
        onMouseLeave={(e) => {
          if (still) e.currentTarget.pause();
        }}
        className="share-preview-video relative w-full h-full object-contain rounded-lg"
        data-preview="video"
      />
      {/* The browser's own media chrome (a saturated blue progress or scrub line) is not Halo. Hide it, and
          mask the bottom edge where it draws, so a playing preview carries no old accent. */}
      <style>{`.share-preview-video::-webkit-media-controls,.share-preview-video::-webkit-media-controls-enclosure,.share-preview-video::-webkit-media-controls-panel,.share-preview-video::-webkit-media-controls-timeline{display:none!important;opacity:0!important}`}</style>
      <span aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-[4px] rounded-b-lg bg-[color:var(--abyss)]" />
      <span className="pointer-events-none absolute top-2 left-2 inline-flex items-center gap-1 bg-[color:color-mix(in_srgb,var(--abyss)_72%,transparent)] px-1.5 py-0.5 text-[12px] font-semibold text-bone">
        <Play className="w-3 h-3" /> Video
      </span>
    </>
  );
}

/** Unframed: no box and no rim, only a hairline under the preview. The type glyph sits behind every
 *  preview, so a thumbnail that has not loaded yet (or never will) still shows what the file is.
 *  Every preview image has rounded corners (ISC-582). The image
 *  is sized to its own shape inside the 16:9 frame, so a letterboxed picture is rounded on its own edges. */
const FRAME = "relative w-full aspect-video overflow-hidden flex items-center justify-center border-b border-line-1";

function Glyph({ row, size = "w-10 h-10" }: { row: PreviewRow; size?: string }) {
  const Icon = KIND_ICON[kindOf(row.mime, row.filename)];
  return (
    <span aria-hidden className="pointer-events-none absolute inset-0 flex items-center justify-center">
      <Icon className={`${size} text-pewter`} strokeWidth={1.4} />
    </span>
  );
}

/** `still`: draw the type glyph only and fetch nothing, for a row whose link leads nowhere (a shipped sample, Pulse ISA F67). */
export function Preview({ row, still = false }: { row: PreviewRow; still?: boolean }) {
  const plan: PreviewPlan = still ? { as: "icon", kind: kindOf(row.mime, row.filename) } : previewPlan(row);
  const [broken, setBroken] = useState(false);
  // An image with transparency would show the glyph through it, so the glyph leaves once it loads.
  const [loaded, setLoaded] = useState(false);

  if (!broken && plan.as === "video") {
    return (
      <div className={FRAME}>
        <Glyph row={row} />
        <LoopingVideo src={plan.src} poster={plan.poster} onFail={() => setBroken(true)} />
      </div>
    );
  }
  if (!broken && plan.as === "image") {
    return (
      <div className={FRAME}>
        {!loaded && <Glyph row={row} />}
        <img src={plan.src} alt={row.filename} loading="lazy" onLoad={() => setLoaded(true)} onError={() => setBroken(true)} className="relative block max-w-full max-h-full rounded-lg" data-preview="image" />
        {plan.animated && (
          <span className="pointer-events-none absolute top-2 left-2 bg-[color:color-mix(in_srgb,var(--abyss)_72%,transparent)] px-1.5 py-0.5 text-[12px] font-semibold text-bone">
            Animated
          </span>
        )}
      </div>
    );
  }
  // No picture to show: a short strip with the kind's glyph and the file's extension, not a 16:9 frame left empty.
  const Icon = KIND_ICON[kindOf(row.mime, row.filename)];
  const ext = /\.([a-z0-9]{1,8})$/i.exec(row.filename)?.[1]?.toUpperCase() ?? null;
  return (
    <div className="relative w-full h-[84px] flex items-center justify-center gap-3 rounded-lg border border-line-1" style={{ background: "var(--surface-1)" }} data-preview="icon">
      <Icon aria-hidden className="w-8 h-8 text-pewter" strokeWidth={1.4} />
      {ext && <span className="font-mono text-[13px] font-semibold text-ash tracking-wide">{ext}</span>}
    </div>
  );
}
