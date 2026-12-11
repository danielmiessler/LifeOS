"use client";

// The theme picker in the shared header (ThemeISA HALO-11, HALO-12, HALO-19). From sm up, one tap on the
// trigger opens the gallery (components/theme/ThemeGallery) and a second tap on a card picks it; on a phone
// the picker sits in the header's More panel and draws the gallery right there, so More then a card is
// still two taps. Pointing at a card or arrowing onto it previews that theme on the whole page; leaving
// without a pick (pointer out, Esc, a click away) puts the page back exactly as it was, and only a pick is
// stored. The sun/moon button flips dark and light in one tap. layout.tsx applies the stored pick before
// first paint.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Moon, Palette, Sun } from "lucide-react";
import { cn } from "@/lib/utils";
import { THEMES, THEME_GROUPS, STORAGE_KEY, applyChoice, readChoice, themeById, type Mode } from "@/lib/themes";
import { cancelPreviewAnnouncement, previewChoice, restoreRoot, snapshotRoot, type RootSnapshot } from "@/lib/theme-preview";
import { ThemeGallery, type GallerySection } from "@/components/theme/ThemeGallery";

type Choice = { theme: string; mode: Mode };

/** The gallery's groups in the library's order; every theme lands in exactly one. */
export function gallerySections(): GallerySection[] {
  return THEME_GROUPS.map((g) => ({
    id: g.id,
    name: g.name,
    items: THEMES.filter((t) => t.group === g.id).map((t) => ({ theme: t, blurb: t.blurb })),
  })).filter((s) => s.items.length > 0);
}

const PHONE = "(max-width: 639px)";
const subscribePhone = (cb: () => void) => { const m = window.matchMedia(PHONE); m.addEventListener("change", cb); return () => m.removeEventListener("change", cb); };
const usePhone = () => useSyncExternalStore(subscribePhone, () => window.matchMedia(PHONE).matches, () => false);

type Place = { top: number; left: number; width: number; maxHeight: number };

export function ThemePicker() {
  const [choice, setChoice] = useState<Choice | null>(null);
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<Place | null>(null);
  const [previewing, setPreviewing] = useState<string | null>(null);
  const phone = usePhone();
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const snap = useRef<RootSnapshot | null>(null);
  const sections = useRef<GallerySection[] | null>(null);
  sections.current ??= gallerySections();

  useEffect(() => {
    let raw: string | null = null;
    try { raw = localStorage.getItem(STORAGE_KEY); } catch { /* storage blocked: the default stands */ }
    const c = readChoice(raw);
    // Re-assert the stored theme on <html>, in case anything re-rendered the root since the pre-paint script ran.
    if (document.documentElement.dataset.theme !== c.theme || document.documentElement.dataset.mode !== c.mode) applyChoice(c.theme, c.mode);
    setChoice(c);
  }, []);

  const cur: Choice = choice ?? { theme: "halo", mode: "dark" };

  const preview = useCallback((id: string) => {
    snap.current ??= snapshotRoot();
    previewChoice(id, cur.mode);
    setPreviewing(id);
  }, [cur.mode]);

  const endPreview = useCallback(() => {
    setPreviewing(null);
    if (!snap.current) return;
    restoreRoot(snap.current);
    snap.current = null;
  }, []);

  const pick = useCallback((theme: string, mode: Mode) => {
    cancelPreviewAnnouncement();
    snap.current = null;
    setPreviewing(null);
    applyChoice(theme, mode);
    setChoice({ theme, mode });
  }, []);

  const close = useCallback((refocus: boolean) => {
    endPreview();
    setOpen(false);
    if (refocus) trigger.current?.focus();
  }, [endPreview]);

  // Whatever unmounts the picker mid-preview, the page keeps the stored theme.
  useEffect(() => () => { if (snap.current) restoreRoot(snap.current); }, []);
  useEffect(() => { if (phone && open) close(false); }, [phone, open, close]);

  const measure = useCallback(() => {
    const r = box.current?.getBoundingClientRect();
    if (!r) return;
    const vw = window.innerWidth, vh = window.innerHeight;
    const width = Math.min(800, vw - 32);
    const left = Math.min(Math.max(16, r.right - width), vw - 16 - width);
    const top = r.bottom + 10;
    setPlace({ top, left, width, maxHeight: Math.max(240, vh - top - 16) });
  }, []);

  useLayoutEffect(() => { if (open) measure(); }, [open, measure]);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      if (box.current?.contains(t) || panel.current?.contains(t)) return;
      close(false);
    };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); close(true); } };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    window.addEventListener("resize", measure);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
      window.removeEventListener("resize", measure);
    };
  }, [open, close, measure]);

  // On open, the current theme's card takes focus, so arrows start from it.
  useEffect(() => {
    if (!open || !place) return;
    const id = requestAnimationFrame(() => {
      const el = panel.current?.querySelector<HTMLElement>('[data-theme-card][aria-selected="true"]');
      el?.scrollIntoView({ block: "center" });
      el?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(id);
  }, [open, place]);

  // On a phone the gallery lives in the header's More panel; each time that panel opens, scroll the current
  // theme's card into the gallery's view so a pick from the lower groups starts where the viewer is.
  useEffect(() => {
    if (!phone || !box.current) return;
    const host = box.current;
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      const list = host.querySelector<HTMLElement>('[role="listbox"]');
      const card = host.querySelector<HTMLElement>('[data-theme-card][aria-selected="true"]');
      if (!list || !card) return;
      list.scrollTop += card.getBoundingClientRect().top - list.getBoundingClientRect().top - 36;
    });
    seen.observe(host);
    return () => seen.disconnect();
  }, [phone]);

  // Tab stays inside the open gallery; Esc or a pick is the way out.
  const trapTab = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Tab" || !panel.current) return;
    const stops = [...panel.current.querySelectorAll<HTMLElement>('button, input, [tabindex="0"]')];
    if (stops.length === 0) return;
    const i = stops.indexOf(document.activeElement as HTMLElement);
    const next = e.shiftKey ? (i <= 0 ? stops.length - 1 : i - 1) : (i === stops.length - 1 ? 0 : i + 1);
    e.preventDefault();
    stops[next]!.focus();
  };

  const onMode = (m: Mode) => { pick(cur.theme, m); };
  const name = themeById(cur.theme).name;

  if (phone) {
    return (
      <div
        ref={box}
        className="w-full py-1"
        data-theme-picker="inline"
        onPointerLeave={endPreview}
        onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) endPreview(); }}
      >
        <ThemeGallery
          sections={sections.current}
          current={cur.theme}
          previewing={previewing}
          mode={cur.mode}
          variant="inline"
          onPick={(id) => pick(id, cur.mode)}
          onPreview={preview}
          onMode={onMode}
        />
      </div>
    );
  }

  return (
    <div ref={box} className="relative flex items-center gap-2.5 shrink-0" data-theme-picker="popover">
      <button
        ref={trigger}
        type="button"
        onClick={() => (open ? close(false) : setOpen(true))}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={cn("flex items-center gap-1.5 text-[13px] font-semibold transition-colors", open ? "text-halo" : "text-ash hover:text-halo")}
        title="Change the theme"
      >
        <Palette className="w-4 h-4" strokeWidth={1.6} />
        <span>{name}</span>
        <ChevronDown className={cn("w-3.5 h-3.5 transition-transform", open && "rotate-180")} strokeWidth={1.8} />
      </button>
      <button
        type="button"
        onClick={() => pick(cur.theme, cur.mode === "dark" ? "light" : "dark")}
        className="text-ash hover:text-halo transition-colors"
        aria-label={cur.mode === "dark" ? "Switch to light" : "Switch to dark"}
        title={cur.mode === "dark" ? "Switch to light" : "Switch to dark"}
      >
        {cur.mode === "dark" ? <Sun className="w-4 h-4" strokeWidth={1.6} /> : <Moon className="w-4 h-4" strokeWidth={1.6} />}
      </button>

      {open && place && createPortal(
        <div
          ref={panel}
          role="dialog"
          aria-label="Choose a theme"
          aria-modal="false"
          onKeyDown={trapTab}
          onPointerLeave={endPreview}
          className="glass-raised fixed z-[80] flex flex-col overflow-hidden rounded-xl"
          style={{ top: place.top, left: place.left, width: place.width, maxHeight: place.maxHeight }}
        >
          <ThemeGallery
            sections={sections.current}
            current={cur.theme}
            previewing={previewing}
            mode={cur.mode}
            variant="popover"
            onPick={(id) => { pick(id, cur.mode); setOpen(false); trigger.current?.focus(); }}
            onPreview={preview}
            onMode={onMode}
          />
        </div>,
        document.body,
      )}
    </div>
  );
}
