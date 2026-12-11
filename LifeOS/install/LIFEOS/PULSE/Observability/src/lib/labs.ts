// Lab results as data: every lab_results_*.md record in the health folder read into panels (one per draw date) and
// markers (one per test, its value at each draw), so /health's Labs tab can show what changed and what is out of range
// (Pulse ISA F61). The records come in two shapes, markdown tables with a test and a value column, and the raw text a
// lab portal prints (fictional example: "ALBUMIN 4.0 g/dL 3.0 to 5.0"). The same test goes by different names across labs, so names
// are folded onto one key. Pure: observability.ts reads the files and hands their text here.

export interface LabReading {
  marker: string;
  key: string;
  value: string;
  num: number | null;
  unit: string;
  range: string;
  flag: string;
  out: boolean;
  direction: "high" | "low" | null;
  category: string | null;
  date: string;
}

export interface LabPanel {
  id: string;
  date: string;
  /** "Mar 4, 2031", or "Jan 2032" when the record only names the month. */
  dateLabel: string;
  source: string;
  count: number;
  out: number;
}

export interface LabPoint {
  date: string;
  unit: string;
  range: string;
  value: string;
  num: number | null;
  out: boolean;
  direction: "high" | "low" | null;
  flag: string;
}

export interface LabMarker {
  key: string;
  name: string;
  category: string;
  unit: string;
  range: string;
  /** Oldest first. */
  points: LabPoint[];
}

export interface LabsData {
  panels: LabPanel[];
  markers: LabMarker[];
}

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");

/** A draw date as words: "Mar 4, 2031", or "Mar 2031" when only the month is known. Pure. */
export function labDateLabel(date: string, monthOnly = false): string {
  const [y, m, d] = date.split("-").map(Number);
  if (!y || !m) return date;
  return monthOnly || !d ? MONTH_NAMES[m - 1] + " " + y : MONTH_NAMES[m - 1] + " " + d + ", " + y;
}

/** The date a file name carries: lab_results_Mar42031 → 2031-03-04, lab_results_Jan2032 → 2032-01 (month only). Pure. */
function fileDate(name: string): { date: string; monthOnly: boolean } | null {
  const iso = name.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return { date: iso[1] + "-" + iso[2] + "-" + iso[3], monthOnly: false };
  const m = name.match(/([A-Za-z]{3,9})(\d{0,2})(\d{4})/);
  const mon = m ? MONTHS[m[1]!.slice(0, 3).toLowerCase()] : undefined;
  if (!m || !mon) return null;
  return m[2] ? { date: m[3] + "-" + pad(mon) + "-" + pad(parseInt(m[2], 10)), monthOnly: false } : { date: m[3] + "-" + pad(mon) + "-01", monthOnly: true };
}

/** A "Mar 4, 2031" style date as ISO, or null. Pure. */
function wordDate(s: string): string | null {
  const m = s.match(/\b([A-Z][a-z]{2})[a-z]*\.? (\d{1,2}),? (\d{4})\b/);
  const mon = m ? MONTHS[m[1]!.toLowerCase()] : undefined;
  return m && mon ? m[3] + "-" + pad(mon) + "-" + pad(parseInt(m[2]!, 10)) : null;
}

const strip = (s: string) => s.replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim();

/** Which lab a record came from, from its Source line or a provider it names. Pure. */
function sourceOf(text: string): string {
  const line = text.match(/^\s*\**source:?\**:?\s*(.+)$/im)?.[1];
  const words = (line ? strip(line) : "") + " " + text.slice(0, 2000);
  if (/veterans affairs|\bVA\b/.test(words)) return "VA";
  if (/function health/i.test(words)) return "Function Health";
  if (/quest/i.test(words)) return "Quest";
  if (/labcorp/i.test(words)) return "Labcorp";
  if (line) return strip(line).split(/\s[(,–—-]|[.,]/)[0]!.trim() || "Lab panel";
  return "Lab panel";
}

// ── Names ──

/** One test, however a lab spells it: the key it folds to and the name it shows. */
const CANON: Array<[key: string, name: string, re: RegExp]> = [
  ["ldl", "LDL cholesterol", /^(ldl|ldl c|ldl direct|direct ldl|ldl cholesterol)$/],
  ["hdl", "HDL cholesterol", /^(hdl|hdl c|hdl cholesterol)$/],
  ["chol", "Total cholesterol", /^(total cholesterol|cholesterol|cholesterol total)$/],
  ["cholhdl", "Total cholesterol / HDL", /^(tot |total )?chol(esterol)? hdl( ratio)?$/],
  ["trig", "Triglycerides", /^triglycerides?$/],
  ["nonhdl", "Non-HDL cholesterol", /^non hdl cholesterol$/],
  ["apob", "ApoB", /apob|apolipoprotein b/],
  ["lpa", "Lipoprotein (a)", /^lipoprotein a$|^lp a$/],
  ["glucose", "Glucose", /^glucose$/],
  ["a1c", "HbA1c", /a1c/],
  ["insulin", "Insulin", /^insulin$/],
  ["calcium", "Calcium", /^calcium$/],
  ["albumin", "Albumin", /^albumin$/],
  ["creatinine", "Creatinine", /^creatinine$/],
  ["egfr", "eGFR", /^egfr\b/],
  ["bun", "Urea nitrogen (BUN)", /^(blood )?urea nitrogen( bun)?$|^bun$/],
  ["sodium", "Sodium", /^sodium$/],
  ["potassium", "Potassium", /^potassium$/],
  ["chloride", "Chloride", /^chloride$/],
  ["co2", "CO2", /^(co2|carbon dioxide)$/],
  ["aniongap", "Anion gap", /^anion gap$/],
  ["alt", "ALT", /^(alt|alt gpt|alanine (transaminase|aminotransferase)( alt)?)$/],
  ["ast", "AST", /^(ast|ast got|aspartate (aminotransferase|transaminase)( ast)?)$/],
  ["alp", "Alkaline phosphatase", /^alk(aline)? phosphatase( alp)?$/],
  ["tbili", "Total bilirubin", /^(total bilirubin|tot bilirubin|bilirubin total)$/],
  ["dbili", "Direct bilirubin", /^(dir|direct) bilirubin$|^bilirubin direct$/],
  ["protein", "Total protein", /^(total protein|protein total)$/],
  ["wbc", "White blood cells", /^(wbc|white blood cell( wbc)?( count)?)$/],
  ["hgb", "Hemoglobin", /^(hemoglobin|hgb)$/],
  ["hct", "Hematocrit", /^(hematocrit|hct)$/],
  ["rbc", "Red blood cells", /^(rbc|red blood cell( rbc)?( count)?)$/],
  ["mcv", "MCV", /^(mcv|mean corpuscular volume( mcv)?)$/],
  ["mchc", "MCHC", /^(mchc|mean corpuscular hemoglobin concentration( mchc)?)$/],
  ["mch", "MCH", /^(mch|mean corpuscular hemoglobin( mch)?)$/],
  ["rdw", "RDW", /^(rdw|red cell distribution width( rdw)?)$/],
  ["plt", "Platelets", /^(plt|platelets?|platelet count)$/],
  ["mpv", "MPV", /^(mpv|mean platelet volume( mpv)?)$/],
  ["tsh", "TSH", /^tsh$/],
  ["psa", "PSA", /^psa( total| hyb\b.*)?$/],
  ["vitd", "Vitamin D", /^vitamin d\b/],
  ["b12", "Vitamin B12", /^vitamin b12$/],
  ["hscrp", "hs-CRP", /hs crp|c reactive protein/],
  ["ferritin", "Ferritin", /^ferritin$/],
  ["uric", "Uric acid", /^uric acid$/],
];

const norm = (s: string) => s.toLowerCase().replace(/%/g, " pct ").replace(/[^a-z0-9]+/g, " ").trim();

/** The key a test folds to and the name it shows. Pure. */
export function labKey(name: string): { key: string; name: string } {
  const n = norm(name);
  for (const [key, label, re] of CANON) if (re.test(n)) return { key, name: label };
  const clean = strip(name).replace(/\(begin[^)]*\)/i, "").trim();
  const shown = /^[A-Z0-9 .,/()%#&+-]+$/.test(clean) && /[A-Z]{4,}/.test(clean) ? clean.charAt(0) + clean.slice(1).toLowerCase() : clean;
  return { key: norm(clean), name: shown };
}

// ── Values ──

/** Whether a flag or status word says out of range, and which way. Pure. */
export function labFlag(flag: string): { out: boolean; direction: "high" | "low" | null } {
  const f = flag.toLowerCase();
  if (!f || /\bin range\b|\bnormal\b/.test(f)) return { out: false, direction: null };
  const high = /above|\bhigh\b|elevated/.test(f), low = /below|\blow\b/.test(f);
  const out = high || low || /out of rang|abnormal|\bout\b/.test(f);
  return { out, direction: high ? "high" : low ? "low" : null };
}

function splitValue(raw: string): { value: string; num: number | null; unit: string } {
  const value = strip(raw);
  const m = value.match(/^([<>]=?\s*)?(-?\d[\d,]*(?:\.\d+)?)\s*(.*)$/);
  if (!m) return { value, num: null, unit: "" };
  return { value, num: parseFloat(m[2]!.replace(/,/g, "")), unit: m[3]!.replace(/\(.*$/, "").trim() };
}

const cleanRange = (r: string) => strip(r).replace(/\s+to\s+/i, "–").replace(/^greater than\s*/i, ">").replace(/^less than\s*/i, "<");
const cleanCategory = (h: string) => strip(h).replace(/^#+\s*/, "").replace(/\s*\(.*\)\s*$/, "").trim() || null;

function reading(marker: string, rawValue: string, range: string, flag: string, category: string | null, date: string): LabReading {
  const { key, name } = labKey(marker);
  const v = splitValue(rawValue);
  const f = labFlag(strip(flag));
  const r = cleanRange(range);
  // A flag that says only "out of range" takes its direction from the range it missed.
  let direction = f.direction;
  if (f.out && !direction && v.num != null) {
    const lo = r.match(/^>\s*(-?\d+(?:\.\d+)?)/)?.[1] ?? r.match(/^(-?\d+(?:\.\d+)?)\s*–/)?.[1];
    const hi = r.match(/^<\s*(-?\d+(?:\.\d+)?)/)?.[1] ?? r.match(/–\s*(-?\d+(?:\.\d+)?)/)?.[1];
    if (lo != null && v.num < parseFloat(lo)) direction = "low";
    else if (hi != null && v.num > parseFloat(hi)) direction = "high";
  }
  return { marker: name, key, value: v.value, num: v.num, unit: v.unit, range: r, flag: strip(flag), out: f.out, direction, category, date };
}

/** "MCV / MCH / MCHC" with the invented values "90 / 30 / 35" as three readings; "Total / direct bilirubin" lends its last word. Pure. */
function splitCompound(name: string, value: string): Array<[string, string]> {
  const names = name.split(/\s+\/\s+/), values = value.split(/\s+\/\s+/);
  if (names.length < 2 || names.length !== values.length || !values.every((v) => /^[<>]?\d/.test(strip(v)))) return [[name, value]];
  const lastWords = names[names.length - 1]!.trim().split(/\s+/);
  const tail = lastWords.length > 1 ? lastWords[lastWords.length - 1]! : "";
  const unit = splitValue(values[values.length - 1]!).unit;
  return names.map((n, i) => {
    const nn = tail && n.trim().split(/\s+/).length === 1 && i < names.length - 1 ? n.trim() + " " + tail : n.trim();
    const vv = splitValue(values[i]!).unit ? values[i]! : values[i]!.trim() + (unit ? " " + unit : "");
    return [nn, vv] as [string, string];
  });
}

const RAW_LINE = /^([A-Za-z][A-Za-z0-9 .,/()#+%'-]*?)\s+([<>]?\d+(?:\.\d+)?)\s+(\S+)(?:\s+(.*))?$/;
const RAW_QUAL = /^([A-Za-z][A-Za-z0-9 .,/()#+%'-]*?)\s+(negative|positive|nonreactive|non-reactive|reactive|detected|not detected)$/i;

/** One lab record's readings, each dated to its draw. Pure. */
export function parseLabFile(name: string, text: string): { readings: LabReading[]; monthOnly: Set<string>; source: string } {
  const body = text.replace(/^---\n[\s\S]*?\n---\n/, "");
  const fd = fileDate(name);
  const drawn = body.match(/\bdrawn\s*\**\s*(\d{4}-\d{2}-\d{2})/i)?.[1] ?? body.match(/^#+ .*\blabs?\b.*?(\d{4}-\d{2}-\d{2})/im)?.[1] ?? null;
  let date = drawn ?? fd?.date ?? "0000-01-01";
  const monthOnly = new Set<string>(!drawn && fd?.monthOnly ? [date] : []);
  const source = sourceOf(text);
  const readings: LabReading[] = [];
  const lines = body.split("\n");
  let category: string | null = null;
  let inRawLabs = false;
  for (let i = 0; i < lines.length; i++) {
    // Portal PDF exports print non-breaking spaces and private-use glyphs inside words ("T", a glyph, "ST"); drop the
    // glyphs and read every run of space as one.
    const line = lines[i]!.replace(/[\u{E000}-\u{F8FF}\u{FFFC}]/gu, "").replace(/\s+/g, " ").trim();
    if (/^#{1,6}\s/.test(line)) {
      category = /^#{3,}/.test(line) ? cleanCategory(line) : null;
      continue;
    }
    // A markdown table: read it when it has a test column and a value column.
    if (line.startsWith("|") && lines[i + 1]?.trim().match(/^\|[\s:|-]+\|$/)) {
      const cells = (l: string) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
      const head = cells(line).map((h) => strip(h).toLowerCase());
      const nameCol = head.findIndex((h) => /^(test|biomarker|marker|analyte|lab)\b/.test(h));
      const valueCol = head.findIndex((h) => /^(value|result|current)\b/.test(h));
      const rangeCol = head.findIndex((h) => /range|reference/.test(h));
      const flagCol = head.findIndex((h) => /^(flag|status)\b/.test(h));
      let j = i + 2;
      for (; j < lines.length && lines[j]!.trim().startsWith("|"); j++) {
        if (nameCol < 0 || valueCol < 0) continue;
        const r = cells(lines[j]!);
        const marker = strip(r[nameCol] ?? ""), value = r[valueCol] ?? "";
        if (!marker || !strip(value)) continue;
        for (const [n, v] of splitCompound(marker, value)) {
          readings.push(reading(n, v, rangeCol >= 0 ? r[rangeCol] ?? "" : "", flagCol >= 0 ? r[flagCol] ?? "" : "", category, date));
        }
      }
      i = j - 1;
      continue;
    }
    // A lab portal's printed text: a date line opens a draw ("Mar 4, 2031 TST CURRNT RFRNC"), then one test a line.
    if (/^lab results\b/i.test(line)) { inRawLabs = true; continue; }
    const opener = /\bTST\b|\bRESULT\b/.test(line) ? wordDate(line) : null;
    if (opener) { date = opener; inRawLabs = true; continue; }
    if (!inRawLabs || !line) continue;
    const q = line.match(RAW_QUAL);
    if (q) { readings.push(reading(q[1]!, q[2]!, "", "", null, date)); continue; }
    const m = line.match(RAW_LINE);
    if (!m || /\bpage\b/i.test(line)) continue;
    const tail = m[4] ?? "";
    const flag = tail.match(/\b(out of rang\w*|high|low|abnormal)\s*$/i)?.[0] ?? "";
    const range = tail.slice(0, tail.length - flag.length).trim();
    const unit = m[3]!;
    readings.push(reading(m[1]!, m[2]! + " " + unit, /\d/.test(range) ? range : "", flag, null, date));
  }
  return { readings, monthOnly, source };
}

/** Every record's readings as panels (one per draw date, newest first) and markers (one per test, oldest point first). Pure. */
export function buildLabs(files: Array<{ name: string; text: string }>): LabsData {
  const panels = new Map<string, LabPanel & { keys: Set<string> }>();
  const markers = new Map<string, LabMarker>();
  for (const f of files) {
    const { readings, monthOnly, source } = parseLabFile(f.name, f.text);
    for (const r of readings) {
      const pid = r.date + "|" + source;
      let p = panels.get(pid);
      if (!p) {
        p = { id: pid, date: r.date, dateLabel: labDateLabel(r.date, monthOnly.has(r.date)), source, count: 0, out: 0, keys: new Set() };
        panels.set(pid, p);
      }
      if (p.keys.has(r.key)) continue; // the same test twice in one draw (listed under two categories): first wins
      p.keys.add(r.key);
      p.count++;
      if (r.out) p.out++;
      let m = markers.get(r.key);
      if (!m) {
        m = { key: r.key, name: r.marker, category: r.category ?? "", unit: r.unit, range: r.range, points: [] };
        markers.set(r.key, m);
      }
      if (!m.category && r.category) m.category = r.category;
      if (m.points.some((pt) => pt.date === r.date)) continue;
      m.points.push({ date: r.date, unit: r.unit, range: r.range, value: r.value, num: r.num, out: r.out, direction: r.direction, flag: r.flag });
    }
  }
  for (const m of markers.values()) {
    m.points.sort((a, b) => a.date.localeCompare(b.date));
    // Read against the newest draw's unit and range, falling back to an older draw's when the newest names none.
    const newestFirst = [...m.points].reverse();
    m.unit = newestFirst.find((p) => p.unit)?.unit ?? "";
    m.range = newestFirst.find((p) => p.range)?.range ?? "";
    if (!m.category) m.category = "Other";
  }
  return {
    panels: [...panels.values()].map(({ keys: _k, ...p }) => p).sort((a, b) => b.date.localeCompare(a.date)),
    markers: [...markers.values()].sort((a, b) => a.name.localeCompare(b.name)),
  };
}
