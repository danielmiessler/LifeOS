/**
 * What a head runs for one unit (Fleet ISA ISC-11, ISC-14, ISC-16). Copied into the unit's directory with the bundle and run
 * by the head's own bun; it imports nothing but node builtins.
 *
 *   bun play.ts <unitDir> <treeDir>
 *
 * The unit's directory holds `unit.json` ({ unit, entry }), `key/` (the answer key) and `bundle/`. The bundle's
 * `playUnit` plays the unit inside the job's own sandbox; this file prints one `FLEET {json}` line with its record,
 * its fault, or its error. stdin is the lifeline: the coordinator holds it open, so when the SSH connection closes,
 * stdin ends, and the unit's files go and its processes die.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const [unitDir, treeDir] = process.argv.slice(2);
let result: unknown;
const say = (o: unknown) => { result = o; };
const remove = () => { try { rmSync(unitDir!, { recursive: true, force: true }); } catch { /* the run's clean sweeps it */ } };
let settled = false;

process.stdin.on("end", () => {
  if (settled) return;
  remove();
  // sshd starts each command as its own session and caffeinate execs bun in place, so bun leads the group holding the
  // unit's every process. Only a group this process leads is killed (signal 0 probes it), never a caller's.
  let leader = false;
  try { process.kill(-process.pid, 0); leader = true; } catch { /* not a group leader (tests) */ }
  if (leader) { try { process.kill(-process.pid, "SIGKILL"); } catch { /* gone */ } }
  process.exit(137);
});
process.stdin.resume();

/** The head's own Claude token: refused unless only the head user can read it. */
function loadToken(): void {
  const f = join(homedir(), ".config", "fleet", "claude-oauth-token");
  if (!existsSync(f)) return;
  const st = statSync(f);
  if ((st.mode & 0o077) !== 0) throw { fleetFault: { kind: "login", detail: `${f} is readable by others; chmod 600 it` } };
  const token = readFileSync(f, "utf8").trim();
  if (!/^sk-ant-oat01-[A-Za-z0-9_-]{20,}$/.test(token)) throw { fleetFault: { kind: "login", detail: `${f} does not hold a Claude OAuth token` } };
  process.env.CLAUDE_CODE_OAUTH_TOKEN = token;
}

try {
  const req = JSON.parse(readFileSync(join(unitDir!, "unit.json"), "utf8")) as { unit: { id: string }; entry: string };
  try {
    loadToken();
    const scratch = join(unitDir!, "scratch"), slotDir = join(homedir(), "fleet", "slots");
    mkdirSync(scratch, { mode: 0o700 });
    mkdirSync(slotDir, { recursive: true, mode: 0o700 });
    const mod = await import(join(unitDir!, "bundle", req.entry));
    const playUnit = mod.playUnit ?? mod.default?.playUnit;
    if (typeof playUnit !== "function") throw { fleetFault: { kind: "unpack", detail: "the bundle exports no playUnit" } };
    const r = await playUnit({
      unit: req.unit, treeDir: realpathSync(treeDir!), answerKeyDir: realpathSync(join(unitDir!, "key")),
      scratch: realpathSync(scratch), slotDir, heartbeat() {},
    });
    say({ unit: req.unit.id, record: r?.record, executedModel: r?.executedModel });
  } catch (e) {
    const f = (e as { fleetFault?: unknown })?.fleetFault;
    say(f ? { unit: req.unit.id, fault: f } : { unit: req.unit.id, error: String((e as Error)?.stack ?? e).slice(0, 2000) });
  }
} catch (e) {
  say({ fault: { kind: "unpack", detail: String(e).slice(0, 500) } });
} finally {
  settled = true;
  remove();
}
// The result can be megabytes; it must be fully on the pipe before the process exits.
await Bun.write(Bun.stdout, "FLEET " + JSON.stringify(result) + "\n");
process.exit(0);
