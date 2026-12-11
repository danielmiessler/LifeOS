#!/usr/bin/env bun
/**
 * LocalModel.ts - the local side lane: our own Ollama hosts
 *
 * Invocation path for the Qwen agent (agents/Qwen.md) and the Router's `local`
 * side lane (PREFERENCES § Routing). Sends one chat turn over authenticated SSH
 * to Ollama on the enrolled host's loopback interface. The default comes from models.ts.
 *
 * DATA CLASS: any class. The hosts are boxes we own on our own network, so the
 * prompt never leaves home. Secret values still never go into a prompt.
 *
 * Usage:
 *   bun ~/.claude/LIFEOS/TOOLS/LocalModel.ts ask "<prompt>"
 *   bun ~/.claude/LIFEOS/TOOLS/LocalModel.ts ask --model <installed-tag> --think "<prompt>"
 *   echo "<prompt>" | bun ~/.claude/LIFEOS/TOOLS/LocalModel.ts ask -
 *   bun ~/.claude/LIFEOS/TOOLS/LocalModel.ts status [--json]
 *
 * Options (ask):
 *   --model <tag|alias>  Ollama tag, or an alias from the config (default: CROSS_VENDOR.local)
 *   --host <name>        Use only this configured host
 *   --system <prompt>    Prepend a system instruction
 *   --slug <slug>        Save the answer, exactly as returned, to MEMORY/WORK/<slug>/local-final.txt (path on stderr); exit 3 when the answer printed but did not save
 *   --think              Let the model reason before answering (slower)
 *   --max-tokens <n>     Cap output tokens (default: 4096)
 *   --timeout-s <n>      Per-host timeout, model load included (default: 600)
 *   --json               Emit {host, model, answer, tokens, tok_s} instead of the answer text
 *
 * Hosts: Fleet's inference machines (LIFEOS/FLEET, Fleet ISA ISC-8): every enrolled machine whose last
 *   `fleet check` found a model server that answers. Model aliases live in Fleet's roster (`aliases`).
 *
 * Host choice: a host that already has the model loaded goes first (no reload),
 * then the others in config order; a host that errors or times out hands the
 * turn to the next one.
 *
 * Cloud tags: an Ollama cloud model (a `:cloud` or `-cloud` tag, such as `kimi-k2.5:cloud`) runs on Ollama's
 * servers, not ours, so the lane refuses it before contacting any host (Router ISA R183).
 *
 * Every answer is recorded in the session's model-use log, so the statusline lights the model (R184).
 *
 * Exit codes: 0 answered · 1 every host failed · 2 usage or config error, or a cloud tag
 */

import { readFileSync } from "node:fs";
import { clearAnswer, EXIT_NOT_SAVED, keepAnswer, slugError } from "./lib/AnswerFile";
import { CROSS_VENDOR } from "./models";
import { loadRoster, loadState } from "../FLEET/lib/roster";
import { MODEL_PORT } from "../FLEET/lib/probe";
import { recordModelUse } from "./lib/ModelUse";

export type Host = { name: string } & ({ ssh: string } | { url: string });
export type LaneConfig = { hosts: Host[]; aliases: Record<string, string> };
/** What one host reported: null when it did not answer. */
export type HostState = { host: Host; loaded: string[] | null };

/**
 * The lane's hosts are Fleet's inference machines, in roster order (ISC-8). A machine whose last check lost the
 * capability is left out at once (ISC-7). Fleet stores SSH aliases for remote machines.
 */
export function loadConfig(o: { roster?: string; state?: string; base?: (alias: string) => string | null; allowEmpty?: boolean } = {}): LaneConfig {
  const roster = loadRoster(o.roster), state = loadState(o.state);
  const inf = new Set((state?.machines ?? []).filter((m) => m.reachable && m.capabilities.inference).map((m) => m.name));
  // The self machine is the principal's own desk Mac: the lane never sends it a turn (Fleet ISA ISC-57).
  const hosts = roster.machines.filter((m) => !m.self && inf.has(m.name)).flatMap<Host>((m) => {
    if (!o.base) return [{ name: m.name, ssh: m.ssh }];
    const url = o.base(m.ssh);
    return url ? [{ name: m.name, url }] : [];
  });
  if (!hosts.length && !o.allowEmpty && roster.machines.length) throw new Error(NO_HOSTS);
  return { hosts, aliases: roster.aliases ?? {} };
}

export function resolveModel(name: string | undefined, aliases: Record<string, string>): string {
  if (!name) return CROSS_VENDOR.local;
  return aliases[name.toLowerCase()] ?? name;
}

/** Order hosts for a turn: answering hosts with the model loaded first, then the other answering hosts,
 *  then hosts that did not answer the probe (they may still answer the turn); config order inside each group. */
export function pickOrder(states: HostState[], model: string): Host[] {
  const loaded = states.filter((s) => s.loaded?.includes(model));
  const up = states.filter((s) => s.loaded !== null && !s.loaded.includes(model));
  const down = states.filter((s) => s.loaded === null);
  return [...loaded, ...up, ...down].map((s) => s.host);
}

type ModelEndpoint = "/api/ps" | "/api/tags" | "/api/chat";

async function getJson(host: Host, endpoint: ModelEndpoint, ms: number, body?: string): Promise<any> {
  if ("ssh" in host) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(host.ssh)) throw new Error("invalid Fleet SSH alias");
    // curl reads the turn on stdin. Disable its config and proxies, and accept only HTTP 2xx.
    const post = body === undefined ? "" : " --header 'Content-Type: application/json' --data-binary @-";
    const command = `curl --disable --silent --show-error --noproxy '*' --max-time ${Math.ceil(ms / 1000)} --write-out '\\n%{http_code}'${post} http://127.0.0.1:${MODEL_PORT}${endpoint}`;
    const p = Bun.spawn(["ssh", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
      "-o", "ConnectTimeout=10", "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes",
      "-o", "ControlPath=none", host.ssh, command], {
      stdin: body === undefined ? "ignore" : new Blob([body]), stdout: "pipe", stderr: "ignore",
    });
    const timer = setTimeout(() => p.kill(), ms);
    try {
      const [raw, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      if (code !== 0) throw new Error(`SSH model request failed (exit ${code})`);
      const output = raw.trimEnd();
      const split = output.lastIndexOf("\n");
      const status = output.slice(split + 1).trim();
      if (!/^2\d\d$/.test(status)) throw new Error(/^\d{3}$/.test(status) ? `HTTP ${status}` : "invalid Ollama HTTP response");
      return JSON.parse(output.slice(0, split));
    } finally {
      clearTimeout(timer);
    }
  }
  const url = new URL(host.url);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password) {
    throw new Error("a direct Ollama endpoint must use loopback HTTP");
  }
  const r = await fetch(new URL(endpoint, url), { ...(body === undefined ? {} : { method: "POST", body }), redirect: "error", signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

async function probe(host: Host): Promise<HostState> {
  try {
    const d = await getJson(host, "/api/ps", 5000);
    return { host, loaded: (d.models ?? []).map((m: { name: string }) => m.name) };
  } catch {
    return { host, loaded: null };
  }
}

/** An Ollama cloud model: the tag or its suffix says cloud, and the prompt would leave the home network. */
export const isCloudTag = (model: string): boolean => /(:|-)cloud$/i.test(model.trim());

/** Ollama names an untagged model `<name>:latest`; match either spelling. */
const tagged = (m: string) => (m.includes(":") ? m : `${m}:latest`);

export type Turn = { prompt: string; model: string; system?: string; think: boolean; maxTokens: number; timeoutMs: number };
export type Answer = { host: string; model: string; answer: string; tokens: number; tok_s: number };

const NO_HOSTS = "Fleet lists no hosts serving inference (bun LIFEOS/FLEET/Fleet.ts list; fleet check --deep)";

export async function ask(cfg: LaneConfig, turn: Turn, only?: string, env: Record<string, string | undefined> = process.env): Promise<Answer> {
  if (isCloudTag(turn.model)) throw new Error(`${turn.model} is an Ollama cloud model; the local lane keeps every prompt on our own hosts`);
  const hosts = only ? cfg.hosts.filter((h) => h.name === only) : cfg.hosts;
  if (hosts.length === 0) throw new Error(only ? `no configured host named ${only}` : NO_HOSTS);
  const model = tagged(turn.model);
  const order = pickOrder(await Promise.all(hosts.map(probe)), model);
  const messages = [...(turn.system ? [{ role: "system", content: turn.system }] : []), { role: "user", content: turn.prompt }];
  const errors: string[] = [];
  for (const host of order) {
    try {
      const d = await getJson(host, "/api/chat", turn.timeoutMs,
        JSON.stringify({ model, messages, stream: false, think: turn.think, options: { num_predict: turn.maxTokens } }));
      const answer = d.message?.content ?? "";
      // A 200 with no text (a thinking-only reply, or the token cap spent on reasoning) is a failed turn, not an answer.
      if (!answer.trim()) throw new Error(`empty answer (${d.done_reason ?? "no done_reason"})`);
      const tok_s = d.eval_duration ? +(d.eval_count / (d.eval_duration / 1e9)).toFixed(1) : 0;
      recordModelUse(model, d.eval_count ?? 0, env);
      return { host: host.name, model, answer, tokens: d.eval_count ?? 0, tok_s };
    } catch (e) {
      errors.push(`${host.name}: ${(e as Error).message}`);
    }
  }
  throw new Error(`every host failed — ${errors.join(" · ")}`);
}

export async function status(cfg: LaneConfig) {
  return Promise.all(
    cfg.hosts.map(async (h) => {
      const [tags, ps] = await Promise.all([getJson(h, "/api/tags", 2500).catch(() => null), probe(h)]);
      return { host: h.name, up: tags !== null, models: tags ? tags.models.map((m: { name: string }) => m.name) : [], loaded: ps.loaded ?? [] };
    }),
  );
}

export type AskArgs = { model?: string; host?: string; system?: string; think: boolean; json: boolean; maxTokens: number; timeoutS: number; prompt: string; slug?: string };

/** Options come before the prompt (or `--` ends them), so a prompt that says "--think" stays in the prompt. */
export function parseAsk(argv: string[]): AskArgs | { error: string } {
  const out: AskArgs = { think: false, json: false, maxTokens: 4096, timeoutS: 600, prompt: "" };
  const valued = new Set(["--model", "--host", "--system", "--max-tokens", "--timeout-s", "--slug"]);
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { i++; break; }
    if (a === "--think") { out.think = true; continue; }
    if (a === "--json") { out.json = true; continue; }
    if (!valued.has(a)) break;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) return { error: `${a} needs a value` };
    i++;
    if (a === "--model") out.model = v;
    if (a === "--host") out.host = v;
    if (a === "--system") out.system = v;
    if (a === "--slug") { const bad = slugError(v); if (bad) return { error: bad }; out.slug = v; }
    if (a === "--max-tokens" || a === "--timeout-s") {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) return { error: `${a} must be a positive number, got ${v}` };
      if (a === "--max-tokens") out.maxTokens = n; else out.timeoutS = n;
    }
  }
  out.prompt = argv.slice(i).join(" ");
  return out;
}

function usage(code: number): never {
  console.error(readFileSync(import.meta.path, "utf8").split("*/")[0].replace(/^#!.*\n\/\*\*\n/, "").replace(/^ \* ?/gm, ""));
  process.exit(code);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const cmd = args.shift();
  if (!cmd || cmd === "-h" || cmd === "--help") usage(cmd ? 0 : 2);
  // An ask's slug is settled first: what an earlier run kept under it is cleared before the config load, the host
  // check or the call can fail, so none of them leaves an older answer to be read as this one.
  const early = cmd === "ask" ? parseAsk(args) : null;
  if (early && !("error" in early) && early.slug) { try { await clearAnswer(early.slug, "local"); } catch (e) { console.error((e as Error).message); process.exit(1); } }
  let cfg: LaneConfig;
  try { cfg = loadConfig({ allowEmpty: cmd === "status" }); } catch (e) { console.error((e as Error).message); process.exit(2); }
  if (cmd === "status") {
    const json = args.includes("--json");
    const rows = await status(cfg);
    if (!rows.length) {
      if (json) console.log("[]");
      else console.log([
        "No Fleet hosts serving inference.",
        "1. Set up key-only SSH and verify the host key for the alias.",
        "2. Run bun LIFEOS/FLEET/Fleet.ts enroll <name> --ssh <alias> --owned.",
        "3. On that host, install curl and Ollama, start Ollama, then run ollama pull <tag>.",
        "4. To set a model alias, run bun LIFEOS/FLEET/Fleet.ts alias <short> <tag>.",
        "5. Run bun LIFEOS/FLEET/Fleet.ts check <name> --deep and retry LocalModel.ts status.",
      ].join("\n"));
      process.exit(0);
    }
    if (json) console.log(JSON.stringify(rows, null, 2));
    else for (const r of rows) console.log(`${r.up ? "🟢" : "🔴"} ${r.host}  ${r.models.join(", ") || "no models"}${r.loaded.length ? `  · loaded: ${r.loaded.join(", ")}` : ""}`);
    process.exit(rows.some((r) => r.up) ? 0 : 1);
  }

  if (cmd !== "ask") usage(2);
  const p = parseAsk(args);
  if ("error" in p) { console.error(p.error); process.exit(2); }
  if (p.host && !cfg.hosts.some((h) => h.name === p.host)) { console.error(`no configured host named ${p.host}`); process.exit(2); }
  const model = resolveModel(p.model, cfg.aliases);
  if (isCloudTag(model)) { console.error(`${model} is an Ollama cloud model; the local lane keeps every prompt on our own hosts`); process.exit(2); }
  let prompt = p.prompt;
  if (prompt === "-") prompt = await Bun.stdin.text();
  if (!prompt.trim()) usage(2);
  try {
    const a = await ask(cfg, { prompt, model, system: p.system, think: p.think, maxTokens: p.maxTokens, timeoutMs: p.timeoutS * 1000 }, p.host);
    const saved = !(p.slug && a.answer) || (await keepAnswer(p.slug, "local", a.answer));
    console.log(p.json ? JSON.stringify(a) : a.answer);
    if (!saved) process.exit(EXIT_NOT_SAVED);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
