import "./offline";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { installedSupervisors } from "../../TOOLS/lib/FleetSupervisors";
import { renderService } from "../../TOOLS/lib/SystemdUser";
import { lifeosDirFor } from "../../TOOLS/Paths";
import { SERVICES, splitCommand } from "../../TOOLS/Services";

const { registryRow, renderPlist, supervisorService, systemdSpec } = await import("../InstallSupervise");
const { ledgerFile } = await import("../lib/ledger");
const { reposFile } = await import("../lib/repo");
const { supervisorPaths } = await import("../lib/supervise");

const REPO = "Acme/Shop.app";
const LABEL = "com.lifeos.fleet-supervise.acme-shop.app";
const INSTALLER = join(import.meta.dir, "..", "InstallSupervise.ts");

let home: string, bin: string;
beforeEach(() => {
  home = mkdtempSync(join(import.meta.dir, ".supervise-service-test-"));
  bin = join(home, "my tools");
  mkdirSync(bin);
  for (const tool of ["bun", "gh", "claude"]) { writeFileSync(join(bin, tool), "#!/bin/sh\n"); chmodSync(join(bin, tool), 0o755); }
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const service = (env: Record<string, string> = {}) => supervisorService(REPO, { HOME: home, PATH: `/session/shims:${bin}:/usr/bin:/bin`, ...env }, home);
const plistJson = (xml: string) => {
  const path = join(home, "rendered.plist");
  writeFileSync(path, xml);
  const r = Bun.spawnSync(["plutil", "-convert", "json", "-o", "-", path]);
  expect(r.stderr.toString()).toBe("");
  return JSON.parse(r.stdout.toString());
};

test("the service takes its label, command, folders, log and PATH from the install", () => {
  const s = service(), lifeos = join(home, ".claude", "LIFEOS");
  expect(s.label).toBe(LABEL);
  expect(s.command).toEqual([join(bin, "bun"), join(lifeos, "FLEET", "Fleet.ts"), "orchestrate", "supervise", "--repo", REPO]);
  expect(s.workDir).toBe(lifeos);
  expect(s.log).toBe(join(lifeos, "MEMORY", "STATE", "fleet", "supervise-acme-shop.app.log"));
  expect(s.log).toBe(supervisorPaths(REPO, join(lifeos, "MEMORY", "STATE", "fleet", "ledger.jsonl")).log);
  const path = s.environment.PATH!.split(":");
  expect(path[0]).toBe(bin);
  expect(path).toContain("/usr/bin");
  expect(path).toContain(join(home, ".local", "bin"));
  expect(path).not.toContain("/session/shims");
  expect(new Set(path).size).toBe(path.length);
  expect(s.missing).toEqual([]);
  expect(supervisorService(REPO, { HOME: home, PATH: home }, home).missing).toEqual(["bun", "gh", "claude"]);
});

test("an install in another folder is carried into the service", () => {
  const root = join(home, "other & root"), s = service({ CLAUDE_CONFIG_DIR: root });
  expect(s.workDir).toBe(join(root, "LIFEOS"));
  expect(s.environment.CLAUDE_CONFIG_DIR).toBe(root);
  expect(service().environment.CLAUDE_CONFIG_DIR).toBeUndefined();
});

test("the running service resolves the LifeOS folder the installer checked", () => {
  const other = join(home, "other"), main = join(home, "main", "LIFEOS");
  const cases: [Record<string, string>, string][] = [
    [{}, join(home, ".claude", "LIFEOS")],
    [{ CLAUDE_CONFIG_DIR: other }, join(other, "LIFEOS")],
    [{ LIFEOS_SKILLS_DIR: join(other, "skills") }, join(other, "LIFEOS")],
    [{ CLAUDE_CONFIG_DIR: other, LIFEOS_DIR: main }, join(other, "LIFEOS")],
  ];
  for (const [env, root] of cases) {
    const s = service(env);
    expect(s.workDir).toBe(root);
    const unit = renderService(systemdSpec(s), { env: { HOME: home, ...env }, home });
    const fromUnit = Object.fromEntries([...unit.matchAll(/^Environment="?(\w+)=(.*?)"?$/gm)].map(m => [m[1]!, m[2]!]));
    const fromPlist = Object.fromEntries([...renderPlist(s).matchAll(/<key>(\w+)<\/key><string>([^<]*)<\/string>/g)].map(m => [m[1]!, m[2]!]));
    for (const running of [fromUnit, fromPlist]) {
      expect(running.LIFEOS_DIR).toBe(root);
      expect(lifeosDirFor(running, home)).toBe(root);
      expect(reposFile(running)).toBe(join(root, "USER", "CONFIG", "fleet-repos.json"));
      expect(supervisorPaths(REPO, ledgerFile(running))).toEqual(s.paths);
    }
  }
});

test("an installed service's repo and health file are read back from either kind of unit", () => {
  const s = service({ CLAUDE_CONFIG_DIR: join(home, "other & 100% <root>") }), units = join(home, "units");
  for (const [name, text] of [[`${LABEL}.plist`, renderPlist(s)], [`${LABEL}.service`, renderService(systemdSpec(s), { env: {}, home })]] as const) {
    rmSync(units, { recursive: true, force: true });
    mkdirSync(units);
    writeFileSync(join(units, name), text);
    writeFileSync(join(units, name.replace("fleet-supervise.", "sample.")), text);
    writeFileSync(join(units, `${name}.bak`), text);
    expect(installedSupervisors(units)).toEqual([{ label: LABEL, slug: "acme-shop.app", repo: REPO, health: s.paths.health }]);
    writeFileSync(join(units, name), "");
    expect(installedSupervisors(units)).toEqual([{ label: LABEL, slug: "acme-shop.app", repo: undefined, health: undefined }]);
  }
  expect(installedSupervisors(join(home, "absent"))).toEqual([]);
});

test.if(process.platform === "darwin")("the launchd plist starts at login, restarts after a crash but not after a clean stop, and fills every placeholder", () => {
  const s = service({ CLAUDE_CONFIG_DIR: join(home, "other & root") });
  const plist = plistJson(renderPlist(s));
  expect(plist).toEqual({
    Label: LABEL, ProgramArguments: s.command, WorkingDirectory: s.workDir, EnvironmentVariables: s.environment,
    RunAtLoad: true, KeepAlive: { SuccessfulExit: false }, ThrottleInterval: 60, ExitTimeOut: 3600,
    StandardOutPath: s.log, StandardErrorPath: s.log,
  });
});

test("the systemd unit restarts only on failure, lets the running pass finish and leaves builds running", () => {
  const s = service(), unit = renderService(systemdSpec(s), { env: {}, home });
  const lines = unit.split("\n");
  for (const line of ["Type=simple", "Restart=on-failure", "RestartSec=60", "KillMode=process", "TimeoutStopSec=3600", "WantedBy=default.target",
    `WorkingDirectory=${s.workDir}`, `StandardOutput=append:${s.log}`, `StandardError=append:${s.log}`]) expect(lines).toContain(line);
  expect(lines.find(l => l.startsWith("ExecStart="))).toBe(`ExecStart="${join(bin, "bun")}" ${s.command.slice(1).join(" ")}`);
  expect(lines.filter(l => l.startsWith("Restart="))).toHaveLength(1);
});

test("other daemons keep the unit they had", () => {
  const unit = renderService({ label: "com.lifeos.sample", description: "sample", exec: ["/bin/true"], logPath: "/var/log/x", schedule: { kind: "daemon", restartSec: 30 } }, { env: {}, home });
  expect(unit).toContain("Restart=always\nRestartSec=30\n");
  expect(unit).not.toContain("TimeoutStopSec");
});

test("the registry lists the service as opt-in and per repo, and an installed one carries its own install and uninstall", () => {
  const row = SERVICES.find(s => s.label === "com.lifeos.fleet-supervise")!;
  expect(row.optIn).toBe(true);
  expect(row.install.startsWith("#")).toBe(true);
  expect(row.install).toContain("InstallSupervise.ts --repo owner/name");
  const doc = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../TOOLS/Services.ts"), "doc"],
    { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, CLAUDE_CONFIG_DIR: join(import.meta.dir, "../../..") } }).stdout.toString();
  expect(doc).toContain(`\`com.lifeos.fleet-supervise\` | jobs | ${process.platform === "darwin" ? "at load" : "—"} | yes |`);
  const own = registryRow(service());
  expect(own).toMatchObject({ label: LABEL, optIn: true });
  const installer = join(home, ".claude", "LIFEOS", "FLEET", "InstallSupervise.ts");
  expect(splitCommand(own.install)).toEqual(["bun", installer, "--repo", REPO]);
  expect(splitCommand(own.uninstall!)).toEqual(["bun", installer, "--repo", REPO, "--uninstall"]);
});

/** Runs the real installer against a throwaway home whose launchctl, systemctl and loginctl only record what they were asked. */
function installer(args: string[]) {
  const calls = join(home, "calls"), loaded = join(home, "loaded"), stopping = join(home, "stopping");
  const fake = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${calls}'\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  // Like launchd: a stopping service stays loaded for a while after bootout, and bootstrap refuses one that is still loaded.
  fake("launchctl", `case "$1" in
print) [ -f '${loaded}' ] || exit 113; if [ -f '${stopping}' ]; then rm '${loaded}' '${stopping}'; fi; echo "	state = running";;
bootstrap) if [ -f '${loaded}' ]; then echo "Bootstrap failed: 5" >&2; exit 5; fi; : > '${loaded}';;
bootout) : > '${stopping}';;
esac`);
  fake("systemctl", "echo running");
  fake("loginctl", "");
  const r = Bun.spawnSync([process.execPath, INSTALLER, ...args], { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` }, timeout: 20_000 });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString(), calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
}
const config = (...parts: string[]) => join(home, ".claude", "LIFEOS", "USER", "CONFIG", ...parts);
function setUp(repos = ["acme/shop"]) {
  mkdirSync(config(), { recursive: true });
  writeFileSync(config("fleet-repos.json"), JSON.stringify({ repos: repos.map(r => `https://github.com/${r}`), orchestrate: { pollIntervalSec: 300, digestAt: "07:00", repos: repos.map(repo => ({ repo, clone: "$HOME/shop" })) } }));
  writeFileSync(config("fleet-principal.json"), JSON.stringify({ githubLogin: "octocat" }));
  writeFileSync(config("services.json"), JSON.stringify([{ _docs: "kept" }]));
}
const rows = () => JSON.parse(readFileSync(config("services.json"), "utf8")) as { label?: string }[];
const unitFile = (label: string) => process.platform === "linux" ? join(home, ".config", "systemd", "user", `${label}.service`) : join(home, "Library", "LaunchAgents", `${label}.plist`);

test("installing loads the service and registers it, a second install replaces it, and uninstalling removes both", () => {
  setUp();
  const label = "com.lifeos.fleet-supervise.acme-shop";
  const first = installer(["--repo", "Acme/Shop"]);
  expect([first.code, first.out]).toEqual([0, expect.stringContaining(label)]);
  expect(readFileSync(unitFile(label), "utf8")).toContain("acme/shop");
  expect(rows().map(r => r.label)).toEqual([undefined, label]);
  expect(first.calls.some(c => c.startsWith(process.platform === "linux" ? "systemctl --user enable --now" : "launchctl bootstrap"))).toBe(true);
  expect(existsSync(dirname(service().log))).toBe(true);
  expect(first.out).not.toContain("running pass");
  const waits = expect.stringContaining("waiting for its running pass to finish, up to 60 minutes");
  const second = installer(["--repo", "acme/shop"]);
  expect([second.code, second.out]).toEqual([0, waits]);
  expect(rows()).toHaveLength(2);
  const gone = installer(["--repo", "acme/shop", "--uninstall"]);
  expect(gone.out).toEqual(waits);
  expect([gone.code, existsSync(unitFile(label)), rows()]).toEqual([0, false, [{ _docs: "kept" }] as never]);
}, 60_000);

test("nothing is installed without a known repo, or while a supervisor started by hand holds the lock", async () => {
  setUp();
  expect(installer([]).code).toBe(2);
  expect(installer(["--repo", "../x"]).code).toBe(2);
  const unknown = installer(["--repo", "acme/other"]);
  expect([unknown.code, unknown.out]).toEqual([1, expect.stringContaining("not in the orchestrate config")]);
  const { tryKernelLock } = await import("../../TOOLS/lib/KernelLockHandle");
  const paths = supervisorPaths("acme/shop", join(home, ".claude", "LIFEOS", "MEMORY", "STATE", "fleet", "ledger.jsonl"));
  mkdirSync(dirname(paths.lock), { recursive: true });
  const lock = tryKernelLock(paths.lock);
  expect(lock.status).toBe("held");
  const held = installer(["--repo", "acme/shop"]);
  if (lock.status === "held") lock.release();
  expect([held.code, held.out]).toEqual([1, expect.stringContaining("already running")]);
  expect(existsSync(unitFile("com.lifeos.fleet-supervise.acme-shop"))).toBe(false);
  expect(rows()).toEqual([{ _docs: "kept" }] as never);
}, 60_000);

test("a repo whose service name another repo already uses is refused, and cannot remove that service", () => {
  setUp(["team-a/app", "team/a-app"]);
  const label = "com.lifeos.fleet-supervise.team-a-app";
  expect(installer(["--repo", "team-a/app"]).code).toBe(0);
  const unit = readFileSync(unitFile(label), "utf8"), before = rows();
  for (const verb of [[], ["--uninstall"], ["--status"]]) {
    const r = installer(["--repo", "team/a-app", ...verb]);
    expect([r.code, r.out]).toEqual([1, expect.stringContaining("belongs to team-a/app")]);
  }
  expect(readFileSync(unitFile(label), "utf8")).toBe(unit);
  expect(rows()).toEqual(before);
  expect(installer(["--repo", "Team-A/App", "--uninstall"]).code).toBe(0);
  expect(installer(["--repo", "team/a-app"]).code).toBe(0);
}, 60_000);

test("nothing is installed while the principal config is missing or names no login", () => {
  setUp();
  const path = config("fleet-principal.json");
  for (const body of [undefined, "{}", "{"]) {
    rmSync(path, { force: true });
    if (body !== undefined) writeFileSync(path, body);
    const r = installer(["--repo", "acme/shop"]);
    expect([r.code, r.out]).toEqual([1, expect.stringContaining(path)]);
  }
  expect(existsSync(unitFile("com.lifeos.fleet-supervise.acme-shop"))).toBe(false);
}, 60_000);
