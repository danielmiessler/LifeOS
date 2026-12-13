#!/usr/bin/env bun

/**
 * @version 1.0.2.15
 * SettingsBackport.ts — propagate direct edits on the GENERATED settings.json
 * back into the SOURCE overlay so SessionStart regeneration never steps on them.
 *
 * settings.json is a generated artifact: MergeSettings.ts merges
 * settings.system.json + settings.user.json at SessionStart. Any value edited
 * directly in settings.json is therefore wiped on the next merge. This tool
 * closes that loop: it diffs the live settings.json against the SNAPSHOT of
 * the last merge output (written by MergeSettings) and writes every divergent
 * value into settings.user.json (the overlay always wins conflicts, so a
 * backported value survives every future merge).
 *
 * Compute drift against the last merge snapshot. A fresh merge would mistake pending source edits for overlay
 * changes. The next MergeSettings run applies those source edits. No snapshot on
 * disk → skip cleanly (never guess), except on an upgrade from before the layer:
 * an empty settings.user.json is seeded from the live file first (see
 * planPreLayerSeed, public issue #2439, @hjbrandt).
 *
 * The new overlay is built and verified in memory and written only once every
 * backported change survives the merge; a failed run leaves settings.user.json
 * as it was (public issue #2820, @Luo0oo).
 *
 * Key DELETIONS backport too, by removing the key from the overlay. That works
 * exactly when the overlay is what supplied the key. A key still supplied by
 * settings.system.json comes back on the merge: the overlay entry is restored
 * untouched and the tool warns per key, but the run succeeds, so the merge goes
 * ahead and restores the value. Failing there made MergeSettings refuse at every
 * SessionStart and left settings.json without the key, deny rules included
 * (public issue #2736, @MosheSeldin). To drop a system key on purpose, set it to
 * { "__merge": "remove" } in settings.user.json. A deleted key no layer supplies
 * is already gone from the merge and is not a failure (public issue #2820,
 * @Luo0oo). The harness deletes $.model when /model selects the default. Backport that deletion so a saved
 * overlay pin cannot restore the previous model at SessionStart.
 *
 * Arrays classify element-wise. A PURE ADDITION backports as an append
 * annotation ({ "__merge": "append", values: [...] }), leaving the system half
 * live so later settings.system.json additions still reach the merge. Any drift
 * that REMOVES an element falls back to a whole-array replacement — the only
 * representation the merge format has for "drop this" — which permanently pins
 * the array in the overlay, so it warns per array. Before this split every array
 * backported as a replacement and one appended permission silently froze
 * permissions.allow forever. public issue #1722, @xmasyx
 *
 * Usage:
 *   bun SettingsBackport.ts            # default ~/.claude paths
 *   bun SettingsBackport.ts --dry-run  # report drift, write nothing
 * Any other argument is refused (exit 2), so a mistyped --dry-run never writes.
 */

import { constants, copyFileSync, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { carriedFromExisting, mergeSettings, mergeSettingsPreserving, deepEqual, expandEnvHomeReferences, isAppendAnnotation, parseJsonFileOrThrow, MERGE_SNAPSHOT_PATH } from "./MergeSettings";
import { atomicWriteText } from "../PULSE/lib/atomic-write";
import { getClaudeDir } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { invariant } from "./Invariant";

const CLAUDE_DIR = getClaudeDir();
const SYSTEM_PATH = path.join(CLAUDE_DIR, "settings.system.json");
const USER_PATH = path.join(CLAUDE_DIR, "LIFEOS", "USER", "CONFIG", "settings.user.json");
const GENERATED_PATH = path.join(CLAUDE_DIR, "settings.json");

type Drift =
  | { kind: "changed"; segments: string[]; value: any }
  | { kind: "array"; segments: string[]; before: any[]; after: any[] }
  | { kind: "deleted"; segments: string[] };

function isObjectRecord(value: any): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Walks expected (merge output) vs actual (live settings.json) and collects
 * the minimal set of paths whose ACTUAL value should be written to the user
 * overlay. Recurses only while both sides are plain objects. Two arrays yield an
 * "array" drift the caller classifies element-wise; everything else (scalars,
 * type changes) backports as a whole-value replacement.
 */
export function collectDrift(expected: any, actual: any, segments: string[] = []): Drift[] {
  if (deepEqual(expected, actual)) {
    return [];
  }

  if (isObjectRecord(expected) && isObjectRecord(actual)) {
    const drift: Drift[] = [];
    for (const key of Object.keys(actual)) {
      const childSegments = [...segments, key];
      if (!Object.prototype.hasOwnProperty.call(expected, key)) {
        drift.push({ kind: "changed", segments: childSegments, value: actual[key] });
      } else {
        drift.push(...collectDrift(expected[key], actual[key], childSegments));
      }
    }
    for (const key of Object.keys(expected)) {
      if (!Object.prototype.hasOwnProperty.call(actual, key)) {
        drift.push({ kind: "deleted", segments: [...segments, key] });
      }
    }
    return drift;
  }

  if (Array.isArray(expected) && Array.isArray(actual)) {
    return [{ kind: "array", segments, before: expected, after: actual }];
  }

  return [{ kind: "changed", segments, value: actual }];
}

/**
 * Element-wise array drift by deepEqual set semantics — `added` are elements only
 * in `after`, `removed` only in `before`. `removed` is what decides the backport
 * shape: an append annotation cannot express a removal.
 * public issue #1722, @xmasyx
 */
export function classifyArrayDrift(before: any[], after: any[]): { added: any[]; removed: any[] } {
  const added = after.filter((a) => !before.some((b) => deepEqual(b, a)));
  const removed = before.filter((b) => !after.some((a) => deepEqual(a, b)));
  return { added, removed };
}

/** True when `prefix` matches the head of `arr`, element for element. */
export function isPrefix(prefix: any[], arr: any[]): boolean {
  return prefix.length <= arr.length && prefix.every((v, i) => deepEqual(v, arr[i]));
}

// Permission rules are sets in Claude Code: a reorder is not drift, so it
// appends instead of pinning. public issue #2162, @MatiasBarboza
const ORDER_FREE_ROOTS = new Set(["permissions"]);

/**
 * True when a backported value survived the merge. Under an order-free root two arrays match when
 * they hold the same elements in any order: a reorder-only permission drift backports as an append
 * annotation that merges in system order, and an in-order compare failed it (public issue #2820,
 * @Luo0oo). A missing or extra element still fails.
 */
export function survives(segments: string[], merged: any, expected: any): boolean {
  if (ORDER_FREE_ROOTS.has(segments[0]) && Array.isArray(merged) && Array.isArray(expected)) {
    const has = (arr: any[], v: any) => arr.some((x) => deepEqual(x, v));
    return merged.every((v) => has(expected, v)) && expected.every((v) => has(merged, v));
  }
  return deepEqual(merged, expected);
}

/**
 * Decide how one drifted array backports. An append annotation merges as
 * system ++ values, so for an ordered array it reproduces `after` only when
 * nothing was dropped AND the system half is still `after`'s head. For an
 * order-free root (a set) it needs only that nothing was dropped; the values
 * are the elements the system half does not already carry.
 */
export function planArrayBackport<D extends { segments: string[]; before: any[]; after: any[] }>(system: any, d: D) {
  const { added, removed } = classifyArrayDrift(d.before, d.after);
  const base = getAtPath(system, d.segments);
  const systemArr = Array.isArray(base) ? base : [];
  const orderFree = ORDER_FREE_ROOTS.has(d.segments[0]);
  return {
    ...d,
    added,
    removed,
    appendable: removed.length === 0 && (orderFree || isPrefix(systemArr, d.after)),
    appended: orderFree
      ? d.after.filter((a) => !systemArr.some((v) => deepEqual(v, a)))
      : d.after.slice(systemArr.length),
  };
}

/**
 * Splits off drift under an installer-owned key the next merge takes from the live settings.json
 * (carriedFromExisting: hooks whenever settings.system.json lacks them, the other installer-owned
 * keys when neither layer defines them). That drift already survives the merge, so it stays in
 * settings.json. Backporting it planted the key in the overlay, and one pinned hooks array then
 * replaced every other installed hook event; a hook the old snapshot still listed failed as an
 * un-backportable deletion and stopped regeneration (public issues #2445 @IvanLeontev-stack,
 * #2488 @m8ryx).
 */
export function splitCarriedDrift<D extends { segments: string[] }>(drift: D[], system: any, user: any): { backport: D[]; kept: D[] } {
  const carried = (d: D) => carriedFromExisting(d.segments[0], system, user);
  return { backport: drift.filter((d) => !carried(d)), kept: drift.filter(carried) };
}

/** Deep-set a value into an object, creating intermediate objects as needed. */
export function deepSet(target: Record<string, any>, segments: string[], value: any): void {
  let cursor = target;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const key = segments[i];
    if (!isObjectRecord(cursor[key])) {
      cursor[key] = {};
    }
    cursor = cursor[key];
  }
  cursor[segments[segments.length - 1]] = value;
}

/**
 * Deep-delete a key from an object. Returns true when the key was present and
 * removed. Intermediate objects left behind by the delete are kept: pruning an
 * emptied parent would itself be an unrequested overlay change.
 */
export function deepDelete(target: Record<string, any>, segments: string[]): boolean {
  let cursor: any = target;
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = cursor[segments[i]];
    if (!isObjectRecord(cursor)) return false;
  }
  const leaf = segments[segments.length - 1];
  if (!isObjectRecord(cursor) || !Object.prototype.hasOwnProperty.call(cursor, leaf)) return false;
  delete cursor[leaf];
  return true;
}

const CREDENTIAL_KEY = /token|secret|key|password|auth|bearer|cookie/i;
// Shapes of well-known credentials: vendor key prefixes, JWTs, bearer headers, PEM blocks, long opaque base64/hex runs.
const CREDENTIAL_VALUE =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,})|Bearer\s+\S{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b[A-Za-z0-9+/_-]{40,}={0,2}(?![A-Za-z0-9+/_-])/;

/** True when a settings value, by its key path or its own shape, may be a credential. */
export function looksLikeCredential(segments: string[], value: unknown): boolean {
  if (segments.some((seg) => CREDENTIAL_KEY.test(seg))) return true;
  return valueHasCredentialShape(value);
}

function valueHasCredentialShape(value: unknown): boolean {
  if (typeof value === "string") return CREDENTIAL_VALUE.test(value);
  if (Array.isArray(value)) return value.some(valueHasCredentialShape);
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).some(([k, v]) => CREDENTIAL_KEY.test(k) || valueHasCredentialShape(v));
  }
  return false;
}

/** Printable form of a backported value: credentials never reach the log. */
export function displayValue(segments: string[], value: unknown): string {
  return looksLikeCredential(segments, value) ? "[REDACTED]" : JSON.stringify(value);
}

/**
 * The warning for an array backported as a whole-array pin. Each removed element goes through
 * displayValue, so a removed credential prints as [REDACTED] while ordinary removed entries stay
 * readable (the warning serialized p.removed raw).
 */
export function arrayPinWarning(p: { segments: string[]; removed: unknown[] }): string {
  const removed = `[${p.removed.map((v) => displayValue(p.segments, v)).join(",")}]`;
  return (
    `⚠️  ${formatPath(p.segments)} ${p.removed.length > 0 ? `REMOVES ${p.removed.length} element(s)` : "REORDERS elements"}, which an append annotation ` +
    `cannot express — backported as a whole-array replacement that PINS this array in the overlay, so ` +
    `later settings.system.json additions will no longer reach it. Removed: ${removed}`
  );
}

/** Why a non-appendable array drift is refused where the overlay holds an append annotation (public issue #3245). */
export function appendPinRefusal(p: { segments: string[]; removed: unknown[] }): string {
  const removed = `[${p.removed.map((v) => displayValue(p.segments, v)).join(",")}]`;
  return (
    `❌ ${formatPath(p.segments)} in settings.json ${p.removed.length > 0 ? `drops ${p.removed.length} element(s)` : "reorders elements"} that the overlay ` +
    `adds with { "__merge": "append" }. Backporting it would replace that annotation with a fixed array, so refused. Removed: ${removed}. ` +
    `If settings.json was restored from a backup, restore settings-merge-snapshot.json with it, or move the snapshot aside and rerun. ` +
    `To drop an element on purpose, edit "values" under ${formatPath(p.segments)} in settings.user.json.`
  );
}

function formatPath(segments: string[]): string {
  return `$.${segments.join(".")}`;
}

/** Deep-read a value at a path; undefined when any segment is missing. */
function getAtPath(target: any, segments: string[]): any {
  let cursor = target;
  for (const key of segments) {
    if (!isObjectRecord(cursor)) return undefined;
    cursor = cursor[key];
  }
  return cursor;
}

/**
 * Upgrade with no merge snapshot (public issue #2439, @hjbrandt). On an install that predates the
 * system+user layer, settings.user.json is empty and settings.json is the principal's own file, so
 * the first merge replaced it with settings.system.json and dropped their values (cleanupPeriodDays,
 * model, their own deny rules). This plans the overlay that keeps them: every leaf of the live file
 * that differs from the system layer. Arrays seed add-only, as an append annotation of the elements
 * the system half lacks, so no settings.system.json element is dropped and new deny rules still
 * arrive. Keys only the system layer has are left to it, and installer-owned keys stay in
 * settings.json, where the merge carries them. Returns null when the overlay is not empty or the live
 * file adds nothing. Only the no-snapshot branch calls it, so an install with a snapshot never seeds.
 */
export function planPreLayerSeed(system: any, user: any, actual: any, home = os.homedir()): { seed: Record<string, any>; entries: { segments: string[]; value: any; append: boolean }[] } | null {
  if (!isObjectRecord(user) || Object.keys(user).length > 0 || !isObjectRecord(actual)) return null;
  const base = mergeSettings(system, {});
  expandEnvHomeReferences(base, home);
  const seed: Record<string, any> = {};
  const entries: { segments: string[]; value: any; append: boolean }[] = [];
  for (const d of splitCarriedDrift(collectDrift(base, actual), system, user).backport) {
    if (d.kind === "changed") {
      deepSet(seed, d.segments, d.value);
      entries.push({ segments: d.segments, value: d.value, append: false });
    } else if (d.kind === "array") {
      const values = classifyArrayDrift(d.before, d.after).added;
      if (values.length === 0) continue;
      deepSet(seed, d.segments, { __merge: "append", values });
      entries.push({ segments: d.segments, value: values, append: true });
    }
  }
  return entries.length > 0 ? { seed, entries } : null;
}

/** Seeds an empty settings.user.json from a pre-layer settings.json, after a backup. public issue #2439, @hjbrandt */
function seedPreLayerOverlay(system: any, plan: NonNullable<ReturnType<typeof planPreLayerSeed>>, actual: any, dryRun: boolean): number {
  console.log(`no merge snapshot and an empty ${USER_PATH}: settings.json predates the settings layer, so its own values seed the overlay before the first merge`);
  for (const e of plan.entries) {
    console.log(`seed ${formatPath(e.segments)} ${e.append ? `+= ${e.value.length} value(s) (append annotation)` : `= ${displayValue(e.segments, e.value)}`}`);
  }
  if (dryRun) {
    console.log(`dry run: ${plan.entries.length} seed(s) NOT written`);
    return 0;
  }
  const merged = mergeSettingsPreserving(system, plan.seed, actual);
  const lost = plan.entries.filter((e) => {
    const got = getAtPath(merged, e.segments);
    return e.append ? !(Array.isArray(got) && e.value.every((v: any) => got.some((g: any) => deepEqual(g, v)))) : !deepEqual(got, e.value);
  });
  if (lost.length > 0) {
    console.error(`❌ seed verification failed, nothing written: ${lost.map((e) => formatPath(e.segments)).join(", ")}`);
    return 1;
  }
  for (const name of ["allow", "ask", "deny"]) {
    const rules = system?.permissions?.[name];
    if (!Array.isArray(rules)) continue;
    const kept = merged?.permissions?.[name];
    invariant(Array.isArray(kept) && rules.every((r: any) => kept.some((k: any) => deepEqual(k, r))), `seeding settings.user.json would drop a settings.system.json permissions.${name} rule`);
  }
  const backup = path.join(path.dirname(USER_PATH), `settings.json.pre-layer-${new Date().toISOString().replace(/[:.]/g, "-")}.bak`);
  copyFileSync(GENERATED_PATH, backup, constants.COPYFILE_EXCL);
  atomicWriteText(USER_PATH, `${JSON.stringify(plan.seed, null, 2)}\n`);
  console.log(`backed up settings.json to ${backup}; wrote ${plan.entries.length} seed(s) to ${USER_PATH}`);
  return 0;
}

async function run(dryRun: boolean): Promise<number> {
  const system = await parseJsonFileOrThrow(SYSTEM_PATH);
  const user = await parseJsonFileOrThrow(USER_PATH);
  const actual = await parseJsonFileOrThrow(GENERATED_PATH);

  // Three-way base: the last merge output. Without it we cannot distinguish
  // "user edited settings.json" from "sources changed since the last merge",
  // so we skip rather than risk backporting stale generated values. The one
  // exception is a pre-layer settings.json with an empty overlay (#2439).
  if (!existsSync(MERGE_SNAPSHOT_PATH)) {
    const plan = planPreLayerSeed(system, user, actual);
    if (plan) return seedPreLayerOverlay(system, plan, actual, dryRun);
    console.log(
      `no merge snapshot at ${MERGE_SNAPSHOT_PATH} — skipping backport (next MergeSettings run writes it)`,
    );
    return 0;
  }
  const snapshot = await parseJsonFileOrThrow(MERGE_SNAPSHOT_PATH);

  const { backport: drift, kept } = splitCarriedDrift(collectDrift(snapshot, actual), system, user);
  for (const d of kept) {
    console.log(`keep ${formatPath(d.segments)} in settings.json (installer-owned; the merge carries it forward)`);
  }
  if (kept.some((d) => d.segments[0] === "hooks") && isObjectRecord(user) && isObjectRecord(user.hooks)) {
    console.log("note: a hook that settings.user.json itself supplies comes back on the next merge; remove it there too");
  }

  if (drift.length === 0) {
    console.log(
      kept.length > 0
        ? "only installer-owned drift, which settings.json keeps — nothing to backport"
        : "settings.json matches the last merge snapshot — nothing to backport",
    );
    return 0;
  }

  const changes = drift.filter((d): d is Extract<Drift, { kind: "changed" }> => d.kind === "changed");
  const arrays = drift.filter((d): d is Extract<Drift, { kind: "array" }> => d.kind === "array");
  const deletions = drift.filter((d): d is Extract<Drift, { kind: "deleted" }> => d.kind === "deleted");

  // An append annotation merges as system ++ values, so it can only reproduce
  // `after` when the array drops nothing AND the system half is still `after`'s
  // head. Everything else keeps the whole-array replacement.
  // public issue #1722, @xmasyx
  const arrayPlans = arrays.map((d) => planArrayBackport(system, d));

  for (const d of changes) {
    console.log(`backport ${formatPath(d.segments)} = ${displayValue(d.segments, d.value)}`);
  }
  for (const p of arrayPlans) {
    if (p.appendable) {
      console.log(`backport ${formatPath(p.segments)} += ${p.added.length} value(s) (append annotation)`);
      continue;
    }
    console.log(`backport ${formatPath(p.segments)} = whole array (${p.after.length} value(s))`);
    // Every pin warns, reorder-only pins included. public issue #2162, @MatiasBarboza
    console.error(arrayPinWarning(p));
  }
  for (const d of deletions) {
    console.log(`backport DELETE ${formatPath(d.segments)}`);
  }

  // A whole-array pin over an append annotation would erase the annotation: the overlay stops receiving system additions
  // and, for permissions.deny, the dropped rules are gone for good. A restored settings.json without its snapshot looks
  // exactly like that, so refuse, write nothing, and exit non-zero; MergeSettings then refuses to overwrite (#3245).
  const pinsOverAppend = arrayPlans.filter((p) => !p.appendable && isAppendAnnotation(getAtPath(user, p.segments)));
  if (pinsOverAppend.length > 0) {
    for (const p of pinsOverAppend) console.error(appendPinRefusal(p));
    console.error(`❌ ${USER_PATH} left unchanged.`);
    return 1;
  }

  if (dryRun) {
    console.log(`dry run: ${changes.length + arrayPlans.length + deletions.length} change(s) NOT written`);
    return 0;
  }

  // Built on an in-memory copy; settings.user.json is written only after verification passes, so a
  // failed run leaves the overlay as it was (public issue #2820, @Luo0oo).
  const next = structuredClone(user);
  for (const d of changes) {
    deepSet(next, d.segments, d.value);
  }
  for (const p of arrayPlans) {
    deepSet(next, p.segments, p.appendable ? { __merge: "append", values: p.appended } : p.after);
  }

  // A deletion is expressed by removing the overlay entry. Remember what was
  // removed so an un-backportable deletion (settings.system.json still supplies
  // the key) can be put back rather than silently dropping a distinct overlay value.
  const removed = deletions
    .map((d) => ({ segments: d.segments, previous: getAtPath(next, d.segments) }))
    .filter((r) => deepDelete(next, r.segments));

  // Verify per backported path: each value must survive the merge (overlay
  // wins conflicts), and each deleted path must stay absent. A global
  // merge-vs-actual compare is wrong under the three-way base — un-merged
  // SOURCE edits legitimately differ from the live file and are resolved by the
  // MergeSettings run that follows.
  // An array backported as an append annotation is verified against its EFFECTIVE
  // merged array, never against the annotation object it was written as.
  // Verified with the merge MergeSettings --output runs (installer-owned keys carried from the live
  // file), so a hook array is never compared against a merge that lacks the installed base.
  // public issue #2561, @bvdnu
  let verified = mergeSettingsPreserving(system, next, actual);

  // Deletions the system half still supplies: restore any overlay entry and warn. Not a failure:
  // the merge that follows restores the system value (public issue #2736, @MosheSeldin).
  const systemSupplied = deletions.filter(
    (d) => getAtPath(verified, d.segments) !== undefined && getAtPath(system, d.segments) !== undefined,
  );
  const restored = removed.filter((r) => systemSupplied.some((d) => deepEqual(d.segments, r.segments)));
  for (const r of restored) {
    if (r.previous !== undefined) deepSet(next, r.segments, r.previous);
  }
  if (restored.length > 0) verified = mergeSettingsPreserving(system, next, actual);
  for (const d of systemSupplied) {
    console.error(
      `⚠️  ${formatPath(d.segments)} was DELETED in settings.json but settings.system.json still supplies it, ` +
        `so the merge restores it. To drop it on purpose, set it to { "__merge": "remove" } in settings.user.json.`,
    );
  }

  const expectations = [
    ...changes.map((d) => ({ segments: d.segments, value: d.value })),
    ...arrayPlans.map((p) => ({ segments: p.segments, value: p.after })),
  ];
  const remaining = expectations.filter((e) => !survives(e.segments, getAtPath(verified, e.segments), e.value));
  // A deletion fails only while the merge still has the key and no system value explains it (#2820).
  const stuck = deletions.filter(
    (d) => getAtPath(verified, d.segments) !== undefined && getAtPath(system, d.segments) === undefined,
  );

  if (remaining.length + stuck.length > 0) {
    console.error(
      `❌ verification failed — ${remaining.length + stuck.length} backported change(s) did not survive the merge; ${USER_PATH} left unchanged:`,
    );
    for (const d of [...remaining, ...stuck]) {
      console.error(`   ${formatPath(d.segments)}`);
    }
    return 1;
  }

  // Atomic: settings.user.json is a merge SOURCE — truncating it takes out the
  // next MergeSettings run too, not just this one. public PR #1643, @elhoim
  atomicWriteText(USER_PATH, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`wrote ${changes.length + arrayPlans.length + removed.length - restored.length} change(s) to ${USER_PATH}`);
  console.log("verified: every backported change survives merge(system, user)");
  return 0;
}

if (import.meta.main) {
  // Only --dry-run is known; anything else (a typo of it included) is refused before any write (#2820).
  const unknown = Bun.argv.slice(2).filter((a) => a !== "--dry-run");
  if (unknown.length > 0) {
    console.error(`SettingsBackport: unknown argument(s) ${unknown.join(" ")}\nUsage: bun SettingsBackport.ts [--dry-run]`);
    process.exit(2);
  }
  const dryRun = Bun.argv.includes("--dry-run");
  // Fresh-install guard (audit 20260702 F-001): the system+user settings layer only
  // exists once established. A fresh skill-only install has no root settings.system.json
  // (it is placed AS settings.json) and no settings.user.json yet — nothing to backport.
  // No-op cleanly instead of throwing on the missing input.
  if (!existsSync(SYSTEM_PATH) || !existsSync(USER_PATH)) {
    console.log("settings-layer not present (no settings.system.json / settings.user.json) — nothing to backport");
    process.exit(0);
  }
  try {
    process.exit(await run(dryRun));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
