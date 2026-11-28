#!/usr/bin/env bun
import { parseMoveList, parseValidators, loadJson, verifyMigration } from "../lib/migrate.ts";
import { parseRules } from "../lib/zones.ts";

/**
 * VerifyMigration --src <clone> --dest <repo> --prefix <dir> [--zones <zones.json>]
 *                 [--validators <validators.json>] [--move-list <json>] [--json]
 * With --move-list only the MOVE entries are compared (by sha256); --dest is then the USER root.
 * Read-only. Prints the report as JSON; exits 0 only when it passes.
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
  for (const k of ["src", "dest", "prefix"])
    if (!opt[k]) {
      console.error("usage: VerifyMigration --src <dir> --dest <dir> --prefix <dir> [--zones f] [--validators f] [--move-list f] [--json]");
      return 2;
    }
  try {
    const report = verifyMigration({
      src: opt.src,
      dest: opt.dest,
      prefix: opt.prefix,
      zones: opt.zones ? parseRules(loadJson(opt.zones)) : undefined,
      validators: opt.validators ? parseValidators(loadJson(opt.validators)) : undefined,
      moveList: opt["move-list"] ? parseMoveList(loadJson(opt["move-list"])) : undefined,
    });
    console.log(JSON.stringify(report, null, 2));
    return report.pass ? 0 : 1;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
}

process.exit(main(process.argv.slice(2)));
