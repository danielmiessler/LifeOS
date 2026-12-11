#!/usr/bin/env bun
/**
 * Ships the `lifeos-tex` Worker (Relay ISA F28).
 *
 *   bun LIFEOS/RELAY/worker/deploy.ts first      a fresh install's first deploy (F45): every secret random or "off", refused
 *                                                once USER/RELAY/tex-worker.json names a Worker; LinqSetup then pushes the real ones
 *   bun LIFEOS/RELAY/worker/deploy.ts deploy     `cf deploy` through Airlock (its review gate and release record run); with no
 *                                                TWILIO_AUTH_TOKEN in .env the phone line is off and its secrets are "off" (F45)
 *   bun LIFEOS/RELAY/worker/deploy.ts secrets    BRIDGE_TOKEN (Keychain, created there once), DA_NAME and PRINCIPAL_NAME (the
 *                                                names calls and notices speak, from the identity; `deploy` pushes
 *                                                them too), PRINCIPAL_HANDLES (the
 *                                                root-owned allowlist pin when present, else the bridge config's own
 *                                                numbers; an unsafe pin refuses the push), and the Linq keys from .env
 *   bun LIFEOS/RELAY/worker/deploy.ts token      print nothing; exit 0 when the bridge token is in the Keychain
 *   bun LIFEOS/RELAY/worker/deploy.ts passphrase set the call passphrase at a hidden prompt; only a salted hash is kept
 *                                                (USER/RELAY/call-passphrase.json) and pushed as PASSPHRASE_CHECK
 *   bun LIFEOS/RELAY/worker/deploy.ts call-unlock reopen the phone line after two failed passphrase calls locked it
 *                                                (ISC-470), with the bridge token, over HTTPS; never a second bridge socket
 *   bun LIFEOS/RELAY/worker/deploy.ts pronunciations  push USER/PRINCIPAL/PRONUNCIATIONS.json as PRONUNCIATIONS, so call
 *                                                lines say words the way every other voice does (ElevenLabs voice ISA F8)
 *   bun LIFEOS/RELAY/worker/deploy.ts voice P:V  set the call voice: Eleven:<voice id> ({{DA_NAME}}'s own voice, with the
 *                                                ElevenLabs key, model, voice settings and pace); no other provider is accepted
 *
 * `deploy` and `secrets` both push the talker models (TALKER_MODEL, and TALKER_FALLBACK_MODEL for a refused reply,
 * ISC-461) from models.ts, so a deploy always carries the current ones.
 *
 * Secret values only ever travel on stdin to Airlock: never an argument, a file or a log line.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { lifeosPath } from "../../TOOLS/Paths.ts";
import { type AllowPin, pinnedAllowFrom } from "../bridge/session.ts";
import { getDAName, getPrincipalName } from "../../../hooks/lib/identity";
import { CALLS_OFF } from "./src/calls.ts";

const DIR = import.meta.dir;
const AIRLOCK = resolve(DIR, "..", "..", "TOOLS", "Airlock.ts");
export const WORKER_NAME = "lifeos-tex";
export const KEYCHAIN_SERVICE = "lifeos-tex-bridge";
const LINQ_KEYS = ["LINQ_API_KEY", "LINQ_WEBHOOK_SECRET"];
/** F29: Worker secret ← .env key. */
const CALL_ENV_KEYS: [string, string][] = [["TWILIO_AUTH_TOKEN", "TWILIO_AUTH_TOKEN"], ["ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY_LIFEOS"]];
/** The call voice unless the bridge config names another: {{DA_NAME}}'s one voice, the ElevenLabs voice in [da.voices.main] (ISC-396). */
export async function defaultCallVoice(): Promise<string> {
  const { resolveElevenVoice } = await import("../../TOOLS/ElevenTTS.ts");
  return `Eleven:${resolveElevenVoice("main").voiceId}`;
}

/** The voice settings from [da.voices.main], as the ELEVENLABS_VOICE_SETTINGS secret carries them (JSON; {} when none). */
export async function callVoiceSettingsSecret(): Promise<string> {
  const { resolveElevenVoice } = await import("../../TOOLS/ElevenTTS.ts");
  return JSON.stringify(resolveElevenVoice("main").settings);
}

/**
 * ISC-466: the main voice's pace as the ELEVENLABS_VOICE_PACE secret carries it: {"pace": "..."}, or {} when the voice
 * names none. JSON, so the value is never empty and an unset pace is not mistaken for a pace.
 */
export function callVoicePaceSecret(pace: string | undefined): string {
  return JSON.stringify(pace?.trim() ? { pace: pace.trim() } : {});
}

/** The ElevenLabs secrets the call voice needs: the key (TTS scope) from .env, the low-latency model, the voice settings and its pace. */
async function putElevenSecrets(): Promise<boolean> {
  if (!hasEnv("ELEVENLABS_API_KEY")) { console.error("ELEVENLABS_API_KEY: not in .env"); return false; }
  const { CROSS_VENDOR } = await import("../../TOOLS/models.ts");
  const { resolveElevenVoice } = await import("../../TOOLS/ElevenTTS.ts");
  let ok = putSecret("ELEVENLABS_API_KEY");
  ok = putSecret("ELEVENLABS_MODEL", CROSS_VENDOR.elevenFast) && ok;
  ok = putSecret("ELEVENLABS_VOICE_SETTINGS", await callVoiceSettingsSecret()) && ok;
  ok = putSecret("ELEVENLABS_VOICE_PACE", callVoicePaceSecret(resolveElevenVoice("main").pace)) && ok;
  return ok;
}

/** The talker model and the model a refused reply is retried on (ISC-461), both current from models.ts. */
export async function talkerModels(): Promise<{ TALKER_MODEL: string; TALKER_FALLBACK_MODEL: string }> {
  const { currentModel } = await import("../../TOOLS/models.ts");
  return { TALKER_MODEL: currentModel("haiku"), TALKER_FALLBACK_MODEL: currentModel("sonnet") };
}

async function putTalkerModels(): Promise<boolean> {
  const m = await talkerModels();
  return putSecret("TALKER_MODEL", m.TALKER_MODEL) && putSecret("TALKER_FALLBACK_MODEL", m.TALKER_FALLBACK_MODEL);
}

/**
 * The names the Worker speaks (DA_NAME, PRINCIPAL_NAME), from the install's identity: the assistant's name and the
 * principal's first name. Never a template token: an unset identity refuses the push rather than send a placeholder.
 */
export function callNames(read: { da: string; principal: string } = { da: getDAName(), principal: getPrincipalName() }): { da: string; principal: string } | null {
  const da = read.da.trim();
  const principal = read.principal.trim().split(/\s+/)[0] ?? "";
  if (!da || !principal || /[{}]/.test(da + principal)) return null;
  return { da, principal };
}

function putNames(): boolean {
  const names = callNames();
  if (!names) { console.error("DA_NAME / PRINCIPAL_NAME: the identity names no assistant or principal yet, or still holds a template token"); return false; }
  return putSecret("DA_NAME", names.da) && putSecret("PRINCIPAL_NAME", names.principal);
}

/** The bridge token, read from (or, when `create`, minted into) the login Keychain. */
export function bridgeToken(create = false): string | null {
  const read = spawnSync("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"], { encoding: "utf8" });
  if (read.status === 0 && read.stdout.trim()) return read.stdout.trim();
  if (!create) return null;
  const token = randomBytes(32).toString("hex");
  // Through `security -i` on stdin, so the token is never an argument another process can read from ps.
  const add = spawnSync("security", ["-i"], { input: `add-generic-password -a lifeos -s ${KEYCHAIN_SERVICE} -w ${token} -U\n`, encoding: "utf8" });
  return add.status === 0 ? token : null;
}

/** The call passphrase's salted hash (Relay F29). Its own file: the text countersign was retired by ISC-84. */
const PASSPHRASE_FILE = lifeosPath("USER", "RELAY", "call-passphrase.json");
function callPassphrase(): { salt: string; sha256: string } | null {
  try { const p = JSON.parse(readFileSync(PASSPHRASE_FILE, "utf8")); return /^[0-9a-f]{64}$/.test(p.sha256) ? p : null; } catch { return null; }
}

/** One line from the terminal with echo off, or from stdin when piped. */
async function readPhrase(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) return (await Bun.stdin.text()).trim();
  process.stdout.write(prompt);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  let out = "";
  return new Promise(resolve => {
    process.stdin.on("data", (b: Buffer) => {
      for (const ch of b.toString("utf8")) {
        if (ch === "\r" || ch === "\n") { process.stdin.setRawMode(false); process.stdin.pause(); process.stdout.write("\n"); resolve(out.trim()); return; }
        if (ch === "\u0003") { process.stdout.write("\n"); process.exit(130); }
        if (ch === "\u007f") out = out.slice(0, -1); else out += ch;
      }
    });
  });
}

function putSecret(name: string, stdin?: string, envKey?: string): boolean {
  const args = [AIRLOCK, "secret", "put", name, "--name", WORKER_NAME, ...(stdin === undefined ? ["--from-env", ...(envKey ? [envKey] : [])] : [])];
  const r = spawnSync("bun", args, { cwd: DIR, input: stdin, stdio: [stdin === undefined ? "ignore" : "pipe", "inherit", "inherit"] });
  return r.status === 0;
}

/** USER/PRINCIPAL/PRONUNCIATIONS.json as one secret (under the 5 KB Worker limit, checked here so it fails loud). */
export function pronunciationsSecret(path: string = lifeosPath("USER", "PRINCIPAL", "PRONUNCIATIONS.json")): string {
  const map = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const value = JSON.stringify(Object.fromEntries(Object.entries(map).filter(([, v]) => typeof v === "string")));
  if (new TextEncoder().encode(value).length > 5000) throw new Error("PRONUNCIATIONS.json is over the 5 KB Worker secret limit");
  return value;
}

function hasEnv(key: string): boolean {
  return spawnSync("bun", [join(DIR, "..", "..", "TOOLS", "Secrets.ts"), "has", key], { stdio: "ignore" }).status === 0;
}

/**
 * F45: the declared secrets only the phone line reads. Texting needs none of them, so a texting-only install (Linq's
 * free Hobby line, no Twilio number) pushes each as CALLS_OFF: Airlock refuses a deploy whose declared secrets have
 * no value, and the Worker answers no /voice/ route while TWILIO_AUTH_TOKEN holds that value.
 */
export const CALL_ONLY_SECRETS = [
  "TWILIO_AUTH_TOKEN", "ANTHROPIC_API_KEY", "TALKER_MODEL", "TALKER_FALLBACK_MODEL", "PASSPHRASE_CHECK", "CALL_VOICE",
  "ELEVENLABS_API_KEY", "ELEVENLABS_MODEL", "ELEVENLABS_VOICE_SETTINGS", "ELEVENLABS_VOICE_PACE", "PRONUNCIATIONS",
] as const;

/** F45: the phone line is on exactly when .env holds the Twilio auth token; without it the Worker is texting only. */
export function callsOn(has: (key: string) => boolean = hasEnv): boolean {
  return has("TWILIO_AUTH_TOKEN");
}

/** The names cloudflare.config.ts declares as bindings.secret(), in order; comment lines declare nothing. */
export function declaredSecrets(configSource: string = readFileSync(join(DIR, "cloudflare.config.ts"), "utf8")): string[] {
  return [...configSource.matchAll(/^\s*([A-Z0-9_]+): bindings\.secret\(\)/gm)].map(m => m[1]!);
}

/**
 * F45: the secrets file for a Worker's very first deploy. Airlock refuses a deploy whose declared secrets have no
 * value, and a Worker that does not exist yet has none, so every declared secret gets a random value nobody holds
 * (CALLS_OFF for the call-only ones when calls are off). No real secret is ever written to this file: once the Worker
 * exists, `deploy.ts secrets` (LinqSetup runs it) replaces each value over stdin. Until then nothing can use the
 * Worker: no webhook verifies, no bridge token matches, and no number is admitted.
 */
export function firstDeploySecrets(declared: string[], callsAreOn: boolean, random: () => string = () => randomBytes(32).toString("hex")): Record<string, string> {
  const callOnly = new Set<string>(CALL_ONLY_SECRETS);
  return Object.fromEntries(declared.map(n => [n, !callsAreOn && callOnly.has(n) ? CALLS_OFF : random()]));
}

/** F45: the Worker URL tex-worker.json names, or "" when none is set yet (a fresh install). */
export function configuredWorkerUrl(path: string = lifeosPath("USER", "RELAY", "tex-worker.json")): string {
  try { const url = (JSON.parse(readFileSync(path, "utf8")) as { url?: unknown }).url; return typeof url === "string" ? url.trim() : ""; } catch { return ""; }
}

/** F45: every call-only secret set to CALLS_OFF, through the given writer (putSecret in use, a recorder in tests). */
export function putCallsOff(put: (name: string, value: string) => boolean = (n, v) => putSecret(n, v)): boolean {
  let ok = true;
  for (const name of CALL_ONLY_SECRETS) ok = put(name, CALLS_OFF) && ok;
  console.log(`phone line: off (no TWILIO_AUTH_TOKEN in .env), ${CALL_ONLY_SECRETS.length} call secrets set to "${CALLS_OFF}"; texting is unaffected`);
  return ok;
}

/**
 * ISC-261.2: who the call line admits. The root-owned pin, when present, is the whole list, so editing the bridge
 * config cannot add a caller; an unsafe pin refuses the push rather than fall back. No pin keeps the config's numbers.
 */
export function callHandles(cfg: { ownChannels?: { numbers?: string[] }; allowFrom?: string[] }, pin: AllowPin): { ok: true; handles: string[] } | { ok: false; reason: string } {
  if (pin.state === "unsafe") return { ok: false, reason: `allowlist pin is unsafe (${pin.reason}); refusing to push PRINCIPAL_HANDLES` };
  const source = pin.state === "pinned" ? pin.allowFrom : (cfg.ownChannels?.numbers ?? cfg.allowFrom ?? []);
  const handles = source.filter(n => /^\+\d{8,15}$/.test(n));
  if (handles.length === 0) return { ok: false, reason: pin.state === "pinned" ? "allowlist pin names no number" : "bridge config names no own number" };
  return { ok: true, handles };
}

/** The call voice from bridge-config.json or [da.voices.main], with its ElevenLabs secrets and the pronunciation rules. Refuses a provider ConversationRelay cannot speak. */
async function putCallVoice(configured?: string): Promise<boolean> {
  let voice = configured
  if (voice === undefined) {
    try { voice = (JSON.parse(readFileSync(lifeosPath("USER", "RELAY", "state", "bridge-config.json"), "utf8")) as { callVoice?: string }).callVoice } catch { voice = undefined }
  }
  // A Fish call voice was valid until 2026-10-29; it migrates to the DA's ElevenLabs voice instead of failing.
  if (voice?.startsWith("Fish:")) { console.log(`call voice "${voice}" is the retired Fish voice; using the ElevenLabs main voice`); voice = undefined; }
  voice ??= await defaultCallVoice();
  if (!/^Eleven:\S+$/.test(voice)) { console.error(`call voice "${voice}" is not an ElevenLabs voice (Eleven:<voice id>); fix callVoice in bridge-config.json`); return false; }
  // The voice switches only after everything it needs is in place: an ElevenLabs voice with no key would answer calls
  // with silence, so a failed key or rules upload leaves the previous CALL_VOICE live.
  if (voice.startsWith("Eleven:") && !(await putElevenSecrets())) { console.error("ElevenLabs secrets did not upload; CALL_VOICE left as it was"); return false; }
  if (!putSecret("PRONUNCIATIONS", pronunciationsSecret())) { console.error("PRONUNCIATIONS did not upload; CALL_VOICE left as it was"); return false; }
  return putSecret("CALL_VOICE", voice);
}

/** ISC-470: reopen a locked phone line. The Worker answers only the bridge token; the token never leaves the Keychain except in this request's header. */
async function callUnlock(): Promise<number> {
  const token = bridgeToken(false);
  if (!token) { console.error("no bridge token in the Keychain"); return 1; }
  let inboxUrl: string | undefined;
  try { inboxUrl = (JSON.parse(readFileSync(lifeosPath("USER", "RELAY", "state", "bridge-config.json"), "utf8")) as { linq?: { inboxUrl?: string } }).linq?.inboxUrl; } catch { inboxUrl = undefined; }
  if (!inboxUrl) { console.error("bridge-config.json names no linq.inboxUrl"); return 1; }
  const { callUnlockUrl } = await import("./src/voice.ts");
  const res = await fetch(callUnlockUrl(inboxUrl), { method: "POST", headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) })
    .catch(e => { console.error(`unlock request failed: ${String(e).slice(0, 120)}`); return null; });
  if (!res) return 1;
  if (!res.ok) { console.error(`unlock refused: HTTP ${res.status}`); return 1; }
  const body = await res.json().catch(() => null) as { wasLocked?: unknown } | null;
  if (typeof body?.wasLocked !== "boolean") { console.error("unlock answer was not { wasLocked: boolean }"); return 1; }
  console.log(body.wasLocked ? "phone line unlocked" : "phone line was not locked");
  return 0;
}

/** Reads a Worker-script lookup's answer: only a 404 (or Cloudflare's 10007, "not found") means absent; a 200 means
 *  present; anything else, a network failure included, is unknown, so `first` refuses. */
export function workerLookupVerdict(status: number | null, body: string): "absent" | "present" | string {
  if (status === 200) return "present";
  if (status === 404 || /"code"\s*:\s*10007\b/.test(body)) return "absent";
  return status === null ? "no answer from the API" : `HTTP ${status}`;
}

async function remoteWorkerState(): Promise<"absent" | "present" | string> {
  await import("../../TOOLS/LoadSecrets.ts");
  const token = process.env.CLOUDFLARE_API_TOKEN, account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !account) return "no Cloudflare token or account id in .env";
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${encodeURIComponent(WORKER_NAME)}/settings`,
    { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
  return workerLookupVerdict(res?.status ?? null, res ? await res.text().catch(() => "") : "");
}

async function main(argv: string[]): Promise<number> {
  switch (argv[0]) {
    case "deploy":
      // A deploy keeps the spoken names, the call voice and the talker models current. They are pushed BEFORE the code:
      // Airlock refuses a deploy whose declared secrets have no value yet, so a newly declared secret (F44 added
      // TALKER_FALLBACK_MODEL and ELEVENLABS_VOICE_PACE) must exist first, and cf deploy then keeps every declared secret.
      // Pushing the voice here also migrates a stale CALL_VOICE (a pre-2026-10-29 "Fish:" value).
      // F45: with no Twilio token the phone line is off, and its secrets are set to "off" instead of being required.
      if (!((callsOn() ? (await putCallVoice()) && (await putTalkerModels()) : putCallsOff()) && putNames())) return 1;
      return (spawnSync("bun", [AIRLOCK, "deploy"], { cwd: DIR, stdio: "inherit" }).status ?? 1) === 0 ? 0 : 1;
    case "first": {
      // F45: a fresh install's first deploy. Refused once tex-worker.json names a Worker, because a second run would
      // replace a live Worker's real secrets with random ones and stop its texting until `secrets` ran again.
      const existing = configuredWorkerUrl();
      if (existing) { console.error(`USER/RELAY/tex-worker.json already names a Worker (${existing}); \`first\` is only for a Worker that does not exist yet. Use \`deploy.ts deploy\`.`); return 1; }
      // F45 review blocker (2026-11-10): the local file can be missing on a second checkout, so the account itself
      // must also say the Worker is absent. Anything but a clear "not found" refuses.
      const remote = await remoteWorkerState();
      if (remote !== "absent") { console.error(remote === "present" ? `${WORKER_NAME} already exists on this Cloudflare account; \`first\` would replace its live secrets. Use \`deploy.ts deploy\`.` : `could not confirm ${WORKER_NAME} is absent on Cloudflare (${remote}); \`first\` refused.`); return 1; }
      const dir = mkdtempSync(join(tmpdir(), "lifeos-tex-first-"));
      try {
        chmodSync(dir, 0o700);
        const file = join(dir, "secrets.json");
        writeFileSync(file, JSON.stringify(firstDeploySecrets(declaredSecrets(), callsOn())), { mode: 0o600 });
        const ok = (spawnSync("bun", [AIRLOCK, "deploy", "--secrets-file", file], { cwd: DIR, stdio: "inherit" }).status ?? 1) === 0;
        if (ok) console.log(`first deploy done. Put the Worker's https URL from the lines above into USER/RELAY/tex-worker.json as {"url": "https://..."}, then run \`bun ${join(DIR, "LinqSetup.ts")}\`, which pushes the real secrets.`);
        return ok ? 0 : 1;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    case "secrets": {
      const token = bridgeToken(true);
      if (!token) { console.error("could not read or create the bridge token in the Keychain"); return 1; }
      const cfg = JSON.parse(readFileSync(lifeosPath("USER", "RELAY", "state", "bridge-config.json"), "utf8")) as { ownChannels?: { numbers?: string[] }; allowFrom?: string[]; countersignSha256?: string; countersignSalt?: string; callVoice?: string };
      const caller = callHandles(cfg, pinnedAllowFrom());
      if (!caller.ok) { console.error(caller.reason); return 1; }
      const handles = caller.handles;
      let ok = putSecret("BRIDGE_TOKEN", token);
      ok = putSecret("PRINCIPAL_HANDLES", handles.join(",")) && ok;
      for (const key of LINQ_KEYS) {
        if (hasEnv(key)) ok = putSecret(key) && ok;
        else console.log(`${key}: not in .env yet, skipped`);
      }
      if (callsOn()) {
        // F29: the talker, the passphrase hash, and the voice.
        for (const [name, envKey] of CALL_ENV_KEYS) {
          if (hasEnv(envKey)) ok = putSecret(name, undefined, envKey) && ok;
          else { console.error(`${envKey}: not in .env`); ok = false; }
        }
        ok = (await putTalkerModels()) && ok;
        const pass = callPassphrase();
        if (!pass) { console.error(`no call passphrase yet: run \`bun ${join(DIR, "deploy.ts")} passphrase\` in a terminal`); ok = false; }
        else ok = putSecret("PASSPHRASE_CHECK", `${pass.salt}:${pass.sha256}`) && ok;
        ok = (await putCallVoice(cfg.callVoice)) && ok;
      } else ok = putCallsOff() && ok; // F45: texting only
      ok = putNames() && ok;
      return ok ? 0 : 1;
    }
    case "passphrase": {
      // {{PRINCIPAL_NAME}} types the phrase at a hidden prompt; only a salted hash is kept, then the Worker gets the new check.
      const phrase = await readPhrase("New call passphrase (hidden): ");
      const norm = phrase.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (norm.length < 6) { console.error("too short: use at least two words"); return 2; }
      const salt = randomBytes(16).toString("hex");
      const sha256 = createHash("sha256").update(salt + norm).digest("hex");
      writeFileSync(PASSPHRASE_FILE, `${JSON.stringify({ salt, sha256, set: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
      console.log("✓ call passphrase saved (hash only)");
      return putSecret("PASSPHRASE_CHECK", `${salt}:${sha256}`) ? 0 : 1;
    }
    case "voice": {
      // provider:voice. Not secret; a secret binding is how cf keeps it. ElevenLabs also needs its key, model and voice settings (ISC-396).
      const v = argv[1] ?? "";
      if (!/^Eleven:\S+$/.test(v)) { console.error("usage: deploy.ts voice Eleven:<voice id>"); return 2; }
      if (v.startsWith("Eleven:")) {
        if (!(await putElevenSecrets()) || !putSecret("PRONUNCIATIONS", pronunciationsSecret())) return 1;
      }
      return putSecret("CALL_VOICE", v) ? 0 : 1;
    }
    case "audio": {
      // F44: mu-law WAV is the default (ISC-466); "mp3" is the one-step way back if a carrier refuses it.
      const a = argv[1] ?? "";
      if (a !== "wav" && a !== "mp3") { console.error("usage: deploy.ts audio <wav|mp3>"); return 2; }
      return putSecret("CALL_AUDIO", a) ? 0 : 1;
    }
    case "pronunciations":
      return putSecret("PRONUNCIATIONS", pronunciationsSecret()) ? 0 : 1;
    case "token":
      return bridgeToken(false) ? 0 : 1;
    case "call-unlock":
      return callUnlock();
    default:
      console.error("usage: deploy.ts first | deploy | secrets | voice | audio <wav|mp3> | passphrase | pronunciations | token | call-unlock");
      return 2;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
