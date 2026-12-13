#!/usr/bin/env bun
/**
 * Describe.ts — the YouTube description for a run: summary, chapters (mm:ss from the
 * timeline), the source link, what the post hands the reader to copy (each item in full between dashed lines, under its heading), and the run's links. A voice run names the post it reads instead of "Responding to";
 * a DA-read voice run also says who reads it: the author's AI assistant, in its own voice, reading the author's words verbatim.
 *
 *   bun Describe.ts --run <slug|dir> [--verify]
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { loadLifeosConfig } from "../../../LIFEOS/TOOLS/LifeosConfig.ts";
import { essayKind, parseFrontmatter, type EssayKind } from "./EssayLint.ts";
import { join } from "node:path";
import { COPY_RULE, argValue, copyHeading, ensureDir, hasFlag, isSelfRead, loadScript, loadTimeline, mmss, readJson, resolveRunDir, runPaths, type CopyItem, type Narrator, type Post, type RunMeta, type Script, type Timeline } from "./Lib.ts";

/** A voice run as the description states it: who narrated, whose words they are, and (DA-read) the DA's name. */
export interface VoiceDescription { narrator?: Narrator; author: string; reader?: string; /** The DA reads a post it wrote (run.json label names the DA); `principal` is the user whose assistant it is. */ self?: boolean; principal?: string }

/**
 * The line that says who reads a voice run. A DA-read run: the author's AI assistant reads the author's words in its own
 * voice, verbatim, and writes none of them. A clone run says an AI voice clone of the author reads the author's words.
 * Only the author's own recording gets no line (undefined).
 */
export function narrationLine(voice: VoiceDescription, pointers: readonly CopyItem[] = []): string | undefined {
  const plus = addedPhrase(pointers);
  if (voice.narrator === "clone") {
    if (!voice.author.trim()) throw new Error("a clone-read description needs the author's name");
    return `Narrated by an AI voice clone of ${voice.author.trim()}, reading ${voice.author.trim()}'s own words verbatim from the post${plus}.`;
  }
  if (voice.narrator !== "da") return undefined;
  if (!voice.reader?.trim() || !voice.author.trim()) throw new Error("a DA-read description needs the reader's and the author's names");
  if (voice.self) {
    if (!voice.principal?.trim()) throw new Error("a self-read description needs the user's name (LIFEOS_CONFIG.toml principal.name)");
    return `${voice.reader.trim()}, ${voice.principal.trim()}'s AI assistant, wrote this post and reads it here in its own voice. The words are ${voice.reader.trim()}'s own, read verbatim from the post${plus}.`;
  }
  return plus
    ? `Read aloud by ${voice.reader.trim()}, ${voice.author.trim()}'s AI assistant, in its own voice. The words are ${voice.author.trim()}'s own, read verbatim from the post${plus}; the AI voices the post's words and writes none of them.`
    : `Read aloud by ${voice.reader.trim()}, ${voice.author.trim()}'s AI assistant, in its own voice. The words are ${voice.author.trim()}'s own, read verbatim from the post; the AI voices them and writes none of them.`;
}

const COUNT_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
/**
 * The disclosure's clause for the sentences a run adds (Lib.CopyItem pointers), "" when it adds none:
 * ", plus one added line pointing to the prompt below", ", plus two added lines pointing to the prompt and the command below".
 */
export function addedPhrase(pointers: readonly CopyItem[]): string {
  if (!pointers.length) return "";
  const kinds = [...new Set(pointers.map((p) => p.kind))];
  const things = kinds.map((k) => `the ${k}${pointers.filter((p) => p.kind === k).length > 1 ? "s" : ""}`);
  const count = COUNT_WORDS[pointers.length] ?? String(pointers.length);
  const list = things.length === 1 ? things[0] : `${things.slice(0, -1).join(", ")} and ${things.at(-1)}`;
  return `, plus ${count} added line${pointers.length > 1 ? "s" : ""} pointing to ${list} below`;
}

/** The copy items a run's narration actually points to: those whose added sentence is in Script.json `added`. */
export function pointedItems(script: Script, copyItems: readonly CopyItem[]): CopyItem[] {
  const added = new Set((script.added ?? []).map((a) => a.p));
  return copyItems.filter((i) => added.has(i.added));
}

/** The voice description for a run from run.json and the live names (the DA's name, and the user's name from `principal.name` when the post names no author). */
export function voiceDescription(meta: RunMeta, names: () => { principal: string; da: string } = () => { const c = loadLifeosConfig(); return { principal: c.principal.name, da: c.da.name }; }): VoiceDescription | undefined {
  if (meta.mode !== "voice") return undefined;
  const author = meta.source?.author?.trim();
  const needNames = !author || meta.narrator === "da";
  const n = needNames ? names() : undefined;
  const self = meta.narrator === "da" && isSelfRead(meta.label, n!.da);
  return { narrator: meta.narrator, author: author || n!.principal, ...(meta.narrator === "da" ? { reader: n!.da } : {}), ...(self ? { self, principal: n!.principal } : {}) };
}

/** The run's essay kind from Essay.md frontmatter; a run with no Essay.md (a voice run) is an essay for this purpose. */
export function runKind(essayPath: string): EssayKind {
  return existsSync(essayPath) ? essayKind(parseFrontmatter(readFileSync(essayPath, "utf8")).fm) : "essay";
}

export function chapters(script: Script, timeline: Timeline): { time: string; seconds: number; title: string }[] {
  const starts = new Map(timeline.beats.map((b) => [b.id, b.start]));
  return script.beats.filter((b) => b.chapter).map((b) => {
    const s = starts.get(b.id) ?? 0;
    return { time: mmss(s), seconds: s, title: b.chapter! };
  });
}

/**
 * Each link once, first label kept: a post that links the same page twice (in the body and again in its notes) lists it
 * once. Same page means same URL once a trailing slash goes.
 */
export function uniqueLinks(links: readonly { label: string; url: string }[]): { label: string; url: string }[] {
  const seen = new Set<string>();
  return links.filter((l) => { const key = l.url.replace(/\/+$/, ""); if (seen.has(key)) return false; seen.add(key); return true; });
}

/** An essay-mode run: the DA narrates in a synthesized voice and drafted the argument, so the description says so. */
export const ESSAY_DISCLOSURE = "Narrated in a synthesized AI voice. The author's AI assistant drafted this argument and its script.";

/** An explainer run: the DA narrates in a synthesized voice and wrote the explainer of the source, so the description says so. */
export const EXPLAINER_DISCLOSURE = "Narrated in a synthesized AI voice. The author's AI assistant wrote this explainer and its script from the source.";

/** The disclosure an essay-mode run carries, by its Essay.md kind. */
export function essayDisclosure(kind: EssayKind = "essay"): string { return kind === "explainer" ? EXPLAINER_DISCLOSURE : ESSAY_DISCLOSURE; }

/**
 * What the post hands the reader to copy (Lib.CopyItem), as the description carries it: each item in full, verbatim,
 * under its heading. The narration told the viewer it is here; a viewer cannot copy it from the video.
 */
export function copyBlocks(items: readonly CopyItem[]): string[] {
  return items.flatMap((item) => {
    const text = item.text.trim();
    const swapped = text !== youtubeSafe(text);
    return [copyHeading(item), "", COPY_RULE, "", youtubeSafe(text), "", COPY_RULE, "", ...(swapped ? [BRACKET_NOTE, ""] : [])];
  });
}

/** YouTube's description limits (LIFEOS/TOOLS/YouTubeUpload.ts refuses an upload past either). */
export const YOUTUBE_DESCRIPTION_MAX = 5000;
/**
 * YouTube refuses `<` and `>` anywhere in a description, so an item that holds them (an XML-tagged prompt, `<pkg>`, `->`)
 * carries them as the single angle quotes ‹ and ›, and the description says so under the item (BRACKET_NOTE).
 */
export function youtubeSafe(text: string): string { return text.replace(/</g, "‹").replace(/>/g, "›"); }
export const BRACKET_NOTE = "(YouTube does not allow angle brackets in a description, so ‹ and › stand in for them above: type the real brackets back when you paste.)";
/** The upload rules a description must meet before YouTubeUpload.ts will take it: no angle brackets, at most 5000 characters. */
export function uploadProblems(md: string): string[] {
  const out: string[] = [];
  const bracket = md.search(/[<>]/);
  if (bracket >= 0) out.push(`description holds an angle bracket ("${md.slice(Math.max(0, bracket - 20), bracket + 20).replace(/\n/g, " ")}"); YouTube refuses < and > in a description`);
  if (md.length > YOUTUBE_DESCRIPTION_MAX) out.push(`description is ${md.length} characters; YouTube allows ${YOUTUBE_DESCRIPTION_MAX}`);
  return out;
}

/** The copy items a run's description must carry: Source/post.json `copyItems`, none when the run has no post.json. */
export function runCopyItems(sourceDir: string): CopyItem[] {
  const path = join(sourceDir, "post.json");
  return existsSync(path) ? readJson<Post>(path).copyItems ?? [] : [];
}

export function renderDescription(script: Script, timeline: Timeline, thesis: string, voice?: VoiceDescription, kind: EssayKind = "essay", copyItems: readonly CopyItem[] = []): string {
  const ch = chapters(script, timeline);
  const read = voice && narrationLine(voice, pointedItems(script, copyItems));
  const lines = voice
    ? [thesis.trim(), "", ...(read ? [read, ""] : []), `From the post: ${script.source.title}`, script.source.url, ""]
    : kind === "explainer"
      ? [thesis.trim(), "", EXPLAINER_DISCLOSURE, "", `Explaining: ${script.source.title}${script.source.author ? ` — ${script.source.author}` : ""}`, script.source.url, ""]
      : [thesis.trim(), "", ESSAY_DISCLOSURE, "", `Responding to: ${script.source.title} — ${script.source.author}`, script.source.url, ""];
  lines.push(...copyBlocks(copyItems));
  if (ch.length) { lines.push("Chapters:"); for (const c of ch) lines.push(`${c.time} ${c.title}`); lines.push(""); }
  const links = uniqueLinks(script.links ?? []);
  if (links.length) { lines.push("Links:"); for (const l of links) lines.push(`${l.label}: ${l.url}`); lines.push(""); }
  return lines.join("\n").trimEnd() + "\n";
}

/** `voice` is the run's voice description (a voice run) or undefined (an essay run); both kinds must carry their synthesized-narration disclosure. */
export function verifyDescription(md: string, script: Script, timeline: Timeline, voice?: VoiceDescription, kind: EssayKind = "essay", copyItems: readonly CopyItem[] = []): string[] {
  const problems: string[] = [];
  const disclosure = voice ? narrationLine(voice, pointedItems(script, copyItems)) : essayDisclosure(kind);
  if (disclosure && !md.includes(disclosure)) problems.push("synthesized-narration disclosure missing");
  if (!md.includes(script.source.url)) problems.push("source url missing");
  for (const c of chapters(script, timeline)) if (!md.includes(`${c.time} ${c.title}`)) problems.push(`chapter line missing: ${c.time} ${c.title}`);
  if (!/^00:00 /m.test(md)) problems.push("first chapter must start at 00:00");
  for (const item of copyItems) {
    if (!md.includes(copyHeading(item))) problems.push(`copy item heading missing: ${copyHeading(item)}`);
    if (!md.includes(`${COPY_RULE}\n\n${youtubeSafe(item.text.trim())}\n\n${COPY_RULE}`)) problems.push(`the ${item.kind} after ${item.leadIn} is not in the description in full, verbatim, between its lines (the narration says it is)`);
  }
  problems.push(...uploadProblems(md));
  return problems;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const runArg = argValue(argv, "--run");
  if (!runArg) { console.error("usage: Describe.ts --run <slug|dir> [--verify]"); process.exit(2); }
  const paths = runPaths(resolveRunDir(runArg));
  const script = loadScript(paths.dir);
  const timeline = loadTimeline(paths.dir);
  if (hasFlag(argv, "--verify")) {
    if (!existsSync(paths.description)) { console.log("✗ description.md missing"); process.exit(1); }
    const verifyVoice = existsSync(paths.meta) ? voiceDescription(readJson<RunMeta>(paths.meta)) : undefined;
    const problems = verifyDescription(readFileSync(paths.description, "utf8"), script, timeline, verifyVoice, runKind(paths.essay), runCopyItems(paths.source));
    for (const p of problems) console.log(`✗ ${p}`);
    console.log(problems.length ? "✗ description failed" : "✓ description verified");
    process.exit(problems.length ? 1 : 0);
  }
  const thesis = existsSync(paths.essay) ? String(parseFrontmatter(readFileSync(paths.essay, "utf8")).fm.thesis ?? "") : "";
  const kind = runKind(paths.essay);
  ensureDir(paths.out);
  const voice = existsSync(paths.meta) ? voiceDescription(readJson<RunMeta>(paths.meta)) : undefined;
  const md = renderDescription(script, timeline, thesis || script.title, voice, kind, runCopyItems(paths.source));
  writeFileSync(paths.description, md);
  // Written either way so it can be read; a description YouTube would refuse fails here, not at upload.
  const refused = uploadProblems(md);
  for (const p of refused) console.log(`✗ ${p}`);
  console.log(refused.length ? `✗ ${paths.description} would be refused at upload` : `✓ ${paths.description}`);
  if (refused.length) process.exit(1);
}
