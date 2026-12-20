import { afterAll, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holdsSecretShape, manifest, SCAN_MAX_BYTES, snapshot, stayReason } from "../lib/worker";

const root = mkdtempSync(join(tmpdir(), "fleet-staging-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
// Built at run time so this file holds no secret-shaped literal of its own.
const fakeKey = () => ["ghp", "_", "A".repeat(36)].join("");

describe("stayReason", () => {
  test("credential names, git metadata and private paths stay; templates travel", () => {
    expect(stayReason(".env")).toBe("credential-named");
    expect(stayReason("apps/x/.dev.vars")).toBe("credential-named");
    expect(stayReason(".env.sample")).toBeNull();
    expect(stayReason("sub/.git/config")).toBe("git metadata");
    expect(stayReason("LIFEOS/USER/x.md")).toBe("USER or MEMORY path");
    expect(stayReason("src/index.ts")).toBeNull();
  });
});

describe("manifest", () => {
  test("a file holding a secret value stays, its neighbour travels", () => {
    const d = join(root, "m1");
    mkdirSync(join(d, "src"), { recursive: true });
    writeFileSync(join(d, "src", "ok.ts"), "export const a = 1;\n");
    writeFileSync(join(d, "src", "leak.ts"), `const t = "${fakeKey()}";\n`);
    writeFileSync(join(d, ".env"), "X=1\n");
    const m = manifest(d);
    expect(m.travel).toContain("src/ok.ts");
    expect(m.travel).not.toContain("src/leak.ts");
    expect(m.stay).toContainEqual({ path: "src/leak.ts", why: "credential-shaped contents" });
    expect(m.stay).toContainEqual({ path: ".env", why: "credential-named" });
  });
  test("a hard-linked file stays", () => {
    const d = join(root, "m2");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "a.txt"), "x");
    linkSync(join(d, "a.txt"), join(d, "b.txt"));
    expect(manifest(d).travel).toEqual([]);
  });
});

describe("holdsSecretShape", () => {
  test("finds a value split across the chunk edge, and passes a clean large file", () => {
    const edge = 8 * 1024 ** 2;
    const key = fakeKey();
    const big = Buffer.alloc(edge + 4096, 0x20);
    big.write(key, edge - 10, "latin1");
    const f = join(root, "edge.bin");
    writeFileSync(f, big);
    expect(holdsSecretShape(f)).toBe(true);
    const clean = join(root, "clean.bin");
    writeFileSync(clean, Buffer.alloc(edge * 2 + 5, 0x61));
    expect(holdsSecretShape(clean)).toBe(false);
  }, 30_000);
  test("shapes that need wide context are seen anywhere in a large file", () => {
    const pad = 20 * 1024 ** 2;
    const aws = ["aws", "_secret_access_key", " ".repeat(9000), "= ", "a1B2".repeat(10)].join("");
    const f = join(root, "aws-wide.txt");
    writeFileSync(f, Buffer.concat([Buffer.alloc(pad, 0x20), Buffer.from(aws), Buffer.alloc(1024, 0x0a)]));
    expect(holdsSecretShape(f)).toBe(true);
  }, 30_000);
  test("a 41-character value is not read as a 40-character AWS key at any edge", () => {
    const f = join(root, "aws41.txt");
    writeFileSync(f, Buffer.concat([Buffer.alloc(8 * 1024 ** 2 - 30, 0x20), Buffer.from(["aws_secret_access_key=", "x".repeat(41)].join(""))]));
    expect(holdsSecretShape(f)).toBe(false);
  });
  test("a file over the scan limit stays home", () => {
    const d = join(root, "big");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "huge.bin"), Buffer.alloc(SCAN_MAX_BYTES + 1, 0x61));
    expect(manifest(d).stay[0]?.path).toBe("huge.bin");
  });
  test("an empty file holds nothing", () => {
    const f = join(root, "empty");
    writeFileSync(f, "");
    expect(holdsSecretShape(f)).toBe(false);
  });
});

describe("snapshot", () => {
  test("a file that gains a key after manifest() does not travel", () => {
    const d = join(root, "snap");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "a.ts"), "ok\n");
    writeFileSync(join(d, "b.ts"), "ok\n");
    const m = manifest(d);
    writeFileSync(join(d, "b.ts"), `late "${fakeKey()}"\n`);
    const s = snapshot(d, m);
    try {
      expect(s.m.travel).toEqual(["a.ts"]);
      expect(s.m.stay).toContainEqual({ path: "b.ts", why: "credential-shaped contents" });
    } finally { rmSync(s.root, { recursive: true, force: true }); }
  });
  test("a file that became a folder does not travel", () => {
    const d = join(root, "snap2");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "x"), "1");
    const m = manifest(d);
    rmSync(join(d, "x"));
    mkdirSync(join(d, "x"));
    writeFileSync(join(d, "x", "inner"), "1");
    const s = snapshot(d, m);
    try { expect(s.m.travel).toEqual([]); } finally { rmSync(s.root, { recursive: true, force: true }); }
  });
});

test("a staged heavy command can import its sandbox without a LifeOS install on the box", async () => {
  const { stageCommand } = await import("../lib/command");
  const home = join(root, "box"), id = "offload";
  mkdirSync(home);
  await stageCommand({
    host: { name: "box", ssh: "box" }, id,
    list: { top: root, sub: ".", travel: [], stay: [], bytes: 0, entries: [] },
    transport: (_, script) => ({ argv: ["/bin/sh", "-c", script], env: { HOME: home } }),
  });
  const cwd = join(home, "fleet", "worker", id);
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e",
    'import { exitCodeOf } from "./command-play"; console.log(exitCodeOf(7, null))'], { cwd });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString().trim()).toBe("7");
});

describe("placeCommand", () => {
  test("waits for the lease, reports a staging failure and releases the lease", async () => {
    const { placeCommand } = await import("../lib/command");
    const released: string[] = [];
    const host = { name: "box", ssh: "box" };
    const lease = { id: "lease-1" } as never;
    const placed = await placeCommand(["echo", "hi"], root, {
      look: () => ({ ok: true }),
      ship: () => ({ top: root, sub: ".", travel: [], stay: [], bytes: 0, entries: [] }),
      reserve: (async () => ({ ok: true, host, lease, why: "test" })) as never,
      release: ((id: string) => { released.push(id); }) as never,
      use: (() => () => {}) as never,
      transport: () => ({ argv: ["false"] }),
      say: () => {},
      sink: { write() {} } as never,
      systemTree: null,
    });
    expect(placed).toMatchObject({ placed: false });
    expect(!placed.placed && placed.why).toContain("staging on box failed");
    expect(released).toEqual(["lease-1"]);
  });
});
