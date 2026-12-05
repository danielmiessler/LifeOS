#!/usr/bin/env bun
import { parseMoveList, parseValidators, loadJson, verifyMigration } from "../lib/migrate.ts";
import { parseRules } from "../lib/zones.ts";

/**
 * VerifyMigration --src <dir> --dest <user root> --prefix <dir> --zones <zones.json> --move-list <json>
 *                 [--validators <validators.json>] [--json]
 * Compares only the MOVE entries of the approved list (by sha256); --dest is the USER root. Both --zones and
 * --move-list are required: nothing is read without them.
 * Writes nothing itself, but runs the validator commands you give it in both trees; those commands may write.
 * Prints the report as JSON; exits 0 only when it passes.
 */
function main(argv: string[]): number {
  const opt: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") continue;
    if (a.startsWith("--") && i + 1 < argv.length) opt[a.slice(2)] = argv[++i];
    else {
      console.error(`unexpected argument: ${a}`);
      return 2;
    }
  }
  for (const k of ["src", "dest", "prefix", "move-list"])
    if (!opt[k]) {
      console.error("usage: VerifyMigration --src <dir> --dest <dir> --prefix <dir> --move-list <f> --zones <f> [--validators f] [--json]");
      return 2;
    }
  try {
    const report = verifyMigration({
      src: opt.src,
      dest: opt.dest,
      prefix: opt.prefix,
      zones: opt.zones ? parseRules(loadJson(opt.zones)) : undefined, // verifyMigration refuses to read without it
      validators: opt.validators ? parseValidators(loadJson(opt.validators)) : undefined,
      moveList: parseMoveList(loadJson(opt["move-list"])),
    });
    console.log(JSON.stringify(report, null, 2));
    return report.pass ? 0 : 1;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
}

process.exit(main(process.argv.slice(2)));
