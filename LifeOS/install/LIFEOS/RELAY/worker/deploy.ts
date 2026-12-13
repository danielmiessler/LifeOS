#!/usr/bin/env bun
/**
 * Ships the `lifeos-tex` Worker (Relay ISA F28).
 *
 *   bun LIFEOS/RELAY/worker/deploy.ts first      a fresh install's first deploy (F45): every secret random or "off", refused
 *                                                once USER/RELAY/tex-worker.json names a Worker; LinqSetup then pushes the real ones
 *   bun LIFEOS/RELAY/worker/deploy.ts deploy     `cf deploy` through Airlock (its review gate and release record run); with no
 *                                                TWILIO_AUTH_TOKEN in .env it refuses unless --calls-off says the line is texting-only (F45)
 *   bun LIFEOS/RELAY/worker/deploy.ts secrets    (--texting: only what texting reads; no call secret is touched)
 *                                                BRIDGE_TOKEN (Keychain, created there once), DA_NAME and PRINCIPAL_NAME (the
 *                                                names calls and notices speak, from the identity; `deploy` pushes
 *                                                them too), PRINCIPAL_HANDLES (the
 *                                                root-owned allowlist pin when present, else the bridge config's own
 *                                                numbers; an unsafe pin refuses the push), and the Linq keys from .env
 *   bun LIFEOS/RELAY/worker/deploy.ts token      print nothing; exit 0 when the bridge token is in the Keychain
 *   bun LIFEOS/RELAY/worker/deploy.ts passphrase set the call passphrase at a hidden prompt; only a salted hash is kept
 *                                                (USER/RELAY/call-passphrase.json) and pushed as PASSPHRASE_CHECK
 *   bun LIFEOS/RELAY/worker/deploy.ts call-unlock reopen the phone line after two failed passphrase calls locked it
 *                                                (ISC-470), with the bridge token, over HTTPS; never a second bridge socket
 *   bun LIFEOS/RELAY/worker/deploy.ts talk-pair   open pairing for the {{DA_NAME}} app for ten minutes (F54): the app, opened on
 *                                                his phone, then shows a number
 *   bun LIFEOS/RELAY/worker/deploy.ts talk-approve <number>  enroll the phone showing that number as the one phone
 *   bun LIFEOS/RELAY/worker/deploy.ts talk-revoke forget the enrolled phone key and end every open app conversation
 *   bun LIFEOS/RELAY/worker/deploy.ts pronunciations  push USER/PRINCIPAL/PRONUNCIATIONS.json as PRONUNCIATIONS, so call
 *                                                lines say words the way every other voice does (ElevenLabs voice ISA F8)
 *   bun LIFEOS/RELAY/worker/deploy.ts voice P:V  set the call voice: Eleven:<voice id> ({{DA_NAME}}'s own voice, with the
 *                                                ElevenLabs key, model, voice settings and pace); no other provider is accepted
 *
 * `deploy` and `secrets` both push the talker models (TALKER_MODEL, and TALKER_FALLBACK_MODEL for a refused reply,
 * ISC-461) from models.ts, so a deploy always carries the current ones.
 *
 * Every push is planned and checked before its first write, and `deploy` changes a live value only after Airlock passes
 * (review 2026-12-11; runDeploy). Secret values only ever travel on stdin to Airlock: never an argument, a file or a log line.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

/**
 * Review 2026-12-11: every push is a plan first. A plan holds every value it will write and every reason it cannot,
 * worked out before the first write, so a missing key, passphrase, voice, rules file or identity leaves the live Worker
 * exactly as it was. Writes then go in order and stop at the first failure; the call voice is always last.
 */
export type SecretWrite = { name: string; value: string } | { name: string; envKey: string };
export type SecretPlan = { writes: SecretWrite[]; gaps: string[] };
export const plan = (...parts: SecretPlan[]): SecretPlan => ({ writes: parts.flatMap(p => p.writes), gaps: parts.flatMap(p => p.gaps) });

/** Write a plan in order, stopping at the first refused write. */
export function writePlan(writes: SecretWrite[], put: (w: SecretWrite) => boolean = putWrite): boolean {
  for (const w of writes) if (!put(w)) { console.error(`${w.name} did not upload; the writes after it were not made`); return false; }
  return true;
}
function putWrite(w: SecretWrite): boolean {
  return "value" in w ? putSecret(w.name, w.value) : putSecret(w.name, undefined, w.envKey);
}

/** The ElevenLabs secrets the call voice needs: the key (TTS scope) from .env, the low-latency model, the voice settings and its pace. */
async function elevenPlan(): Promise<SecretPlan> {
  if (!hasEnv("ELEVENLABS_API_KEY")) return { writes: [], gaps: ["ELEVENLABS_API_KEY: not in .env"] };
  const { CROSS_VENDOR } = await import("../../TOOLS/models.ts");
  const { resolveElevenVoice } = await import("../../TOOLS/ElevenTTS.ts");
  const model = CROSS_VENDOR.elevenFast;
  if (!model) return { writes: [], gaps: ["models.ts names no fast ElevenLabs model (CROSS_VENDOR.elevenFast)"] };
  return { gaps: [], writes: [
    { name: "ELEVENLABS_API_KEY", envKey: "ELEVENLABS_API_KEY" },
    { name: "ELEVENLABS_MODEL", value: model },
    { name: "ELEVENLABS_VOICE_SETTINGS", value: await callVoiceSettingsSecret() },
    { name: "ELEVENLABS_VOICE_PACE", value: callVoicePaceSecret(resolveElevenVoice("main").pace) },
  ] };
}

/** The pronunciation rules as a plan: a missing, malformed or oversized file is a gap, never a crash mid-push. */
export function pronunciationsPlan(read: () => string = () => pronunciationsSecret()): SecretPlan {
  try { return { writes: [{ name: "PRONUNCIATIONS", value: read() }], gaps: [] }; }
  catch (e) { return { writes: [], gaps: [`PRONUNCIATIONS.json: ${String((e as Error)?.message ?? e).slice(0, 160)}`] }; }
}

/** The talker model and the model a refused reply is retried on (ISC-461), both current from models.ts. */
export async function talkerModels(): Promise<{ TALKER_MODEL: string; TALKER_FALLBACK_MODEL: string }> {
  const { currentModel } = await import("../../TOOLS/models.ts");
  return { TALKER_MODEL: currentModel("haiku"), TALKER_FALLBACK_MODEL: currentModel("sonnet") };
}

async function talkerPlan(): Promise<SecretPlan> {
  const m = await talkerModels();
  return { gaps: [], writes: [{ name: "TALKER_MODEL", value: m.TALKER_MODEL }, { name: "TALKER_FALLBACK_MODEL", value: m.TALKER_FALLBACK_MODEL }] };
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

export function namesPlan(names: { da: string; principal: string } | null = callNames()): SecretPlan {
  if (!names) return { writes: [], gaps: ["DA_NAME / PRINCIPAL_NAME: the identity names no assistant or principal yet, or still holds a template token"] };
  return { gaps: [], writes: [{ name: "DA_NAME", value: names.da }, { name: "PRINCIPAL_NAME", value: names.principal }] };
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
  "ELEVENLABS_API_KEY", "ELEVENLABS_MODEL", "ELEVENLABS_VOICE_SETTINGS", "ELEVENLABS_VOICE_PACE", "PRONUNCIATIONS", "CALL_AUDIO",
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

/** The call credentials .env holds (the Twilio token among them) and the saved passphrase check, so a calls-on push
 *  replaces every "off" value a texting-only Worker held. */
function credentialsPlan(): SecretPlan {
  const pass = callPassphrase();
  const gaps = callCredentialGaps(hasEnv, pass !== null);
  if (gaps.length) return { writes: [], gaps };
  return { gaps: [], writes: [...CALL_ENV_KEYS.map(([name, envKey]) => ({ name, envKey })), { name: "PASSPHRASE_CHECK", value: `${pass!.salt}:${pass!.sha256}` }] };
}

/** What a calls-on push still lacks: each missing .env key and a missing saved passphrase. Empty means ready. */
export function callCredentialGaps(has: (key: string) => boolean, hasPassphrase: boolean): string[] {
  const gaps = CALL_ENV_KEYS.filter(([, envKey]) => !has(envKey)).map(([, envKey]) => `${envKey}: not in .env`);
  if (!hasPassphrase) gaps.push(`no call passphrase yet: run \`bun ${join(DIR, "deploy.ts")} passphrase\` in a terminal`);
  return gaps;
}

/** F45: every call-only secret set to CALLS_OFF, for a Worker said to be texting-only with --calls-off. */
export function callsOffPlan(): SecretPlan {
  // The off-switch goes first: the line stops answering before any of its other secrets changes (review round 3).
  const names = ["TWILIO_AUTH_TOKEN", ...CALL_ONLY_SECRETS.filter(n => n !== "TWILIO_AUTH_TOKEN")];
  return { gaps: [], writes: names.map(name => ({ name, value: CALLS_OFF })) };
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

/** The call voice from bridge-config.json or [da.voices.main], with its ElevenLabs secrets and the pronunciation rules.
 *  Refuses a provider ConversationRelay cannot speak. CALL_VOICE is the plan's last write, so the voice switches only
 *  after everything it needs is in place. */
async function voicePlan(configured?: string): Promise<SecretPlan> {
  let voice = configured;
  if (voice === undefined) {
    try { voice = (JSON.parse(readFileSync(lifeosPath("USER", "RELAY", "state", "bridge-config.json"), "utf8")) as { callVoice?: string }).callVoice } catch { voice = undefined }
  }
  // A Fish call voice was valid until 2026-10-29; it migrates to the DA's ElevenLabs voice instead of failing.
  if (voice?.startsWith("Fish:")) { console.log(`call voice "${voice}" is the retired Fish voice; using the ElevenLabs main voice`); voice = undefined; }
  voice ??= await defaultCallVoice();
  if (!/^Eleven:\S+$/.test(voice)) return { writes: [], gaps: [`call voice "${voice}" is not an ElevenLabs voice (Eleven:<voice id>); fix callVoice in bridge-config.json`] };
  return plan(await elevenPlan(), pronunciationsPlan(), { gaps: [], writes: [{ name: "CALL_VOICE", value: voice }] });
}

/** Everything a calls-on push writes. TWILIO_AUTH_TOKEN is what turns the line on (a Worker answers /voice/ only while it
 *  is not "off"), so it is written last, after every credential, model and the voice it needs (review round 3). */
export async function callsOnPlan(configuredVoice?: string): Promise<SecretPlan> {
  return onSwitchLast(plan(credentialsPlan(), await talkerPlan(), await voicePlan(configuredVoice)));
}
export function onSwitchLast(p: SecretPlan): SecretPlan {
  return { gaps: p.gaps, writes: [...p.writes.filter(w => w.name !== "TWILIO_AUTH_TOKEN"), ...p.writes.filter(w => w.name === "TWILIO_AUTH_TOKEN")] };
}

/** Defaults for a declared secret the live Worker does not have yet and no plan writes. */
const ABSENT_DEFAULTS: Record<string, string> = { CALL_AUDIO: "wav" };

/**
 * Review 2026-12-11: Airlock refuses a deploy whose declared secrets have no value, so a newly declared secret must
 * exist before the code goes out. Only secrets the live Worker LACKS are written here, which changes nothing the
 * running code reads: "off" for every call-only secret (so the line cannot come on before the review), CALL_AUDIO's
 * default, else the plan's own value or a random value nobody holds.
 */
export function absentDeclared(declared: string[], live: Set<string>, planned: SecretWrite[], random: () => string = () => randomBytes(32).toString("hex")): SecretWrite[] {
  const callOnly = new Set<string>(CALL_ONLY_SECRETS);
  // Round 5: a call-only secret is always created "off" here, never with the plan's real value, so nothing before the
  // review can turn the phone line on; the post-review writes do that, with the on-switch last.
  return declared.filter(n => !live.has(n)).map(name =>
    callOnly.has(name) && name !== "CALL_AUDIO" ? { name, value: CALLS_OFF }
      : planned.find(w => w.name === name) ?? { name, value: ABSENT_DEFAULTS[name] ?? random() });
}

/** The secret names the live Worker holds, or null when the account cannot say (then a deploy refuses). */
async function liveSecretNames(): Promise<Set<string> | null> {
  await import("../../TOOLS/LoadSecrets.ts");
  const token = process.env.CLOUDFLARE_API_TOKEN, account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !account) return null;
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${encodeURIComponent(WORKER_NAME)}/secrets`,
    { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!res?.ok) return null;
  const body = await res.json().catch(() => null) as { result?: { name?: unknown }[] } | null;
  if (!Array.isArray(body?.result)) return null;
  return new Set(body.result.map(s => s.name).filter((n): n is string => typeof n === "string"));
}

/**
 * Review 2026-12-11: the order a deploy runs in. Every value is worked out and checked first; then only the declared
 * secrets the live Worker lacks are created; then Airlock reviews and deploys; and only after it passes do the live
 * values change. A refused or failed deploy leaves every secret the running code reads exactly as it was.
 */
export async function runDeploy(d: { plan: SecretPlan; declared: string[]; live: () => Promise<Set<string> | null>; airlock: () => boolean; put: (w: SecretWrite) => boolean }): Promise<number> {
  if (d.plan.gaps.length) { for (const g of d.plan.gaps) console.error(g); console.error("nothing was written; the live Worker is unchanged"); return 1; }
  const live = await d.live();
  if (!live) { console.error(`could not list ${WORKER_NAME}'s secrets on Cloudflare; deploy refused before any write`); return 1; }
  if (!writePlan(absentDeclared(d.declared, live, d.plan.writes), d.put)) return 1;
  if (!d.airlock()) return 1;
  return writePlan(d.plan.writes, d.put) ? 0 : 1;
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

/** F54: one authenticated POST to the Worker's own app-door routes, with the bridge token from the Keychain. */
async function talkBridge(route: "talk-pair-open" | "talk-approve" | "talk-revoke", body?: unknown): Promise<{ status: number; json: Record<string, unknown> } | null> {
  const token = bridgeToken(false);
  if (!token) { console.error("no bridge token in the Keychain"); return null; }
  let inboxUrl: string | undefined;
  try { inboxUrl = (JSON.parse(readFileSync(lifeosPath("USER", "RELAY", "state", "bridge-config.json"), "utf8")) as { linq?: { inboxUrl?: string } }).linq?.inboxUrl; } catch { inboxUrl = undefined; }
  if (!inboxUrl) { console.error("bridge-config.json names no linq.inboxUrl"); return null; }
  const { talkBridgeUrl } = await import("./src/talk-door.ts");
  const res = await fetch(talkBridgeUrl(inboxUrl, route), { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(15_000) })
    .catch(e => { console.error(`request failed: ${String(e).slice(0, 120)}`); return null; });
  if (!res) return null;
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

/** F54: open pairing. For the next ten minutes the app, opened on his phone, is given a number to read to {{DA_NAME}}. */
async function talkPair(): Promise<number> {
  const r = await talkBridge("talk-pair-open");
  if (!r || r.status !== 200) { console.error(`pairing not opened${r ? `: HTTP ${r.status}` : ""}`); return 1; }
  console.log(`pairing open for ${Math.round(Number(r.json.open_for ?? 0) / 60)} minutes`);
  return 0;
}

/** F54 ISC-1377: the approval key the guard checks a phone's Face ID answer against. Written only here, from the answer
 *  to the pairing he approved; a pairing without one removes it, so an older phone's key can never approve. */
export const APPROVE_PIN = () => lifeosPath("USER", "RELAY", "state", "talk-approve-key.json");
export function writeApprovePin(answer: Record<string, unknown>, path: string, now = Date.now()): "pinned" | "removed" {
  const k = answer.approve_key;
  const raw = typeof k === "string" && k.length <= 128 ? Buffer.from(k, "base64") : null;
  if (raw && raw.length === 65 && raw[0] === 4) {
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ approveKey: k, pinnedAt: new Date(now).toISOString() }), { mode: 0o600 });
    renameSync(tmp, path);
    return "pinned";
  }
  rmSync(path, { force: true });
  return "removed";
}

/** F54: approve the number he read off his phone. The key it names becomes the one enrolled phone. */
async function talkApprove(code: string | undefined): Promise<number> {
  const digits = (code ?? "").replace(/\D/g, "");
  if (!/^\d{8}$/.test(digits)) { console.error("usage: deploy.ts talk-approve <the 8 digits the app shows>"); return 1; }
  const r = await talkBridge("talk-approve", { code: digits });
  if (!r) return 1;
  if (r.status === 404) { console.error("no phone is waiting under that number (wrong number, or it ran out)"); return 1; }
  if (r.status !== 200 || r.json.ok !== true) { console.error(`approval refused: HTTP ${r.status}${r.status === 401 ? " (the bridge token was not accepted)" : ""}`); return 1; }
  const pin = writeApprovePin(r.json, APPROVE_PIN());
  console.log(pin === "pinned" ? "phone paired; it can approve held actions with a tap on the card" : "phone paired; it sent no approval key, so it cannot approve held actions");
  return 0;
}

/** F54: shut the app door. The enrolled key is forgotten; a phone talks again only after a new pairing. */
async function talkRevoke(): Promise<number> {
  const r = await talkBridge("talk-revoke");
  if (!r || r.status !== 200) { console.error(`revoke refused${r ? `: HTTP ${r.status}` : ""}`); return 1; }
  rmSync(APPROVE_PIN(), { force: true });
  console.log(`app door shut; ${typeof r.json.ended === "number" ? r.json.ended : 0} open conversation(s) ended`);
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
      // Review 2026-12-10: a missing Twilio token must never switch a live phone line off by accident, so a texting-only
      // deploy says so with --calls-off; and a calls-on deploy pushes the call credentials too, so a Worker that was
      // texting-only (TWILIO_AUTH_TOKEN "off") comes back on with the normal deploy.
      if (!callsOn() && !argv.includes("--calls-off")) { console.error("no TWILIO_AUTH_TOKEN in .env: this deploy would switch the phone line off. For a texting-only Worker run `deploy.ts deploy --calls-off`."); return 1; }
      // Airlock's own flags (--appeal "<why>") pass through untouched.
      const airlock = () => (spawnSync("bun", [AIRLOCK, "deploy", ...argv.slice(1).filter(a => a !== "--calls-off")], { cwd: DIR, stdio: "inherit" }).status ?? 1) === 0;
      // Review 2026-12-11: checked plan first, absent declared secrets next, then Airlock, then the live values (runDeploy).
      return runDeploy({ plan: plan(callsOn() ? await callsOnPlan() : callsOffPlan(), namesPlan()), declared: declaredSecrets(), live: liveSecretNames, airlock, put: putWrite });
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
      // --texting (what LinqSetup runs) pushes only what texting reads and never touches a call secret, whatever .env holds.
      const textingOnly = argv.includes("--texting");
      if (!textingOnly && !callsOn() && !argv.includes("--calls-off")) { console.error("no TWILIO_AUTH_TOKEN in .env: pushing secrets now would switch the phone line off. For a texting-only Worker run `deploy.ts secrets --calls-off`, or `--texting` to leave the call secrets alone."); return 1; }
      const token = bridgeToken(true);
      if (!token) { console.error("could not read or create the bridge token in the Keychain"); return 1; }
      const cfg = JSON.parse(readFileSync(lifeosPath("USER", "RELAY", "state", "bridge-config.json"), "utf8")) as { ownChannels?: { numbers?: string[] }; allowFrom?: string[]; countersignSha256?: string; countersignSalt?: string; callVoice?: string };
      const caller = callHandles(cfg, pinnedAllowFrom());
      const linqKeys = LINQ_KEYS.filter(key => hasEnv(key) || (console.log(`${key}: not in .env yet, skipped`), false));
      const texting: SecretPlan = {
        gaps: caller.ok ? [] : [caller.reason],
        writes: [{ name: "BRIDGE_TOKEN", value: token }, ...(caller.ok ? [{ name: "PRINCIPAL_HANDLES", value: caller.handles.join(",") }] : []), ...linqKeys.map(key => ({ name: key, envKey: key }))],
      };
      // Review 2026-12-11: the whole push is planned and checked before its first write.
      const calls = textingOnly ? { writes: [], gaps: [] } : callsOn() ? await callsOnPlan(cfg.callVoice) : callsOffPlan();
      const p = plan(texting, namesPlan(), calls);
      if (p.gaps.length) { for (const g of p.gaps) console.error(g); console.error("nothing was written; the live Worker is unchanged"); return 1; }
      return writePlan(p.writes) ? 0 : 1;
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
      const p = await voicePlan(v);
      if (p.gaps.length) { for (const g of p.gaps) console.error(g); console.error("nothing was written; CALL_VOICE is as it was"); return 1; }
      return writePlan(p.writes) ? 0 : 1;
    }
    case "audio": {
      // F44: mu-law WAV is the default (ISC-466); "mp3" is the one-step way back if a carrier refuses it.
      const a = argv[1] ?? "";
      if (a !== "wav" && a !== "mp3") { console.error("usage: deploy.ts audio <wav|mp3>"); return 2; }
      return putSecret("CALL_AUDIO", a) ? 0 : 1;
    }
    case "pronunciations": {
      const p = pronunciationsPlan();
      if (p.gaps.length) { for (const g of p.gaps) console.error(g); return 1; }
      return writePlan(p.writes) ? 0 : 1;
    }
    case "token":
      return bridgeToken(false) ? 0 : 1;
    case "call-unlock":
      return callUnlock();
    case "talk-pair":
      return talkPair();
    case "talk-approve":
      return talkApprove(process.argv[3]);
    case "talk-revoke":
      return talkRevoke();
    default:
      console.error("usage: deploy.ts first | deploy | secrets | voice | audio <wav|mp3> | passphrase | pronunciations | token | call-unlock | talk-pair | talk-approve <number> | talk-revoke");
      return 2;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
