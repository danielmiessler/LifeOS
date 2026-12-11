"use client";

/**
 * /styleguide — the standing Pulse style guide, rendered WITH the real
 * primitives it documents. This page is both spec and proof: if the
 * material system regresses, this page shows it first.
 *
 * Halo (2026-11-16): the room, light and hairlines instead of boxes,
 * Jura for words and Geist Mono for numbers. Guide: Observability/HALO-GUIDE.md.
 *
 * It is a design reference, not a data page, so it carries no Sample mark and says so beside its title; it reads in a
 * narrower column than the dashboards so its sections fill their width (Pulse ISA F67, wave 9 review).
 */

import { useState } from "react";
import {
  Panel,
  PanelHeader,
  PageShell,
  PageHeader,
  StatTile,
  TabBar,
  TickRule,
  Gauge,
  IndexRow,
  Pill,
  EmptyState,
  type Dim,
} from "@/components/ui/chrome";
import {
  Gem,
  Activity,
  Layers,
  Type,
  Droplets,
  Wind,
  HeartPulse,
  Wallet,
  Feather,
  Ghost,
} from "lucide-react";

const DIMS: { dim: Dim; label: string }[] = [
  { dim: "health", label: "Health" },
  { dim: "money", label: "Money" },
  { dim: "freedom", label: "Freedom" },
  { dim: "creative", label: "Creative" },
  { dim: "relationships", label: "Relations" },
  { dim: "rhythms", label: "Rhythms" },
  { dim: "blue", label: "Instrument" },
  { dim: "ok", label: "OK" },
  { dim: "warn", label: "Warn" },
  { dim: "err", label: "Error" },
];

const TOKENS: { name: string; varName: string; note: string }[] = [
  { name: "Halo", varName: "--halo", note: "the instrument: rings, primary text, big readouts" },
  { name: "Bone", varName: "--bone", note: "body text" },
  { name: "Ash", varName: "--ash", note: "secondary text, labels, past items" },
  { name: "Pewter", varName: "--pewter", note: "captions, units, mono metadata — the dimmest text allowed" },
  { name: "Slate", varName: "--slate", note: "separators, unlit ticks — never text" },
  { name: "Lead", varName: "--lead", note: "tracks, the empty gauge track — never text" },
  { name: "Lapis", varName: "--lapis", note: "the light pool behind the page — no small text on it" },
  { name: "Midnight", varName: "--midnight", note: "the room (drawn by the shell, never by a page)" },
  { name: "Hand", varName: "--hand", note: "now / current / the one primary action — nothing else" },
  { name: "Flare", varName: "--flare", note: "alarms and failures only" },
  { name: "Warn", varName: "--warn", note: "cautions, not alarms" },
  { name: "Glow", varName: "--glow", note: "room light" },
  { name: "Surface 1–3", varName: "--surface-2", note: "translucent glass: sunken, crystal, hover — never a page slab" },
  { name: "Line 1–3", varName: "--line-2", note: "hairline → rule or glass rim → hover rim" },
];

export default function StyleguidePage() {
  const [tab, setTab] = useState<string>("materials");

  return (
    <PageShell className="w-full max-w-[1200px] mx-auto">
      <PageHeader
        icon={Gem}
        title={
          <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
            Pulse Halo
            <span data-design-reference="" className="inline-flex items-center rounded-full border border-[color:var(--line-2)] px-2.5 py-0.5 text-[12.5px] font-semibold leading-5 text-ash">
              Design reference
            </span>
          </span>
        }
        subtitle="How every Pulse page is drawn: the room, light and hairlines instead of boxes. These are the primitives and the two faces used across Pulse; nothing on this page is data."
      />

      <TabBar
        tabs={[
          { id: "materials", label: "Materials", icon: Layers },
          { id: "type", label: "Type", icon: Type },
          { id: "color", label: "Color", icon: Droplets },
          { id: "motion", label: "Motion", icon: Wind },
        ]}
        active={tab}
        onChange={setTab}
      />

      {/* ── Principles — always visible; the contract in five lines ── */}
      <Panel>
        <PanelHeader title="Principles" icon={Gem} />
        <div className="grid lg:grid-cols-2 gap-x-10 gap-y-2 text-[15px] font-medium text-bone leading-relaxed">
          <p><span className="font-bold text-halo">Every page is one instrument.</span> The page&apos;s most important answer is read first; sections are drawn around it with light and lines, not boxes.</p>
          <p><span className="font-bold text-halo">The room belongs to Pulse.</span> The room gradient, its glow pool, rays and a dot lattice sit behind every page. Pages never paint a background.</p>
          <p><span className="font-bold text-halo">Two faces:</span> Jura for words, Geist Mono for numbers, times, counts and codes. Nothing under 12 px, no all-caps eyebrows.</p>
          <p><span className="font-bold text-halo">Each colour has one job.</span> <span className="text-halo">Halo</span> is the instrument, <span className="text-hand">hand</span> is now and the one primary action, <span className="text-flare">flare</span> is an alarm.</p>
          <p className="lg:col-span-2"><span className="font-bold text-halo">Use the chrome kit.</span> Panel, PanelHeader, TickRule, StatTile, Gauge, IndexRow, TabBar, Pill — never hand-rolled cards or bespoke palettes.</p>
        </div>
      </Panel>

      {tab === "materials" && (
        <>
          <div className="grid md:grid-cols-2 gap-x-10 gap-y-8">
            <Panel>
              <PanelHeader title="Panel — the hairline section" icon={Layers} meta="default" />
              <TickRule total={15} lit={3} label="3 of 15 lit: the counting rule" />
              <p className="text-[14px] font-medium text-ash">The default section: a hairline rule with one lit tick at its start, content straight on the room. No box. The tick rule under a heading counts the section — every tick is a real unit.</p>
            </Panel>
            <Panel>
              <PanelHeader title="Crystal — the one glass" icon={Layers} meta="a disc lens" />
              <div className="flex flex-wrap items-center gap-x-8 gap-y-4 min-w-0">
                {/* The crystal is a lens, never a card: a disc of glass with a rim, an inner rim and a tint dark enough for text. */}
                <div
                  aria-hidden
                  className="relative w-[148px] h-[148px] rounded-full shrink-0 flex items-center justify-center"
                  style={{
                    background:
                      "radial-gradient(circle at 50% 50%, color-mix(in srgb, var(--abyss) 84%, transparent), color-mix(in srgb, var(--navy) 50%, transparent))",
                    backdropFilter: "blur(5px) saturate(1.35)",
                    WebkitBackdropFilter: "blur(5px) saturate(1.35)",
                    border: "1.2px solid color-mix(in srgb, var(--halo) 34%, transparent)",
                  }}
                >
                  <span className="absolute inset-[6px] rounded-full border border-line-1" />
                  <span className="font-sans font-light text-[30px] leading-none text-halo">61</span>
                </div>
                <p className="flex-1 min-w-[200px] text-[14px] font-medium text-ash">
                  The only filled surface is the crystal, and it is a lens: a disc of glass the room bends through, with a rim and an inner rim. Never a frosted card or a boxed slab. Overlays (the palette, popovers) are the one other place glass appears.
                </p>
              </div>
            </Panel>
          </div>
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-x-10 gap-y-8">
            <StatTile label="Hover physics" value="rim" unit="lights" icon={Activity} sub="the rule brightens, nothing lifts" />
            <StatTile label="Health" value="87" unit="%" icon={HeartPulse} dim="health" sub="dimension-tinted example" />
            <StatTile label="Money" value="42.5k" icon={Wallet} dim="money" sub="light numeral, mono sub-line" />
            <StatTile label="Empty states" value="soft" icon={Ghost} dim="neutral" sub="never blank panels" />
          </div>
          <div className="grid md:grid-cols-2 gap-x-10 gap-y-8">
            <Panel>
              <PanelHeader title="Gauge — a bounded value" icon={Activity} meta="270° ring" />
              {/* A phone centres the third gauge under the first two; from sm up the three share one row (wave 9 round 2). */}
              <div className="flex flex-wrap justify-center items-end gap-x-10 gap-y-6 sm:grid sm:grid-cols-3 sm:justify-items-center sm:gap-x-4">
                <Gauge value={87} label="Example score" delta="+2 vs last week" />
                <Gauge value={42} max={60} label="Of a target" delta="of 60 · 18 to go" />
                <Gauge value={12} label="A failing value" delta="alarm only" alarm />
              </div>
            </Panel>
            <Panel>
              <PanelHeader title="IndexRow — a ranked list" icon={Activity} meta="3 rows" />
              <IndexRow rank={0} code="1" name="The most important row is brightest" readout="14:30" />
              <IndexRow rank={1} code="2" name="Secondary rows sit in bone" readout="2d" />
              <IndexRow rank={2} code="3" name="The rest recede to ash" readout="3 failing" alarm />
            </Panel>
          </div>
          <Panel hover>
            <PanelHeader title="Interactive panel" icon={Activity} meta="hover me" />
            <p className="flex items-center gap-2 text-[14px] font-medium text-ash">
              <Feather className="w-4 h-4 shrink-0 text-pewter" strokeWidth={1.4} />
              This section lights its rule on hover: light, not lift.
            </p>
          </Panel>
          <Panel>
            <PanelHeader title="EmptyState — nothing here yet" icon={Ghost} />
            <EmptyState icon={Feather} title="A quiet placeholder." hint="Never a blank panel." className="py-6" />
          </Panel>
        </>
      )}

      {tab === "type" && (
        <Panel>
          <PanelHeader title="The two voices" icon={Type} meta="Jura · Geist Mono" />
          <div className="flex flex-col gap-6 py-2">
            <div>
              <div className="font-sans font-light text-[48px] leading-none text-halo">61</div>
              <div className="text-[12.5px] font-semibold text-pewter mt-2">Big readout · Jura 300 at 36–48 · halo</div>
            </div>
            <div>
              <div className="font-sans font-light text-[32px] leading-tight text-halo">Jura light — page titles</div>
              <div className="text-[12.5px] font-semibold text-pewter mt-1">Page title · Jura 300 at 30–32 · PageHeader draws it</div>
            </div>
            <div>
              <div className="font-sans font-bold text-[17px] text-halo">Jura bold — section heads</div>
              <div className="text-[12.5px] font-semibold text-pewter mt-1">Section heading · Jura 700 at 17 · PanelHeader draws it</div>
            </div>
            <div>
              <div className="font-sans font-bold text-[15.5px] text-halo">Primary row · Jura 700 at 15.5</div>
              <p className="max-w-[64ch] text-[15px] font-medium text-bone mt-1">Body rows are Jura 500–600 at 14–15 in bone or ash. Jura carries every word: labels, names, sentences.</p>
              <div className="text-[12.5px] font-semibold text-pewter mt-1">Captions · Jura 600 at 12.5 · pewter</div>
            </div>
            <div>
              <span className="font-mono text-[24px] text-halo">31337 · 8.23.0 · 14/16 · 14:30</span>
              <div className="text-[12.5px] font-semibold text-pewter mt-1">Geist Mono — the technical voice. Numbers, times, counts and codes. Tabular figures keep changing values aligned.</div>
            </div>
          </div>
        </Panel>
      )}

      {tab === "color" && (
        <>
          <Panel>
            <PanelHeader title="Tokens" icon={Droplets} meta="src/lib/themes.ts is the single source" />
            <div className="grid sm:grid-cols-2 gap-x-10 gap-y-3">
              {TOKENS.map((t) => (
                <div key={t.name} className="flex items-center gap-3">
                  <span
                    className="w-9 h-9 rounded-full border border-line-2 shrink-0"
                    style={{ background: `var(${t.varName})` }}
                  />
                  <div className="min-w-0">
                    <div className="text-[15px] font-bold text-halo">{t.name} <span className="font-mono font-normal text-[12px] text-pewter">{t.varName}</span></div>
                    <div className="text-[13px] font-medium text-ash">{t.note}</div>
                  </div>
                </div>
              ))}
              <div className="flex items-center gap-3 sm:col-span-2">
                <div className="flex shrink-0">
                  {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                    <span
                      key={n}
                      className="w-6 h-9 first:rounded-l-full last:rounded-r-full border border-line-2"
                      style={{ background: `var(--series-${n})` }}
                    />
                  ))}
                </div>
                <div className="min-w-0">
                  <div className="text-[15px] font-bold text-halo">Series 1–8 <span className="font-mono font-normal text-[12px] text-pewter">--series-1..8</span></div>
                  <div className="text-[13px] font-medium text-ash">chart series, in order</div>
                </div>
              </div>
            </div>
          </Panel>
          <Panel>
            <PanelHeader title="Dimension and status tags" icon={Droplets} />
            <div className="flex flex-wrap gap-x-5 gap-y-2">
              {DIMS.map(({ dim, label }) => (
                <Pill key={dim} dim={dim}>{label}</Pill>
              ))}
            </div>
            <p className="text-[13px] font-medium text-pewter mt-3">Life dimensions and status states are derived from the active theme's text ladder; halo carries the instrument; hand marks only what is current.</p>
          </Panel>
        </>
      )}

      {tab === "motion" && (
        <Panel>
          <PanelHeader title="Four gestures, no more" icon={Wind} />
          <div className="grid gap-3 text-[15px] font-medium text-bone max-w-[86ch]">
            <p><span className="font-bold text-halo">The flow.</span> The one ambient motion: a dashed arc in hand running from now to next on a ring.</p>
            <svg viewBox="0 0 320 24" className="w-full max-w-[320px] h-6" aria-hidden>
              <line x1={4} y1={12} x2={316} y2={12} stroke="var(--lead)" strokeWidth={2} />
              <path d="M4 12H316" className="halo-flow" />
            </svg>
            <p><span className="font-bold text-halo">Page enter.</span> One 480ms rise per navigation, applied by PageShell. Content never staggers item-by-item.</p>
            <p><span className="font-bold text-halo">Hover light.</span> Interactive sections brighten their rule and glass brightens its rim in 200–250ms. Nothing lifts.</p>
            <p><span className="font-bold text-halo">The alarm pulse.</span> <span className="text-flare halo-alarm">Critical items only</span> breathe slowly; nothing else blinks.</p>
            <p className="text-[13px] font-semibold text-pewter">Transitions use CSS timing. Reduced-motion preferences remove the page entrance animation.</p>
          </div>
        </Panel>
      )}
    </PageShell>
  );
}
