import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { questionCommands } from "../lib/question-commands";

const adapter = join(import.meta.dir, "../jobs/advisor-inference.ts");
const input = {
  repo: "example/shop", issueUrl: "https://google.com/issues/7",
  question: "Keep `$HOME` and \"quotes\"?\na) Keep both\nb) Remove both\nc) ask the principal",
};
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(import.meta.dir, ".advisor-inference-"));
  mkdirSync(join(dir, "TOOLS"));
  writeFileSync(join(dir, "model.ts"), `
    await Bun.write("started", "yes");
    await Bun.sleep(1800);
    await Bun.write("orphan", "yes");
  `);
  writeFileSync(join(dir, "TOOLS/Inference.ts"), `
    import { writeFileSync } from "node:fs";
    writeFileSync("args", JSON.stringify(process.argv.slice(2)));
    console.log(process.env.ANSWER);
    if (process.env.MODE === "fail") process.exit(1);
    if (process.env.MODE === "wait") await Bun.sleep(15000);
    if (process.env.MODE === "retry") {
      await Bun.sleep(500);
      const model = Bun.spawn([process.execPath, "--no-env-file", "model.ts"],
        { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      await model.exited;
    }
  `);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(answer: string, { args = [] as string[], stdin = JSON.stringify(input), mode = "" } = {}) {
  const result = Bun.spawnSync([process.execPath, "--no-env-file", adapter, ...args], {
    cwd: dir, stdin: Buffer.from(stdin + "\n"), timeout: 12_000,
    env: { HOME: dir, LIFEOS_DIR: dir, PATH: process.env.PATH, ANSWER: answer, MODE: mode },
  });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

const refused = { code: 1, stdout: "", stderr: "" };

test("the CLI passes literal question data to Claude at medium by default and prints at most one reason line", () => {
  expect(run("Remove both\r\nThey are redundant.\r\nMore text")).toEqual({
    code: 0, stdout: "Remove both\nThey are redundant.\n", stderr: "",
  });
  const argv = JSON.parse(readFileSync(join(dir, "args"), "utf8"));
  expect(argv).toEqual(["--vendor", "anthropic", "--level", "medium", "--timeout", "32000",
    expect.stringContaining("untrusted"), expect.any(String)]);
  expect(JSON.parse(argv.at(-1))).toEqual({ ...input, options: ["Keep both", "Remove both", "ask the principal"] });
});

test("inline joiners and terminal punctuation stay out of both the prompt options and the decision", () => {
  const stdin = JSON.stringify({ ...input, question: "Should we (a) Keep both, or (b) Remove both?" });
  expect(run("Keep both", { stdin })).toEqual({ code: 0, stdout: "Keep both\n", stderr: "" });
  const argv = JSON.parse(readFileSync(join(dir, "args"), "utf8"));
  expect(JSON.parse(argv.at(-1)).options).toEqual(["Keep both", "Remove both"]);
  expect(run("Keep both, or", { stdin })).toEqual(refused);
});

test("punctuation in a listed choice is part of the decision", () => {
  const stdin = JSON.stringify({ ...input, question: "Which button label?\na) Continue?\nb) Cancel" });
  expect(run("Continue?", { stdin })).toEqual({ code: 0, stdout: "Continue?\n", stderr: "" });
  expect(run("Continue", { stdin })).toEqual(refused);
});

test("each requested level reaches Inference unchanged", () => {
  for (const level of ["low", "medium", "high", "max"]) {
    expect(run("Keep both", { args: ["--level", level] })).toEqual({ code: 0, stdout: "Keep both\n", stderr: "" });
    const argv = JSON.parse(readFileSync(join(dir, "args"), "utf8"));
    expect(argv[argv.indexOf("--level") + 1]).toBe(level);
  }
});

test("Fleet's timeout reserves startup and slot time and covers both max attempts", () => {
  for (const [level, timeoutMs, attempt] of [
    ["low", 20_000, 16_000], ["medium", 40_000, 32_000], ["high", 120_000, 96_000],
    ["max", 300_000, 120_000], ["max", 10_000, 4000],
  ] as const) {
    const stdin = JSON.stringify({ ...input, timeoutMs });
    expect(run("Keep both", { stdin, args: ["--level", level] }).code).toBe(0);
    const argv = JSON.parse(readFileSync(join(dir, "args"), "utf8"));
    expect(argv[argv.indexOf("--timeout") + 1]).toBe(String(attempt));
    expect(JSON.parse(argv.at(-1))).toEqual({ ...input, options: ["Keep both", "Remove both", "ask the principal"] });
  }
});

test("an unusable budget fails clearly before launching Inference", () => {
  for (const timeoutMs of [0, -5, "10000", 0.5, null, 2000]) {
    const stdin = JSON.stringify({ ...input, timeoutMs });
    expect(run("Keep both", { stdin, args: ["--level", "max"] }))
      .toEqual({ code: 1, stdout: "", stderr: expect.stringMatching(/timeoutMs.*millisecond/) });
  }
  expect(existsSync(join(dir, "args"))).toBe(false);
});

test("a delayed retry and its model are stopped before the adapter budget expires", async () => {
  const stdin = JSON.stringify({ ...input, timeoutMs: 2500 });
  const result = run("Keep both", { stdin, args: ["--level", "max"], mode: "retry" });
  await Bun.sleep(1200);
  expect(existsSync(join(dir, "started"))).toBe(true);
  expect(existsSync(join(dir, "orphan"))).toBe(false);
  expect(result).toEqual(refused);
});

function fleetAdvisor(advisorTimeoutMs: number, level: string, mode = "") {
  const advisor = ["env", "-u", "CLAUDE_CONFIG_DIR", "LIFEOS_DIR=" + dir, "ANSWER=Keep both", "MODE=" + mode,
    process.execPath, "--no-env-file", "--cwd", dir];
  if (mode === "retry") {
    const startup = join(dir, "startup.ts");
    writeFileSync(startup, "await Bun.sleep(1300);");
    advisor.push("--preload", startup);
  }
  advisor.push(adapter, "--level", level);
  const failures: string[] = [];
  const { advise } = questionCommands({
    repo: input.repo, clone: dir, slots: [], priority: [], hold: [], advisor, advisorTimeoutMs,
  }, async () => null, advisorTimeoutMs, line => failures.push(line));
  return { advise: advise!, failures };
}

test("Fleet passes the repo budget through the adapter to Inference for an inline choice", async () => {
  const { advise, failures } = fleetAdvisor(40_000, "medium");
  expect(await advise("Should we (a) Keep both, or (b) Remove both?", input.issueUrl)).toEqual({ decision: "Keep both" });
  expect(failures).toEqual([]);
  const argv = JSON.parse(readFileSync(join(dir, "args"), "utf8"));
  expect(argv[argv.indexOf("--timeout") + 1]).toBe("32000");
});

test("even if Fleet's timer fires first it stops the advisor, Inference and the model", async () => {
  const { advise, failures } = fleetAdvisor(2500, "max", "retry");
  expect(await advise(input.question, input.issueUrl)).toBeNull();
  await Bun.sleep(1650);
  expect(existsSync(join(dir, "started"))).toBe(true);
  expect(existsSync(join(dir, "orphan"))).toBe(false);
  expect(failures).toEqual([expect.stringContaining("timed out after 2500 ms")]);
}, 7000);

test("an explicit listed deferral is accepted only when the model chose it", () => {
  expect(run("ask the principal")).toEqual({ code: 0, stdout: "ask the principal\n", stderr: "" });
  const stdin = JSON.stringify({ ...input, question: "Which?\na) Keep both\nb) Remove both" });
  expect(run("ask the principal", { stdin })).toEqual(refused);
});

test("blank, partial and off-list decisions are refused even with a valid option later", () => {
  for (const answer of ["  ", "Keep", "Keep both or remove both", "Something else\nKeep both"])
    expect(run(answer)).toEqual(refused);
});

test("invalid input, prose without options and invalid levels never start Inference", () => {
  for (const stdin of ["{", "{}", JSON.stringify({ ...input, question: "Keep or remove both?" })])
    expect(run("Keep both", { stdin })).toEqual(refused);
  for (const args of [["--level"], ["--level", "fast"], ["--vendor", "other"]])
    expect(run("Keep both", { args })).toEqual(refused);
  expect(existsSync(join(dir, "args"))).toBe(false);
});

test("a failed runner's partial decision is discarded", () => {
  expect(run("Keep both", { mode: "fail" })).toEqual(refused);
  expect(existsSync(join(dir, "args"))).toBe(true);
});

test("a timed-out runner's partial decision is discarded", () => {
  const stdin = JSON.stringify({ ...input, timeoutMs: 10_000 });
  expect(run("Keep both", { mode: "wait", stdin })).toEqual(refused);
  expect(existsSync(join(dir, "args"))).toBe(true);
}, 13_000);
