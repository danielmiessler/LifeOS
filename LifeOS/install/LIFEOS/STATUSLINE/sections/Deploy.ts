import { join } from "node:path";
import { BOLD, C, RESET, T } from "../Ansi";
import { icon } from "../Glyphs";
import type { State } from "../State";
import { cellWidth, ellipsize, fit } from "../Width";
import { etaSeconds, inFlightDeploys, type InFlightDeploy } from "../../TOOLS/lib/DeployInFlight";

/** Fixed RGB amber signal colour from Ansi.ts (listed in Theme.test.ts SIGNAL). */
export const DEPLOY_WARN_COLOR = C.fixAge;
/** Overdue threshold when a worker has fewer than three clean deploys for an ETA. */
export const NO_ETA_WARN_SECONDS = 600;

export interface DeployDeps {
  deploys?: readonly InFlightDeploy[];
  rows?: unknown[];
  eta?: (worker: string) => number | null;
  ledgerPath?: string;
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const clean = (s: string): string => s.replace(ANSI, "").replace(/[\r\n\t]+/g, " ").trim();
const capitalize = (s: string): string => (s ? s[0]!.toUpperCase() + s.slice(1) : "");

/** Elapsed seconds since `startedAt`, clamped at zero. */
export function elapsedSeconds(startedAt: string, nowMs: number): number {
  const startedMs = Date.parse(startedAt);
  if (!Number.isFinite(startedMs)) return 0;
  return Math.max(0, (nowMs - startedMs) / 1000);
}

/** True once elapsed passes twice the ETA, or ten minutes when there is no ETA (Airlock ISA ISC-75). */
export function isOverdue(elapsedSec: number, etaSec: number | null): boolean {
  const threshold = etaSec !== null && Number.isFinite(etaSec) && etaSec > 0 ? etaSec * 2 : NO_ETA_WARN_SECONDS;
  return elapsedSec > threshold;
}

/** Compact duration: "45s", "2m15s", "3m", "1h05m", "1h". */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  if (s < 60) return `${s}s`;
  if (s < 3600) {
    const m = Math.floor(s / 60), rem = s % 60;
    return rem > 0 ? `${m}m${String(rem).padStart(2, "0")}s` : `${m}m`;
  }
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return m > 0 ? `${h}h${String(m).padStart(2, "0")}m` : `${h}h`;
}

/** Render one in-flight deploy row, narrowed via fit() to stay within `state.geometry.content` cells. */
export function renderDeployRow(deploy: InFlightDeploy, state: State, etaSec: number | null): string {
  const { content: width, density } = state.geometry;
  const elapsedSec = elapsedSeconds(deploy.startedAt, state.nowMs);
  const validEta = etaSec !== null && Number.isFinite(etaSec) && etaSec > 0 ? etaSec : null;
  const warn = isOverdue(elapsedSec, validEta);

  const worker = clean(deploy.worker) || "Worker";
  const phase = capitalize(clean(deploy.phase)) || "Deploying";
  const elapsedStr = formatDuration(elapsedSec);
  const etaStr = validEta !== null ? formatDuration(Math.round(validEta)) : "";

  const glyph = icon(warn ? "caution" : "rocket");
  const tagColor = warn ? DEPLOY_WARN_COLOR : C.slate400;
  const workerColor = warn ? DEPLOY_WARN_COLOR : C.region;
  const phaseColor = warn ? DEPLOY_WARN_COLOR : T.text;
  const elapsedColor = warn ? DEPLOY_WARN_COLOR : T.text;
  const etaColor = warn ? DEPLOY_WARN_COLOR : C.slate400;
  const sepColor = warn ? DEPLOY_WARN_COLOR : C.slate600;

  const sep = ` ${sepColor}│${RESET} `;
  const tag = `${glyph}${tagColor}${density === 3 ? "DEPLOY:" : "DEPLOY"}${RESET} `;
  const wTok = (text: string): string => `${BOLD}${workerColor}${text}${RESET}`;
  const pTok = (text: string): string => `${phaseColor}${text}${RESET}`;
  const eTok = `${elapsedColor}${elapsedStr}${RESET}`;
  const etaFull = etaStr ? `${etaColor}ETA ${etaStr}${RESET}` : "";
  const etaShort = etaStr ? `${etaColor}~${etaStr}${RESET}` : "";

  const candidates: string[] = [
    `${tag}${wTok(worker)}${sep}${pTok(phase)}${sep}${eTok}${etaFull ? `${sep}${etaFull}` : ""}`,
    `${tag}${wTok(worker)}${sep}${pTok(phase)} ${eTok}${etaShort ? ` ${etaShort}` : ""}`,
    `${glyph}${wTok(worker)}${sep}${pTok(phase)} ${eTok}${etaFull ? ` ${etaFull}` : ""}`,
    `${glyph}${wTok(worker)} ${pTok(phase)} ${eTok}${etaShort ? ` ${etaShort}` : ""}`,
  ];

  const glyphW = cellWidth(glyph), workerW = cellWidth(worker), elapsedW = cellWidth(elapsedStr);
  if (etaShort) {
    const room = width - glyphW - workerW - 1 - 1 - elapsedW - 1 - cellWidth(`~${etaStr}`);
    if (room >= 6) candidates.push(`${glyph}${wTok(worker)} ${pTok(ellipsize(phase, room))} ${eTok} ${etaShort}`);
  }
  const roomNoEta = width - glyphW - workerW - 1 - 1 - elapsedW;
  if (roomNoEta >= 6) candidates.push(`${glyph}${wTok(worker)} ${pTok(ellipsize(phase, roomNoEta))} ${eTok}`);

  candidates.push(`${glyph}${wTok(worker)} ${eTok}`);
  const workerRoom = width - glyphW - 1 - elapsedW;
  if (workerRoom >= 3) candidates.push(`${glyph}${wTok(ellipsize(worker, workerRoom))} ${eTok}`);
  candidates.push(`${workerColor}${ellipsize(`${worker} ${elapsedStr}`, width)}${RESET}`);

  return fit(width, ...candidates);
}

/**
 * One row per in-flight Airlock deploy on this Mac: worker, current phase in plain words, elapsed time,
 * and an ETA when at least three clean deploys exist in MEMORY/STATE/deploys.jsonl (Airlock ISA F3, ISC-74/75).
 * Absent when no deploy is in flight. Reads files only; starts no process and makes no fetch.
 */
export function renderDeploy(state: State, deps?: DeployDeps): string {
  const deploys = deps?.deploys ?? inFlightDeploys(new Date(state.nowMs), deps?.rows);
  if (deploys.length === 0) return "";
  const ledgerPath = deps?.ledgerPath ?? join(state.root, "MEMORY", "STATE", "deploys.jsonl");
  const etaFor = deps?.eta ?? ((worker: string) => etaSeconds(worker, ledgerPath));
  return deploys.map((deploy) => renderDeployRow(deploy, state, etaFor(deploy.worker))).join("\n") + "\n";
}
