import { createHash } from "node:crypto";
import { cpus } from "node:os";
import { join } from "node:path";
import taskRunner from "./task-runner.json";
import type { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";

export type CheckLimits = { workers?: number; budget?: number; repoBudget?: number; capacity?: number };
/** A named per-repo tool cache. `env` points environment variables at the folder; `args` appends flag templates
 *  with `{cache}` replaced by the folder, for tools that take the location as a command-line flag. */
export type CheckCache = { name: string; env?: string[]; args?: string[] };
/** `fresh`: nothing saved is replayed. The check gets empty caches of its own, and Turbo runs the task and everything before it. */
export type CheckSpec = { when?: string[]; turbo?: true; fresh?: true; caches?: CheckCache[]; coldTimeoutMs?: number; kind: "test" | "typecheck" | "lint" | "build"; script: string; timeoutMs: number; scope?: "root"; package?: string };
/** A folder on a box that tests under `when` read through `env`, always as a private copy. */
export type TestData = { name: string; source: string; env: string; when: string[] };
export const RESERVED_ENV = /^(?:HOME|PATH|TMPDIR|PWD|SHELL|CI|BUN_OPTIONS|NODE_OPTIONS|LD_.*|DYLD_.*)$/;
export const safeDataName = (name: unknown): boolean => typeof name === "string" && /^[A-Za-z0-9][\w.-]{0,63}$/.test(name);
/** `source` goes into shell commands, so its characters are limited. No segment starts with a dot: no `..`, no sign-in folders. */
export function safeTestData(d: Pick<TestData, "name" | "source" | "env">): boolean {
  return safeDataName(d.name)
    && typeof d.source === "string" && /^~?(?:\/[\w@+-][\w@.+-]*)+\/?$/.test(d.source)
    && typeof d.env === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(d.env) && !RESERVED_ENV.test(d.env) && !d.env.startsWith("FLEET_");
}
export const testDataFor = (data: TestData[] | undefined, paths: string[]) =>
  (data ?? []).filter(d => d.when.some(w => paths.some(p => p === w || p.startsWith(w + "/"))));
export const testDataPath = (source: string, home: string) => source.startsWith("~/") ? join(home, source.slice(2)) : source;
/** A box without a data set, as a gap a person reads: by name, never by folder. */
export const missingData = (name: string, where: string) => ({
  what: `test data ${name}`, where, how: `copy the folder that testData ${name} names to that box, then run fleet check`, data: name,
});
export const perPackageChecks =(checks: CheckSpec[]) => !checks.length || checks.some(c => c.package !== undefined);
export const automaticBudgetMs = 3 * 1_800_000;
export const workerWaitMs = 1_800_000;
export const executionBudgetMs = (checks: CheckSpec[]) =>
  checks.reduce((sum, c) => sum + Math.max(c.timeoutMs, c.coldTimeoutMs ?? 0), 0) + (perPackageChecks(checks) ? automaticBudgetMs : 0);

const shellQuote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";

/** The check's command-line flags for its bound caches, each `{cache}` template replaced by the cache folder. */
export function cacheArguments(caches: { path: string; args?: string[] }[]): string[] {
  return caches.flatMap(({ path, args }) => (args ?? []).map(arg => shellQuote(arg.replaceAll("{cache}", () => path))));
}

export const turboBin = "./node_modules/.bin/" + taskRunner.command;
type TurboTask = { dependsOn?: string[]; with?: string[] };
export function turboTasks(config: string, name: string, script: string): TurboTask[] | undefined {
  try {
    const { tasks, pipeline } = Bun.JSONC.parse(config) as { tasks?: Record<string, TurboTask>; pipeline?: Record<string, TurboTask> };
    const definitions = tasks ?? pipeline ?? {};
    if (typeof definitions !== "object" || Array.isArray(definitions)) return;
    return [name + "#" + script, script].filter(key => Object.hasOwn(definitions, key)).map(key => definitions[key]!);
  } catch { return; }
}

export function turboPrerequisites(configs: (string | undefined)[], name: string, script: string) {
  const deps = new Set<string>();
  for (const config of configs) {
    if (config === undefined) continue;
    const tasks = turboTasks(config, name, script);
    if (!tasks) return;
    for (const task of tasks) {
      if (!task || typeof task !== "object" || Array.isArray(task)) return;
      if (task.with !== undefined && (!Array.isArray(task.with) || task.with.length)) return;
      if (task.dependsOn === undefined) continue;
      if (!Array.isArray(task.dependsOn)) return;
      for (const dep of task.dependsOn) {
        if (typeof dep !== "string") return;
        deps.add(dep);
      }
    }
  }
  return deps;
}

const vitestLimits = (workers: number) =>
  `VITEST_MAX_WORKERS=${workers} VITEST_MAX_THREADS=${workers} VITEST_MAX_FORKS=${workers} VITEST_MIN_THREADS=1 VITEST_MIN_FORKS=1 `;

function turboCommand(script: string, name: string, cache: string, workers: number, fresh = false) {
  // Vitest 2 and 3 size each pool separately. Forward the limits without hashing task arguments.
  return vitestLimits(workers) + turboBin + " run " + script + " --filter=" + name +
    " --cache=local:" + (fresh ? "w" : "rw") + " --cache-dir=" + cache + " --log-prefix=task --output-logs=full --ui=stream --env-mode=loose --concurrency=1";
}

export function turboStep(script: string, name: string, path: string, workers = 1, fresh = false) {
  return turboCommand(script, name, shellQuote(path), workers, fresh);
}

export function checkBrief(checks?: CheckSpec[]) {
  if (!checks?.length) return "";
  const lines = checks.map(c => {
    const where = c.scope === "root" || c.package === "." ? "at the repo root" : c.package ? "in " + c.package : "in each changed package";
    const label = c.kind === "test" ? "- Fleet: `" : "- You: `";
    if (c.turbo) {
      const manifest = (c.package ?? "$pkg") + "/package.json";
      const name = '"$(bun -p \'require("./" + process.argv[1]).name\' "' + manifest + '")"';
      const command = turboCommand(c.script, name, '"$TMPDIR/' + c.caches![0]!.name + '"', 1);
      return label + command + "` at the repo root" + (c.package ? "." : " for each changed package. Set pkg to its relative directory first.") +
        " If Turbo is missing or shows no execution or cache replay for that package and task, run `" + vitestLimits(1) + "bun run " + c.script + "` " + where + ".";
    }
    const when = c.when ? " for changes to " + c.when.join(", ") + " or their dependencies" : "";
    const env = (c.caches ?? []).flatMap(cache => (cache.env ?? []).map(key => key + '="$TMPDIR/' + cache.name + '" ')).join("");
    const args = (c.caches ?? []).flatMap(cache => (cache.args ?? []).map(arg => arg.replaceAll("{cache}", '"$TMPDIR/' + cache.name + '"')));
    return label + env + "bun run " + c.script + (args.length ? " -- " + args.join(" ") : "") + "` " + where + when + ".";
  });
  return ["## Fleet checks", "",
    "Your time limit is for the change. While you build, run only the tests that cover your change, never a full suite, and do not wait on one.",
    "Fleet runs every check below itself after you hand back, on separate time limits, and sends any failure to a builder with your code.",
    "Your sandbox may refuse sockets and subprocesses. Leave tests that need them to Fleet and name them in your report.",
    "Run the lines marked You before you finish. Use the cache settings of a line marked Fleet when you run part of its suite.",
    "", ...lines, "", ""].join("\n");
}

export const scriptName = /^[A-Za-z0-9][\w:.-]{0,63}$/;
/** In the run folder when staging installed dependencies the agent must resolve: reinstalls them before the checks. */
export const REINSTALL_FILE = "reinstall-deps.sh";
type Scripts = Record<string, unknown>;

export function packageChecks(scripts: Scripts): CheckSpec[] {
  return (["test", "typecheck", "lint"] as const).filter(kind => typeof scripts[kind] === "string")
    .map(kind => ({ kind, script: kind, timeoutMs: 1_800_000 }));
}

const taskName = taskRunner.command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const runner = new RegExp(String.raw`^(?:(?:[\w]+=[^\s;&|]+|cross-env|bunx|npx|exec|env)\s+)*(?:(?:\.\/)?node_modules\/\.bin\/)?(vitest|jest|playwright\s+test|node\s+--test|bun\s+test|${taskName}\s+run)(?=\s|$)`);

/** `args`: what a caller forwarded after `--`, which npm appends to the script itself and not to its hooks. */
// npm parses `--flags` before `--` as its own config, so flags meant for a nested npm script need the separator.
const npmScriptCall = /^npm\s+(?:run(?:-script)?\s+[\w:.-]+|test)$/;
export function checkSteps(scripts: Scripts, script: string, args = "") {
  return ["pre" + script, script, "post" + script].map(k => k === script && args && typeof scripts[k] === "string"
    ? scripts[k] + (npmScriptCall.test(scripts[k].trim()) ? " -- " : " ") + args : scripts[k])
    .filter((v): v is string => typeof v === "string" && !!v.trim());
}

const singleTool = /^(?:(?:\w+=\S+|cross-env|bunx|npx|exec|env)\s+)*(?:(?:\.\/)?node_modules\/\.bin\/)?(?:eslint|tsc|vue-tsc|stylelint)(?=\s|$)/;
export function singleProcess(steps: string[]) {
  return steps.every(step => singleTool.test(step.trim()) && !/[^\w@./:=+% \t*?{},'"-]|\s--concurrency\b/.test(step));
}

/** Only simple direct runners may share the box. Even a capped task scheduler can start nested pools. */
export function needsFullBudget(steps: string[], turbo = false) {
  return steps.some(step => {
    if (singleProcess([step])) return false;
    const match = runner.exec(step.trim());
    // Turbo runs scripts as written, so only Vitest gets a pool cap through the environment.
    return !match || (turbo ? match[1] !== "vitest" : match[1]!.endsWith("run")) || /[^\w@./:=+% \t-]/.test(step);
  });
}

/** Limit direct runner calls in package scripts, including wrappers such as cross-env and bunx. */
export function capRunner(body: string, workers: number) {
  return body.replace(/(^|&&|\|\||;|\n)([ \t]*)([^;&|\n]+)/g, (whole, sep, space, command) => {
    const m = runner.exec(command);
    if (!m || (m[1] === "jest" && /\s(?:--runInBand|-i)(?:\s|$)/.test(command))) return whole;
    const flag = m[1]!.startsWith("playwright") ? "--workers" : m[1]!.startsWith("node") ? "--test-concurrency"
      : m[1]!.startsWith("bun") ? "--max-concurrency" : m[1]!.endsWith("run") ? "--concurrency" : "--maxWorkers";
    const args = command.slice(m[0].length).replace(flag === "--concurrency" ? /\s--concurrency(?:=|\s+)\S+/g
      : /\s(?:--maxWorkers|--max-workers|--workers|--test-concurrency|--max-concurrency|-w)(?:=|\s+)\S+/g, "");
    return sep + space + m[0] + " " + flag + "=" + workers + args;
  });
}

const scriptCall = /^(?:(?:npm|pnpm|yarn|bun)\s+run(?:-script)?\s+([\w:.-]+)|(?:npm|pnpm|yarn)\s+(test))$/;
const forwardingCall = /^npm\s+(?:run(?:-script)?\s+([\w:.-]+)|(test))\s+--((?:\s+[\w@./:=,+%-]+)+)$/;
const OPENS = new Map([["if", "fi"], ["while", "done"], ["until", "done"], ["for", "done"], ["case", "esac"], ["{", "}"]]);
const LEADS = new Set(["if", "while", "until", "{", "then", "else", "elif", "do", "!"]);

// Locate commands and safe cuts in the same pass so quoted separators cannot invent a runner.
function shellCommands(body: string) {
  const open: string[] = [], cuts: number[] = [], commands: { start: number; end: number }[] = [];
  let word = "", plain = true, command = true, quote = "", start = -1, token = 0;
  const endWord = () => {
    if (!word) return;
    if (plain && command) {
      if (OPENS.has(word)) open.push(OPENS.get(word)!);
      else if (word === open.at(-1)) open.pop();
    }
    if (command) {
      command = plain && LEADS.has(word);
      if (!command) start = token;
    }
    word = "";
    plain = true;
  };
  const finish = (end: number) => {
    endWord();
    if (start >= 0) commands.push({ start, end });
    start = -1;
    command = true;
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (!word) token = i;
    if (quote) {
      if (ch === "\\" && quote !== "'") i++;
      else if (ch === quote) quote = "";
    } else if (ch === "\\") { i++; word += ch; plain = false; }
    else if (ch === "'" || ch === '"' || ch === "`") { quote = ch; word += ch; plain = false; }
    else if (ch === "#" && !word) {
      finish(i);
      while (i + 1 < body.length && body[i + 1] !== "\n") i++;
    } else if (ch === " " || ch === "\t") endWord();
    else if (";&|\n".includes(ch)) {
      finish(i);
      if (!open.length && (ch !== "|" || body[i + 1] === "|")) cuts.push(i);
    } else if (ch === "(") { finish(i); open.push(")"); }
    else if (ch === ")") { finish(i); if (open.at(-1) === ")") open.pop(); }
    else word += ch;
  }
  finish(body.length);
  return { commands, cuts };
}

export function acceptsCacheArgs(body: string): boolean {
  // A trailing comment or separator can swallow the flags even when there is only one command.
  const script = body.replace(/^[ \t]+/, "");
  const { commands } = shellCommands(script);
  // Only a bare npm script call is known to forward flags once `--` is added; other npm forms are refused.
  if (/(?:^|[\s=])npm(?:\s|$)/.test(script) && !npmScriptCall.test(script.trim())) return false;
  return commands.length === 1 && commands[0]!.start === 0 && commands[0]!.end === script.length;
}

const takesValue = new Set(["--config", "-c", "--project", "--environment", "--env", "--root", "--rootDir", "--dir",
  "--mode", "--pool", "--testTimeout", "--hookTimeout", "--testNamePattern", "-t", "--exclude", "--outputFile",
  "--reporter", "--reporters", "--maxWorkers", "--max-workers", "-w", "--minWorkers", "--maxConcurrency", "--shard"]);
const switches = new Set(["--run", "--ci", "--silent", "--verbose", "--globals", "--isolate", "--no-isolate", "--forceExit",
  "--detectOpenHandles", "--no-color", "--color", "--no-cache", "--no-file-parallelism", "--runInBand", "-i", "--passWithNoTests",
  "--runTestsByPath"]);
// Options kept only with an attached value the rerun can safely repeat. A bare watch flag would never exit.
const settings = new Map([["--bail", /^\d+$/], ["--retry", /^\d+$/], ["--watch", /^false$/], ["--watchAll", /^false$/]]);
const coverage = /^--(?:no-)?(?:coverage|collectCoverage)(?:$|[.A-Z=])/;
const coverageSwitch = /^--(?:no-)?(?:coverage|collectCoverage)(?:$|=)/;

// Preserve literal option arguments. Unknown arity or a shell expansion could turn a filter into an option value.
function runnerOptions(rest: string, vitest: boolean): string[] | null {
  if (/[$`\\<>]/.test(rest)) return null;
  const words: string[] = [];
  const token = /\s+((?:[^\s'"]|'[^']*'|"[^"]*")+)(?=\s|$)/y;
  while (token.lastIndex < rest.length) {
    const match = token.exec(rest);
    if (!match) return null;
    words.push(match[1]!);
  }
  if (vitest && words[0] === "run") words.shift();
  else if (vitest && /^(?:related|watch|dev|bench|list|init|typecheck|collect|help)$/.test(words[0] ?? "")) return null;
  const options: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const arg = words[i]!;
    if (arg === "--") break;
    if (/^['"]-/.test(arg)) return null;
    if (!arg.startsWith("-")) continue;
    const flag = arg.split("=", 1)[0]!;
    const attached = arg.includes("="), next = words[i + 1];
    const valueNext = !attached && next !== undefined && !next.startsWith("-");
    const pair = [arg];
    if (coverage.test(arg)) {
      // Narrowed reruns turn coverage off, so a threshold cannot fail a run of a few files.
      if (valueNext && !coverageSwitch.test(arg)) return null;
      continue;
    }
    const setting = settings.get(flag);
    if (setting) {
      if (!setting.test(arg.slice(flag.length + 1))) return null;
    } else if (takesValue.has(flag) && !attached) {
      const value = words[++i];
      if (!value || /^['"]?-/.test(value)) return null;
      pair.push(value);
    } else if (!switches.has(flag) && !takesValue.has(flag) && (attached || valueNext)) return null;
    if (!/^(?:--reporters?|--maxWorkers|--max-workers|-w|--passWithNoTests|--runTestsByPath|--run)$/.test(flag)) options.push(...pair);
  }
  return options;
}

type Rewritten = { narrowed: boolean; text: string };

// A file alone cannot identify which of several invocations failed. Inspect even the steps we would cut.
export function narrowSteps(scripts: Scripts, steps: string[], files: string[], workers: number): string[] | null {
  if (!files.length || files.some(f => !safeFile(f))) return null;
  const paths = files.map(f => /^[\w@./+-]+$/.test(f) ? f : "'" + f + "'").join(" ");
  const { out, sure } = rewriteSteps(scripts, steps, workers, paths);
  return sure ? out : null;
}

/** Expands nested script calls, with any arguments npm forwards, from the pinned scripts. A call it cannot safely expand runs as written. */
export function fullSteps(scripts: Scripts, script: string, workers: number, args = ""): string[] {
  return rewriteSteps(scripts, checkSteps(scripts, script, args), workers).out;
}

const scriptValueOptions = {
  npm: new Set(["--prefix", "--workspace", "-w"]),
  pnpm: new Set(["--filter", "-F", "--dir", "-C"]),
  yarn: new Set(["--cwd"]),
  bun: new Set(["--cwd", "--config", "--filter", "-F"]),
};
const managerCommands = new Set(["add", "install", "remove", "update", "upgrade", "exec", "dlx", "init", "config",
  "list", "link", "unlink", "pack", "publish", "help", "why", "workspaces"]);

// Only the first operand after run (or the shorthand command itself) names a script. A word after an option not listed
// here may be that option's value rather than the operand, so it is recorded as a possible name and reading goes on.
function recordScript(names: Set<string>, command: string) {
  const m = /^(?:(?:\w+=\S*|exec|env|cross-env)\s+)*(npm|pnpm|yarn|bun)\s+(.*)$/s.exec(command.trim());
  if (!m) return;
  const manager = m[1] as keyof typeof scriptValueOptions;
  const tokens = m[2]!.matchAll(/(?:[^\s'"\\]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+/g);
  let run = false, skipValue = false, maybeValue = false, named = false, positional = false;
  for (const [token] of tokens) {
    const word = token.replace(/\\(.)|['"]/g, "$1");
    if (word === "--" && !positional) {
      // npm ends its own options at --, so the next word still names the script when none came before it.
      if (manager !== "npm" || named) return;
      positional = true;
      continue;
    }
    if (skipValue) { skipValue = false; continue; }
    if (!positional && word.startsWith("-")) {
      skipValue = scriptValueOptions[manager].has(word);
      maybeValue = !skipValue && !word.includes("=");
      continue;
    }
    const candidate = maybeValue;
    maybeValue = false;
    if (!run && manager === "yarn" && word === "workspace") { skipValue = true; continue; }
    if (!run && manager === "yarn" && word === "workspaces") {
      if (tokens.next().value?.[0] !== "foreach") return;
      continue;
    }
    if (!run && (word === "run" || word === "run-script")) { run = true; continue; }
    let name: string | undefined;
    if (run) name = word;
    else if (manager === "npm") name = word === "t" || word === "tst" ? "test" : /^(test|start|stop|restart)$/.test(word) ? word : undefined;
    else if (manager !== "bun" && !managerCommands.has(word)) name = word;
    if (name !== undefined) {
      names.add(name);
      named = true;
    }
    if (!candidate) return;
  }
}

/** The scripts a full run takes from the checkout's own package.json rather than the pin: nested calls it runs as
 *  written, with their hooks, and every script those pinned bodies call in turn. */
export function scriptsAsWritten(scripts: Scripts, script: string, args = "", turbo = false): string[] {
  const names = turbo ? new Set([script]) : rewriteSteps(scripts, checkSteps(scripts, script, args), 1).written;
  const read = new Set<string>();
  for (const name of names) for (const key of ["pre" + name, name, "post" + name]) {
    const body = scripts[key];
    read.add(key);
    if (typeof body !== "string") continue;
    let moved = false;
    for (const { start, end } of shellCommands(body).commands) {
      const command = body.slice(start, end);
      if (!moved) recordScript(names, command);
      if (/^\s*(?:cd|pushd|popd)(?:\s|$)/.test(command)) moved = true;
    }
  }
  return [...read];
}

function rewriteSteps(scripts: Scripts, steps: string[], workers: number, paths?: string) {
  let calls = 0, uncertain = false;
  const written = new Set<string>();
  // After a directory change, a nested call names another package's script, not one in these scripts.
  const segment = (command: string, depth: number, moved: boolean): Rewritten => {
    const call = moved ? null : scriptCall.exec(command) ?? forwardingCall.exec(command);
    if (call) {
      const name = call[1] ?? call[2]!, body = scripts[name];
      if (depth >= 4 || typeof body !== "string" || !body.trim()) uncertain = true;
      else {
        const nested = rewrite(checkSteps(scripts, name, call[3]?.trim()), depth + 1);
        const wrapped = nested.map(s => "(" + s.text + (s.text.includes("#") ? "\n" : "") + ")");
        return { narrowed: nested.some(s => s.narrowed), text: "(" + wrapped.join(" && ") + ")" };
      }
    }
    if (!moved) recordScript(written, command);
    if (!paths) return { narrowed: false, text: capRunner(command, workers) };
    const m = runner.exec(command);
    if (m?.[1] !== "vitest" && m?.[1] !== "jest") {
      if (/\b(?:vitest|jest)\b|^(?:npm|pnpm|yarn|bun)\s+(?:run|test)\b/.test(command) ||
          m?.[1]?.endsWith("run") || m?.[1]?.startsWith("node")) uncertain = true;
      return { narrowed: false, text: capRunner(command, workers) };
    }
    calls++;
    const vitest = m[1] === "vitest", options = runnerOptions(command.slice(m[0].length), vitest);
    if (!options) {
      uncertain = true;
      return { narrowed: false, text: command };
    }
    const args = [m[0]];
    if (vitest || !options.some(o => o === "-i" || o === "--runInBand")) args.push("--maxWorkers=" + workers);
    args.push(vitest ? "run" : "--runTestsByPath", paths, "--passWithNoTests", vitest ? "--reporter=default" : "--reporters=default",
      vitest ? "--coverage.enabled=false" : "--coverage=false", ...options);
    return { narrowed: true, text: args.join(" ") };
  };
  function rewrite(bodies: string[], depth: number): Rewritten[] {
    const result: Rewritten[] = [];
    for (const body of bodies) {
      if (body.includes("<<")) {
        uncertain = true;
        for (const { start, end } of shellCommands(body).commands) recordScript(written, body.slice(start, end));
        if (!result.at(-1)?.narrowed) result.push({ narrowed: false, text: capRunner(body, workers) });
        continue;
      }
      const { commands, cuts } = shellCommands(body);
      let text = "", at = 0, cut = body.length, narrowed = false, moved = false;
      for (const { start, end } of commands) {
        const command = body.slice(start, end).trimEnd();
        const part = segment(command, depth, moved);
        if (/^(?:cd|pushd|popd)(?:\s|$)/.test(command)) moved = true;
        if (start >= cut) continue;
        text += body.slice(at, start) + part.text;
        at = start + command.length;
        if (part.narrowed) {
          narrowed = true;
          cut = cuts.find(offset => offset >= end) ?? body.length;
        }
      }
      text += body.slice(at, cut);
      if (!result.at(-1)?.narrowed) result.push({ narrowed, text: text.trimEnd() });
    }
    return result;
  }
  const out = rewrite(steps, 0).map(s => s.text);
  return { out, sure: !uncertain && calls === 1, written };
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const TEST_PATH = /[\p{L}\p{M}\p{N}_@.+\[\]()/ -]+?\.[cm]?[jt]sx?/u;
const TEST_FILE = "(?:\\|([^|]+)\\|\\s+)?(" + TEST_PATH.source + ")";
const literalPath = new RegExp("^" + TEST_PATH.source + "$", "u");
const safeFile = (file: string) => literalPath.test(file) && !/^[-/ ]/.test(file) && !file.split("/").includes("..");
// Vitest and Jest name every failing file on a FAIL line, and count the failed files in their summary. Vitest
// repeats the path in brackets when the failure belongs to the whole file, such as a hook timeout or an import error.
const FAILED_FILE = [
  new RegExp("^\\s*FAIL\\s+" + TEST_FILE + "(?:\\s+>\\s+(.+)|\\s+\\(.*\\)|\\s+\\[\\s+(" + TEST_PATH.source + ")\\s+\\])?\\s*$", "u"),
  new RegExp("^\\s*❯\\s+" + TEST_FILE + "\\s+\\(\\d+ tests?\\s*\\|\\s*\\d+ failed", "u"),
];
// Vitest marks each file that passed with a check mark, and Jest puts PASS before it.
const PASSED_FILE = new RegExp("^\\s*(?:✓|PASS)\\s+" + TEST_FILE + "(?:\\s+\\(|\\s+\\d+ms|\\s*$)", "u");
/** Unmatched Turbo tasks can interleave, so their lines cannot account for the whole failure. */
const TASK_PREFIX = /^\s*(?:[\w@./-]+:){2,} ?/;
const FAILED_COUNT = [/^\s*Test Files\s+(\d+) failed\b/, /^\s*Test Suites:\s+(\d+) failed\b/];
// Where a whole-file error ends: the next test, a Vitest section rule, or the run's summary.
const SECTION = /^\s*(?:●|⎯|(?:Test Files|Tests|Duration)\s{2,}|(?:Tests|Test Suites|Snapshots|Time):\s)/;
// Failures no file accounts for: errors outside any test, and other runners' failure summaries.
const UNTIED = [/\bUnhandled (?:Errors?|Rejection)\b/, /^\s*Errors\s+\d+ errors?\b/, /^=+ .*\b[1-9]\d* (?:failed|errors?)\b.* =+$/,
  /^ℹ fail [1-9]/, /^\s*[1-9]\d* fail$/, /^\s+[1-9]\d* failed$/, /^FAIL\t|^--- FAIL:/,
  // A missed coverage threshold fails the whole run, and narrowed reruns turn coverage off.
  /^\s*Jest: (?:"[^"]*" )?coverage threshold for \w+ \(.*\) not met\b/, /^\s*ERROR: Coverage for \w+ \(.*\) does not meet\b/];
// Jest prints a named project's display name between the status and the path. A first word without a slash is
// taken as that name; the project identity then keeps a misread from matching a rerun.
function named(file: string, project?: string) {
  const split = project ? null : /^([^\s/]+)\s+(\S.*)$/.exec(file);
  return split ? { project: split[1]!, file: split[2]! } : { file, project };
}
export const MAX_FAILING = 100;
const MAX_RAN = 5000;
const MAX_LINE = 4000;

/** `suite`: for a failure of the whole file, a digest of its whole error text, or "" until the output shows it. */
type Identity = { project?: string; tests: string[]; suite?: string };
export type Failing = { files: string[]; complete: boolean; unaccounted?: boolean; identities?: Record<string, Identity> };
/** Reads a check's output line by line as it streams and names the test files that failed. `complete` only when the
 *  runners' own failed-file counts match the files found and no failure is left that no file accounts for. `ran` names
 *  the test files the output shows running, passed or failed. */
export function failureScan(turboPrefix?: string) {
  let turboRan = false;
  const files = new Set<string>(), ran = new Set<string>();
  const identities = new Map<string, Identity>();
  let counted = 0, untied = false, partial = "", names = 0, current = "";
  // Whole-file failures whose error text is every line with content up to the next marker, since a heading such as Jest's
  // "encountered an unexpected token" names no cause. Vitest prints a shared error once, below all its files.
  let awaiting: string[] = [], diagnostic = createHash("sha256"), described = false;
  const settle = () => {
    if (described) {
      const suite = diagnostic.digest("hex");
      for (const file of awaiting) identities.get(file)!.suite = suite;
    }
    awaiting = [];
    diagnostic = createHash("sha256");
    described = false;
  };
  const wholeFile = (file: string) => {
    const identity: Identity = identities.get(file) ?? { tests: [] };
    identity.suite ??= "";
    identities.set(file, identity);
    if (identity.suite === "") awaiting.push(file);
  };
  const identify = (file: string, project?: string, test?: string) => {
    if (!project && !test) return;
    const identity: Identity = identities.get(file) ?? { project, tests: [] };
    if (project && identity.project && project !== identity.project) untied = true;
    if (project) identity.project = project;
    if (test && !identity.tests.includes(test)) {
      if (++names > MAX_RAN) untied = true;
      else identity.tests.push(test);
    }
    identities.set(file, identity);
  };
  const read = (raw: string) => {
    let line = raw.replace(ANSI, "");
    if (turboPrefix && line.startsWith(turboPrefix)) {
      line = line.slice(turboPrefix.length);
      if (/^cache (?:miss, executing|hit, replaying logs|bypass, force executing) [a-f0-9]+\s*$/.test(line)) turboRan = true;
    }
    if (awaiting.length) {
      const file = FAILED_FILE.some(re => re.test(line));
      if (file || PASSED_FILE.test(line) || SECTION.test(line) || FAILED_COUNT.some(re => re.test(line))) {
        if (described || !file) settle();
      } else if (line.trim()) {
        diagnostic.update(line.trim() + "\n");
        described = true;
      }
    }
    const task = line.replace(TASK_PREFIX, "");
    if (task !== line && !/\b0 (?:failed|errors?)\b/.test(task) && [...FAILED_FILE, ...FAILED_COUNT, ...UNTIED].some(re => re.test(task))) {
      untied = true;
      const match = FAILED_FILE.map(re => re.exec(task)).find(Boolean);
      // Vitest marks a project with |name|, so only a Jest heading can hold a bare project name before the path.
      const file = !match ? "" : match[1] || match[4] || /❯| > /.test(task) ? match[2]! : named(match[2]!).file;
      if (file && safeFile(file) && !(match![4] && match![4] !== file) && files.size < MAX_FAILING) files.add(file);
      return;
    }
    if (raw.length > MAX_LINE) {
      if (/^\s*(?:FAIL|❯|●|Test Files|Test Suites:)/.test(line)) untied = true;
      return;
    }
    for (const re of FAILED_FILE) {
      const match = re.exec(line);
      if (!match) continue;
      const { file, project } = named(match[2]!, match[1]);
      current = "";
      if (!safeFile(file) || (files.size >= MAX_FAILING && !files.has(file)) || (match[4] && match[4] !== file)) untied = true;
      else {
        files.add(file);
        current = file;
        if (ran.size < MAX_RAN) ran.add(file);
        identify(file, project, match[4] ?? match[3]?.trim());
        if (match[4]) wholeFile(file);
      }
      return;
    }
    const passed = PASSED_FILE.exec(line);
    if (passed) {
      current = "";
      const { file, project } = named(passed[2]!, passed[1]);
      if (safeFile(file) && (ran.size < MAX_RAN || ran.has(file))) {
        ran.add(file);
        identify(file, project);
      }
      return;
    }
    const test = /^\s*●\s+(.+)$/.exec(line)?.[1];
    if (current && test) {
      identify(current, undefined, test.trim());
      if (test.trim() === "Test suite failed to run") wholeFile(current);
    }
    for (const re of FAILED_COUNT) {
      const n = re.exec(line)?.[1];
      if (n) { current = ""; counted += Number(n); return; }
    }
    if (/^\s*FAIL\b/.test(line) || UNTIED.some(re => re.test(line))) untied = true;
  };
  const flush = () => { if (partial) { read(partial); partial = ""; } };
  return {
    push(text: string) {
      const lines = (partial + text).split(/\r\n|\n|\r/);
      partial = lines.pop()!.slice(0, MAX_LINE + 1);
      for (const line of lines) read(line);
    },
    result(): Failing {
      flush();
      if (awaiting.length) settle();
      const complete = !untied && counted > 0 && counted === files.size;
      return { files: [...files], complete, ...(!complete && (untied || counted > 0) && { unaccounted: true }),
        ...(identities.size && { identities: Object.fromEntries(identities) }) };
    },
    turboRan() {
      flush();
      return turboRan;
    },
    ran(): string[] {
      flush();
      return [...ran];
    },
  };
}

export function scanFailures(out: string): Failing {
  const scan = failureScan();
  scan.push(out);
  return scan.result();
}

export function scanRan(out: string): string[] {
  const scan = failureScan();
  scan.push(out);
  return scan.ran();
}

export const hostBudget = (cores: number) => Math.max(1, cores - 2);

export const boxBudget = (limits: CheckLimits) => limits.budget ?? hostBudget(cpus().length);
export const runBudget = (limits: CheckLimits) => Math.min(boxBudget(limits), limits.repoBudget ?? Infinity, limits.capacity ?? Infinity);

/** Reserve a wave atomically across supervisors. Keep the admission lock while waiting for
 * existing checks to drain, then pass it on immediately. A crash releases all locks. */
export async function withWorkers<T>(home: string, limits: CheckLimits, lock: typeof tryKernelLock,
  deadline: number, stop: () => boolean, run: (count: number) => Promise<T>, exclusive = false): Promise<T> {
  // Scan the entire shared pool even when this unit can only occupy a few of its slots.
  const budget = boxBudget(limits), share = runBudget(limits);
  const count = Math.min(limits.workers ?? share, share);
  const needed = exclusive ? share : count;
  const directory = join(home, "fleet", "check-slots");
  const take = (name: string) => {
    const slot = lock(join(directory, name));
    if (slot.status === "unavailable") throw new Error("Cannot lock host check budget");
    return slot.status === "held" ? slot.release : undefined;
  };
  let admit: (() => void) | undefined;
  const slots = new Map<number, () => void>();
  try {
    while (!stop() && Date.now() < deadline) {
      admit ??= take("admission");
      if (admit) {
        for (let i = 0; i < budget && slots.size < needed; i++) {
          if (slots.has(i)) continue;
          const free = take(String(i));
          if (free) slots.set(i, free);
        }
        if (slots.size === needed) {
          admit();
          admit = undefined;
          return await run(count);
        }
      }
      await Bun.sleep(50);
    }
    throw new Error(stop() ? "Run ended while waiting for host workers" : "Host worker queue timed out");
  } finally {
    for (const free of slots.values()) free();
    admit?.();
  }
}
