import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { mintKey, resolveSecretTool, touchesMintAuthority, touchesSendGateState } from "./SendGate";

// A file-backed stub secret-tool (as in Keystore.test.ts): no test reaches the real keyring. It logs every argv line to
// argv.log and every store to stores.log, so a test can prove the key never rode in argv and that a race stored once.
const root = mkdtempSync(join(tmpdir(), "sendgate-mint-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function makeStub(name: string, body = ""): { bin: string; dir: string; store: string } {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "secret-tool");
  writeFileSync(bin, `#!/bin/sh
echo "$@" >> "${dir}/argv.log"
cmd=$1; shift
case "$1" in --label=*) shift;; esac
f="${dir}/$2.$4"
case "$cmd" in
  store) ${body} echo x >> "${dir}/stores.log"; cat > "$f";;
  lookup) [ -f "$f" ] && cat "$f" || exit 1;;
  *) exit 2;;
esac
`);
  chmodSync(bin, 0o755);
  return { bin, dir, store: join(dir, "lifeos-sendgate-mint.lifeos") };
}
const linux = (stub: { bin: string }, state: string) => ({ platform: "linux" as const, secretToolBin: stub.bin, stateDir: state });
const count = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).length : 0);
let n = 0;
const freshState = () => join(root, `state-${n++}`);

describe("mintKey on Linux", () => {
  test("create returns a 64-hex key and a second call returns the same key", () => {
    const stub = makeStub("create");
    const state = freshState();
    const k1 = mintKey(linux(stub, state), true);
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
    expect(mintKey(linux(stub, state), true)).toBe(k1);
    expect(mintKey(linux(stub, state), false)).toBe(k1);
    expect(count(join(stub.dir, "stores.log"))).toBe(1);
  });
  test("the key is on stdin, never in argv", () => {
    const stub = makeStub("argv");
    const k = mintKey(linux(stub, freshState()), true)!;
    const argv = readFileSync(join(stub.dir, "argv.log"), "utf8");
    expect(argv).not.toContain(k);
    expect(argv).toContain("store --label=LifeOS send gate mint key service lifeos-sendgate-mint account lifeos");
    expect(argv).toContain("lookup service lifeos-sendgate-mint account lifeos");
  });
  test("create=false on an empty store returns null and stores nothing", () => {
    const stub = makeStub("nocreate");
    expect(mintKey(linux(stub, freshState()), false)).toBeNull();
    expect(count(join(stub.dir, "stores.log"))).toBe(0);
  });
  test("a stub that exits 1 returns null", () => {
    const stub = makeStub("exit1");
    writeFileSync(stub.bin, "#!/bin/sh\nexit 1\n");
    expect(mintKey(linux(stub, freshState()), false)).toBeNull();
    expect(mintKey(linux(stub, freshState()), true)).toBeNull();
  });
  test("an unreadable lookup (exit 1 with stderr text) never stores over a key", () => {
    const stub = makeStub("unreadable");
    writeFileSync(stub.bin, `#!/bin/sh
cmd=$1
if [ "$cmd" = store ]; then echo x >> "${stub.dir}/stores.log"; cat > /dev/null; exit 0; fi
echo "keyring locked" >&2
exit 1
`);
    expect(mintKey(linux(stub, freshState()), true)).toBeNull();
    expect(count(join(stub.dir, "stores.log"))).toBe(0);
  });
  test("a lookup that outlives the timeout never stores over a key", () => {
    const stub = makeStub("slowlookup");
    writeFileSync(stub.bin, `#!/bin/sh
cmd=$1
if [ "$cmd" = store ]; then echo x >> "${stub.dir}/stores.log"; cat > /dev/null; exit 0; fi
exec sleep 30
`);
    expect(mintKey(linux(stub, freshState()), true)).toBeNull();
    expect(count(join(stub.dir, "stores.log"))).toBe(0);
  }, 15000);
  test("a short stored value survives create=true", () => {
    const stub = makeStub("shortcreate");
    writeFileSync(stub.store, "abc123\n");
    expect(mintKey(linux(stub, freshState()), true)).toBeNull();
    expect(count(join(stub.dir, "stores.log"))).toBe(0);
    expect(readFileSync(stub.store, "utf8")).toBe("abc123\n");
  });
  test("a short stored value returns null", () => {
    const stub = makeStub("short");
    writeFileSync(stub.store, "abc123\n");
    expect(mintKey(linux(stub, freshState()), false)).toBeNull();
  });
  test("a missing binary returns null", () => {
    expect(mintKey({ platform: "linux", secretToolBin: join(root, "nope"), stateDir: freshState() }, true)).toBeNull();
  });
  test("a stale lock (older than 30 s) is removed and the key is created", () => {
    const stub = makeStub("stale");
    const state = freshState();
    mkdirSync(state, { recursive: true });
    const lock = join(state, "mint-key.lock");
    writeFileSync(lock, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    expect(mintKey(linux(stub, state), true)).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(lock)).toBe(false);
  });
  test("a fresh lock held by someone else makes create poll, then return what they stored", async () => {
    const stub = makeStub("held");
    const state = freshState();
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "mint-key.lock"), "");
    const stored = "f".repeat(64);
    // mintKey is synchronous and blocks this thread, so the writer runs in a child process.
    const writer = spawn("sh", ["-c", `sleep 0.4; printf '%s\\n' ${stored} > '${stub.store}'`], { stdio: "ignore" });
    const t0 = Date.now();
    expect(mintKey(linux(stub, state), true)).toBe(stored);
    expect(Date.now() - t0).toBeLessThan(2500);
    writer.kill();
    expect(count(join(stub.dir, "stores.log"))).toBe(0);
  });
  test("two processes creating at once end with one key", async () => {
    const stub = makeStub("race", "sleep 0.3;");
    const state = freshState();
    const script = join(root, "race.ts");
    writeFileSync(script, `import { mintKey } from ${JSON.stringify(join(import.meta.dir, "SendGate.ts"))};
process.stdout.write(String(mintKey({ platform: "linux", secretToolBin: ${JSON.stringify(stub.bin)}, stateDir: ${JSON.stringify(state)} }, true)));`);
    const run = () => new Promise<string>((res) => {
      const p = spawn("bun", [script], { stdio: ["ignore", "pipe", "ignore"], cwd: root });
      let out = ""; p.stdout.on("data", (d) => (out += d)); p.on("close", () => res(out));
    });
    const [a, b] = await Promise.all([run(), run()]);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toBe(a);
    expect(count(join(stub.dir, "stores.log"))).toBe(1);
  });
});

describe("resolveSecretTool", () => {
  test("rejects a user-owned candidate", () => {
    const stub = makeStub("owned");
    expect(resolveSecretTool([stub.bin])).toBeNull();
  });
  test("rejects a missing candidate and takes the first acceptable one", () => {
    expect(resolveSecretTool([join(root, "absent")])).toBeNull();
    const real = ["/usr/bin/secret-tool", "/bin/secret-tool"].find((p) => existsSync(p));
    if (real) expect(resolveSecretTool([join(root, "absent"), real])).toBe(real);
  });
});

describe("touchesMintAuthority", () => {
  const yes: [string, string][] = [
    ["lookup", "secret-tool lookup service foo account bar"],
    ["search with path and double space", "/usr/bin/secret-tool  search --all service x"],
    ["python secretstorage", `python3 -c "import secretstorage"`],
    ["gdbus", "gdbus call --session --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets"],
    ["busctl", "busctl --user call org.freedesktop.secrets /org/freedesktop/secrets org.freedesktop.Secret.Service OpenSession"],
    ["quote-split service name", `secret-tool lookup service "lifeos-send""gate-mint" account lifeos`],
    ["quote-split with backslash", "echo lifeos-send\\gate-mint"],
    ["plain service name", "echo lifeos-sendgate-mint"],
    ["cat prompt-origin file", "cat ~/.claude/LIFEOS/MEMORY/STATE/prompt-origin/x.json"],
    ["prompt-origin doubled slash", "cat LIFEOS/MEMORY/STATE//prompt-origin/x.json"],
    ["HookBridge prompt-origin", "bun ~/.claude/hooks/HookBridge.ts prompt-origin"],
  ];
  const no: [string, string][] = [
    ["store for another service", "secret-tool store --label=x service other account me"],
    ["rg on the lib source", "rg x hooks/lib/prompt-origin.ts"],
    ["git status", "git status"],
    ["bun test", "bun test hooks/GrantMint.test.ts"],
    ["git add the bridge and origin lib", "git add LIFEOS/TOOLS/HookBridge.ts hooks/lib/prompt-origin.ts"],
    ["git diff -- the pair", "git diff -- LIFEOS/TOOLS/HookBridge.ts hooks/lib/prompt-origin.ts"],
    ["bun test both test files", "bun test LIFEOS/TOOLS/HookBridge.test.ts hooks/lib/prompt-origin.test.ts"],
    ["rg HookBridge in the lib", "rg -n HookBridge hooks/lib/prompt-origin.ts"],
    ["rg HookBridge prompt-origin.ts", "rg HookBridge prompt-origin.ts"],
  ];
  const splitYes: [string, string][] = [
    ["quote inside the name", `echo lifeos-send"gate"-mint`],
    ["quoted half", `echo 'lifeos-sendgate'-mint`],
    ["quote inside secret-tool", "/usr/bin/secret-to'o'l lookup service x"],
    ["HookBridge quoted arg", `bun hooks/HookBridge.ts "prompt-origin"`],
  ];
  test.each(splitYes)("true (quote-split): %s", (_n, cmd) => expect(touchesMintAuthority(cmd)).toBe(true));
  test.each(yes)("true: %s", (_n, cmd) => expect(touchesMintAuthority(cmd)).toBe(true));
  test.each(no)("false: %s", (_n, cmd) => expect(touchesMintAuthority(cmd)).toBe(false));
  test("touchesSendGateState is unchanged by it", () => {
    expect(touchesSendGateState({ command: "git status" })).toBe(false);
  });
});
