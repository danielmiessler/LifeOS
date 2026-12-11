/**
 * The health source's sample (Pulse ISA F67): a whole /api/life/health answer for an install with no health data
 * connected. Four months of invented nights and days ending on the reader's today, a month of mood check-ins, two lab
 * panels, a supplement shelf and the curated records, so every tab draws: Overview, Sleep, Recovery, Activity, Mind,
 * Labs, Supplements and Records. The series is a fixed wave, never random, so repeated polls draw the same page. No
 * reading belongs to anyone.
 */

const DAYS = 120;
const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const round = (v: number, digits = 0) => Math.round(v * 10 ** digits) / 10 ** digits;
/** A smooth, fixed wobble in [-1, 1] for day `i`: two slow waves and a weekly one. */
const wave = (i: number, phase: number) => (Math.sin(i * 0.37 + phase) * 0.5 + Math.sin(i * 0.11 + phase * 2) * 0.3 + Math.sin((i * 2 * Math.PI) / 7 + phase) * 0.2);

function back(now: Date, days: number): Date {
  const d = new Date(now);
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - days);
  return d;
}

function nights(now: Date) {
  return Array.from({ length: DAYS }, (_, k) => {
    const i = k; // 0 is the oldest day
    const trend = (i / DAYS) * 4; // a slow improvement over the four months
    const sleepH = round(7.1 + wave(i, 0.4) * 0.7 + trend * 0.05, 2);
    // Scores sit mostly in the good band, so the sample reads as a healthy example rather than a watch list.
    const sleepScore = Math.round(81 + wave(i, 0.4) * 6 + trend);
    const readiness = Math.round(82 + wave(i, 1.3) * 6 + trend);
    const hrv = Math.round(46 + wave(i, 1.3) * 9 + trend);
    const steps = Math.round(8200 + wave(i, 2.2) * 3100 + trend * 450); // walking a little more each month
    const weekend = back(now, DAYS - 1 - i).getDay() % 6 === 0;
    return {
      day: dayKey(back(now, DAYS - 1 - i)),
      sleepScore, sleepH,
      sleepEff: Math.round(88 + wave(i, 0.9) * 4),
      deepH: round(sleepH * 0.19, 2), remH: round(sleepH * 0.23, 2), lightH: round(sleepH * 0.52, 2), awakeH: round(0.4 + wave(i, 3.1) * 0.15, 2),
      sleepHr: Math.round(55 - wave(i, 1.3) * 3),
      hrv, restingHr: Math.round(56 - wave(i, 1.3) * 3 - trend * 0.3),
      bedtime: weekend ? "23:40" : "22:50", wake: weekend ? "07:50" : "06:40",
      readiness, tempDev: round(wave(i, 4.2) * 0.3, 2),
      activity: Math.round(78 + wave(i, 2.2) * 12),
      steps, activeCal: Math.round(steps * 0.052), activeMin: Math.round(42 + wave(i, 2.2) * 20),
      spo2: round(96.8 + wave(i, 5.1) * 0.8, 1), bdi: Math.round(2 + wave(i, 5.5) * 2),
      stressMin: Math.round(95 + wave(i, 2.9) * 40), recoveryMin: Math.round(140 + wave(i, 1.9) * 45),
      weightKg: round(74.6 - trend * 0.25 + wave(i, 6.1) * 0.3, 1), vo2max: round(41 + trend * 0.3, 1), respRate: round(14.6 + wave(i, 0.2) * 0.6, 1),
      src: "ring+watch",
    };
  });
}

function journal(now: Date) {
  return Array.from({ length: 30 }, (_, k) => {
    const i = DAYS - 30 + k;
    const r = (phase: number) => Math.max(1, Math.min(5, Math.round(3.6 + wave(i, phase) * 1.3)));
    return { day: dayKey(back(now, 29 - k)), H: r(0.5), M: r(1.1), E: r(1.7), S: r(0.4), C: r(2.6), CF: r(3.2), W: k % 7 !== 3 && k % 7 !== 6, K: k % 3 !== 1 };
  });
}

/**
 * [key, name, category, unit, range, earlier, latest]. Every reading sits inside its range at both draws, moving the
 * healthy way: a sample shows what the Labs tab holds, never a result that reads like someone's warning (Pulse ISA F67).
 */
const MARKERS: Array<[string, string, string, string, string, number, number]> = [
  ["apob", "ApoB", "Heart", "mg/dL", "< 90", 88, 82],
  ["ldl", "LDL cholesterol", "Heart", "mg/dL", "< 100", 96, 91],
  ["hdl", "HDL cholesterol", "Heart", "mg/dL", "> 40", 52, 58],
  ["tg", "Triglycerides", "Heart", "mg/dL", "< 150", 128, 96],
  ["hba1c", "HbA1c", "Metabolic", "%", "< 5.7", 5.5, 5.3],
  ["glucose", "Fasting glucose", "Metabolic", "mg/dL", "70–99", 92, 88],
  ["insulin", "Fasting insulin", "Metabolic", "µIU/mL", "2–19", 9.4, 7.1],
  ["vitd", "Vitamin D, 25-OH", "Nutrients", "ng/mL", "30–100", 34, 46],
  ["b12", "Vitamin B12", "Nutrients", "pg/mL", "232–1245", 488, 532],
  ["ferritin", "Ferritin", "Nutrients", "ng/mL", "38–380", 64, 71],
  ["omega3", "Omega-3 index", "Nutrients", "%", "> 8", 8.3, 8.9],
  ["crp", "hs-CRP", "Inflammation", "mg/L", "< 1.0", 0.9, 0.6],
  ["tsh", "TSH", "Hormones", "mIU/L", "0.45–4.5", 2.1, 1.9],
  ["egfr", "eGFR", "Kidney", "mL/min", "> 90", 98, 101],
];
const LAB = "Example lab";

function labs(now: Date) {
  const first = dayKey(back(now, 160)), second = dayKey(back(now, 22));
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const label = (k: string) => { const [y, m, d] = k.split("-").map(Number); return `${MONTHS[m! - 1]} ${d}, ${y}`; };
  const outOf = (range: string, v: number) => {
    const lt = range.match(/^<\s*([\d.]+)/), gt = range.match(/^>\s*([\d.]+)/), span = range.match(/^([\d.]+)–([\d.]+)/);
    if (lt) return v >= Number(lt[1]) ? "high" : null;
    if (gt) return v <= Number(gt[1]) ? "low" : null;
    if (span) return v < Number(span[1]) ? "low" : v > Number(span[2]) ? "high" : null;
    return null;
  };
  const point = (date: string, unit: string, range: string, v: number) => {
    const direction = outOf(range, v) as "high" | "low" | null;
    return { date, unit, range, value: String(v), num: v, out: direction !== null, direction, flag: direction === "high" ? "H" : direction === "low" ? "L" : "" };
  };
  const markers = MARKERS.map(([key, name, category, unit, range, a, b]) => ({ key, name, category, unit, range, points: [point(first, unit, range, a), point(second, unit, range, b)] }));
  const outAt = (i: number) => markers.filter((m) => m.points[i]!.out).length;
  return {
    labs: {
      // Newest draw first, as the health feed answers (src/lib/labs.ts): the Overview's Labs card reads panels[0].
      panels: [
        { id: "panel-" + second, date: second, dateLabel: label(second), source: LAB, count: markers.length, out: outAt(1) },
        { id: "panel-" + first, date: first, dateLabel: label(first), source: LAB, count: markers.length, out: outAt(0) },
      ],
      markers,
    },
    labReports: [`lab_results_${first}.md`, `lab_results_${second}.md`],
    metrics: [
      {
        heading: `Key Numbers (Latest Panel — ${label(second)})`,
        body: [
          "| Metric | Value | Status | Target |",
          "|---|---|---|---|",
          "| Biomarkers in Range | 14 / 14 | All in range | All in range |",
          "| Biological Age | 36.8 | Healthy | Maintain |",
          "| ApoB | 82 mg/dL | In range | Below 90 mg/dL |",
          "| LDL-Cholesterol | 91 mg/dL | In range | Below 100 mg/dL |",
          "| HbA1c | 5.3 % | Optimal | Below 5.7 % |",
          "| Vitamin D, 25-OH | 46 ng/mL | In range | 40–80 ng/mL |",
          "| Omega-3 Index | 8.9 % | In range | Above 8 % |",
          "| hs-CRP | 0.6 mg/L | Healthy | Below 1.0 mg/L |",
          "| VO2 Max | 42.1 mL/kg/min | Excellent | Above 40 |",
        ].join("\n"),
      },
      {
        heading: `Trends (${label(first)} → ${label(second)})`,
        body: [
          "| Metric | Before | After | Direction |",
          "|---|---|---|---|",
          "| ApoB | 88 mg/dL | 82 mg/dL | Improving |",
          "| Vitamin D | 34 ng/mL | 46 ng/mL | Improving |",
          "| Triglycerides | 128 mg/dL | 96 mg/dL | Improving |",
          "| Omega-3 Index | 8.3 % | 8.9 % | Improving |",
          "| hs-CRP | 0.9 mg/L | 0.6 mg/L | Improving |",
        ].join("\n"),
      },
      { heading: "Blood Type", body: "- ABO Group: A\n- Rhesus Factor: Rh(d) Positive" },
      { heading: "Lab Sources", body: "| Provider | Last panel | Markers |\n|---|---|---|\n| " + LAB + " | " + label(second) + " | 14 |" },
    ],
  };
}

/** [name, category, dose, cadence, purpose, status]. */
const SUPPLEMENTS: Array<[string, string, string, string, string, string]> = [
  ["Vitamin D3", "Vitamins", "2,000 IU", "Daily with breakfast", "Keeps the winter level in range", "Active"],
  ["Omega-3 fish oil", "Heart", "2 g EPA+DHA", "Daily with lunch", "Keeps the omega-3 index above 8 %", "Active"],
  ["Magnesium glycinate", "Sleep", "300 mg", "Daily, an hour before bed", "Steadier sleep and fewer night wakings", "Active"],
  ["Creatine", "Performance", "5 g", "Daily", "Strength and recovery on training days", "Active"],
  ["Vitamin B12", "Vitamins", "500 µg", "Three times a week", "Keeps B12 in the upper half of range", "Active"],
  ["Electrolytes", "Performance", "1 packet", "Training days", "Hydration on long rides", "Active"],
  ["Psyllium husk", "Gut", "5 g", "Daily with water", "Fibre on low-vegetable days", "Active"],
  ["Melatonin", "Sleep", "0.5 mg", "Travel only", "Resets the clock after a time-zone change", "Paused — only when travelling"],
  ["Iron bisglycinate", "Vitamins", "18 mg", "Was every other day", "Rebuilt ferritin after a low reading", "Stopped — ferritin back in range"],
];

const FILES: Array<[string, string[]]> = [
  ["METRICS", ["Key Numbers", "Trends", "Blood Type", "Lab Sources"]],
  ["FITNESS", ["Weekly Training", "Current Stats", "Weight History"]],
  ["NUTRITION", ["Daily Pattern", "Eating Out", "Lab-Informed Priorities"]],
  ["SUPPLEMENTS", ["Morning", "Evening", "Training Days"]],
  ["CONDITIONS", ["Active", "Allergies", "Family History"]],
  ["MEDICATIONS", ["Current", "Past"]],
  ["PROVIDERS", ["Primary Care", "Lab", "Pharmacy"]],
  ["HISTORY", ["Procedures", "Vaccinations"]],
];

function health(now: Date): Record<string, unknown> {
  const days = nights(now);
  const last = days[days.length - 1]!;
  const generated = new Date(now.getTime() - 35 * 60_000).toISOString();
  const lab = labs(now);
  return {
    files: FILES.map(([name, sections]) => ({ name, sections })),
    conditions: [{ heading: "Active", body: "Seasonal allergies, managed with an antihistamine in spring." }],
    medications: [{ heading: "Current", body: "Antihistamine as needed in spring." }],
    supplements: [
      ...SUPPLEMENTS.map(([name, category, dose, cadence, purpose, status]) => ({
        heading: name,
        body: [`**Dose:** ${dose}`, `**Category:** ${category}`, `**Cadence:** ${cadence}`, `**Purpose:** ${purpose}`, `**Status:** ${status}`].join("\n"),
      })),
      { heading: "Notes", body: "Reviewed after each lab panel; anything that no longer moves a number is dropped." },
    ],
    fitness: [{ heading: "Weekly Training", body: "Three strength sessions, two long walks and one ride." }],
    nutrition: [{ heading: "Daily Pattern", body: "Protein at every meal, vegetables twice a day, coffee before noon." }],
    routine: [],
    providers: [{ heading: "Primary Care", body: "Neighbourhood clinic, yearly check-up." }],
    metrics: lab.metrics,
    history: [],
    labReports: lab.labReports,
    labs: lab.labs,
    live: {
      current: {
        generated_at: generated,
        day: last.day,
        last_night: { oura_sleep_score: last.sleepScore, oura_readiness_score: last.readiness, sleep_duration_h: last.sleepH, sleep_efficiency: last.sleepEff },
        sources: {
          ring: { status: "ok", records: DAYS, lastSuccess: generated, lastError: null },
          watch: { status: "ok", records: DAYS, lastSuccess: generated, lastError: null },
        },
      },
      daily: days.slice(-30).map((d) => ({ day: d.day, sleep: d.sleepScore, readiness: d.readiness, activity: d.activity, steps: d.steps, spo2: d.spo2 })),
      days,
      journal: journal(now),
    },
  };
}

export const routes = {
  "/api/life/health": health,
};
