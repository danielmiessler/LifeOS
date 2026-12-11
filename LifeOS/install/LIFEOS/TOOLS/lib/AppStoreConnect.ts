/**
 * App Store Connect API calls, signed with the team's API key from the environment
 * (APP_STORE_CONNECT_KEY_PATH, APP_STORE_CONNECT_KEY_ID, APP_STORE_CONNECT_ISSUER_ID).
 * The Apple release tool ships builds with it; Pulse's Apps build reads each app's record id with it
 * (Pulse ISA ISC-1104). Callers load secrets first; the environment is read at call time.
 */
import { readFileSync } from "node:fs";

const API = "https://api.appstoreconnect.apple.com/v1";
const b64url = (b: ArrayBuffer | string) => Buffer.from(typeof b === "string" ? b : new Uint8Array(b)).toString("base64url");
let jwt: { value: string; exp: number } | undefined;

async function token(): Promise<string> {
  const env = process.env;
  const keyPath = (env.APP_STORE_CONNECT_KEY_PATH ?? "").replace(/^~/, env.HOME ?? "");
  const pem = readFileSync(keyPath, "utf8");
  const key = await crypto.subtle.importKey("pkcs8", Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ""), "base64"), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "ES256", kid: env.APP_STORE_CONNECT_KEY_ID, typ: "JWT" }));
  const body = b64url(JSON.stringify({ iss: env.APP_STORE_CONNECT_ISSUER_ID, iat: now, exp: now + 900, aud: "appstoreconnect-v1" }));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}

/** One API call; throws with Apple's error details on a non-2xx answer. */
export async function call(method: string, path: string, data?: unknown): Promise<any> {
  const now = Math.floor(Date.now() / 1000);
  if (!jwt || jwt.exp - now < 60) jwt = { value: await token(), exp: now + 900 };
  const res = await fetch(API + path, { method, headers: { Authorization: `Bearer ${jwt.value}`, "Content-Type": "application/json" }, body: data ? JSON.stringify({ data }) : undefined, signal: AbortSignal.timeout(60_000) });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${JSON.stringify(json.errors?.map((e: any) => e.detail ?? e.title))}`);
  return json;
}

/** The app record whose bundle id is exactly `bundle`, or undefined when the team has none. */
export async function appRecord(bundle: string): Promise<any> {
  const r = await call("GET", `/apps?filter[bundleId]=${encodeURIComponent(bundle)}`);
  return r.data.find((a: any) => a.attributes.bundleId === bundle);
}
