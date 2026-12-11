"use client";
// The pointer Work → Projects shows where its Apple Apps cards used to be (Pulse ISA F52, ISC-964): the apps have their
// own page now, /apps, and this says so with a fan of their real icons and one link there. It reads the same
// /api/projects/apps the page reads (one shared cache entry); while that loads or if it fails, drawn placeholders stand in
// and the link still works. Colours are theme variables only (HALO-13).
import type { CSSProperties } from "react";
import { ArrowUpRight } from "lucide-react";
import { useApi } from "@/lib/api";
import { own } from "@/lib/samples";
import { tint } from "@/app/work/workPalette";
import { AppIcon, IconPlaceholder } from "./AppIcon";
import { PLATFORM_ORDER, groupByPlatform, readShelf, PLATFORM, plural, type AppCard } from "./appsData";

/** At most this many icons in the fan; the rest are counted. */
const FAN = 7;

export function AppsPointerView({ apps, count }: { apps: AppCard[] | null; count: number }) {
  const shown = apps ? apps.filter((a) => a.platform !== "tvos").slice(0, FAN) : [];
  const total = apps ? apps.length : count;
  const where = apps ? groupByPlatform(apps).map((g) => PLATFORM[g.platform].label) : PLATFORM_ORDER.map((p) => PLATFORM[p].label);
  return (
    <a
      href="/apps"
      data-apps-pointer
      className="group flex flex-col sm:flex-row sm:items-center gap-6 sm:gap-10 rounded-2xl p-6 sm:p-8 min-w-0"
      style={{
        background: `radial-gradient(70% 120% at 0% 0%, ${tint("var(--series-2)", 16)}, transparent 60%), linear-gradient(160deg, ${tint("var(--navy)", 50)}, ${tint("var(--abyss)", 30)})`,
        boxShadow: "inset 0 0 0 1px var(--line-2), inset 0 1px 0 var(--rim)",
      } as CSSProperties}
    >
      <div className="flex items-center shrink-0 pl-2" aria-hidden>
        {shown.length > 0
          ? shown.map((a, i) => (
              <span key={a.slug} className="-ml-3 first:ml-0" style={{ zIndex: FAN - i, transform: `rotate(${(i - (shown.length - 1) / 2) * 4}deg)` }}>
                <AppIcon app={a} size={60} />
              </span>
            ))
          : PLATFORM_ORDER.map((p, i) => (
              <span key={p} className="-ml-3 first:ml-0" style={{ zIndex: 3 - i }}>
                <IconPlaceholder app={{ name: PLATFORM[p].label, platform: p }} size={56} />
              </span>
            ))}
      </div>
      <div className="flex flex-col gap-2 min-w-0 flex-1">
        <span className="font-sans font-light text-[26px] leading-tight text-halo">Our apps have their own page now</span>
        <span className="text-[14.5px] leading-snug text-ash max-w-[60ch]">
          {total > 0 ? plural(total, "app") + " for " : "Every app for "}
          {where.join(", ")}, each with its own page: what it does, what changed lately, and how to get it.
        </span>
      </div>
      <span className="self-start sm:self-center inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[14px] font-bold whitespace-nowrap" style={{ background: "var(--hand)", color: "var(--abyss)" }}>
        Open Apps
        <ArrowUpRight className="w-4 h-4" strokeWidth={2.2} aria-hidden />
      </span>
    </a>
  );
}

export default function AppsPointer({ count }: { count: number }) {
  const res = useApi<unknown>("/api/projects/apps");
  // The pointer counts the reader's own apps only; a sample shelf leaves it on its drawn placeholders (Pulse ISA F67).
  const mine = own(res.data);
  const apps = mine ? readShelf(mine).apps : null;
  return <AppsPointerView apps={apps} count={count} />;
}
