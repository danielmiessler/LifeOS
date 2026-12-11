import { BAND, BOLD, C, LIFEOS_LOGO, RESET, band, separator } from "../Ansi";
import { icon } from "../Glyphs";
import { object, string, type State } from "../State";
import { cellWidth, fit } from "../Width";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { abbreviate } from "../producers/LocationWeather";

/**
 * The place to draw: the Location system's current.json when it holds a newer fix than the statusline cache, else the cache.
 * The cache is refreshed in the background after a draw and at most every 31 s, so drawing from it alone showed each fix
 * one refresh late (2026-10-18: a fix the sync had just written showed as minutes old). Location ISA ISC-151.
 */
export function freshestLocation(state: Pick<State, "env" | "root">, cached: Record<string, unknown>): Record<string, unknown> {
  let cur: Record<string, unknown>;
  try { cur = JSON.parse(readFileSync(join(state.env.LIFEOS_LOCATION_DIR ?? join(state.root, "USER", "LOCATION"), "current.json"), "utf8")); } catch { return cached; }
  const at = (v: unknown) => (typeof v === "string" ? Date.parse(v) : NaN);
  if (!(at(cur.fix_at) > (at(cached.fix_at) || 0)) || typeof cur.city !== "string" || !cur.city) return cached;
  return { ...cached, city: cur.city, regionName: cur.region ?? null, region: abbreviate(cur.country, cur.region) ?? null, countryCode: cur.country ?? null, place: cur.place ?? null, spot: cur.spot ?? null, fix_at: cur.fix_at };
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * The tide line with its three heights (came from → now → going to) in three shades of the tide teal — dim, base,
 * pale — so they read apart at a glance. Arrows go slate; anything not shaped like a reading stays one colour.
 */
export function tideAnsi(tide: string): string {
  const segs = tide.split("→");
  const head = segs[0].match(/^(.*?)(-?[\d.]+)$/);
  const tail = segs[segs.length - 1].match(/^(-?[\d.]+)(.*)$/);
  if (segs.length < 2 || segs.length > 3 || !head || !tail) return `${C.tide}${tide}${RESET}`;
  const arrow = `${C.slate500}→${RESET}`;
  const now = segs.length === 3 ? `${C.tide}${segs[1]}${RESET}${arrow}` : "";
  const first = segs.length === 3 ? C.tideFrom : C.tide;
  return `${C.tide}${head[1]}${RESET}${first}${head[2]}${RESET}${arrow}${now}${C.tideTo}${tail[1]}${RESET}${C.tide}${tail[2]}${RESET}`;
}

/**
 * Words of `text` that fit `width` cells, closed with an ellipsis when any were dropped; a cut mid-word only when the
 * first word alone is too wide, and then by terminal cells and whole graphemes, so a double-width label never runs
 * past `width` (the ellipsis alone when not even one grapheme fits).
 */
export function wordsToFit(text: string, width: number): string {
  if (cellWidth(text) <= width) return text;
  let out = "";
  for (const word of text.split(" ")) {
    const next = out ? `${out} ${word}` : word;
    if (cellWidth(next) + 1 > width) break;
    out = next;
  }
  if (out) return `${out}…`;
  let cut = "";
  for (const { segment } of GRAPHEMES.segment(text)) {
    if (cellWidth(cut + segment) + 1 > width) break;
    cut += segment;
  }
  return `${cut}…`;
}

/** Visible cells of a chip string. */
const chipCells = (ansi: string): number => cellWidth(ansi.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""));

/**
 * The SESSION band, fullest first: tab title and session name, then the session name alone (the tab title is dropped
 * outright when the session name already says it), then the shorter of the two, then the session name cut at a word.
 * The session-mode chips (⚡ULTRACODE, ⇶ Pn; Router ISA F7, R120) ride at the end of every form: the full chips on
 * every uncut form first, then the short chips, then the name cut at a word to leave room for them.
 */
export function sessionForms(state: State, width: number): string[] {
  if (!state.sessionLabel) return [];
  const upper = state.sessionLabel.toUpperCase();
  const tab = state.tabLabel && !upper.includes(state.tabLabel.toUpperCase()) ? state.tabLabel : "";
  const s = (text: string): string => `${C.session}${text}${RESET}`;
  const base = tab ? [`${BOLD}${C.session}${tab}${RESET}${C.session} · ${upper}${RESET}`, s(upper)] : [s(upper)];
  if (tab && cellWidth(tab) < cellWidth(upper)) base.push(`${BOLD}${C.session}${tab}${RESET}`);
  const full = state.ultracode, short = state.ultracodeShort || full;
  const forms = full
    ? [...base.map(f => f + full), ...base.map(f => f + short), ...(width - chipCells(full) >= 12 ? [s(wordsToFit(upper, width - chipCells(full))) + full] : []), s(wordsToFit(upper, Math.max(2, width - chipCells(short)))) + short,
      // Last: the short chips alone, as the header row's own last resort, when not even two cells of name fit beside them,
      // then the tightest form, flush with FLEET as its mark alone (Fleet ISA ISC-1125).
      short.trimStart(), ...(state.ultracodeTiny ? [state.ultracodeTiny.trimStart()] : [])]
    : [...base, s(wordsToFit(upper, width))];
  const label = `${icon("session")}${C.slate400}SESSION:${RESET} `;
  return [label + forms[0], ...forms];
}

/** The name with the LifeOS staircase mark in front, as the LifeOSHooks band draws it. */
const NAME = `${LIFEOS_LOGO} ${BOLD}${C.blue}LifeOS${RESET}`;
/** The name alone, for a pane too narrow to carry the mark. */
const BARE = `${BOLD}${C.blue}LifeOS${RESET}`;

/** Minutes as "45m", "1h12m", "3h" or "1d2h". */
function span(min: number): string {
  if (min < 60) return `${min}m`;
  if (min < 1440) { const h = Math.floor(min / 60), m = min % 60; return m ? `${h}h${m}m` : `${h}h`; }
  const d = Math.floor(min / 1440), h = Math.floor((min % 1440) / 60);
  return h ? `${d}d${h}h` : `${d}d`;
}

/**
 * How old the shown place is, computed at draw time so a stopped sync cannot freeze it (Location ISA F8, ISC-150): always
 * shown in capitals like the place, quiet up to 30 minutes ("NOW", "4M AGO"), then "1H12M AGO" in amber, then "STALE 7H" in rose past the stale window.
 */
export function locationAge(location: Record<string, unknown>, nowMs: number): string {
  const at = typeof location.fix_at === "string" ? Date.parse(location.fix_at) : NaN;
  if (Number.isNaN(at)) return "";
  const min = Math.max(0, Math.floor((nowMs - at) / 60_000));
  const staleAfter = typeof location.stale_after_min === "number" && location.stale_after_min > 0 ? location.stale_after_min : 360;
  // Capitals, like the place beside it.
  if (min >= staleAfter) return `${C.rose}STALE ${span(min).toUpperCase()}${RESET}`;
  if (min > 30) return `${C.fixAge}${span(min).toUpperCase()} AGO${RESET}`;
  return `${C.slate600}${min < 1 ? "NOW" : `${span(min).toUpperCase()} AGO`}${RESET}`;
}

export function renderHeader(state: State): string {
  const { cache, geometry: g, clock, versions } = state;
  // The mode chips sit on the SESSION line when there is one (Router ISA F7, R120), and on this row otherwise (R121).
  const onHeader = !state.sessionLabel;
  const uc = { ansi: onHeader ? state.ultracode : "", short: onHeader ? state.ultracodeShort || state.ultracode : "" };
  const weather = state.weatherEnabled ? (cache.text("weather-cache.json")?.replace(/\n+$/, "") ?? "—") : "—";
  // Last resort with chips on: the bare name and the short chips, no clock, so the chips still show in a tiny pane; with
  // every mode on (Router ISA F10, R143) the narrowest pane drops the name and keeps the short chips alone.
  const tiny = onHeader ? state.ultracodeTiny ?? "" : "";
  const chipsOnly = uc.short ? [`${BARE}${uc.short}`, uc.short.trimStart(), ...(tiny ? [tiny.trimStart()] : [])] : [];
  const missing = cache.text("location-cache.json") === null;
  const location = missing ? object(cache.json("location-cache.json")) : freshestLocation(state, object(cache.json("location-cache.json")));
  // A place he named stands in for the town, and its spot for the region, which a narrow pane drops first (Location ISA
  // ISC-160); a named place with no spot keeps the town and state there instead, so home reads "HOME, SPRINGFIELD IL" (ISC-166).
  const named = string(location.place);
  const realRegion = string(location.region ?? location.regionName);
  const city = state.weatherEnabled ? (missing ? "UNKNOWN" : (named || string(location.city)).toUpperCase()) : "";
  const region = state.weatherEnabled ? (named ? string(location.spot) || [string(location.city), realRegion].filter(Boolean).join(" ") : realRegion).toUpperCase() : "";
  const cc = string(location.countryCode).toUpperCase();
  // A known place with no country is open water (a flight over the ocean), so it gets the sea instead of a flag (Location ISA ISC-149).
  const flag = !state.weatherEnabled ? "" : missing ? "🌐" : /^[A-Z]{2}$/.test(cc) ? Array.from(cc, c => String.fromCodePoint(0x1f1e6 + c.charCodeAt(0) - 65)).join("") : city ? "🌊" : "";
  const age = state.weatherEnabled && !missing ? locationAge(location, state.nowMs) : "";
  const version = versions.lifeos && versions.lifeos !== "—" ? ` ${C.blue}${versions.lifeos}${RESET}` : "";
  const tide = cache.text("tide-line.txt")?.replace(/\n+$/, "") || "";
  const time = `${C.time}${clock}${RESET}`;
  const sky = `${C.weather}${weather}${RESET}`;
  const place = (o: { region: boolean; age: boolean; width?: number }): string => {
    if (!city) return "—";
    const town = o.width ? wordsToFit(city, o.width) : city;
    const text = `${C.city}${town}${RESET}${region && o.region ? `${C.slate600}, ${RESET}${C.region}${region}${RESET}` : ""}${age && o.age ? ` ${age}` : ""}`;
    return [flag, text].filter(Boolean).join(" ");
  };
  const brand = (o: { version: boolean; mark?: boolean; chips?: string }): string => `${o.mark === false ? BARE : NAME}${o.version ? version : ""}${o.chips ?? uc.ansi} ${C.slate600}│${RESET} `;
  // One line holds everything: the brand, the place, the clock, the weather and the tide, as it always has on a wide pane.
  const one = (gap: string): string => brand({ version: true }) + [place({ region: true, age: true }), time, sky, tide ? tideAnsi(tide) : ""].filter(Boolean).join(gap);
  const fits = (line: string): boolean => cellWidth(line) <= g.content;
  // Width shapes the header and nothing is thrown away while a wrap can keep it, so brand, place, weather and tide
  // survive even at phone width: one line, then two (brand, place and clock /
  // weather and tide), then three (brand and clock / place / weather and tide), the tide on its own line last of all.
  const skyLines = (): string[] => {
    const both = [sky, tide ? tideAnsi(tide) : ""].filter(Boolean);
    if (weather === "—" && !tide) return [];
    for (const gap of ["  ", " "]) if (fits(both.join(gap))) return [both.join(gap)];
    // The tide alone on its line, shortest last: without the time to the next turn, then the height now and next only.
    const tideForms = tide ? [tide, tide.replace(/ in .*$/, ""), tide.replace(/^(\S+ )-?[\d.]+[a-zA-Z]*→/, "$1").replace(/ in .*$/, "")] : [];
    return [...(weather === "—" ? [] : [sky]), ...(tide ? [fit(g.content, ...tideForms.map(tideAnsi))] : [])];
  };
  let lines: string[];
  const single = ["  ", " "].map(one).find(fits);
  if (single) lines = [single];
  else {
    const top = [
      brand({ version: true }) + [place({ region: true, age: true }), time].join("  "),
      brand({ version: true }) + [place({ region: false, age: true }), time].join(" "),
      brand({ version: false }) + [place({ region: false, age: true }), time].join(" "),
    ].find(fits);
    if (top) lines = [top, ...skyLines()];
    else {
      const head = fit(g.content, brand({ version: true }) + time, brand({ version: false }) + time, brand({ version: false, mark: false }) + time,
        ...(uc.short ? [brand({ version: false, chips: uc.short }) + time, brand({ version: false, mark: false, chips: uc.short }) + time] : []), ...chipsOnly);
      const where = fit(g.content, place({ region: true, age: true }), place({ region: false, age: true }), place({ region: false, age: false }), place({ region: false, age: false, width: Math.max(4, g.content - 3) }));
      lines = [head, where, ...skyLines()];
    }
  }
  const left = lines[0]!;
  const fill = g.content - cellWidth(left) - 1;
  const rule = (n: number): string => `${C.slate600}${"─".repeat(n)}${RESET}`;
  // Centered, the rule splits around a one-line header so the name sits in the middle; left-aligned, it trails the text.
  // A wrapped header and the phone layout draw no rule.
  const sides = fill - 1;
  let out = lines.length > 1 || g.phone || g.density < 2 || fill < 3 ? `${lines.join("\n")}\n`
    : g.centered && sides >= 4 ? `${rule(Math.trunc(sides / 2))} ${left} ${rule(sides - Math.trunc(sides / 2))}\n`
    : `${left} ${rule(fill)}\n`;
  // The phone layout draws its session row in the phone section, with no label and no rules.
  if (g.phone) return out;
  const session = sessionForms(state, g.content);
  // A faint dotted rule, dimmer than every other rule on the bar, sets the session band off from the top line.
  if (session.length && g.density >= 2) out += `${C.slate700}${"┈".repeat(g.content)}${RESET}\n`;
  if (session.length) out += band(fit(g.content, ...session), g.content, BAND.session) + "\n";
  return out + separator(g.content, g.density, "┄");
}
