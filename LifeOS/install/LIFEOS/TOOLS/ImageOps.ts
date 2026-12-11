#!/usr/bin/env bun
/**
 * @version 1.0.0.0
 * ImageOps — every Nano Banana 3 operation on an EXISTING image, from one command: cut out, split into layers,
 * recompose, mask, segment, depth, normals, relight, upscale, edit, batch and forget.
 *
 * Usage: bun LIFEOS/TOOLS/ImageOps.ts <command> <input...> [flags]   (the contract is ImageOps.help.md beside this file)
 *
 * It sits on the one image client (ImageModels.ts) and the perception decoders (lib/ImagePerception.ts). Every request
 * is checked against the capability manifest before a credential loads, so a model that lacks an operation is refused
 * with exit 2 and the model that has it is named. There is deliberately no text-to-image command: new art goes through
 * an Art intent and skills/Art/Tools/Generate.ts.
 *
 * Exit codes: 0 ok · 1 API or runtime failure · 2 usage or validation · 3 the model answered that nothing matches.
 */
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { invariant } from "./Invariant";
import {
  DEFAULT_IMAGE_MODEL, IMAGE_MODELS, IMAGE_MODEL_NAMES, batchStateIs, checkImageRequest, googleBatchGet, googleBatchSubmit,
  googleDeleteInteraction, googleImage, imageFormatOf, imageModelId, imageRunCostUsd, isImageModel,
  type BatchImageItem, type GoogleImageRequest, type GoogleImageResult, type ImageBackground, type ImageModelName,
  type ImageRequestShape, type ImageTask, type ThinkingLevel,
} from "./ImageModels";
import {
  DEPTH_PRESETS, DEPTH_STEERING, NORMAL_PRESETS, NORMAL_STEERING, boxPointSegPrompt, decodeBinaryMask, decodeDepth,
  decodeInstanceMasks, decodeNormals, decodePaletteMasks, depthPrompt, depthStats, depthToGray16, dilateMask,
  instanceSegPrompt, normalPrompt, referringSegPrompt, relight, semanticSegPrompt,
  type RawRgb, type Segment,
} from "./lib/ImagePerception";

// ---------------------------------------------------------------------------------------------------------------------
// Errors and their exit codes

/** A usage or validation problem: exit 2. */
export class UsageError extends Error { readonly exitCode = 2; }
/** The model answered that nothing in the image matches: exit 3. */
export class NothingMatches extends Error { readonly exitCode = 3; }
/** The API, ImageMagick, rembg or the file system failed: exit 1. */
export class RuntimeFailure extends Error { readonly exitCode = 1; }

export const GENERATE_HINT =
  "ImageOps works on an existing image and has no text-to-image command. A new image is made through an Art intent with skills/Art/Tools/Generate.ts.";

// ---------------------------------------------------------------------------------------------------------------------
// The plan: what one invocation asks for, parsed and checked without touching the disk

export const COMMANDS = ["cutout", "layers", "recompose", "mask", "segment", "depth", "normals", "relight", "upscale", "edit", "batch", "forget"] as const;
export type CommandName = (typeof COMMANDS)[number];
export type SegmentMode = "instance" | "semantic" | "points";
export type BatchAction = "submit" | "status" | "fetch";

export interface Plan {
  help: false;
  command: CommandName;
  /** Positional image paths (for batch: none; forget: none). */
  inputs: string[];
  model: ImageModelName;
  modelGiven: boolean;
  size: string;
  sizeGiven: boolean;
  thinking?: ThinkingLevel;
  out?: string;
  seed?: number;
  keep: boolean;
  dryRun: boolean;
  json: boolean;
  // cutout
  subjects: string[];
  marked?: string;
  centered: boolean;
  exact: boolean;
  feather: number;
  engine: "native" | "rembg";
  // layers
  layers: string[];
  parallax: boolean;
  // mask, edit --where
  where?: string;
  dilate?: number;
  // segment
  mode?: SegmentMode;
  targets: string[];
  classes: string[];
  fullScene: boolean;
  boxes: { label: string; box: [number, number, number, number] }[];
  points: { label: string; point: [number, number] }[];
  // depth, normals
  preset?: string;
  steer?: string;
  clipM?: number;
  occluder?: string;
  // relight
  light?: [number, number, number];
  ambient?: number;
  intensity?: number;
  normalsMap?: string;
  // edit
  prompt?: string;
  maskFile?: string;
  background?: ImageBackground;
  references: string[];
  continueId?: string;
  // batch
  batchAction?: BatchAction;
  batchFile?: string;
  batchName?: string;
  name?: string;
  // forget
  interactionId?: string;
}
export type Parsed = { help: true } | Plan;

const VALUE_FLAGS = new Set([
  "model", "size", "thinking", "out", "seed", "subject", "marked", "feather", "engine", "layer", "where", "dilate", "mode",
  "target", "classes", "box", "point", "preset", "steer", "clip", "occluder", "light", "ambient", "intensity", "normals",
  "prompt", "mask", "background", "reference", "continue", "name",
]);
const BOOL_FLAGS = new Set(["centered", "exact", "parallax", "full-scene", "keep", "dry-run", "json", "help"]);
const SHARED_FLAGS = new Set(["model", "dry-run", "json", "help", "out"]);
/** Flags each command takes beyond the shared ones; anything else is refused rather than silently ignored. */
const COMMAND_FLAGS: Readonly<Record<CommandName, readonly string[]>> = {
  cutout: ["size", "thinking", "seed", "keep", "subject", "marked", "centered", "exact", "feather", "engine"],
  layers: ["size", "thinking", "seed", "keep", "layer", "parallax"],
  recompose: [],
  mask: ["size", "thinking", "seed", "keep", "where", "dilate"],
  segment: ["size", "thinking", "seed", "keep", "mode", "target", "classes", "full-scene", "box", "point"],
  depth: ["size", "thinking", "seed", "keep", "preset", "steer", "clip"],
  normals: ["size", "thinking", "seed", "keep", "preset", "steer", "occluder"],
  relight: ["size", "thinking", "seed", "keep", "light", "ambient", "intensity", "normals", "preset", "steer", "occluder"],
  upscale: ["size", "seed", "keep"],
  edit: ["size", "thinking", "seed", "keep", "prompt", "mask", "where", "dilate", "background", "reference", "continue"],
  batch: ["name"],
  forget: [],
};
/** Commands that write files, so --out is required. batch is decided by its action. */
const WRITES: Readonly<Record<CommandName, boolean>> = {
  cutout: true, layers: true, recompose: true, mask: true, segment: true, depth: true, normals: true, relight: true,
  upscale: true, edit: true, batch: false, forget: false,
};
/** Commands that write several files, so --out must name a directory. */
const DIRECTORY_OUT = new Set<CommandName>(["layers", "segment", "depth", "normals", "batch"]);
const IMAGE_EXT = /\.(png|jpe?g|webp|gif|heic|heif)$/i;
const SIZES = ["1K", "2K", "4K", "8K"];
const THINKING: readonly ThinkingLevel[] = ["minimal", "medium", "high"];
const GENERATION_WORDS = /^(gen|generate|create|make|draw|paint|imagine|new|render|t2i|txt2img|text-?to-?image|image)$/i;
/** The shape of an interaction id, for forget and edit --continue alike. */
const INTERACTION_ID = /^[A-Za-z0-9_\-.:]{1,200}$/;
/** Every extension imageFormatOf can give a model's bytes, so a planned name is checked under each one it may become. */
const MODEL_EXTS = [".png", ".jpg", ".webp", ".gif", ".heic", ".heif"] as const;
/** The upscale sizes, for the command and for a batch line alike. */
const UPSCALE_SIZES = ["2K", "4K", "8K"];
/** rembg downloads its model on its first run, which can take minutes. */
export const REMBG_TIMEOUT_MS = 600_000;

function num(flag: string, raw: string, opts: { min?: number; max?: number; int?: boolean; above?: number } = {}): number {
  const v = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(v)) throw new UsageError(`--${flag} needs a number, got "${raw}"`);
  if (opts.int && !Number.isInteger(v)) throw new UsageError(`--${flag} needs a whole number, got ${raw}`);
  if (opts.min !== undefined && v < opts.min) throw new UsageError(`--${flag} must be at least ${opts.min}, got ${raw}`);
  if (opts.above !== undefined && v <= opts.above) throw new UsageError(`--${flag} must be above ${opts.above}, got ${raw}`);
  if (opts.max !== undefined && v > opts.max) throw new UsageError(`--${flag} must be at most ${opts.max}, got ${raw}`);
  return v;
}

/** "label:a,b,c,d" for --box and --point; the label may hold colons, the numbers come after the last one. */
function labelledNumbers(flag: string, raw: string, count: number): { label: string; values: number[] } {
  const at = raw.lastIndexOf(":");
  if (at <= 0) throw new UsageError(`--${flag} takes "label:${count === 4 ? "ymin,xmin,ymax,xmax" : "y,x"}" (0-1000 coordinates), got "${raw}"`);
  const label = raw.slice(0, at).trim();
  const values = raw.slice(at + 1).split(",").map((s) => num(flag, s.trim(), { min: 0, max: 1000 }));
  if (values.length !== count) throw new UsageError(`--${flag} "${raw}" needs ${count} numbers after the label`);
  return { label, values };
}

/**
 * Parse argv into a Plan, or throw UsageError. Pure: it checks the shape of the request (counts, flag combinations,
 * ranges) and never reads a file, so the file checks and the manifest check come after it in that order.
 */
export function parseArgs(argv: readonly string[]): Parsed {
  const values = new Map<string, string[]>();
  const bools = new Set<string>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") { positional.push(...argv.slice(i + 1)); break; }
    if (a === "-h") { bools.add("help"); continue; }
    if (!a.startsWith("--")) { positional.push(a); continue; }
    let name = a.slice(2);
    let value: string | undefined;
    const eq = name.indexOf("=");
    if (eq >= 0) { value = name.slice(eq + 1); name = name.slice(0, eq); }
    if (BOOL_FLAGS.has(name)) {
      if (value !== undefined) throw new UsageError(`--${name} takes no value`);
      bools.add(name);
      continue;
    }
    if (!VALUE_FLAGS.has(name)) throw new UsageError(`Unknown flag --${name}. Run with --help for the commands and flags.`);
    if (value === undefined) {
      const next = argv[i + 1];
      if (next === undefined || (next.startsWith("--") && (VALUE_FLAGS.has(next.slice(2).split("=")[0]!) || BOOL_FLAGS.has(next.slice(2))))) {
        throw new UsageError(`--${name} needs a value`);
      }
      value = next;
      i++;
    }
    const list = values.get(name) ?? [];
    list.push(value);
    values.set(name, list);
  }
  if (bools.has("help") || argv.length === 0) return { help: true };

  const word = positional[0];
  if (word === undefined) throw new UsageError(`No command given. Commands: ${COMMANDS.join(", ")}. ${GENERATE_HINT}`);
  if (!(COMMANDS as readonly string[]).includes(word)) {
    if (GENERATION_WORDS.test(word)) throw new UsageError(GENERATE_HINT);
    throw new UsageError(`Unknown command "${word}". Commands: ${COMMANDS.join(", ")}. ${GENERATE_HINT}`);
  }
  const command = word as CommandName;
  const allowed = new Set([...SHARED_FLAGS, ...COMMAND_FLAGS[command]]);
  for (const f of [...values.keys(), ...bools]) {
    if (!allowed.has(f)) throw new UsageError(`--${f} does not apply to ${command}.`);
  }
  const REPEATABLE = new Set(["subject", "layer", "target", "box", "point", "reference"]);
  for (const [f, list] of values) if (list.length > 1 && !REPEATABLE.has(f)) throw new UsageError(`--${f} was given ${list.length} times; it takes one value`);
  const one = (f: string): string | undefined => values.get(f)?.[0];
  const many = (f: string): string[] => values.get(f) ?? [];
  const nonEmpty = (f: string, v: string | undefined): string | undefined => {
    if (v !== undefined && v.trim() === "") throw new UsageError(`--${f} is empty`);
    return v?.trim();
  };

  const modelRaw = one("model");
  if (modelRaw !== undefined && !isImageModel(modelRaw)) throw new UsageError(`Unknown --model "${modelRaw}". Models: ${IMAGE_MODEL_NAMES.join(", ")}.`);
  const sizeRaw = one("size")?.toUpperCase();
  if (sizeRaw !== undefined && !SIZES.includes(sizeRaw)) throw new UsageError(`--size must be one of ${SIZES.join(", ")}, got ${one("size")}`);
  if (command === "upscale" && sizeRaw === "1K") throw new UsageError("upscale targets 2K, 4K or 8K; there is no 1K upscale.");
  const thinkingRaw = one("thinking");
  if (thinkingRaw !== undefined && !THINKING.includes(thinkingRaw as ThinkingLevel)) throw new UsageError(`--thinking must be one of ${THINKING.join(", ")}, got ${thinkingRaw}`);
  const seedRaw = one("seed");
  const seed = seedRaw === undefined ? undefined : num("seed", seedRaw, { int: true, min: 0, max: 2_147_483_647 });

  const plan: Plan = {
    help: false, command, inputs: [], model: (modelRaw as ImageModelName | undefined) ?? DEFAULT_IMAGE_MODEL, modelGiven: modelRaw !== undefined,
    size: sizeRaw ?? (command === "upscale" ? "4K" : "2K"), sizeGiven: sizeRaw !== undefined,
    thinking: thinkingRaw as ThinkingLevel | undefined, out: nonEmpty("out", one("out")), seed,
    keep: bools.has("keep"), dryRun: bools.has("dry-run"), json: bools.has("json"),
    subjects: many("subject").map((s) => nonEmpty("subject", s)!), marked: one("marked"), centered: bools.has("centered"), exact: bools.has("exact"),
    feather: 0, engine: "native",
    layers: many("layer").map((s) => nonEmpty("layer", s)!), parallax: bools.has("parallax"),
    where: nonEmpty("where", one("where")),
    targets: many("target").map((s) => nonEmpty("target", s)!), classes: [], fullScene: bools.has("full-scene"), boxes: [], points: [],
    preset: one("preset"), steer: one("steer"), occluder: nonEmpty("occluder", one("occluder")),
    normalsMap: one("normals"), prompt: nonEmpty("prompt", one("prompt")), maskFile: one("mask"), references: many("reference"),
    continueId: nonEmpty("continue", one("continue")), name: nonEmpty("name", one("name")),
  };

  // Positionals: images for every command but batch and forget.
  const rest = positional.slice(1);
  if (command === "batch") {
    const action = rest[0];
    if (action !== "submit" && action !== "status" && action !== "fetch") throw new UsageError("batch takes submit <requests.jsonl>, status <batches/...> or fetch <batches/...> --out <dir>.");
    plan.batchAction = action;
    if (rest.length !== 2) throw new UsageError(`batch ${action} takes exactly one ${action === "submit" ? "JSONL file" : "batch name (batches/...)"}`);
    if (action === "submit") plan.batchFile = rest[1];
    else {
      if (!/^batches\/[A-Za-z0-9_-]+$/.test(rest[1]!)) throw new UsageError(`not a batch name: "${rest[1]}" (expected batches/<id>, as submit printed it)`);
      plan.batchName = rest[1];
      if (plan.name) throw new UsageError("--name names a new batch; it applies to batch submit only.");
    }
    if (action === "fetch" && !plan.out) throw new UsageError("batch fetch writes one file per result: --out <directory> is required.");
    if (action !== "fetch" && plan.out) throw new UsageError(`batch ${action} writes no files; drop --out.`);
  } else if (command === "forget") {
    if (rest.length !== 1) throw new UsageError("forget takes exactly one interaction id (the one --keep printed).");
    if (!INTERACTION_ID.test(rest[0]!)) throw new UsageError(`not an interaction id: "${rest[0]}"`);
    plan.interactionId = rest[0];
    if (plan.out) throw new UsageError("forget writes no files; drop --out.");
  } else {
    plan.inputs = rest;
    if (rest.length === 0 && !(command === "edit" && plan.continueId)) throw new UsageError(`${command} needs an input image. ${GENERATE_HINT}`);
  }
  if (WRITES[command] && !plan.out) throw new UsageError(`${command} writes files: --out <${DIRECTORY_OUT.has(command) ? "directory" : "file or directory"}> is required (nothing is written to a default place).`);
  if (plan.out && DIRECTORY_OUT.has(command) && IMAGE_EXT.test(plan.out)) throw new UsageError(`${command} writes several files, so --out names a directory, not "${plan.out}".`);

  const exactlyOneInput = () => { if (plan.inputs.length !== 1) throw new UsageError(`${command} takes exactly one input image, got ${plan.inputs.length}`); };
  switch (command) {
    case "cutout": {
      exactlyOneInput();
      const engine = one("engine") ?? "native";
      if (engine !== "native" && engine !== "rembg") throw new UsageError(`--engine must be native or rembg, got ${engine}`);
      plan.engine = engine;
      if (one("feather") !== undefined) {
        if (!plan.exact) throw new UsageError("--feather softens the edge of an --exact cut; add --exact.");
        plan.feather = num("feather", one("feather")!, { min: 0, max: 100 });
      }
      if (engine === "rembg") {
        for (const f of ["exact", "centered"]) if (bools.has(f)) throw new UsageError(`--${f} applies to the model's cut, not --engine rembg`);
        for (const f of ["marked", "size", "thinking", "seed"]) if (values.has(f)) throw new UsageError(`--${f} applies to the model's cut, not --engine rembg`);
        if (plan.modelGiven || plan.keep) throw new UsageError("--engine rembg runs locally with no model; drop --model and --keep.");
        if (plan.subjects.length > 1) throw new UsageError("--engine rembg cuts the one main subject; several --subject values need the native engine.");
        break;
      }
      if (plan.subjects.length === 0) throw new UsageError("cutout needs --subject \"<what to keep>\" (repeat it for several subjects), or --engine rembg for the local cut.");
      if (plan.marked && plan.subjects.length > 1) throw new UsageError("--marked points at one object; give one --subject with it.");
      if (plan.marked && plan.exact) throw new UsageError("--marked works with the native cut; --exact finds its subject from the words alone.");
      if (plan.centered && plan.exact) throw new UsageError("--exact keeps the source's pixels where they are, so it cannot --center them.");
      if (plan.exact && plan.keep && plan.subjects.length > 1) throw new UsageError("--keep stores the one request whose output is delivered, and several --exact subjects make one request each: cut one subject per run to keep it, or drop --keep.");
      if (plan.subjects.length > 1 && plan.out && IMAGE_EXT.test(plan.out)) throw new UsageError("several subjects write one PNG each: --out names a directory.");
      break;
    }
    case "layers":
      exactlyOneInput();
      if (plan.layers.length < 2 || plan.layers.length > 5) throw new UsageError(`layers takes 2 to 5 --layer descriptions (front elements; the inpainted background is always layer 0), got ${plan.layers.length}`);
      break;
    case "recompose":
      if (plan.inputs.length < 2) throw new UsageError("recompose takes two or more layers, bottom first.");
      break;
    case "mask":
      exactlyOneInput();
      if (!plan.where) throw new UsageError("mask needs --where \"<description, or a question ending in ?>\"");
      if (one("dilate") !== undefined) plan.dilate = num("dilate", one("dilate")!, { int: true, min: 0, max: 500 });
      break;
    case "segment": {
      exactlyOneInput();
      const mode = one("mode");
      if (mode !== "instance" && mode !== "semantic" && mode !== "points") throw new UsageError("segment needs --mode instance, semantic or points.");
      plan.mode = mode;
      if (mode === "instance") {
        if (plan.targets.length === 0) throw new UsageError("--mode instance needs --target \"<object name>\" (repeatable).");
        for (const f of ["classes", "box", "point"]) if (values.has(f)) throw new UsageError(`--${f} does not apply to --mode instance`);
        if (plan.fullScene) throw new UsageError("--full-scene applies to --mode semantic");
      } else if (mode === "semantic") {
        plan.classes = (one("classes") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        if (plan.classes.length === 0) throw new UsageError("--mode semantic needs --classes \"a,b,c\".");
        if (new Set(plan.classes).size !== plan.classes.length) throw new UsageError("--classes repeats a class.");
        for (const f of ["target", "box", "point"]) if (values.has(f)) throw new UsageError(`--${f} does not apply to --mode semantic`);
      } else {
        for (const f of ["target", "classes"]) if (values.has(f)) throw new UsageError(`--${f} does not apply to --mode points`);
        if (plan.fullScene) throw new UsageError("--full-scene applies to --mode semantic");
        plan.boxes = many("box").map((raw) => {
          const { label, values: v } = labelledNumbers("box", raw, 4);
          const [ymin, xmin, ymax, xmax] = v as [number, number, number, number];
          if (ymin >= ymax || xmin >= xmax) throw new UsageError(`--box "${raw}": ymin must be below ymax and xmin below xmax`);
          return { label, box: [ymin, xmin, ymax, xmax] as [number, number, number, number] };
        });
        plan.points = many("point").map((raw) => {
          const { label, values: v } = labelledNumbers("point", raw, 2);
          return { label, point: [v[0]!, v[1]!] as [number, number] };
        });
        if (plan.boxes.length + plan.points.length === 0) throw new UsageError("--mode points needs --box \"label:ymin,xmin,ymax,xmax\" and/or --point \"label:y,x\".");
      }
      break;
    }
    case "depth":
      exactlyOneInput();
      if (plan.preset !== undefined && !(plan.preset in DEPTH_PRESETS)) throw new UsageError(`--preset for depth must be one of ${Object.keys(DEPTH_PRESETS).join(", ")}`);
      if (plan.steer !== undefined && !(plan.steer in DEPTH_STEERING)) throw new UsageError(`--steer for depth must be one of ${Object.keys(DEPTH_STEERING).join(", ")}`);
      if (one("clip") !== undefined) plan.clipM = num("clip", one("clip")!, { above: 0, max: 100_000 });
      break;
    case "normals":
    case "relight":
      exactlyOneInput();
      if (plan.preset !== undefined && !(plan.preset in NORMAL_PRESETS)) throw new UsageError(`--preset for normals must be one of ${Object.keys(NORMAL_PRESETS).join(", ")}`);
      if (plan.steer !== undefined && !(plan.steer in NORMAL_STEERING)) throw new UsageError(`--steer for normals must be one of ${Object.keys(NORMAL_STEERING).join(", ")}`);
      if (command === "relight") {
        const light = one("light");
        if (!light) throw new UsageError("relight needs --light \"x,y,z\" (+x right, +y up, +z toward the viewer).");
        const parts = light.split(",").map((s) => num("light", s.trim(), { min: -1000, max: 1000 }));
        if (parts.length !== 3) throw new UsageError(`--light takes three numbers "x,y,z", got "${light}"`);
        if (parts.every((v) => v === 0)) throw new UsageError("--light must point somewhere: 0,0,0 has no direction.");
        plan.light = [parts[0]!, parts[1]!, parts[2]!];
        if (one("ambient") !== undefined) plan.ambient = num("ambient", one("ambient")!, { min: 0, max: 1 });
        if (one("intensity") !== undefined) plan.intensity = num("intensity", one("intensity")!, { above: 0, max: 10 });
        if (plan.normalsMap && (plan.preset || plan.steer || plan.occluder || plan.modelGiven || plan.sizeGiven || plan.thinking || plan.keep || plan.seed !== undefined)) {
          throw new UsageError("--normals supplies the map, so no model request runs: drop --preset, --steer, --occluder, --model, --size, --thinking, --seed and --keep.");
        }
      }
      break;
    case "upscale":
      if (plan.inputs.length < 1 || plan.inputs.length > 14) throw new UsageError(`upscale takes 1 to 14 images, got ${plan.inputs.length}`);
      if (plan.inputs.length > 1 && plan.out && IMAGE_EXT.test(plan.out)) throw new UsageError("several images upscale to one file each: --out names a directory.");
      break;
    case "edit": {
      if (!plan.prompt) throw new UsageError("edit needs --prompt \"<what changes and what stays>\".");
      if (plan.inputs.length > 1) throw new UsageError("edit takes one input image; pass extra images as --reference.");
      const bg = one("background");
      if (bg !== undefined && bg !== "auto" && bg !== "transparent" && bg !== "opaque") throw new UsageError(`--background must be auto, transparent or opaque, got ${bg}`);
      plan.background = bg as ImageBackground | undefined;
      if (plan.maskFile && plan.where) throw new UsageError("give --mask or --where, not both.");
      if (plan.where && plan.background === "transparent") throw new UsageError("edit --where composites in RGB, so it cannot keep a transparent ground. To edit a transparent image, use edit --mask <png> (make the mask with the mask command) or a plain edit.");
      if (plan.continueId !== undefined && !INTERACTION_ID.test(plan.continueId)) throw new UsageError(`--continue takes an interaction id (the one --keep printed), got "${plan.continueId}"`);
      if ((plan.maskFile || plan.where) && plan.inputs.length === 0) throw new UsageError("a mask edit needs the base image as the input; --continue cannot carry one.");
      if ((plan.maskFile || plan.where) && plan.references.length) throw new UsageError("a mask edit takes the base image and the mask only; drop --reference.");
      if (one("dilate") !== undefined) {
        if (!plan.where) throw new UsageError("--dilate grows the mask --where makes; add --where.");
        plan.dilate = num("dilate", one("dilate")!, { int: true, min: 0, max: 500 });
      }
      if (plan.inputs.length + plan.references.length > 14) throw new UsageError("an edit carries at most 14 images in all.");
      break;
    }
    case "batch":
    case "forget":
      break;
  }
  return plan;
}

// ---------------------------------------------------------------------------------------------------------------------
// Pure helpers: the maths, exported so the tests need no ImageMagick and no network

/** The supported aspect ratio nearest the source's, and how far off it is as a fraction (0.02 = 2%). */
export function nearestAspect(width: number, height: number, ratios: readonly string[]): { ratio: string; offBy: number } {
  invariant(width > 0 && height > 0, `nearestAspect needs a positive size, got ${width}x${height}`);
  invariant(ratios.length > 0, "nearestAspect needs at least one ratio");
  const src = width / height;
  let best = { ratio: ratios[0]!, offBy: Number.POSITIVE_INFINITY };
  for (const r of ratios) {
    const [a, b] = r.split(":").map(Number);
    if (!a || !b) continue;
    const offBy = Math.abs(src / (a / b) - 1);
    if (offBy < best.offBy) best = { ratio: r, offBy };
  }
  return best;
}

/** An RGBA buffer whose RGB is the source's own everywhere and whose alpha is the mask: no redrawn pixel. */
export function exactCutoutRgba(source: RawRgb, mask: Uint8Array): Uint8Array {
  const n = source.width * source.height;
  invariant(source.data.length === n * 3, `source holds ${source.data.length} bytes, expected ${n * 3} for ${source.width}x${source.height} RGB`);
  invariant(mask.length === n, `mask holds ${mask.length} values, expected ${n}: it must match the source's pixel size`);
  const out = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    out[i * 4] = source.data[i * 3]!;
    out[i * 4 + 1] = source.data[i * 3 + 1]!;
    out[i * 4 + 2] = source.data[i * 3 + 2]!;
    out[i * 4 + 3] = mask[i]!;
  }
  return out;
}

/** The edited pixels inside the mask (value 128 or more) and the source's own pixels everywhere else. */
export function compositeOutsideMask(source: RawRgb, edited: RawRgb, mask: Uint8Array): RawRgb {
  const n = source.width * source.height;
  invariant(edited.width === source.width && edited.height === source.height, `edited image is ${edited.width}x${edited.height}, source is ${source.width}x${source.height}`);
  invariant(source.data.length === n * 3 && edited.data.length === n * 3, "composite needs two RGB buffers of the same size");
  invariant(mask.length === n, `mask holds ${mask.length} values, expected ${n}`);
  const data = new Uint8Array(source.data);
  for (let i = 0; i < n; i++) {
    if (mask[i]! >= 128) {
      data[i * 3] = edited.data[i * 3]!;
      data[i * 3 + 1] = edited.data[i * 3 + 1]!;
      data[i * 3 + 2] = edited.data[i * 3 + 2]!;
    }
  }
  return { width: source.width, height: source.height, data };
}

/** 32x32 patches the vendor counts for a size (a partial patch counts). */
function patches(width: number, height: number): number {
  return Math.ceil(width / 32) * Math.ceil(height / 32);
}

/**
 * The upscale tiers to run for one image. 8K needs a 2K-tier input (long side of at least 4096 px or more than 2048
 * patches of 32x32, vendor guide § Direct upsampling rules); anything smaller goes to 2K first, then to 8K.
 */
export function upscalePlan(width: number, height: number, target: string): string[] {
  invariant(target === "2K" || target === "4K" || target === "8K", `upscale target must be 2K, 4K or 8K, got ${target}`);
  if (target !== "8K") return [target];
  const twoKTier = Math.max(width, height) >= 4096 || patches(width, height) > 2048;
  return twoKTier ? ["8K"] : ["2K", "8K"];
}

/** What the API refuses in an upscale input (vendor guide § Direct upsampling rules). */
export function upscaleInputProblems(width: number, height: number): string[] {
  const p: string[] = [];
  if (Math.min(width, height) < 16 || Math.max(width, height) > 16384) p.push(`each side must be 16 to 16,384 px (this one is ${width}x${height})`);
  if (width * height > 8192 * 8192) p.push(`at most 8192x8192 pixels in all (this one is ${width}x${height})`);
  if (Math.max(width, height) / Math.min(width, height) > 8) p.push(`the aspect ratio must be within 8:1 (this one is ${width}x${height})`);
  return p;
}

/** The 2K tier's patch budget: area-equivalent to 2048x2048, counted in 32x32 patches. */
const TWO_K_PATCHES = (2048 / 32) * (2048 / 32);

/**
 * What the API refuses in a hard-mask edit (vendor guide § Hard mask requirements): the mask is a PNG of exactly the
 * base's pixel size, and the base lies between 512x512 and the 2K tier with an aspect ratio of at most 8:1.
 */
export function maskEditProblems(baseW: number, baseH: number, maskW: number, maskH: number, maskIsPng: boolean): string[] {
  const p: string[] = [];
  if (!maskIsPng) p.push("the mask must be a PNG: the API refuses a JPEG or any lossy mask");
  if (maskW !== baseW || maskH !== baseH) p.push(`the mask is ${maskW}x${maskH} but the base image is ${baseW}x${baseH}; they must match exactly (make it with the mask command)`);
  if (baseW * baseH < 512 * 512) p.push(`the base image is ${baseW}x${baseH}, under the 512x512 minimum; upscale it first`);
  if (patches(baseW, baseH) > TWO_K_PATCHES) p.push(`the base image is ${baseW}x${baseH}, above the 2K tier (2048x2048 in area); scale it down`);
  if (Math.max(baseW, baseH) / Math.min(baseW, baseH) > 8) p.push(`the base image is ${baseW}x${baseH}, wider than 8:1`);
  return p;
}

/** Soften a 0/255 mask's edge with a Gaussian of the given sigma in pixels (separable, edges clamped). */
export function featherMask(mask: Uint8Array, width: number, height: number, sigma: number): Uint8Array {
  invariant(mask.length === width * height, `mask holds ${mask.length} values, expected ${width * height}`);
  if (sigma <= 0) return new Uint8Array(mask);
  const radius = Math.max(1, Math.ceil(sigma * 3));
  const kernel = new Float32Array(radius * 2 + 1);
  let sum = 0;
  for (let k = -radius; k <= radius; k++) { const v = Math.exp(-(k * k) / (2 * sigma * sigma)); kernel[k + radius] = v; sum += v; }
  for (let k = 0; k < kernel.length; k++) kernel[k]! /= sum;
  const tmp = new Float32Array(mask.length);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) acc += mask[row + Math.min(width - 1, Math.max(0, x + k))]! * kernel[k + radius]!;
      tmp[row + x] = acc;
    }
  }
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) acc += tmp[Math.min(height - 1, Math.max(0, y + k)) * width + x]! * kernel[k + radius]!;
      out[y * width + x] = Math.round(Math.min(255, Math.max(0, acc)));
    }
  }
  return out;
}

/** Pixel count and bounding box (inclusive) of a mask's pixels at 128 or above; box is null when the mask is empty. */
export function maskExtent(mask: Uint8Array, width: number, height: number): { pixels: number; box: { x0: number; y0: number; x1: number; y1: number } | null } {
  let pixels = 0, x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (mask[y * width + x]! < 128) continue;
      pixels++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return { pixels, box: pixels ? { x0, y0, x1, y1 } : null };
}

/** Fraction of pixels whose alpha is above 16 (the vendor's floor for trace pixels). */
export function alphaCoverage(rgba: Uint8Array): number {
  const n = rgba.length / 4;
  if (n === 0) return 0;
  let on = 0;
  for (let i = 0; i < n; i++) if (rgba[i * 4 + 3]! > 16) on++;
  return on / n;
}

/** Median of depth values where the layer's alpha is above 16; the whole frame when alpha is null. Null when no pixel qualifies. */
export function medianDepthUnder(depthM: Float32Array, rgba: Uint8Array | null): number | null {
  const picked: number[] = [];
  for (let i = 0; i < depthM.length; i++) {
    if (rgba && rgba[i * 4 + 3]! <= 16) continue;
    const d = depthM[i]!;
    if (Number.isFinite(d)) picked.push(d);
  }
  if (picked.length === 0) return null;
  picked.sort((a, b) => a - b);
  const mid = picked.length >> 1;
  return picked.length % 2 ? picked[mid]! : (picked[mid - 1]! + picked[mid]!) / 2;
}

/** 16-bit samples as big-endian bytes, the order ImageMagick is told to read with -endian MSB. */
export function gray16Bytes(samples: Uint16Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  for (let i = 0; i < samples.length; i++) { out[i * 2] = samples[i]! >> 8; out[i * 2 + 1] = samples[i]! & 0xff; }
  return out;
}

/** A name safe to use as a file name, from a label the user or the model gave. */
export function fileSlug(label: string, fallback: string): string {
  const s = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return s || fallback;
}

/**
 * Names from bases, each one unused so far: a repeat gets -2, -3 and on until it is free. The names given out are
 * kept in a set, so "cat", "cat", "cat-2" become cat, cat-2, cat-2-2 rather than writing cat-2 twice. Compared
 * lower-cased, because the default macOS file system treats "A.png" and "a.png" as one file.
 */
export function uniqueNames(bases: readonly string[], used: Set<string> = new Set()): string[] {
  return bases.map((b) => {
    let name = b;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${b}-${n}`;
    used.add(name.toLowerCase());
    return name;
  });
}

function uniqueSlugs(labels: readonly string[], fallback: string): string[] {
  return uniqueNames(labels.map((l, i) => fileSlug(l, `${fallback}-${i + 1}`)));
}

/** "a", "a and b", "a, b, and c". */
function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

/**
 * Pixel size of an image from its own header bytes, after EXIF orientation (a JPEG rotated by its orientation tag
 * reports the turned size, as ImageMagick's -auto-orient and the API both see it). Null for a format whose header this
 * does not read (HEIC/HEIF), for a PNG or WebP that carries EXIF (its orientation is not read here) and for a header
 * that says zero pixels; ImageMagick, which applies the orientation, decides those.
 */
export function imageSizeFromBytes(b: Uint8Array): { width: number; height: number } | null {
  const size = headerSize(b);
  return size && size.width > 0 && size.height > 0 ? size : null;
}

/** True when a PNG holds an eXIf chunk anywhere before IEND. */
function pngHasExif(b: Uint8Array, dv: DataView): boolean {
  for (let i = 8; i + 8 <= b.length;) {
    const len = dv.getUint32(i);
    const type = String.fromCharCode(b[i + 4]!, b[i + 5]!, b[i + 6]!, b[i + 7]!);
    if (type === "eXIf") return true;
    if (type === "IEND") return false;
    i += 12 + len;
  }
  return false;
}

/** True when a WebP says it carries EXIF: the VP8X flag, or an EXIF chunk in the RIFF list. */
function webpHasExif(b: Uint8Array, dv: DataView): boolean {
  if (String.fromCharCode(b[12]!, b[13]!, b[14]!, b[15]!) === "VP8X" && (b[20]! & 0x08) !== 0) return true;
  for (let i = 12; i + 8 <= b.length;) {
    if (String.fromCharCode(b[i]!, b[i + 1]!, b[i + 2]!, b[i + 3]!) === "EXIF") return true;
    const len = dv.getUint32(i + 4, true);
    i += 8 + len + (len & 1);
  }
  return false;
}

function headerSize(b: Uint8Array): { width: number; height: number } | null {
  const fmt = imageFormatOf(b);
  if (!fmt) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (fmt.format === "png") return b.length >= 24 && !pngHasExif(b, dv) ? { width: dv.getUint32(16), height: dv.getUint32(20) } : null;
  if (fmt.format === "gif") return { width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
  if (fmt.format === "webp") {
    if (b.length < 30 || webpHasExif(b, dv)) return null;
    const chunk = String.fromCharCode(b[12]!, b[13]!, b[14]!, b[15]!);
    if (chunk === "VP8X") return { width: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), height: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)) };
    if (chunk === "VP8 ") return { width: dv.getUint16(26, true) & 0x3fff, height: dv.getUint16(28, true) & 0x3fff };
    if (chunk === "VP8L") { const bits = dv.getUint32(21, true); return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }; }
    return null;
  }
  if (fmt.format === "jpeg") return jpegSize(b, dv);
  return null;
}

function jpegSize(b: Uint8Array, dv: DataView): { width: number; height: number } | null {
  let i = 2;
  let orientation = 1;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1]!;
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) return null;
    const len = dv.getUint16(i + 2);
    if (len < 2 || i + 2 + len > b.length) return null;
    if (marker === 0xe1 && len >= 16 && String.fromCharCode(b[i + 4]!, b[i + 5]!, b[i + 6]!, b[i + 7]!) === "Exif") {
      orientation = exifOrientation(dv, i + 10, i + 2 + len) ?? orientation;
    }
    const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (sof) {
      if (len < 7) return null;
      const height = dv.getUint16(i + 5), width = dv.getUint16(i + 7);
      return orientation >= 5 && orientation <= 8 ? { width: height, height: width } : { width, height };
    }
    i += 2 + len;
  }
  return null;
}

/** The EXIF orientation tag (0x0112) from a TIFF block between start and end; null when absent or malformed. */
function exifOrientation(dv: DataView, start: number, end: number): number | null {
  if (start + 8 > end) return null;
  const order = dv.getUint16(start);
  const little = order === 0x4949;
  if (!little && order !== 0x4d4d) return null;
  const ifd = start + dv.getUint32(start + 4, little);
  if (ifd + 2 > end) return null;
  const count = dv.getUint16(ifd, little);
  for (let k = 0; k < count; k++) {
    const e = ifd + 2 + k * 12;
    if (e + 12 > end) return null;
    if (dv.getUint16(e, little) === 0x0112) {
      const v = dv.getUint16(e + 8, little);
      return v >= 1 && v <= 8 ? v : null;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Request builders: a plan and loaded inputs in, the client request (minus the key) out. Pure.

/** Where a loaded file really is: its real path, and its device and inode (which also catch a case-different name or a hard link). */
export interface FileId { real: string; dev: bigint; ino: bigint }
export interface LoadedImage { path: string; bytes: Uint8Array; format: string; mime: string; width: number; height: number; id: FileId }
export type ImageOpRequest = Omit<GoogleImageRequest, "apiKey" | "fetchFn">;

/** Thinking for a request: the flag, else the command's own default, else the model's default. */
function thinkingFor(plan: Plan, commandDefault?: ThinkingLevel): ThinkingLevel | undefined {
  const spec = IMAGE_MODELS[plan.model];
  if (!spec.thinking.length) return undefined;
  return plan.thinking ?? commandDefault ?? spec.defaultThinking;
}

function base(plan: Plan): Pick<ImageOpRequest, "model" | "size" | "seed" | "store"> {
  return { model: plan.model, size: plan.size, ...(plan.seed !== undefined ? { seed: plan.seed } : {}), store: plan.keep };
}

/**
 * A request whose output is a step toward the delivered result (the mask of edit --where, the depth of layers
 * --parallax, the 2K pass of a two-step upscale). It is never stored, so --keep stores only the delivered one.
 */
export function auxiliary(req: ImageOpRequest): ImageOpRequest {
  return { ...req, store: false };
}

function asInput(img: Pick<LoadedImage, "bytes" | "mime">, role?: "base_image" | "mask"): { bytes: Uint8Array; mimeType: string; role?: "base_image" | "mask" } {
  return { bytes: img.bytes, mimeType: img.mime, ...(role ? { role } : {}) };
}

/** The guide's single-object, multi-object and visual-markup wording for the native cut. */
export function cutoutPrompt(subjects: readonly string[], centered: boolean, marked: boolean): string {
  invariant(subjects.length > 0, "cutoutPrompt needs a subject");
  if (marked) {
    const s = subjects[0]!;
    const place = centered ? "centered on the canvas with even transparent margins, preserving all fine details" : "keeping its original canvas position, scale, lighting, and edge detail";
    return `Image 1 is the clean original image. Image 2 is a copy with a red box, circle, or arrow marking one specific ${s}. Extract ONLY the ${s} indicated by the red mark from Image 1 onto a transparent background, ${place}. Do not include the red mark or any neighboring objects.`;
  }
  if (subjects.length === 1) {
    const place = centered ? "Center the isolated object on the canvas with even transparent margins and preserve all fine details." : "Keep the object at its original canvas position, scale, lighting, and edge detail.";
    return `Segment and extract only ${subjects[0]} onto a transparent background. ${place} Remove all other objects, shadows and background.`;
  }
  const list = joinList(subjects.map((s, i) => `(${i + 1}) ${s}`));
  const place = centered ? "Center each isolated object on its own canvas with even transparent margins and preserve all fine details." : "Keep each object at its original position and scale on a transparent background.";
  return `Extract ${subjects.length} separate full-canvas transparent cutouts from this image, returning one image per object in order: ${list}. ${place}`;
}

/** cutout, native engine: the model's own segmentation onto a transparent ground. */
export function cutoutRequest(plan: Plan, src: LoadedImage, marked?: LoadedImage): ImageOpRequest {
  return {
    ...base(plan),
    prompt: cutoutPrompt(plan.subjects, plan.centered, !!marked),
    images: marked ? [asInput(src), asInput(marked)] : [asInput(src)],
    background: "transparent",
    mimeType: "image/png",
    thinking: thinkingFor(plan, plan.subjects.length > 1 ? "high" : undefined),
  };
}

/** mask, cutout --exact and edit --where: a white-on-black mask of the described region. */
export function maskRequest(plan: Plan, src: LoadedImage, description: string = plan.where ?? ""): ImageOpRequest {
  invariant(description.trim() !== "", "maskRequest needs a description");
  return { ...base(plan), prompt: referringSegPrompt(description), images: [asInput(src)], mimeType: "image/png", withText: true, thinking: thinkingFor(plan) };
}

/** The guide's layer-decomposition wording; layer 0 is always the inpainted background. */
export function layersPrompt(layers: readonly string[]): string {
  const n = layers.length + 1;
  const parts = [
    `(1) the clean, fully inpainted background with ${joinList(layers)} removed`,
    ...layers.map((l, i) => `(${i + 2}) ${l} isolated at its exact original position and size on a transparent background`),
  ];
  return `Decompose this image into ${n} separate full-canvas registered layers, keeping every element at its EXACT original pixel coordinates and scale (do not re-center, enlarge, or crop any layer): ${joinList(parts)}.`;
}

export const LAYERS_TIMEOUT_MS = 420_000;

/** layers: no background field, since "transparent" would make layer 0 transparent too (vendor caution). */
export function layersRequest(plan: Plan, src: LoadedImage): ImageOpRequest {
  return {
    ...base(plan),
    prompt: layersPrompt(plan.layers),
    images: [asInput(src)],
    aspectRatio: nearestAspect(src.width, src.height, IMAGE_MODELS[plan.model].aspectRatios).ratio,
    mimeType: "image/png",
    thinking: thinkingFor(plan, "high"),
    timeoutMs: LAYERS_TIMEOUT_MS,
  };
}

/** The segment prompt and, for semantic and points modes, the colour legend that decodes the map. */
export function segmentPrompt(plan: Plan): { prompt: string; legend?: ReturnType<typeof semanticSegPrompt>["legend"] } {
  if (plan.mode === "instance") return { prompt: instanceSegPrompt(plan.targets, true) };
  if (plan.mode === "semantic") return semanticSegPrompt(plan.classes, { fullScene: plan.fullScene });
  invariant(plan.mode === "points", `segment mode is ${plan.mode}`);
  const targets = [
    ...plan.boxes.map((b) => ({ label: b.label, box: b.box })),
    ...plan.points.map((p) => ({ label: p.label, point: p.point })),
  ];
  return boxPointSegPrompt(targets);
}

export function segmentRequest(plan: Plan, src: LoadedImage): ImageOpRequest {
  return { ...base(plan), prompt: segmentPrompt(plan).prompt, images: [asInput(src)], mimeType: "image/png", withText: true, thinking: thinkingFor(plan, "high") };
}

export function depthPresetName(plan: Plan): keyof typeof DEPTH_PRESETS {
  return (plan.command === "depth" && plan.preset ? plan.preset : "default") as keyof typeof DEPTH_PRESETS;
}

/** depth (and layers --parallax): the rainbow metric depth map. */
export function depthRequest(plan: Plan, src: LoadedImage): ImageOpRequest {
  const steer = plan.command === "depth" ? plan.steer : undefined;
  return {
    ...base(plan),
    prompt: depthPrompt(depthPresetName(plan) as never, steer as never),
    images: [asInput(src)], mimeType: "image/png", withText: true, thinking: thinkingFor(plan, "high"),
  };
}

/** normals (and relight without --normals): the camera-space surface-normal map. */
export function normalsRequest(plan: Plan, src: LoadedImage): ImageOpRequest {
  return {
    ...base(plan),
    prompt: normalPrompt((plan.preset ?? "default") as never, (plan.steer ?? "none") as never, plan.occluder),
    images: [asInput(src)], mimeType: "image/png", withText: true, thinking: thinkingFor(plan, "high"),
  };
}

/** upscale: images alone, in order; the API refuses a prompt or an aspect ratio, and thinking has no effect. */
export function upscaleRequest(plan: Plan, images: readonly Pick<LoadedImage, "bytes" | "mime">[], size: string = plan.size): ImageOpRequest {
  invariant(images.length >= 1 && images.length <= 14, `upscale carries 1 to 14 images, got ${images.length}`);
  return { ...base(plan), size, images: images.map((i) => asInput(i)), mimeType: "image/png", task: "upscale" as ImageTask };
}

/**
 * edit: plain (the image, any references and the prompt), or a hard-mask edit when a mask is given (base_image and
 * mask roles). With --continue the stored interaction is the context and the input image is optional.
 */
export function editRequest(plan: Plan, src: LoadedImage | undefined, references: readonly LoadedImage[], mask?: Pick<LoadedImage, "bytes" | "mime">): ImageOpRequest {
  invariant(!!plan.prompt, "editRequest needs a prompt");
  invariant(!!src || !!plan.continueId, "an edit needs an input image or --continue");
  const images = mask
    ? [asInput(src!, "base_image"), asInput(mask, "mask")]
    : [...(src ? [asInput(src)] : []), ...references.map((r) => asInput(r))];
  return {
    ...base(plan),
    prompt: plan.prompt,
    images,
    ...(plan.background ? { background: plan.background } : {}),
    mimeType: "image/png",
    thinking: thinkingFor(plan),
    ...(plan.continueId ? { previousInteractionId: plan.continueId } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Batch JSONL

export interface BatchLine {
  key: string;
  prompt?: string;
  images: string[];
  size?: string;
  aspectRatio?: string;
  background?: ImageBackground;
  thinking?: ThinkingLevel;
  task?: ImageTask;
}

const BATCH_FIELDS = new Set(["key", "prompt", "images", "size", "aspectRatio", "background", "thinking", "task"]);

/**
 * Parse a requests file: one JSON object per line, { key, prompt?, images?: [paths], size?, aspectRatio?, background?,
 * thinking?, task? }. Keys must be unique and usable as file names, since fetch writes <key>.png. Pure.
 */
export function parseBatchJsonl(text: string): BatchLine[] {
  const out: BatchLine[] = [];
  const keys = new Set<string>();
  text.split(/\r?\n/).forEach((raw, idx) => {
    const line = raw.trim();
    const at = `line ${idx + 1}`;
    if (!line) return;
    let obj: unknown;
    try { obj = JSON.parse(line); } catch { throw new UsageError(`${at} is not JSON`); }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new UsageError(`${at} must be a JSON object`);
    const o = obj as Record<string, unknown>;
    for (const k of Object.keys(o)) if (!BATCH_FIELDS.has(k)) throw new UsageError(`${at} has an unknown field "${k}"`);
    const str = (k: string): string | undefined => {
      if (o[k] === undefined) return undefined;
      if (typeof o[k] !== "string" || !(o[k] as string).trim()) throw new UsageError(`${at}: "${k}" must be a non-empty string`);
      return (o[k] as string).trim();
    };
    const key = str("key");
    if (!key) throw new UsageError(`${at} has no "key"`);
    if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/.test(key)) throw new UsageError(`${at}: key "${key}" must be letters, digits, dot, dash or underscore (fetch writes <key>.png)`);
    if (keys.has(key)) throw new UsageError(`${at}: key "${key}" is used twice; keys must be unique`);
    keys.add(key);
    const images = o.images === undefined ? [] : o.images;
    if (!Array.isArray(images) || images.some((p) => typeof p !== "string" || !p.trim())) throw new UsageError(`${at}: "images" must be a list of paths`);
    const size = str("size")?.toUpperCase();
    if (size !== undefined && !SIZES.includes(size)) throw new UsageError(`${at}: size must be one of ${SIZES.join(", ")}`);
    const background = str("background");
    if (background !== undefined && !["auto", "transparent", "opaque"].includes(background)) throw new UsageError(`${at}: background must be auto, transparent or opaque`);
    const thinking = str("thinking");
    if (thinking !== undefined && !THINKING.includes(thinking as ThinkingLevel)) throw new UsageError(`${at}: thinking must be one of ${THINKING.join(", ")}`);
    const task = str("task");
    // fetch saves each result as an image file, and an SVG is markup, so a layered SVG runs through the Art tool instead.
    if (task === "svg_layering") throw new UsageError(`${at}: svg_layering is not available in a batch, because fetch saves images and an SVG is not one; run it with skills/Art/Tools/Generate.ts --svg`);
    if (task !== undefined && task !== "upscale") throw new UsageError(`${at}: task must be upscale`);
    const prompt = str("prompt");
    const aspectRatio = str("aspectRatio");
    if (images.length === 0) throw new UsageError(`${at}: every request works on an existing image ("images"). ${GENERATE_HINT}`);
    if (images.length > 14) throw new UsageError(`${at}: at most 14 images`);
    if (task === "upscale") {
      // The same rules as the upscale command, so a line the API would refuse is refused here, before anything bills.
      if (prompt) throw new UsageError(`${at}: an upscale takes images alone; drop "prompt"`);
      if (aspectRatio) throw new UsageError(`${at}: an upscale keeps the image's own shape; drop "aspectRatio"`);
      if (background) throw new UsageError(`${at}: an upscale takes no "background"; drop it`);
      if (thinking) throw new UsageError(`${at}: an upscale takes no "thinking"; drop it`);
      if (size !== undefined && !UPSCALE_SIZES.includes(size)) throw new UsageError(`${at}: an upscale targets ${UPSCALE_SIZES.join(", ")}; there is no ${size} upscale`);
    }
    if (task !== "upscale" && !prompt) throw new UsageError(`${at}: needs a "prompt" (or "task": "upscale")`);
    // An upscale line with no size gets the upscale command's default, 4K.
    const lineSize = size ?? (task === "upscale" ? "4K" : undefined);
    out.push({
      key, images: images as string[], ...(prompt ? { prompt } : {}), ...(lineSize ? { size: lineSize } : {}), ...(aspectRatio ? { aspectRatio } : {}),
      ...(background ? { background: background as ImageBackground } : {}), ...(thinking ? { thinking: thinking as ThinkingLevel } : {}),
      ...(task ? { task: task as ImageTask } : {}),
    });
  });
  if (out.length === 0) throw new UsageError("the requests file holds no requests");
  return out;
}

/** BatchImageItems for the client, from parsed lines and their loaded images (same order as each line's paths). */
export function batchItems(lines: readonly BatchLine[], loaded: ReadonlyMap<string, LoadedImage>): BatchImageItem[] {
  return lines.map((l) => ({
    key: l.key,
    ...(l.prompt ? { prompt: l.prompt } : {}),
    images: l.images.map((p) => { const img = loaded.get(p); invariant(img, `batch image ${p} was not loaded`); return asInput(img); }),
    ...(l.size ? { size: l.size } : {}), ...(l.aspectRatio ? { aspectRatio: l.aspectRatio } : {}),
    ...(l.background ? { background: l.background } : {}), ...(l.thinking ? { thinking: l.thinking } : {}), ...(l.task ? { task: l.task } : {}),
  }));
}

/** The manifest shape of one batch line, for checkImageRequest. */
function batchLineShape(l: BatchLine): ImageRequestShape {
  return {
    batch: true, size: l.size, aspectRatio: l.aspectRatio, thinking: l.thinking, referenceCount: l.task === "upscale" ? 0 : l.images.length,
    nativeAlpha: l.background !== undefined, upscale: l.task === "upscale", svg: l.task === "svg_layering",
  };
}

/** Estimated batch cost at the batch price (half list), images only; thought tokens bill on top. */
export function batchEstimateUsd(model: ImageModelName, lines: readonly BatchLine[]): number | undefined {
  let usd = 0;
  for (const l of lines) {
    const c = imageRunCostUsd(model, l.size ?? IMAGE_MODELS[model].defaultSize, 0, l.task === "upscale" ? l.images.length : 1, true);
    if (c === undefined) return undefined;
    usd += c;
  }
  return usd;
}

/**
 * The manifest shape of a whole invocation, or null when it makes no model request (rembg, relight with --normals,
 * batch status of nothing). recompose has no request; it is checked against layer support so a run that names a model
 * without layer splits is told which model makes layers.
 */
export function requestShape(plan: Plan): ImageRequestShape | null {
  const multiTurn = plan.keep || !!plan.continueId || undefined;
  // A size the user did not type is our default, valid on every model that has the operation; checking it would only add noise to a refusal.
  const size = plan.sizeGiven ? plan.size : undefined;
  const common: ImageRequestShape = { size, ...(plan.thinking ? { thinking: plan.thinking } : {}), ...(multiTurn ? { multiTurn } : {}) };
  switch (plan.command) {
    case "cutout":
      if (plan.engine === "rembg") return null;
      return plan.exact ? { ...common, perception: true } : { ...common, nativeAlpha: true, referenceCount: plan.marked ? 2 : 1 };
    case "layers": return { ...common, layers: true, ...(plan.parallax ? { perception: true } : {}) };
    case "recompose": return { layers: true };
    case "mask": case "segment": case "depth": case "normals": return { ...common, perception: true };
    case "relight": return plan.normalsMap ? null : { ...common, perception: true };
    case "upscale": return { size, upscale: true, referenceCount: plan.inputs.length, ...(multiTurn ? { multiTurn } : {}) };
    case "edit": {
      const masked = !!plan.maskFile || !!plan.where;
      return {
        ...common,
        referenceCount: masked ? 1 : plan.inputs.length + plan.references.length,
        ...(masked ? { mask: true } : {}), ...(plan.where ? { perception: true } : {}), ...(plan.background ? { nativeAlpha: true } : {}),
      };
    }
    case "batch": return { batch: true };
    case "forget": return { multiTurn: true };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// ImageMagick, always with an argument array (never a shell string)

const MAGICK_TIMEOUT_MS = 120_000;

function magickBin(): string {
  return process.env.MAGICK_BIN ?? "magick";
}

/** Run ImageMagick with an argument array, optional bytes on stdin; resolves stdout. */
export function runMagick(args: readonly string[], stdin?: Uint8Array): Promise<Buffer> {
  return new Promise((resolveFn, rejectFn) => {
    const bin = magickBin();
    const proc = spawn(bin, [...args], { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    const timer = setTimeout(() => proc.kill("SIGKILL"), MAGICK_TIMEOUT_MS);
    proc.stdout.on("data", (c: Buffer) => out.push(c));
    proc.stderr.on("data", (c: Buffer) => { err += c.toString(); });
    proc.on("error", (e) => { clearTimeout(timer); rejectFn(new RuntimeFailure(`could not run ImageMagick (${bin}): ${e.message}. Install it, or set MAGICK_BIN.`)); });
    proc.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolveFn(Buffer.concat(out));
      else rejectFn(new RuntimeFailure(`ImageMagick failed (${signal ?? `exit ${code}`}): ${err.trim().slice(0, 500)}`));
    });
    // magick may exit before it reads all of stdin; its exit code carries the failure, so the pipe error is not one.
    proc.stdin.on("error", () => {});
    proc.stdin.end(stdin ? Buffer.from(stdin.buffer, stdin.byteOffset, stdin.byteLength) : undefined);
  });
}

/**
 * ImageMagick arguments that write raw pixels from stdin to a PNG. 16-bit grey is read big-endian, said explicitly
 * (-endian MSB) rather than left to ImageMagick's default, and gray16Bytes produces that order. Grey PNGs pin their
 * bit depth and colour type: ImageMagick otherwise shrinks a map with few distinct values to 1-bit, which loses the
 * 16-bit depth a consumer reads and hands a mask consumer a format it may not expect.
 */
export function pixelWriteArgs(kind: "rgb" | "rgba" | "gray" | "gray16", width: number, height: number, path: string): string[] {
  const raw = kind === "gray16" ? ["-depth", "16", "-endian", "MSB", "gray:-"] : ["-depth", "8", `${kind}:-`];
  const pin = kind === "gray16" ? ["-define", "png:bit-depth=16", "-define", "png:color-type=0"]
    : kind === "gray" ? ["-define", "png:bit-depth=8", "-define", "png:color-type=0"] : [];
  return ["-size", `${width}x${height}`, ...raw, ...pin, `png:${path}`];
}

/** ImageMagick's coder for a format decided from the bytes, so the decoder never follows a file name. */
function coder(format: string): string {
  return format === "heif" ? "heic" : format;
}

/** Pixel size via ImageMagick, for formats whose header imageSizeFromBytes does not read. */
async function identifySize(bytes: Uint8Array, format: string): Promise<{ width: number; height: number }> {
  const out = (await runMagick([`${coder(format)}:-[0]`, "-auto-orient", "-format", "%w %h", "info:"], bytes)).toString().trim();
  const [w, h] = out.split(/\s+/).map(Number);
  if (!w || !h) throw new RuntimeFailure(`ImageMagick could not read the image size ("${out}")`);
  return { width: w, height: h };
}

interface Pixels { width: number; height: number; data: Uint8Array }

/**
 * Raw pixels of an image (bytes in, never a path, so the format is the one the bytes declared), optionally resized.
 * "nearest" samples without blending, which keeps a flat-colour map's colour ids intact; "smooth" filters.
 */
async function readPixels(img: { bytes: Uint8Array; format: string; width: number; height: number }, kind: "rgb" | "rgba", resize?: { width: number; height: number; filter: "nearest" | "smooth" }): Promise<Pixels> {
  const args = [`${coder(img.format)}:-[0]`, "-auto-orient", ...(kind === "rgb" ? ["-alpha", "off"] : ["-alpha", "set"])];
  if (resize) args.push(resize.filter === "nearest" ? "-sample" : "-resize", `${resize.width}x${resize.height}!`);
  args.push("-depth", "8", `${kind}:-`);
  const width = resize?.width ?? img.width, height = resize?.height ?? img.height;
  const data = new Uint8Array(await runMagick(args, img.bytes));
  const want = width * height * (kind === "rgb" ? 3 : 4);
  if (data.length !== want) throw new RuntimeFailure(`ImageMagick returned ${data.length} bytes for a ${width}x${height} ${kind} read, expected ${want}`);
  return { width, height, data };
}

/** A model output as a readable image: format from its bytes, size from its header. */
async function modelImage(bytes: Uint8Array): Promise<{ bytes: Uint8Array; format: string; width: number; height: number }> {
  const fmt = imageFormatOf(bytes);
  if (!fmt) throw new RuntimeFailure(`the model returned ${bytes.length} bytes that match no image signature`);
  const size = imageSizeFromBytes(bytes) ?? (await identifySize(bytes, fmt.format));
  return { bytes, format: fmt.format, ...size };
}

// ---------------------------------------------------------------------------------------------------------------------
// Inputs: exist, are images by their bytes, and have a known pixel size

async function loadImage(path: string, what: string): Promise<LoadedImage> {
  if (!existsSync(path)) throw new UsageError(`${what} not found: ${path}`);
  if (statSync(path).isDirectory()) throw new UsageError(`${what} is a directory, not an image: ${path}`);
  const bytes = new Uint8Array(readFileSync(path));
  const fmt = imageFormatOf(bytes);
  if (!fmt) throw new UsageError(`${what} ${path} is not an image: its bytes match no PNG, JPEG, WebP, GIF or HEIC signature.`);
  const size = imageSizeFromBytes(bytes) ?? (await identifySize(bytes, fmt.format));
  return { path: resolve(path), bytes, format: fmt.format, mime: fmt.mime, ...size, id: fileId(path) };
}

/** A file's real path (symlinks followed) and its device and inode. */
export function fileId(path: string): FileId {
  const st = statSync(path, { bigint: true });
  return { real: realpathSync(path), dev: st.dev, ino: st.ino };
}

export interface Loaded {
  inputs: LoadedImage[];
  marked?: LoadedImage;
  mask?: LoadedImage;
  normals?: LoadedImage;
  references: LoadedImage[];
  batchLines?: BatchLine[];
  batchImages?: Map<string, LoadedImage>;
}

async function loadAll(plan: Plan): Promise<Loaded> {
  const L: Loaded = { inputs: [], references: [] };
  for (const p of plan.inputs) L.inputs.push(await loadImage(p, "input image"));
  if (plan.marked) L.marked = await loadImage(plan.marked, "--marked image");
  if (plan.maskFile) L.mask = await loadImage(plan.maskFile, "--mask");
  if (plan.normalsMap) L.normals = await loadImage(plan.normalsMap, "--normals map");
  for (const p of plan.references) L.references.push(await loadImage(p, "--reference image"));
  if (plan.batchFile) {
    if (!existsSync(plan.batchFile) || statSync(plan.batchFile).isDirectory()) throw new UsageError(`requests file not found: ${plan.batchFile}`);
    L.batchLines = parseBatchJsonl(readFileSync(plan.batchFile, "utf8"));
    // Paths in the requests file are read relative to the file, so a requests file moves with its images.
    const dir = dirname(resolve(plan.batchFile));
    L.batchImages = new Map();
    for (const line of L.batchLines) {
      for (const p of line.images) if (!L.batchImages.has(p)) L.batchImages.set(p, await loadImage(resolve(dir, p), `image of request "${line.key}"`));
    }
  }
  return L;
}

/** Every file this run loaded: inputs, --marked, --mask, --normals, --reference and every batch line's images. */
export function loadedFiles(L: Loaded): FileId[] {
  const all = [...L.inputs, ...(L.marked ? [L.marked] : []), ...(L.mask ? [L.mask] : []), ...(L.normals ? [L.normals] : []), ...L.references, ...(L.batchImages ? L.batchImages.values() : [])];
  return all.map((i) => i.id);
}

/** True when a PNG's header says it has no alpha channel and it holds no tRNS chunk, so every pixel is opaque. */
export function pngIsOpaqueByHeader(b: Uint8Array): boolean {
  if (b.length < 33) return false;
  const colorType = b[25]!;
  if (colorType !== 0 && colorType !== 2 && colorType !== 3) return false;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let i = 8; i + 8 <= b.length;) {
    const type = String.fromCharCode(b[i + 4]!, b[i + 5]!, b[i + 6]!, b[i + 7]!);
    if (type === "tRNS") return false;
    if (type === "IDAT" || type === "IEND") return true;
    i += 12 + dv.getUint32(i);
  }
  // No IDAT was reached: the file is cut short, so ImageMagick decides (and refuses it).
  return false;
}

/** Whether every pixel is fully opaque: a JPEG or an alpha-free PNG by its header, anything else by ImageMagick. */
async function fullyOpaque(img: LoadedImage): Promise<boolean> {
  if (img.format === "jpeg" || (img.format === "png" && pngIsOpaqueByHeader(img.bytes))) return true;
  const out = (await runMagick([`${coder(img.format)}:-[0]`, "-format", "%[opaque]", "info:"], img.bytes)).toString().trim().toLowerCase();
  if (out !== "true" && out !== "false") throw new RuntimeFailure(`ImageMagick could not say whether the image is opaque ("${out}")`);
  return out === "true";
}

/** Checks that need pixel values, run beside the size checks and before any credential loads. */
async function pixelProblems(plan: Plan, L: Loaded): Promise<string[]> {
  const src = L.inputs[0];
  if (plan.command === "edit" && plan.where && src && !(await fullyOpaque(src))) {
    return [`${src.path} has transparent pixels, and edit --where composites in RGB, so its transparency would be lost. To edit a transparent image, use edit --mask <png> (make the mask with the mask command) or a plain edit.`];
  }
  return [];
}

/** Checks that need pixel sizes, run after the manifest check and before any credential loads. */
function sizeProblems(plan: Plan, L: Loaded): { problems: string[]; warnings: string[] } {
  const problems: string[] = [];
  const warnings: string[] = [];
  const src = L.inputs[0];
  if (plan.command === "edit" && src && (L.mask || plan.where)) {
    const m = L.mask ?? src;
    problems.push(...maskEditProblems(src.width, src.height, m.width, m.height, L.mask ? L.mask.format === "png" : true));
  }
  if (plan.command === "upscale") {
    for (const img of L.inputs) for (const p of upscaleInputProblems(img.width, img.height)) problems.push(`${img.path}: ${p}`);
  }
  if (plan.command === "recompose") {
    const [first, ...rest] = L.inputs;
    for (const img of rest) if (img.width !== first!.width || img.height !== first!.height) problems.push(`recompose needs layers of one pixel size: ${first!.path} is ${first!.width}x${first!.height}, ${img.path} is ${img.width}x${img.height}`);
  }
  if (plan.command === "layers" && src) {
    const near = nearestAspect(src.width, src.height, IMAGE_MODELS[plan.model].aspectRatios);
    if (near.offBy > 0.02) warnings.push(`the source is ${src.width}x${src.height}, ${(near.offBy * 100).toFixed(1)}% away from the nearest supported ratio ${near.ratio}; layers may not register exactly with it`);
  }
  if (plan.command === "relight" && src && L.normals && Math.abs(L.normals.width / L.normals.height - src.width / src.height) > 0.02 * (src.width / src.height)) {
    warnings.push(`the --normals map is ${L.normals.width}x${L.normals.height} and the source ${src.width}x${src.height}: different shapes, so the map is stretched to fit`);
  }
  if (plan.command === "batch" && L.batchLines) {
    for (const line of L.batchLines) {
      for (const p of checkImageRequest(plan.model, batchLineShape(line))) problems.push(`request "${line.key}": ${p}`);
      if (line.task === "upscale") for (const path of line.images) {
        const img = L.batchImages!.get(path)!;
        for (const p of upscaleInputProblems(img.width, img.height)) problems.push(`request "${line.key}" ${path}: ${p}`);
        // A batch line is one request, so it cannot run the upscale command's 2K pass first.
        if (line.size === "8K" && upscalePlan(img.width, img.height, "8K").length > 1) {
          problems.push(`request "${line.key}" ${path}: an 8K upscale needs a 2K-tier input (a long side of at least 4096 px, or more than 2048 patches of 32x32); this one is ${img.width}x${img.height}. Upscale it to 2K first, or use the upscale command, which runs both passes`);
        }
      }
    }
  }
  return { problems, warnings };
}

// ---------------------------------------------------------------------------------------------------------------------
// Outputs: every file lands under --out, named by command, with the extension its bytes call for

export interface OutPlan { root: string; files: string[]; dir: boolean }

function stem(path: string): string {
  const b = basename(path);
  const e = extname(b);
  return e ? b.slice(0, -e.length) : b;
}

function replaceExt(path: string, ext: string): string {
  const e = extname(path);
  return (e ? path.slice(0, -e.length) : path) + ext;
}

/**
 * Why a write to target would land somewhere it must not: the target is a symlink (live or dangling), which would
 * carry the write wherever it points, or it is a file this run loaded (same device and inode, or same real path).
 * Null when nothing is there or what is there is a plain file the run did not load.
 */
export function writeHazard(target: string, loaded: readonly FileId[]): string | null {
  let st;
  try {
    st = lstatSync(target, { bigint: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw e;
  }
  if (st.isSymbolicLink()) return `${target} is a symlink, and ImageOps never writes through one; remove it or choose another --out`;
  const real = realpathSync(target);
  const hit = loaded.find((f) => (f.dev === st.dev && f.ino === st.ino) || f.real === real);
  return hit ? `--out would overwrite the input ${hit.real} (as ${target}); choose another name` : null;
}

/** The names a planned file may end up under: a model's bytes pick their own extension, a local write is always PNG. */
function finalNames(file: string, fromModel: boolean): string[] {
  if (extname(file) === ".json") return [file];
  return fromModel ? [file, ...MODEL_EXTS.map((e) => replaceExt(file, e))] : [replaceExt(file, ".png")];
}

/** Where a run writes. File-like --out (ends in an image extension) is the file; anything else is a directory. */
export function outPlan(plan: Plan, L: Loaded): OutPlan | null {
  if (!plan.out) return null;
  const out = resolve(plan.out);
  const asFile = IMAGE_EXT.test(out);
  const dirFiles = (names: string[]): OutPlan => ({ root: out, files: names.map((n) => join(out, n)), dir: true });
  const single = (defaultName: string): OutPlan => asFile ? { root: dirname(out), files: [out], dir: false } : dirFiles([defaultName]);
  const srcStem = L.inputs[0] ? stem(L.inputs[0].path) : "continued";
  let o: OutPlan;
  switch (plan.command) {
    case "cutout":
      o = plan.subjects.length > 1 ? dirFiles(uniqueSlugs(plan.subjects, "subject").map((s) => `${s}.png`)) : single(`${srcStem}.cutout.png`);
      break;
    case "layers": {
      o = dirFiles([...Array.from({ length: plan.layers.length + 1 }, (_, i) => `layer_${i}.png`), "layers.json"]);
      if (plan.parallax) o.files.push(join(out, "depth-map.png"), join(out, "parallax.json"));
      break;
    }
    case "recompose": o = single("recomposed.png"); break;
    case "mask": o = single(`${srcStem}.mask.png`); break;
    case "segment": o = dirFiles(["map.png", "masks/", "segments.json"]); break;
    case "depth": o = dirFiles(["depth-map.png", "depth-gray16.png", "depth.json"]); break;
    case "normals": o = dirFiles(["normals.png", "normals.json"]); break;
    case "relight": o = single(`${srcStem}.relit.png`); break;
    case "upscale":
      o = L.inputs.length === 1 && asFile ? { root: dirname(out), files: [out], dir: false } : dirFiles(uniqueSlugs(L.inputs.map((i) => stem(i.path)), "image").map((s) => `${s}.${plan.size}.png`));
      break;
    case "edit": {
      o = single(`${srcStem}.edit.png`);
      if (plan.where) o.files.push(replaceExt(o.files[0]!, ".mask.png"));
      break;
    }
    case "batch": o = dirFiles(["<key>.png per result", "results.json"]); break;
    case "forget": return null;
  }
  // Every name a planned file can end up under is checked against the loaded files now, before the network. Names
  // that appear only at run time (segment's per-label masks, layers beyond the count asked) are checked at the write.
  const fromModel = (f: string): boolean => {
    const b = basename(f);
    switch (plan.command) {
      case "cutout": return plan.engine === "native" && !plan.exact;
      case "layers": return /^layer_\d+\.png$/.test(b) || b === "depth-map.png";
      case "segment": return b === "map.png";
      case "depth": return b === "depth-map.png";
      case "normals": return b === "normals.png";
      case "upscale": return true;
      case "edit": return !plan.where;
      default: return false;
    }
  };
  const loaded = loadedFiles(L);
  for (const f of o.files) {
    if (f.includes("<key>") || f.endsWith(sep) || f.endsWith("/")) continue;
    for (const name of finalNames(f, fromModel(f))) {
      const hazard = writeHazard(name, loaded);
      if (hazard) throw new UsageError(hazard);
    }
  }
  return o;
}

/** A write target must resolve (symlinks followed) inside the --out root. */
function assertUnderRoot(root: string, target: string): void {
  const realRoot = realpathSync(root);
  const parent = realpathSync(dirname(target));
  invariant(parent === realRoot || parent.startsWith(realRoot + sep), `refusing to write ${target}: it resolves outside --out (${realRoot})`);
  invariant(!existsSync(target) || !statSync(target).isDirectory(), `refusing to write ${target}: a directory is in the way`);
}

// ---------------------------------------------------------------------------------------------------------------------
// A run: the key, the --out root, and the running totals --json reports

class Run {
  readonly outputs: string[] = [];
  readonly texts: string[] = [];
  readonly interactionIds: string[] = [];
  readonly usage = { thoughtTokens: 0, outputTokens: 0, inputTokens: 0 };
  costUsd = 0;
  /** Requests sent with store: true; --keep allows one, the request whose output is delivered. */
  storedCalls = 0;
  readonly started = Date.now();
  /** Every path this run has written, lower-cased, so no run writes one name twice (or two names one case-folded file). */
  private readonly written = new Set<string>();
  constructor(readonly plan: Plan, readonly apiKey: string, readonly out: OutPlan | null, readonly loaded: readonly FileId[], readonly fetchFn?: typeof fetch) {}

  /**
   * The last check before any write: the target sits under --out, is no symlink, is no file this run loaded, and was
   * not written earlier in this run. A failure here is a broken plan, not a user error, since the plan was checked
   * before the network for every name it could know then.
   */
  guard(target: string): void {
    invariant(this.out, "a write needs --out");
    assertUnderRoot(this.out.root, target);
    const hazard = writeHazard(target, this.loaded);
    invariant(hazard === null, `refusing to write ${target}: ${hazard}`);
    invariant(!this.written.has(target.toLowerCase()), `refusing to write ${target} twice in one run`);
    this.written.add(target.toLowerCase());
  }

  /** Progress lines go to stdout, or to stderr under --json so stdout holds the one JSON object. */
  log(msg: string): void { (this.plan.json ? process.stderr : process.stdout).write(msg + "\n"); }
  warn(msg: string): void { process.stderr.write(`warning: ${msg}\n`); }

  ensureRoot(sub?: string): string {
    invariant(this.out, "this command has no --out to write under");
    const dir = sub ? join(this.out.root, sub) : this.out.root;
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  async call(req: ImageOpRequest, label: string): Promise<GoogleImageResult> {
    invariant(!req.store || this.plan.keep, "a request is stored only under --keep");
    invariant(!req.store || this.storedCalls === 0, "--keep stores one request per run: the one whose output is delivered");
    if (req.store) this.storedCalls++;
    let r: GoogleImageResult;
    try {
      r = await googleImage({ ...req, apiKey: this.apiKey, ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}) });
    } catch (e) {
      throw new RuntimeFailure(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    }
    const cost = imageRunCostUsd(req.model, req.size ?? IMAGE_MODELS[req.model].defaultSize, r.usage.thoughtTokens, r.images.length);
    this.usage.thoughtTokens += r.usage.thoughtTokens;
    this.usage.outputTokens += r.usage.outputTokens;
    this.usage.inputTokens += r.usage.inputTokens;
    if (cost !== undefined) this.costUsd += cost;
    this.log(`   ${label}: ${(r.ms / 1000).toFixed(0)} s, ${r.usage.thoughtTokens} thought tokens, ${cost === undefined ? "price unknown" : `about $${cost.toFixed(3)}`}`);
    if (req.store && r.interactionId) { this.interactionIds.push(r.interactionId); this.log(`Interaction: ${r.interactionId}`); }
    if (r.text) { this.texts.push(r.text); this.log(`   model says: ${r.text.slice(0, 500)}`); }
    return r;
  }

  /** Save bytes the model returned; the extension follows the bytes, never the requested name. */
  saveModelBytes(bytes: Uint8Array, target: string): string {
    const fmt = imageFormatOf(bytes);
    if (!fmt) throw new RuntimeFailure(`the model returned ${bytes.length} bytes that match no image signature; nothing saved`);
    const path = replaceExt(target, fmt.ext);
    if (path !== target) this.warn(`the model returned ${fmt.format.toUpperCase()}, so ${basename(target)} is saved as ${basename(path)}`);
    this.guard(path);
    writeFileSync(path, bytes);
    this.outputs.push(path);
    return path;
  }

  /** Write raw pixels as a PNG through ImageMagick (stdin raw, png: coder on the output, so the name cannot pick a format). */
  async writePixels(target: string, data: Uint8Array, width: number, height: number, kind: "rgb" | "rgba" | "gray" | "gray16"): Promise<string> {
    const channels = { rgb: 3, rgba: 4, gray: 1, gray16: 2 }[kind];
    invariant(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0, `cannot write a ${width}x${height} image`);
    invariant(data.length === width * height * channels, `${kind} buffer holds ${data.length} bytes, expected ${width * height * channels} for ${width}x${height}`);
    const path = replaceExt(target, ".png");
    this.guard(path);
    await runMagick(pixelWriteArgs(kind, width, height, path), data);
    this.outputs.push(path);
    return path;
  }

  writeJson(target: string, value: unknown): string {
    invariant(extname(target) === ".json", `${target} is not a .json name`);
    this.guard(target);
    writeFileSync(target, JSON.stringify(value, null, 2) + "\n");
    this.outputs.push(target);
    return target;
  }

  summary(command: string): Record<string, unknown> {
    return {
      command, outputs: this.outputs,
      ...(this.interactionIds.length ? { interactionId: this.interactionIds[this.interactionIds.length - 1] } : {}),
      ...(this.texts.length ? { text: this.texts.join("\n") } : {}),
      usage: this.usage, costUsd: Number(this.costUsd.toFixed(4)), ms: Date.now() - this.started,
    };
  }
}

/** The model answered in words instead of a map, or said there is nothing to segment. */
function abstained(r: GoogleImageResult): boolean {
  return r.images.length === 0 || /nothing to segment/i.test(r.text);
}

function nothing(what: string, r: GoogleImageResult): NothingMatches {
  return new NothingMatches(`the model found nothing matching ${what}${r.text ? `: "${r.text.slice(0, 500)}"` : ""}`);
}

function rgbOf(p: Pixels): RawRgb {
  return { width: p.width, height: p.height, data: p.data };
}

// ---------------------------------------------------------------------------------------------------------------------
// Commands

/** A binary mask of the described region at the source's exact pixel size. Throws NothingMatches when it is empty. */
async function obtainMask(run: Run, src: LoadedImage, description: string, dilate: number, delivered: boolean): Promise<{ mask: Uint8Array; pixels: number; box: ReturnType<typeof maskExtent>["box"] }> {
  const req = maskRequest(run.plan, src, description);
  const r = await run.call(delivered ? req : auxiliary(req), `mask "${description}"`);
  if (abstained(r)) throw nothing(`"${description}"`, r);
  // Smooth resize, then the decoder's threshold, as the vendor's own decoder does for a binary mask (bilinear in _align_and_resize_mask, mode "binary").
  const map = await readPixels(await modelImage(r.images[0]!.bytes), "rgb", { width: src.width, height: src.height, filter: "smooth" });
  const decoded = decodeBinaryMask(rgbOf(map), {});
  if (decoded.pixels === 0) throw new NothingMatches(`the mask for "${description}" came back empty: the model found nothing matching`);
  const mask = dilate > 0 ? dilateMask(decoded.mask, src.width, src.height, dilate) : decoded.mask;
  return { mask, ...maskExtent(mask, src.width, src.height) };
}

async function cmdCutout(run: Run, L: Loaded): Promise<void> {
  const src = L.inputs[0]!;
  const targets = run.out!.files;
  run.ensureRoot();
  if (run.plan.engine === "rembg") return rembgCut(run, src, targets[0]!);
  if (run.plan.exact) {
    const source = rgbOf(await readPixels(src, "rgb"));
    for (const [i, subject] of run.plan.subjects.entries()) {
      const { mask } = await obtainMask(run, src, subject, 0, true);
      const alpha = run.plan.feather > 0 ? featherMask(mask, src.width, src.height, run.plan.feather) : mask;
      const path = await run.writePixels(targets[i]!, exactCutoutRgba(source, alpha), src.width, src.height, "rgba");
      run.log(`✅ exact cut of "${subject}": ${path}`);
    }
    return;
  }
  const r = await run.call(cutoutRequest(run.plan, src, L.marked), "cutout");
  if (r.images.length === 0) throw nothing(joinList(run.plan.subjects.map((s) => `"${s}"`)), r);
  if (r.images.length !== run.plan.subjects.length) run.warn(`asked for ${run.plan.subjects.length} cut-out(s), the model returned ${r.images.length}; saved in the order returned`);
  r.images.slice(0, targets.length).forEach((img, i) => run.log(`✅ ${run.plan.subjects[i]}: ${run.saveModelBytes(img.bytes, targets[i]!)}`));
}

function rembgBin(): string {
  if (process.env.REMBG_BIN) return process.env.REMBG_BIN;
  return resolve(process.env.HOME ?? homedir(), ".local/bin/rembg");
}

/** Run rembg with an argument array, killed when it outlives timeoutMs. */
export function runRembg(bin: string, args: readonly string[], timeoutMs: number = REMBG_TIMEOUT_MS): Promise<void> {
  return new Promise<void>((resolveFn, rejectFn) => {
    const proc = spawn(bin, [...args], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill("SIGKILL"); }, timeoutMs);
    proc.stderr.on("data", (c: Buffer) => { err += c.toString(); });
    proc.on("error", (e) => { clearTimeout(timer); rejectFn(new RuntimeFailure(`could not run rembg: ${e.message}`)); });
    proc.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolveFn();
      else if (signal && timedOut) rejectFn(new RuntimeFailure(`rembg was stopped after ${Math.round(timeoutMs / 1000)} s (${signal}); run it once by hand so it can download its model, then retry`));
      else if (signal) rejectFn(new RuntimeFailure(`rembg was killed by ${signal}: ${err.trim().slice(0, 500) || "no output"}`));
      else rejectFn(new RuntimeFailure(`rembg exited ${code}: ${err.trim().slice(0, 500)}`));
    });
  });
}

/** The local cut, as RemoveBg.ts calls it: rembg writes a temp file beside the target, never over its input. */
async function rembgCut(run: Run, src: LoadedImage, target: string): Promise<void> {
  const bin = rembgBin();
  if (!existsSync(bin)) throw new RuntimeFailure(`rembg not found at ${bin}. Install: pipx install rembg (or uv tool install rembg), or set REMBG_BIN.`);
  const tmp = replaceExt(target, `.rembg-tmp-${process.pid}.png`);
  run.guard(tmp);
  const started = Date.now();
  await runRembg(bin, ["i", src.path, tmp]).catch((e) => { if (existsSync(tmp)) unlinkSync(tmp); throw e; });
  const bytes = readFileSync(tmp);
  const fmt = imageFormatOf(bytes);
  if (fmt?.format !== "png") { unlinkSync(tmp); throw new RuntimeFailure("rembg wrote something that is not a PNG; nothing saved"); }
  const path = replaceExt(target, ".png");
  run.guard(path);
  renameSync(tmp, path);
  run.outputs.push(path);
  run.log(`✅ rembg cut in ${((Date.now() - started) / 1000).toFixed(1)} s: ${path}`);
}

async function depthPass(run: Run, src: LoadedImage, delivered: boolean): Promise<{ bytes: Uint8Array; depthM: Float32Array; residual: Float32Array; scale: number; preset: string }> {
  const preset = depthPresetName(run.plan);
  const scale = DEPTH_PRESETS[preset].scale;
  const req = depthRequest(run.plan, src);
  const r = await run.call(delivered ? req : auxiliary(req), "depth");
  if (r.images.length === 0) throw new RuntimeFailure(`the model returned no depth map${r.text ? `: ${r.text.slice(0, 300)}` : ""}`);
  // Nearest-neighbour: the rainbow encodes metres by colour, and blending two colours makes a third distance.
  const map = await readPixels(await modelImage(r.images[0]!.bytes), "rgb", { width: src.width, height: src.height, filter: "nearest" });
  const { depthM, residual } = decodeDepth(rgbOf(map), { depthScale: scale, ...(run.plan.clipM !== undefined ? { clipMaxM: run.plan.clipM } : {}) });
  return { bytes: r.images[0]!.bytes, depthM, residual, scale, preset };
}

async function cmdLayers(run: Run, L: Loaded): Promise<void> {
  const src = L.inputs[0]!;
  const dir = run.ensureRoot();
  const asked = run.plan.layers.length + 1;
  const r = await run.call(layersRequest(run.plan, src), "layers");
  if (r.images.length === 0) throw new RuntimeFailure(`the model returned no layers${r.text ? `: ${r.text.slice(0, 300)}` : ""}`);
  if (r.images.length !== asked) run.warn(`asked for ${asked} layers, the model returned ${r.images.length}; all of them are saved and layers.json records the count`);
  const descriptions = ["background, inpainted", ...run.plan.layers];
  const layers: { file: string; description: string; alphaCoverage: number; rgbaAtSource: Uint8Array }[] = [];
  for (const [i, img] of r.images.entries()) {
    const path = run.saveModelBytes(img.bytes, join(dir, `layer_${i}.png`));
    const rgba = await readPixels(await modelImage(img.bytes), "rgba", { width: src.width, height: src.height, filter: "nearest" });
    layers.push({ file: basename(path), description: descriptions[i] ?? "not asked for", alphaCoverage: Number(alphaCoverage(rgba.data).toFixed(4)), rgbaAtSource: rgba.data });
    run.log(`✅ layer ${i} (${descriptions[i] ?? "not asked for"}): ${path}`);
  }
  run.writeJson(join(dir, "layers.json"), {
    source: src.path, size: { width: src.width, height: src.height }, requested: asked, returned: r.images.length,
    layers: layers.map(({ file, description, alphaCoverage: c }) => ({ file, description, alphaCoverage: c })),
  });
  if (!run.plan.parallax) return;
  // The layers are what this command delivers; the depth only orders them.
  const depth = await depthPass(run, src, false);
  run.saveModelBytes(depth.bytes, join(dir, "depth-map.png"));
  const rows = layers.map((l, i) => ({ file: l.file, description: l.description, medianDepthM: medianDepthUnder(depth.depthM, i === 0 ? null : l.rgbaAtSource) }));
  // Far first, nearest last; a layer with no visible pixel has no depth and goes to the back.
  const order = rows.map((row, i) => ({ i, d: row.medianDepthM ?? Number.POSITIVE_INFINITY })).sort((a, b) => b.d - a.d);
  const z = new Map(order.map((o, rank) => [o.i, rank]));
  run.writeJson(join(dir, "parallax.json"), {
    source: src.path, depthPreset: depth.preset, depthScale: depth.scale,
    note: "z runs from 0 (farthest) upward; move layers with a higher z more for parallax",
    layers: rows.map((row, i) => ({ ...row, medianDepthM: row.medianDepthM === null ? null : Number(row.medianDepthM.toFixed(3)), z: z.get(i) })),
  });
}

async function cmdRecompose(run: Run, L: Loaded): Promise<void> {
  run.ensureRoot();
  const target = replaceExt(run.out!.files[0]!, ".png");
  run.guard(target);
  const [first, ...rest] = L.inputs;
  const args = [`${coder(first!.format)}:${first!.path}[0]`];
  for (const layer of rest) args.push(`${coder(layer.format)}:${layer.path}[0]`, "-composite");
  args.push(`png:${target}`);
  await runMagick(args);
  run.outputs.push(target);
  run.log(`✅ recomposed ${L.inputs.length} layers: ${target}`);
}

async function cmdMask(run: Run, L: Loaded): Promise<void> {
  const src = L.inputs[0]!;
  run.ensureRoot();
  const { mask, pixels, box } = await obtainMask(run, src, run.plan.where!, run.plan.dilate ?? 0, true);
  const path = await run.writePixels(run.out!.files[0]!, mask, src.width, src.height, "gray");
  run.log(`✅ mask ${src.width}x${src.height}, ${((pixels / (src.width * src.height)) * 100).toFixed(2)}% covered, box x ${box!.x0}-${box!.x1}, y ${box!.y0}-${box!.y1}: ${path}`);
}

async function cmdSegment(run: Run, L: Loaded): Promise<void> {
  const src = L.inputs[0]!;
  const dir = run.ensureRoot();
  const { legend } = segmentPrompt(run.plan);
  const r = await run.call(segmentRequest(run.plan, src), `segment (${run.plan.mode})`);
  if (abstained(r)) throw nothing("the requested segments", r);
  run.saveModelBytes(r.images[0]!.bytes, join(dir, "map.png"));
  // Nearest-neighbour: each segment is one flat colour, and a blended edge pixel would decode as a different segment.
  const map = rgbOf(await readPixels(await modelImage(r.images[0]!.bytes), "rgb", { width: src.width, height: src.height, filter: "nearest" }));
  const segments: Segment[] = run.plan.mode === "instance" ? decodeInstanceMasks(map) : decodePaletteMasks(map, legend!);
  if (segments.length === 0) throw new NothingMatches("the map decoded to no segment: the model found nothing matching");
  const masksDir = run.ensureRoot("masks");
  const names = uniqueSlugs(segments.map((s) => s.label), "segment");
  const rows = [];
  for (const [i, s] of segments.entries()) {
    invariant(s.mask.length === src.width * src.height, `segment "${s.label}" mask does not match the source size`);
    const path = await run.writePixels(join(masksDir, `${names[i]}.png`), s.mask, src.width, src.height, "gray");
    rows.push({ label: s.label, color: s.color, pixels: s.pixels, box: s.box, file: `masks/${basename(path)}` });
  }
  run.writeJson(join(dir, "segments.json"), { source: src.path, size: { width: src.width, height: src.height }, mode: run.plan.mode, segments: rows });
  run.log(`✅ ${segments.length} segment(s): ${rows.map((x) => `${x.label} (${x.pixels} px)`).join(", ")}`);
}

async function cmdDepth(run: Run, L: Loaded): Promise<void> {
  const src = L.inputs[0]!;
  const dir = run.ensureRoot();
  const d = await depthPass(run, src, true);
  run.saveModelBytes(d.bytes, join(dir, "depth-map.png"));
  const gray = depthToGray16(d.depthM, {});
  await run.writePixels(join(dir, "depth-gray16.png"), gray16Bytes(gray), src.width, src.height, "gray16");
  const stats = depthStats(d.depthM, d.residual);
  run.writeJson(join(dir, "depth.json"), { ...stats, preset: d.preset, steer: run.plan.steer ?? "none", scale: d.scale, clipM: run.plan.clipM ?? null, source: { path: src.path, width: src.width, height: src.height } });
  if (stats.offCurveFrac > 0.2) run.warn(`${(stats.offCurveFrac * 100).toFixed(0)}% of the map's pixels sit off the depth colour curve: it is not a clean depth encoding, so read the metres with care`);
  run.log(`✅ depth ${stats.minM.toFixed(2)} to ${stats.maxM.toFixed(2)} m, median ${stats.medianM.toFixed(2)} m: ${dir}`);
}

async function normalsPass(run: Run, src: LoadedImage): Promise<GoogleImageResult> {
  const r = await run.call(normalsRequest(run.plan, src), "normals");
  if (r.images.length === 0) throw new RuntimeFailure(`the model returned no normal map${r.text ? `: ${r.text.slice(0, 300)}` : ""}`);
  return r;
}

async function cmdNormals(run: Run, L: Loaded): Promise<void> {
  const src = L.inputs[0]!;
  const dir = run.ensureRoot();
  const r = await normalsPass(run, src);
  const bytes = r.images[0]!.bytes;
  if (imageFormatOf(bytes)?.format !== "png") run.warn("the normal map came back lossy (not PNG); its directions carry compression noise");
  run.saveModelBytes(bytes, join(dir, "normals.png"));
  const map = await modelImage(bytes);
  const n = decodeNormals(rgbOf(await readPixels(map, "rgb")));
  run.writeJson(join(dir, "normals.json"), { validFrac: n.validFrac, unitNormFrac: n.unitNormFrac, degenerate: n.degenerate, preset: run.plan.preset ?? "default", steer: run.plan.steer ?? "none", size: { width: map.width, height: map.height }, source: src.path });
  if (n.degenerate) run.warn("the normal map is degenerate (too few valid unit normals); it will not relight well");
  run.log(`✅ normals, ${(n.validFrac * 100).toFixed(1)}% valid: ${dir}`);
}

async function cmdRelight(run: Run, L: Loaded): Promise<void> {
  const src = L.inputs[0]!;
  run.ensureRoot();
  const normalsImg = L.normals ?? (await modelImage((await normalsPass(run, src)).images[0]!.bytes));
  // Nearest-neighbour: blending two directions across an edge makes a short or zero-length normal (left +x and right
  // -x average to nothing), which decodes as a degenerate pixel.
  const nmap = rgbOf(await readPixels(normalsImg, "rgb", { width: src.width, height: src.height, filter: "nearest" }));
  const n = decodeNormals(nmap);
  if (n.degenerate) run.warn("the normal map is degenerate; the relight will look flat");
  const baseRgb = rgbOf(await readPixels(src, "rgb"));
  const lit = relight(baseRgb, n.normals, { direction: run.plan.light!, ...(run.plan.ambient !== undefined ? { ambient: run.plan.ambient } : {}), ...(run.plan.intensity !== undefined ? { intensity: run.plan.intensity } : {}) });
  const path = await run.writePixels(run.out!.files[0]!, lit.data, lit.width, lit.height, "rgb");
  run.log(`✅ relit from ${run.plan.light!.join(",")}: ${path}`);
}

async function cmdUpscale(run: Run, L: Loaded): Promise<void> {
  run.ensureRoot();
  const plans = L.inputs.map((i) => upscalePlan(i.width, i.height, run.plan.size));
  const current: Pick<LoadedImage, "bytes" | "mime">[] = L.inputs.map((i) => ({ bytes: i.bytes, mime: i.mime }));
  const first = plans.flatMap((p, i) => (p.length === 2 ? [i] : []));
  if (first.length) {
    run.log(`8K needs a 2K-tier input: ${first.map((i) => basename(L.inputs[i]!.path)).join(", ")} go to 2K first, then 8K`);
    const r = await run.call(auxiliary(upscaleRequest(run.plan, first.map((i) => current[i]!), "2K")), "upscale to 2K");
    if (r.images.length !== first.length) throw new RuntimeFailure(`the 2K pass returned ${r.images.length} images for ${first.length} inputs`);
    first.forEach((idx, k) => {
      // The next pass sends these bytes back, so their type comes from the bytes, never from the label the vendor gave.
      const bytes = r.images[k]!.bytes;
      const fmt = imageFormatOf(bytes);
      if (!fmt) throw new RuntimeFailure(`the 2K pass returned ${bytes.length} bytes that match no image signature`);
      current[idx] = { bytes, mime: fmt.mime };
    });
  }
  const r = await run.call(upscaleRequest(run.plan, current), `upscale to ${run.plan.size}`);
  if (r.images.length !== L.inputs.length) run.warn(`sent ${L.inputs.length} images, the model returned ${r.images.length}; saved in input order as far as they go`);
  r.images.slice(0, L.inputs.length).forEach((img, i) => run.log(`✅ ${basename(L.inputs[i]!.path)} → ${run.saveModelBytes(img.bytes, run.out!.files[i]!)}`));
}

async function cmdEdit(run: Run, L: Loaded): Promise<void> {
  const src = L.inputs[0];
  run.ensureRoot();
  const target = run.out!.files[0]!;
  if (run.plan.where) {
    // The edit is what this command delivers; the mask is a step toward it.
    const { mask, pixels } = await obtainMask(run, src!, run.plan.where, run.plan.dilate ?? 6, false);
    const maskPath = await run.writePixels(run.out!.files[1]!, mask, src!.width, src!.height, "gray");
    run.log(`   mask for "${run.plan.where}" covers ${((pixels / (src!.width * src!.height)) * 100).toFixed(2)}%: ${maskPath}`);
    const maskImg = { bytes: new Uint8Array(readFileSync(maskPath)), mime: "image/png" };
    const r = await run.call(editRequest(run.plan, src, [], maskImg), "masked edit");
    if (r.images.length === 0) throw new RuntimeFailure("the model returned no edited image");
    const edited = rgbOf(await readPixels(await modelImage(r.images[0]!.bytes), "rgb", { width: src!.width, height: src!.height, filter: "smooth" }));
    const source = rgbOf(await readPixels(src!, "rgb"));
    // shortcut: the composite is RGB, so a transparent source or --background transparent is refused before the network on this path; add an alpha pass when a transparent asset needs a region edit.
    const merged = compositeOutsideMask(source, edited, mask);
    const path = await run.writePixels(target, merged.data, merged.width, merged.height, "rgb");
    run.log(`✅ edited inside the mask, source pixels kept outside it: ${path}`);
    return;
  }
  const r = await run.call(editRequest(run.plan, src, L.references, L.mask ? { bytes: L.mask.bytes, mime: L.mask.mime } : undefined), L.mask ? "masked edit" : "edit");
  if (r.images.length === 0) throw new RuntimeFailure(`the model returned no image${r.text ? `: ${r.text.slice(0, 300)}` : ""}`);
  run.log(`✅ ${run.saveModelBytes(r.images[0]!.bytes, target)}`);
}

async function cmdBatch(run: Run, L: Loaded): Promise<Record<string, unknown>> {
  const plan = run.plan;
  if (plan.batchAction === "submit") {
    const lines = L.batchLines!;
    const items = batchItems(lines, L.batchImages!);
    const name = plan.name ?? `ImageOps ${basename(plan.batchFile!)}`;
    let job: { name: string };
    try { job = await googleBatchSubmit(plan.model, items, name, run.apiKey, run.fetchFn); } catch (e) { throw new RuntimeFailure(e instanceof Error ? e.message : String(e)); }
    const est = batchEstimateUsd(plan.model, lines);
    run.log(`Batch: ${job.name}`);
    run.log(`   ${lines.length} request(s), about $${est?.toFixed(3) ?? "?"} at the batch price plus thought tokens`);
    run.warn("a batch submit is not idempotent: submitting this file again bills again. Check it with: batch status " + job.name);
    if (est !== undefined) run.costUsd += est;
    return { batchName: job.name, requests: lines.length };
  }
  let status;
  try { status = await googleBatchGet(plan.batchName!, run.apiKey, run.fetchFn); } catch (e) { throw new RuntimeFailure(e instanceof Error ? e.message : String(e)); }
  if (plan.batchAction === "status") {
    run.log(`${status.name}: ${status.state}${status.done ? `, ${status.results.length} result(s), ${status.results.filter((x) => x.error).length} failed` : ""}`);
    return { batchName: status.name, state: status.state, done: status.done };
  }
  if (!status.done) throw new RuntimeFailure(`${status.name} is ${status.state}, not finished; run batch status later and fetch when it is done`);
  // The guide and the live API name the states differently, so the client reads a state by its ending.
  if (!batchStateIs(status.state, "SUCCEEDED")) throw new RuntimeFailure(`${status.name} ended ${status.state}; there are no results to fetch`);
  const dir = run.ensureRoot();
  const rows = [];
  // One set of names for the whole fetch, so a fallback name or a key_<n> never lands on another result's file.
  const used = new Set<string>();
  for (const [i, res] of status.results.entries()) {
    // Keys come back from the vendor; one that is not a plain file name is replaced, never used as a path.
    const key = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/.test(res.key) ? res.key : `result-${i + 1}`;
    const stems = uniqueNames(res.images.map((_, k) => (res.images.length > 1 ? `${key}_${k + 1}` : key)), used);
    const files = res.images.map((img, k) => basename(run.saveModelBytes(img.bytes, join(dir, `${stems[k]}.png`))));
    rows.push({ key: res.key, files, ...(res.text ? { text: res.text } : {}), ...(res.error ? { error: res.error } : {}) });
  }
  run.writeJson(join(dir, "results.json"), { batch: status.name, state: status.state, results: rows });
  run.log(`✅ ${rows.length} result(s), ${rows.filter((x) => "error" in x).length} failed: ${dir}`);
  return { batchName: status.name, state: status.state };
}

async function cmdForget(run: Run): Promise<void> {
  let ok: boolean;
  try { ok = await googleDeleteInteraction(run.plan.interactionId!, run.apiKey, run.fetchFn); } catch (e) { throw new RuntimeFailure(e instanceof Error ? e.message : String(e)); }
  if (!ok) throw new RuntimeFailure(`the API did not delete ${run.plan.interactionId}`);
  run.log(`✅ deleted ${run.plan.interactionId} from the vendor's side`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Dry run: the plan, with nothing loaded, called or written

function describeRequest(label: string, req: ImageOpRequest): Record<string, unknown> {
  return {
    label, model: req.model, modelId: imageModelId(req.model), size: req.size ?? null, aspectRatio: req.aspectRatio ?? null,
    thinking: req.thinking ?? null, background: req.background ?? null, mimeType: req.mimeType ?? null, task: req.task ?? null,
    withText: req.withText === true, store: req.store === true, seed: req.seed ?? null, previousInteractionId: req.previousInteractionId ?? null,
    images: (req.images ?? []).map((i) => ({ mimeType: i.mimeType, role: i.role ?? null, bytes: i.bytes.byteLength })),
    prompt: req.prompt ?? null,
  };
}

/** The requests a run would make, built with the real builders; a later step's mask is a stand-in until run time. */
export function plannedRequests(plan: Plan, L: Loaded): { requests: Record<string, unknown>[]; local: string[] } {
  const src = L.inputs[0];
  const stand: Pick<LoadedImage, "bytes" | "mime"> = { bytes: new Uint8Array(0), mime: "image/png" };
  const requests: Record<string, unknown>[] = [];
  const local: string[] = [];
  const add = (label: string, req: ImageOpRequest) => requests.push(describeRequest(label, req));
  switch (plan.command) {
    case "cutout":
      if (plan.engine === "rembg") { local.push(`rembg i ${src!.path} <temp> (binary ${rembgBin()}, ${existsSync(rembgBin()) ? "found" : "NOT FOUND"})`); break; }
      if (plan.exact) {
        plan.subjects.forEach((s) => add(`mask "${s}"`, maskRequest(plan, src!, s)));
        local.push(`each mask resized to ${src!.width}x${src!.height}, thresholded${plan.feather ? `, feathered by a Gaussian of ${plan.feather} px` : ""}; the PNG keeps the source's RGB with the mask as alpha`);
      } else add("cutout", cutoutRequest(plan, src!, L.marked));
      break;
    case "layers":
      add("layers", layersRequest(plan, src!));
      if (plan.parallax) { add("depth (parallax)", auxiliary(depthRequest(plan, src!))); local.push("median depth per layer over alpha > 16; z order nearest last"); }
      break;
    case "recompose": local.push(`magick alpha composite, bottom first: ${L.inputs.map((i) => basename(i.path)).join(" < ")}`); break;
    case "mask": add("mask", maskRequest(plan, src!)); local.push(`resize to ${src!.width}x${src!.height}, threshold${plan.dilate ? `, dilate ${plan.dilate} px` : ""}`); break;
    case "segment": add(`segment (${plan.mode})`, segmentRequest(plan, src!)); local.push(`map resized nearest-neighbour to ${src!.width}x${src!.height}, decoded to one mask per segment`); break;
    case "depth": add("depth", depthRequest(plan, src!)); local.push(`decode at scale ${DEPTH_PRESETS[depthPresetName(plan)].scale}, 16-bit grey at ${src!.width}x${src!.height}`); break;
    case "normals": add("normals", normalsRequest(plan, src!)); break;
    case "relight":
      if (!plan.normalsMap) add("normals", normalsRequest(plan, src!));
      local.push(`relight from ${plan.light!.join(",")}${plan.ambient !== undefined ? `, ambient ${plan.ambient}` : ""}${plan.intensity !== undefined ? `, intensity ${plan.intensity}` : ""}`);
      break;
    case "upscale": {
      const plans = L.inputs.map((i) => upscalePlan(i.width, i.height, plan.size));
      const first = L.inputs.filter((_, i) => plans[i]!.length === 2);
      if (first.length) add("upscale to 2K (8K needs a 2K-tier input)", auxiliary(upscaleRequest(plan, first, "2K")));
      add(`upscale to ${plan.size}`, upscaleRequest(plan, L.inputs));
      break;
    }
    case "edit":
      if (plan.where) {
        add("mask", auxiliary(maskRequest(plan, src!, plan.where)));
        add("masked edit (mask made at run time)", editRequest(plan, src, [], stand));
        local.push(`mask dilated ${plan.dilate ?? 6} px; source pixels composited back outside it`);
      } else add(L.mask ? "masked edit" : "edit", editRequest(plan, src, L.references, L.mask));
      break;
    case "batch":
      if (plan.batchAction === "submit") {
        const items = batchItems(L.batchLines!, L.batchImages!);
        local.push(`submit ${items.length} request(s) to the Batch API, about $${batchEstimateUsd(plan.model, L.batchLines!)?.toFixed(3) ?? "?"} at the batch price plus thought tokens`);
        for (const it of items) local.push(`  ${it.key}: ${it.images?.length ?? 0} image(s), ${it.task ?? "edit"}, ${it.size ?? IMAGE_MODELS[plan.model].defaultSize}${it.prompt ? `: ${it.prompt}` : ""}`);
      } else local.push(`${plan.batchAction} ${plan.batchName}`);
      break;
    case "forget": local.push(`delete stored interaction ${plan.interactionId}`); break;
  }
  return { requests, local };
}

function printDryRun(plan: Plan, L: Loaded, out: OutPlan | null, warnings: string[]): void {
  const { requests, local } = plannedRequests(plan, L);
  const images = [...L.inputs, ...(L.marked ? [L.marked] : []), ...(L.mask ? [L.mask] : []), ...(L.normals ? [L.normals] : []), ...L.references, ...(L.batchImages ? L.batchImages.values() : [])];
  if (plan.json) {
    process.stdout.write(JSON.stringify({
      command: plan.command, dryRun: true, model: plan.model, modelId: requests.length ? imageModelId(plan.model) : null,
      inputs: images.map((i) => ({ path: i.path, width: i.width, height: i.height, mime: i.mime })), requests, local, outputs: out?.files ?? [], warnings,
    }) + "\n");
    return;
  }
  const lines = [`ImageOps dry run: ${plan.command}${plan.batchAction ? ` ${plan.batchAction}` : ""}`];
  if (requests.length) lines.push(`model: ${plan.model} (${imageModelId(plan.model)})`);
  if (images.length) lines.push("inputs:", ...images.map((i) => `  ${i.path}  ${i.width}x${i.height}  ${i.mime}`));
  for (const [k, r] of requests.entries()) {
    const imgs = r.images as { mimeType: string; role: string | null }[];
    lines.push(
      `request ${k + 1}: ${r.label}`,
      `  size ${r.size ?? "-"} · aspect ${r.aspectRatio ?? "-"} · thinking ${r.thinking ?? "-"} · background ${r.background ?? "-"} · mime ${r.mimeType ?? "-"} · task ${r.task ?? "-"} · text ${r.withText} · store ${r.store}${r.seed !== null ? ` · seed ${r.seed}` : ""}${r.previousInteractionId ? ` · continues ${r.previousInteractionId}` : ""}`,
      `  images: ${imgs.length ? imgs.map((i) => i.role ? `${i.mimeType} [${i.role}]` : i.mimeType).join(", ") : "none"}`,
      `  prompt: ${r.prompt ?? "(none)"}`,
    );
  }
  if (local.length) lines.push("local steps:", ...local.map((l) => `  ${l}`));
  if (out) lines.push("outputs (the extension follows the bytes returned):", ...out.files.map((f) => `  ${f}`));
  for (const w of warnings) lines.push(`warning: ${w}`);
  lines.push("Dry run: no credential loaded, no network call, nothing written.");
  process.stdout.write(lines.join("\n") + "\n");
}

// ---------------------------------------------------------------------------------------------------------------------
// Main

function helpText(): string {
  const path = join(import.meta.dir, "ImageOps.help.md");
  return existsSync(path) ? readFileSync(path, "utf8") : `ImageOps <command> <input...> [flags]. Commands: ${COMMANDS.join(", ")}.\n`;
}

/** Load the Google key, only after every check has passed. */
async function loadApiKey(): Promise<string> {
  await import("./LoadSecrets.ts");
  const key = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY;
  if (!key) throw new RuntimeFailure("no Google key: set GOOGLE_API_KEY (or GEMINI_API_KEY) in the secrets file; bun LIFEOS/TOOLS/Secrets.ts has GOOGLE_API_KEY says whether it is there");
  return key;
}

/** Whether a run calls the API (and so needs the key). */
function needsKey(plan: Plan): boolean {
  if (plan.command === "recompose") return false;
  if (plan.command === "cutout" && plan.engine === "rembg") return false;
  if (plan.command === "relight" && plan.normalsMap) return false;
  return true;
}

/**
 * What a run reaches outside itself. The CLI passes nothing, so the key comes from the secrets file and requests go
 * through the global fetch; the tests pass a stand-in fetch and a dummy key so a whole run executes offline.
 */
export interface RunDeps { fetchFn?: typeof fetch; apiKey?: string }

export async function main(argv: readonly string[], deps: RunDeps = {}): Promise<number> {
  let jsonMode = argv.includes("--json");
  try {
    const parsed = parseArgs(argv);
    if (parsed.help) { process.stdout.write(helpText()); return 0; }
    const plan = parsed;
    jsonMode = plan.json;
    const L = await loadAll(plan);
    const shape = requestShape(plan);
    if (shape) {
      const problems = checkImageRequest(plan.model, shape);
      if (problems.length) throw new UsageError(`${plan.command} cannot run on --model ${plan.model}: ${problems.join(" ")}`);
    }
    const { problems, warnings } = sizeProblems(plan, L);
    if (problems.length) throw new UsageError(problems.join("\n"));
    const pixelIssues = await pixelProblems(plan, L);
    if (pixelIssues.length) throw new UsageError(pixelIssues.join("\n"));
    const out = outPlan(plan, L);
    if (plan.dryRun) { printDryRun(plan, L, out, warnings); return 0; }
    for (const w of warnings) process.stderr.write(`warning: ${w}\n`);
    const apiKey = needsKey(plan) ? deps.apiKey ?? (await loadApiKey()) : "";
    const run = new Run(plan, apiKey, out, loadedFiles(L), deps.fetchFn);
    let extra: Record<string, unknown> = {};
    switch (plan.command) {
      case "cutout": await cmdCutout(run, L); break;
      case "layers": await cmdLayers(run, L); break;
      case "recompose": await cmdRecompose(run, L); break;
      case "mask": await cmdMask(run, L); break;
      case "segment": await cmdSegment(run, L); break;
      case "depth": await cmdDepth(run, L); break;
      case "normals": await cmdNormals(run, L); break;
      case "relight": await cmdRelight(run, L); break;
      case "upscale": await cmdUpscale(run, L); break;
      case "edit": await cmdEdit(run, L); break;
      case "batch": extra = await cmdBatch(run, L); break;
      case "forget": await cmdForget(run); break;
    }
    if (plan.json) process.stdout.write(JSON.stringify({ ...run.summary(plan.command), ...extra }) + "\n");
    return 0;
  } catch (e) {
    const code = e instanceof UsageError || e instanceof NothingMatches || e instanceof RuntimeFailure ? e.exitCode : 1;
    const label = e instanceof UsageError ? "usage" : e instanceof NothingMatches ? "nothing matches" : "error";
    process.stderr.write(`${label}: ${e instanceof Error ? e.message : String(e)}\n`);
    if (jsonMode) process.stdout.write(JSON.stringify({ error: e instanceof Error ? e.message : String(e), exitCode: code }) + "\n");
    return code;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
