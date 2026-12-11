#!/usr/bin/env bun
/**
 * Probe — prove the Claude leg works on this machine through the SAME runner a
 * mission uses: deny scan, caps, watcher, verifier, record. Captures the child's
 * JSONL event stream.
 *
 * Default task: type a line into TextEdit and save it to ~/Downloads/cu-probe.txt.
 * Verifier: the file exists.
 *
 * @version 1.0.0.0
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { existsSync, unlinkSync } from "node:fs";
import { loadConfig, realProviders, supervise, writeRecord, EXIT, DEFAULT_CONFIG_PATH, FRAME_CONSENT_NEEDED, type RunRequest } from "./Run";

const HOME = homedir();
const args = process.argv.slice(2);
const get = (k: string, d: string) => { const i = args.indexOf(`--${k}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const app = get("app", "TextEdit");
const defaultOut = join(HOME, "Downloads", "cu-probe.txt");
const outFile = get("out", defaultOut);
const outDir = outFile.slice(0, outFile.lastIndexOf("/"));
const outName = outFile.slice(outFile.lastIndexOf("/") + 1);
const eventLog = get("events", join(HOME, "Downloads", "cu-probe.jsonl"));
const task = get(
  "task",
  `In ${app} (already running with a window open): create a new document with Cmd+N. Type exactly: hello from computeruse\nMake it plain text with Cmd+Shift+T, confirming OK if asked. Save with Cmd+S. In the Save dialog, make sure the folder is ${outDir} (Cmd+Shift+G to change it), then set the file name to ${outName} and save. If asked, choose plain text / replace. The end condition is that the Save dialog has closed and the window title reads ${outName}. Then stop.`,
);

const dryRun = args.includes("--dry-run");
const cfg = loadConfig(get("config", DEFAULT_CONFIG_PATH));
if (!cfg.missing && cfg.allowFullFrames !== true) {
  console.log(FRAME_CONSENT_NEEDED);
  process.exit(EXIT.OK);
}
// The verifier needs a file the run itself creates, so a stale one must go. Only the probe's own default
// output may be removed, and never on a dry run; an existing --out file is someone's file, so refuse.
if (existsSync(outFile)) {
  if (outFile !== defaultOut) {
    console.error(`refused: --out ${outFile} already exists; pick a path that does not exist.`);
    process.exit(2);
  }
  if (!dryRun) unlinkSync(outFile);
}

const req: RunRequest = {
  task,
  allowlist: [app, "Finder"],
  verifier: { kind: "cli", command: `test -f '${outFile.replaceAll("'", "'\\''")}'` },
  eventLog,
  stepCap: Number(get("step-cap", "40")),
  wallClockSeconds: Number(get("wall-clock", "240")),
  dryRun,
  claudeModel: get("model", "") || undefined,
};

const r = await supervise(req, cfg, realProviders);
if (r.record && !req.dryRun) console.error(`record: ${writeRecord(r.record)}`);
console.log(r.message);
if (r.record) console.log(`steps=${r.record.steps} verdict=${r.record.verdict} events=${eventLog}`);
process.exit(r.exitCode === EXIT.OK ? 0 : r.exitCode);
