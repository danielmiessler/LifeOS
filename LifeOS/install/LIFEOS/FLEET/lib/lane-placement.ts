import { WORKERS } from "../../TOOLS/lib/WorkerLanes";
import { CROSS_VENDOR } from "../../TOOLS/models";
import { vendorOf } from "../jobs/codex-vendor";
import type { WorkerRunner } from "./placement";

export type LanePlacement = { runner?: WorkerRunner; keyed?: boolean };

function workerFor(lane?: string) {
  if (!lane) return undefined;
  if (Object.hasOwn(WORKERS, lane)) return WORKERS[lane];
  const needle = lane.trim().toLowerCase().replace(/\[[^\]]*\]$/, "");
  if (!needle) return undefined;
  const direct = Object.values(WORKERS).find(worker =>
    worker.lane.toLowerCase() === needle || worker.name.toLowerCase() === needle);
  if (direct) return direct;
  const modelPin = (worker: (typeof WORKERS)[string], key: string) => {
    const pin = CROSS_VENDOR[worker.lane] ?? CROSS_VENDOR[key];
    return typeof pin === "string" ? pin.toLowerCase() : undefined;
  };
  const key = Object.keys(CROSS_VENDOR).find(name => name !== "local" && name.toLowerCase() === needle);
  const model = key && typeof CROSS_VENDOR[key] === "string" ? CROSS_VENDOR[key]!.toLowerCase() : needle;
  const pinned = Object.entries(WORKERS).find(([name, worker]) => modelPin(worker, name) === model);
  if (pinned) return pinned[1];
  const claude = /(?:^|\/)claude-([a-z]+)(?:-|$)/.exec(model);
  if (claude) return Object.values(WORKERS).find(worker => worker.lane.toLowerCase() === claude[1]);
  const openai = /(?:^|[-/])(astra|sol|terra|luna)(?:-|$)/.exec(model);
  if (openai) return Object.values(WORKERS).find(worker => worker.lane.toLowerCase() === openai[1]);
  const vendor = vendorOf(model);
  if (vendor === "subq") return Object.values(WORKERS).find(worker => workerVendor(worker) === vendor);
  if (vendor === "morph") {
    const morph = model.includes("kimi") ? "kimi" : model.includes("deepseek") || model.includes("dsv") ? "deepseek" : undefined;
    if (morph) return Object.values(WORKERS).find(worker => worker.lane.toLowerCase() === morph);
  }
  return undefined;
}

const workerVendor = (worker: (typeof WORKERS)[string]) =>
  worker.runner === "codex" ? vendorOf(CROSS_VENDOR[worker.lane] ?? "") : undefined;

export function lanePlacement(lane?: string): LanePlacement {
  const worker = workerFor(lane);
  if (!worker || worker.runner === "gemini") return {};
  return {
    runner: worker.runner,
    keyed: workerVendor(worker) !== undefined,
  };
}

export function laneIdentity(lane?: string): string | undefined {
  const worker = workerFor(lane);
  if (!worker || worker.runner === "gemini") return undefined;
  return worker.lane.toLowerCase();
}

export function laneLab(lane?: string): string | undefined {
  const worker = workerFor(lane), vendor = worker ? workerVendor(worker) : vendorOf(lane ?? "");
  if (vendor) return vendor;
  const placement = lanePlacement(lane);
  if (placement.runner === "claude") return "anthropic";
  if (placement.runner === "codex") return "openai";
  return undefined;
}
