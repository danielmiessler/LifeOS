/**
 * AnswerFile.ts — keeps a model's answer exactly as the model returned it.
 *
 * A lane tool called with `--slug S` (GeminiSearch, GrokQuery, LocalModel) writes the answer text,
 * unchanged, to MEMORY/WORK/<S>/<lane>-final.txt, the place a Worker.ts run keeps its final message. A Claude wrapper
 * can change the answer while relaying it, so read the file for the model's exact words. Ask.ts keeps
 * the question beside it (<lane>-question.txt), and GeminiSearch its grounding sources (<lane>-sources.txt).
 */
import { lstatSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { invariant } from "../Invariant";

const SLUG = /^[A-Za-z0-9._-]+$/;
const LANE = /^[a-z][a-z0-9-]*$/;
export const ANSWER_PARTS = ["final", "sources", "question"] as const;
export type AnswerPart = (typeof ANSWER_PARTS)[number];

/** Why a `--slug` value is refused, or null when it is usable or absent. Pure. */
export function slugError(slug: string | undefined): string | null {
  if (slug === undefined) return null;
  return SLUG.test(slug) && slug !== "." && slug !== ".." ? null : "--slug takes letters, numbers, dot, underscore or hyphen";
}

/** The path of one kept part, with its slug directory created and proven to be a real directory inside WORK. */
export async function answerPath(slug: string, lane: string, part: AnswerPart = "final", workRoot?: string): Promise<string> {
  invariant(slugError(slug) === null, `an answer slug is charset-checked before it names a directory, got ${slug}`);
  invariant(LANE.test(lane), `an answer lane is a plain lowercase name, got ${lane}`);
  invariant((ANSWER_PARTS as readonly string[]).includes(part), `an answer part is one of ${ANSWER_PARTS.join(", ")}, got ${part}`);
  const { confinedSlugDir } = await import("../CodexProgress"); // loaded only when an answer is kept
  const dir = workRoot === undefined ? confinedSlugDir(slug) : confinedSlugDir(slug, workRoot);
  return join(dir, `${lane}-${part}.txt`);
}

/** Writes `text` byte for byte to <WORK>/<slug>/<lane>-<part>.txt and returns the path. Refuses a slug directory or a target that is not what it seems. */
export async function saveAnswer(slug: string, lane: string, text: string | Uint8Array, workRoot?: string, part: AnswerPart = "final"): Promise<string> {
  const path = await answerPath(slug, lane, part, workRoot);
  let entry: ReturnType<typeof lstatSync> | null = null;
  try { entry = lstatSync(path); } catch { /* nothing there yet */ }
  if (entry && !entry.isFile()) throw new Error(`${path} is not a regular file`); // a symlink planted at the name is never written through
  // An exclusive temp file then a rename: a reader never sees half an answer, and a link swapped in after the check
  // above is replaced by the rename, never written through.
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, text, { flag: "wx" });
  try { renameSync(temp, path); } catch (error: unknown) { try { unlinkSync(temp); } catch { /* already gone */ } throw error; }
  return path;
}

/**
 * Removes what an earlier call kept under this slug and lane (the answer and its sources), before the next call is
 * made: a call that then fails leaves no older answer on disk to be read as its own. Throws when a name is taken by
 * something that is not a file or a link.
 */
export async function clearAnswer(slug: string, lane: string, workRoot?: string): Promise<void> {
  for (const part of ["final", "sources"] as const) {
    const path = await answerPath(slug, lane, part, workRoot);
    let entry: ReturnType<typeof lstatSync> | null = null;
    try { entry = lstatSync(path); } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // nothing kept yet
      throw error; // anything else is not proof of absence
    }
    if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error(`${path} is not a file; the earlier answer could not be cleared`);
    unlinkSync(path); // on a link this removes the link, never its target
  }
}

/**
 * Saves one part and says where on stderr, so stdout stays the answer. Returns whether it was saved: a tool whose save
 * failed still prints the answer, then exits 3, because the caller reads the file and must not mistake a missing one.
 */
export async function keepAnswer(slug: string, lane: string, text: string, part: AnswerPart = "final"): Promise<boolean> {
  try {
    const path = await saveAnswer(slug, lane, text, undefined, part);
    console.error(`${part === "final" ? "answer" : part} saved: ${path}`);
    return true;
  } catch (error: unknown) {
    console.error(`${part === "final" ? "answer" : part} not saved: ${(error as Error).message}`);
    return false;
  }
}

/** The exit code of a call that printed its answer but could not save it. */
export const EXIT_NOT_SAVED = 3;
