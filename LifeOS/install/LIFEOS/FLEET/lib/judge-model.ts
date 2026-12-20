/**
 * The model that confirms a rule-based take, called through TOOLS/Inference.ts at a run level so it needs no new key.
 * It reads the issue, the files found and the repo's rules file.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Confirm } from "./triage";

const exec = promisify(execFile);
const RULES_MAX = 12_000;
const BODY_MAX = 6_000;

const SYSTEM = [
  "You triage GitHub issues for an autonomous coding worker. Answer only JSON: {\"take\": true|false, \"reason\": \"<one sentence>\"}.",
  "take=true only if the issue is one well-scoped code change a worker can build and prove with tests, it waits on no decision from the owner,",
  "it is not parked or deferred, it does not bundle several changes, it breaks none of the repo rules given, and the listed files plausibly are where the fix lands.",
].join(" ");
const HANDOFF = [
  "This issue describes what a user sees, so no string it quotes located the code; you also choose where the fix lands.",
  "Add \"files\": [\"<path>\", ...] naming the files the fix changes, at most 8, chosen only from the candidate files and other UI files listed.",
  "take=false if none of them is where the fix lands.",
].join(" ");

export type Infer = (system: string, prompt: string) => Promise<string>;

const INFERENCE_TOOL = join(import.meta.dir, "../../TOOLS/Inference.ts");

/** One answer from TOOLS/Inference.ts at `level`, a run level the config parser has checked. */
export const judgeInfer = (level: string): Infer => async (system, prompt) => {
  const { stdout } = await exec(process.execPath, [INFERENCE_TOOL, "--level", level, "--json", system, prompt],
    { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
  return stdout;
};

export function modelConfirm(infer: Infer): Confirm {
  return async ({ issue, judged, repo, gathered }) => {
    const handoff = judged.handoff && gathered.feedback;
    const rules = repo.rulesFile && existsSync(repo.rulesFile) ? readFileSync(repo.rulesFile, "utf8").slice(0, RULES_MAX) : "";
    const prompt = [
      `Issue ${issue.repo}#${issue.number}: ${issue.title}`, "", issue.body.slice(0, BODY_MAX), "",
      ...handoff ? [`App area: ${handoff.area ?? "not named"}`, `Candidate files in that area on origin/main, best match first: ${(judged.files ?? []).join(", ")}`,
        ...handoff.text?.length ? [`The first candidates hold the UI text the issue names: ${handoff.text.map(text => JSON.stringify(text)).join(", ")}`] : [],
        ...handoff.ui?.length ? [`No file holds UI text the issue names. Other UI files in that area on origin/main: ${handoff.ui.join(", ")}`] : []]
        : [`Files found on origin/main: ${(judged.files ?? []).join(", ")}`],
      `Done check: ${judged.doneCheck ?? ""}`,
      // The issue body predates the owner's later rulings; without this the judge blocks a take the owner already decided.
      ...(judged.override ? ["", `Owner decision recorded by the supervising session (settles any wait on the owner it covers): ${judged.override.reason}`] : []),
      ...(rules ? ["", "Repo rules:", rules] : []),
    ].join("\n");
    const text = (await infer(handoff ? `${SYSTEM} ${HANDOFF}` : SYSTEM, prompt)).trim();
    const json = /\{[\s\S]*\}/.exec(text)?.[0];
    if (!json) throw new Error(`judge returned no JSON: ${text.slice(0, 120)}`);
    const read = JSON.parse(json) as { take?: unknown; reason?: unknown; files?: unknown };
    if (typeof read.take !== "boolean" || typeof read.reason !== "string" || !read.reason.trim()) throw new Error(`judge JSON lacks take/reason: ${json.slice(0, 120)}`);
    const files = Array.isArray(read.files) ? read.files.filter((file): file is string => typeof file === "string") : [];
    return { take: read.take, reason: read.reason.trim().slice(0, 300), ...(handoff && { files }) };
  };
}
