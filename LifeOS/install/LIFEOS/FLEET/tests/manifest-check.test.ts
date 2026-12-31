import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import { FINGERPRINTS, FLEET_INSTALL_VERSION, INSTALL_PRELUDE, manifestFingerprint, manifestProbe, piecesFor } from "../lib/manifest";
import { checkMachine } from "../lib/probe";
import { checkAll } from "../lib/check";
import * as roster from "../lib/roster";
import { machineLine } from "../lib/line";
import { installMachine, installPlan } from "../lib/install";
import { machineManifest } from "../lib/prerequisites";
import type { Transport } from "../lib/types";

test("inspection and hardware probe each pass an explicit timeout", async () => {
  const home = mkdtempSync(join(import.meta.dir, ".timeouts-"));
  const previous = process.env.FLEET_REPOS;
  const run = spyOn(roster, "runOn");
  try {
    process.env.FLEET_REPOS = join(home, "repos.json");
    writeFileSync(process.env.FLEET_REPOS, JSON.stringify({ repos: ["orchard"] }));
    const machine = { name: "box", ssh: "box", os: "linux", owned: true, enrolled: new Date().toISOString() } as const;
    const result = await checkMachine(machine, { deep: false, host: () => null, transport: () => ({ argv: ["/bin/false"] }) });
    expect(result.reachable).toBe(false);
    expect(run.mock.calls.map(call => call[3])).toEqual([30_000, 30_000]);
  } finally {
    run.mockRestore();
    if (previous === undefined) delete process.env.FLEET_REPOS;
    else process.env.FLEET_REPOS = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test("fleet check isolates invalid origins, broken registry files and unreachable boxes", async () => {
  const home = mkdtempSync(join(import.meta.dir, ".check-"));
  const previous = process.env.FLEET_REPOS;
  const file = join(home, "repos.json"), roster = join(home, "roster.json"), state = join(home, "state.json");
  const machines = ["up", "no-reader", "down"].map(name => ({
    name, ssh: name, os: "linux", owned: true, enrolled: new Date().toISOString(),
  } as const));
  const transport: Transport = (box, command) => {
    if (box.name === "down") throw new Error("box offline");
    if (command.includes("piece.sqlite3=")) return { argv: ["/usr/bin/printf", "os=Linux\npiece.sqlite3=3.45.1\n"] };
    if (box.name === "no-reader") throw new Error("inspection failed");
    return { argv: ["/usr/bin/printf", "%s", '[{"version":"1.55.4","warnings":[]}]'] };
  };
  const check = () => checkAll({ roster, state, transport, host: () => null, deep: false, macHeld: { claude: false, codex: false } });
  try {
    process.env.FLEET_REPOS = file;
    writeFileSync(roster, JSON.stringify({ machines }));
    writeFileSync(file, JSON.stringify({ repos: ["good", "bad"], prerequisites: {
      good: { packages: ["pear-cli"], playwright: { browsers: ["webkit"] } },
      bad: { packages: ["discard-me"], playwright: { browsers: ["chrome"] } }, unregistered: {},
    } }));
    const { machines: [up, partial, down] } = await check();
    expect(up?.reachable).toBe(true);
    expect(up?.workflowDrift).toHaveLength(2);
    expect(up?.workflowDrift?.join(" ")).toContain("prerequisites");
    expect(up?.install?.pieces.filter(p => p.id.startsWith("repo.")).map(p => p.id)).toEqual([
      "repo.apt.pear-cli", "repo.playwright.1.55.4.deps.webkit", "repo.playwright.1.55.4.webkit",
    ]);
    expect(partial?.reachable).toBe(true);
    expect(partial?.workflowDrift).toContain("could not inspect synced workflows and Playwright pins");
    expect(partial?.install?.pieces.some(p => p.id === "repo.apt.pear-cli")).toBe(true);
    expect(down).toMatchObject({ reachable: false, facts: null });
    await expect(installPlan(machines[0]!, { transport, mode: "enroll" })).rejects.toThrow(/prerequisites/);

    const needs = { playwright: { browsers: ["webkit"], deps: [] } };
    writeFileSync(file, JSON.stringify({ repos: ["good", "bad"], prerequisites: { good: needs, bad: needs } }));
    const mixed = await machineManifest(machines[0]!, () => ({
      argv: ["/usr/bin/printf", "%s", '[{"version":"1.55.4","warnings":[]},null]'],
    }));
    expect(mixed.warnings).toHaveLength(1);
    expect(mixed.pieces.some(p => p.id === "repo.playwright.1.55.4.webkit")).toBe(true);

    writeFileSync(file, "{");
    const fallback = (await check()).machines[0]!;
    expect(fallback.reachable).toBe(true);
    expect(fallback.workflowDrift?.join(" ")).toContain("prerequisites");
    expect(fallback.install?.pieces.find(p => p.id === "sqlite3")?.have).toBe("3.45.1");
  } finally {
    if (previous === undefined) delete process.env.FLEET_REPOS;
    else process.env.FLEET_REPOS = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test("the official install fingerprint covers every piece", () => {
  expect(manifestFingerprint()).toBe(FINGERPRINTS[FLEET_INSTALL_VERSION]);
});

test("Linux installs sqlite3 through apt and the deep check reports its version or the missing step", async () => {
  const piece = piecesFor({ os: "linux" }).find(p => p.id === "sqlite3");
  expect(piece).toMatchObject({
    tier: "prereq", policy: "rolling", pin: { present: true },
    install: { kind: "sh", sh: "apt_get sqlite3" },
  });
  expect(piecesFor({ os: "macos" }).some(p => p.id === "sqlite3")).toBe(false);

  const home = mkdtempSync(join(import.meta.dir, ".sqlite-"));
  try {
    writeFileSync(join(home, "uname"), "#!/bin/sh\necho Linux\n", { mode: 0o755 });
    const machine = { name: "box", ssh: "box", os: "linux", owned: true, enrolled: new Date().toISOString() } as const;
    for (const present of [true, false]) {
      writeFileSync(join(home, "sqlite3"), "#!/bin/sh\n" + (present
        ? 'test "$1" = --version && echo "3.45.1 2024-01-30 16:01:20"\n' : "exit 127\n"), { mode: 0o755 });
      let probe = "";
      const state = await checkMachine(machine, {
        deep: true, host: () => null,
        transport: (_, command) => {
          probe = command;
          // Execute just this piece in a disposable login, without probing this host.
          return { argv: ["/bin/sh", "-c", "echo os=Linux\n" + manifestProbe([piece!])],
            env: { HOME: home, PATH: home + ":/usr/bin:/bin" } };
        },
      });
      expect(probe).toContain("piece.sqlite3=");
      expect(state.install?.pieces.find(p => p.id === "sqlite3")).toMatchObject({
        have: present ? "3.45.1" : null, status: present ? "ok" : "missing", step: "sudo apt-get install -y sqlite3",
      });
      if (!present) expect(machineLine(state)).toContain("sqlite3 missing: sudo apt-get install -y sqlite3");
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("two Playwright installers share a kernel lock and publish one browser receipt", async () => {
  const home = mkdtempSync(join(import.meta.dir, ".browser-lock-")), bin = join(home, ".local/bin");
  const previous = process.env.FLEET_REPOS;
  try {
    const origin = "https://forge.invalid/fruit/pear";
    process.env.FLEET_REPOS = join(home, "repos.json");
    writeFileSync(process.env.FLEET_REPOS, JSON.stringify({ repos: [origin],
      prerequisites: { [origin]: { playwright: { browsers: ["firefox"] } } } }));
    const machine = { name: "box", ssh: "box", os: "linux", owned: true, enrolled: new Date().toISOString() } as const;
    const { pieces } = await machineManifest(machine, () => ({ argv: ["/usr/bin/printf", "%s", '[{"version":"1.55.4","warnings":[]}]'] }));
    const install = pieces.find(p => p.id === "repo.playwright.1.55.4.firefox")!.install;
    if (install.kind !== "sh") throw new Error("expected browser installer");
    mkdirSync(bin, { recursive: true });
    symlinkSync(process.execPath, join(bin, "bun"));
    writeFileSync(join(bin, "flock"), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
    writeFileSync(join(bin, "bunx"), `#!/bin/sh
set -eu
echo "$3 $4" >> "$HOME/calls"
while [ ! -f "$HOME/resume" ]; do sleep 0.02; done
dir="$PLAYWRIGHT_BROWSERS_PATH/firefox-221/firefox"
mkdir -p "$dir"
touch "$dir/firefox"
chmod +x "$dir/firefox"
`, { mode: 0o755 });
    const cache = join(home, "fleet-cache/playwright/1.55.4"), lock = join(cache, ".fleet-lock");
    const calls = join(home, "calls");
    const run = () => Bun.spawn(["/bin/sh", "-c", INSTALL_PRELUDE + "\n" + install.sh], {
      env: { HOME: home, TMPDIR: home }, stderr: "inherit",
    }).exited;
    const both = Promise.all([run(), run()]);
    let inode: number, codes: number[];
    try {
      for (let i = 0; i < 100 && !existsSync(calls); i++) await Bun.sleep(10);
      expect(existsSync(calls)).toBe(true);
      inode = statSync(lock).ino;
      const probe = tryKernelLock(lock);
      if (probe.status === "held") probe.release();
      expect(probe.status).toBe("busy");
    } finally {
      writeFileSync(join(home, "resume"), "");
      codes = await both;
    }
    expect(codes).toEqual([0, 0]);
    expect(readFileSync(calls, "utf8")).toBe("install firefox\n");
    expect(existsSync(join(cache, ".ready-firefox"))).toBe(true);
    expect(statSync(lock).ino).toBe(inode);
  } finally {
    if (previous === undefined) delete process.env.FLEET_REPOS;
    else process.env.FLEET_REPOS = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test("check, plan and install share the repo manifest, only provisioning missing items at setup", async () => {
  const home = mkdtempSync(join(import.meta.dir, ".prereqs-")), bin = join(home, ".local/bin");
  const machine = { name: "box", ssh: "box", os: "linux", owned: true, enrolled: new Date().toISOString() } as const;
  const previous = process.env.FLEET_REPOS;
  try {
    mkdirSync(bin, { recursive: true });
    const origin = "https://forge.invalid/fruit/pear";
    process.env.FLEET_REPOS = join(home, "repos.json");
    const needs = { packages: ["pear-cli", "pear-lib", "python3"], fonts: ["fonts-pear"], playwright: { browsers: ["firefox"] } };
    writeFileSync(process.env.FLEET_REPOS, JSON.stringify({ repos: [origin, origin + "-two"],
      prerequisites: { [origin]: needs, [origin + "-two"]: needs } }));
    const program = (name: string, body: string) => writeFileSync(join(bin, name), "#!/bin/sh\nset -eu\n" + body + "\n", { mode: 0o755 });
    symlinkSync(process.execPath, join(bin, "bun"));
    program("flock", 'echo "shell flock" >> "$HOME/actions"; exit 127');
    program("uname", "echo Linux");
    program("dpkg-query", '[ -e "$HOME/$3" ] && echo installed');
    program("sudo", `[ ! -f "$HOME/blocked" ] || exit 1
[ "$2" != true ] || exit 0
case "$*" in *"apt-get install -y -q -o DPkg::Lock::Timeout=300 "*) ;; *) exit 1;; esac
for pkg do :; done
echo "apt $pkg" >> "$HOME/actions"
touch "$HOME/$pkg"`);
    program("bunx", `test "$1 $2 $4" = "--ignore-scripts playwright@1.55.4 firefox"
test "$PLAYWRIGHT_BROWSERS_PATH" = "$HOME/fleet-cache/playwright/1.55.4"
echo "$3 $4" >> "$HOME/actions"
if [ "$3" = install ]; then
  dir="$PLAYWRIGHT_BROWSERS_PATH/firefox-221/firefox"
  mkdir -p "$dir"
  touch "$dir/firefox"
  chmod +x "$dir/firefox"
  test ! -e "$HOME/interrupted"
else
  test "$3" = install-deps
fi`);
    writeFileSync(join(home, "pear-cli"), "");
    const python = ["python3", "python3-venv"];
    expect(piecesFor({ os: "macos" }).filter(p => python.includes(p.id))).toEqual([]);
    const baseFacts = ["os=Linux", "bwrapworker=yes", ...piecesFor({ os: "linux" }).filter(p => !python.includes(p.id)).map(p => {
      const key = "fact" in p.check ? p.check.fact : "piece." + p.id;
      return key + "=" + ("exact" in p.pin ? p.pin.exact : "installed");
    })].join("\n");
    // The real check and install shells run against stand-ins. Never run the fixed host probe or any fixed installer.
    let repoProbe = "", version = "1.55.4";
    const transport: Transport = (_, command) => {
      const env = { HOME: home, PATH: bin + ":/usr/bin:/bin", TMPDIR: home };
      if (command.startsWith("PATH=") && command.includes("bun --no-env-file -e")) return { argv: ["/usr/bin/printf", "%s", JSON.stringify([
        { version, warnings: ["uncovered apt-get install pear-missing"] }, { version, warnings: [] },
      ])], env };
      if (command.includes("piece.sqlite3=")) {
        return { argv: ["/bin/sh", "-c", 'echo "$1"\n' + (command.includes("piece.repo.apt.pear-cli=") ? repoProbe : "true"), "probe", baseFacts], env };
      }
      if (command.includes("install.json.fleet-tmp")) return { argv: ["/bin/sh", "-c", "cat >/dev/null"], env };
      if (!command.includes("apt_get python3") && !command.includes("apt_get pear-lib") && !command.includes("apt_get fonts-pear") && !command.includes("playwright@1.55.4")) {
        throw new Error("unexpected installer");
      }
      return { argv: ["/bin/sh", "-c", command], env };
    };
    const options = { transport, mode: "enroll" as const, roster: join(home, "roster.json"), host: () => null };
    const manifest = await machineManifest(machine, transport);
    const pieces = manifest.pieces.filter(p => p.id.startsWith("repo."));
    expect(pieces).toHaveLength(5);
    const pythonPieces = manifest.pieces.filter(p => python.includes(p.id));
    expect(pythonPieces.map(p => p.id)).toEqual(python);
    repoProbe = manifestProbe([...pythonPieces, ...pieces]);
    const check = () => checkMachine(machine, { ...options, deep: false });
    const before = await check();
    expect(before.workflowDrift).toEqual(["uncovered apt-get install pear-missing"]);
    const line = machineLine(before);
    expect(line).toContain("CI drift: uncovered apt-get install pear-missing");
    expect(line).toContain("repo.apt.pear-cli present");
    for (const piece of pieces.slice(1)) expect(line).toContain(piece.id + " missing");
    for (const name of python) expect(line).toContain(name + " missing: sudo apt-get install -y " + name);
    expect((await installPlan(machine, options)).steps.map(s => s.id)).toEqual([...python, ...pieces.slice(1).map(p => p.id)]);
    const log = join(home, "actions");
    expect(existsSync(log)).toBe(false);
    writeFileSync(join(home, "blocked"), "");
    writeFileSync(join(home, "interrupted"), "");
    const blocked = await installMachine(machine, options);
    expect(blocked.pieces.filter(p => p.outcome === "blocked").map(p => p.id)).toEqual([
      ...python, "repo.apt.pear-lib", "repo.font.fonts-pear", "repo.playwright.1.55.4.deps.firefox",
    ]);
    expect(blocked.pieces.filter(p => p.outcome === "failed").map(p => p.id)).toEqual(["repo.playwright.1.55.4.firefox"]);
    unlinkSync(join(home, "interrupted"));
    unlinkSync(join(home, "blocked"));
    const installed = await installMachine(machine, options);
    expect(installed.pieces.filter(p => p.id.startsWith("repo.")).map(p => p.status)).toEqual(Array(5).fill("ok"));
    expect((await installMachine(machine, options)).pieces.every(p => p.outcome === "current")).toBe(true);
    const current = await check();
    expect(current.install?.pieces.filter(p => python.includes(p.id))).toMatchObject(
      python.map(id => ({ id, status: "ok", tier: "prereq", have: "installed" })));
    const after = machineLine(current);
    for (const piece of pieces) expect(after).toContain(piece.id + " present");
    expect(readFileSync(log, "utf8").trim().split("\n").sort()).toEqual([
      "apt fonts-pear", "apt pear-lib", "apt python3", "apt python3-venv", "install firefox", "install firefox", "install-deps firefox",
    ]);
    unlinkSync(join(home, "fleet-cache/playwright", version, "firefox-221/firefox/firefox"));
    expect((await installPlan(machine, options)).steps.map(p => p.id)).toEqual(["repo.playwright.1.55.4.firefox"]);
    version = "latest";
    const unpinned = (await machineManifest(machine, transport)).pieces.filter(p => p.id.startsWith("repo.playwright."));
    expect(unpinned).toHaveLength(4);
    expect(unpinned.every(p => p.install.kind === "manual")).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.FLEET_REPOS;
    else process.env.FLEET_REPOS = previous;
    rmSync(home, { recursive: true, force: true });
  }
});
