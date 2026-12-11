# Halo style guide

Pulse runs on the Halo system: a deep-blue room, light and hairlines instead of boxes, Jura for words and Geist Mono for numbers. The shared layer is done. A page is drawn in the same vocabulary and shows what it shows; the live reference is the Style page (`/styleguide`).

## What the shared layer already gives you

- **The room** is drawn behind every page: `body::before` paints the ground and the vignette, and one fixed canvas (`components/theme/RoomField.tsx`) draws the backdrop, Tranquility: Earth as it stands right now, seen from the Moon, soft behind the page. The theme picker's Background and Size sliders set how much of it shows and how large Earth is. Never paint a page background. Remove any full-page `bg-*`, `min-h-screen bg-…`, or any `html`/`body` background in your route's CSS.
- **The header** shows every destination, the clock and the page title. Don't add page-level nav for global destinations.
- **The fonts.** `font-sans` is Jura and `font-mono` is Geist Mono. Old face names (concourse, advocate, heliotrope, triplicate, Oxanium, Rajdhani, "Pulse UI") currently alias to those two files, so stragglers render correctly. Still remove them from your files: the alias is a safety net, not the API.
- **The token names you already use** (`ink-*`, `line-*`, `surface-*`, `accent-*`, `ok/warn/err`, `dim-*`, shadcn `card/muted/border`) now carry Halo values. `bg-card` defaults to 34% glass. `--accent-blue` is now halo white and `--accent-soft` is now ash.

## Tokens

| Token (CSS var) | Tailwind | Job |
|---|---|---|
| `--halo` #F4F5EF | `text-halo` `bg-halo` | the instrument: rings, primary text, big readouts |
| `--bone` #DDE3EE | `text-bone` | body text |
| `--ash` #AFBBD4 | `text-ash` (= `ink-2`) | secondary text, labels, past items |
| `--pewter` #8796B6 | `text-pewter` (= `ink-3`) | captions, units, mono metadata. The dimmest text allowed |
| `--slate` #41547F | `bg-slate` `border-slate` | separators, unlit ticks. **Never text** |
| `--lead` #283B63 | `bg-lead` | tracks, empty gauge track. **Never text** |
| `--navy` / `--midnight` / `--abyss` | `navy` `midnight` `abyss` | the room. Rarely needed in a page |
| `--lapis` #1D4089 | `lapis` | the light pool. No small text on it |
| `--hand` #D4FF2A | `text-hand` `bg-hand` | **now / current / the one primary action.** Nothing else |
| `--flare` #FF5D3A | `text-flare` (= `err`) | **alarms and failures only** |
| `--line-1` / `--line-2` / `--line-3` | `border-line-1` … | hairline / rule or glass rim / hover rim |
| `--surface-1/2/3` | `bg-surface-*` | translucent glass: sunken, crystal, hover. Never a page slab |
| `--ok` `--warn` | `text-ok` `text-warn` | status (calm jade, soft amber) |
| `--health --money --freedom --creative --relationships --rhythms` | `text-dim-health` … | life dimensions, retuned for the blue room |

Fonts: `font-sans` / `var(--jura)` for words and `font-mono` / `var(--mono)` for numbers, times, counts and codes (`P0`, `+2`, `14:30`, `61`).

Type roles: page title is Jura 300 at 30–32 px (PageHeader draws it). Section heading is Jura 700 at 17. Primary row is Jura 700 at 15.5 in halo. Body rows are Jura 500–600 at 14–15 in bone or ash. Captions are Jura 600 at 12.5 in pewter. Metadata is mono 12–13 in ash or pewter. The big readout is Jura 300 at 36–48 in halo. **Nothing under 11 px. No all-caps eyebrows** (drop `uppercase tracking-widest` labels).

## Primitives (`@/components/ui/chrome`)

| Primitive | Draws |
|---|---|
| `PageShell` | the page frame. No sheet and no box; max width 1680 |
| `PageHeader title subtitle actions` | Jura light title, ash subtitle, hairline under it |
| `Panel` | **a hairline section**: a top rule with one lit tick, no box. `variant="crystal"` gives glass where a surface is truly needed (a dense table, content over a busy chart) |
| `PanelHeader title meta actions` | Jura 700 heading with a mono pewter count on its baseline |
| `TickRule total lit bad heights` | the counting tick scale under a heading. Every tick is a real unit |
| `StatTile label value unit sub dim` | a readout (light numeral, ash label, mono sub-line). No tile |
| `Gauge value max display unit label delta` | a 270° ring readout for any bounded value |
| `IndexRow rank code name readout alarm` | a ranked row: rank tick, mono code, name, mono readout |
| `TabBar` | text tabs. The current tab is chartreuse with a 2 px underline |
| `Pill dim` | an inline tag: a bead and a word, with no capsule |
| `EmptyState` | a quiet placeholder |
| `dimColor(dim)` | the token colour for a dimension or status |

shadcn `Card` is now the crystal (glass), so use it sparingly. `Button` default is the **primary action** (chartreuse), at most one per view. Use `variant="outline"` or `"ghost"` for every other button. `Badge` is a hairline tag.

### Composing a section

```tsx
<Panel>
  <PanelHeader title="Top work" meta="3 in progress · 12 queued" />
  <TickRule total={15} lit={3} label="3 of 15 in progress" />
  <p className="text-[12.5px] font-semibold text-pewter mb-1">In progress</p>
  {items.map(i => <IndexRow key={i.id} rank={i.p} code={`P${i.p}`} name={i.title} readout={i.eta} />)}
</Panel>
```

Lay sections out with a grid and generous gaps (`grid gap-x-10 gap-y-8 lg:grid-cols-3`). The hairlines separate them and spacing does the rest.

Tables: no zebra fills and no boxed header. Put the column labels in Jura 600 12.5 pewter, words in Jura 600 ash and values in mono halo. Rows are about 27 px with `border-b border-line-1` at most. A failing value turns flare **inside the value cell**, never across the whole row.

## Drawing a ring

Every page with one central measure can carry a ring. Use this geometry: φ is measured clockwise from twelve o'clock, **now sits at twelve under the hand**, and the scale turns underneath.

```tsx
const P = (cx: number, cy: number, r: number, phi: number) =>
  [cx + r * Math.sin(phi * Math.PI / 180), cy - r * Math.cos(phi * Math.PI / 180)] as const;
const arc = (cx: number, cy: number, r: number, a0: number, a1: number) => {
  const [x0, y0] = P(cx, cy, r, a0), [x1, y1] = P(cx, cy, r, a1);
  return `M${x0} ${y0}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1} ${y1}`;
};
// e.g. a month: phi = (day - today) * 360 / daysInMonth
<svg viewBox="0 0 400 400" className="w-full max-w-[400px]">
  <circle cx={200} cy={200} r={150} fill="none" stroke="var(--halo)" strokeWidth={2} />          {/* the ring */}
  {ticks.map(t => { const [a, b] = [P(200,200,128,t.phi), P(200,200,t.major?142:136,t.phi)];
    return <line key={t.phi} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]}
      stroke={t.major ? "var(--halo)" : "#C7D3EE"} strokeOpacity={t.major ? 1 : .34} strokeWidth={t.major ? 2 : 1} />; })}
  {bands.map(b => <path key={b.id} d={arc(200,200,150,b.a0,b.a1)} fill="none" strokeWidth={10}
      stroke="var(--halo)" strokeOpacity={b.past ? .34 : 1} />)}                                  {/* events */}
  <path d={arc(200,200,150,0,nextPhi)} className="halo-flow" />                                  {/* now → next */}
  <line x1={200} y1={50} x2={200} y2={130} stroke="var(--hand)" strokeWidth={2.6} />             {/* the hand */}
  <text x={200} y={205} textAnchor="middle" className="font-sans font-light" fontSize={44} fill="var(--halo)">{value}</text>
</svg>
```

Rules: ticks mark real units. Past bands are halo at 34%. Alarm bands are flare, just outside the ring. Labels stay upright, anchored away from the centre, with a 1 px leader. The flow (`.halo-flow`) is the only ambient motion. `.halo-alarm` pulses critical items only. For a single bounded value, use `<Gauge>` instead of drawing your own.

## Before and after: a typical card

Before:
```tsx
<div className="rounded-xl bg-surface-2 border border-line-2 p-5 shadow-lg">
  <div className="text-[11px] uppercase tracking-widest text-[#80ccff] mb-2">Open invoices</div>
  <div className="text-4xl font-bold text-ink-1" style={{ fontFamily: "'advocate-c14'" }}>{count}</div>
  <div className="mt-3 h-2 rounded-full bg-surface-3"><div className="h-2 rounded-full bg-[#3B82F6]" style={{ width: `${pct}%` }} /></div>
  {overdue > 0 && <span className="mt-2 inline-block rounded-full px-2 bg-red-500/20 text-red-300 text-xs">{overdue} overdue</span>}
</div>
```

After:
```tsx
<Panel>
  <PanelHeader title="Open invoices" meta={`${count} open`} />
  <div className="flex items-end gap-6">
    <Gauge value={paid} max={total} label="Paid this month" delta={`${pct}%`} />
    <div className="min-w-0">
      <div className="pulse-stat-value">{count}</div>
      {overdue > 0 && <div className="font-mono text-[12.5px] text-flare mt-1">{overdue} overdue</div>}
    </div>
  </div>
</Panel>
```

The box, the bar and the pill are gone. The bounded value became a gauge, the count is a light numeral, and the alarm is flare text on the value alone.

## Don't

- Don't use opaque or rounded card slabs (`rounded-xl bg-surface-2 border p-5` stacks) as the main structure, frosted cards everywhere, `shadow-lg`, or gradients on panels.
- Don't use hex colours in pages. Never use the old accents `#258bff`, `#80ccff`, `#3B82F6` or ember `#E0A458`, and no Tailwind `blue-*`/`sky-*`/`indigo-*`/`purple-*`/`amber-*` palette classes. Use the tokens.
- Don't use chartreuse for decoration, a chart series, a "good" status or a hover. Don't use flare for anything that isn't failing. Don't add a third accent, cyan or purple.
- Don't put text in lead or slate. Don't put small text directly on the lapis pool. Don't set anything under 11 px.
- Don't use all-caps eyebrows, letter-spaced caps labels, or old font names inline.
- Don't draw decorative tick scales or invented numbers. Section indices are ordering only.
- Don't change data, API calls, routes, links, metric values or behaviour. This is a visual migration.
- Don't run `bun run build` / `next build`, restart the Pulse daemon, or use git. Touch only the files you own, and keep any changes in them that you did not make.
- Check both 1440 and 390 px: no sideways overflow (use `min-w-0`, `flex-wrap` and `truncate` on long names).
