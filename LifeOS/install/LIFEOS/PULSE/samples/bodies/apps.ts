/**
 * The apps source's sample (Pulse ISA F67): a whole /api/projects/apps answer for an install whose projects file names no
 * app yet. Six invented apps, two each for a Mac, an iPhone and Apple TV, each with its own drawn icon (an inline picture, so no
 * icon route is asked for one that does not exist), versions, ISA progress, changes and activity. Every name, bundle id
 * and path is invented; the dates are drawn against the time passed in. A sample reads as a healthy example: every app is
 * current where it is installed, on the latest ISA template, and its last checkup closed what it found.
 */

type Platform = "macos" | "ios" | "tvos";
type App = {
  slug: string; name: string; platform: Platform; tagline: string; summary: string; about: string[]; vision: string;
  hue: [string, string]; glyph: string; version: [repo: string, build: string | null, installed: string | null, state: string];
  ships: "testflight" | "direct"; progress: string; phase: string; latest: boolean; missing: string[]; lastCommitDays: number; commits30d: number;
  changes: Array<[version: string, daysAgo: number, notes: string[]]>;
};

const APPS: App[] = [
  { slug: "garden-planner", name: "Garden Planner", platform: "macos", tagline: "Plan beds, sow on time, keep a harvest log.",
    summary: "A small Mac app that turns a season of planting into a calendar you can trust.",
    about: ["Lays out raised beds on a grid and suggests what grows well together.", "Sends a nudge on sowing and watering days.", "Keeps a harvest log you can export at the end of the season."],
    vision: "Every balcony and back yard planned in ten minutes.", hue: ["#3f8f5a", "#1f4d33"], glyph: "M24 40c0-9 6-16 14-18-1 9-6 16-14 18zm0 0c0-8-5-14-12-16 1 8 5 14 12 16z",
    version: ["2.3.0", "41", "2.3.0", "current"], ships: "direct", progress: "46/52", phase: "Build", latest: true, missing: [], lastCommitDays: 0, commits30d: 38,
    changes: [["2.3.0", 2, ["Companion planting hints", "Faster bed editor"]], ["2.2.1", 15, ["Fixed watering reminders after a time zone change"]], ["2.2.0", 34, ["Harvest log export"]]] },
  { slug: "trail-journal", name: "Trail Journal", platform: "ios", tagline: "A quiet log of every walk and hike.",
    summary: "An iPhone journal that records the route, a photo and one line about how it felt.",
    about: ["Records the route in the background with little battery use.", "One photo and one sentence per walk, nothing more.", "A yearly map of everywhere you went on foot."],
    vision: "A diary you keep by walking.", hue: ["#c07a3a", "#5b3416"], glyph: "M12 40l10-16 6 8 5-6 9 14z",
    version: ["1.4.0", "87", null, "on-device"], ships: "testflight", progress: "31/44", phase: "Build", latest: true, missing: [], lastCommitDays: 1, commits30d: 24,
    changes: [["1.4.0", 4, ["Yearly map", "Route smoothing"]], ["1.3.2", 19, ["Background recording uses less battery"]]] },
  { slug: "focus-bell", name: "Focus Bell", platform: "macos", tagline: "A gentle bell for deep-work blocks.",
    summary: "A menu-bar timer that rings softly at the end of a focus block and keeps a weekly tally.",
    about: ["Starts a block from the menu bar or a shortcut.", "Rings a soft bell instead of a pop-up.", "Shows the week's focus hours as one bar."],
    vision: "Two calm, protected mornings a week.", hue: ["#4c6fd1", "#22346b"], glyph: "M24 12a10 10 0 0 1 10 10v8l3 4H11l3-4v-8a10 10 0 0 1 10-10zm-3 26h6a3 3 0 0 1-6 0z",
    version: ["0.9.2", "12", "0.9.2", "current"], ships: "direct", progress: "18/30", phase: "Design", latest: true, missing: [], lastCommitDays: 5, commits30d: 11,
    changes: [["0.9.2", 5, ["Quieter bell", "Weekly tally"]], ["0.9.0", 21, ["First menu-bar build"]]] },
  { slug: "recipe-shelf", name: "Recipe Shelf", platform: "ios", tagline: "Recipes you actually cook, one tap away.",
    summary: "Save a recipe from anywhere, scale it, and cook from a screen that stays awake.",
    about: ["Saves a recipe from a link or a photo of a card.", "Scales servings and converts units.", "Keeps the screen awake while you cook."],
    vision: "The ten recipes you love, always at hand.", hue: ["#c4495a", "#5e1f2a"], glyph: "M14 14h20v24H14zM18 20h12M18 26h12M18 32h8",
    version: ["3.1.0", "203", null, "on-device"], ships: "testflight", progress: "60/62", phase: "Ship", latest: true, missing: [], lastCommitDays: 9, commits30d: 7,
    changes: [["3.1.0", 9, ["Photo import of recipe cards"]], ["3.0.0", 40, ["New cooking screen"]]] },
  { slug: "weather-window", name: "Weather Window", platform: "tvos", tagline: "The week's weather, big and calm, on the TV.",
    summary: "An Apple TV app that shows the next seven days as one slow, readable panel.",
    about: ["Seven days at a glance from across the room.", "A calm ambient mode for the evening.", "No account and no ads."],
    vision: "Weather you can read from the sofa.", hue: ["#3aa0b8", "#174a57"], glyph: "M16 30a7 7 0 0 1 1-14 9 9 0 0 1 17 3 6 6 0 0 1-1 11z",
    version: ["1.0.1", "9", null, "on-device"], ships: "testflight", progress: "22/40", phase: "Build", latest: true, missing: [], lastCommitDays: 17, commits30d: 3,
    changes: [["1.0.1", 17, ["Ambient mode"]], ["1.0.0", 45, ["First release"]]] },
  { slug: "photo-frame", name: "Photo Frame", platform: "tvos", tagline: "Favourite photos, slowly, on the TV.",
    summary: "An Apple TV app that turns a shared album into a slow, quiet slideshow for the evening.",
    about: ["Picks up a shared album and shows one photo at a time.", "Fades slowly, with the date and place in small type.", "Pauses when the TV is idle at night."],
    vision: "The year's best moments on the wall, without a screen to tap.", hue: ["#8a6fd1", "#3b2a6b"], glyph: "M12 14h24v20H12zM16 30l6-7 5 5 3-3 4 5",
    version: ["1.2.0", "15", null, "on-device"], ships: "testflight", progress: "28/34", phase: "Build", latest: true, missing: [], lastCommitDays: 6, commits30d: 9,
    changes: [["1.2.0", 6, ["Date and place captions"]], ["1.1.0", 28, ["Night pause"]]] },
];

/** The app's drawn icon: its two colours and its glyph, as an inline SVG picture. */
function icon(a: App): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a.hue[0]}"/><stop offset="1" stop-color="${a.hue[1]}"/></linearGradient></defs><rect width="48" height="48" fill="url(#g)"/><path d="${a.glyph}" fill="none" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" opacity="0.92"/></svg>`;
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}

function apps(now: Date): Record<string, unknown> {
  const t = now.getTime();
  const ago = (days: number) => new Date(t - days * 86_400_000 - 3 * 3_600_000).toISOString();
  const cards = APPS.map((a) => ({
    slug: a.slug, name: a.name, tagline: a.tagline, summary: a.summary, about: a.about, vision: a.vision, platform: a.platform,
    bundle: `com.example.${a.slug.replace(/-/g, "")}`,
    version: { repo: a.version[0], build: a.version[1], installed: a.version[2], state: a.version[3] },
    ships: a.ships, testflight: null, install: a.ships === "direct" ? `cd ~/code/${a.slug} && bun run install-app` : null,
    icon: icon(a), iconLayers: null,
    repo: { path: `~/code/${a.slug}`, url: `https://${a.slug}.example.com`, github: null },
    isa: { path: `~/code/${a.slug}/ISA.md`, progress: a.progress, phase: a.phase, template: "2.30.0", latest: a.latest, missing: a.missing,
      checkup: `${ago(a.lastCommitDays + 2).slice(0, 10)} upgraded ${2 + (a.commits30d % 3)}→0` },
    changes: a.changes.map(([version, d, notes]) => ({ version, date: ago(d).slice(0, 10), notes })),
    activity: { lastCommit: ago(a.lastCommitDays), commits30d: a.commits30d },
  }));
  return { generatedAt: now.toISOString(), count: cards.length, apps: cards };
}

export const routes = {
  "/api/projects/apps": apps,
};
