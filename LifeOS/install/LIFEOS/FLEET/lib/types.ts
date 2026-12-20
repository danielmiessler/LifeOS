/**
 * Fleet's shapes (ISA LIFEOS/FLEET/ISA.md, not in the public release). A machine is one roster row, written only by enrollment (ISC-2); what it
 * can do is derived from what a check measured (ISC-6), never typed. The job contract (Adapter and friends) is the
 * one Hydra had, moved here unchanged apart from its names (ISC-10).
 */

// ── the roster (USER/CONFIG/fleet.json) ──────────────────────────────────────────────────────────────────────────────
/** One enrolled machine. Host, address and user live only in the principal's SSH config (ISC-3). */
export interface Machine extends AdmissionLimits {
  name: string;          // short lowercase label shown everywhere
  ssh: string;           // an alias from the principal's own ~/.ssh/config
  os: "macos" | "linux";
  owned: true;           // the principal's own hardware only
  enrolled: string;      // ISO time enrollment passed
  /** The coordinator itself: reached with local commands, never SSH, and given jobs only while the principal is away (ISC-52, ISC-53). */
  self?: true;
  /** How `auto` placement treats this machine (ISC-263); absent means normal. Written only by `fleet prefer`. */
  prefer?: Preference;
  checkWorkers?: number;
  checkBudget?: number;
  runCaps?: import("./run-caps").RunCaps;
  runSize?: import("./run-caps").RunSize;
}
/** prefer: placed first while it has room · less: only when no other machine has room · manual: never by `auto`. */
export type Preference = "prefer" | "less" | "manual";
/** Optional fleet defaults or per-machine overrides for starting new work. */
export interface AdmissionLimits {
  maxLoad?: number;
  maxMemoryPct?: number;
  maxLoadAgeSec?: number;
}
export interface Roster extends AdmissionLimits {
  machines: Machine[];
  runSize?: import("./run-caps").RunSize;
  /** Bring older boxes up to the manifest before placement. Defaults to true. */
  autoCatchUp?: boolean;
  transcriptDir?: string;
  exclude?: string[];
  /** Short names for model tags (`qwen` → the Ollama tag), moved here from the local lane's old config. */
  aliases?: Record<string, string>;
}

// ── what a check measures ────────────────────────────────────────────────────────────────────────────────────────────
export interface ModelServer {
  up: boolean;
  installed: string[];
  loaded: string[];
  /** Whether the server generated a real answer on the last deep check; null when never asked (ISC-6). */
  answers: boolean | null;
  answeredAt: string | null;
  error?: string;
}

export interface Facts {
  os: "macos" | "linux" | "unknown";
  osVersion?: string;
  arch?: string;
  /** The machine's own model name ("Mac mini", the DMI product name on Linux); absent when it does not say. */
  model?: string;
  /** Apple chip name ("Apple M1", "Apple M4 Max") or the CPU model on Linux. */
  chip?: string;
  /** Apple Silicon generation (1 for M1), null on anything else. */
  appleGen: number | null;
  /** NVIDIA GB10 (DGX Spark) seen. */
  spark: boolean;
  cores: number | null;
  ramGb: number | null;
  /** NVIDIA cards summed; on Apple Silicon and GB10 the unified memory, marked `unified`: the GPU has no memory of its
   *  own and `gb` is the machine's RAM (ISC-96). Readers take the split from the mark, never from comparing sizes. */
  gpu: { model: string; gb: number; unified?: true } | null;
  user?: string;
  uid?: number;
  tools: { bun?: string; claude?: string; codex?: string; agy?: string; rg?: string; bwrap?: string; sandboxExec?: boolean; lima?: string };
  /** Whether Fleet Skiff can launch VMs here (ISC-81): Lima, plus QEMU and /dev/kvm on Linux. */
  skiff?: { ready: boolean; reason?: string };
  logins: { claude: boolean; codex: boolean };
  /** Lanes whose subscription accounts the Mac holds (lib/credentials.ts), recorded by the check: a run on this box
   *  carries its credential in its spec, so a box with no sign-in of its own is fine for that lane. */
  macHeld?: { claude: boolean; codex: boolean };
  /** Whether the job sandbox can confine a run here, and why not. */
  sandbox: { confines: boolean; reason?: string };
  /** Whether codex's own sandbox confines a command here, and why not; absent without codex (ISA F11). */
  codexSandbox?: { confines: boolean; reason?: string };
  /** bubblewrap ran a command here (Linux), so a Claude worker run can be sandboxed (ISC-127). */
  bwrapOk?: boolean;
  modelServer: ModelServer;
  leftoverBytes: number;
  /** Private LifeOS or PAI installs found in this home, as `~/` paths; absent when there are none (ISC-113). Only the
   *  coordinator should carry one. */
  privateTree?: string[];
  /** What the machine is carrying right now (ISC-48); absent when the probe could not read it. */
  load?: Load;
  /** Last bundle fetch, in Unix seconds by standing repo key. */
  cloneSync?: Record<string, number>;
  toolCacheBytes?: Record<string, number>;
  /** Whether work is stalling here (ISC-248): macOS's memory-pressure level (1 normal, 2 warn, 4 critical), or Linux's
   *  pressure-stall shares over the last minute, each the percent of time some task waited. Absent when unreadable. */
  pressure?: { memLevel?: number; memSome60?: number; cpuSome60?: number; ioSome60?: number };
  /** The desk machine only: the shared machine reading's state (Vigil ISA F33; Fleet ISC-1133). Its presence means the load average decides no trouble. */
  selfPressure?: { state: "room" | "busy" | "over" | "unknown"; why: "cpu" | "memory" | null; cpuAvg60?: number };
  /** Free space on the filesystem holding the login's home, where Fleet keeps its job root (ISC-248). */
  diskFreeGb?: number;
  /** Seconds since the last keyboard or mouse input on a Mac; null when it could not be read (ISC-53). */
  idleS?: number | null;
  /** The official install's sh checks and the record Fleet's installer left (ISA F18, lib/manifest.ts); absent on a
   *  reading from before the manifest. */
  install?: InstallReadings;
}

// ── the official Fleet install (ISA F18, lib/manifest.ts) ────────────────────────────────────────────────────────────
/** What the probe read for the manifest: each sh check's reading, and the record the installer left. */
export interface InstallReadings {
  readings: Record<string, string>;
  record: InstallRecord | null;
  /** True when an interactive login zsh answered (ISC-230); then `shell` holds what it resolves for each shell tool. */
  shellRead?: boolean;
  shell?: Record<string, { path: string; version: string }>;
}
/** Placement compares this version with the manifest. The installer checks the live pieces. */
export interface InstallRecord { version: string; at: string }

export type PieceStatus = "ok" | "missing" | "behind" | "signed-out";
export interface PieceState {
  id: string; name: string; tier: "auto" | "prereq" | "role"; status: PieceStatus; have: string | null; want: string;
  /** The step a person takes, for a piece Fleet does not install itself (a sign-in, a builtin, a manual piece). */
  step?: string;
  /** Why the piece reads short when that is not plain absence, such as another PATH entry winning in the shell. */
  why?: string;
}
export interface InstallStatus {
  current: string;
  /** The last full bring-up, from the machine's record; null when Fleet never brought it all the way up. */
  recorded: InstallRecord | null;
  /** An applicable auto piece is missing or off its pin (ISC-231): the status line draws the machine amber. */
  behind: boolean;
  /** Every auto piece is current and only named prereq steps remain: the machine stays green. */
  blocked: boolean;
  pieces: PieceState[];
}

/** Admission uses the five-minute average. cpuPct still describes load1 relative to the core count. */
export interface Load { load1: number; load5: number; cpuPct: number; memUsedGb: number; memPct: number;
  /** A light probe has its own timestamp. Full checks use MachineState.at. */
  at?: string;
  /** Memory in use on the cards themselves, where they have their own and nvidia-smi reports it (ISC-96). */
  gpuMemUsedGb?: number }

/** A machine in trouble (ISC-248): work there is stalling or about to fail, which is different from busy. */
export interface Trouble { kind: "memory" | "disk" | "overloaded"; detail: string }

export type Capability = "inference" | "jobs" | "sandbox";
export interface Capabilities {
  inference: boolean;
  jobs: boolean;
  /** Whether the job sandbox confines a run here. Only a job whose units ask for it (`needs: ["sandbox"]`) requires it;
   *  any other job runs on every jobs-capable machine (Fleet ISA ISC-46). */
  sandbox: boolean;
  slots: number;
  /** Why a capability is off, for the status line and `fleet list` (ISC-7). */
  why: Partial<Record<Capability, string>>;
}

/** One machine's last check. */
export interface MachineState {
  name: string;
  /** Copied from the roster so capabilities re-derive the same way wherever the state is read (ISC-53). */
  self?: true;
  at: string;
  reachable: boolean;
  error?: string;
  facts: Facts | null;
  capabilities: Capabilities;
  /** This machine's install against the manifest (ISC-231); absent on the coordinator and on a reading without one. */
  install?: InstallStatus;
  /** Uncovered CI setup and workflow inspection failures at the synced commits. */
  workflowDrift?: string[];
  /** Present while the machine is in trouble (ISC-248): it takes no new work until a check reads it clear (ISC-249). */
  trouble?: Trouble;
}
export interface FleetState { at: string; machines: MachineState[] }

// ── the job contract (moved from Hydra, ISC-10) ──────────────────────────────────────────────────────────────────────
/** A machine as the job loop sees it: jobs-capable, with its slot count. */
export interface HeadSpec { name: string; ssh: string; os: "macos" | "linux"; owned: true; slots: number }
export interface HeadsConfig { heads: HeadSpec[] }

/** What the job loop needs to know about a head at run start (ISC-16). */
export interface HeadStatus {
  name: string;
  reachable: boolean;
  osVersion?: string;
  tools: { bun?: string; claude?: string; codex?: string; rg?: string };
  logins: { claude: boolean; codex: boolean };
  /** The job sandbox confines a run here (Fleet ISA ISC-46). */
  sandbox?: boolean;
  leftoverBytes?: number;
  error?: string;
}

export interface Unit {
  id: string;
  /** CLIs and logins the unit needs on a head ("claude", "codex", "rg"); a head lacking one never gets it (ISC-16). */
  needs: string[];
  pin?: string;
  /** Units sharing one tree; Fleet prefers a head that already holds the group's tree. */
  group?: string;
}

export interface FileBytes { path: string; bytes: Uint8Array }
export interface Payload { unit: string; tree: FileBytes[]; answerKey: FileBytes[]; meta: Record<string, unknown> }
export interface Bundle { hash: string; entry: string; files: FileBytes[]; toolchain: Record<string, string | undefined> & { bundleCommit: string } }

/** A head-side fault, never the unit's own result (ISC-13). The bundle throws `{ fleetFault }` to report one. */
export interface InfraFault { kind: string; detail: string }

export interface Adapter {
  name: string;
  units(): Promise<Unit[]>;
  /** Throwing an error carrying `fleetLocalOnly` keeps the unit on the coordinator: no bytes leave. */
  payload(unit: Unit): Promise<Payload>;
  bundle(): Promise<Bundle>;
  playLocal(unit: Unit): Promise<unknown>;
  unitFailure?(unit: Unit, record: unknown): string | null;
  record(unit: Unit, record: unknown, meta: { head: string; bundle: string; toolchain: Record<string, string | undefined> & { bundleCommit: string } }): void;
  close?(): Promise<void>;
}

/** How Fleet reaches a machine: the argv that runs `command` (a shell string) on it. Tests use local `sh` (ISC-26). */
export type Transport = (m: { name: string; ssh: string }, command: string) => { argv: string[]; env?: Record<string, string> };
