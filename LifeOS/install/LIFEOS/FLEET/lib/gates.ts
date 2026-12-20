/**
 * Orchestrator gates. They stop parallel units colliding with each other and stop the
 * system routing around the principal. Each gate is a function over injected readers and writers: the GitHub reader,
 * memory search, AskJev and the comment poster are passed in, so none of it reaches a network from here.
 */
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import { hardenGitArgv } from "../../TOOLS/lib/GitHarden";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import type { ActResult, Operation } from "./act";
import type { Ledger } from "./ledger";
import { withLeaseLock, pidAlive, type Alive } from "./leases";
import { SLOT_NAME } from "./orchestrate-config";
import { recordRefusal } from "./refusal";
import { lifeosDir } from "./roster";
import { answerFor, approvalFor, ownWords, releaseFor, type RulingSource, sameLogin, squash, verifyRuling, type Verified } from "./ruling";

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

export interface OpenPr { number: number; url: string; headRef: string; headSha: string; files: string[] }
/** The GitHub reader the caller injects: every open PR in the repo with its files and its head right now. */
export type OpenPrReader = () => Promise<OpenPr[]>;
export interface Candidate { files: string[]; patch?: string }
/**
 * `stack`: build on the PR's head; `base` is that head's commit and `branch` the name a PR built on it targets.
 * `clean`: open PRs a content check found to merge cleanly with the candidate, so their shared files are no conflict.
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

const lines = (s: string) => s.split("\n").filter(Boolean);
const tidy = (p: string) => p.replace(/^\.\//, "");
const FLEET_IDENT = { GIT_AUTHOR_NAME: "fleet", GIT_AUTHOR_EMAIL: "fleet@localhost", GIT_COMMITTER_NAME: "fleet", GIT_COMMITTER_EMAIL: "fleet@localhost" };

/** The candidate patch as a commit on `base`, built in a scratch index so the working tree and refs are never touched. */
async function candidateCommit(git: Git, cwd: string, base: string, patch: string): Promise<{ commit: string; files: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), "fleet-candidate-"));
  const env = { GIT_INDEX_FILE: join(dir, "index"), ...FLEET_IDENT };
  const step = async (args: string[]) => {
    const r = await git(args, { cwd, env });
    if (r.code !== 0) throw new Error(`git ${args[0]} failed (exit ${r.code}); the candidate patch does not apply to ${base}`);
    return r.stdout.trim();
  };
  try {
    await step(["read-tree", base]);
    const file = join(dir, "candidate.patch");
    writeFileSync(file, patch, { mode: 0o600 });
    await step(["apply", "--cached", "--whitespace=nowarn", "--", file]);
    const tree = await step(["write-tree"]);
    const commit = await step(["commit-tree", tree, "-p", base, "-m", "fleet candidate"]);
    return { commit, files: lines(await step(["diff-tree", "-r", "--no-renames", "--name-only", base, commit])) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The commit `rev` names in `cwd`, or null when this clone does not hold it. */
export async function commitIn(git: Git, cwd: string, rev: string): Promise<string | null> {
  const r = await git(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { cwd });
  return r.code === 0 ? r.stdout.trim() : null;
}

/** How `commit` merges with an open PR's `head`, both held in `cwd`: cleanly, in conflict, or already carried by the head. */
export async function mergeWith(git: Git, cwd: string, commit: string, head: string): Promise<"clean" | "conflict" | "carried"> {
  const merged = await git(["merge-tree", "--write-tree", "--no-messages", commit, head], { cwd });
  if (merged.code === 1) return "conflict";
  if (merged.code !== 0) throw new Error(`git merge-tree against ${head.slice(0, 12)} failed (exit ${merged.code})`);
  const headTree = (await git(["rev-parse", `${head}^{tree}`], { cwd })).stdout.trim();
  return lines(merged.stdout)[0] === headTree ? "carried" : "clean";
}

/**
 * Before a unit is built: its expected files (and, when there is one, its candidate patch) against every open PR's
 * files and live head. A PR sharing no file is no conflict. With a patch, `git merge-tree` against the head decides: a
 * clean merge is no conflict (the lines differ), a merge equal to the head means the PR already carries the change
 * (skip), and a conflict stacks the unit on that PR when it is the only one and a Fleet PR, else holds it until they
 * merge. Without a patch a shared file counts as a conflict. A head this clone does not hold cannot be checked or
 * stacked on: hold. Without a patch the base is never read, so a unit whose files no open PR touches needs no clone.
 */
export async function checkOverlap(candidate: Candidate, o: { repoDir: string; base: string; openPrs: OpenPrReader; git?: Git }): Promise<Overlap> {
  const git = o.git ?? runGit;
  const prs = await o.openPrs();
  const rev = (rev: string) => commitIn(git, o.repoDir, rev);
  let built: { commit: string; files: string[] } | null = null;
  if (candidate.patch !== undefined) {
    const base = await rev(o.base);
    if (base === null) throw new Error(`${o.base} is not a commit in ${o.repoDir}`);
    built = await candidateCommit(git, o.repoDir, base, candidate.patch);
  }
  const mine = new Set([...candidate.files, ...(built?.files ?? [])].map(tidy));

  const conflicting: OpenPr[] = [];
  const unchecked: OpenPr[] = [];
  // With a candidate commit, a PR sharing no file with it merges cleanly too.
  const clean: OpenPr[] = [];
  for (const pr of prs) {
    if (!pr.files.map(tidy).some((f) => mine.has(f))) {
      if (built) clean.push(pr);
      continue;
    }
    const head = await rev(pr.headSha);
    if (head === null) { unchecked.push(pr); continue; }
    if (!built) { conflicting.push(pr); continue; }
    const merged = await mergeWith(git, o.repoDir, built.commit, head);
    if (merged === "conflict") conflicting.push(pr);
    else if (merged === "carried") return { decision: "skip", pr, reason: `#${pr.number} already carries this change` };
    else clean.push(pr);
  }
  if (unchecked.length) return { decision: "hold", prs: unchecked, reason: `head of ${unchecked.map((p) => `#${p.number}`).join(", ")} is not in this clone, so the overlap cannot be checked` };
  if (!conflicting.length) return { decision: "build", ...(clean.length && { clean }) };
  const [only] = conflicting;
  if (conflicting.length === 1 && only.headRef.startsWith("fleet/")) return { decision: "stack", pr: only, base: only.headSha, branch: only.headRef, reason: `edits the same lines as #${only.number}; build on its head`, ...(clean.length && { clean }) };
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
  /** AskJev for judgment calls; absent where no AskJev can be reached from code, and then the question goes to the principal.
   * A plain string is private guidance. Configured commands return a decision for the issue. */
  askJev?(question: string, issueUrl: string): Promise<string | { decision: string } | null>;
  /** Posts through act.ts, so policy gates the comment. */
  post(op: Operation): Promise<ActResult>;
  questionsPath?: string;
}

export type Asked =
  | { status: "answered"; via: "ledger" | "memory" | "askjev" | "advisor"; answer: string }
  | { status: "resumed"; quote: string }
  | { status: "parked"; ref: string; posted: boolean }
  | { status: "held"; reason: string };

export const questionId = (question: string): string => createHash("sha256").update(squash(question).toLowerCase()).digest("hex").slice(0, 12);
const questionMarker = (ref: string) => `<!-- fleet-question:${ref} -->`;
const answerMarker = (ref: string) => `<!-- fleet-answer:${ref} -->`;
const answerTag = (ref: string) => new RegExp(`\\banswer\\s+${ref}\\b\\s*:?`, "i");
const asSources = (comments: IssueComment[]): RulingSource[] => comments.map((c) => ({ kind: "issue-comment", author: c.author, text: c.body, url: c.url }));
const quoted = (text: string) => text.trim().split(/\r\n?|\n/).map((l) => `> ${l}`).join("\n");
const quotedPart = (body: string) => squash(body.split("\n").filter((l) => /^\s*>/.test(l)).map((l) => l.replace(/^\s*>\s?/, "")).join("\n")).toLowerCase();

/**
 * The principal's reply to our question: their first later comment that quotes the question (GitHub's quote reply) or
 * starts with `answer <ref>:`. A later comment about anything else is not an answer to it. The reply's own words are the answer.
 */
function replyTo(ref: string, question: string, comments: IssueComment[], principal: string): string | null {
  const asked = comments.findIndex((c) => c.body.includes(questionMarker(ref)));
  if (asked < 0) return null;
  const q = squash(question).toLowerCase();
  for (const c of comments.slice(asked + 1)) {
    if (!sameLogin(c.author, principal) || !(answerTag(ref).test(c.body) || quotedPart(c.body).includes(q))) continue;
    const answer = squash(ownWords(c.body).replace(answerTag(ref), ""));
    if (answer) return answer;
  }
  return null;
}

/** Resume a parked unit on a verified answer, quoted verbatim on the issue first. Anything less leaves the unit parked. An off-limits release question needs an affirmative release. */
async function settle(key: string, ref: string, quote: string, comments: IssueComment[], d: QuestionDeps): Promise<Asked> {
  const sources = [...asSources(comments), ...await d.readSources()];
  const release = (await d.ledger.get(key))?.parked?.some(p => p.ref === ref && p.release);
  const answer = release ? releaseFor(ref, key, quote, sources, d.principal) : answerFor(ref, quote, sources, d.principal);
  if (!answer.ok) return { status: "held", reason: answer.reason };
  const said = answer.ruling.quote;
  const onIssue = comments.some((c) => sameLogin(c.author, d.principal) && squash(ownWords(c.body)).includes(said));
  if (!onIssue) {
    const posted = await d.post({ action: "comment", issueUrl: d.issueUrl, body: `Principal's ruling, verbatim:\n\n${quoted(quote)}\n\n${answerMarker(ref)}` });
    if (!posted.allow) return { status: "held", reason: "the answer could not be quoted on the issue" };
  }
  await d.ledger.resume(key, answer.ruling);
  return { status: "resumed", quote: said };
}

/** One question at a time per questions file, so two callers reading the same comments never both post. */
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

async function consultAdvisor(key: string, ref: string, question: string, d: QuestionDeps): Promise<Asked | null> {
  const advice = await d.askJev?.(question, d.issueUrl);
  if (!advice) return null;
  if (typeof advice === "string") return { status: "answered", via: "askjev", answer: advice };

  const body = `**Question**\n\n${quoted(question)}\n\n**Advisor's call**\n\n${quoted(advice.decision)}`;
  const posted = await d.post({ action: "comment", issueUrl: d.issueUrl, body });
  if (!posted.allow) return null;
  await d.ledger.recordAdvice(key, ref, question, advice.decision);
  return { status: "answered", via: "advisor", answer: advice.decision };
}

/**
 * A question for the principal. Earlier rulings, verified memory and (for judgment calls) the advisor can answer it first.
 * Otherwise it is noted once in the questions file and posted once as a Needs-user comment, and the unit parks. Only
 * this unit waits: the call returns at once, and every other unit stays due.
 */
export async function askPrincipal(key: string, question: string, o: { judgment?: boolean }, d: QuestionDeps): Promise<Asked> {
  const ref = questionId(question);
  const path = d.questionsPath ?? questionsFile();
  return oneAtATime(path, async () => {
    const unit = await d.ledger.get(key);
    if (!unit) throw new Error(`${key} is not in the ledger`);
    const known = unit.answers?.[ref];
    if (known) return { status: "answered", via: "ledger", answer: known.quote };
    const comments = await d.readComments();
    const parked = unit.parked?.some((p) => p.kind === "question" && p.ref === ref) ?? false;

    const reply = replyTo(ref, question, comments, d.principal);
    if (reply) {
      if (!parked) await d.ledger.ask(key, ref, squash(question));
      return settle(key, ref, reply, comments, d);
    }
    if (!parked) {
      const result = await d.searchMemory(question, d.issueUrl);
      const hits = Array.isArray(result) ? result : result ? [result] : [];
      if (hits.length) {
        const sources = [...asSources(comments), ...await d.readSources()];
        for (const hit of hits) {
          if (verifyRuling(hit.quote, sources, d.principal).verified)
            return { status: "answered", via: "memory", answer: squash(hit.quote) };
        }
      }
      if (o.judgment && d.askJev) {
        const prior = unit.advice?.[ref];
        if (prior) return { status: "answered", via: "advisor", answer: prior.decision };
        const answer = await consultAdvisor(key, ref, question, d);
        if (answer) return answer;
      }
      await d.ledger.ask(key, ref, squash(question));
    }
    noteQuestion(path, { key, ref, question: squash(question), issue: d.issueUrl });
    let posted = comments.some((c) => c.body.includes(questionMarker(ref)));
    if (!posted) {
      const body = `**Needs-user:** ${question.trim()}\n\nReply quoting this question, or begin your reply with \`answer ${ref}:\`.\n\n${questionMarker(ref)}`;
      posted = (await d.post({ action: "comment", issueUrl: d.issueUrl, body })).allow;
    }
    return { status: "parked", ref, posted };
  });
}

/** The principal answered. With no `quote` the answer is their reply to our question on the issue; none yet means the unit keeps waiting. */
export async function answerQuestion(key: string, question: string, o: { quote?: string }, d: QuestionDeps): Promise<Asked | { status: "waiting" }> {
  const ref = questionId(question);
  const comments = await d.readComments();
  const quote = o.quote ?? replyTo(ref, question, comments, d.principal);
  return quote === null ? { status: "waiting" } : settle(key, ref, quote, comments, d);
}
