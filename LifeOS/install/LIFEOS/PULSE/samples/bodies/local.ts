/**
 * The local source's sample (Pulse ISA F67): a /api/local-intelligence digest and its /history for an install that never
 * made a local digest. One invented town, Brindlemoor, and a year of invented civic items across the eight sections. Every
 * street, business, official, case and outlet is invented; links point at example domains.
 *
 * The history route is answered with the full year; the page keeps only the days its requested range covers.
 */

/** A small seeded generator, so the sample is the same on every poll and on every machine. */
function seeded(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The fixed point every sample time is drawn back from: the start of the reader's current hour, so polls within the hour give identical rows. */
function anchorOf(now: Date): number {
  const d = new Date(now.getTime());
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

const DAY = 86_400_000;
const SECTIONS = ["construction", "crime", "business", "officials", "legislation", "elections", "arrests", "news"] as const;
type Key = (typeof SECTIONS)[number];

/** Per section: the outlet and a pool of invented headlines, each [title, summary]. */
const POOL: Record<Key, { source: string; items: Array<[string, string]> }> = {
  construction: { source: "Brindlemoor Permits Portal", items: [
    ["Permit issued for a 24-unit apartment building on Larch Street", "A four-storey building with ground-floor shops; work starts next month."],
    ["Library annex renovation enters its second phase", "The reading room closes for eight weeks while the roof is replaced."],
    ["New bike lane approved along Quarry Road", "A protected lane from the station to the high school."],
    ["Demolition permit filed for the old cannery warehouse", "The site is planned as a small park and parking."],
    ["Solar canopy permit for the community pool lot", "Shade and power for the pool building."],
  ] },
  crime: { source: "Brindlemoor Police Log", items: [
    ["Bicycle thefts near the station rise for a third week", "Police ask riders to use the staffed bike room."],
    ["Catalytic converter theft reported on Wren Avenue", "Two vehicles were hit overnight; no arrests yet."],
    ["Package thefts down after a neighbourhood lockers trial", "Reports fell by half in the trial streets."],
    ["Break-in at a hardware store on Main Street", "Tools were taken; the store reopened the next day."],
  ] },
  business: { source: "Brindlemoor Business Licences", items: [
    ["A bakery and coffee bar opens on Harbour Lane", "Morning hours and a small seating area."],
    ["Bookshop moves to a larger space near the square", "Adds a reading corner and weekly events."],
    ["New climbing gym licensed in the east industrial park", "Opening planned for the spring."],
    ["Family-run bike repair shop marks its first year", "Now offering evening repairs twice a week."],
  ] },
  officials: { source: "Brindlemoor Council Notes", items: [
    ["Council names a new parks commissioner", "The appointment fills a seat left open in the autumn."],
    ["Mayor's office holds open hours on transit plans", "Residents asked for later evening buses."],
    ["Planning board elects a new chair", "The board meets on the second Tuesday of each month."],
  ] },
  legislation: { source: "Brindlemoor Council Agenda", items: [
    ["Short-term rental cap goes to a second reading", "The draft limits rentals to 90 nights a year."],
    ["Leaf blower noise ordinance passes", "Gas blowers are limited to weekday daytime hours."],
    ["Budget amendment adds two crossing guards", "Funded from the traffic safety reserve."],
    ["Tree protection rules updated for new builds", "Large trees need a replacement plan."],
  ] },
  elections: { source: "Brindlemoor Elections Office", items: [
    ["Candidate filing opens for two council seats", "Filing closes in four weeks."],
    ["Polling place moves to the community centre", "The old school site is under renovation."],
    ["School board measure qualifies for the ballot", "It would fund repairs at three schools."],
  ] },
  arrests: { source: "Brindlemoor Police Log", items: [
    ["Arrest made in a string of mailbox thefts", "A suspect was found with mail from six streets."],
    ["Driver arrested after a late-night collision on Quarry Road", "No one was seriously hurt."],
    ["Two arrested for vandalism at the skate park", "The park's lights were damaged."],
  ] },
  news: { source: "The Brindlemoor Ledger", items: [
    ["Farmers market returns to the square for the season", "Thirty stalls on Saturday mornings."],
    ["High school robotics team heads to the regional finals", "Their robot sorts recycling by material."],
    ["Harbour cleanup gathers two hundred volunteers", "Over a tonne of litter was collected."],
    ["Community radio station celebrates ten years", "An open studio day is planned."],
    ["Heat advisory: cooling centres open this weekend", "The library and community centre stay open late."],
  ] },
};

const dayKey = (t: number) => {
  const d = new Date(t);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
};
const urlOf = (k: Key, i: number, d: string) => "https://example.org/brindlemoor/" + k + "/" + d + "-" + i;

/** The county as the module records it: the page adds the word "County" itself. */
const META = { city: "Brindlemoor", state: "", county: "Fernvale" };

/** Today's digest: three to five items per section, dated today and the days just before, with every source answering. */
function digest(now: Date): Record<string, unknown> {
  const anchor = anchorOf(now);
  const r = seeded(7120);
  const out: Record<string, unknown> = {
    meta: {
      ...META,
      generated_at: new Date(anchor - 2 * 3600_000).toISOString(),
      sources_used: ["Brindlemoor Permits Portal", "Brindlemoor Police Log", "Brindlemoor Business Licences", "Brindlemoor Council Notes", "Brindlemoor Council Agenda", "Brindlemoor Elections Office", "The Brindlemoor Ledger"],
      sources_failed: [],
      errors: [],
    },
  };
  for (const k of SECTIONS) {
    const pool = POOL[k];
    const n = Math.min(pool.items.length, 3 + Math.floor(r() * 3));
    out[k] = {
      source_status: "ok",
      items: pool.items.slice(0, n).map(([title, summary], i) => {
        const d = dayKey(anchor - Math.floor(i * 1.5) * DAY);
        return { title, source: pool.source, url: urlOf(k, i, d), date: d, summary };
      }),
    };
  }
  return out;
}

/** How many days back today's digest reaches (its items are dated today and up to six days before). */
const DIGEST_DAYS = 7;

/**
 * A year of dated digests merged per section, as the history route answers for range=year. The newest week is today's
 * digest itself, so the month's lanes, the year's grid and today's cards count the same items: a section with three
 * items today never shows an empty current month.
 */
function history(now: Date): Record<string, unknown> {
  const anchor = anchorOf(now);
  const today = digest(now);
  const r = seeded(9031);
  const days = 365;
  const covered: number[] = [];
  for (let back = 0; back < days; back++) if (back < DIGEST_DAYS || r() < 0.62) covered.push(back);
  const sections: Record<string, { items: unknown[]; days_with_data: number }> = {};
  for (const k of SECTIONS) {
    const pool = POOL[k];
    const recent = (today[k] as { items: Array<{ date: string } & Record<string, unknown>> }).items.map((it) => ({ ...it, digest_date: it.date }));
    const items: unknown[] = [...recent];
    let withData = new Set(recent.map((it) => it.date)).size;
    for (const back of covered) {
      if (back < DIGEST_DAYS || r() > 0.32) continue;
      withData++;
      const [title, summary] = pool.items[(back + k.length) % pool.items.length]!;
      const d = dayKey(anchor - back * DAY);
      items.push({ title, source: pool.source, url: urlOf(k, back, d), date: d, summary, digest_date: d });
    }
    sections[k] = { items, days_with_data: withData };
  }
  return {
    range: "year",
    window_days: days,
    days_covered: covered.length,
    first_date: dayKey(anchor - covered[covered.length - 1]! * DAY),
    last_date: dayKey(anchor),
    city: META.city,
    state: META.state,
    sections,
  };
}

export const routes = { "/api/local-intelligence": digest, "/api/local-intelligence/history": history };
