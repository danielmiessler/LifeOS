import { PLAYWRIGHT_CACHE } from "../jobs/playwright";
import { MANIFEST, NEED_ROOT, type Piece } from "./manifest";
import { BROWSERS, repoPrerequisites, type Browser, type Prerequisites } from "./repo";
import { runOn, transportFor } from "./roster";
import { shQuote } from "./skiff";
import { playwrightVersion, withLock } from "./toolchain";
import type { Machine, Transport } from "./types";

/** Shipped as source to the box. Inspect only run steps, never evaluate the shell or Actions expressions. */
export function workflowDrift(source: string, spec: Prerequisites, defaults: readonly Browser[]): string[] {
  type Job = { steps?: { run?: string }[] };
  const workflow = Bun.YAML.parse(source) as { jobs?: Record<string, Job> };
  const missing = new Set<string>();
  const apt = new Set([...spec.packages, ...spec.fonts]);
  for (const job of Object.values(workflow?.jobs ?? {})) {
    for (const step of job?.steps ?? []) {
      if (typeof step?.run !== "string") continue;
      // Keep a marker so a dynamic browser argument doesn't turn into a bare install (all browsers).
      const script = step.run.replace(/\$\{\{[\s\S]*?\}\}/g, "\0").replace(/\\\r?\n/g, " ").replace(/(^|\s)#.*$/gm, "");
      for (const cmd of script.split(/[;&|\n]/)) {
        const words = cmd.trim().split(/\s+/).map(w => w.replace(/^['"]|['"]$/g, ""));
        if (/^(echo|printf|#)$/.test(words[0]!)) continue;
        const isApt = (w: string) => /(^|\/)apt(-get)?$/.test(w);
        const tool = words.findIndex(w => isApt(w) || /(^|\/)(playwright|@playwright\/test)(@.+)?$/.test(w));
        if (tool < 0) continue;
        const args = words.slice(tool + 1);
        if (args.includes("--dry-run")) continue;
        const install = args.findIndex(w => w === "install" || w === "install-deps");
        if (install < 0) continue;
        const verb = args[install]!;
        const names = args.slice(install + 1).filter((w, i) => !w.startsWith("-") && !/^\d*[<>]/.test(w) &&
          !["-o", "--option", "-t", "--target-release"].includes(args[install + i]!));
        if (isApt(words[tool]!)) {
          if (verb !== "install") continue;
          for (const name of names) {
            if (name.includes("\0")) continue;
            const pkg = name.split(/[=:]/)[0]!;
            if (!apt.has(pkg)) missing.add("apt-get install " + (/^[a-z0-9+.-]+$/.test(pkg) ? pkg : "(dynamic package)"));
          }
        } else {
          for (const name of names.length ? names : defaults) {
            if (name.includes("\0")) continue;
            const browser = defaults.find(b => b === name);
            const label = browser ?? (/^[\w-]+$/.test(name) ? name : "(dynamic browser)");
            if (verb === "install" && (!browser || !spec.playwright.browsers.includes(browser)))
              missing.add("playwright install " + label);
            if ((verb === "install-deps" || args.includes("--with-deps")) && (!browser || !spec.playwright.deps.includes(browser)))
              missing.add("playwright install-deps " + label);
          }
        }
      }
    }
  }
  return [...missing];
}

type Repo = Prerequisites & { key: string };
type Inspection = { version?: string; warnings: string[] };

/** Resolve the ref once per repo. Only the pin and uncovered requirements cross the transport. */
function inspect(repos: Repo[], browsers: readonly Browser[], pin: typeof playwrightVersion, drift: typeof workflowDrift) {
  return repos.map(({ key, ...spec }): Inspection => {
    const bare = process.env.HOME + "/fleet-repos/" + key + ".git";
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", "--no-replace-objects", "-C", bare, ...args], { stderr: "ignore", timeout: 10_000 });
      return r.exitCode === 0 ? r.stdout.toString() : undefined;
    };
    const base = (git("rev-parse", "--verify", "refs/fleet/synced^{commit}") ??
      git("rev-parse", "--verify", "FETCH_HEAD^{commit}"))?.trim();
    const warnings: string[] = [];
    if (!base) return { warnings };
    let version;
    if (spec.playwright.browsers.length || spec.playwright.deps.length) {
      try { version = pin(git("cat-file", "blob", base + ":package-lock.json") ?? ""); }
      catch { /* A missing or malformed lock is reported by the piece itself. */ }
    }
    const files = git("ls-tree", "-rz", "--name-only", base, "--", ".github/workflows");
    if (files === undefined) warnings.push(key + " could not list synced workflows");
    for (const path of files?.split("\0") ?? []) {
      if (!/^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) continue;
      const label = key + "@" + base.slice(0, 10) + " " + path.replace(/[^\w./ -]/g, "_");
      try {
        const source = git("cat-file", "blob", base + ":" + path);
        if (source === undefined) throw new Error("missing workflow");
        for (const item of drift(source, spec, browsers)) warnings.push(label + " uncovered " + item);
      } catch { warnings.push(label + " could not read workflow"); }
    }
    return { version, warnings };
  });
}

function aptPiece(name: string, font: boolean): Piece {
  const installed = `[ "$(dpkg-query -W -f='\${db:Status-Status}' ${name} 2>/dev/null)" = installed ]`;
  return {
    id: `repo.${font ? "font" : "apt"}.${name}`, name, purpose: font ? "repo font" : "repo system package",
    os: ["linux"], tier: "prereq", policy: "rolling", pin: { present: true },
    check: { sh: `${installed} && echo installed` }, step: `sudo apt-get install -y ${name}`,
    install: { kind: "sh", sh: `${installed} || apt_get ${name}` },
  };
}

function browserPiece(key: string, version: string | undefined, browser: Browser, deps: boolean): Piece {
  const action = deps ? "install-deps" : "install";
  const name = `playwright ${action} ${browser}`;
  const common: Piece = {
    id: `repo.playwright.${version ?? key}.${deps ? "deps." : ""}${browser}`, name, purpose: "repo browser tests",
    os: ["linux"], tier: "prereq", policy: "pinned", pin: { present: true },
    check: { sh: ":" }, install: { kind: "manual", how: "sync a commit with one exact Playwright version in package-lock.json" },
  };
  if (!version) return common;
  const cache = `d="$HOME/${PLAYWRIGHT_CACHE}/${version}"`;
  const command = `bunx --ignore-scripts playwright@${version} ${action} ${browser}`;
  // A failed installation can leave an executable behind. Publish only after the CLI succeeds.
  const bins = {
    chromium: "chromium-*/chrome-linux*/chrome", firefox: "firefox-*/firefox/firefox", webkit: "webkit-*/pw_run.sh",
  };
  const receipt = `"$d/.${deps ? "deps" : "ready"}-${browser}"`;
  const present = `[ -f ${receipt} ]` + (deps ? "" : ` && test -x "$d"/${bins[browser]}`);
  const step = deps ? `${command} (needs passwordless sudo)` : `fleet install for Playwright ${version}`;
  // Recheck the receipt after waiting. Keep the lock through publication and propagate need_root's exit 3.
  const install = [
    `${present} && exit 0`,
    ...(deps ? [NEED_ROOT, `need_root "${step}"`] : [`rm -f ${receipt}`]),
    'cd "$T"', 'export PLAYWRIGHT_BROWSERS_PATH="$d" PLAYWRIGHT_SKIP_BROWSER_GC=1',
    `${command} </dev/null >"$T/pw" 2>&1 || { tail -1 "$T/pw"; exit 1; }`,
    ...(deps ? [] : [`test -x "$d"/${bins[browser]}`]),
    `touch ${receipt}`,
  ].join("\n");
  const locked = `await (${withLock})(process.argv[1], true, () => {
    const child = Bun.spawnSync(["/bin/sh", "-ec", process.argv[2]], { stdout: "inherit", stderr: "inherit" });
    process.exitCode = child.exitCode ?? 1;
  })`;
  return {
    ...common, pin: { exact: version }, step, after: ["bun", "node"],
    check: { sh: `${cache}; ${present} && echo ${version}` },
    install: { kind: "sh", timeoutS: 1200, sh: [
      cache, 'export d T',
      `bun --no-env-file -e ${shQuote(locked)} -- "$d/.fleet-lock" ${shQuote(install)}`,
    ].join("\n") },
  };
}

export async function machineManifest(m: Machine, transport: Transport = transportFor(m), mode: "check" | "install" = "install") {
  const warnings: string[] = [];
  const repos = m.self || m.os !== "linux" ? [] : repoPrerequisites(undefined, mode === "check" ? warnings : undefined);
  if (!repos.length) return { pieces: MANIFEST, warnings };
  const script = `console.log(JSON.stringify((${inspect})(${JSON.stringify(repos)}, ${JSON.stringify(BROWSERS)}, (${playwrightVersion}), (${workflowDrift}))))`;
  let readings: Inspection[] = [];
  try {
    const r = await runOn(transport, m, `PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH" bun --no-env-file -e ${shQuote(script)}`, 30_000);
    if (r.code !== 0) throw new Error("reader failed");
    const result = JSON.parse(r.out);
    if (!Array.isArray(result) || result.length !== repos.length) throw new Error("invalid readings");
    readings = result.map((row, i) =>
      Array.isArray(row?.warnings) && row.warnings.every((item: unknown) => typeof item === "string")
        ? row : { warnings: [repos[i]!.key + " invalid prerequisite reading"] });
  } catch { warnings.push("could not inspect synced workflows and Playwright pins"); }
  const extra = new Map<string, Piece>();
  for (const [i, repo] of repos.entries()) {
    const reading = readings[i];
    warnings.push(...(reading?.warnings ?? []));
    // A box response must never interpolate arbitrary text into the install shell.
    const pin = reading?.version;
    const version = typeof pin === "string" && /^\d+\.\d+\.\d+$/.test(pin) ? pin : undefined;
    for (const pkg of repo.packages) extra.set("apt." + pkg, aptPiece(pkg, false));
    for (const font of repo.fonts) extra.set("apt." + font, aptPiece(font, true));
    for (const deps of [true, false]) for (const browser of deps ? repo.playwright.deps : repo.playwright.browsers) {
      const piece = browserPiece(repo.key, version, browser, deps);
      extra.set(piece.id, piece);
    }
  }
  return { pieces: extra.size ? [...MANIFEST, ...extra.values()] : MANIFEST, warnings };
}
