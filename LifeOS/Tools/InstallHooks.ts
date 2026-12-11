#!/usr/bin/env bun
/**
 * InstallHooks — Setup step 7 (trust-gated). Additively merges the payload's
 * `install/hooks/hooks.json` into the harness `settings.json`: per matcher
 * bucket, idempotent by normalized command (and url for http entries), never
 * touching foreign entries. Backs up settings.json before writing. REFUSES on a
 * dev tree (the author's live source) unless --allow-dev.
 *
 * The skill's Setup intent shows the user the exact change (from the dry-run
 * counts) and gets explicit permission BEFORE calling this with --apply.
 *
 * Usage:
 *   bun InstallHooks.ts [--config-root <dir>] [--skill-root <dir>] [--harness claude-code] [--apply] [--allow-dev]
 *   (dry-run by default — reports added/skipped without writing)
 */

import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, dirname, join, resolve, sep, win32 } from "node:path";
import { homedir } from "node:os";
import { hookKey, isIdentityTemplate, mergeHooks, pruneRetiredHooks, pruneSupersededHooks, refuseDevInstallWrites, renderTemplateText, repointHookRoots, rewriteHookRoots } from "./InstallEngine";
import { detectEnv } from "./DetectEnv";
import { overlayIdentity } from "./OverlaySystem";
import { assertInstallerPath, copyInstallerFile, installerStat, unsafeConfigRootReason, writeInstallerFile } from "./lib/env-expand";

type Hooks = Parameters<typeof rewriteHookRoots>[0];

interface Args { configRoot: string; skillRoot: string; harness?: string; apply: boolean; allowDev: boolean; }

function parseArgs(): Args {
  const a = process.argv.slice(2);
  const get = (flag: string): string | undefined => {
    const i = a.indexOf(flag);
    return i >= 0 && a[i + 1] && !a[i + 1].startsWith("--") ? a[i + 1] : undefined;
  };
  const home = process.env.HOME || homedir(); // public issue #1729, @umair-a11y
  return {
    configRoot: resolve(get("--config-root") || process.env.CLAUDE_CONFIG_DIR || join(home, ".claude")),
    skillRoot: get("--skill-root") || join(import.meta.dir, ".."),
    harness: get("--harness"),
    apply: a.includes("--apply"),
    allowDev: a.includes("--allow-dev"),
  };
}

function payloadFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return [];
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile()) throw new Error(`hook payload is not a regular file: ${path}`);
    return [path.slice(dir.length + 1)];
  });
}

function hookEntries(hooks: Record<string, unknown>) {
  return Object.entries(hooks).flatMap(([event, groups]) => Array.isArray(groups)
    ? groups.flatMap((group) => Array.isArray(group?.hooks)
      ? group.hooks.filter((hook) => hook && typeof hook.command === "string").map((hook) => ({ event, matcher: group.matcher ?? "", hook }))
      : [])
    : []);
}

export function hookRegistrationKeys(hooks: Hooks, configRoot: string): Set<string> {
  return new Set(hookEntries(rewriteHookRoots(hooks, configRoot)).flatMap(({ event, matcher, hook }) => {
    const targets = scriptTargets(hook.command, configRoot);
    return targets.length ? [JSON.stringify([event, matcher, hookKey(hook, configRoot), targets])] : [];
  }));
}

/** Read static shell words, retaining quoted and escaped characters as part of their word. */
function scriptTargets(command: string, configRoot: string): string[] {
  const windows = win32.isAbsolute(configRoot) && !configRoot.startsWith("/");
  const slash = (path: string) => windows ? path.replace(/\\/g, "/") : path;
  const absoluteRoot = windows
    ? win32.normalize(configRoot)
    : resolve(configRoot);
  const root = `${slash(absoluteRoot).replace(/\/+$/, "")}/`;
  const targets = new Set<string>();
  const tokens = command.matchAll(/([;&|()\n]+)|((?:\\[\s\S]|"(?:\\.|[^"\\])*"|'[^']*'|\$\{[^}]*\}|[^\s;&|()'"\\])+)/g);
  let atCommand = true;
  for (const [, operator, raw] of tokens) {
    if (operator) { atCommand = true; continue; }
    if (!atCommand) continue;
    const word = raw.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'|\\([\s\S])/g, (_, double, single, escaped) =>
      double !== undefined ? double.replace(/\\([\\"$`])/g, "$1") : single ?? escaped);
    if (/^[A-Za-z_]\w*=/.test(word) || /^(?:if|elif|then|else|while|until|do|exec|command|env|time|!|\{)$/.test(word)) continue;
    if (/^(?:bun|node|bash|sh|zsh|deno|timeout|gtimeout)$/.test(basename(slash(word))) || word.startsWith("-") || /^\d+[smh]?$/.test(word)) continue;
    atCommand = false;
    const script = word.replace(/^\$(?:\{LIFEOS_DIR\}|LIFEOS_DIR)(?=\/)/, () => join(configRoot, "LIFEOS"))
      .replace(/^\$(?:\{(?:CLAUDE_CONFIG_DIR|CLAUDE_PLUGIN_ROOT)\}|CLAUDE_CONFIG_DIR|CLAUDE_PLUGIN_ROOT)(?=\/)/, () => configRoot);
    const portable = slash(script);
    if (portable.startsWith(root) && /^(?:hooks|LIFEOS\/TOOLS)\/.+\.(?:ts|js|sh)$/.test(portable.slice(root.length))) {
      const relative = portable.slice(root.length);
      targets.add(relative);
    }
  }
  return [...targets];
}

const displayTarget = (path: string): string => path.replace(/^hooks\//, "");

/** Config-root registrations whose executed files are absent after the copy. */
export function wiredButMissingHooks(hooks: Record<string, unknown>, configRoot: string): string[] {
  const paths = hookEntries(hooks).flatMap(({ hook }) => scriptTargets(hook.command, configRoot));
  return [...new Set(paths.filter((path) => !installerStat(join(configRoot, path))?.isFile()).map(displayTarget))].sort();
}

function main(): void {
  const { configRoot, skillRoot, harness, apply, allowDev } = parseArgs();

  const detectedHarness = detectEnv().harness.name;
  const effectiveHarness = harness ?? detectedHarness;
  if (effectiveHarness !== "claude-code") {
    console.log(JSON.stringify({
      ok: false,
      refused: "non-claude-code-harness",
      apply,
      harness: detectedHarness,
      detail: "Non-Claude harnesses must not receive Claude hook scripts or settings registrations. The core places hooks/lib library code for every install. See INSTALL.md § Harness integration.",
    }, null, 2));
    process.exit(1);
  }

  refuseDevInstallWrites(configRoot, [join(configRoot, "hooks"), join(configRoot, "settings.json")], allowDev);
  const unsafe = unsafeConfigRootReason(process.env.HOME || homedir(), configRoot);
  if (unsafe) throw new Error(unsafe);

  const hooksJsonPath = join(skillRoot, "install", "hooks", "hooks.json");
  if (!existsSync(hooksJsonPath)) {
    console.log(JSON.stringify({ ok: false, error: `payload hooks.json not found at ${hooksJsonPath}` }, null, 2));
    process.exit(1);
  }
  const rawIncoming = JSON.parse(readFileSync(hooksJsonPath, "utf-8"))?.hooks ?? {};
  // Resolve the payload's $HOME/.claude literals to THIS install's root before
  // merging — without it, an isolated profile's settings.json wires commands
  // that expand to the default profile at fire time
  // (discussion #1900 finding 1, @Patrickraveaux).
  const incoming = rewriteHookRoots(rawIncoming, configRoot);

  // The hook SCRIPTS (*.hook.ts|sh + lib/**) live beside hooks.json in the payload.
  // Merging hooks.json into settings.json wires commands that point at these files,
  // so they MUST be copied onto disk too — else every hook resolves to a nonexistent
  // file (audit 20260702, RC2). Kept atomic with the settings merge (same opt-in +
  // trust-gate): decline hooks → neither scripts nor settings entries land.
  const hooksPayloadDir = join(skillRoot, "install", "hooks");
  const hooksDestDir = join(configRoot, "hooks");
  const files = payloadFiles(hooksPayloadDir);
  const hookFiles = files.length;

  const settingsPath = join(configRoot, "settings.json");
  assertInstallerPath(settingsPath, configRoot);
  let settings: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    try {
      settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    } catch (e) {
      // ABORT on an unparseable EXISTING settings.json — never reset to {}.
      // The prior `catch { settings = {} }` silently dropped model / permissions /
      // env / statusLine and wrote a file containing ONLY "hooks", destroying the
      // user's Claude Code config when a hand edit leaves invalid JSON.
      console.log(JSON.stringify({
        ok: false, apply, settingsPath,
        error: `settings.json exists but is not valid JSON: ${e instanceof Error ? e.message : String(e)}. Refusing to write — fix the file (a trailing comma or a comment is the usual cause) and re-run. Your settings were NOT modified.`,
      }, null, 2));
      process.exit(1);
    }
  }
  const existingHooks = (settings.hooks && typeof settings.hooks === "object" ? settings.hooks : {}) as Record<string, never>;

  const retirementsPath = join(skillRoot, "install", "RETIREMENTS.json");
  const retirements = existsSync(retirementsPath)
    ? (JSON.parse(readFileSync(retirementsPath, "utf-8")).retirements ?? []).map((entry: { path: string }) => entry.path)
    : [];
  const { hooks: retainedHooks, pruned: retired } = pruneRetiredHooks(existingHooks as never, retirements, configRoot);
  // A custom-root profile installed before rewriteHookRoots still carries `$HOME/.claude` commands; the
  // dedup would keep them, so repoint our own entries at this root before merging.
  const { hooks: repairedHooks, repointed } = repointHookRoots(retainedHooks, incoming, configRoot, process.env.HOME || homedir());
  const { merged: wired, added, skipped } = mergeHooks(repairedHooks, incoming, configRoot);
  const { hooks: merged, pruned: superseded } = pruneSupersededHooks(wired, incoming, configRoot);
  const pruned = retired + superseded;

  const report = { ok: true, apply, settingsPath, added, skipped, pruned, repointed, events: Object.keys(merged).length, hooksDestDir, hookFiles };

  if (!apply) {
    console.log(JSON.stringify({ ...report, dryRun: true, note: "no changes written; re-run with --apply after permission" }, null, 2));
    process.exit(0);
  }

  // Deploy the hook scripts FIRST, THEN wire settings — the install is not
  // transactional across the two mutations, so ordering is the guard: a copy
  // failure must never leave settings.json pointing at hooks that aren't on
  // disk. The settings write below is the last mutation and is itself atomic
  // (temp+rename), so interruption leaves settings referencing a complete set of hooks.
  //
  const shippedMissing = new Set<string>();
  const collisions = new Set<string>();
  let identity: ReturnType<typeof overlayIdentity> | undefined;
  const matchesPayload = (source: string, destination: string): boolean => {
    try {
      const shipped = readFileSync(source);
      const deployed = readFileSync(destination);
      if (shipped.equals(deployed)) return true;
      if (!isIdentityTemplate(source)) return false;
      const template = shipped.toString("utf8");
      if (!shipped.equals(Buffer.from(template))) return false;
      identity ??= overlayIdentity(configRoot, join(skillRoot, "install"));
      if (identity.missing.length) return false;
      const rendered = renderTemplateText(source, template, identity.vars);
      return Buffer.from(rendered.text).equals(deployed);
    } catch {
      return false;
    }
  };
  // Hooks can load libraries transitively or dynamically. The hook bundle is
  // wired together, so every pre-existing shipped library must match.
  for (const file of files.filter((path) => path.startsWith("lib" + sep))) {
    const destination = join(hooksDestDir, file);
    try {
      assertInstallerPath(destination, configRoot);
      const deployed = installerStat(destination);
      if (deployed && (!deployed.isFile() || !matchesPayload(join(hooksPayloadDir, file), destination))) {
        collisions.add(file);
      }
    } catch {
      collisions.add(file);
    }
  }
  const signature = ({ event, matcher, hook }: ReturnType<typeof hookEntries>[number]) => JSON.stringify([event, matcher, hook.command]);
  const installed = new Set(hookEntries(existingHooks).map(signature));
  const final = new Set(hookEntries(merged).map(signature));
  for (const entry of hookEntries(incoming)) {
    const { hook } = entry;
    const identity = signature(entry);
    const newlyWired = final.has(identity) && !installed.has(identity);
    for (const path of scriptTargets(hook.command, configRoot)) {
      const destination = join(configRoot, path);
      assertInstallerPath(destination, configRoot);
      const source = join(skillRoot, "install", path);
      const shipped = installerStat(source)?.isFile();
      const deployed = installerStat(destination)?.isFile();
      if (!deployed && !(path.startsWith("hooks/") && shipped)) shippedMissing.add(displayTarget(path));
      else if (newlyWired && (!shipped || (deployed && !matchesPayload(source, destination)))) collisions.add(displayTarget(path));
    }
  }
  if (shippedMissing.size || collisions.size) {
    console.log(JSON.stringify({ ...report, ok: false, written: false, shippedMissing: [...shippedMissing].sort(), collisions: [...collisions].sort(),
      error: "shipped hook registrations have missing or conflicting scripts; resolve the reported paths before wiring hooks" }, null, 2));
    process.exit(1);
  }
  let hookFilesCopied = 0;
  for (const file of files) {
    const destination = join(hooksDestDir, file);
    assertInstallerPath(destination, configRoot);
    if (installerStat(destination)) continue;
    mkdirSync(dirname(destination), { recursive: true });
    copyInstallerFile(join(hooksPayloadDir, file), destination, configRoot);
    hookFilesCopied++;
  }
  const skippedExisting = hookFiles - hookFilesCopied;

  const backup = existsSync(settingsPath) ? `${settingsPath}.lifeos-backup-${Date.now()}` : undefined;
  if (backup) copyInstallerFile(settingsPath, backup, configRoot);
  settings.hooks = merged;
  // Atomic — a kill mid-write would leave the user with no settings.json at all
  // (public PR #1643, @elhoim)
  writeInstallerFile(settingsPath, JSON.stringify(settings, null, 2) + "\n", configRoot);

  // Copying hook scripts and merging the manifest are two independent operations;
  // a hook can land on disk without any settings entry naming it. Ask the shipped
  // reconciler whether every copied hook is actually reachable, so an unwired hook
  // is loud at install time rather than silent until someone runs Doctor by hand.
  // (public PR #1540 + issue #1539, @tzioup)
  const doctorPath = join(configRoot, "LIFEOS", "TOOLS", "Doctor.ts");
  let unwired: string[] | undefined;
  let reconcile: string | undefined;
  if (existsSync(doctorPath)) {
    try {
      const out = execFileSync("bun", [doctorPath, "--reconcile"], {
        encoding: "utf-8",
        env: { ...process.env, CLAUDE_CONFIG_DIR: configRoot },
      });
      const reconciled = JSON.parse(out);
      unwired = reconciled.unwired ?? [];
    } catch (err) {
      reconcile = `reconciler failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  } else {
    reconcile = `Doctor.ts not found at ${doctorPath} — hooks copied but not reconciled`;
  }

  const missing = wiredButMissingHooks(merged, configRoot);
  console.log(JSON.stringify({ ...report, written: true, backup, hookFilesCopied, skippedExisting, unwired, missing, reconcile }, null, 2));
}

if (import.meta.main) main();
