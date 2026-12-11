"use client";
// ReadingSurface (Pulse ISA F44, ISC-1000 and its siblings): the one backing for long reading text, such as a file's
// summary, a doctrine body, or a question and its answers. Panels are see-through everywhere else, and they stay that way. Only a long run of prose gets this calmer, denser surface, so the backdrop's contour
// lines never run under the words, plus stronger contrast, a reading measure and a clear heading hierarchy. Theme
// variables only (HALO-13). It adds no global style: every rule sits on the element. It never hides overflow, so a
// scrolling body inside it (a long file) is clipped by its own scroller, not cut by the surface's edge.
import type { CSSProperties, ReactNode } from "react";

/**
 * Prose rules for Markdown (or plain paragraphs) inside a reading surface: a 15 px body on a 1.7 line, headings with
 * room above them, hanging list indents, and quiet rules between sections. Written as descendant variants, so they
 * win over a renderer's own per-element classes without editing it.
 */
export const READING_PROSE = [
  "min-w-0 text-bone",
  "[&_p]:text-[15px] [&_p]:leading-[1.7] [&_p]:my-3 [&_p]:text-bone",
  "[&_li]:text-[15px] [&_li]:leading-[1.65] [&_li]:text-bone [&_li]:my-1",
  "[&_ul]:list-outside [&_ul]:pl-5 [&_ul]:my-3 [&_ol]:list-outside [&_ol]:pl-5 [&_ol]:my-3",
  "[&_h1]:text-[24px] [&_h1]:font-light [&_h1]:text-halo [&_h1]:mt-9 [&_h1]:mb-3",
  "[&_h2]:text-[18px] [&_h2]:font-bold [&_h2]:text-halo [&_h2]:mt-9 [&_h2]:mb-3 [&_h2]:pb-2",
  "[&_h3]:text-[15.5px] [&_h3]:font-bold [&_h3]:text-halo [&_h3]:mt-6 [&_h3]:mb-1.5",
  "[&_h4]:text-[14.5px] [&_h4]:font-bold [&_h4]:text-bone [&_h4]:mt-5 [&_h4]:mb-1",
  "[&>*:first-child]:mt-0 [&>div>*:first-child]:mt-0 [&>div>div>*:first-child]:mt-0",
  "[&_strong]:text-halo [&_blockquote]:text-ash [&_hr]:my-6",
  "[&_td]:text-bone [&_td]:text-[14px] [&_td]:leading-snug [&_td]:py-2",
].join(" ");

/** The backing itself: deep enough that text reads at full contrast over any backdrop, still a glass of the room. */
export const READING_BACKING: CSSProperties = {
  background: "color-mix(in srgb, var(--abyss) 90%, transparent)",
  backdropFilter: "blur(18px) saturate(1.05)",
  WebkitBackdropFilter: "blur(18px) saturate(1.05)",
  boxShadow: "inset 0 0 0 1px var(--line-2), 0 12px 32px -16px color-mix(in srgb, var(--abyss) 85%, transparent)",
};

export function ReadingSurface({ name, title, eyebrow, icon, meta, actions, lead, children, measure = "78ch", className = "" }: {
  /** A stable name, drawn as data-reading-surface, so tests and probes can find it. */
  name: string;
  title?: ReactNode;
  /** A short label over the title ("What this does", "Live doctrine"). */
  eyebrow?: ReactNode;
  icon?: ReactNode;
  /** Mono facts beside the title: a path, an age, a count. */
  meta?: ReactNode;
  actions?: ReactNode;
  /** One or two lines under the header, set apart from the body: what the text is, before the text itself. */
  lead?: ReactNode;
  children: ReactNode;
  /** The widest a line of prose may run; "none" for code, editors and wide tables. */
  measure?: string;
  className?: string;
}) {
  const head = title !== undefined || eyebrow !== undefined || actions !== undefined;
  return (
    <section data-reading-surface={name} className={"relative min-w-0 rounded-lg " + className} style={READING_BACKING}>
      {head && (
        <header className="px-5 sm:px-7 pt-5 pb-4 border-b border-line-1">
          {eyebrow !== undefined && <div className="text-[12.5px] font-semibold text-pewter mb-1.5">{eyebrow}</div>}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 min-w-0">
            {icon && <span aria-hidden className="inline-flex items-center justify-center w-7 h-7 rounded-md shrink-0 text-halo" style={{ background: "color-mix(in srgb, var(--halo) 12%, transparent)" }}>{icon}</span>}
            {title !== undefined && <h2 className="text-[18px] leading-[24px] font-bold text-halo min-w-0 break-words">{title}</h2>}
            {meta !== undefined && <span className="font-mono text-[12.5px] text-ash min-w-0 [overflow-wrap:anywhere]">{meta}</span>}
            {actions !== undefined && <div className="ml-auto flex flex-wrap items-center gap-2">{actions}</div>}
          </div>
        </header>
      )}
      {lead !== undefined && (
        <div className="px-5 sm:px-7 pt-4 pb-4 border-b border-line-1">
          <div className="text-[14px] leading-[1.6] text-ash" style={{ maxWidth: measure === "none" ? undefined : measure }}>{lead}</div>
        </div>
      )}
      <div className="px-5 sm:px-7 py-5 min-w-0">
        <div className={READING_PROSE} style={{ maxWidth: measure === "none" ? undefined : measure }}>{children}</div>
      </div>
    </section>
  );
}
