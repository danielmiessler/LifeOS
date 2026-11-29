import { describe, expect, test } from "bun:test";
import { classifyPath, decide, normalizePath, parseRules, rulesFrom, type ZoneRules } from "../lib/zones.ts";
import type { Machine, Profile } from "../lib/profile.ts";

const SECRETS = {
  secret_basenames: [".env", "id_rsa", "id_ed25519"],
  secret_suffixes: [".pem", ".p12", "_key"],
  allow_basenames: [".env.example"],
};

const mac: ZoneRules = {
  home: "/Users/a",
  records_roots: ["/Users/a/Records"],
  ...SECRETS,
  case_insensitive: true,
};
const win: ZoneRules = {
  home: "C:/Users/w",
  records_roots: ["C:\\Users\\w\\Records"],
  ...SECRETS,
  case_insensitive: true,
};
const lin: ZoneRules = { ...mac, case_insensitive: false };

const CWD = "/Users/a/code";
const run = (tool_name: string, tool_input: Record<string, unknown>, rules = mac, cwd = CWD) =>
  decide({ tool_name, tool_input, cwd }, rules);
const read = (file_path: string, rules = mac, cwd = CWD) => run("Read", { file_path }, rules, cwd);
const bash = (command: string, rules = mac, cwd = CWD) => run("Bash", { command }, rules, cwd);

describe("normalizePath", () => {
  test("expands home forms and resolves dots", () => {
    expect(normalizePath("~/Documents/../Records/x", mac, CWD)).toBe("/users/a/records/x");
    expect(normalizePath("$HOME/x", mac, CWD)).toBe("/users/a/x");
    expect(normalizePath("${HOME}/x", mac, CWD)).toBe("/users/a/x");
    expect(normalizePath("%USERPROFILE%\\Records\\x", win, "C:/")).toBe("c:/users/w/records/x");
    expect(normalizePath("Records/x", mac, "/Users/a")).toBe("/users/a/records/x");
  });
  test("keeps case when the rules are case sensitive", () => {
    expect(normalizePath("/Users/a/Records/X", lin, CWD)).toBe("/Users/a/Records/X");
  });
  test("cannot climb above a drive root", () => {
    expect(normalizePath("C:/Users/w/../../../Users/w/Records/x", win, "C:/")).toBe("c:/users/w/records/x");
  });
});

describe("rulesFrom", () => {
  const profile = { zones: SECRETS } as unknown as Profile;
  test("always adds <home>/Records and expands ~", () => {
    const m: Machine = { os: "darwin", records_roots: ["~/Vault/Records"] };
    const r = rulesFrom(profile, m, "/Users/a");
    expect(r.records_roots).toContain("/Users/a/Records");
    expect(r.records_roots).toContain("/Users/a/Vault/Records");
    expect(r.case_insensitive).toBe(true);
  });
  test("an empty records_roots list still guards <home>/Records and parses", () => {
    const r = rulesFrom(profile, { os: "darwin", records_roots: [] }, "/Users/a");
    expect(r.records_roots).toEqual(["/Users/a/Records"]);
    expect(parseRules(JSON.parse(JSON.stringify(r))).records_roots).toEqual(["/Users/a/Records"]);
  });
  test("case sensitivity follows the OS", () => {
    expect(rulesFrom(profile, { os: "linux", records_roots: [] }, "/home/a").case_insensitive).toBe(false);
    expect(rulesFrom(profile, { os: "win32", records_roots: [] }, "C:/Users/w").case_insensitive).toBe(true);
  });
});

describe("parseRules", () => {
  test("round trips a valid object", () => {
    expect(parseRules(JSON.parse(JSON.stringify(mac)))).toEqual(mac);
  });
  test("throws on malformed input", () => {
    expect(() => parseRules(null)).toThrow();
    expect(() => parseRules({ ...mac, home: "" })).toThrow();
    expect(() => parseRules({ ...mac, records_roots: "x" })).toThrow();
    expect(() => parseRules({ ...mac, records_roots: [] })).toThrow();
    expect(() => parseRules({ ...mac, case_insensitive: "yes" })).toThrow();
    const { secret_suffixes: _omit, ...rest } = mac;
    expect(() => parseRules(rest)).toThrow();
  });
});

describe("Zone 3 file tools", () => {
  test.each([
    ["/Users/a/Records/tax.pdf"],
    ["/Users/a/records/TAX.pdf"],
    ["~/Documents/../Records/x"],
    ["/Users/a/Records"],
    ["/Users/a/./Records//x"],
  ])("denies Read %s", (p) => {
    const d = read(p);
    expect(d.decision).toBe("deny");
    expect(d.zone).toBe("zone3");
    expect(d.reason).toContain("ZoneGuard: zone3 path blocked");
    expect(d.reason).toContain("Zone 3 allows path, name, size and hash only");
  });
  test("relative path uses cwd", () => {
    expect(read("Records/x", mac, "/Users/a").decision).toBe("deny");
    expect(read("../Records/x", mac, CWD).decision).toBe("deny");
  });
  test("windows spellings", () => {
    expect(read("c:/users/W/records/x", win, "C:/").decision).toBe("deny");
    expect(read("C:\\Users\\w\\Records\\x", win, "C:/").decision).toBe("deny");
    expect(read("C:/Users/w/Records./x", win, "C:/").decision).toBe("deny");
    expect(read("\\\\?\\C:\\Users\\w\\Records\\x", win, "C:/").decision).toBe("deny");
    expect(bash("type %USERPROFILE%\\Records\\x", win, "C:/").decision).toBe("deny");
  });
  test("segment aware", () => {
    expect(read("/Users/a/RecordsArchive/x").decision).toBe("allow");
    expect(read("/Users/a/code/Records.md").decision).toBe("allow");
  });
  test("case sensitive rules distinguish case", () => {
    expect(read("/Users/a/records/x", lin).decision).toBe("allow");
    expect(read("/Users/a/Records/x", lin).decision).toBe("deny");
  });
  test("all file tools are guarded", () => {
    for (const t of ["Write", "Edit", "MultiEdit"])
      expect(run(t, { file_path: "/Users/a/Records/x" }).decision).toBe("deny");
    expect(run("NotebookEdit", { notebook_path: "/Users/a/Records/x.ipynb" }).decision).toBe("deny");
    expect(run("Read", { file_path: "/Users/a/code/x" }).decision).toBe("allow");
  });
});

describe("Zone 4 secrets", () => {
  test.each([["/p/.env"], ["/p/.env.local"], ["/p/.ENV"], ["/p/server.pem"], ["/p/.example_key"], ["/p/id_rsa"]])(
    "denies %s",
    (p) => {
      const d = read(p);
      expect(d.decision).toBe("deny");
      expect(d.zone).toBe("zone4");
      expect(d.reason).toContain("Zone 4 secrets are never read");
    },
  );
  test("allow_basenames wins", () => {
    expect(read("/p/.env.example").decision).toBe("allow");
  });
  test("case sensitive rules keep exact names", () => {
    expect(read("/p/.ENV", lin).decision).toBe("allow");
    expect(read("/p/.env.local", lin).decision).toBe("deny");
  });
  test("classifyPath", () => {
    expect(classifyPath("/p/.env", mac, CWD)).toBe("zone4");
    expect(classifyPath("/Users/a/Records/.env", mac, CWD)).toBe("zone3");
    expect(classifyPath("/p/ok.txt", mac, CWD)).toBeNull();
  });
});

describe("Grep", () => {
  test("denies a root that is an ancestor or inside", () => {
    expect(run("Grep", { pattern: "x", path: "/Users/a" }).decision).toBe("deny");
    expect(run("Grep", { pattern: "x", path: "~" }).decision).toBe("deny");
    expect(run("Grep", { pattern: "x", path: "/" }).decision).toBe("deny");
    expect(run("Grep", { pattern: "x", path: "/Users/a/Records/sub" }).decision).toBe("deny");
    expect(run("Grep", { pattern: "x", path: "/Users/a/Records" }).decision).toBe("deny");
  });
  test("no path uses cwd", () => {
    expect(run("Grep", { pattern: "x" }, mac, "/Users/a").decision).toBe("deny");
    expect(run("Grep", { pattern: "x" }, mac, "/Users/a/Records").decision).toBe("deny");
    expect(run("Grep", { pattern: "x" }, mac, CWD).decision).toBe("allow");
  });
  test("allows unrelated roots", () => {
    expect(run("Grep", { pattern: "x", path: "/Users/a/code" }).decision).toBe("allow");
    expect(run("Grep", { pattern: "x", path: "/Users/a/RecordsArchive" }).decision).toBe("allow");
  });
  test("glob naming a secret denies", () => {
    for (const glob of ["*.env", ".env", "**/.env.local", "*.{ts,pem}", "*_key", "id_rsa"]) {
      const d = run("Grep", { pattern: "x", path: "/p", glob });
      expect(d.decision).toBe("deny");
      expect(d.zone).toBe("zone4");
    }
    for (const glob of ["*.ts", "*", "*.{ts,md}", "src/**/*.json"])
      expect(run("Grep", { pattern: "x", path: "/p", glob }).decision).toBe("allow");
  });
  test("a secret file as the path denies", () => {
    expect(run("Grep", { pattern: "x", path: "/p/.env" }).decision).toBe("deny");
  });
  test("windows ancestor", () => {
    expect(run("Grep", { pattern: "x", path: "C:\\Users\\w" }, win, "C:/").decision).toBe("deny");
    expect(run("Grep", { pattern: "x", path: "C:\\" }, win, "C:/").decision).toBe("deny");
  });
});

describe("Glob and other tools", () => {
  test("Glob is names only and always allowed", () => {
    expect(run("Glob", { pattern: "*", path: "/Users/a/Records" }).decision).toBe("allow");
  });
  test("other tools allow", () => {
    expect(run("WebFetch", { url: "https://example.com" }).decision).toBe("allow");
    expect(run("Task", {}).decision).toBe("allow");
  });
});

describe("Bash", () => {
  test.each([
    ["cat ~/Records/a.txt"],
    ["rg foo ~"],
    ["ls ~/Records"],
    ['cat "$HOME/Records/a"'],
    ["cat ${HOME}/Records/a"],
    ["cat ~/Documents/../Records/a"],
    ["cat /Users/a/records/A"],
    ["cd ~ && cat Records/a"],
    ["cd /Users/a; cat Records/a"],
    ['bash -c "cat ~/Records/a"'],
    ["sh -c 'cd ~ && rg foo'"],
    ["cat ~/Rec*/a"],
    ["cat ~/R?cords/a"],
    ["cat ~/{Records,x}/a"],
    ["cat /Users/a/*/*"],
    ["cat ~/Rec\"\"ords/a"],
    ["cat ~/Rec\\ords/a"],
    ["cat $X/Records/a"],
    ["echo hi > ~/Records/out"],
    ["cat </Users/a/Records/in"],
    ["echo $(cat ~/Records/a)"],
    ["cat --file=~/Records/a"],
    ["FOO=~/Records cat x"],
    ["grep -r foo ~"],
    ["grep -R foo $HOME"],
    ["grep -rn foo /Users/a"],
    ["grep -Rin foo .."],
    ["grep --recursive foo ~"],
    ["grep -d recurse foo ~"],
    ["egrep -r foo ~"],
    ["rg -g '*.ts' foo ~"],
    ["ag foo ~"],
    ["find ~ -name x -exec cat {} +"],
    ["find /Users/a -type f -execdir cat {} ;"],
    ["find ~ -type f | xargs cat"],
    ["find ~ -delete"],
    ["tar czf /tmp/x.tgz ~"],
    ["zip -r /tmp/x.zip $HOME"],
    ["rsync -a ~/ /tmp/x"],
    ["cat .env"],
    ["cat /p/.env.local"],
    ["cat /p/id_rsa"],
    ["cat /p/*.pem"],
    ["cat /p/.env*"],
    ["cp /p/server.pem /tmp/x"],
  ])("denies %s", (cmd) => {
    expect(bash(cmd, mac, CWD).decision).toBe("deny");
  });

  test("recursive tools use cwd when no path argument", () => {
    expect(bash("rg foo", mac, "/Users/a").decision).toBe("deny");
    expect(bash("rg foo .", mac, "/Users/a").decision).toBe("deny");
    expect(bash("rg -g '*.ts' foo", mac, "/Users/a").decision).toBe("deny");
    expect(bash("rg -e foo", mac, "/Users/a").decision).toBe("deny");
    expect(bash("grep -r foo", mac, "/Users/a").decision).toBe("deny");
    expect(bash("rg foo ..", mac, CWD).decision).toBe("deny");
    expect(bash("find . -exec cat {} +", mac, "/Users/a").decision).toBe("deny");
    expect(bash("find -exec cat {} +", mac, "/Users/a").decision).toBe("deny");
    expect(bash("rg foo", mac, "/Users/a/Records").decision).toBe("deny");
    expect(bash("cat x", mac, "/Users/a/Records").decision).toBe("deny");
    expect(bash("cat *", mac, "/Users/a").decision).toBe("deny");
  });

  test("allows ordinary commands", () => {
    for (const cmd of [
      "echo hi",
      "rg foo src",
      "rg foo",
      "ls",
      "ls ~/code",
      "grep -r foo ~/code",
      "grep foo file.txt",
      "find . -name x",
      "find . -exec cat {} +",
      "git commit -m 'hello world'",
      "cat .env.example",
      "bun test life2/",
      "cd src && rg foo",
      "cat ~/RecordsArchive/x",
      'echo "a; b | c"',
    ])
      expect(bash(cmd, mac, CWD).decision).toBe("allow");
    expect(bash("grep foo file.txt", mac, "/Users/a").decision).toBe("allow");
    expect(bash("ls", mac, "/Users/a").decision).toBe("allow");
    expect(bash("cd src && rg foo", mac, "/Users/a").decision).toBe("allow");
  });

  test("windows commands", () => {
    expect(bash("type C:\\Users\\w\\Records\\x", win, "C:/").decision).toBe("deny");
    expect(bash("type C:/Users/w/../../Users/w/Records/x", win, "C:/").decision).toBe("deny");
    expect(bash("findstr /s foo C:\\Users\\w", win, "C:/").decision).toBe("deny");
    expect(bash("findstr /s foo %USERPROFILE%", win, "C:/").decision).toBe("deny");
    expect(bash("type C:\\Users\\w\\code\\a.txt", win, "C:/").decision).toBe("allow");
    expect(bash("rg foo C:\\Users\\w\\code", win, "C:/").decision).toBe("allow");
  });

  test("reason names the normalized path", () => {
    const d = bash("cat ~/Records/a.txt");
    expect(d.reason).toContain("/users/a/records/a.txt");
  });
});

describe("win32 Git Bash and WSL spellings", () => {
  const W = (c: string, cwd = "C:/") => bash(c, win, cwd).decision;
  test("deny", () => {
    expect(W("cat /c/Users/w/Records/x")).toBe("deny");
    expect(W("cat /C/users/w/records/x")).toBe("deny");
    expect(W("cat /mnt/c/Users/w/Records/x")).toBe("deny");
    expect(W("cd /c/Users/w && cat Records/x")).toBe("deny");
    expect(W("rg foo /c/Users/w")).toBe("deny");
    expect(W("grep -r foo /c/Users")).toBe("deny");
    expect(W("rg foo", "/c/Users/w")).toBe("deny");
    expect(run("Read", { file_path: "/c/Users/w/Records/x" }, win, "C:/").decision).toBe("deny");
    expect(run("Grep", { pattern: "x", path: "/mnt/c" }, win, "C:/").decision).toBe("deny");
  });
  test("allow", () => {
    expect(W("cat /c/Users/w/code/x")).toBe("allow");
    expect(W("rg foo /c/Users/w/code")).toBe("allow");
  });
  test("posix rules are unaffected", () => {
    expect(read("/c/Users/a/Records/x", mac).decision).toBe("allow");
  });
});

describe("mcp tools", () => {
  test("inspects path-like keys", () => {
    expect(run("mcp__fs__read_file", { path: "/Users/a/Records/x" }).decision).toBe("deny");
    expect(run("mcp__fs__read_file", { path: "/Users/a/code/x" }).decision).toBe("allow");
    expect(run("mcp__fs__x", { filePath: "~/Records/x" }).decision).toBe("deny");
    expect(run("mcp__fs__x", { source: "/p/.env" }).decision).toBe("deny");
    expect(run("mcp__fs__x", { destination: "/Users/a/Records/y" }).decision).toBe("deny");
    expect(run("mcp__fs__x", { paths: ["/Users/a/code/a", "/Users/a/Records/b"] }).decision).toBe("deny");
    expect(run("mcp__fs__x", { query: "/Users/a/Records/b" }).decision).toBe("allow");
  });
});

describe("fail closed on malformed input", () => {
  test("non-string paths and commands deny", () => {
    expect(run("Read", { file_path: ["/Users/a/Records/x"] }).decision).toBe("deny");
    expect(run("NotebookEdit", { notebook_path: 5 }).decision).toBe("deny");
    expect(run("Bash", { command: ["cat", "/Users/a/Records/x"] }).decision).toBe("deny");
    expect(run("Bash", {}).decision).toBe("deny");
    expect(run("Grep", { pattern: "x", path: {} }).decision).toBe("deny");
  });
  test("parseRules rejects relative home and roots", () => {
    expect(() => parseRules({ ...mac, home: "Users/a" })).toThrow();
    expect(() => parseRules({ ...mac, home: "~" })).toThrow();
    expect(() => parseRules({ ...mac, records_roots: ["Records"] })).toThrow();
    expect(parseRules({ ...win }).home).toBe("C:/Users/w");
  });
});
