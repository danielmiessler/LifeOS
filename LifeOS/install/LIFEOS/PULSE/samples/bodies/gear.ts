/**
 * The gear source's sample (Pulse ISA F67): a whole /api/assets answer for an install whose gear list is absent or still
 * the shipped template. An invented household's kit across every area the page draws, with prices and the months each
 * piece came on record. Every product here is a generic description, never a real brand, model or serial, and no device
 * carries an address.
 */

/** The fixed point every sample time is drawn back from: the start of the reader's current hour, so polls within the hour give identical rows. */
function anchorOf(now: Date): number {
  const d = new Date(now.getTime());
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

/** A month back from the anchor as YYYY-MM, the way a gear list dates an entry. */
function monthBack(anchor: number, months: number): string {
  const d = new Date(anchor);
  d.setDate(1);
  d.setMonth(d.getMonth() - months);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}

/** [name, detail, use, months back it came on record (null: undated)]; "{d}" in detail or use is replaced by that month. */
type Row = [string, string, string, number | null];
/** [category (a heading of the gear list), subgroup, rows, notes, todos]. */
const SECTIONS: Array<[string, string | null, Row[], string[], string[]]> = [
  ["Computers & Displays", null, [
    ["Workstation", "Desktop tower, 64 GB memory, 2 TB storage — $2,400", "Primary computer, bought {d}", 20],
    ["Laptop", "14-inch ultralight, 32 GB — $1,699", "Travel and couch work since {d}", 9],
    ["Monitor", "27-inch 5K display — $1,299", "Primary display, added {d}", 14],
    ["Tablet", "11-inch tablet with pen — $799", "Reading and sketching", 31],
    ["Keyboard", "Low-profile mechanical, wireless — $149", "Desk", 1],
    ["~~Old tablet~~", "10-inch tablet — given away {d}", "Passed on to a friend for reading", 5],
  ], ["The workstation stays on; the laptop sleeps on the dock overnight."], ["Note the warranty end dates for the laptop and monitor."]],
  ["Audio / Studio Chain", "Capture", [
    ["Microphone", "Dynamic broadcast mic on a boom arm — $399", "Voice and calls since {d}", 17],
    ["Audio interface", "Two-channel USB interface — $229", "Mic preamp and monitor out", 17],
    ["Headphones", "Closed-back studio headphones — $179", "Editing and late-night listening", 25],
    ["Studio monitors", "Pair of 5-inch powered monitors — $460 — ON ORDER", "Mixing", null],
  ], ["The interface feeds the monitors; headphones for anything after ten."], []],
  ["Studio / Office", null, [
    ["Desk", "Electric sit-stand desk, 160 cm — $780", "Main desk since {d}", 28],
    ["Chair", "Ergonomic task chair — $640", "Desk", 28],
    ["Key light", "LED panel with a soft box — $210", "Video calls, set up {d}", 11],
    ["Webcam", "4K webcam with a privacy shutter — $189", "Calls", 11],
  ], [], ["Add the cable trays and the under-desk drawer."]],
  ["Networking", null, [
    ["Router", "Wi-Fi 6E router with a firewall — $349", "Gateway, replaced the old one {d}", 3],
    ["Mesh points", "Two mesh access points — $260", "Upstairs and garage coverage", 3],
    ["~~Old router~~", "Wi-Fi 5 router — sold {d}", "Retired when the new gateway went in", 3],
    ["Switch", "8-port managed switch — $119", "Desk and media cabinet", 19],
    ["Internet", "Fibre, 1 Gb down and up", "Home line since {d}", 36],
  ], ["Guest devices sit on their own network."], []],
  ["Smart Home (devices)", null, [
    ["Lighting", "Twelve smart bulbs and a hub", "Living room, hall and porch", 22],
    ["Thermostat", "Learning thermostat — $219", "Heating and cooling, fitted {d}", 15],
    ["Door sensor", "Four contact sensors", "Front, back and garage doors", 15],
    ["Cameras", "Two outdoor cameras with local storage", "Driveway and back garden", 10],
  ], [], ["Label the circuit for each smart switch."]],
  ["House", null, [
    ["Dishwasher", "Quiet 45 dB dishwasher — $899", "Kitchen, installed {d}", 26],
    ["Washer and dryer", "Stacked pair — $1,850", "Laundry", 40],
    ["Robot vacuum", "Self-emptying robot vacuum — $499", "Downstairs, runs weekdays", 2],
    ["Air purifier", "HEPA purifier for large rooms — $289", "Bedroom", 13],
  ], [], []],
  ["Coffee", null, [
    ["Grinder", "Flat-burr electric grinder — $329", "Filter and espresso, since {d}", 18],
    ["Kettle", "Gooseneck kettle with temperature control — $95", "Pour-over", 30],
    ["Brewer", "Glass pour-over dripper and carafe — $45", "Daily cup", 30],
    ["Scale", "Coffee scale with timer — $59", "Brewing", 18],
  ], ["Medium grind for the dripper, 15 g to 250 g of water."], []],
  ["Health & Sleep", null, [
    ["Sleep tracker", "Sleep-tracking band — $299", "Sleep and readiness since {d}", 12],
    ["Smart scale", "Body composition scale — $99", "Bathroom", 21],
    ["Running shoes", "Daily trainers, second pair — $140", "Three runs a week", 3],
  ], [], ["Add the yoga mat and the foam roller."]],
  ["Everyday Carry (EDC)", null, [
    ["Phone", "6.1-inch phone, 256 GB — $899", "Daily driver since {d}", 10],
    ["Watch", "Fitness watch with GPS — $349", "Runs and alarms", 16],
    ["Backpack", "20 L commuter backpack — $135", "Laptop and gym kit", 24],
    ["Wallet", "Slim card wallet — $45", "Everyday", 38],
  ], [], []],
  ["Car", null, [
    ["Car", "Compact hatchback, hybrid — bought {d}", "Commute and weekend trips", 44],
    ["Bike", "Commuter bike with panniers — $1,100", "Station runs", 27],
  ], [], []],
  ["Software", null, [
    ["Notes app", "Plain-text notes with sync", "Writing and the weekly review", 33],
    ["Password manager", "Family plan — $60 a year", "Every login since {d}", 29],
    ["Code editor", "Open-source editor with plugins", "Projects", 40],
    ["Calendar", "Shared family calendar", "Plans and reminders", 35],
    ["Photo library", "Cloud photo library, 2 TB — $10 a month", "Photos and backups", 23],
  ], [], ["List the browser extensions in use."]],
  ["Tech Stack", "Languages", [
    ["TypeScript", "Main language for every project", "Web apps and scripts", null],
    ["Python", "Data work", "Notebooks", null],
    ["SQLite", "Local databases", "Small apps", null],
  ], [], []],
];

function inventory(now: Date): Record<string, unknown> {
  const anchor = anchorOf(now);
  const sections = SECTIONS.map(([category, subgroup, rows, notes, todos]) => ({
    category,
    items: rows.map(([name, detail, use, back]) => {
      const fill = (s: string) => (back === null ? s : s.replace("{d}", monthBack(anchor, back)));
      // Every dated row names the month it came on record, which is what the page's timelines read.
      const dated = back === null || detail.includes("{d}") || use.includes("{d}") ? use : use + ", since {d}";
      return { name, detail: fill(detail), use: fill(dated), ...(subgroup ? { subgroup } : {}) };
    }),
    notes,
    todos,
  }));
  const assets = sections.flatMap((s) => s.items.map((i) => ({ name: i.name, category: s.category, detail: i.detail, use: i.use, source: "GEAR.md" })));
  return {
    count: assets.length,
    sources: ["USER/GEAR.md"],
    generatedAt: new Date(anchor).toISOString(),
    categories: sections.map((s) => s.category),
    networkEndpoints: 23,
    assets,
    gear: { sections, updated: monthBack(anchor, 0) + "-01" },
  };
}

export const routes = { "/api/assets": inventory };
