import "./offline";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexArgv, codexResumeArgv, parseArgs, placementOptions, vendorApiKey, withVendorKey } from "../../TOOLS/CodexProgress";
import { laneLab } from "../lib/lane-placement";
import { VENDOR_IDS, vendorCodexConfig, vendorKeyName, vendorOf } from "../jobs/codex-vendor";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "vendor-lane-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const MODELS = { morph: "morph-app-a", subq: "subq-savant-9.9" } as const;
const OPENAI = "gpt-test";
const keys = { MORPH_API_KEY: "synthetic-morph", SUBQ_API_KEY: "synthetic-subq", CLAUDE_CONFIG_DIR: dir };
const provider = (argv: readonly string[]) => (Bun.TOML.parse(argv.filter((s, i) => argv[i - 1] === "-c" && s.startsWith("model_provider")).join("\n")) as {
  model_provider?: string; model_providers?: Record<string, Record<string, unknown>>;
});

test("every vendor has a sample model here", () => {
  expect(Object.keys(MODELS)).toEqual(VENDOR_IDS);
});

test("each vendor reads its own key variable", () => {
  expect([vendorKeyName("morph"), vendorKeyName("subq")]).toEqual(["MORPH_API_KEY", "SUBQ_API_KEY"]);
});

for (const id of VENDOR_IDS) {
  const model = MODELS[id];
  test(`${id}: a model id no worker is pinned to still names its vendor`, () => {
    expect(laneLab(model)).toBe(id);
  });
  test(`${id}: first and closing turns name the vendor and its key variable, never the key`, () => {
    const first = codexArgv("codex", { model, effort: "high", sandbox: "read-only" }, join(dir, "f"), dir, dir, dir, dir, []);
    const closing = codexResumeArgv("codex", { model, sandbox: "read-only" }, "01a29a42-2fa3-7a90-bcd8-8659ded1c1e0", join(dir, "f"), dir, dir, dir, dir, []);
    for (const argv of [first, closing]) {
      const p = provider(argv);
      expect(p.model_provider).toBe(id);
      expect(p.model_providers![id]).toMatchObject({ env_key: vendorKeyName(id), wire_api: "responses" });
      expect(argv.join(" ")).not.toContain("synthetic-");
    }
  });
  test(`${id}: a run gets its own vendor's key and no other`, () => {
    expect(withVendorKey({}, model, keys)).toEqual({ [vendorKeyName(id)]: keys[vendorKeyName(id) as "SUBQ_API_KEY"] });
    expect(vendorApiKey(id, { CLAUDE_CONFIG_DIR: dir })).toBeNull();
  });
  test(`${id}: a relayed run carries a grant variable and no key variable`, () => {
    const p = provider(vendorCodexConfig(id, "http://127.0.0.1:1"));
    expect(p.model_providers![id]).toMatchObject({ base_url: `http://127.0.0.1:1/${id}/v1`, env_http_headers: { "x-fleet-grant": `FLEET_${id.toUpperCase()}_GRANT` } });
    expect(p.model_providers![id]!.env_key).toBeUndefined();
  });
  test(`${id}: a Fleet run needs no Codex login and cannot use the Claude runner`, () => {
    const args = ["--slug", "s", "--cwd", dir, "--model", model, "--host", "auto"];
    expect(placementOptions(parseArgs(args)).keyed).toBe(true);
    expect(() => parseArgs([...args, "--runner", "claude"])).toThrow("Codex runner");
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sessionOf = (argv: readonly string[], id: string) => (provider(argv).model_providers![id]!.http_headers as Record<string, string> | undefined)?.["x-session-id"];
const sessionsNamed = (argv: readonly string[]) => argv.join(" ").split("x-session-id").length - 1;

for (const id of VENDOR_IDS) {
  test(`${id}: the first and closing turns, direct or relayed, carry one and the same random session id`, () => {
    const model = MODELS[id];
    const first = codexArgv("codex", { model, effort: "high", sandbox: "read-only" }, join(dir, "f"), dir, dir, dir, dir, []);
    const closing = codexResumeArgv("codex", { model, sandbox: "read-only" }, "01a29a42-2fa3-7a90-bcd8-8659ded1c1e0", join(dir, "f"), dir, dir, dir, dir, []);
    const relayed = vendorCodexConfig(id, "http://127.0.0.1:1");
    const session = sessionOf(first, id)!;
    expect(session).toMatch(UUID);
    for (const argv of [first, closing, relayed]) {
      expect(sessionOf(argv, id)).toBe(session);
      expect(sessionsNamed(argv)).toBe(1);
      expect(argv.join(" ")).not.toContain("prompt_cache_key");
    }
  });
}

test("each run makes its own session id, whatever it is asked for", () => {
  const script = join(dir, "session.ts");
  writeFileSync(script, `import { vendorCodexConfig } from ${JSON.stringify(join(import.meta.dir, "../jobs/codex-vendor"))};\nconsole.log(JSON.stringify(vendorCodexConfig("morph")));\n`);
  const session = () => sessionOf(JSON.parse(Bun.spawnSync([process.execPath, script]).stdout.toString()), "morph")!;
  const [one, two] = [session(), session()];
  expect(one).toMatch(UUID);
  expect(two).not.toBe(one);
});

test("an OpenAI model gets no vendor, key or keyed placement", () => {
  expect(vendorOf(OPENAI)).toBeUndefined();
  expect(sessionsNamed(codexArgv("codex", { model: OPENAI, effort: "high", sandbox: "read-only" }, join(dir, "f"), dir, dir, dir, dir, []))).toBe(0);
  expect(sessionsNamed(codexResumeArgv("codex", { model: OPENAI, sandbox: "read-only" }, "01a29a42-2fa3-7a90-bcd8-8659ded1c1e0", join(dir, "f"), dir, dir, dir, dir, []))).toBe(0);
  expect(withVendorKey({}, OPENAI, keys)).toEqual({});
  expect(provider(codexArgv("codex", { model: OPENAI, effort: "high", sandbox: "read-only" }, join(dir, "f"), dir, dir, dir, dir, [])).model_provider).toBeUndefined();
  expect(placementOptions(parseArgs(["--slug", "s", "--cwd", dir, "--model", OPENAI, "--host", "auto"])).keyed).toBe(false);
});
