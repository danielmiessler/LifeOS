import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { posix } from "node:path";

export const FILL_IN = "[FILL-IN]";
export const DEFAULT_VAULT_PREFIX = "VAULT";

export interface Machine {
  os: "darwin" | "win32" | "linux";
  records_roots: string[];
}

export interface Profile {
  schema: 1;
  upstream: { repo: string; base_commit: string; version: string };
  principal: { name: string; timezone: string; currency: string };
  da: { name: string; voice: boolean };
  install: {
    config_root: string;
    data_home: string;
    launcher_name: string;
    components: string[];
    decline_services: string[];
    automode: false;
    statusline_weather: boolean;
    hooks: boolean;
    import_previous: string | null;
  };
  user_remote: string | null;
  user_branch: string;
  /** Pulse tabs to leave on; every other upstream module is switched off in PULSE.user.toml. */
  pulse_modules_on: string[];
  sessions: {
    agentsview_bin: string;
    agentsview_url: string;
    /** A version string, or "detect" to read it from the running agentsview at apply time. */
    agentsview_version: string;
    parallel_days: number;
    repeat_days: number;
    drift_days: number;
    brief_recent_days: number;
  };
  skills: { disable: Record<string, string> };
  zones: { secret_basenames: string[]; secret_suffixes: string[]; allow_basenames: string[] };
  /** Name of the vault folder the addendum and identity pointers refer to. Defaults to DEFAULT_VAULT_PREFIX. */
  vault?: { prefix: string };
  machines: Record<string, Machine>;
}

export class ProfileError extends Error {
  issues: string[];
  constructor(issues: string[]) {
    super(`invalid profile:\n- ${issues.join("\n- ")}`);
    this.name = "ProfileError";
    this.issues = issues;
  }
}

/** Skills that must stay enabled whatever the profile says. */
const CORE_SKILLS = ["LifeOS", "LifeOSHooks"];

export function expandHome(path: string, home: string): string {
  if (path === "~" || path === "$HOME" || path === "${HOME}") return home;
  for (const p of ["~/", "$HOME/", "${HOME}/"]) {
    if (path.startsWith(p)) return home + "/" + path.slice(p.length);
  }
  return path;
}

/** Normalize for comparison: expand home, unify separators, resolve dots, drop trailing slash. */
function canon(path: string, home: string): string {
  const flat = expandHome(path.trim().replace(/\\/g, "/"), home.replace(/\\/g, "/"));
  return posix.normalize(flat).replace(/\/+$/, "").toLowerCase();
}

function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(root + "/");
}

const PROTECTED_ROOTS = ["~/.claude", "~/.config/LIFEOS"];

export function validateProfile(raw: unknown, skillNames?: string[]): Profile {
  const issues: string[] = [];
  const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);

  if (!isObj(raw)) throw new ProfileError(["profile must be an object"]);

  const section = (parent: Record<string, unknown>, key: string, path: string) => {
    const v = parent[key];
    if (v === undefined) issues.push(`${path} is required`);
    else if (!isObj(v)) issues.push(`${path} must be an object`);
    else return v;
    return {} as Record<string, unknown>;
  };
  const str = (o: Record<string, unknown>, k: string, path: string) => {
    if (o[k] === undefined) issues.push(`${path} is required`);
    else if (typeof o[k] !== "string") issues.push(`${path} must be a string`);
    else if (o[k] === "") issues.push(`${path} must not be empty`);
  };
  const bool = (o: Record<string, unknown>, k: string, path: string) => {
    if (o[k] === undefined) issues.push(`${path} is required`);
    else if (typeof o[k] !== "boolean") issues.push(`${path} must be a boolean`);
  };
  const num = (o: Record<string, unknown>, k: string, path: string) => {
    if (o[k] === undefined) issues.push(`${path} is required`);
    else if (typeof o[k] !== "number" || !Number.isFinite(o[k]) || (o[k] as number) < 0)
      issues.push(`${path} must be a non-negative number`);
  };
  const strList = (o: Record<string, unknown>, k: string, path: string) => {
    const v = o[k];
    if (v === undefined) issues.push(`${path} is required`);
    else if (!Array.isArray(v) || v.some((x) => typeof x !== "string"))
      issues.push(`${path} must be an array of strings`);
  };

  if (raw.schema === undefined) issues.push("schema is required");
  else if (raw.schema !== 1) issues.push("schema must be 1");

  const upstream = section(raw, "upstream", "upstream");
  for (const k of ["repo", "base_commit", "version"]) str(upstream, k, `upstream.${k}`);

  const principal = section(raw, "principal", "principal");
  for (const k of ["name", "timezone", "currency"]) str(principal, k, `principal.${k}`);

  const da = section(raw, "da", "da");
  str(da, "name", "da.name");
  bool(da, "voice", "da.voice");

  const install = section(raw, "install", "install");
  for (const k of ["config_root", "data_home", "launcher_name"]) str(install, k, `install.${k}`);
  strList(install, "components", "install.components");
  strList(install, "decline_services", "install.decline_services");
  if (install.automode === undefined) issues.push("install.automode is required");
  else if (install.automode !== false) issues.push("install.automode must be false");
  bool(install, "statusline_weather", "install.statusline_weather");
  bool(install, "hooks", "install.hooks");
  if (install.import_previous === undefined) issues.push("install.import_previous is required");
  else if (install.import_previous !== null && typeof install.import_previous !== "string")
    issues.push("install.import_previous must be a string or null");

  const home = homedir();
  for (const k of ["config_root", "data_home"]) {
    const v = install[k];
    if (typeof v !== "string" || v === "") continue;
    const c = canon(v, home);
    for (const p of PROTECTED_ROOTS) {
      if (isUnder(c, canon(p, home))) {
        issues.push(`install.${k} must not be ${p}`);
        break;
      }
    }
  }

  if (raw.user_remote === undefined) issues.push("user_remote is required");
  else if (raw.user_remote !== null && typeof raw.user_remote !== "string")
    issues.push("user_remote must be a string or null");
  str(raw, "user_branch", "user_branch");
  strList(raw, "pulse_modules_on", "pulse_modules_on");

  const sessions = section(raw, "sessions", "sessions");
  str(sessions, "agentsview_bin", "sessions.agentsview_bin");
  str(sessions, "agentsview_url", "sessions.agentsview_url");
  str(sessions, "agentsview_version", "sessions.agentsview_version");
  if (typeof sessions.agentsview_version === "string" && sessions.agentsview_version.startsWith("[FILL-IN"))
    issues.push("sessions.agentsview_version is [FILL-IN]; set a version or \"detect\"");
  for (const k of ["parallel_days", "repeat_days", "drift_days", "brief_recent_days"])
    num(sessions, k, `sessions.${k}`);

  const skills = section(raw, "skills", "skills");
  const disable = section(skills, "disable", "skills.disable");
  for (const [name, reason] of Object.entries(disable)) {
    const path = `skills.disable.${name}`;
    if (CORE_SKILLS.includes(name)) issues.push(`${path} is required and cannot be disabled`);
    else if (skillNames && !skillNames.includes(name)) issues.push(`${path} is not a shipped skill`);
    if (typeof reason !== "string" || reason === "") issues.push(`${path} must be a non-empty reason string`);
  }

  const zones = section(raw, "zones", "zones");
  for (const k of ["secret_basenames", "secret_suffixes", "allow_basenames"])
    strList(zones, k, `zones.${k}`);

  if (raw.vault !== undefined) {
    if (!isObj(raw.vault)) issues.push("vault must be an object");
    else {
      const prefix = raw.vault.prefix;
      if (typeof prefix !== "string") issues.push("vault.prefix must be a string");
      else if (prefix.trim() === "") issues.push("vault.prefix must not be empty");
      else if (/[\\/]/.test(prefix)) issues.push("vault.prefix must not contain slashes");
    }
  }

  const machines = section(raw, "machines", "machines");
  for (const [id, m] of Object.entries(machines)) {
    const path = `machines.${id}`;
    if (!isObj(m)) {
      issues.push(`${path} must be an object`);
      continue;
    }
    if (m.os === undefined) issues.push(`${path}.os is required`);
    else if (m.os !== "darwin" && m.os !== "win32" && m.os !== "linux" && m.os !== FILL_IN)
      issues.push(`${path}.os must be darwin, win32 or linux`);
    strList(m, "records_roots", `${path}.records_roots`);
  }

  if (issues.length) throw new ProfileError(issues);
  return raw as unknown as Profile;
}

export function selectMachine(p: Profile, id: string): Machine {
  const m = p.machines[id];
  if (!m) throw new ProfileError([`unknown machine ${id}`]);
  const issues: string[] = [];
  if (m.os === (FILL_IN as string)) issues.push(`machines.${id}.os is ${FILL_IN}`);
  m.records_roots.forEach((r, i) => {
    if (r === FILL_IN) issues.push(`machines.${id}.records_roots[${i}] is ${FILL_IN}`);
  });
  if (issues.length) throw new ProfileError(issues);
  return m;
}

export function loadProfile(path: string, skillNames?: string[]): Profile {
  return validateProfile(JSON.parse(readFileSync(path, "utf8")), skillNames);
}
