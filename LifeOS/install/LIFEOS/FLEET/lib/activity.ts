/**
 * Fleet activity (Fleet ISA F13): what each ship is doing right now, read from the ship itself so it
 * holds whoever started the work (Worker.ts --host, the job loop, skiffs, plain SSH, the local lane).
 *
 * One SSH round trip prints four sections: the core count, every Lima instance, the busiest processes, and GPU use
 * (nvidia-smi on Linux, the IOAccelerator's own utilisation on a Mac, readable without root). GPU use matters because
 * training on a Mac runs on its GPU, so its CPU share alone would read the ship as nearly idle. Parsing turns each process into a kind and a short label. A label never carries the
 * process's arguments, paths or user names (ISC-90): it is the recognised program and verb, the basename of an
 * unrecognised program, and for yolo only its run name, sanitised.
 */
import { invariant } from "../../TOOLS/Invariant";
import { runOn, transportFor } from "./roster";
import { BASE } from "./skiff";

export type WorkKind = "skiff" | "vm" | "training" | "labelling" | "inference" | "agent" | "tool" | "other";
export type Mode = "idle" | "ship" | "skiffs" | "both";

export interface VmView { name: string; status: string; cpus: number | null; skiff: boolean }
/** One process. `work` is true when it sets the ship's mode (ISC-92); `pct` is its share of the whole machine. */
export interface ProcView { kind: WorkKind; label: string; /** The label without a run name: what jobs group by. */ family: string; pct: number; memGb: number; startedAt: string; pid: number; work: boolean; approx?: true; /** Processes folded into this line (a trainer and its data workers). */ count?: number;
  /** A GPU job (Fleet ISC-94): measured where the ship can list GPU processes (nvidia-smi); on a Mac, which cannot without
   *  root, a training, labelling or inference job while the GPU is 20% or more busy, marked gpuInferred. */
  gpu?: true; gpuInferred?: true }
export interface Activity {
  at: string; cores: number | null; mode: Mode; vms: VmView[]; procs: ProcView[];
  /** Shares of the whole machine, 0..100. */
  ship: number; skiff: number; other: number; gpu: number | null;
}

/** The one script the ship runs. Linux reads CPU from top's second frame, because ps there gives a lifetime average. */
export const activityScript = () => `L="$(command -v limactl || echo "$HOME/.local/bin/limactl")"
echo "@cores $(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null)"
echo "@vms"
[ -x "$L" ] && "$L" list --format '{{.Name}} {{.Status}} {{.CPUs}}' 2>/dev/null
# The busiest 25, plus every process of a kind Fleet knows: GPU-bound work can sit low on CPU.
if [ "$(uname)" = Darwin ]; then
  echo "@busy $(ps -A -o %cpu= 2>/dev/null | awk '{s+=$1} END {print s+0}')"
  echo "@ps"
  ps -Ao pid=,pcpu=,rss=,etime=,args= -r 2>/dev/null | awk 'NR<=25 || /yolo|ollama|codex|gemini|torchrun|mlx_lm|llama|vllm|ffmpeg|train\.py|Virtualization\.VirtualMachine/' | head -80 | cut -c1-400
else
  t=$(top -b -n2 -d0.5 -w 512 2>/dev/null)
  echo "@busy $(echo "$t" | awk '/^%Cpu/{c++; if (c==2) for (i=2;i<=NF;i++) if ($i ~ /^id/) print (100-$(i-1)) * '"$(getconf _NPROCESSORS_ONLN)"'}')"
  frame=$(echo "$t" | awk '/^ *PID/{f++; next} f==2 && $1+0>0 {print $1" "$9}')
  pids=$( { echo "$frame" | sort -k2 -nr | head -25 | awk '{print $1}'; pgrep -f 'yolo|ollama|codex|gemini|torchrun|mlx_lm|llama|vllm|ffmpeg|train\.py|qemu-system' | head -60; } | sort -un | paste -sd, -)
  echo "@top"
  echo "$frame" | awk -v want=",$pids," 'index(want, ","$1",")'
  echo "@ps"
  [ -n "$pids" ] && ps -o pid=,pcpu=,rss=,etime=,args= -p "$pids" 2>/dev/null | cut -c1-400
fi
echo "@gpu"
if [ "$(uname)" = Darwin ]; then
  ioreg -r -d 1 -w 0 -c IOAccelerator 2>/dev/null | grep -o '"Device Utilization %"=[0-9]*' | sed 's/.*=//'
else
  command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits 2>/dev/null
  if command -v nvidia-smi >/dev/null 2>&1; then echo "@gpupids"; nvidia-smi --query-compute-apps=pid --format=csv,noheader 2>/dev/null; fi
fi
echo "@end"`;

/** ps etime ([[dd-]hh:]mm:ss) as seconds. */
export function etimeSeconds(s: string): number {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s.trim());
  if (!m) return 0;
  return (Number(m[1] ?? 0) * 86400) + (Number(m[2] ?? 0) * 3600) + Number(m[3]) * 60 + Number(m[4]);
}

const clean = (s: string, max = 32) => s.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max);
const base = (argv0: string) => argv0.split("/").pop() ?? argv0;
/** The program's own name: inside a macOS app bundle the executable (its name may hold spaces), else argv0's basename. */
export function programOf(args: string): string {
  const app = /\.app\/Contents\/(?:MacOS|XPCServices\/[^/]+\/Contents\/MacOS)\/(.+?)(?=\s+-|\s*$)/.exec(args);
  if (app) return app[1]!.split("/").pop()!;
  return base(args.trim().split(/\s+/)[0] ?? "");
}

const AGENTS = new Set(["codex", "claude", "gemini"]);
const RUNTIMES = /^(node|nodejs|bun|deno|tsx)$/;
/** The agent CLI a command line runs, by its program or, under a script runtime, its script's name (ISC-1563). */
export function agentOf(args: string, prog = programOf(args).toLowerCase()): string | null {
  if (AGENTS.has(prog)) return prog;
  if (!RUNTIMES.test(prog)) return null;
  const script = args.trim().split(/\s+/).slice(1).find((t) => !t.startsWith("-"));
  const name = script ? base(script).toLowerCase().replace(/\.(c|m)?(js|ts)$/, "") : "";
  return AGENTS.has(name) ? name : null;
}

/** A process's kind and label from its command line (ISC-90: the label never carries its arguments). */
export function classify(args: string): { kind: WorkKind; label: string; family?: string; vm?: true } {
  const a = args.toLowerCase();
  // A connection carrying work to another machine is not that work: `ssh <ship> yolo train …` runs on that ship.
  const launcher = programOf(args).toLowerCase();
  if (/^(ssh|scp|rsync|mosh|sftp)$/.test(launcher)) return { kind: "other", label: launcher };
  if (a.includes("com.apple.virtualization.virtualmachine") || /(^|\/)qemu-system-/.test(a)) return { kind: "vm", label: "vm", vm: true };
  if (/(^|[\s/])yolo\s+(detect\s+|segment\s+|classify\s+|pose\s+)?train\b/.test(a)) {
    const raw = /\bname=([^\s]+)/.exec(args)?.[1] ?? "";
    const n = clean(raw.split(/[;&|]/)[0]!.split("/").pop() ?? "").replace(/^[.-]+/, "");
    return { kind: "training", label: n ? `yolo train ${n}` : "yolo train", family: "yolo train" };
  }
  if (/(^|[\s/])yolo\s+(detect\s+)?(predict|val)\b/.test(a)) return { kind: "labelling", label: "yolo label" };
  if (/torchrun|accelerate launch|mlx_lm\.lora|(^|[\s/])train\.py\b/.test(a)) return { kind: "training", label: "training" };
  if (/ollama (runner|serve)|ollama_llama_server/.test(a)) return { kind: "inference", label: "ollama" };
  if (/llama-server|llama\.cpp/.test(a)) return { kind: "inference", label: "llama.cpp" };
  if (/(^|[\s/])vllm\b/.test(a)) return { kind: "inference", label: "vllm" };
  if (/mlx_lm\.(server|generate)/.test(a)) return { kind: "inference", label: "mlx" };
  const argv0 = programOf(args);
  const prog = argv0.toLowerCase();
  // An agent is the program itself, or the script a runtime runs (`node …/bin/codex.js exec`), never a word among the
  // arguments: Fleet's own run viewer (`bun ./view.ts show . own Icon Probe codex`) carries the run's title, which
  // read as a live codex run on a machine whose run had finished (ISC-1563).
  const agent = agentOf(args, prog);
  if (agent) return { kind: "agent", label: agent };
  if (prog === "ffmpeg") return { kind: "tool", label: "ffmpeg" };
  if (/^(xz|zstd|gzip|pigz|bzip2)$/.test(prog)) return { kind: "tool", label: prog };
  if (/^(cargo|rustc|swiftc|clang|cc1|cc1plus|make|ninja)$/.test(prog)) return { kind: "tool", label: "build" };
  if (/(^|[\s/])bun\s+test\b/.test(a)) return { kind: "tool", label: "bun test" };
  // An unrecognised program: its basename only. Apps on macOS keep the name inside the bundle.
  return { kind: "other", label: clean(argv0.replace(/\.app$/i, ""), 24) || "process" };
}

/** Never counted: the probe itself and the connection carrying it. */
const NOISE = /^(sshd|sshd-session|ps|top|awk|sort|head|cut|paste|bash|sh|zsh|kernel_task|launchd|limactl)$/i;

export function parseActivity(out: string, o: { self?: boolean; nowMs?: number } = {}): Activity {
  const nowMs = o.nowMs ?? Date.now();
  const sec = new Map<string, string[]>();
  let cur = "";
  let cores: number | null = null;
  /** Every process's CPU summed, in one-core percent; other load is what it leaves after ship and skiff work. */
  let busyPcpu: number | null = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("@cores")) { const n = Number(line.slice(6).trim()); cores = Number.isFinite(n) && n > 0 ? n : null; continue; }
    if (line.startsWith("@busy")) { const n = Number(line.slice(5).trim()); busyPcpu = line.slice(5).trim() && Number.isFinite(n) ? n : null; continue; }
    if (/^@(vms|top|ps|gpu|gpupids|end)$/.test(line.trim())) { cur = line.trim(); sec.set(cur, []); continue; }
    if (cur && line.trim()) sec.get(cur)!.push(line);
  }
  const vms: VmView[] = (sec.get("@vms") ?? []).map((l) => {
    const [name, status, cpus] = l.trim().split(/\s+/);
    return { name: name!, status: status ?? "Unknown", cpus: Number(cpus) || null, skiff: name!.startsWith("skiff-") && name !== BASE };
  });
  const topCpu = new Map<number, number>();
  for (const l of sec.get("@top") ?? []) { const [p, c] = l.trim().split(/\s+/); if (Number(p)) topCpu.set(Number(p), Number(c) || 0); }
  const totalPct = (cores ?? 1) * 100;
  type Raw = { pid: number; pcpu: number; memGb: number; secs: number; args: string };
  const raws: Raw[] = [];
  for (const l of sec.get("@ps") ?? []) {
    const m = /^\s*(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l);
    if (!m) continue;
    const pid = Number(m[1]);
    raws.push({ pid, pcpu: topCpu.has(pid) ? topCpu.get(pid)! : Number(m[2]), memGb: Number(m[3]) / 1024 / 1024, secs: etimeSeconds(m[4]!), args: m[5]! });
  }
  const running = vms.filter((v) => v.status === "Running");
  const runningSkiffs = running.filter((v) => v.skiff);
  const procs: ProcView[] = [];
  let ship = 0, skiff = 0, other = 0;
  const gpuRows = (sec.get("@gpu") ?? []).map((l) => Number(l.trim())).filter((n) => Number.isFinite(n));
  const gpuPct = gpuRows.length ? Math.round(gpuRows.reduce((s, n) => s + n, 0) / gpuRows.length) : null;
  const gpuPids = sec.has("@gpupids") ? new Set((sec.get("@gpupids") ?? []).map((l) => Number(l.trim())).filter((n) => n > 0)) : null;
  const gpuOf = (pid: number, kind: WorkKind): Pick<ProcView, "gpu" | "gpuInferred"> =>
    gpuPids ? (gpuPids.has(pid) ? { gpu: true } : {})
      : (gpuPct ?? 0) >= 20 && (kind === "training" || kind === "labelling" || kind === "inference") ? { gpu: true, gpuInferred: true } : {};
  const share = (pcpu: number) => Math.round((pcpu / totalPct) * 1000) / 10;
  for (const r of raws) {
    if (NOISE.test(programOf(r.args))) continue;
    const c = classify(r.args);
    const startedAt = new Date(nowMs - r.secs * 1000).toISOString();
    if (c.vm) {
      // Which instance this VM is: Linux names its folder in QEMU's command line; macOS vz does not.
      const named = /\.lima\/([^/\s]+)\//.exec(r.args)?.[1];
      const parts: { name: string; frac: number; approx?: true }[] = [];
      if (named) parts.push({ name: named, frac: 1 });
      else if (running.length && (runningSkiffs.length === 0 || runningSkiffs.length === running.length)) {
        // Exact: every running instance is the same kind. Spread the label across them evenly.
        for (const v of running) parts.push({ name: v.name, frac: 1 / running.length });
      } else if (running.length) {
        const cpus = running.reduce((s, v) => s + (v.cpus ?? 1), 0);
        for (const v of running) parts.push({ name: v.name, frac: (v.cpus ?? 1) / cpus, approx: true });
      } else parts.push({ name: "vm", frac: 1 });
      for (const p of parts) {
        const isSkiff = p.name.startsWith("skiff-") && p.name !== BASE;
        const pct = share(r.pcpu * p.frac);
        if (isSkiff) skiff += pct; else ship += pct;
        // A standing VM reads as its instance name, capitalized (`builder` reads `Builder`); the page's kind word and icon say it is a VM (ISC-91).
        const own = clean(p.name, 24);
        const vmLabel = isSkiff ? "skiff" : own && own !== "vm" ? own[0]!.toUpperCase() + own.slice(1) : "VM";
        procs.push({ kind: isSkiff ? "skiff" : "vm", label: vmLabel, family: vmLabel, pct, memGb: Math.round(r.memGb * p.frac * 10) / 10, startedAt, pid: r.pid, work: true, ...(p.approx ? { approx: true as const } : {}) });
      }
      continue;
    }
    const pct = share(r.pcpu);
    const counts = c.kind === "other" ? false : c.kind === "inference" ? r.pcpu >= 5 : c.kind === "agent" ? !o.self : true;
    if (c.kind === "other") { if (r.pcpu < 50) continue; other += pct; }
    else if (counts) ship += pct; else other += pct;
    if (!counts && c.kind !== "other" && r.pcpu < 5) continue;
    procs.push({ kind: c.kind, label: c.label, family: c.family ?? c.label, pct, memGb: Math.round(r.memGb * 10) / 10, startedAt, pid: r.pid, work: counts, ...gpuOf(r.pid, c.kind) });
  }
  // One job is often many processes (a trainer and its data workers): fold same kind and label into one line, keeping the
  // earliest start and its pid, so the job reads once and keeps a stable identity across reads.
  const folded = new Map<string, ProcView>();
  for (const p of procs) {
    if (p.kind === "vm" || p.kind === "skiff") { folded.set(`${p.kind}:${p.label}:${p.pid}`, p); continue; }
    const k = `${p.kind}:${p.label}:${p.work}`, f = folded.get(k);
    if (!f) { folded.set(k, { ...p }); continue; }
    const first = p.startedAt < f.startedAt ? p : f;
    folded.set(k, { ...f, ...(p.gpu && !f.gpu ? { gpu: true as const, ...(p.gpuInferred ? { gpuInferred: true as const } : {}) } : {}), pct: Math.round((f.pct + p.pct) * 10) / 10, memGb: Math.round((f.memGb + p.memGb) * 10) / 10, startedAt: first.startedAt, pid: first.pid, count: (f.count ?? 1) + 1 });
  }
  procs.length = 0; procs.push(...folded.values());
  const shipWork = procs.some((p) => p.work && p.kind !== "skiff");
  const skiffWork = runningSkiffs.length > 0;
  const mode: Mode = shipWork && skiffWork ? "both" : skiffWork ? "skiffs" : shipWork ? "ship" : "idle";
  const r1 = (n: number) => Math.min(100, Math.round(n * 10) / 10);
  // Measured total, when the ship gave one: other load is the busy share no ship or skiff work explains, so small
  // processes count and idle is what is really idle.
  if (busyPcpu != null) other = Math.max(0, Math.min(100, (busyPcpu / totalPct) * 100) - ship - skiff);
  const act: Activity = { at: new Date(nowMs).toISOString(), cores, mode, vms, procs: procs.sort((a, b) => b.pct - a.pct), ship: r1(ship), skiff: r1(skiff), other: r1(other), gpu: gpuPct };
  invariant(act.ship >= 0 && act.skiff >= 0 && act.other >= 0, "activity shares cannot be negative");
  return act;
}

type Machine = { name: string; ssh: string; self?: true };
export async function activityRead(m: Machine, timeoutMs = 20_000): Promise<{ ok: true; activity: Activity } | { ok: false; error: string }> {
  const r = await runOn(transportFor(m), m, `bash -c '${activityScript().replace(/'/g, `'\\''`)}'`, timeoutMs);
  if (!r.out.includes("@end")) return { ok: false, error: (r.err.trim().split("\n").pop() || `exit ${r.code}`).slice(0, 160) };
  return { ok: true, activity: parseActivity(r.out, { self: !!m.self }) };
}
