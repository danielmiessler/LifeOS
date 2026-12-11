/**
 * ExtractCheck — the `extract` check of an ISA `## Evals` block (ISAFormat § Evals; Assay ISA F-extract-eval, ISC-455..458).
 *
 * A typed question asks the judgment layer which outcome holds. An extract check asks it for a value, then code decides:
 * the extraction engine (CROSS_VENDOR.assayExtract, through Assay's extract()) reads typed fields out of state that
 * already exists, and each field's value is compared here, in code, with the expectation the block wrote. That is the
 * right shape for a criterion settled by an amount, a date, a count, a name or a list, which the decision engine cannot
 * count, add or order (skills/Assay/References/QuestionDesign.md § Extract field, code fact or question).
 *
 * This file is pure: the shape of a check, its validation (never executing the producer), and the comparison. The call,
 * the registry threshold and the verdict live with their owners: Assay.ts (extract(), decideExtracted()) and Bunker's
 * extract.ts.
 *
 * @version 1.0.0.0
 */
import { dirname, resolve } from "node:path";
import { readOnlyRefusal, validateProducer } from "./GlanceQuestion.ts";
import { fieldSpecProblems, type ExtractFields, type ExtractFieldSpec } from "../../ASSAY/Extract.ts";

/** Field types an eval stage may read. An estimate or forecast is not a reading, and a duration's value shape is not pinned. */
export const EXTRACT_CHECK_FIELD_TYPES = ["text", "number", "date", "time", "datetime", "list"] as const;
export type ExtractCheckFieldType = (typeof EXTRACT_CHECK_FIELD_TYPES)[number];

/** What a field's value must satisfy. Which keys a field may carry depends on its type (EXPECT_KEYS_BY_TYPE). */
export interface ExtractExpect {
  /** number: equal within `tolerance` · date, time, datetime: the same moment · text: equal, ignoring case and spacing. */
  eq?: number | string;
  /** number only, with `eq`: how far the value may sit from it. */
  tolerance?: number;
  /** number, date, time, datetime: the lowest (earliest) value that passes, inclusive. */
  min?: number | string;
  /** number, date, time, datetime: the highest (latest) value that passes, inclusive. */
  max?: number | string;
  /** text: a regular expression the value must match, case-insensitive. */
  matches?: string;
  /** list: members the list must hold (text ignoring case and spacing, numbers by value). */
  includes?: (string | number)[];
  /** list: the fewest and the most items that pass, inclusive. */
  count_min?: number;
  count_max?: number;
  /** true: the state must hold a value · false: it must not (and no other key is allowed). */
  present?: boolean;
}

export interface ExtractCheck {
  /** Registry-safe: the confidence floor for this check is the registry threshold row under this id. */
  id: string;
  claim: string;
  /** The bounded read-only command or ISA-local file whose output is the state, the glance producer contract. */
  producer: string;
  caller: string;
  fields: ExtractFields;
  /** One expectation per field, keyed by field name. */
  expect: Record<string, ExtractExpect>;
}

export const EXTRACT_CHECK_KEYS: ReadonlySet<string> = new Set(["id", "claim", "producer", "caller", "fields", "expect"]);
const COMPARABLE = ["eq", "min", "max", "present"] as const;
export const EXPECT_KEYS_BY_TYPE: Readonly<Record<ExtractCheckFieldType, ReadonlySet<string>>> = {
  number: new Set([...COMPARABLE, "tolerance"]),
  date: new Set(COMPARABLE),
  time: new Set(COMPARABLE),
  datetime: new Set(COMPARABLE),
  text: new Set(["eq", "matches", "present"]),
  list: new Set(["includes", "count_min", "count_max", "present"]),
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
/** A date-time code can order on any machine: ISO, with seconds optional, and always `Z` or an offset. */
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,9})?)?(Z|[+-]([01]\d|2[0-3]):?[0-5]\d)$/;
const isRecord = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const squash = (s: string): string => s.replace(/\s+/g, " ").trim().toLowerCase();
const show = (v: unknown): string => { const s = JSON.stringify(v) ?? String(v); return s.length > 80 ? `${s.slice(0, 77)}...` : s; };

/** A date, time or datetime as one comparable number, or null when it is not in a shape code can order. Pure. */
export function momentOf(type: "date" | "time" | "datetime", raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (type === "date") {
    if (!ISO_DATE.test(s)) return null;
    const t = Date.parse(`${s}T00:00:00Z`);
    // A day the calendar does not have (2026-02-30) rolls forward when parsed; it is no date.
    return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s ? t : null;
  }
  if (type === "time") {
    if (!CLOCK.test(s)) return null;
    const [h, m, sec] = s.split(":").map(Number);
    return h! * 3600 + m! * 60 + (sec ?? 0);
  }
  // Without an offset the moment depends on the machine's zone, and a loose parser reads "12" as a year: neither orders.
  if (!ISO_DATETIME.test(s) || momentOf("date", s.slice(0, 10)) === null) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

/** Every reason one field's expectation cannot decide that field. Empty means it can. Pure. */
export function expectProblems(name: string, spec: ExtractFieldSpec, raw: unknown): string[] {
  const at = `expect.${name}`;
  if (!isRecord(raw) || Object.keys(raw).length === 0) return [`${at} must be a map with at least one comparison`];
  const type = spec.type as ExtractCheckFieldType;
  const allowed = EXPECT_KEYS_BY_TYPE[type];
  if (!allowed) return [];
  const out: string[] = [];
  for (const k of Object.keys(raw)) if (!allowed.has(k)) out.push(`${at}.${k}: a ${type} field cannot carry \`${k}\` (it takes ${[...allowed].join(", ")})`);
  if (out.length) return out;
  if (raw.present !== undefined && typeof raw.present !== "boolean") out.push(`${at}.present must be true or false`);
  if (raw.present === false && Object.keys(raw).length > 1) out.push(`${at}: \`present: false\` says the state must not hold the value, so it stands alone`);
  if (type === "number") {
    for (const k of ["eq", "min", "max"] as const) if (raw[k] !== undefined && !finite(raw[k])) out.push(`${at}.${k} must be a number`);
    if (raw.tolerance !== undefined && !(finite(raw.tolerance) && raw.tolerance >= 0)) out.push(`${at}.tolerance must be a number at or above 0`);
    if (raw.tolerance !== undefined && raw.eq === undefined) out.push(`${at}.tolerance needs \`eq\``);
    if (finite(raw.min) && finite(raw.max) && raw.min > raw.max) out.push(`${at}: min is above max`);
  } else if (type === "date" || type === "time" || type === "datetime") {
    const shape = type === "date" ? "an ISO date (YYYY-MM-DD)" : type === "time" ? "a 24-hour time (HH:mm or HH:mm:ss)" : "an ISO date-time with Z or an offset (2026-12-01T10:00:00Z)";
    for (const k of ["eq", "min", "max"] as const) if (raw[k] !== undefined && momentOf(type, raw[k]) === null) out.push(`${at}.${k} must be ${shape}`);
    const lo = momentOf(type, raw.min), hi = momentOf(type, raw.max);
    if (lo !== null && hi !== null && lo > hi) out.push(`${at}: min is after max`);
  } else if (type === "text") {
    if (raw.eq !== undefined && !(typeof raw.eq === "string" && raw.eq.trim())) out.push(`${at}.eq must be a non-empty string`);
    if (raw.matches !== undefined) {
      if (typeof raw.matches !== "string" || !raw.matches) out.push(`${at}.matches must be a regular expression`);
      else { try { new RegExp(raw.matches, "i"); } catch (e) { out.push(`${at}.matches does not compile: ${(e as Error).message}`); } }
    }
  } else {
    if (raw.includes !== undefined && !(Array.isArray(raw.includes) && raw.includes.length > 0 && raw.includes.every((x) => finite(x) || (typeof x === "string" && x.trim())))) out.push(`${at}.includes must be a non-empty list of strings or numbers`);
    for (const k of ["count_min", "count_max"] as const) if (raw[k] !== undefined && !(Number.isInteger(raw[k]) && (raw[k] as number) >= 0)) out.push(`${at}.${k} must be a whole number at or above 0`);
    if (Number.isInteger(raw.count_min) && Number.isInteger(raw.count_max) && (raw.count_min as number) > (raw.count_max as number)) out.push(`${at}: count_min is above count_max`);
  }
  return out;
}

/** One extract check object → its validated form. Throws with every reason it cannot be used. Never executes the producer. */
export function validateExtractCheck(raw: unknown, isaPath?: string): ExtractCheck {
  if (!isRecord(raw)) throw new Error("an extract check is a map (id, producer, caller, fields, expect)");
  const extra = Object.keys(raw).filter((k) => !EXTRACT_CHECK_KEYS.has(k));
  if (extra.length) throw new Error(`extract check: unknown key(s) ${extra.map((k) => `\`${k}\``).join(", ")} (keys: ${[...EXTRACT_CHECK_KEYS].join(", ")})`);
  const text = (k: string): string => {
    const v = raw[k];
    if (typeof v !== "string" || !v.trim()) throw new Error(`extract check requires \`${k}\` (a non-empty string)`);
    return v.trim();
  };
  const id = text("id");
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`extract check id "${id}" must be letters, digits, dash or underscore (it names its registry threshold row)`);
  const claim = text("claim");
  const producer = text("producer");
  const caller = text("caller");
  if (!/^[A-Za-z0-9_-]+$/.test(caller)) throw new Error(`extract check caller "${caller}" is not a registry caller name`);
  if (!isRecord(raw.fields) || Object.keys(raw.fields).length === 0) throw new Error("extract check requires `fields`, a map of field name → typed field");
  const problems: string[] = [];
  for (const [name, spec] of Object.entries(raw.fields)) {
    const shape = fieldSpecProblems(name, spec);
    if (shape.length) { problems.push(...shape); continue; }
    const type = (spec as ExtractFieldSpec).type;
    if (!(EXTRACT_CHECK_FIELD_TYPES as readonly string[]).includes(type)) problems.push(`field "${name}": an eval stage reads values written in the state, and ${type === "duration" ? "a duration's value shape is not pinned yet" : `${type === "estimate" ? "an estimate" : `a ${type}`} is not a reading`} (types: ${EXTRACT_CHECK_FIELD_TYPES.join(", ")})`);
  }
  if (problems.length) throw new Error(problems.join("; "));
  const fields = raw.fields as ExtractFields;
  if (!isRecord(raw.expect)) throw new Error("extract check requires `expect`, a map of field name → what its value must satisfy");
  for (const name of Object.keys(raw.expect)) if (!Object.hasOwn(fields, name)) problems.push(`expect.${name} names no field`);
  for (const [name, spec] of Object.entries(fields)) {
    if (!Object.hasOwn(raw.expect, name)) { problems.push(`field "${name}" has no expectation, so it decides nothing`); continue; }
    problems.push(...expectProblems(name, spec, raw.expect[name]));
  }
  if (problems.length) throw new Error(problems.join("; "));
  // The glance producer contract. A file the build has not written yet is allowed here (the runner re-validates and
  // refuses at run time); any other refusal fails the block now.
  try { validateProducer(producer, isaPath); }
  catch (e) {
    const msg = (e as Error).message;
    if (!/ENOENT|no such file/i.test(msg)) throw new Error(`extract check producer refused: ${msg}`);
  }
  if (isaPath) {
    const refusal = readOnlyRefusal(producer, dirname(resolve(isaPath)));
    if (refusal) throw new Error(`extract check producer refused: ${refusal}`);
  }
  return { id, claim, producer, caller, fields, expect: raw.expect as Record<string, ExtractExpect> };
}

/** What was read for one field: a value, or that the state does not hold one. An unread field is never compared. */
export type Reading = { state: "value"; value: unknown } | { state: "absent" };
/** `ok: null` means code could not compare the value as read (an unparseable date, a wrong shape), which decides nothing. */
export type Comparison = { ok: boolean | null; why: string };

/** One field's reading against its expectation, in code. Pure. */
export function compareReading(spec: ExtractFieldSpec, expect: ExtractExpect, reading: Reading): Comparison {
  if (reading.state === "absent") return expect.present === false ? { ok: true, why: "absent, as expected" } : { ok: false, why: "the state does not hold it" };
  const v = reading.value;
  if (expect.present === false) return { ok: false, why: `expected absent, read ${show(v)}` };
  const fails: string[] = [];
  const type = spec.type;
  if (type === "number") {
    if (!finite(v)) return { ok: null, why: `read ${show(v)}, not a number` };
    const tol = expect.tolerance ?? 0;
    if (finite(expect.eq) && Math.abs(v - expect.eq) > tol + 1e-9) fails.push(`expected ${expect.eq}${tol ? ` ±${tol}` : ""}`);
    if (finite(expect.min) && v < expect.min) fails.push(`below ${expect.min}`);
    if (finite(expect.max) && v > expect.max) fails.push(`above ${expect.max}`);
  } else if (type === "date" || type === "time" || type === "datetime") {
    const m = momentOf(type, v);
    if (m === null) return { ok: null, why: `read ${show(v)}, not a ${type} code can order` };
    const eq = momentOf(type, expect.eq), lo = momentOf(type, expect.min), hi = momentOf(type, expect.max);
    if (eq !== null && m !== eq) fails.push(`expected ${expect.eq}`);
    if (lo !== null && m < lo) fails.push(`before ${expect.min}`);
    if (hi !== null && m > hi) fails.push(`after ${expect.max}`);
  } else if (type === "text") {
    if (typeof v !== "string") return { ok: null, why: `read ${show(v)}, not text` };
    if (typeof expect.eq === "string" && squash(v) !== squash(expect.eq)) fails.push(`expected ${show(expect.eq)}`);
    if (expect.matches !== undefined && !new RegExp(expect.matches, "i").test(v)) fails.push(`does not match /${expect.matches}/i`);
  } else if (type === "list") {
    if (!Array.isArray(v)) return { ok: null, why: `read ${show(v)}, not a list` };
    const have = v.map((x) => (typeof x === "string" ? squash(x) : x));
    const missing = (expect.includes ?? []).filter((want) => !have.some((x) => (typeof want === "string" ? x === squash(want) : x === want)));
    if (missing.length) fails.push(`missing ${missing.map(show).join(", ")}`);
    if (expect.count_min !== undefined && v.length < expect.count_min) fails.push(`${v.length} items, fewer than ${expect.count_min}`);
    if (expect.count_max !== undefined && v.length > expect.count_max) fails.push(`${v.length} items, more than ${expect.count_max}`);
  } else {
    return { ok: null, why: `a ${type} field is not compared in an eval stage` };
  }
  return fails.length ? { ok: false, why: `read ${show(v)}: ${fails.join("; ")}` } : { ok: true, why: `read ${show(v)}` };
}
