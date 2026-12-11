// The business report's markdown, read into typed facts for /business (Pulse ISA ISC-839, ISC-811).
// GET /api/life/business serves the latest monthly revenue report as markdown sections and the company and business
// folder overviews. Tables are recognised by their columns, not their headings, so a month that names a section
// differently still draws; a section no reader recognises is kept as "other" and drawn as a plain table.
// Pure: no React, no fetch.

export type Section = { heading: string; body: string };

export interface BusinessData {
  latestRevenueReport?: string;
  revenueSummary?: string;
  revenueByProduct?: string;
  revenueAllSections?: Section[];
  businessOverview?: Section[];
  companyOverview?: Section[];
  /** false when no company is set up on this install; `reason` then says so in plain words. */
  configured?: boolean;
  reason?: string;
}

export type Block =
  | { kind: "heading"; text: string; level: number }
  | { kind: "table"; headers: string[]; rows: string[][] }
  | { kind: "list"; items: string[] }
  | { kind: "text"; text: string }
  | { kind: "code"; text: string };

/** A cell or line without markdown emphasis marks. */
export const clean = (s: string): string =>
  s.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/(^|[\s(])\*([^*\s][^*]*)\*(?=$|[\s.,;:)])/g, "$1$2").replace(/\x60/g, "").trim();

/** The first dollar amount in a string ("$1,250 (Acme)" → 1250), or null. */
export function money(s: string | undefined): number | null {
  const m = s?.match(/\$\s?([\d,]+(?:\.\d+)?)/);
  if (!m) return null;
  const n = parseFloat(m[1]!.replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}
/** The first percentage in a string ("-36.7%" → -36.7), or null. */
export function percent(s: string | undefined): number | null {
  const m = s?.match(/([-−–]?\d+(?:\.\d+)?)\s*%/);
  return m ? parseFloat(m[1]!.replace(/[−–]/, "-")) : null;
}
/** The first whole number in a string, or null. */
export function count(s: string | undefined): number | null {
  const m = s?.match(/-?\d+/);
  return m ? parseInt(m[0], 10) : null;
}
/** A dollar amount as the report writes it: $12,345. */
export const dollars = (n: number) => "$" + Math.round(n).toLocaleString("en-US");

const SEPARATOR = /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const cells = (line: string) => {
  const t = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return t.split("|").map((c) => clean(c));
};

/** Markdown as blocks: headings, tables, lists, paragraphs and fenced code. */
export function parseBlocks(md: string | undefined): Block[] {
  if (!md) return [];
  const out: Block[] = [];
  const lines = md.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const t = line.trim();
    if (!t) { i++; continue; }
    if (t.startsWith("\x60\x60\x60")) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith("\x60\x60\x60")) body.push(lines[i++]!);
      i++;
      out.push({ kind: "code", text: body.join("\n") });
      continue;
    }
    const h = t.match(/^(#{1,6})\s+(.*)$/);
    if (h) { out.push({ kind: "heading", level: h[1]!.length, text: clean(h[2]!) }); i++; continue; }
    if (t.startsWith("|")) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().startsWith("|")) {
        const l = lines[i++]!.trim();
        if (!SEPARATOR.test(l)) rows.push(cells(l));
      }
      const [headers = [], ...body] = rows;
      out.push({ kind: "table", headers, rows: body });
      continue;
    }
    if (/^([-*+]|\d+\.)\s+/.test(t)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i]!)) items.push(clean(lines[i++]!.replace(/^\s*([-*+]|\d+\.)\s+/, "")));
      out.push({ kind: "list", items });
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^(\||#{1,6}\s|[-*+]\s|\d+\.\s|\x60\x60\x60)/.test(lines[i]!.trim())) para.push(lines[i++]!.trim());
    out.push({ kind: "text", text: clean(para.join(" ")) });
  }
  return out;
}

// ────────── The report's facts ──────────

export interface Metric { label: string; value: string }
export interface Product { name: string; revenue: number; pct: number | null; deals: number | null; avg: number | null; low: number | null; high: number | null }
export interface Account { rank: number | null; name: string; revenue: number; pct: number | null; products: string[]; type: string | null }
export interface Split { label: string; detail: string | null; accounts: number | null; revenue: number | null; pct: number | null; avg: number | null }
export interface SpeedDeal { name: string; days: number | null; count: number }
export interface SpeedBucket { label: string; detail: string | null; deals: number | null; revenue: number | null; who: SpeedDeal[]; whoText: string }
export interface PriceRow { account: string; price: number; discount: number | null; note: string }
export interface PriceGroup { product: string; rows: PriceRow[]; notes: string[] }
export interface Week { label: string; range: string | null; dates: string; revenue: number; cumulative: number | null; cumulativeText: string }
export interface Segment { label: string; detail: string | null; accounts: string[]; revenue: number | null; pct: number | null }
export interface Comparison { columns: string[]; rows: Array<{ metric: string; values: string[] }> }
export interface OtherSection { heading: string; blocks: Block[] }

export interface BusinessReport {
  /** "March 2026", from the report's name; null when there is no report. */
  month: string | null;
  metrics: Metric[];
  products: Product[];
  productNotes: string[];
  accounts: Account[];
  accountNotes: string[];
  splits: Split[];
  splitNotes: string[];
  speed: SpeedBucket[];
  cycle: Metric[];
  speedNotes: string[];
  pricing: PriceGroup[];
  pricingNotes: string[];
  weeks: Week[];
  weekNotes: string[];
  segments: Segment[];
  segmentNotes: string[];
  comparison: Comparison | null;
  comparisonNotes: string[];
  other: OtherSection[];
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** The report's name as a month ("2026-03.md" → "March 2026"); any other name without its extension. */
export function reportMonth(name: string | undefined): string | null {
  if (!name) return null;
  const m = name.match(/(\d{4})-(\d{2})/);
  if (m && +m[2]! >= 1 && +m[2]! <= 12) return MONTHS[+m[2]! - 1] + " " + m[1];
  const bare = name.replace(/\.[a-z0-9]+$/i, "").replace(/[-_]+/g, " ").trim();
  return bare || null;
}

/** A label inside a bold run and parentheses split off: "Bundle (2+ products)" → ["Bundle", "2+ products"]. */
const labelDetail = (s: string): [string, string | null] => {
  const m = s.match(/^(.*?)\s*\(([^)]*)\)\s*$/);
  return m ? [m[1]!.trim(), m[2]!.trim()] : [s.trim(), null];
};

/** A sentence that tells the reader how to fill the report in, rather than what it says. */
const INSTRUCTION = /^(template for|next month\b|populate|create|configure|add|set up|fill|define|wire|edit|drop|put)\b/i;
/** A note's words with any instruction sentence taken out; a bare label such as "Observations:" is dropped. */
export function plainNote(s: string): string {
  const t = clean(s);
  if (/^[\w\s]{2,30}:$/.test(t)) return "";
  return t.split(/(?<=[.!?])\s+/).filter((x) => !INSTRUCTION.test(x.trim())).join(" ").trim();
}
const notesOf = (blocks: Block[]) =>
  blocks.flatMap((b) => (b.kind === "text" ? [b.text] : b.kind === "list" ? b.items : [])).map(plainNote).filter(Boolean);

const col = (headers: string[], ...names: RegExp[]) => headers.findIndex((h) => names.some((n) => n.test(h)));
const has = (headers: string[], re: RegExp) => col(headers, re) >= 0;

function readProducts(t: Block & { kind: "table" }): Product[] {
  const H = t.headers;
  const iName = col(H, /^product/i), iRev = col(H, /^revenue/i), iPct = col(H, /%|share/i), iDeals = col(H, /^deals?/i), iAvg = col(H, /avg|average/i), iRange = col(H, /range/i);
  return t.rows.flatMap((r) => {
    const revenue = money(r[iRev]);
    if (!r[iName] || revenue === null) return [];
    const range = iRange >= 0 ? (r[iRange] ?? "").match(/\$[\d,]+/g) ?? [] : [];
    return [{
      name: r[iName]!, revenue, pct: percent(r[iPct]), deals: iDeals >= 0 ? count(r[iDeals]) : null,
      avg: iAvg >= 0 ? money(r[iAvg]) : null, low: range[0] ? money(range[0]) : null, high: range[1] ? money(range[1]) : range[0] ? money(range[0]) : null,
    }];
  }).sort((a, b) => b.revenue - a.revenue);
}

function readAccounts(t: Block & { kind: "table" }): Account[] {
  const H = t.headers;
  const iRank = col(H, /^rank|^#$/i), iName = col(H, /^account/i), iRev = col(H, /^revenue/i), iPct = col(H, /%/), iProd = col(H, /product/i), iType = col(H, /type/i);
  return t.rows.flatMap((r) => {
    const revenue = money(r[iRev]);
    if (!r[iName] || revenue === null) return [];
    return [{
      rank: iRank >= 0 ? count(r[iRank]) : null, name: r[iName]!, revenue, pct: percent(r[iPct]),
      products: iProd >= 0 ? (r[iProd] ?? "").split(/,\s*/).map((s) => s.trim()).filter(Boolean) : [],
      type: iType >= 0 ? r[iType] || null : null,
    }];
  }).sort((a, b) => b.revenue - a.revenue);
}

function readSplits(t: Block & { kind: "table" }): Split[] {
  const H = t.headers;
  const iAcc = col(H, /^accounts?/i), iRev = col(H, /^revenue/i), iPct = col(H, /%/), iAvg = col(H, /avg|average/i);
  return t.rows.map((r) => {
    const [label, detail] = labelDetail(r[0] ?? "");
    return { label, detail, accounts: iAcc >= 0 ? count(r[iAcc]) : null, revenue: money(r[iRev]), pct: percent(r[iPct]), avg: iAvg >= 0 ? money(r[iAvg]) : null };
  });
}

/** "Acme (41d), Globex (54d x3), Initech (x2), Umbrella" → one entry per account with its days and count. */
export function readWho(text: string, bucketDays: number | null): SpeedDeal[] {
  return text.split(/,\s*/).map((s) => s.trim()).filter((s) => s && !/^[—–-]$/.test(s)).map((s) => {
    const m = s.match(/^(.*?)\s*\(([^)]*)\)\s*$/);
    const name = (m ? m[1]! : s).trim();
    const inside = m ? m[2]! : "";
    const d = inside.match(/(\d+)\s*d\b/);
    const x = inside.match(/x\s*(\d+)/i);
    return { name, days: d ? parseInt(d[1]!, 10) : bucketDays, count: x ? parseInt(x[1]!, 10) : 1 };
  });
}

function readSpeed(t: Block & { kind: "table" }): SpeedBucket[] {
  const H = t.headers;
  const iDeals = col(H, /^deals?/i), iRev = col(H, /^revenue/i), iWho = col(H, /account/i);
  return t.rows.map((r) => {
    const [label, detail] = labelDetail(r[0] ?? "");
    const exact = detail?.match(/^(\d+)\s*days?$/i);
    const whoText = iWho >= 0 ? r[iWho] ?? "" : "";
    return { label, detail, deals: iDeals >= 0 ? count(r[iDeals]) : null, revenue: money(r[iRev]), whoText, who: readWho(whoText, exact ? parseInt(exact[1]!, 10) : null) };
  });
}

function readPricing(blocks: Block[]): PriceGroup[] {
  const groups: PriceGroup[] = [];
  let name = "";
  for (const b of blocks) {
    if (b.kind === "heading") { name = b.text; continue; }
    if (b.kind === "table") {
      const H = b.headers;
      const iAcc = col(H, /^account/i), iPrice = col(H, /price/i), iDisc = col(H, /discount|vs/i);
      const rows = b.rows.flatMap((r) => {
        const price = money(r[iPrice]);
        if (!r[iAcc] || price === null) return [];
        const raw = iDisc >= 0 ? r[iDisc] ?? "" : "";
        const note = (raw.match(/\(([^)]*)\)/)?.[1] ?? "").trim();
        return [{ account: r[iAcc]!, price, discount: percent(raw), note }];
      });
      groups.push({ product: name || "Prices", rows, notes: [] });
      continue;
    }
    const last = groups[groups.length - 1];
    if (last) last.notes.push(...notesOf([b]));
  }
  return groups.filter((g) => g.rows.length > 0);
}

function readWeeks(t: Block & { kind: "table" }): Week[] {
  const H = t.headers;
  const iDates = col(H, /date/i), iRev = col(H, /^revenue/i), iCum = col(H, /cumul/i);
  return t.rows.flatMap((r) => {
    const revenue = money(r[iRev]);
    if (revenue === null) return [];
    const [label, range] = labelDetail(r[0] ?? "");
    const cumText = iCum >= 0 ? r[iCum] ?? "" : "";
    return [{ label, range, dates: iDates >= 0 ? (r[iDates] ?? "").replace(/^[—–-]$/, "") : "", revenue, cumulative: money(cumText), cumulativeText: cumText }];
  });
}

function readSegments(t: Block & { kind: "table" }): Segment[] {
  const H = t.headers;
  const iAcc = col(H, /account/i), iRev = col(H, /^revenue/i), iPct = col(H, /%/);
  return t.rows.map((r) => {
    const [label, detail] = labelDetail(r[0] ?? "");
    return { label, detail, accounts: iAcc >= 0 ? (r[iAcc] ?? "").split(/,\s*/).filter(Boolean) : [], revenue: money(r[iRev]), pct: percent(r[iPct]) };
  });
}

const metricsOf = (t: Block & { kind: "table" }): Metric[] => t.rows.filter((r) => r[0] && r[1]).map((r) => ({ label: r[0]!, value: r[1]! }));

/** The whole report as facts. Every recognised table lands in its field; the rest stays in "other". */
export function readReport(data: BusinessData | null | undefined): BusinessReport {
  const r: BusinessReport = {
    month: reportMonth(data?.latestRevenueReport), metrics: [], products: [], productNotes: [], accounts: [], accountNotes: [], splits: [], splitNotes: [],
    speed: [], cycle: [], speedNotes: [], pricing: [], pricingNotes: [], weeks: [], weekNotes: [], segments: [], segmentNotes: [], comparison: null, comparisonNotes: [], other: [],
  };
  const sections: Section[] = data?.revenueAllSections?.length
    ? data.revenueAllSections
    : [
        ...(data?.revenueSummary ? [{ heading: "Summary", body: data.revenueSummary }] : []),
        ...(data?.revenueByProduct ? [{ heading: "Revenue by Product", body: data.revenueByProduct }] : []),
      ];
  for (const s of sections) {
    const blocks = parseBlocks(s.body);
    const tables = blocks.filter((b): b is Block & { kind: "table" } => b.kind === "table");
    const first = tables[0];
    const H = first?.headers ?? [];
    const notes = notesOf(blocks);
    if (!first) { r.other.push({ heading: s.heading, blocks }); continue; }
    if (has(H, /^product$/i) && has(H, /^revenue/i)) { r.products = readProducts(first); r.productNotes = notes; }
    else if (has(H, /^account$/i) && has(H, /^revenue/i) && !has(H, /price/i)) { r.accounts = readAccounts(first); r.accountNotes = notes; }
    else if (/^type$/i.test(H[0] ?? "") && has(H, /^accounts?$/i)) { r.splits = readSplits(first); r.splitNotes = notes; }
    else if (/^speed|^cycle/i.test(H[0] ?? "")) { r.speed = readSpeed(first); r.cycle = tables[1] ? metricsOf(tables[1]) : []; r.speedNotes = notes; }
    else if (has(H, /^account$/i) && has(H, /price/i)) { r.pricing = readPricing(blocks); r.pricingNotes = notesOf(blocks.slice(0, blocks.indexOf(first))); }
    else if (/^week/i.test(H[0] ?? "")) { r.weeks = readWeeks(first); r.weekNotes = notes; }
    else if (/^segment|^industry/i.test(H[0] ?? "")) { r.segments = readSegments(first); r.segmentNotes = notes; }
    else if (/^metric/i.test(H[0] ?? "") && H.length >= 3) { r.comparison = { columns: H.slice(1), rows: first.rows.map((x) => ({ metric: x[0] ?? "", values: x.slice(1) })) }; r.comparisonNotes = notes; }
    else if (/^metric/i.test(H[0] ?? "") && H.length === 2 && r.metrics.length === 0) r.metrics = metricsOf(first);
    else r.other.push({ heading: s.heading, blocks });
  }
  if (r.metrics.length === 0 && data?.revenueSummary) {
    const t = parseBlocks(data.revenueSummary).find((b): b is Block & { kind: "table" } => b.kind === "table");
    if (t) r.metrics = metricsOf(t);
  }
  if (r.products.length === 0 && data?.revenueByProduct) {
    const blocks = parseBlocks(data.revenueByProduct);
    const t = blocks.find((b): b is Block & { kind: "table" } => b.kind === "table");
    if (t) { r.products = readProducts(t); r.productNotes = notesOf(blocks); }
  }
  return r;
}

/** A metric's value by its label, matched loosely ("deals closed", "unique accounts"). */
export function metric(r: BusinessReport, re: RegExp): Metric | undefined {
  return r.metrics.find((m) => re.test(m.label));
}

/** True when the report has nothing to draw. */
export const reportEmpty = (r: BusinessReport) =>
  r.metrics.length + r.products.length + r.accounts.length + r.splits.length + r.speed.length + r.pricing.length + r.weeks.length + r.segments.length + r.other.length === 0 && !r.comparison;

/** An account's product ("Primary Newsletter (x2)") matched to the report's product it names, by its words. */
export function productFor(label: string, products: readonly Product[]): { index: number; times: number; name: string } {
  const m = label.match(/^(.*?)\s*\(x\s*(\d+)\)\s*$/i);
  const name = (m ? m[1]! : label).trim();
  const words = name.toLowerCase().split(/\s+/).filter(Boolean);
  const index = products.findIndex((p) => words.every((w) => p.name.toLowerCase().includes(w)));
  return { index, times: m ? parseInt(m[2]!, 10) : 1, name };
}

// ────────── The company and business folder overviews ──────────

export interface ProfileField { label: string; value: string | null }
export interface Profile { fields: ProfileField[]; holds: string[] }

/** A value that is still the template's stand-in: "[Your EIN]", "{{client_name}}", "[etc.]". */
export const isPlaceholder = (v: string) => /^\s*\[[^\]]*\]\s*$/.test(v) || /\{\{|\{[A-Z_.]+\}/.test(v) || /^\s*\[[^\]]*\]\s+\[[^\]]*\]\s*$/.test(v);

/**
 * The company and business overviews as fields that are filled or still waiting, and the kinds of records the
 * business folder holds. Template examples (fenced blocks, "Example" sections) and set-up instructions are left out.
 */
export function readProfile(company: Section[] | undefined, folder: Section[] | undefined): Profile {
  const fields: ProfileField[] = [];
  const add = (label: string, value: string | null) => {
    if (!label || fields.some((f) => f.label.toLowerCase() === label.toLowerCase())) return;
    fields.push({ label, value: value && !isPlaceholder(value) ? value : null });
  };
  for (const s of company ?? []) {
    const blocks = parseBlocks(s.body);
    if (/example/i.test(s.heading) || blocks.some((b) => b.kind === "code")) continue;
    for (const b of blocks) {
      if (b.kind === "table") {
        if (/^file$/i.test(b.headers[0] ?? "")) {
          for (const row of b.rows) if (row[0] && !isPlaceholder(row[0])) add(row[0], row[1] ?? null);
          continue;
        }
        for (const row of b.rows) add(row[0] ?? "", row[1] ?? null);
      } else if (b.kind === "list") {
        const kv = b.items.map((it) => it.match(/^([^:]{2,30}):\s*(.*)$/));
        if (kv.every(Boolean)) for (const m of kv) add(m![1]!.trim(), m![2]!.trim());
        else {
          const real = b.items.filter((it) => !isPlaceholder(it) && !INSTRUCTION.test(it));
          if (b.items.some((it) => isPlaceholder(it)) || real.length > 0) add(s.heading, real.length ? real.join(", ") : null);
        }
      } else if (b.kind === "text") {
        const real = !isPlaceholder(b.text) && !INSTRUCTION.test(b.text);
        add(s.heading, real ? b.text : null);
      }
    }
  }
  const holds: string[] = [];
  let fenced = false;
  for (const s of folder ?? []) {
    const fences = (s.body.match(/^\s*\x60\x60\x60/gm) ?? []).length;
    const inside = fenced || fences > 0;
    if (fences % 2 === 1) fenced = !fenced;
    if (inside || /example/i.test(s.heading)) continue;
    const blocks = parseBlocks(s.body);
    if (!blocks.every((b) => b.kind === "list")) continue;
    for (const b of blocks) if (b.kind === "list") for (const it of b.items) if (!isPlaceholder(it) && !INSTRUCTION.test(it) && !/description$/i.test(it)) holds.push(it);
  }
  return { fields, holds };
}
