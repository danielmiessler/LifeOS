"use client";

// The Halo shell, adapted to a scrolling app. Brand mark (a ring with a chartreuse hand), Pulse, the page title,
// the principal-zone date and clock, the controls with Agents pinned at the right, then the grouped nav
// (components/nav/GroupNav, Pulse ISA F47): six groups named for what they are for, each opening a panel of its
// pages with an icon and a plain line, the current group and page lit.
//
// Nav manifest is shared with the command palette — single source of truth.
import { useState, useEffect, useMemo, useRef } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";
import { Eye, Ghost, LayoutGrid, MessageCircle, Search, SlidersHorizontal } from "lucide-react";
import { headerAskAllowed, useAsk } from "@/components/Ask";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import { TabFreshnessPill } from "@/components/TabFreshnessPill";
import { ThemePicker } from "@/components/ThemePicker";
import { currentNavItem, isActiveHref, navGroups, navItems, navLabel, pinnedNav } from "@/lib/palette/nav-manifest";
import { GroupNav } from "@/components/nav/GroupNav";
import { AgentsCrown } from "@/components/AgentsCrown";
import { AgentsDial } from "@/components/AgentsDial";
import { useEnabledModules } from "@/lib/use-enabled-modules";
import { useApi } from "@/lib/api";
import { own } from "@/lib/samples";
import { ACHILLES_BANNER, type BannerData } from "@/components/AchillesBanner";
import { openPalette } from "@/lib/palette/events";
import { toggleRoomReveal } from "@/lib/room-field/reveal";
import { LiveEarth } from "@/components/theme/LiveEarth";
import { fmtClock, fmtLongDay, zonedDayKey } from "@/lib/time";
import { MISSING_PAGE_TITLE, usePageMissing } from "@/lib/missing-page";

/** The Security group's colour while nothing of the reader's own is open: a quiet neutral, never an alarm hue. */
export const SECURITY_CALM = "var(--ash)";

/**
 * Whether the Security group draws calm: its module is off (nothing of the reader's can be open), or the banner's answer
 * is in and the reader's own registry holds no open critical or high work. A sampled answer is passed as no alert.
 */
export function securityCalm(achillesOn: boolean, answered: boolean, ownAlert: boolean): boolean {
  return !achillesOn || (answered && !ownAlert);
}

/**
 * The header's page title. On the not-found page it says the page is missing, never the name the address spells: an
 * address the install has no page for must not name a module that is not there (Pulse ISA F67, wave 9).
 */
export function headerPageTitle(pathname: string, missing: boolean, personalTitle?: string): string {
  if (missing) return MISSING_PAGE_TITLE;
  if (personalTitle) return personalTitle;
  const current = currentNavItem(pathname, navItems);
  const seg = pathname.split("/")[1] ?? "";
  return current ? navLabel(current.label) : seg ? seg.charAt(0).toUpperCase() + seg.slice(1) : "Today";
}

/** The browser tab's name, "Pulse | <Page>", keyed off the first path segment; "Pulse | Not found" on the not-found page. */
export function tabTitle(pathname: string, missing: boolean, personalTitle?: string): string {
  if (missing) return "Pulse | Not found";
  if (personalTitle) return `Pulse | ${personalTitle}`;
  const seg = pathname.split("/")[1] ?? "";
  const page = seg === "" ? "Home" : seg === "telos" ? "TELOS" : seg.charAt(0).toUpperCase() + seg.slice(1);
  return `Pulse | ${page}`;
}

function BrandMark() {
  return (
    <svg viewBox="0 0 24 24" className="w-6 h-6 shrink-0" aria-hidden>
      <circle cx="12" cy="12" r="9.5" fill="none" stroke="var(--halo)" strokeWidth="1.6" />
      <line x1="12" y1="1" x2="12" y2="8.5" stroke="var(--hand)" strokeWidth="2.6" />
    </svg>
  );
}

/** Live principal-zone date and clock; drawn after mount so the static export never hydrates a stale time. */
function HeaderClock() {
  const [now, setNow] = useState<{ day: string; clock: string } | null>(null);
  useEffect(() => {
    const tick = () => setNow({ day: fmtLongDay(zonedDayKey()), clock: fmtClock(new Date()) });
    tick();
    const t = setInterval(tick, 10_000);
    return () => clearInterval(t);
  }, []);
  if (!now) return <span className="h-5" aria-hidden />;
  return (
    <span className="flex items-center gap-2 whitespace-nowrap text-[13px] sm:text-[15px] leading-5">
      <span className="font-semibold text-bone">{now.day}</span>
      <span className="text-slate" aria-hidden>·</span>
      <span className="font-mono font-medium text-halo">{now.clock}</span>
    </span>
  );
}

export default function AppHeader() {
  const pathname = usePathname();
  const missing = usePageMissing();
  // A page whose module is switched off in PULSE.toml would open with no backend answering it, so it leaves the
  // nav; a group left with no pages leaves with it.
  // ported from public PR #1749, @elhoim
  const isEnabled = useEnabledModules();
  // The Security group wears its alarm-red series colour only while the reader's own Achilles registry holds open
  // critical or high work, the same answer the banner above reads (one query). With the answer in and nothing of the
  // reader's open (a clean install, or one drawn from the shipped sample), it is the calm ash instead, so a first boot
  // never shows a red Security chip over invented data (Pulse ISA F67). Until the answer lands, or if it fails, the
  // group keeps its own colour.
  const achillesOn = isEnabled({ module: "achilles" });
  const { data: banner, isSuccess: bannerIn } = useApi<BannerData>(achillesOn ? ACHILLES_BANNER : null, { refetchInterval: 60_000 });
  const calmSecurity = securityCalm(achillesOn, bannerIn, own(banner)?.alert === true);
  // The principal's own pages (LIFEOS/USER/PULSE/pages) that ask for a nav group join it, read at run time, so an install
  // with none shows none and no page of anyone's is written into the shipped nav (Pulse ISA ISC-1342).
  const { data: personal } = useApi<{ pages: { slug: string; title: string; href: string; nav: string | null }[] }>("/api/personal-pages", { staleTime: 60_000 });
  const groups = useMemo(
    () =>
      navGroups
        .map((g) => ({
          ...g,
          accent: g.id === "security" && calmSecurity ? SECURITY_CALM : g.accent,
          items: [
            ...g.items.filter(isEnabled),
            ...(personal?.pages ?? []).filter((p) => p.nav === g.id).map((p) => ({ href: p.href, label: p.title.toUpperCase(), icon: LayoutGrid, description: "Your own page" })),
          ],
        }))
        .filter((g) => g.items.length > 0),
    [isEnabled, calmSecurity, personal],
  );
  // On a personal page (/<slug>, or /mine?p=<slug>) the header and tab carry the page's own name. The query is read
  // after mount: the static export has none.
  const [mineSlug, setMineSlug] = useState<string | null>(null);
  useEffect(() => setMineSlug(pathname === "/mine" ? new URLSearchParams(window.location.search).get("p") : pathname.split("/")[1] || null), [pathname]);
  const personalTitle = personal?.pages.find((p) => p.slug === mineSlug)?.title;
  const { observerMode, toggleObserverMode } = useObserverMode();
  const { openAsk, daName } = useAsk();

  // The phone's More panel (theme and Observer): Escape or a press outside closes it, and so does a route change.
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRoot = useRef<HTMLDivElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  useEffect(() => setMoreOpen(false), [pathname]);
  useEffect(() => {
    if (!moreOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setMoreOpen(false);
      moreButton.current?.focus();
    };
    const onDown = (e: PointerEvent) => {
      if (moreRoot.current && !moreRoot.current.contains(e.target as Node)) setMoreOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [moreOpen]);

  // Browser-tab naming: every page reads "Pulse | <Page>" keyed off the first path segment.
  // Next's streamed metadata commit can land AFTER this effect on initial load and reset the
  // title to the layout default, so re-assert via a short-lived observer until it settles.
  useEffect(() => {
    const want = tabTitle(pathname, missing, personalTitle);
    const assert = () => { if (document.title !== want) document.title = want; };
    assert();
    const obs = new MutationObserver(assert);
    obs.observe(document.head, { childList: true, characterData: true, subtree: true });
    const settle = setTimeout(() => obs.disconnect(), 3000);
    return () => { obs.disconnect(); clearTimeout(settle); };
  }, [pathname, missing, personalTitle]);

  const isActive = (href: string) => isActiveHref(pathname, href);
  const agentsItem = pinnedNav;
  const pageTitle = headerPageTitle(pathname, missing, personalTitle);

  const agentsActive = isActive(agentsItem.href);

  return (
    <header className="pulse-app-header relative lg:sticky top-0 z-50">
      <div className="max-w-[1920px] mx-auto px-4 sm:px-8 xl:flex xl:gap-8">
        <div className="min-w-0 xl:flex-1">
        {/* ── Ident. Laptop: brand and page title, date, clock and freshness, then the controls with Agents pinned at the
            right. Phone: one row of brand, title and three 44 px buttons (search, Agents, More for the theme and
            Observer), then one line of date, clock and freshness, so the groups sit near the top. ── */}
        <div className="flex flex-wrap items-center gap-x-3 sm:gap-x-6 gap-y-1.5 pt-3 pb-2.5 sm:pt-3.5 sm:gap-y-2">
          <Link href="/" className="order-1 flex items-center gap-[11px] min-w-0 max-sm:flex-1 sm:shrink-0" aria-label="Pulse home">
            <BrandMark />
            {/* On a phone the ring alone carries the brand, so the page title has the room. */}
            <span className="shrink-0 max-sm:hidden text-[22px] leading-7 font-bold tracking-[0.03em] text-halo">Pulse</span>
            <span
              className="min-w-0 text-[19px] sm:text-[22px] leading-7 font-normal tracking-[0.01em] text-halo sm:pl-3 sm:border-l border-[color:color-mix(in_srgb,var(--halo)_28%,transparent)] sm:whitespace-nowrap max-sm:leading-6 max-sm:break-words"
              title={pageTitle}
            >
              {pageTitle}
            </span>
          </Link>

          <div className="order-3 sm:order-2 flex items-center gap-x-4 min-w-0 max-sm:basis-full">
            <HeaderClock />
            <TabFreshnessPill className="shrink-0" />
          </div>

          <div ref={moreRoot} className="order-2 sm:order-3 relative flex items-center gap-x-4 max-sm:gap-x-0.5 ml-auto shrink-0">
            {/* Theme and Observer: inline from sm up; on a phone, a panel under the More button. */}
            <div
              id="pulse-header-more"
              className={cn(
                "sm:flex sm:items-center sm:gap-x-4",
                moreOpen
                  ? "max-sm:flex max-sm:flex-col max-sm:items-stretch max-sm:gap-1 max-sm:absolute max-sm:right-0 max-sm:top-full max-sm:mt-2 max-sm:z-[60] max-sm:w-[min(300px,calc(100vw-32px))] max-sm:rounded-lg max-sm:border max-sm:border-line-2 max-sm:bg-midnight max-sm:p-2 max-sm:shadow-[0_24px_60px_-12px_rgba(0,0,0,0.7)] max-sm:[&>*]:min-h-[44px] max-sm:[&>*]:px-2 max-sm:[&_button]:min-h-[44px] max-sm:[&_button]:min-w-[44px]"
                  : "max-sm:hidden",
              )}
            >
              <ThemePicker />
              <button
                type="button"
                onClick={toggleObserverMode}
                aria-pressed={observerMode}
                className={cn("flex items-center gap-1.5 text-[13px] font-semibold transition-colors", observerMode ? "text-halo" : "text-ash hover:text-halo")}
                title={observerMode ? "Observer mode on: example data stands in for private values" : "Toggle observer mode"}
              >
                {observerMode ? <Ghost className="w-4 h-4" strokeWidth={1.6} /> : <Eye className="w-4 h-4" strokeWidth={1.6} />}
                <span>Observer</span>
                <span className="font-mono text-[12px] text-pewter">{observerMode ? "on" : "off"}</span>
              </button>
              {/* The Easter egg's door (ThemeISA HALO-39): a faint Earth that fades the page away to show the
                  backdrop, the same as pressing B. On a phone it sits in the More panel. It is drawn as Earth
                  is right now, its phase and lit side as the backdrop shows them (HALO-40). */}
              <button
                type="button"
                onClick={toggleRoomReveal}
                className="flex items-center gap-1.5 text-[13px] font-semibold text-ash opacity-60 hover:opacity-100 hover:text-halo transition-[opacity,color]"
                title="Show the background (B, or hold B to peek)"
                aria-label="Show the background"
              >
                <LiveEarth />
                <span className="sm:hidden">Background</span>
              </button>
            </div>

            {/* Ask the DA about this page (Pulse ISA F62, ISC-1183); "." opens the same ask from anywhere outside a text box. */}
            {headerAskAllowed(pathname) && !observerMode && (
              <button
                type="button"
                data-ask="page"
                onClick={() => openAsk(null)}
                className="flex items-center justify-center gap-1.5 text-ash hover:text-halo transition-colors max-sm:w-11 max-sm:h-11"
                title={"Ask " + daName + " about this page (.)"}
                aria-label={"Ask " + daName + " about this page"}
              >
                <MessageCircle className="w-4 h-4 max-sm:w-5 max-sm:h-5" strokeWidth={1.6} />
                <span className="text-[13px] font-semibold max-sm:hidden">Ask</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => openPalette(null)}
              className="flex items-center justify-center gap-1.5 text-ash hover:text-halo transition-colors max-sm:w-11 max-sm:h-11"
              title="Jump to anything (⌘K)"
              aria-label="Jump to anything (⌘K)"
            >
              <Search className="w-4 h-4 max-sm:w-5 max-sm:h-5" strokeWidth={1.6} />
              <span className="font-mono text-[12px] text-pewter max-sm:hidden">⌘K</span>
            </button>

            {/* Agents: pinned on every page, drawn as the live crown (ISC-916): no text beside it, the picture is the status. */}
            <Link
              href={agentsItem.href}
              aria-current={agentsActive ? "page" : undefined}
              className="flex xl:hidden items-center justify-center shrink-0 max-sm:w-11 max-sm:h-11 rounded-full transition-[filter] hover:brightness-125"
            >
              <AgentsCrown active={agentsActive} />
            </Link>

            <button
              type="button"
              ref={moreButton}
              onClick={() => setMoreOpen((v) => !v)}
              aria-expanded={moreOpen}
              aria-controls="pulse-header-more"
              aria-label={"Theme and Observer" + (observerMode ? ", Observer on" : "")}
              className={cn("sm:hidden flex items-center justify-center w-11 h-11 rounded-md", moreOpen ? "bg-surface-3 text-halo" : observerMode ? "text-halo" : "text-ash")}
            >
              {observerMode ? <Ghost className="w-5 h-5" strokeWidth={1.6} /> : <SlidersHorizontal className="w-5 h-5" strokeWidth={1.6} />}
            </button>
          </div>
        </div>

        {/* ── The grouped nav ── */}
        <GroupNav groups={groups} pathname={pathname} />
        </div>

        {/* ── Agents, pinned: at laptop widths the big live dial in its own column (ISC-934); narrower, the crown above. ── */}
        <Link
          href={agentsItem.href}
          aria-current={agentsActive ? "page" : undefined}
          className="group/dial relative hidden xl:flex items-center shrink-0 py-[3px] rounded-lg"
        >
          <AgentsDial active={agentsActive} />
        </Link>
      </div>
    </header>
  );
}
