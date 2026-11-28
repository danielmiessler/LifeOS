#!/usr/bin/env bun
// Copy a vault git tree into a USER tree by a map file. Dry run unless --apply.
// usage: MigrateVault.ts --vault <dir> --map <file> --user <dir> [--apply] [--manifest <file>] [--date YYYY-MM-DD]
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, relative, isAbsolute } from "node:path";
import { planWrite } from "../lib/render.ts";
import type { WriteAction } from "../lib/render.ts";
import { bodyOf, hasProvenanceConflict, planMigration, sha256Bytes, toCsv, verifyWritten, withProvenance, type MoveRow, type VaultMap } from "../lib/migrate.ts";
import { sha256 } from "../lib/render.ts";

const fail = (msg: string, code = 1): never => {
  console.error(msg);
  process.exit(code);
};

const argv = process.argv.slice(2);
const val = (f: string) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : undefined;
};
const apply = argv.includes("--apply");
const vaultArg = val("--vault"), mapArg = val("--map"), userArg = val("--user"), manifestArg = val("--manifest");
const date = val("--date") ?? new Date().toISOString().slice(0, 10);
if (!vaultArg || !mapArg || !userArg) {
  fail("usage: MigrateVault.ts --vault <dir> --map <file> --user <dir> [--apply] [--manifest <file>] [--date YYYY-MM-DD]", 2);
}
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(`--date must be YYYY-MM-DD, got ${date}`, 2);
const vault = resolve(vaultArg!), user = resolve(userArg!);

let map: VaultMap;
try {
  map = JSON.parse(readFileSync(resolve(mapArg!), "utf8"));
} catch (e) {
  fail(`cannot read map ${mapArg}: ${(e as Error).message}`, 2);
}
const ok =
  map!.schema === 1 &&
  typeof map!.source_commit === "string" &&
  typeof map!.source_label === "string" &&
  typeof map!.archive_rest_to === "string" &&
  Array.isArray(map!.exclude) && map!.exclude.every((e) => typeof e === "string") &&
  Array.isArray(map!.rules) && map!.rules.every((r) => r && typeof r.from === "string" && typeof r.to === "string" && (r.mode === "verbatim" || r.mode === "provenance"));
if (!ok) fail("map is malformed (need schema 1, source_commit, source_label, rules[], exclude[], archive_rest_to)", 2);

const git = (...a: string[]) => Bun.spawnSync(["git", "-C", vault, ...a], { env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
const head = git("rev-parse", "HEAD");
if (head.exitCode !== 0) fail(`not a git repository: ${vault}`);
const headSha = head.stdout.toString().trim();
if (headSha !== map.source_commit) fail(`refusing: vault HEAD is ${headSha} but the map expects source_commit ${map.source_commit}`);
const dirty = git("status", "--porcelain", "--untracked-files=no").stdout.toString().trim();
if (dirty) fail(`refusing: vault has uncommitted changes to tracked files, so the working tree is not commit ${headSha}:\n${dirty}`);

const ls = git("ls-files", "-z");
if (ls.exitCode !== 0) fail(ls.stderr.toString());
const files = ls.stdout.toString().split("\0").filter(Boolean).sort();

// Symlinks and submodules cannot be copied faithfully. Refuse rather than drop or follow them.
const odd = files.filter((f) => {
  try {
    return !lstatSync(join(vault, f)).isFile();
  } catch {
    return true;
  }
});
if (odd.length) fail(`refusing: not regular files (symlink, submodule or missing):\n${odd.join("\n")}`);

let rows: MoveRow[];
try {
  rows = planMigration(files, map);
} catch (e) {
  fail(`plan failed: ${(e as Error).message}`);
}
rows = rows!;

const inUser = (d: string) => {
  const rel = relative(user, resolve(user, d));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};
const conflicts: string[] = [];
const planned = new Map<string, Buffer>(); // dest -> bytes to write

for (const row of rows) {
  if (row.action === "excluded") continue;
  if (!inUser(row.dest)) fail(`refusing: ${row.dest} would land outside --user`);
  const src = readFileSync(join(vault, row.src));
  row.sha256_src = sha256Bytes(src);

  let out: Buffer = src;
  if (row.mode === "provenance") {
    const text = src.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(src)) {
      row.mode = "verbatim"; // not valid UTF-8: copy bytes untouched rather than risk altering them
    } else if (hasProvenanceConflict(text, row.src, headSha, map.source_label, date)) {
      row.mode = "verbatim"; // existing source_paths cannot be extended safely; copy untouched
      conflicts.push(row.src);
    } else {
      const destPath = join(user, row.dest);
      let useDate = date;
      if (existsSync(destPath)) {
        // Reuse the recorded date so a re-run on a later day is a no-op, not a skip-edited.
        const m = /^migrated:[ \t]*(\d{4}-\d{2}-\d{2})[ \t]*\r?$/m.exec(readFileSync(destPath, "utf8"));
        if (m) useDate = m[1];
      }
      const next = withProvenance(text, row.src, headSha, map.source_label, useDate);
      if (bodyOf(next) !== bodyOf(text)) fail(`internal error: provenance changed the body of ${row.src}`);
      out = Buffer.from(next, "utf8");
      row.sha256_dest_body = sha256(bodyOf(next));
    }
  }
  if (row.mode !== "provenance") row.sha256_dest_body = row.sha256_src;

  const destPath = join(user, row.dest);
  let action: WriteAction;
  if (!existsSync(destPath)) action = "create";
  else if (!lstatSync(destPath).isFile()) action = "skip-edited";
  else {
    // latin1 maps bytes 1:1 to chars, so string equality inside planWrite is byte equality.
    const verdict = planWrite(readFileSync(destPath).toString("latin1"), out.toString("latin1"), null);
    action = verdict === "update" ? "skip-edited" : verdict; // never overwrite a different file
  }
  row.action = action;
  if (action === "create") planned.set(row.dest, out);
}

if (apply) {
  for (const [dest, bytes] of planned) {
    const p = join(user, dest);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, bytes);
  }
}

const counts: { rule: Record<string, number>; action: Record<string, number> } = { rule: {}, action: {} };
for (const r of rows) {
  counts.rule[String(r.rule)] = (counts.rule[String(r.rule)] ?? 0) + 1;
  counts.action[r.action] = (counts.action[r.action] ?? 0) + 1;
}

let bad: string[] = [];
if (apply) {
  if (manifestArg) {
    mkdirSync(dirname(resolve(manifestArg)), { recursive: true });
    writeFileSync(resolve(manifestArg), toCsv(rows));
  }
  bad = verifyWritten(user, rows);
}
console.log(JSON.stringify({ dry_run: !apply, counts, rows: rows.length, ...(conflicts.length ? { "provenance-conflict": conflicts } : {}), ...(bad.length ? { mismatches: bad } : {}) }, null, 2));
if (bad.length) fail(`sha256 check failed after apply for:\n${bad.join("\n")}`);
