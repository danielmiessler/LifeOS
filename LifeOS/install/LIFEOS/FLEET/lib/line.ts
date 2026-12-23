/**
 * One machine as `fleet list` and `fleet check` print it: hardware, load, what it serves, its harness CLIs, and any
 * private install found on it (Fleet ISA ISC-114), and its official install against the manifest (ISC-231). Pure.
 */
import { TOOL_CACHE_BYTES } from "./retention";
import type { InstallStatus, MachineState } from "./types";

export function machineLine(m: MachineState): string {
  const f = m.facts, c = m.capabilities;
  if (!m.reachable || !f) return `${m.name.padEnd(8)} down      ${m.error ?? ""}`;
  // Trouble leads (ISC-248): the machine takes no new work while it lasts.
  const trouble = m.trouble ? `${"".padEnd(18)}IN TROUBLE: ${m.trouble.detail}; takes no new work until a check reads it clear\n` : "";
  const hw = [f.chip, f.cores != null ? `${f.cores} cores` : null, f.ramGb != null ? `${f.ramGb} GB RAM` : null, f.gpu ? (f.gpu.unified ? "GPU shares the RAM" : `${f.gpu.gb} GB GPU memory`) : null].filter(Boolean).join(" · ");
  const inf = c.inference ? `inference (${f.modelServer.loaded[0] ?? `${f.modelServer.installed.length} models`})` : `no inference: ${c.why.inference}`;
  const jobs = c.jobs ? `jobs ×${c.slots}` : `no jobs: ${c.why.jobs}`;
  const skiff = f.skiff?.ready ? `skiff (Lima ${f.tools.lima})` : `no skiff: ${f.skiff?.reason ?? "not probed yet"}${f.tools.lima ? ` (Lima ${f.tools.lima})` : ""}`;
  const ld = f.load ? `${"".padEnd(18)}load ${f.load.load1} (${f.load.cpuPct}% of ${f.cores} cores) · memory ${f.load.memUsedGb} GB (${f.load.memPct}%)${f.load.gpuMemUsedGb != null ? ` · GPU memory ${f.load.gpuMemUsedGb} GB` : ""}\n` : "";
  // A lane whose accounts the Mac holds needs no sign-in on the box: its runs carry one (lib/credentials.ts).
  const signin = (lane: "claude" | "codex") => (f.logins[lane] ? "" : f.macHeld?.[lane] ? " (accounts held on the Mac)" : " (signed out)");
  const h = (name: string, v: string | undefined, note = "") => (v ? `${name} ${v}${note}` : null);
  const harness = [h("claude", f.tools.claude, signin("claude")), h("codex", f.tools.codex, signin("codex")), h("agy", f.tools.agy)].filter(Boolean).join(" · ");
  // A private install on any machine but the coordinator breaks the anti-criterion "No credential, .env value or USER data on any Fleet machine" (ISC-114).
  const priv = !m.self && f.privateTree?.length ? `\n${"".padEnd(18)}private install found: ${f.privateTree.join(", ")}` : "";
  const caches = Object.entries(f.toolCacheBytes ?? {});
  const total = caches.reduce((sum, [, bytes]) => sum + bytes, 0);
  // The official install against the manifest (ISC-231); the coordinator is its source and carries none.
  const inst = (m.install ? `\n${"".padEnd(18)}${installLine(m.install)}` : "") +
    (total > TOOL_CACHE_BYTES ? `\n${"".padEnd(18)}tool caches over the ${TOOL_CACHE_BYTES / 1024 ** 3} GiB ceiling by ${((total - TOOL_CACHE_BYTES) / 1024).toLocaleString()} KiB` : "") +
    caches.map(([key, bytes]) => `\n${"".padEnd(18)}check cache ${key} · ${(bytes / 1024).toLocaleString()} KiB`).join("") +
    (m.workflowDrift ?? []).map(w => `\n${"".padEnd(18)}CI drift: ${w}`).join("");
  return `${m.name.padEnd(8)} up        ${hw}${m.self ? " · this machine" : ""}\n${trouble}${ld}${"".padEnd(18)}${inf}\n${"".padEnd(18)}${jobs}\n${"".padEnd(18)}${skiff}\n${"".padEnd(18)}${harness ? `harness: ${harness}` : "no harness CLI"}${priv}${inst}`;
}

/** A machine's install against the manifest in one line, as fleet check and fleet list print it (ISC-231): behind on an
 *  auto piece, blocked on named prereq steps, or current; then every short piece, with the step a prereq needs. */
export function installLine(s: InstallStatus): string {
  const short = s.pieces.filter((p) => p.status !== "ok" && p.tier !== "role");
  const word = (p: InstallStatus["pieces"][number]) => (p.status === "missing" ? `${p.id} missing` : p.status === "signed-out" ? `${p.id} signed out` : `${p.id} ${shortV(p.have)} (wants ${shortV(p.want)})`) + (p.why ? ` [${p.why}]` : "");
  const auto = short.filter((p) => p.tier === "auto").map(word);
  const prereq = short.filter((p) => p.tier === "prereq").map((p) => `${word(p)}${p.step ? `: ${p.step}` : ""}`);
  const roles = s.pieces.filter((p) => p.tier === "role" && p.status !== "ok").map((p) => `${p.id} not ${p.id === "inference" ? "serving" : "present"}`);
  const last = s.recorded ? `last brought up to ${s.recorded.version} ${s.recorded.at.slice(0, 10)}` : "never fully brought up by Fleet";
  const head = s.behind ? `install behind ${s.current} (${last})` : s.blocked ? `install ${s.current} blocked on named steps (${last})` : `install ${s.current} current (${last})`;
  const parts = [auto.length ? `auto: ${auto.join(", ")}` : "", prereq.length ? `needs a person: ${prereq.join("; ")}` : "", roles.length ? `role: ${roles.join(", ")}` : ""].filter(Boolean);
  const present = s.pieces.filter(p => p.id.startsWith("repo.") && p.status === "ok");
  if (present.length) parts.push(present.map(p => `${p.id} present`).join(", "));
  return parts.length ? `${head}; ${parts.join("; ")}` : head;
}
const shortV = (v: string | null) => (v && /^[0-9a-f]{40}$/.test(v) ? v.slice(0, 7) : (v ?? "none"));
