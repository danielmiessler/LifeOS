/**
 * Orchestrator gates. They stop parallel units colliding with each other and stop the
 * system routing around the principal. Each gate is a function over injected readers and writers: the GitHub reader,
 * memory search, the advisor and the comment poster are passed in, so none of it reaches a network from here.
 */
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import { hardenGitArgv } from "../../TOOLS/lib/GitHarden";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import type { ActResult, Operation, Runner } from "./act";
import { listedOptions } from "./advisor-input";
import type { Ledger } from "./ledger";
import { withLeaseLock, pidAlive, type Alive } from "./leases";
import { SLOT_NAME } from "./orchestrate-config";
import { recordRefusal } from "./refusal";
import { lifeosDir } from "./roster";
import { CUT } from "./transcript";
import { answerFor, approvalFor, ownWords, releaseFor, type RulingSource, sameLogin, squash, verifyRuling, type Verified } from "./ruling";
import { LOCKFILE } from "./triage";

export { principalFile, principalLogin, type RulingSource, verifyRuling, type Verified } from "./ruling";

const fleetState = (...parts: string[]) => join(lifeosDir(), "MEMORY", "STATE", "fleet", ...parts);

// ── one-at-a-time resources ─────────────────────────────────────────────────────────────────────────────────

/** A named one-at-a-time resource held by one owner: this Mac's Chrome/Interceptor slot, a test host's token. */
export interface Slot { id: string; name: string; owner: string; pid: number | null; at: string; expiresAt: string; attempt?: number }
export type Acquired = { ok: true; slot: Slot } | { ok: false; heldBy: Slot };

export const slotsPath = (): string => fleetState("slots.json");
export const LONGEST_SLOT_MS = 6 * 3_600_000;

/** The slots still held: unexpired, and the holder process alive (a null pid holds until expiry only). Pure given `alive`. */
export function liveSlots(all: Slot[], nowMs: number, alive: Alive = pidAlive): Slot[] {
  return all.filter((s) => nowMs < Date.parse(s.expiresAt) && (s.pid === null || alive(s.pid)));
}

export function readSlots(path = slotsPath()): Slot[] {
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as { slots?: Slot[] };
    return Array.isArray(v.slots) ? v.slots : [];
  } catch { return []; }
}

function writeSlots(path: string, slots: Slot[]): void {
  invariant(new Set(slots.map((s) => s.name)).size === slots.length, "a slot has at most one holder");
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify({ slots }, null, 1) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

/** Take the slot for `owner`, or say who holds it. Under the placement-lease lock, so two callers never both win. */
export function acquireSlot(name: string, o: { owner: string; ttlMs: number; pid?: number | null; nowMs?: number; alive?: Alive; path?: string; attempt?: number }): Acquired {
  invariant(SLOT_NAME.test(name), `slot name ${JSON.stringify(name)} is not a short lowercase label`);
  invariant(o.owner.trim() !== "", "a slot is held by a named owner");
  invariant(Number.isFinite(o.ttlMs) && o.ttlMs > 0 && o.ttlMs <= LONGEST_SLOT_MS, "a slot expires within six hours");
  const path = o.path ?? slotsPath();
  const nowMs = o.nowMs ?? Date.now();
  return withLeaseLock(path, () => {
    const held = liveSlots(readSlots(path), nowMs, o.alive);
    const taken = held.find((s) => s.name === name);
    if (taken) { writeSlots(path, held); return { ok: false as const, heldBy: taken }; }
    const slot: Slot = { id: randomUUID(), name, owner: o.owner, pid: o.pid === undefined ? process.pid : o.pid, at: new Date(nowMs).toISOString(), expiresAt: new Date(nowMs + o.ttlMs).toISOString() };
    if (o.attempt !== undefined) slot.attempt = o.attempt;
    writeSlots(path, [...held, slot]);
    return { ok: true as const, slot };
  });
}

/** Give the slot back. Only its owner may; a slot already expired or released is a no-op returning false. */
export function releaseSlot(id: string, owner: string, path = slotsPath()): boolean {
  return withLeaseLock(path, () => {
    const all = readSlots(path);
    const slot = all.find((s) => s.id === id);
    if (!slot) return false;
    if (slot.owner !== owner) throw new Error(`slot ${slot.name} is held by ${slot.owner}, not ${owner}`);
    writeSlots(path, all.filter((s) => s.id !== id));
    return true;
  });
}

/** Wait for the slot instead of sharing it. Gives up with the holder named once `timeoutMs` has passed. */
export async function awaitSlot(name: string, o: { owner: string; ttlMs: number; timeoutMs: number; pollMs?: number; pid?: number | null; alive?: Alive; path?: string; now?: () => number; sleep?: (ms: number) => Promise<unknown> }): Promise<Acquired> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? Bun.sleep;
  const deadline = now() + o.timeoutMs;
  for (;;) {
    const got = acquireSlot(name, { ...o, nowMs: now() });
    if (got.ok || now() >= deadline) return got;
    await sleep(o.pollMs ?? 250);
  }
}

// ── overlap with open PRs ───────────────────────────────────────────────────────────────────────────────────

export interface OpenPr { number: number; url: string; headRef: string; headSha: string; files: string[]; unreadable?: boolean }
/** The GitHub reader the caller injects: every open PR in the repo with its files and its head right now. */
export type OpenPrReader = () => Promise<OpenPr[]>;
export interface Candidate { files: string[]; patch?: string }
/**
 * `stack`: build on the PR's head; `base` is that head's commit and `branch` the name a PR built on it targets.
 * `clean`: open PRs cleared by a merge check or sharing only regenerable lockfiles before a patch exists.
 */
export type Overlap =
  | { decision: "build"; clean?: OpenPr[] }
  | { decision: "skip"; pr: OpenPr; reason: string }
  | { decision: "stack"; pr: OpenPr; base: string; branch: string; reason: string; clean?: OpenPr[] }
  | { decision: "hold"; prs: OpenPr[]; reason: string };
export type Git = (args: string[], o?: { cwd: string; env?: Record<string, string>; input?: string }) => Promise<{ code: number; stdout: string }>;

/** git with every repo-named program off. A non-zero exit is a result (merge-tree uses 1 for conflicts); a git that cannot start throws. */
export const runGit: Git = (args, o) => new Promise((resolve, reject) => {
  const [file, ...argv] = hardenGitArgv(["git", ...args], ["commit.gpgsign=false"]);
  const child = execFile(file, argv, { cwd: o?.cwd, env: { ...process.env, ...o?.env }, maxBuffer: 256 * 1024 * 1024 }, (err, stdout) => {
    if (!err) return resolve({ code: 0, stdout });
    const code = (err as NodeJS.ErrnoException & { code?: unknown }).code;
    typeof code === "number" ? resolve({ code, stdout }) : reject(err);
  });
  if (o?.input !== undefined) child.stdin?.end(o.input);
});

const tidy = (p: string) => p.replace(/^\.\//, "");
const FLEET_IDENT = { GIT_AUTHOR_NAME: "fleet", GIT_AUTHOR_EMAIL: "fleet@localhost", GIT_COMMITTER_NAME: "fleet", GIT_COMMITTER_EMAIL: "fleet@localhost" };

/** The candidate patch as a commit on `base`, built in a scratch index so the working tree and refs are never touched. */
async function candidateCommit(git: Git, cwd: string, base: string, patch: string): Promise<{ commit: string; files: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), "fleet-candidate-"));
  const env = { GIT_INDEX_FILE: join(dir, "index"), ...FLEET_IDENT };
  const step = async (args: string[]) => {
    const r = await git(args, { cwd, env });
    if (r.code !== 0) throw new Error(`git ${args[0]} failed (exit ${r.code}); the candidate patch does not apply to ${base}`);
    return r.stdout;
  };
  try {
    await step(["read-tree", base]);
    const file = join(dir, "candidate.patch");
    writeFileSync(file, patch, { mode: 0o600 });
    await step(["apply", "--cached", "--whitespace=nowarn", "--", file]);
    const tree = (await step(["write-tree"])).trim();
    const commit = (await step(["commit-tree", tree, "-p", base, "-m", "fleet candidate"])).trim();
    return { commit, files: (await step(["diff-tree", "-r", "--no-renames", "--name-only", "-z", base, commit])).split("\0").filter(Boolean) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The commit `rev` names in `cwd`, or null when this clone does not hold it. */
export async function commitIn(git: Git, cwd: string, rev: string): Promise<string | null> {
  const r = await git(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { cwd });
  return r.code === 0 ? r.stdout.trim() : null;
}

export async function prHeadIn(git: Git, cwd: string, pr: Pick<OpenPr, "number" | "headSha">, runner?: Runner) {
  const local = await commitIn(git, cwd, pr.headSha);
  if (local || !runner) return local;
  // Pull refs include forks. Only the SHA paired with the file list can authorize a build.
  try { await runner("git", ["fetch", "--quiet", "origin", `refs/pull/${pr.number}/head`], cwd); }
  catch { return null; }
  return commitIn(git, cwd, pr.headSha);
}

/** How `commit` merges with an open PR's `head`, both held in `cwd`: cleanly, in conflict, or already carried by the head. */
export async function mergeWith(git: Git, cwd: string, commit: string, head: string, paths: ReadonlySet<string>): Promise<"clean" | "conflict" | "carried"> {
  const merged = await git(["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", commit, head], { cwd });
  const [tree, ...conflicts] = merged.stdout.split("\0");
  if (merged.code === 1) {
    // A stale PR can conflict with main alone. A runner that lost the conflict list cannot clear it.
    if (!conflicts.some(Boolean) || conflicts.some(file => paths.has(file))) return "conflict";
    return "clean";
  }
  if (merged.code !== 0) throw new Error(`git merge-tree against ${head.slice(0, 12)} failed (exit ${merged.code})`);
  const headTree = (await git(["rev-parse", `${head}^{tree}`], { cwd })).stdout.trim();
  return tree!.trim() === headTree ? "carried" : "clean";
}

/** Without a patch, only the expected files can identify conflicts. A patch can also reveal unexpected overlap. */
export async function checkOverlap(candidate: Candidate, o: { repoDir: string; base: string; openPrs: OpenPrReader; git?: Git; runner?: Runner }): Promise<Overlap> {
  const git = o.git ?? runGit;
  const prs = await o.openPrs();
  const unreadable = prs.filter(pr => pr.unreadable);
  if (unreadable.length && (candidate.files.length || candidate.patch)) {
    return { decision: "hold", prs: unreadable, reason: `cannot verify changed files for ${unreadable.map(pr => `#${pr.number}`).join(", ")}` };
  }
  let built: { commit: string; files: string[] } | null = null;
  if (candidate.patch !== undefined) {
    const base = await commitIn(git, o.repoDir, o.base);
    if (base === null) throw new Error(`${o.base} is not a commit in ${o.repoDir}`);
    built = await candidateCommit(git, o.repoDir, base, candidate.patch);
  }
  const patched = new Set(built?.files);
  const uncovered = new Set(candidate.files.map(tidy).filter(file => !patched.has(file)));
  const paths = new Set([...patched, ...uncovered]);
  const conflicting: OpenPr[] = [];
  const unchecked: OpenPr[] = [];
  const clean: OpenPr[] = [];
  for (const pr of prs) {
    if (!built) {
      const shared = pr.files.filter(file => uncovered.has(tidy(file)));
      if (!shared.length) continue;
      if (shared.every(file => LOCKFILE.test(file))) {
        // The ledger still reserves these paths until dispatch clears the open PR.
        clean.push(pr);
        continue;
      }
    }
    const head = await prHeadIn(git, o.repoDir, pr, o.runner);
    if (head === null) { unchecked.push(pr); continue; }
    if (!built) { conflicting.push(pr); continue; }
    const merged = await mergeWith(git, o.repoDir, built.commit, head, paths);
    // A partial handback cannot clear an expected path it never changed.
    const incomplete = pr.files.some(file => uncovered.has(tidy(file))) || (merged === "carried" && uncovered.size > 0);
    if (merged === "conflict" || incomplete) conflicting.push(pr);
    else if (merged === "carried") return { decision: "skip", pr, reason: `#${pr.number} already carries this change` };
    else clean.push(pr);
  }
  if (unchecked.length) return { decision: "hold", prs: unchecked, reason: `head of ${unchecked.map((p) => `#${p.number}`).join(", ")} is not in this clone, so the overlap cannot be checked` };
  if (!conflicting.length) return { decision: "build", ...(clean.length && { clean }) };
  const [only] = conflicting;
  if (only && conflicting.length === 1 && only.headRef.startsWith("fleet/")) {
    // Without main's newer changes, the head can lack the very code the unit is about.
    const missing = await git(["diff", "--name-only", "-z", `${only.headSha}...${o.base}`, "--", ...paths], { cwd: o.repoDir, env: { GIT_LITERAL_PATHSPECS: "1" } });
    if (missing.code !== 0) throw new Error(`git diff against ${only.headSha.slice(0, 12)} failed (exit ${missing.code})`);
    const newer = missing.stdout.split("\0").filter(Boolean);
    if (newer.length) return { decision: "hold", prs: [only], reason: `main has newer changes to ${newer.join(", ")} that #${only.number}'s branch lacks; wait for it to merge or take main in` };
    return { decision: "stack", pr: only, base: only.headSha, branch: only.headRef, reason: `edits the same lines as #${only.number}; build on its head`, ...(clean.length && { clean }) };
  }
  return { decision: "hold", prs: conflicting, reason: `edits the same lines as ${conflicting.map((p) => `#${p.number}`).join(", ")}; wait for ${conflicting.length === 1 ? "it" : "them"} to merge` };
}

// ── the principal's own words ───────────────────────────────────────────────────────────────────────────────

/** Run `run` only on a verified ruling; otherwise hold it, and nothing runs. */
export async function actOnRuling<T>(quote: string, sources: RulingSource[], run: (v: Extract<Verified, { verified: true }>) => Promise<T>, principal?: string): Promise<{ acted: true; result: T } | { acted: false; held: true; reason: string }> {
  const v = verifyRuling(quote, sources, principal);
  return v.verified ? { acted: true, result: await run(v) } : { acted: false, held: true, reason: v.reason };
}

// ── refusals park for the principal ─────────────────────────────────────────────────────────────────────────

/** An action a permission check or classifier refused: stop it, record it by fingerprint and park the unit. act.ts then refuses it for everyone. */
export function parkRefusal(ledger: Ledger, key: string, op: Operation, why: { source: "permission" | "classifier"; reason: string }): Promise<string> {
  return recordRefusal(ledger, key, op, `${why.source}: ${why.reason}`);
}

/**
 * Lift a refusal on the principal's yes to that very action, found verbatim in their own words: the quote must name the
 * action, its repo and its target and say yes, and the sentence it stands in must not say no. Every unit parked on it is released.
 */
export async function approveRefusal(ledger: Ledger, fp: string, quote: string, sources: RulingSource[], principal?: string): Promise<{ approved: true; keys: string[] } | { approved: false; reason: string }> {
  const waiting = (await ledger.list()).filter((u) => u.refusals?.[fp] && !u.refusals[fp].permit);
  if (!waiting.length) return { approved: false, reason: "no refusal of that action is waiting" };
  const approval = approvalFor(fp, waiting[0]!.refusals![fp]!, quote, sources, principal);
  if (!approval.ok) return { approved: false, reason: approval.reason };
  for (const u of waiting) await ledger.permit(u.key, approval.ruling);
  return { approved: true, keys: waiting.map((u) => u.key) };
}

// ── questions for the principal ─────────────────────────────────────────────────────────────────────────────

export interface IssueComment { author: string; body: string; url: string }
export const questionsFile = (env: NodeJS.ProcessEnv = process.env): string => env.FLEET_QUESTIONS ?? fleetState("questions.jsonl");

export interface QuestionDeps {
  ledger: Ledger;
  issueUrl: string;
  principal: string;
  readComments(): Promise<IssueComment[]>;
  /** The principal's words outside the issue: transcript lines and the ISA. */
  readSources(): Promise<RulingSource[]>;
  /** Shared memory. Each hit is the principal's words it rests on; one answers only when its `quote` verifies, and the answer is that quote. */
  searchMemory(question: string, issueUrl: string): Promise<{ quote: string } | { quote: string; source: string }[] | null>;
  /** The configured advisor for judgment calls; absent when none is configured, and then the question goes to the principal.
   * A plain string is private guidance. Configured commands return a decision for the issue. */
  advise?(question: string, issueUrl: string): Promise<string | { decision: string } | null>;
  /** Posts through act.ts, so policy gates the comment. */
  post(op: Operation): Promise<ActResult>;
  questionsPath?: string;
}

export type Asked =
  | { status: "answered"; via: "ledger" | "memory" | "advisor-text" | "advisor"; answer: string }
  | { status: "resumed"; quote: string }
  | { status: "parked"; ref: string; posted: boolean }
  | { status: "held"; reason: string };

export const MONITOR_PR = "keep monitoring this PR and resume when its hold clears or its head changes";
const monitorKey = "keep monitoring this PR without another repair on this head";
const proceed = " How should Fleet proceed?";
const askThePrincipal = "ask the principal";

// Posted questions and their answers keep the original option as part of their ledger key.
export function questionId(question: string): string {
  const key = squash(question).toLowerCase()
    .replace(`${proceed} a) ${MONITOR_PR}`.toLowerCase(), `${proceed} a) ${monitorKey}`.toLowerCase());
  return createHash("sha256").update(key).digest("hex").slice(0, 12);
}
const questionMarker = (ref: string) => `<!-- fleet-question:${ref} -->`;
const answerMarker = (ref: string) => `<!-- fleet-answer:${ref} -->`;
const answerTag = (ref: string) => new RegExp(`\\banswer\\s+${ref}\\b\\s*:?`, "i");
const asSources = (comments: IssueComment[]): RulingSource[] => comments.map((c) => ({ kind: "issue-comment", author: c.author, text: c.body, url: c.url }));
const quoted = (text: string) => text.trim().split(/\r\n?|\n/).map((l) => `> ${l}`).join("\n");
const quotedPart = (body: string) => squash(body.split("\n").filter((l) => /^\s*>/.test(l)).map((l) => l.replace(/^\s*>\s?/, "")).join("\n")).toLowerCase();

// The adapter prints the option on its first line and may append a confidence report.
function listedChoice(decision: string, options: readonly string[], labels = true) {
  const first = squash(decision.split(/\r?\n/)[0]!).toLowerCase();
  // A space can start a sentence ("A lot"), and a dot can start a file extension ("A.ts").
  const label = labels && /^(?:\(([a-z])\)(?=[.):,\s]|$)|([a-z])(?=[):,]|\.(?:\s|$)|$))/.exec(first);
  if (label) return options[(label[1] ?? label[2])!.charCodeAt(0) - 97];
  const normalize = (text: string) => text.toLowerCase().replace(/[\p{P}\s]+$/u, "");
  const reply = normalize(first);
  return options.find(text => {
    const choices = text === MONITOR_PR ? [text, monitorKey] : [text];
    return choices.some(choice => reply === normalize(choice));
  });
}

export function escalationQuestion(reason: string, options: readonly string[], defer = askThePrincipal) {
  return [squash(reason) + proceed,
    ...[...options, defer].map((text, i) => String.fromCharCode(97 + i) + ") " + text)].join("\n");
}

// Parked questions have lost their line breaks. Recover the original list, including the manual choice.
function principalOptions(question: string) {
  const text = squash(question);
  const split = text.lastIndexOf(proceed);
  if (split < 0) return;
  const tail = text.slice(split + proceed.length);
  if (!tail.startsWith(" a) ")) return;
  return listedOptions(tail.replace(/ ([a-z]\) )/g, "\n$1"))?.options;
}

// A box alias can be a single ordinary word. Publish only Fleet's categories and choices, even on a parked repost.
function publicQuestion(question: string, ref: string) {
  if (question.endsWith(" How should the PR repair proceed?"))
    return `The PR repair failed again (${ref}). How should the PR repair proceed?`;
  const split = question.lastIndexOf(proceed);
  if (split < 0 || !/^\s+a\) /.test(question.slice(split + proceed.length))) return question;
  const reason = stopCause(question.slice(0, split));
  const summary = /^Merge queue hold on /i.test(reason) ? "The merge queue is on hold"
    : /^https:\/\/github\.com\/.*\/pull\/\d+ (?:held|stalled) /i.test(reason) ? "The PR is stalled"
    : /fail[- ]before/i.test(reason) ? "The build lacks fail-before proof"
    : /no builder lane left/i.test(reason) ? "No builder lane is available"
    : /quality run/i.test(reason) ? "Quality checks could not finish"
    : "The build failed";
  return `${summary} (${ref}).${question.slice(split)}`;
}

export async function askEscalation(key: string, reason: string, options: readonly string[], d: QuestionDeps, defer?: string) {
  const question = escalationQuestion(reason, options, defer);
  const result = await askPrincipal(key, question, { judgment: true, options }, d);
  const decision = result.status === "answered" ? result.answer : result.status === "resumed" ? result.quote : undefined;
  return { ref: questionId(question), choice: decision ? listedChoice(decision, options) : undefined };
}

async function replyTo(ref: string, question: string, comments: IssueComment[], d: QuestionDeps, options?: readonly string[]) {
  const asked = comments.findIndex((c) => c.body.includes(questionMarker(ref)));
  const questions = [question, publicQuestion(question, ref)].map(q => squash(q).toLowerCase());
  let unmatched = false;
  for (let i = asked + 1; i < comments.length; i++) {
    const c = comments[i]!;
    if (!sameLogin(c.author, d.principal)) continue;
    const words = ownWords(c.body).trim();
    const tagged = answerTag(ref).exec(words)?.index === 0;
    if (!tagged && !(asked >= 0 && questions.some(q => quotedPart(c.body).includes(q)))) continue;
    const answer = tagged ? words.replace(answerTag(ref), "").trim() : words;
    if (!answer) continue;
    // Words on both sides of a quote are not one answer, so a clear reply further down still counts.
    const split = answer.includes(CUT);
    if (!split && (!options || listedChoice(answer, options))) return { answer, unmatched };
    unmatched = true;
    const marker = `<!-- fleet-unmatched:${ref}:${questionId(c.url || String(i))} -->`;
    if (!comments.some(comment => comment.body.includes(marker))) {
      const why = split ? "That reply has quoted text in the middle, so it can't be read as one answer. Please reply again without the quote"
        : "That reply matched no option. Please reply with the option letter";
      const body = `${why}, starting with \`answer ${ref}:\`.\n\n${marker}`;
      await d.post({ action: "comment", issueUrl: d.issueUrl, body });
    }
  }
  return { answer: null, unmatched };
}

/** Sets a reviewer's own words apart from the cause of a stop, so they cannot be read as the cause. */
export const OPEN_FINDINGS = " Open review findings: ";
/** Sets the builder's own report apart from the cause of a stop, for the same reason. */
export const BUILD_REPORT = "the run handed back no patch. The build reported: ";
export const stopCause = (reason: string) => reason.split(OPEN_FINDINGS)[0]!.split(BUILD_REPORT)[0]!;

/** Resume a parked unit on a verified answer, quoted verbatim on the issue first. Anything less leaves the unit parked. An off-limits release question needs an affirmative release. */
async function settle(key: string, ref: string, quote: string, comments: IssueComment[], d: QuestionDeps, options?: readonly string[], option?: string): Promise<Asked> {
  const choice = option === undefined ? undefined : /^[a-z]$/.test(option) ? options?.[option.charCodeAt(0) - 97] : undefined;
  if (option !== undefined && !choice) return { status: "held", reason: options ? `the question has no option ${option}` : "the question has no listed options" };
  const accepts = choice && options ? (words: string) => {
    const reply = words.replace(/[*_`]+/g, "").trim();
    // A reply can repeat the question first ("q: Retry it? A: yes"). All of its answer must be a plain yes or this option, so an
    // answer in other words, or one followed by a second question, is held.
    if (/^q(?:uestion)?\s*:/i.test(reply)) {
      if ((reply.match(/(?:^|\s)(?:q(?:uestion)?|a(?:nswer)?)\s*:/gi)?.length ?? 0) > 2) return false;
      const answer = /^q(?:uestion)?\s*:[^?]*\?\s*a(?:nswer)?\s*:\s*([^?]+)$/i.exec(reply)?.[1];
      const said = squash(answer ?? "").replace(/[\s.!]+$/, "");
      const label = /^(?:option\s+)?\(?([a-z])\)?$/i.exec(said)?.[1]?.toLowerCase();
      return label ? label === option : /^(?:yes|yep|yeah|ok|okay|sure|correct)(?:,? please)?$/i.test(said) || listedChoice(said, options, false) === choice;
    }
    // "a" before a space can be the article and "I" the pronoun, so only b to h count there without the word "option".
    const letter = /^\(?(?:option\s+\(?(?=[a-z](?![\w'’]))|\(?(?=[b-h]\s|[a-z](?:[^\w\s'’]|\s*$)))([a-z])/i.exec(reply)?.[1]?.toLowerCase();
    // A reply that names two options says nothing certain, so it is held.
    const named = [...letter ? [letter] : [], ...[...reply.matchAll(/\boption\s+\(?([a-hj-z])(?![\w'’])/gi)].map(m => m[1]!.toLowerCase())];
    if (named.some(l => l !== option)) return false;
    return letter ? true : (listedChoice(reply, options) ?? choice) === choice;
  } : undefined;
  if (accepts && !accepts(quote)) return { status: "held", reason: "the words name another option" };
  if (options && !choice && !listedChoice(quote, options)) return { status: "held", reason: "Reply with the option letter, or name the option the words mean with --option" };
  const sources = [...asSources(comments), ...await d.readSources()];
  const release = (await d.ledger.get(key))?.parked?.some(p => p.ref === ref && p.release);
  const answer = release ? releaseFor(ref, key, quote, sources, d.principal) : answerFor(ref, quote, sources, d.principal, !!options, accepts);
  if (!answer.ok) return { status: "held", reason: answer.reason };
  const said = answer.ruling.quote;
  const onIssue = comments.some((c) => sameLogin(c.author, d.principal) && squash(ownWords(c.body)).includes(squash(said)));
  if (!onIssue || choice) {
    const taken = choice ? `Taken as: ${option}) ${choice}\n\n` : "";
    const posted = await d.post({ action: "comment", issueUrl: d.issueUrl, body: `Principal's ruling, verbatim:\n\n${quoted(quote)}\n\n${taken}${answerMarker(ref)}` });
    if (!posted.allow) return { status: "held", reason: "the answer could not be quoted on the issue" };
  }
  await d.ledger.resume(key, answer.ruling, choice);
  return { status: "resumed", quote: said };
}

/** Serialize duplicate asks without making unrelated units wait on an advisor command. */
async function oneAtATime<T>(path: string, run: () => Promise<T>): Promise<T> {
  mkdirSync(dirname(path), { recursive: true });
  for (;;) {
    const lock = tryKernelLock(`${path}.lock`);
    if (lock.status === "unavailable") throw new Error(`Kernel lock unavailable for ${path}`);
    if (lock.status === "busy") { await Bun.sleep(5); continue; }
    try { return await run(); } finally { lock.release(); }
  }
}

/** The question's line in the questions file, written once. It goes before the comment, so the principal has it whether or not the comment posts. */
function noteQuestion(path: string, row: { key: string; ref: string; question: string; issue: string }): void {
  let text = "";
  try { text = readFileSync(path, "utf8"); } catch { /* no questions yet */ }
  const noted = text.split("\n").some((line) => {
    try { const r = JSON.parse(line); return r.key === row.key && r.ref === row.ref; } catch { return false; }
  });
  if (!noted) appendFileSync(path, JSON.stringify({ at: new Date().toISOString(), ...row }) + "\n");
}

export function advisorDeferred(decision: string) {
  const first = decision.trim().split(/\r?\n/, 1)[0]!;
  const choice = squash(first.replace(/\p{P}+/gu, " ")).toLowerCase();
  return choice === "defer" || choice === askThePrincipal;
}

async function consultAdvisor(key: string, ref: string, question: string, d: QuestionDeps, options?: readonly string[]): Promise<Asked | null> {
  let advice: Awaited<ReturnType<NonNullable<QuestionDeps["advise"]>>>;
  try { advice = await d.advise?.(question, d.issueUrl) ?? null; } catch { return null; }
  if (!advice) return null;
  const decision = typeof advice === "string" ? advice : advice.decision;
  const published = options ? listedChoice(decision, options) : decision;
  if (!published?.trim() || advisorDeferred(decision)) return null;
  if (typeof advice === "string" && !options) return { status: "answered", via: "advisor-text", answer: advice };

  const body = `**Question**\n\n${quoted(publicQuestion(question, ref))}\n\n**Advisor's call**\n\n${quoted(published)}`;
  const posted = await d.post({ action: "comment", issueUrl: d.issueUrl, body }).catch(() => null);
  if (!posted) return null;
  if (!posted.allow) return posted.reason === "refused" ? { status: "held", reason: posted.why } : null;
  await d.ledger.recordAdvice(key, ref, question, decision);
  return { status: "answered", via: "advisor", answer: decision };
}

const principalActions = [
  /\bmerge (?:#\d+|(?:the |this |that )?(?:pr|pull request|branch|changes)|(?:it|this|into|to|now))\b/i,
  /\bpush (?:to|origin|it|now|(?:the |this |my |these )?(?:changes?|commits?|branch|patch|fix|code))\b/i,
  /\b(?:deploy|publish) (?:to|the|this|it|a|production|now|release|package)\b/i,
  /\bmake (?:the |this )?(?:repo(?:sitory)? )?public\b/i,
  /\b(?:(?:grant|request|give|obtain) (?:\w+ )?permissions?|permission to)\b/i,
  /\b(?:can|may|should|shall|could) (?:i|we|you) (?:merge|push|publish|deploy)(?: now)?\s*(?:[?.!]|$)/i,
];

/** A question holding one of these goes to the principal, never the advisor. */
export const PRINCIPAL_WORDS = /\b(?:secrets?|credentials?|visibility|off[- ]limits|classifier|permission denied)\b/i;

/**
 * A question for the principal. Earlier rulings, verified memory and (for judgment calls) the advisor can answer it first.
 * Otherwise it is noted once in the questions file and posted once as a Needs-user comment, and the unit parks. Only
 * this unit waits: the call returns at once, and every other unit stays due.
 */
export async function askPrincipal(key: string, question: string, o: { judgment?: boolean; options?: readonly string[] }, d: QuestionDeps): Promise<Asked> {
  const ref = questionId(question);
  const path = d.questionsPath ?? questionsFile();
  return oneAtATime(`${path}.${questionId(key)}`, async () => {
    const unit = await d.ledger.get(key);
    if (!unit) throw new Error(`${key} is not in the ledger`);
    const refused = unit.parked?.find(p => p.kind === "refusal");
    if (refused) return { status: "held", reason: refused.reason };
    const known = unit.answers?.[ref];
    if (known) return { status: "answered", via: "ledger", answer: known.choice ?? known.quote };
    const comments = await d.readComments();
    const parked = unit.parked?.some((p) => p.kind === "question" && p.ref === ref) ?? false;

    const options = principalOptions(question) ?? o.options;
    const reply = await replyTo(ref, question, comments, d, options);
    if (reply.answer) {
      if (!parked) await d.ledger.ask(key, ref, squash(question));
      return settle(key, ref, reply.answer, comments, d, options);
    }
    if (!parked && !reply.unmatched) {
      const result = await d.searchMemory(question, d.issueUrl).catch(() => null);
      const hits = Array.isArray(result) ? result : result ? [result] : [];
      if (hits.length) {
        const sources = [...asSources(comments), ...await d.readSources()];
        for (const hit of hits) {
          if (!verifyRuling(hit.quote, sources, d.principal).verified) continue;
          if (o.options) {
            if (!listedChoice(hit.quote, o.options, false)) continue;
            await d.ledger.ask(key, ref, squash(question));
            return settle(key, ref, hit.quote, comments, d, options);
          }
          return { status: "answered", via: "memory", answer: squash(hit.quote) };
        }
      }
      // Fleet's listed choices can discuss a merge queue hold, but never authorize a merge.
      const text = squash(question);
      const safety = PRINCIPAL_WORDS.test(text)
        || (!o.options && principalActions.some(pattern => pattern.test(text)));
      if (o.judgment && d.advise && !safety) {
        const prior = unit.advice?.[ref];
        if (prior) {
          if (!advisorDeferred(prior.decision)) return { status: "answered", via: "advisor", answer: prior.decision };
        } else {
          const answer = await consultAdvisor(key, ref, question, d, o.options);
          if (answer) return answer;
        }
      }
    }
    if (!parked) await d.ledger.ask(key, ref, squash(question));
    noteQuestion(path, { key, ref, question: squash(question), issue: d.issueUrl });
    let posted = comments.some((c) => c.body.includes(questionMarker(ref)));
    if (!posted) {
      const hint = options?.length ? "Reply with the option letter. " : "";
      const body = `**Needs-user:** ${publicQuestion(question, ref).trim()}\n\n${hint}Reply quoting this question, or begin your reply with \`answer ${ref}:\`.\n\n${questionMarker(ref)}`;
      posted = (await d.post({ action: "comment", issueUrl: d.issueUrl, body })).allow;
    }
    return { status: "parked", ref, posted };
  });
}

/** The principal answered. `option` is the listed letter the caller reads their own words as. With no `quote` the answer is their reply to our question on the issue; none yet means the unit keeps waiting. */
export async function answerQuestion(key: string, question: string, o: { quote?: string; option?: string }, d: QuestionDeps): Promise<Asked | { status: "waiting" }> {
  const ref = questionId(question);
  const comments = await d.readComments();
  const options = principalOptions(question);
  const quote = o.quote ?? (await replyTo(ref, question, comments, d, options)).answer;
  return quote === null ? { status: "waiting" } : settle(key, ref, quote, comments, d, options, o.option);
}
