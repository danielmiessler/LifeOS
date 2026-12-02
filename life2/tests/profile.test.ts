import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  FILL_IN,
  ProfileError,
  expandHome,
  loadProfile,
  selectMachine,
  validateProfile,
} from "../lib/profile";

const root = join(import.meta.dir, "..", "..");
const examplePath = join(root, "life2/profile/example.profile.json");
const skillsDir = join(root, "LifeOS/install/skills");
const skillNames = readdirSync(skillsDir).filter((n) => existsSync(join(skillsDir, n, "SKILL.md")));
const example = () => JSON.parse(readFileSync(examplePath, "utf8"));

function issuesOf(raw: unknown, names?: string[]): string[] {
  try {
    validateProfile(raw, names);
  } catch (e) {
    if (e instanceof ProfileError) return e.issues;
    throw e;
  }
  return [];
}

describe("profile", () => {
  test("accepts the example profile", () => {
    expect(validateProfile(example(), skillNames).schema).toBe(1);
    expect(loadProfile(examplePath, skillNames).principal.name).toBe("Principal");
  });

  test("reports every issue at once", () => {
    const p = example();
    delete p.principal.timezone;
    p.install.automode = true;
    const issues = issuesOf(p);
    expect(issues).toContain("principal.timezone is required");
    expect(issues).toContain("install.automode must be false");
  });

  test("machine ids are limited to letters, digits, underscore and hyphen", () => {
    for (const id of ["my mac", "a/b", "mac.local", "é", ""]) {
      const p = example();
      p.machines[id] = { os: "darwin", records_roots: [] };
      expect(issuesOf(p).join("\n")).toContain("machines." + id);
    }
    const p = example();
    p.machines["mac-2_x"] = { os: "linux", records_roots: [] };
    expect(issuesOf(p)).toEqual([]);
  });

  test("the example profile treats extensionless credential files as secrets", () => {
    expect(example().zones.secret_basenames).toContain("credentials");
  });

  test("vault.prefix is optional and validated", () => {
    const p = example();
    expect(issuesOf(p)).toEqual([]);
    for (const ok of ["VAULT", "My Vault"]) {
      p.vault = { prefix: ok };
      expect(issuesOf(p)).toEqual([]);
    }
    for (const bad of ["", "  ", "a/b", "a\\b"]) {
      p.vault = { prefix: bad };
      expect(issuesOf(p).some((i) => i.startsWith("vault.prefix"))).toBe(true);
    }
    p.vault = {};
    expect(issuesOf(p)).toContain("vault.prefix must be a string");
    p.vault = "x";
    expect(issuesOf(p)).toContain("vault must be an object");
  });

  test("layout and zones.health are optional and limited to their known values", () => {
    const p = example();
    expect(issuesOf(p)).toEqual([]);
    for (const ok of ["vault", "native"]) {
      p.layout = ok;
      expect(issuesOf(p)).toEqual([]);
    }
    p.layout = "flat";
    expect(issuesOf(p)).toContain("layout must be one of vault, native");
    delete p.layout;
    for (const ok of ["session-only", "private-tree"]) {
      p.zones.health = ok;
      expect(issuesOf(p)).toEqual([]);
    }
    p.zones.health = "anywhere";
    expect(issuesOf(p)).toContain("zones.health must be one of session-only, private-tree");
  });

  test("skills.private is optional and takes only distinct _ALLCAPS names not also disabled", () => {
    const p = example();
    p.skills.private = ["_SESSIONLOOP", "_GATED2"];
    expect(issuesOf(p)).toEqual([]);
    p.skills.private = "_SESSIONLOOP";
    expect(issuesOf(p)).toContain("skills.private must be a list of skill names");
    p.skills.private = ["SessionLoop", "_lower", "_A/B", 7];
    const issues = issuesOf(p);
    for (const i of [0, 1, 2, 3])
      expect(issues).toContain(`skills.private[${i}] must be a private skill name like _MYSKILL (an underscore, then capitals or digits)`);
    p.skills.private = ["_ONE", "_ONE"];
    expect(issuesOf(p)).toContain("skills.private[1] repeats _ONE");
    p.skills.private = ["_ONE"];
    p.skills.disable = { _ONE: "retired" };
    expect(issuesOf(p)).toContain("skills.private[0] _ONE is also in skills.disable");
  });

  test("rejects non-objects and wrong schema", () => {
    expect(issuesOf(null)).toContain("profile must be an object");
    const p = example();
    p.schema = 2;
    expect(issuesOf(p)).toContain("schema must be 1");
  });

  test("rejects unknown skill names", () => {
    const p = example();
    p.skills.disable.NoSuchSkill = "why";
    expect(issuesOf(p, skillNames)).toContain("skills.disable.NoSuchSkill is not a shipped skill");
    expect(issuesOf(p)).toEqual([]);
  });

  test("refuses to disable core skills", () => {
    for (const core of ["LifeOS", "LifeOSHooks"]) {
      const p = example();
      p.skills.disable[core] = "why";
      expect(issuesOf(p, skillNames)).toContain(
        `skills.disable.${core} is required and cannot be disabled`,
      );
      expect(issuesOf(p)).toContain(`skills.disable.${core} is required and cannot be disabled`);
    }
  });

  test("selectMachine names the unfinished field", () => {
    const p = example();
    p.machines.mac = { os: "darwin", records_roots: [FILL_IN] };
    const prof = validateProfile(p);
    expect(() => selectMachine(prof, "mac")).toThrow("machines.mac.records_roots[0] is [FILL-IN]");
    expect(() => selectMachine(prof, "nope")).toThrow("unknown machine");
    expect(selectMachine(prof, "example").os).toBe("darwin");
  });

  test("an empty records_roots list is a finished machine", () => {
    const p = example();
    p.machines.mac = { os: "darwin", records_roots: [] };
    const prof = validateProfile(p);
    expect(selectMachine(prof, "mac").records_roots).toEqual([]);
  });

  test("pulse_modules_on is a required list of strings", () => {
    const p = example();
    delete p.pulse_modules_on;
    expect(issuesOf(p)).toContain("pulse_modules_on is required");
    p.pulse_modules_on = [1];
    expect(issuesOf(p)).toContain("pulse_modules_on must be an array of strings");
    p.pulse_modules_on = [];
    expect(issuesOf(p)).toEqual([]);
  });

  test("sessions.agentsview_version takes a version or detect, never a placeholder", () => {
    for (const ok of ["detect", "0.31.2"]) {
      const p = example();
      p.sessions.agentsview_version = ok;
      expect(issuesOf(p)).toEqual([]);
    }
    const p = example();
    delete p.sessions.agentsview_version;
    expect(issuesOf(p)).toContain("sessions.agentsview_version is required");
    p.sessions.agentsview_version = "[FILL-IN]";
    expect(issuesOf(p).some((i) => i.startsWith("sessions.agentsview_version is [FILL-IN]"))).toBe(true);
    p.sessions.agentsview_version = "[FILL-IN: version]";
    expect(issuesOf(p).some((i) => i.startsWith("sessions.agentsview_version is [FILL-IN]"))).toBe(true);
  });

  test("refuses protected roots", () => {
    const p = example();
    p.install.config_root = "~/.claude";
    p.install.data_home = "~/.config/LIFEOS";
    const issues = issuesOf(p);
    expect(issues).toContain("install.config_root must not be ~/.claude");
    expect(issues).toContain("install.data_home must not be ~/.config/LIFEOS");
  });

  test("refuses protected roots in every spelling", () => {
    for (const v of ["~/.claude/", "$HOME/.claude", "${HOME}/.claude", "~/./.claude", "~/x/../.claude", "~/.claude/hooks"]) {
      const p = example();
      p.install.config_root = v;
      expect(issuesOf(p)).toContain("install.config_root must not be ~/.claude");
    }
    const ok = example();
    ok.install.config_root = "~/.claude-other";
    expect(issuesOf(ok)).toEqual([]);
  });

  test("expandHome", () => {
    expect(expandHome("~/x", "/h")).toBe("/h/x");
    expect(expandHome("$HOME/x", "/h")).toBe("/h/x");
    expect(expandHome("/abs", "/h")).toBe("/abs");
  });

  test("example profile holds only placeholders", () => {
    const allowed = new Set<string>([
      "Principal", "Assistant", "UTC", "USD", "94bd8f2", "8.761.0", "main", "life2",
      "agentsview", "http://127.0.0.1:8080", "darwin",
      "statusline", "agents", "commands", "workflows",
      "com.lifeos.pulse-menubar", "com.lifeos.conduit", "com.lifeos.conduit.insight", "com.lifeos.people", "com.lifeos.modelsync",
      "projects", "telos", "today", "detect",
      ".env", "credentials.json", "credentials", "id_rsa", "id_ed25519", ".netrc", "_key", ".pem", ".env.example",
      ...skillNames,
    ]);
    const keys = new Set<string>(["example"]);
    const pat = /^\[FILL-IN\]$|^~\/|^\/path\/to\/|^https:\/\/github\.com\/OWNER\//;
    const bad: string[] = [];
    const walk = (v: unknown, path: string) => {
      if (typeof v === "string") {
        if (!allowed.has(v) && !pat.test(v)) bad.push(`${path}=${v}`);
      } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
      else if (v && typeof v === "object")
        for (const [k, x] of Object.entries(v)) {
          if (path === "machines" && !keys.has(k)) bad.push(`${path}.${k}`);
          if (path === "skills.disable" && !allowed.has(k)) bad.push(`${path}.${k}`);
          walk(x, path ? `${path}.${k}` : k);
        }
    };
    walk(example(), "");
    expect(bad).toEqual([]);
  });
});
