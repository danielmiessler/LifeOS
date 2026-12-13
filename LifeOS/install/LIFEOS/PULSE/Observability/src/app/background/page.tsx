"use client";

// /background (ThemeISA HALO-36): the Easter egg the command palette opens. The room's backdrop is drawn
// here in full and at full strength (components/theme/RoomField.tsx reads the path), with one panel saying
// what it is and how it works. "See it alone" fades the panel and the header away until any key or click.
// The page is left out of the nav on purpose: ⌘K "Show the background" is the way in.

import { useEffect, useRef, useState } from "react";
import { ChevronDown, Earth } from "lucide-react";
import { toggleRoomReveal } from "@/lib/room-field/reveal";

const SEEING: string[] = [
  "Earth's phase, its tilt, the face turned toward the landing site and its day and night sides all come from the clock. City lights show on the night side.",
  "North is up and east is to the right, the way Earth is usually shown.",
  "The number at the top of Earth is how much of it is lit as we see it from the Moon, the same figure as PHASE in the panel. Where the header or a page covers the top, it sits at the highest open spot on Earth.",
  "One liberty: from the site Earth really hangs 60 to 75 degrees up and about 2 degrees wide. It is drawn lower and far larger so it can share the view with the horizon.",
  "The stars to magnitude 5 and the five bright planets sit in their true directions from Earth, the brightest named. Distances from Earth's edge are at the sky's own scale, so the enlarged Earth hides only what is really behind it.",
  "The amber disc is the Sun, placed the same way: behind Earth during an eclipse, beside it when close, and at the sky's edge with its distance from Earth when it is out of view.",
  "Beside the site plate the Sun, Earth and Moon are drawn from above, both orbits in one disc: the Moon's orbit is tilted only 5.1° to Earth's, so seen from above it lies flat. Its ring is enlarged (true to scale it would be 1/390 the size of Earth's orbit), and the dial prints by how much (MOON ×120 means the ring is drawn 120 times its true size against Earth's orbit). Next to it the same disc is shown side-on, with the Moon's height above or below it over four weeks: a new moon casts a shadow on Earth only when the Moon is near the plane. The hairline from the Moon to Earth is our line of sight from Tranquility, and the amber line under the dial says where the Sun is from where we stand, facing Earth: behind us, to one side, or on the far side of Earth.",
  "The panel along the ground gives the true figures: a horizon scale with real bearings, where Earth and the Sun stand on it, Earth's distance and light time, its phase, how far through the lunar day or night it is, and the next sunrise or sunset.",
];

const WORKS: string[] = [
  "Positions come from astronomy-engine, an open-source ephemeris library bundled into Pulse and run in your browser. The tests check its numbers against NASA JPL Horizons at ten moments across a month.",
  "The map is Natural Earth's public-domain 1:110m land, coastlines and cities of 250,000 people or more. The stars are the Yale Bright Star Catalog (public domain).",
  "It is one canvas behind the whole app. It loads after the page has painted, redraws every 30 seconds (Earth turns a quarter of a degree a minute), stops while the tab is hidden and never holds more than four million pixels.",
  "Earth is drawn in Scanlines: land read out line by line, with the night side kept at 42% of the day side's brightness so the whole planet stays readable.",
  "Light and shadow come from one model: every point on Earth and at the landing site sees the share of the Sun's disc that the Moon, Earth (with its 88 km of opaque lower air) and the horizon leave it. Eclipses of both kinds and the hour a lunar sunrise takes come out of it, checked against astronomy-engine's own eclipse predictions. Earth's air bends some sunlight around it, so while the Sun is behind Earth a warm ring shows at its edge, brightest on the Sun's side, and the ground takes a faint copper.",
];

function Section({ title, items }: { title: string; items: string[] }) {
  return (
    <section className="mt-5">
      <h2 className="text-[15px] font-bold text-halo">{title}</h2>
      <ul className="mt-2 space-y-2">
        {items.map((t) => (
          <li key={t} className="flex gap-2 text-[14px] leading-relaxed text-ash">
            <span aria-hidden className="mt-[9px] h-px w-2 shrink-0 bg-pewter" />
            <span>{t}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default function BackgroundPage() {
  // Open on a wide screen, where the panel sits beside Earth; folded to its title on a phone, where it
  // would cover the scene. One tap on the title changes it.
  const [open, setOpen] = useState(true);
  useEffect(() => { setOpen(window.matchMedia("(min-width: 768px)").matches); }, []);

  // Open, the panel ends above the horizon, where the ground's instrument panel starts (engine.ts
  // horizonY: the lower of 88% of the height and 128 px above the bottom), and scrolls inside itself.
  const box = useRef<HTMLElement>(null);
  const [maxH, setMaxH] = useState<number | undefined>(undefined);
  useEffect(() => {
    const fit = (): void => {
      const el = box.current;
      if (!el) return;
      const h = window.innerHeight, horizon = Math.min(h * 0.88, h - 128);
      setMaxH(Math.max(200, Math.round(horizon - el.getBoundingClientRect().top - 16)));
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);

  return (
    <div className="px-4 sm:px-8 pt-6" data-room-page-info>
      <article
        ref={box}
        className="glass rounded-lg w-full max-w-[480px] overflow-y-auto"
        style={{ maxHeight: open ? maxH : undefined }}
      >
        <div className="flex items-center gap-3 p-4 sm:px-6 sm:pt-5">
          <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex flex-1 min-w-0 items-center gap-3 text-left">
            <Earth className="w-5 h-5 text-halo shrink-0" strokeWidth={1.5} />
            <h1 className="text-[19px] sm:text-[24px] leading-tight flex-1 min-w-0">The background</h1>
            <ChevronDown className={`w-4 h-4 text-pewter shrink-0 transition-transform ${open ? "rotate-180" : ""}`} strokeWidth={1.5} aria-hidden />
            <span className="sr-only">{open ? "Fold the note" : "What this is"}</span>
          </button>
          {!open && <SeeAlone />}
        </div>
        {open && (
          <div className="px-4 pb-5 sm:px-6 sm:pb-6">
            <p className="text-[14.5px] leading-relaxed text-ash">
              Earth as it hangs over Tranquility Base right now, where Apollo 11 landed on 20 July 1969. Every other page draws it quietly
              behind the instrument; here it is drawn in full.
            </p>
            <Section title="What you're seeing" items={SEEING} />
            <Section title="How it works" items={WORKS} />
            <section className="mt-5">
              <h2 className="text-[15px] font-bold text-halo">Your settings</h2>
              <p className="mt-2 text-[14px] leading-relaxed text-ash">
                In the theme picker, Background sets how much of it shows behind the other pages and Size sets how large Earth is drawn.
                On any page, press B (or the faint Earth in the header) to see it alone; hold B to peek and let go to come back.
              </p>
            </section>
            <div className="mt-6 flex items-center gap-3">
              <SeeAlone />
              <span className="text-[12.5px] text-pewter">Any key or click brings this back.</span>
            </div>
          </div>
        )}
      </article>
    </div>
  );
}

function SeeAlone() {
  return (
    <button
      type="button"
      onClick={toggleRoomReveal}
      className="shrink-0 rounded-md border border-[color:var(--hand)] px-3 py-1.5 text-[13.5px] font-semibold text-[color:var(--hand)] hover:bg-[color:color-mix(in_srgb,var(--hand)_12%,transparent)] transition-colors"
    >
      See it alone
    </button>
  );
}
