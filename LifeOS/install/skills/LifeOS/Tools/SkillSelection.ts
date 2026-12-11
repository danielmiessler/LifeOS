import { lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { CORE_SKILLS } from "./CoreSkills";

export interface SkillPlan {
  core: readonly string[];
  available: string[];
  selected: string[];
  closure: string[];
  blockers: string[];
}

const SKIP = new Set([".git", ".next", "node_modules", "USER", "MEMORY", "test", "tests", "__tests__", "fixtures", "out", "dist"]);
const SCRIPT = /\.(?:[cm]?[jt]sx?|sh|bash|py|rb)$/i;
const CODE = /\.(?:[cm]?[jt]sx?)$/i;
const TRANSPILERS = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

function skillDirectories(dir: string, includeLinks = false): string[] {
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith(".") && (entry.isDirectory() ||
      (includeLinks && entry.isSymbolicLink() && statSync(join(dir, entry.name), { throwIfNoEntry: false })?.isDirectory())))
    .map((entry) => entry.name).sort();
}

export const availableSkills = (payloadInstall: string): string[] => {
  const dir = join(payloadInstall, "skills");
  return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ? skillDirectories(dir) : [];
};
export const placedSkills = (configRoot: string): string[] => skillDirectories(join(configRoot, "skills"), true);

/** The frontmatter `description` of a SKILL.md, folded to one line: plain, quoted, or a `>` / `|` block. */
export function skillDescription(text: string): string | null {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
  if (!frontmatter) return null;
  const lines = frontmatter.split(/\r?\n/);
  const at = lines.findIndex((line) => /^description:/.test(line));
  if (at < 0) return null;
  const inline = lines[at].slice("description:".length).trim();
  const parts = /^[>|][+-]?$/.test(inline) || inline === ""
    ? lines.slice(at + 1).filter((_, i, rest) => rest.slice(0, i + 1).every((line) => /^\s+\S|^\s*$/.test(line))).map((line) => line.trim())
    : [inline.replace(/^(["'])([\s\S]*)\1$/, "$2")];
  const folded = parts.join(" ").replace(/\s+/g, " ").trim();
  return folded || null;
}

/** A skill's one-line summary for listings: the first sentence of its SKILL.md description, or null when it has none. */
export function skillSummary(payloadInstall: string, name: string): string | null {
  const file = join(payloadInstall, "skills", name, "SKILL.md");
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return null;
  const description = skillDescription(readFileSync(file, "utf8"));
  if (!description) return null;
  return /^.*?[.!?](?=\s|$)/.exec(description)?.[0] ?? description;
}

/** A slash command is usable only when all skills it references are placed. */
export function commandsForSkills(installRoot: string, placed: ReadonlySet<string>, selected?: ReadonlySet<string>): Set<string> {
  const root = join(installRoot, "commands");
  const commands = new Set<string>();
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
      const path = posix.join(rel, entry.name);
      if (entry.isDirectory() && !SKIP.has(entry.name)) walk(path);
      if (!entry.isFile()) continue;
      const skills = path.endsWith(".md") ? [...readFileSync(join(root, path), "utf8")
        .matchAll(/(?:^|[^\w.-])skills\/([\w.-]+)(?=\/)|\bSkill\(\s*(["'])([\w.-]+)\2/g)]
        .map(([, pathSkill, , invokedSkill]) => pathSkill ?? invokedSkill!) : [];
      if (skills.every((name) => placed.has(name)) && (!selected || skills.some((name) => selected.has(name)))) {
        commands.add(path);
      }
    }
  };
  if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) walk("");
  return commands;
}

/** Keep a dropped skill intact, and keep the entry point of every installed skill. */
export function preservesSkillPath(path: string, placed: ReadonlySet<string>, available: ReadonlySet<string>, descriptors: ReadonlySet<string>): boolean {
  const [root, name, child] = path.toLowerCase().replace(/\/$/, "").split("/");
  return root === "skills" && placed.has(name)
    && (child === undefined || child === "skill.md" || (descriptors.has(name) && !available.has(name)));
}

function skillForPath(path: string, from?: string): string | undefined {
  if (from && /^\.\.?\//.test(path)) {
    const target = posix.resolve("/", posix.dirname(from), path);
    return /^\/skills\/([\w.-]+)\//.exec(target)?.[1];
  }
  return /(?:^|\/)skills\/([\w.-]+)\//.exec(path)?.[1];
}

const SHELL_CALL = /(?:^|[\s`"';&|])(?:bun(?: run)?|bash|sh|python3?|ruby|node|source|exec)\s+["']?([^\s`"';&|]+)/g;

function commandPaths(text: string): string[] {
  return [...text.matchAll(SHELL_CALL)].map((match) => match[1]);
}

function contractPaths(text: string): string[] {
  const tools = text.split(/^#{1,6}\s+/m).filter((part) => /^Tools?\b/i.test(part));
  const paths = tools.flatMap((part) => [...part.matchAll(/(?:^|[\s`"'(])([^\s`"')]*\bskills\/[\w.-]+\/[^\s`"')]+)/g)]
    .map((match) => match[1]).filter((path) => SCRIPT.test(path)));
  const invocations = [...text.matchAll(/\b(?:run|invoke|execute)\s+`([^\s`]+)`/gi)]
    .map((match) => match[1]).filter((path) => SCRIPT.test(path));
  return [...commandPaths(text), ...paths, ...invocations];
}

// Bun parses module specifiers and removes comments before we look for command calls.
// Normalize literal join/resolve segments so both spellings of an installed path can be read.
function codePaths(source: string, file: string): { required: string[]; optional?: string[] } {
  const explicitPath = /\bskills(?:\/|["'])/.test(source);
  if (!explicitPath && !(file.startsWith("skills/") && source.includes("../"))) return { required: [] };
  const transpiler = /[jt]sx$/i.test(file) ? TRANSPILERS.tsx : TRANSPILERS.ts;
  source = source.replace(/^\uFEFF?#![^\n]*\n/, "");
  const imports = transpiler.scanImports(source).map(({ path }) => path);
  if (!explicitPath) return { required: imports };
  // Workflow DSL modules may return at top level because the workflow runner wraps their body.
  const text = /\/Intents\/[^/]+\.mjs$/.test(file)
    ? source.replace(/^\s*(?:\/\/.*|\/\*[\s\S]*?\*\/)\s*$/gm, "")
    : transpiler.transformSync(source);
  const code = text.replace(
    /(["'])skills\1\s*,\s*(["'])([\w.-]+)\2((?:\s*,\s*(["'])[\w./-]+\5)+)/g,
    (_, _quote, _nameQuote, name, rest: string) =>
      JSON.stringify(["skills", name, ...[...rest.matchAll(/["']([\w./-]+)["']/g)].map((match) => match[1])].join("/")),
  );
  const literalPaths = (text: string) => [...text.matchAll(/["'`]([^"'`\n]*\bskills\/[\w.-]+\/[^"'`\n\s]+)["'`]/g)]
    .map((match) => match[1]).filter((path) => !/\s/.test(path) && SCRIPT.test(path));
  const bindings = [...code.matchAll(/\b(?:const|let) ([$\w]+) = ([^;\n]+)/g)]
    .map(([, name, value]) => ({ name, paths: literalPaths(value) })).filter(({ paths }) => paths.length > 0);
  const guards = [...code.matchAll(/\bfunction (\w+)\((\w+)\)\s*\{\s*if \(!existsSync\(\2\)\)/g)]
    .map((match) => match[1]);
  const calls = [...code.matchAll(/\b(?:import|require|spawn(?:Sync)?|exec(?:File|FileSync|Sync)?|promisify\(execFile\))\([^;]+/g)]
    .map((match) => match[0]);
  calls.push(...[...code.matchAll(/(?:\bBun\.\$|(?<![\w$])\$)`[^`]+`/g)].map((match) => match[0]));
  const invoked = calls.flatMap((call) => [...literalPaths(call), ...commandPaths(call)]);
  const optional: string[] = [];
  for (const { name, paths } of bindings) {
    const token = name.replace(/\$/g, "\\$");
    if (!calls.some((call) => new RegExp(`(?<![\\w$])${token}(?![\\w$])`).test(call))) continue;
    // File-presence guards let optional integrations work on installs without their private tool.
    const guarded = new RegExp(`\\b(?:${["existsSync", ...guards].join("|")})\\(${token}\\)`).test(code);
    (guarded ? optional : invoked).push(...paths);
  }
  return { required: [...imports, ...invoked], optional };
}

type Visit = (file: string, required: string[], optional?: string[]) => void;

function scanFile(root: string, file: string, visit: Visit): void {
  const source = readFileSync(join(root, file), "utf8");
  try {
    if (CODE.test(file)) {
      const { required, optional } = codePaths(source, file);
      visit(file, required, optional);
    } else {
      visit(file, file.endsWith("/SKILL.md") ? contractPaths(source)
        : commandPaths(source.replace(/^\s*#.*$/gm, "").replace(/\\"/g, '"')));
    }
  } catch (err) {
    throw new Error(`${file}: ${String(err)}`);
  }
}

function scanTree(root: string, rel: string, visit: Visit, skipInstall = false): void {
  const dir = join(root, rel);
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const name = entry.name;
    const file = posix.join(rel, name);
    if (entry.isDirectory()) {
      if (!SKIP.has(name) && !(skipInstall && rel === "skills/LifeOS" && name === "install")) scanTree(root, file, visit, skipInstall);
      continue;
    }
    if (!entry.isFile() || /\.(?:test|spec)\./.test(name)) continue;
    const contract = name === "SKILL.md";
    if (!contract && !CODE.test(name) && !/\.(?:sh|bash)$/.test(name) && !/^(?:hooks|settings(?:\.system)?)\.json$/.test(name)) continue;
    scanFile(root, file, visit);
  }
}

/** Use only the staged payload. A locally installed copy cannot satisfy a payload dependency. */
export function planSkills(payloadInstall: string, selection: string, opts: {
  withCore: boolean;
  existing?: readonly string[];
}): SkillPlan {
  const available = availableSkills(payloadInstall);
  const core = opts.withCore ? CORE_SKILLS : [];
  const bases = new Set<string>(core);
  const plan: SkillPlan = { core, available, selected: [], closure: [], blockers: [] };
  const catalog = new Set(available);
  if (!available.length) {
    plan.blockers.push(`skills payload missing or empty: ${join(payloadInstall, "skills")} — fetch the full LifeOS release payload`);
    return plan;
  }
  const requested = selection === "all" ? available : opts.withCore && selection === "core" ? [] : selection.split(",").map((name) => name.trim());
  for (const name of requested) {
    if (!catalog.has(name)) plan.blockers.push(`Unknown skill ${JSON.stringify(name)}. Available: ${available.join(", ")}`);
    else bases.add(name);
  }
  for (const name of opts.existing ?? []) if (catalog.has(name)) bases.add(name);
  for (const name of core) if (!catalog.has(name)) plan.blockers.push(`Core skill ${name} is missing from the payload`);
  if (plan.blockers.length) return plan;

  const selected = new Set(bases);
  const missing = new Map<string, string>();
  const visit: Visit = (file, required, optional = []) => {
    const from = CODE.test(file) ? file : undefined;
    for (const [paths, requiredDependency] of [[required, true], [optional, false]] as const) {
      for (const path of paths) {
        const skill = skillForPath(path, from);
        if (!skill) continue;
        if (catalog.has(skill)) selected.add(skill);
        else if (requiredDependency && !missing.has(skill)) missing.set(skill, file);
      }
    }
  };
  try {
    if (opts.withCore) {
      for (const rel of ["hooks", "LIFEOS", "LifeOS", "statusline"]) scanTree(payloadInstall, rel, visit);
      for (const entry of readdirSync(payloadInstall, { withFileTypes: true })) {
        if (entry.isFile() && /^(?:settings\.system\.json|(?:lifeos_)?statusline(?:-command)?\.(?:ts|sh))$/i.test(entry.name)) {
          scanFile(payloadInstall, entry.name, visit);
        }
      }
    }
    for (const name of selected) scanTree(payloadInstall, `skills/${name}`, visit, true);
  } catch (err) {
    plan.blockers.push(`Could not scan skill dependencies: ${String(err)}`);
  }
  for (const [name, file] of missing) plan.blockers.push(`Skill dependency ${name} required by ${file} is missing from the payload`);
  plan.selected = [...selected].sort();
  plan.closure = plan.selected.filter((name) => !bases.has(name));
  return plan;
}
