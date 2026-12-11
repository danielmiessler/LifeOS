export const RESET = "\x1b[0m";
export const BOLD = "\x1b[1m";
export const rgb = (r: number, g: number, b: number): string => `\x1b[38;2;${r};${g};${b}m`;
/**
 * Theme colours are the terminal's own palette slots (SGR 30–37, 90–97), never fixed RGB, so the statusline is always in
 * the terminal's active theme. No application theme file needs to be synchronized.
 * Signal colours (the context bar, usage
 * meters, ratings, alerts, the SubRouter and effort rungs) stay fixed RGB, because their meaning is the colour.
 */
const slot = (n: number, dim = false): string => `\x1b[${dim ? "2;" : ""}${n < 8 ? 30 + n : 82 + n}m`;
export const T = {
  text: slot(15), muted: slot(7), subtle: slot(7, true), rule: slot(8),
  red: slot(1), green: slot(2), yellow: slot(3), yellowDim: slot(3, true), blue: slot(4), magenta: slot(5),
  cyan: slot(6), cyanDim: slot(6, true), cyanBright: slot(14),
} as const;

export const C = {
  slate300: T.text, slate400: T.muted, slate500: T.subtle, slate600: T.rule, slate700: T.rule,
  blue: T.blue, city: T.blue, region: T.cyan, fixAge: rgb(251, 191, 36),
  time: T.blue, weather: T.cyan, session: T.cyan, tide: T.cyan,
  tideFrom: T.cyanDim, tideTo: T.cyanBright,
  usage: T.yellow, rose: rgb(251, 113, 133),
} as const;
export function usageColor(pct: number): string {
  return pct >= 80 ? rgb(190, 140, 195) : pct >= 60 ? rgb(160, 145, 200) : pct >= 40 ? rgb(130, 150, 200) : rgb(125, 165, 190);
}
export function separator(width: number, density: number, char = "─"): string {
  return density <= 1 ? "" : `${C.slate600}${char.repeat(width)}${RESET}\n`;
}

/** Full legacy palette (bash lines 1882–1965), named as in the bash with SCREAMING_SNAKE → camel keys; theme keys read T. */
export const P = {
  slate300: T.text, slate400: T.muted, slate500: T.subtle, slate600: T.rule,
  emerald: rgb(74, 222, 128), rose: rgb(251, 113, 133),
  rating10: rgb(74, 222, 128), rating8: rgb(163, 230, 53), rating7: rgb(250, 204, 21), rating6: rgb(251, 191, 36),
  rating5: rgb(251, 146, 60), rating4: rgb(248, 113, 113), ratingLow: rgb(239, 68, 68),
  wieldAccent: T.cyan, wieldWorkflows: T.cyan, wieldHooks: T.cyan,
  gitPrimary: T.blue, gitValue: T.cyanBright, gitDir: T.blue, gitClean: T.cyan,
  gitStash: T.magenta, gitAgeFresh: T.cyan, gitAgeRecent: T.blue,
  gitAgeStale: T.blue, gitAgeOld: T.magenta,
  learnPrimary: T.magenta, learnSecondary: T.magenta, learnWork: T.magenta,
  learnSignals: T.magenta, learnResearch: T.blue, learnSessions: T.blue,
  signalPeriod: T.muted,
  ctxPrimary: T.magenta, ctxSecondary: T.magenta, ctxBucketEmpty: rgb(75, 82, 95),
  usagePrimary: T.yellow, usageLabel: T.yellowDim, usageReset: T.muted,
  usageExtra: T.yellowDim, usageExtraActive: rgb(251, 146, 60), usageStale: T.rule,
  quotePrimary: T.yellow, quoteAuthor: T.yellowDim,
  lifeosP: T.blue, lifeosA: T.blue, lifeosI: T.cyan,
  lifeosLabel: T.subtle, lifeosCity: T.blue, lifeosState: T.cyan,
  lifeosTime: T.blue, lifeosWeather: T.cyan, lifeosSession: T.muted,
  usageLvl1: rgb(125, 165, 190), usageLvl2: rgb(130, 150, 200), usageLvl3: rgb(160, 145, 200), usageLvl4: rgb(190, 140, 195),
} as const;
/** The LifeOS staircase mark as four cells, the same columns and colours the LifeOSHooks band draws (motion-view.ts markCells). */
export const LIFEOS_LOGO = `${rgb(148, 197, 253)}▂${rgb(74, 127, 224)}▃${rgb(148, 197, 253)}▅${rgb(27, 71, 255)}█${RESET}`;

/** get_bucket_color: green → yellow → orange → red, bash integer arithmetic (truncates toward zero). */
export function bucketColor(pos: number, max: number): string {
  const t = Math.trunc;
  const pct = t((pos * 100) / max);
  let r: number, g: number, b: number;
  if (pct <= 33) { r = 74 + t((176 * pct) / 33); g = 222 + t((-18 * pct) / 33); b = 128 + t((-107 * pct) / 33); }
  else if (pct <= 66) { const d = pct - 33; r = 250 + t(d / 33); g = 204 + t((-58 * d) / 33); b = 21 + t((39 * d) / 33); }
  else { const d = pct - 66; r = 251 + t((-12 * d) / 34); g = 146 + t((-78 * d) / 34); b = 60 + t((8 * d) / 34); }
  return rgb(r, g, b);
}

export const bg = (r: number, g: number, b: number): string => `\x1b[48;2;${r};${g};${b}m`;
/** Row highlight tints: dark enough that every foreground on the row stays readable. */
export const BAND = { session: bg(22, 36, 62), state: bg(20, 44, 40), work: bg(48, 32, 22), inputs: bg(22, 34, 52), cosmos: bg(34, 26, 58) } as const;

/**
 * One row on a full-width tinted band, its text centered on it. Every reset inside the text re-opens the tint, so
 * coloured segments keep the band behind them; the band is `width` cells and the frame centers it like any full row.
 */
export function band(text: string, width: number, tint: string): string {
  const free = Math.max(0, width - Bun.stringWidth(text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")));
  const left = Math.trunc(free / 2);
  return `${tint}${" ".repeat(left)}${text.replaceAll(RESET, RESET + tint)}${" ".repeat(free - left)}${RESET}`;
}
