import type { CheckSpec } from "../jobs/check-recipe";

// Serialized for the box. Only the comparison results leave the synced repository.
export function workflowReader(taskRunner: { command: string; envPrefix: string }, scriptName: RegExp, posix: typeof import("node:path").posix, checks: CheckSpec[] = []) {
  type Scope = { dir: string; workspace?: string; exclusions?: string[] };
  type Invocation = Scope & { partial?: boolean; script: string; kind: CheckSpec["kind"] };
  type Defaults = { run?: { "working-directory"?: string } };
  type Settings = { env?: unknown; services?: unknown; container?: unknown };
  type Conditional = { if?: unknown; "continue-on-error"?: unknown };
  type Step = Settings & Conditional & { uses?: string; run?: string; "working-directory"?: string };
  type Job = Settings & Conditional & { defaults?: Defaults; uses?: string; steps?: Step[]; strategy?: { matrix?: unknown } };
  type Workflow = Settings & { on?: unknown; defaults?: Defaults; jobs?: Record<string, Job> };

  const configured = new Map(checks.map(c => [c.script, c.kind]));
  function kindOf(script: string): CheckSpec["kind"] | undefined {
    if (configured.has(script)) return configured.get(script);
    if (/^build(?:$|[:.-])/.test(script)) return "build";
    if (/^test(?:$|[:.-])/.test(script)) return "test";
    if (/^(?:type-?check|check-types)(?:$|[:.-])/.test(script)) return "typecheck";
    if (/^lint(?:$|[:.-])/.test(script)) return "lint";
  }

  /** A command's words with their quotes removed, so a quoted word keeps its spaces. None when a quote is left open. */
  function shellWords(command: string): string[] | undefined {
    const words: string[] = [], word = /\s*((?:[^\s'"]|'[^']*'|"[^"]*")+)/y;
    let at = 0;
    for (let m = word.exec(command); m; m = word.exec(command)) {
      words.push(m[1]!.replace(/'([^']*)'|"([^"]*)"/g, "$1$2"));
      at = word.lastIndex;
    }
    return command.slice(at).trim() ? undefined : words;
  }

  /** A line without its shell comment: the text from an unquoted `#` that starts a word. */
  function uncommented(line: string) {
    let quote = "";
    for (let i = 0; i < line.length; i++) {
      const c = line[i]!;
      if (quote) { if (c === quote) quote = ""; }
      else if (c === "'" || c === '"') quote = c;
      else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i).trimEnd();
    }
    return line;
  }

  /** A selector naming one package or directory, not a pattern such as `shop...` that may select others. */
  const literalSelector = (w: string) => /^[\w@./-]+$/.test(w) && !w.includes("...");

  function invocation(line: string, cwd: string): Invocation | undefined {
    if (typeof cwd !== "string" || cwd.includes("$")) return;
    const cd = /^cd ([\w@./-]+)\s*&&\s*/.exec(line);
    if (cd) { cwd = posix.join(cwd, cd[1]!); line = line.slice(cd[0].length); }
    const words = shellWords(line);
    if (!words) return;
    const manager = words.shift();
    if (!manager || !["npm", "pnpm", "yarn", "bun"].includes(manager)) return;
    let workspace: string | undefined;
    const spec = /^(--workspace|-w|--prefix|--cwd|--dir|-C|--filter|workspace)(?:=(.+))?$/;
    const selector = () => {
      const m = spec.exec(words[0] ?? "");
      if (!m) return true;
      words.shift();
      const value = m[2] ?? words.shift();
      if (!value || !literalSelector(value)) return false;
      if (["--prefix", "--cwd", "--dir", "-C"].includes(m[1]!)) cwd = posix.join(cwd, value);
      else workspace = value.replace(/^\.\//, "");
      return true;
    };
    if (!selector()) return;
    const explicit = words[0] === "run" || words[0] === "run-script";
    if (explicit) words.shift();
    const script = words.shift() ?? "", kind = kindOf(script);
    if (!kind || !scriptName.test(script) || (!explicit && manager !== "pnpm" && manager !== "yarn" && !(manager === "npm" && script === "test"))) return;
    if (words.length && (workspace || !selector())) return;
    if (words.length || !/^[\w@./-]+$/.test(cwd) || cwd.startsWith("/") || cwd.split("/").includes("..")) return;
    return { dir: posix.normalize(cwd).replace(/\/$/, ""), workspace, script, kind };
  }

  type Row = Record<string, string>;
  const scalar = (v: unknown) => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
  const literalRows = (list: unknown): Row[] => Array.isArray(list) ? list.filter(e => e && typeof e === "object" && !Array.isArray(e))
    .map(e => Object.fromEntries(Object.entries(e as object).filter(([, v]) => scalar(v)).map(([k, v]) => [k, String(v)]))) : [];

  /** The job's literal matrix combinations: the cross product of its lists less `exclude`, then `include`. */
  function matrixRows(job: Job): Row[] {
    const m = job.strategy?.matrix;
    if (!m || typeof m !== "object" || Array.isArray(m)) return [{}];
    let rows: Row[] = [{}], crossed = false;
    for (const [key, values] of Object.entries(m)) {
      if (key === "include" || key === "exclude" || !Array.isArray(values)) continue;
      crossed = true;
      // An object value leaves its expressions unresolved, so the job is still read and what Fleet cannot read stays partial.
      rows = rows.flatMap(row => values.map(v => scalar(v) ? { ...row, [key]: String(v) } : row));
    }
    const excluded = literalRows((m as Record<string, unknown>).exclude);
    rows = rows.filter(row => !excluded.some(e => Object.entries(e).every(([k, v]) => row[k] === v)));
    const included = literalRows((m as Record<string, unknown>).include);
    return crossed ? [...rows, ...included] : included.length ? included : [{}];
  }

  /** A runner command's --filter values and its other words, up to a standalone `--`: the words after it are the runner's own arguments. */
  function runnerWords(command: string) {
    const words = shellWords(command.trim());
    if (!words) return;
    const executable = words.shift();
    const end = words.indexOf("--"), filters: string[] = [], rest: string[] = [];
    for (let i = 0; i < (end < 0 ? words.length : end); i++) {
      const m = /^(?:--filter|-F)(?:=(.+))?$/.exec(words[i]!);
      if (m) filters.push(m[1] ?? words[++i] ?? "");
      else rest.push(words[i]!);
    }
    const exclusions = filters.filter(f => f.startsWith("!")).map(f => f.slice(1).replace(/^\.\//, ""));
    return { executable, workspaces: filters.filter(f => !f.startsWith("!")), exclusions, rest };
  }

  function rootTasks(line: string, cwd: string): Invocation[] | undefined {
    if (/[&|;]/.test(line) || posix.normalize(cwd).replace(/\/$/, "") !== ".") return;
    if (checks.some(c => c.turbo)) line = line.replace(/^(?:VITEST_(?:MAX_(?:WORKERS|THREADS|FORKS)|MIN_(?:THREADS|FORKS))=\d+\s+)+/, "");
    const words = runnerWords(line);
    if (!words) return;
    const { executable, exclusions, workspaces, rest } = words;
    const runner = executable === "npx" || executable === "bunx" ? rest.shift() : executable;
    if (runner?.replace(/^(?:\.\/)?node_modules\/\.bin\//, "") !== taskRunner.command || rest.shift() !== "run") return;
    if (workspaces.length === 1 && !exclusions.length && literalSelector(workspaces[0]!) && !line.includes(" -- ")) {
      const check = checks.find(c => c.turbo && c.script === rest[0]);
      if (check && rest.slice(1).every(arg => /^(?:--cache=local:rw|--cache-dir=[\w./-]+|--log-prefix=(?:none|task)|--output-logs=full|--ui=stream|--env-mode=loose|--concurrency=1)$/.test(arg)))
        return [{ dir: ".", workspace: workspaces[0]!, script: check.script, kind: check.kind }];
    }
    if (workspaces.length || !exclusions.length || !exclusions.every(literalSelector) || !rest.length || !rest.every(t => scriptName.test(t))) return;
    return rest.flatMap(script => {
      const kind = kindOf(script);
      return kind ? [{ dir: ".", exclusions, script, kind }] : [];
    });
  }

  /** Task names each command of a runner line passes for the packages that command selects with --filter. */
  function filteredTasks(line: string, cwd: string): Invocation[] {
    return line.split(/&&|\|\|?|;/).flatMap(command => {
      const words = runnerWords(command);
      if (!words?.workspaces.length || !words.workspaces.every(literalSelector)) return [];
      // A quoted list such as "test:a, test:b" is one word: split it on its commas.
      const scripts = words.rest.flatMap(w => w.split(",")).map(t => t.trim()).filter(t => scriptName.test(t) && kindOf(t));
      return words.workspaces.flatMap(w => scripts.map(script => ({ dir: cwd, workspace: w.replace(/^\.\//, ""), script, kind: kindOf(script)! })));
    });
  }

  /** The packages a line Fleet cannot read may test: those its filters name, else its own directory. None is known for a
   *  command at the root without a filter, which may test any package. */
  function lineScopes(line: string, cwd: string): Scope[] | undefined {
    const scopes: Scope[] = [];
    for (const command of line.split(/&&|\|\|?|;/).map(c => c.trim()).filter(Boolean)) {
      if (/^(?:cd|pushd|popd)(?:\s|$)/.test(command)) {
        const cd = /^cd\s+([\w@./-]+)$/.exec(command);
        if (!cd) return;
        cwd = posix.join(cwd, cd[1]!);
        continue;
      }
      const dir = posix.normalize(cwd).replace(/\/$/, ""), words = runnerWords(command);
      if (!words || !/^[\w@./-]+$/.test(dir) || dir.startsWith("/") || dir.split("/").includes("..")) return;
      if (!words.workspaces.every(literalSelector)) return;
      if (words.workspaces.length) scopes.push(...words.workspaces.map(w => ({ dir, workspace: w.replace(/^\.\//, "") })));
      else if (dir === ".") return;
      else scopes.push({ dir });
    }
    return scopes;
  }

  /** The directory a line's `cd` commands leave its shell in: none when one is not a literal `cd`. */
  function cdTo(line: string, cwd: string) {
    for (const command of line.split(/&&|\|\|?|;/).map(c => c.trim())) {
      if (!/^(?:cd|pushd|popd)(?:\s|$)/.test(command)) continue;
      const cd = /^cd\s+([\w@./-]+)$/.exec(command);
      if (!cd) return;
      cwd = posix.join(cwd, cd[1]!);
    }
    return cwd;
  }

  /** The tasks a job runs, in its order, for each matrix combination: script invocations and filtered task lists.
   *  `unread`: the packages lines Fleet cannot read apply to, with `everywhere` set where those packages are unknown. */
  function jobTasks(workflow: Workflow, job: Job, steps: Step[]) {
    const tasks: Invocation[] = [], unread: Scope[] = [];
    let everywhere = false;
    for (const row of matrixRows(job)) {
      for (const step of steps) {
        const cwd = workingDirectory(workflow, job, step);
        if (optional(step)) continue;
        if (typeof step.run !== "string") {
          if (typeof step.uses !== "string" || !setupAction.test(step.uses)) everywhere = true;
          continue;
        }
        // No task name comes from an unresolved expression, such as a conditional naming two tasks.
        const text = step.run.replace(/\$\{\{\s*matrix\.([\w-]+)\s*\}\}/g, (whole, key: string) => row[key] ?? whole)
          .replace(/\$\{\{[\s\S]*?\}\}/g, () => "${{}}");
        const lines = text.replace(/\\\r?\n/g, " ").split(/\r?\n/).map(s => uncommented(s.trim())).filter(Boolean);
        if (typeof cwd !== "string" || !lines.length) everywhere = true;
        if (typeof cwd !== "string") continue;
        const partial = [workflow, job, step].some(dependsOnSettings);
        // Lines after a line that changes directory are not read, only scoped to the directory it leaves.
        let dir: string | undefined = cwd;
        for (const line of lines) {
          if (dir === undefined) { everywhere = true; break; }
          const moved = dir !== cwd, call = moved ? undefined : invocation(line, cwd);
          const calls = moved ? undefined : call ? [call] : rootTasks(line, cwd);
          if (calls) {
            tasks.push(...calls.map(t => partial ? { ...t, partial } : t));
          } else {
            if (literalCommand.test(line) && testCommand.test(line) && !/^(?:npm|pnpm|yarn|echo|printf)\s/.test(line) &&
                /^[\w@./-]+$/.test(dir) && !dir.startsWith("/") && !dir.split("/").includes("..")) {
              tasks.push({ dir: posix.normalize(dir).replace(/\/$/, ""), script: line, kind: "test", partial });
            }
            if (!moved) tasks.push(...filteredTasks(line, cwd).map(t => partial ? { ...t, partial } : t));
            if (!setupCommand.test(line) && !coverageUpload.test(line)) {
              const scopes = lineScopes(line, dir);
              if (scopes) unread.push(...scopes);
              else everywhere = true;
            }
          }
          dir = cdTo(line, dir);
        }
      }
    }
    return { tasks, unread, everywhere };
  }

  function appliesTo(c: Scope, dir: string, name: unknown) {
    if (c.exclusions) return dir !== "." && !c.exclusions.some(w => w === dir || w === name);
    return c.workspace ? c.workspace === name || c.workspace === dir : c.dir === dir;
  }

  // Only complete setup commands can be ignored. A shell suffix or an expression might run another check.
  const setupAction = /^(?:actions\/(?:checkout|setup-[\w-]+|cache(?:\/(?:restore|save))?|upload-artifact)|oven-sh\/setup-bun|pnpm\/action-setup|codecov\/(?:codecov-action|test-results-action)|coverallsapp\/github-action)@[\w.-]+$/i;
  const setupCommand = /^(?:npm ci|(?:npm|pnpm|yarn|bun) install)(?: --(?:frozen-lockfile|immutable|ignore-scripts|no-audit|no-fund))*$/;
  const coverageUpload = /^(?:(?:bunx|npx) )?(?:codecov(?: upload-process)?|coveralls)(?: [\w@./:=+-]+)*$/;

  function branchMatches(patterns: unknown, branch: string) {
    if (!Array.isArray(patterns)) throw new Error("Expected branch patterns");
    let included = false;
    for (const pattern of patterns) {
      const negative = pattern.startsWith("!");
      if (new Bun.Glob(negative ? pattern.slice(1) : pattern).match(branch)) included = !negative;
    }
    return included;
  }

  function runsOnDefault(on: unknown, branch?: string) {
    if (typeof on === "string" || Array.isArray(on)) {
      const events = Array.isArray(on) ? on : [on];
      return events.includes("pull_request") || events.includes("push");
    }
    if (!on || typeof on !== "object") return false;
    return ["pull_request", "push"].some(event => {
      if (!Object.hasOwn(on, event)) return false;
      const filters = (on as Record<string, Record<string, unknown> | null>)[event] ?? {};
      if (event === "push" && ("tags" in filters || "tags-ignore" in filters) &&
          !("branches" in filters || "branches-ignore" in filters)) return false;
      if (!branch) return true;
      return (!filters.branches || branchMatches(filters.branches, branch)) &&
        (!filters["branches-ignore"] || !branchMatches(filters["branches-ignore"], branch));
    });
  }

  const staticValue = (value: unknown, expected: boolean) =>
    value === expected || (typeof value === "string" && value.trim().replace(/^\$\{\{\s*|\s*\}\}$/g, "") === String(expected));
  const optional = (node: Conditional) => staticValue(node.if, false) || staticValue(node["continue-on-error"], true);
  const harmlessEnv = /^(?:CI|FORCE_COLOR|NO_COLOR|NODE_OPTIONS|TERM|DO_NOT_TRACK|NEXT_TELEMETRY_DISABLED)$/;
  function dependsOnSettings({ env, services, container }: Settings) {
    if (services !== undefined || container !== undefined) return true;
    if (env === undefined) return false;
    if (!env || typeof env !== "object" || Array.isArray(env)) return true;
    return Object.entries(env).some(([key, value]) => !(harmlessEnv.test(key) ||
      (key.startsWith(taskRunner.envPrefix) && /^\w+$/.test(key.slice(taskRunner.envPrefix.length)))) ||
      !["string", "number", "boolean"].includes(typeof value) || /\$\{\{[\s\S]*\bsecrets\b/i.test(String(value)));
  }

  function workingDirectory(workflow: Workflow, job: Job, step: Step) {
    return step["working-directory"] ?? job.defaults?.run?.["working-directory"] ?? workflow.defaults?.run?.["working-directory"] ?? ".";
  }

  const literalCommand = /^[\w./-]+(?:[ \t]+(?:[\w@./:=,+%-]+|'[\w@./:=,+%<>!-]+'|"[\w@./:=,+%<>!-]+"))*$/;
  const testCommand = /^(?:(?:[\w./-]+\s+)?(?:-m\s+)?(?:[\w./-]*tests?|jest|rspec|--test)|make check)(?:\s|$)/i;

  return function workflowChecks(sources: (string | { path: string; source: string })[], branch?: string) {
    const commands: Invocation[] = [], unread: Scope[] = [];
    let everywhere = false, active = false;
    for (const input of sources) {
      try {
        const workflow = Bun.YAML.parse(typeof input === "string" ? input : input.source) as Workflow;
        if (!runsOnDefault(workflow.on, branch)) continue;
        if (!workflow.jobs || typeof workflow.jobs !== "object" || !Object.keys(workflow.jobs).length) throw new Error("Missing jobs");
        active = true;
        for (const job of Object.values(workflow.jobs)) {
          if (optional(job)) continue;
          if (job.uses !== undefined || !Array.isArray(job.steps) || !job.steps.length) { everywhere = true; continue; }
          const read = jobTasks(workflow, job, job.steps);
          commands.push(...read.tasks);
          unread.push(...read.unread);
          if (read.everywhere) everywhere = true;
        }
      } catch { everywhere = true; }
    }
    function coverage(scripts: Record<string, unknown>, names: string[]) {
      const covered = new Set(names);
      for (const name of covered) {
        const body = scripts[name];
        if (typeof body !== "string") continue;
        for (const part of body.split("&&")) {
          const command = part.trim().replace(/^(?:[A-Za-z_]\w*=(?:[^\s'"]|'[^']*'|"[^"]*")*\s+)+/, "");
          if (/^(?:cd|pushd|popd)\s/.test(command)) break;
          const call = invocation(command, ".");
          if (call && !call.workspace && call.dir === ".") covered.add(call.script);
          else if (literalCommand.test(command)) covered.add(command);
        }
      }
      return covered;
    }
    function forPackage(dir: string, name: unknown, scripts?: Record<string, unknown>) {
      const applies = (c: Scope) => appliesTo(c, dir, name);
      // A workspace-wide run skips packages that don't define the requested task.
      const matches = commands.filter(c => applies(c) && (!c.exclusions || !scripts || typeof scripts[c.script] === "string"));
      return {
        checks: [...new Map(matches.map(c => [c.script, c])).values()],
        partial: everywhere || unread.some(applies) || matches.some(c => c.partial),
      };
    }
    return { active, commands, coverage, everywhere, partial: everywhere || unread.length > 0, forPackage };
  };
}

type Manifest = { name?: string; workspaces?: unknown; scripts?: Record<string, unknown> };

export function taskDrift(ci: ReturnType<ReturnType<typeof workflowReader>>, checks: CheckSpec[], paths: string[],
  manifest: (dir: string) => Manifest, globsFor: typeof import("../jobs/check-scope").workspaceGlobs,
  defaults: typeof import("../jobs/check-recipe").packageChecks): string[] {
  if (!ci.active) return [];
  const root = manifest("."), globs = globsFor(root.workspaces);
  const packages = new Map([[".", root]]);
  for (const path of paths) {
    if (!path.endsWith("/package.json")) continue;
    const dir = path.slice(0, -"/package.json".length);
    if (globs?.some(g => !g.not && g.glob.match(dir)) && !globs.some(g => g.not && g.glob.match(dir)))
      packages.set(dir, manifest(dir));
  }
  const names = new Map([...packages].map(([dir, pkg]) => [pkg.name, dir]));
  const dirs = new Set([...packages.keys(), ...checks.flatMap(c => c.package ?? []),
    ...ci.commands.map(c => c.workspace ? names.get(c.workspace) ?? c.workspace : c.dir)]);
  const warnings: string[] = [];
  let partial = ci.everywhere;
  const roots = checks.filter(c => c.scope === "root");
  const automatic = !checks.length || checks.some(c => c.package !== undefined);
  for (const dir of dirs) {
    const pkg = packages.get(dir), scripts = pkg?.scripts ?? {};
    const observed = ci.forPackage(dir, pkg?.name, scripts);
    const reported = new Set(observed.checks.map(c => c.script));
    const explicit = checks.filter(c => c.scope === "root" ? dir === "." :
      c.package !== undefined ? c.package === dir : packages.has(dir) && (dir !== "." || !globs));
    const selected = automatic && !explicit.some(c => !c.scope) ? [...explicit, ...defaults(scripts)] : explicit;
    const effective = selected.filter(c => c.scope || !roots.some(r => r.kind === c.kind && r.when?.includes(dir)));
    const covered = ci.coverage(scripts, effective.map(c => c.script));
    const inCI = ci.coverage(scripts, [...reported]);
    for (const check of effective) {
      const body = scripts[check.script];
      if (explicit.includes(check) && !inCI.has(check.script) && !(typeof body === "string" && inCI.has(body.trim()))) {
        if (observed.partial) partial = true;
        else warnings.push(`${dir} Fleet runs ${check.script}, absent from CI`);
      }
    }
    for (const task of reported) if (!covered.has(task)) warnings.push(`${dir} CI runs ${task}, uncovered by Fleet`);
  }
  if (partial) warnings.unshift("workflow partially read");
  return warnings;
}
