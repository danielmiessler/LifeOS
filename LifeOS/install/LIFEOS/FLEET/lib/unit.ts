import { FLEET_PATH } from "./probe";
import { checkedCaps, type RunCaps } from "./run-caps";
import { sshTransport } from "./roster";
import { shQuote } from "./skiff";
import type { Transport } from "./types";
import { remoteDir, RUN_ID } from "./worktree";
import type { WorkerHost } from "./placement";

// Read exactly one grant from SSH stdin. Rename only a complete private file, even on a dropped connection.
export function installBrokerGrant(port?: number) {
  if (port !== undefined && (!Number.isInteger(port) || port < 1024 || port > 65535)) throw new Error("invalid Fleet forward port");
  return [
    "umask 077",
    "mkdir -p broker || exit 42",
    "tmp=$(mktemp broker/.grant.XXXXXXXX) || exit 42",
    'dd bs=1 count=64 > "$tmp" 2>/dev/null && grep -Eq "^[0-9a-f]{64}$" "$tmp" &&',
    ...(port === undefined ? [] : [`printf '\\n%s' ${port} >> "$tmp" &&`]),
    'mv -f "$tmp" broker/grant || { rm -f "$tmp"; exit 42; }',
  ].join("\n");
}

/**
 * An ssh transport that also forwards the box's loopback `boxPort` to this machine's `macPort` for the key broker.
 * ClearAllForwardings=yes would drop the -R, so it is flipped; ExitOnForwardFailure makes a taken box port fail the run
 * rather than leave Claude talking to whatever holds that port. Pure over the base transport.
 */
export function forwardTransport(boxPort: number, macPort: number, base: Transport = sshTransport): Transport {
  return (m, command) => {
    const t = base(m, command), argv = t.argv.map((a) => (a === "ClearAllForwardings=yes" ? "ClearAllForwardings=no" : a));
    // A shared SSH master could retain the port beyond the lifetime of this coordinator.
    argv.splice(1, 0, "-T", "-o", "ControlPath=none", "-o", "ExitOnForwardFailure=yes", "-R", `127.0.0.1:${boxPort}:127.0.0.1:${macPort}`);
    return { ...t, argv };
  };
}

function service(id: string) {
  if (typeof id !== "string" || !RUN_ID.test(id)) throw new Error("invalid Fleet run id");
  return `fleet-run-${id}.service`;
}

const show = (unit: string) => `systemctl --user show ${unit} -p Result -p ExecMainStatus -p ExecMainCode`;

export const stopUnitCommand = (id: string) => `systemctl --user stop ${service(id)}`;

export function unitStateCommand(id: string): string {
  const unit = service(id);
  return [
    `d=${remoteDir(id)}`,
    `state=$(${show(unit)} -p ActiveState -p LoadState 2>/dev/null)`,
    'case "$state" in',
    '  *ActiveState=inactive*|*ActiveState=failed*) ;;',
    '  *ActiveState=*) echo running; exit 0 ;;',
    '  *) exit 1 ;;',
    'esac',
    'if [ -d "$d" ]; then',
    '  cd "$d" || exit 1',
    '  if [ -f unit.result ] || [ -f exit ] || [ -f out.jsonl ]; then echo finished; else echo staging; fi',
    'else',
    '  case "$state" in *LoadState=not-found*) echo gone ;; *) exit 1 ;; esac',
    'fi',
  ].join("\n");
}

export function unitRuntimeSeconds(agentMs: number | undefined, budgetMs: number) {
  if (!agentMs || !Number.isSafeInteger(agentMs) || agentMs < 1 || !Number.isSafeInteger(budgetMs) || budgetMs < 0
    || !Number.isSafeInteger(agentMs + budgetMs + 300_000)) throw new Error("invalid Fleet run deadline");
  return Math.ceil((agentMs + budgetMs) / 1000) + 300;
}

export function unitArgv<T extends { agentMs?: number }>(id: string, spec: T, budgetMs: number, caps: RunCaps): string[] {
  const unit = service(id);
  const { memoryMax, cpuQuota } = checkedCaps(caps);
  const seconds = unitRuntimeSeconds(spec.agentMs, budgetMs);
  // --collect can unload the unit before the next poll, including while the coordinator is away.
  const saveResult = `${show(unit)} > unit.tmp; printenv SERVICE_RESULT >> unit.tmp; mv unit.tmp unit.result`;
  // Keep both systemd expansion and the shell away from the JSON, especially check names and the broker grant.
  const play = [
    "umask 077",
    ": >out.jsonl || exit 1",
    "if bun --no-env-file run-caps.ts 2>err.log; then",
    '  bun --no-env-file play.ts "$(pwd)" >>out.jsonl 2>>err.log',
    '  echo $? >exit.tmp',
    "else",
    "  cp err.log unit-fault && echo 1 >exit.tmp",
    "fi && mv exit.tmp exit",
  ].join("\n");
  return ["systemd-run", "--user", "--collect", "--quiet", "--same-dir", "--setenv=PATH", `--unit=${unit}`,
    `--property=RuntimeMaxSec=${seconds}`, "--property=KillMode=control-group", "--property=KillSignal=SIGKILL",
    "--property=OOMPolicy=kill", `--property=MemoryMax=${memoryMax}`, "--property=MemorySwapMax=0",
    `--property=CPUQuota=${cpuQuota}`, `--property=ExecStopPost=/bin/sh -c '${saveResult}'`, "/bin/sh", "-c", play];
}

export type UnitExit = { code: number; fault?: string };

export function unitExit(exit: string, properties: string): UnitExit {
  const fields = Object.fromEntries(properties.split("\n").map(line => line.split("=")));
  const reasons = [fields.Result, ...properties.split("\n").filter(line => /^[a-z-]+$/.test(line))];
  const failure = reasons.find(reason => reason && reason !== "success");
  const refusal = /^FleetFault=(.+)$/m.exec(properties);
  // A fault the supervisor recorded before choosing to exit non-zero (login-expired) shows as Result=exit-code; the recorded fault decides handback.
  if (refusal && failure === "exit-code") return { code: 1, fault: refusal[1] };
  if (!failure) {
    if (refusal) return { code: 1, fault: refusal[1] };
    if (/^SIG[A-Z0-9]+$/.test(fields.RunnerSignal ?? "")) return { code: 1, fault: `Fleet runner killed by ${fields.RunnerSignal}` };
    if (/^\d{1,3}$/.test(exit.trim()) && Number(exit) <= 255) {
      const code = Number(exit);
      // A signal to play itself can leave only the shell's 128 + signal status.
      if (code > 128 && code < 193) return { code, fault: `Fleet supervisor ended by signal ${code - 128}` };
      return { code };
    }
  }
  const reason = failure || fields.Result;
  return { code: 1, fault: `Fleet unit ${failure ? "failed" : "ended without exit"}: ${reason || "unit unavailable"} (ExecMainStatus=${fields.ExecMainStatus ?? "?"}, ExecMainCode=${fields.ExecMainCode ?? "?"})` };
}

export function followCommand(id: string, offset: number, launch?: string[], brokered = false, port?: number, poll = false): string {
  const unit = service(id);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("invalid Fleet byte offset");
  // Sample state before the final size. Once inactive, no writer in the cgroup can extend this snapshot.
  return [
    `cd ${remoteDir(id)} || exit 44`,
    ...(brokered ? [
      installBrokerGrant(port),
      // An orphaned ssh can hold -R indefinitely on a quiet unit. EOF stops only this follower.
      'exec 3<&0',
      '( IFS= read -r unused <&3; kill -TERM "$$" 2>/dev/null ) &',
      'watcher=$!',
      'trap \'kill "$watcher" 2>/dev/null || :\' EXIT',
      'exec 3<&- </dev/null',
    ] : []),
    ...(launch ? [
      `export PATH=${FLEET_PATH}`,
      'loginctl show-user "$(id -un)" -p Linger | grep -qx "Linger=yes" || { echo "Fleet login needs lingering enabled" >&2; exit 42; }',
      `if [ ! -e out.jsonl ] && [ ! -e exit ] && [ ! -e unit.result ]; then ${launch.map(shQuote).join(" ")} || exit 42; fi`,
    ] : []),
    `pos=${offset}`,
    'while :; do',
    `  state=$(${show(unit)} -p ActiveState -p LoadState 2>/dev/null)`,
    '  case "$state" in',
    '    *ActiveState=inactive*|*ActiveState=failed*|*LoadState=not-found*) done_run=1;;',
    '    *ActiveState=*) done_run=0;;',
    `    *) units=$(systemctl --user list-units --all --no-legend ${unit}) || exit 1; [ -z "$units" ] || exit 1; state=LoadState=not-found; done_run=1;;`,
    '  esac',
    '  n=0; if [ -f out.jsonl ]; then n=$(wc -c < out.jsonl) || exit 1; n=$((n + 0)); fi',
    '  if [ "$n" -gt "$pos" ]; then',
    '    tail -c "+$((pos+1))" out.jsonl | head -c "$((n-pos))" || exit 1',
    '    pos=$n',
    '  fi',
    '  [ "$done_run" = 0 ] || break',
    poll ? '  exit 45' : '  sleep 1',
    'done',
    'case "$state" in *LoadState=not-found*) if [ ! -e exit ] && [ ! -e out.jsonl ] && [ ! -e unit.result ]; then echo "Fleet unit never launched" >&2; exit 43; fi;; esac',
    'if [ -f err.log ]; then tail -c 8000 err.log >&2; fi',
    'printf "\\nFLEET_END %s %s\\n" "$n" "$(cat exit 2>/dev/null)" >&2',
    'if [ -f unit.result ]; then cat unit.result >&2 || exit 1; else echo "$state" >&2; fi',
    'if [ -f agent-signal ] && [ ! -e agent-timeout ]; then sig=$(cat agent-signal) || exit 1; echo "RunnerSignal=$sig" >&2; fi',
    'if [ -f unit-fault ]; then echo "FleetFault=$(cat unit-fault)" >&2; fi',
  ].join("\n");
}

type End = UnitExit & { stderrTail: string; neverLaunched?: boolean };
type Attempt = (offset: number, data: (chunk: Uint8Array) => void) => Promise<End | "running" | null>;

export async function followBytes(start: number, attempt: Attempt, append: (lines: Buffer, synthetic?: boolean) => void,
  sleep: (ms: number) => Promise<void> = Bun.sleep, now = Date.now): Promise<End & { endBytes: number }> {
  let offset = start, delay = 1000, deadline = 0;
  for (;;) {
    if (deadline && now() >= deadline) throw new Error("Fleet SSH disconnected for ten minutes");
    const partial: Buffer[] = [];
    const result = await attempt(offset, chunk => {
      const bytes = Buffer.from(chunk);
      const end = bytes.lastIndexOf(10) + 1;
      if (end) {
        const lines = bytes.subarray(0, end);
        const complete = partial.length ? Buffer.concat([...partial, lines]) : lines;
        append(complete);
        offset += complete.length;
        partial.length = 0;
        deadline = 0;
        delay = 1000;
      }
      if (end < bytes.length) partial.push(bytes.subarray(end));
    });
    if (result === "running") {
      deadline = 0;
      delay = 1000;
      await sleep(2000);
      continue;
    }
    if (result) {
      const endBytes = offset + partial.reduce((n, chunk) => n + chunk.length, 0);
      if (partial.length) append(Buffer.concat([...partial, Buffer.from("\n")]), true);
      return { ...result, endBytes };
    }
    // An incomplete line, including a split UTF-8 code point, is fetched again from its first byte.
    deadline ||= now() + 600_000;
    await sleep(Math.min(Math.max(0, deadline - now()), delay));
    delay = Math.min(30_000, delay * 2);
  }
}

export type BrokerForward = { nextPort: () => number; macPort: number };

export async function followUnit(host: WorkerHost, id: string, start: number, append: (lines: Buffer, synthetic?: boolean) => void,
  startCommand?: string[] | { poll: string[] }, transport: Transport = sshTransport, grant?: string, forward?: BrokerForward) {
  const poll = !!startCommand && !Array.isArray(startCommand);
  let launch = poll ? startCommand.poll : startCommand;
  return followBytes(start, async (offset, data) => {
    // A half-open predecessor can retain its listener even after this Mac has
    // given up on SSH. Each retry binds a different port before publishing it.
    const port = forward?.nextPort();
    const connect = forward && port ? forwardTransport(port, forward.macPort, transport) : transport;
    const { argv, env } = connect(host, followCommand(id, offset, launch, !!grant, port, poll));
    const ssh = Bun.spawn(argv, { stdin: grant ? "pipe" : "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
    const stderr = new Response(ssh.stderr).text();
    let received = offset;
    try {
      if (grant && ssh.stdin) {
        try {
          ssh.stdin.write(grant);
          await ssh.stdin.flush();
        } catch (error) {
          // SSH may have exited on a bind failure before it read stdin.
          if ((error as NodeJS.ErrnoException).code !== "EPIPE") throw error;
        }
      }
      for await (const chunk of ssh.stdout) { data(chunk); received += chunk.length; }
      const [code, err] = await Promise.all([ssh.exited, stderr]);
      // ExitOnForwardFailure rejects the bind before SSH can submit a command.
      // A lost acknowledgement in any other case must never start a second unit.
      if (port && code === 255 && received === offset && err.trim() === `Error: remote port forwarding failed for listen port ${port}`) return null;
      launch = undefined;
      if (poll && code === 45) return "running";
      if (poll && code === 42) return { code: 1, neverLaunched: true, fault: "Fleet launch refused", stderrTail: err.trim().slice(-500) };
      if (code === 43) return { code: 1, neverLaunched: true, fault: "Fleet unit never launched", stderrTail: "" };
      if (code === 42 || code === 44) throw new Error(`Fleet launch or run folder unavailable: ${err.trim().slice(-500)}`);
      const marker = err.lastIndexOf("\nFLEET_END ");
      const match = /^\nFLEET_END (\d+) ([^\n]*)\n([\s\S]*)$/.exec(err.slice(marker));
      if (code !== 0 || !match) return null;
      if (received !== Number(match[1])) throw new Error("Fleet event byte count mismatch");
      const stderrTail = err.slice(0, marker).slice(-2000);
      return { ...unitExit(match[2]!, match[3]!), stderrTail };
    } finally { if (ssh.exitCode === null) ssh.kill(); }
  }, append);
}
