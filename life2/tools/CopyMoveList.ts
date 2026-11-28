#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  applyMoveCopy,
  DEFAULT_MOVE_LIST_NAME,
  emptyMoveList,
  loadJson,
  MOVE_LIST_DIR,
  parseMoveList,
  planMoveCopy,
} from "../lib/migrate.ts";
import { parseRules } from "../lib/zones.ts";

/**
 * CopyMoveList --src <vault> --user <USER root> --prefix <dir> [--list <json>] [--zones <zones.json>]
 *              [--apply] [--json]
 * Dry run by default; prints the plan as JSON. --apply copies create-only MOVE entries and writes
 * provenance. Exit 0 ok, 1 refused (hash mismatch, zone, symlink, conflict), 2 usage or input error.
 * Without --list the allow-list is <user>/CUSTOMIZATIONS/LIFE2/vault-move-list.json; if that file is
 * absent the list is empty and nothing is copied.
 */
function main(argv: string[]): number {
  const opt: Record<string, string> = {};
  let apply = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") continue;
    if (a === "--apply") apply = true;
    else if (a.startsWith("--") && i + 1 < argv.length) opt[a.slice(2)] = argv[++i];
    else {
      console.error(`unexpected argument: ${a}`);
      return 2;
    }
  }
  for (const k of ["src", "user", "prefix"])
    if (!opt[k]) {
      console.error("usage: CopyMoveList --src <dir> --user <dir> --prefix <dir> [--list f] [--zones f] [--apply] [--json]");
      return 2;
    }
  try {
    const defaultList = join(opt.user, MOVE_LIST_DIR, DEFAULT_MOVE_LIST_NAME);
    const listPath = opt.list ?? defaultList;
    const list = !opt.list && !existsSync(defaultList) ? emptyMoveList() : parseMoveList(loadJson(listPath));
    const o = { src: opt.src, user: opt.user, prefix: opt.prefix, list, zones: opt.zones ? parseRules(loadJson(opt.zones)) : undefined };
    if (apply) {
      const p = planMoveCopy(o);
      if (!p.ok || !o.zones) {
        console.log(JSON.stringify(p, null, 2));
        if (!o.zones) console.error("--apply requires --zones");
        return o.zones ? 1 : 2;
      }
      console.log(JSON.stringify(applyMoveCopy(o), null, 2));
      return 0;
    }
    const p = planMoveCopy(o);
    console.log(JSON.stringify(p, null, 2));
    return p.ok ? 0 : 1;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
}

process.exit(main(process.argv.slice(2)));
