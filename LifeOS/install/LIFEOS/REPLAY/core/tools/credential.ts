#!/usr/bin/env bun
/**
 * Replay core — app tokens (ISA ISC-318.2). One tool mints the token an ecosystem app writes to the core with.
 *
 *   bun LIFEOS/REPLAY/core/tools/credential.ts mint --name app:<name> --worker <worker> [--secret REPLAY_TOKEN] [--rotate]
 *   bun LIFEOS/REPLAY/core/tools/credential.ts list
 *
 * mint makes a random token, puts it straight into the app Worker's secret through Airlock (stdin, never argv),
 * then records only its sha256 with the one scope `write:app:<name>` in the control database. The token is
 * never printed, written to a file, or put in .env. --rotate revokes the name's earlier credentials once the new
 * one is recorded; without it a name that already holds a live credential is refused. Revocation is a timestamp,
 * so who held what stays on record. list prints names, scopes and dates, never a hash.
 *
 * Order matters: the secret goes on the Worker first, so a recorded credential always has a holder. A failure
 * after the secret put leaves an unrecorded token that the core refuses, which a rerun replaces.
 *
 * @version 0.0.1.0
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { invariant } from "../../../TOOLS/Invariant";
import { lifeosPath } from "../../../TOOLS/Paths";
import { sha256Hex, toHex } from "../lib/canonical";
import { cfD1 } from "./backfill-subject";

const AIRLOCK = join(import.meta.dir, "../../../TOOLS/Airlock.ts");
export const APP_NAME = /^app:[a-z0-9][a-z0-9-]{1,62}$/;
const WORKER = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SECRET = /^[A-Z][A-Z0-9_]{0,63}$/;

/** The one scope an app token carries. */
export function appScopes(name: string): string[] {
  invariant(APP_NAME.test(name), `an app credential is named app:<name> (got ${name})`);
  return [`write:${name}`];
}

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const cmd = process.argv[2];
  const settings = JSON.parse(readFileSync(process.env.STATVS_CORE_WORKER_CONFIG || lifeosPath("USER", "STATVS", "core-worker.json"), "utf8")) as { control?: { id?: unknown } };
  const controlId = String(settings.control?.id ?? "");
  invariant(/^[0-9a-f-]{36}$/i.test(controlId), "core-worker.json names no control database id");
  const control = cfD1(controlId, AIRLOCK);
  if (cmd === "list") {
    const rows = (await control.prepare("SELECT name, scopes, created_at, revoked_at FROM credentials ORDER BY created_at").all<Record<string, string>>()).results;
    for (const r of rows) console.log(`${r.name}\t${r.scopes}\t${r.created_at}\t${r.revoked_at ?? "live"}`);
    return 0;
  }
  if (cmd !== "mint") { console.error("usage: credential.ts mint --name app:<name> --worker <worker> [--secret REPLAY_TOKEN] [--rotate] | list"); return 2; }
  const name = arg("--name") ?? "";
  const worker = arg("--worker") ?? "";
  const secret = arg("--secret") ?? "REPLAY_TOKEN";
  const scopes = appScopes(name);
  invariant(WORKER.test(worker), `--worker must be a Worker name (got ${worker})`);
  invariant(SECRET.test(secret), `--secret must be a binding name (got ${secret})`);
  const live = (await control.prepare("SELECT COUNT(*) AS n FROM credentials WHERE name = ?1 AND revoked_at IS NULL").bind(name).all<{ n: number }>()).results[0]?.n ?? 0;
  if (live > 0 && !process.argv.includes("--rotate")) { console.error(`${name} already holds ${live} live credential(s); pass --rotate to replace them`); return 1; }

  const token = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const put = spawnSync("bun", [AIRLOCK, "secret", "put", secret, "--name", worker], { input: token, encoding: "utf8" });
  if (put.status !== 0) { console.error(`secret put on ${worker} failed (exit ${put.status}); nothing recorded`); return 1; }
  const sha = await sha256Hex(token);
  const now = new Date().toISOString();
  await control.prepare("INSERT INTO credentials (token_sha256, name, scopes, created_at) VALUES (?1, ?2, ?3, ?4)").bind(sha, name, JSON.stringify(scopes), now).run();
  if (live > 0) await control.prepare("UPDATE credentials SET revoked_at = ?1 WHERE name = ?2 AND revoked_at IS NULL AND token_sha256 != ?3").bind(now, name, sha).run();
  console.log(JSON.stringify({ ok: true, name, scopes, worker, secret, created_at: now, revoked: live }));
  return 0;
}

if (import.meta.main) process.exit(await main());
