/**
 * AirlockChecks.ts — the pure checks Airlock.ts runs around a deploy, kept here so they can be tested
 * (Airlock.ts acts on import: it reads argv, spawns cf and exits).
 *
 * - `configCode` drops comments from cloudflare.config.ts before any declaration is read. cf compiles
 *   the config, so a commented-out `API_KEY: bindings.secret()` declares nothing and cf deploy deletes
 *   that live secret. The secrets gate counts only active declarations.
 * - `maskConfig` also hides string contents from those reads: `NOTE: bindings.var("API_KEY:
 *   bindings.secret()")` declares no secret. A worker name may use single or double quotes.
 * - `probeOutcome` names the result of the post-deploy ISA probe run. A run that did not finish
 *   (timeout, crash, signal) is not a pass, so it fails the deploy command like a failing probe does.
 */

/**
 * cloudflare.config.ts split into code and literals: every `//` and `/* … *\/` comment is removed, and
 * every string or template literal is replaced in `code` by an opaque placeholder `\u0000<n>\u0000`
 * whose full source text (quotes included) is `literals[n]`. Declarations are read from `code`, so
 * text inside a string (`bindings.var("API_KEY: bindings.secret()")`) can never count as one.
 */
export interface MaskedConfig {
  code: string;
  literals: string[];
}

const PLACEHOLDER = /\u0000(\d+)\u0000/g;

export function maskConfig(src: string): MaskedConfig {
  let code = "";
  const literals: string[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      // An unclosed block comment runs to the end of the file, as it does for the compiler.
      i = end === -1 ? src.length : end + 2;
      code += " ";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== ch) {
        if (src[j] === "\\") j++;
        else if (ch !== "`" && src[j] === "\n") break; // an unterminated quote ends at the line, as in TS
        j++;
      }
      literals.push(src.slice(i, j + 1));
      code += `\u0000${literals.length - 1}\u0000`;
      i = j + 1;
      continue;
    }
    // A raw NUL is not valid TypeScript source; dropping it keeps placeholders unforgeable.
    if (ch !== "\u0000") code += ch;
    i++;
  }
  return { code, literals };
}

/** cloudflare.config.ts with every comment removed; string and template literals are kept whole. */
export function configCode(src: string): string {
  const { code, literals } = maskConfig(src);
  return code.replace(PLACEHOLDER, (_m, n: string) => literals[Number(n)]!);
}

/**
 * The plain value of a quoted literal, or undefined when it is not a closed single- or double-quoted
 * string free of escapes. A template literal, an escape or an unterminated quote is not read: the
 * caller treats undefined as "no literal value", which refuses rather than guesses.
 */
function plainLiteral(literal: string | undefined): string | undefined {
  if (!literal || literal.length < 2) return undefined;
  const quote = literal[0]!;
  if ((quote !== '"' && quote !== "'") || literal[literal.length - 1] !== quote) return undefined;
  const body = literal.slice(1, -1);
  if (body.includes("\\") || body.includes(quote) || body.includes("\n")) return undefined;
  return body;
}

/** Index just past the bracket that closes the one opened at `open`, over masked code; undefined if it never closes. */
function closeOf(code: string, open: number): number | undefined {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i]!;
    if (c === "{" || c === "(" || c === "[") depth++;
    else if (c === "}" || c === ")" || c === "]") { depth--; if (depth === 0) return i + 1; }
  }
  return undefined;
}

/** Depth (over `{ ( [`) of every index in masked code, so a match can be held to the top level of an object body. */
function depths(code: string): number[] {
  const out: number[] = new Array(code.length);
  let d = 0;
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!;
    if (c === "}" || c === ")" || c === "]") d--;
    out[i] = d;
    if (c === "{" || c === "(" || c === "[") d++;
  }
  return out;
}

/**
 * The body of the object cf compiles: the literal passed to `export default defineConfig({ … })` or
 * `export default { … }`. A source with no `export default` at all is read as a bare object body (the
 * fragment form). An `export default` whose object cannot be read (a variable, a call result, an unclosed
 * brace) is undefined: the effective configuration cannot be determined, so nothing is read from it.
 */
function effectiveBody(code: string): string | undefined {
  if (!/\bexport\s+default\b/.test(code)) return code;
  // defineConfig({ ... }), a bare object, or a factory of the mode that returns an object literal:
  // defineConfig(({ mode }) => ({ ... })). A factory with a block body is still unreadable.
  const m = /\bexport\s+default\s+(?:defineConfig\s*\(\s*(?:(?:\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\(\s*)?)?\{/.exec(code);
  if (!m) return undefined;
  const open = m.index + m[0].length - 1;
  const end = closeOf(code, open);
  return end === undefined ? undefined : code.slice(open + 1, end - 1);
}

/**
 * The inner body of the object at top-level key `key` in `body`. Exactly one top-level occurrence is
 * required: none, a duplicate (the runtime keeps the last, a reader could pick either), or a value that is
 * not an object literal is undefined.
 */
function topLevelObject(body: string, key: string, literals: string[]): string | undefined {
  const d = depths(body);
  const hits: number[] = [];
  const re = /(?:(?<![\w$])([A-Za-z_$][\w$]*)|\u0000(\d+)\u0000)\s*:\s*/g;
  for (const m of body.matchAll(re)) {
    if (d[m.index!] !== 0) continue;
    const name = m[1] ?? plainLiteral(literals[Number(m[2])]);
    if (name !== key) continue;
    hits.push(m.index! + m[0].length);
  }
  if (hits.length !== 1 || body[hits[0]!] !== "{") return undefined;
  const end = closeOf(body, hits[0]!);
  return end === undefined ? undefined : body.slice(hits[0]! + 1, end - 1);
}

/**
 * The worker name the effective config declares (`worker: { … name: "<worker>" }`, single- or double-quoted),
 * read from the default-exported object's top-level `worker` key only, or undefined.
 */
export function configWorkerName(config: string): string | undefined {
  const { code, literals } = maskConfig(config);
  const body = effectiveBody(code);
  const worker = body === undefined ? undefined : topLevelObject(body, "worker", literals);
  if (worker === undefined) return undefined;
  const d = depths(worker);
  const names = [...worker.matchAll(/(?<![\w$])name\s*:\s*\u0000(\d+)\u0000/g)].filter((m) => d[m.index!] === 0);
  if (names.length !== 1) return undefined;
  return plainLiteral(literals[Number(names[0]![1])]) || undefined;
}

/**
 * The worker name a config computes (`name: site.worker` read from a private settings file), found by letting bun
 * evaluate cloudflare.config.ts in a child process, exactly as cf does when it compiles the config to deploy. Used only
 * when `configWorkerName` finds no literal; a config that fails to load, times out, or yields anything but a valid
 * Worker name gives undefined, so the secrets check still refuses it. Evaluating the config also handles
 * Worker names read from a separate configuration file.
 */
export function evaluatedWorkerName(cwd: string): string | undefined {
  const script = "const m = await import(process.cwd() + '/cloudflare.config.ts'); const n = m.default?.worker?.name; process.stdout.write(typeof n === 'string' ? n : '');";
  const r = Bun.spawnSync(["bun", "-e", script], { cwd, stdout: "pipe", stderr: "pipe", timeout: 20_000 });
  if (r.exitCode !== 0) return undefined;
  const name = r.stdout.toString().trim();
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(name) ? name : undefined;
}

const SECRET_NAME = /^[A-Z][A-Z0-9_]*$/;

/**
 * The secret names the effective config declares as `NAME: bindings.secret()` (or `"NAME": bindings.secret()`)
 * at the top level of the default-exported object's `env`, read from code only: a declaration in a string literal,
 * in an unused object, or nested deeper is not one. An env that cannot be read safely yields
 * no names, so every live secret counts as undeclared and the gate refuses rather than over-counts.
 */
export function declaredSecretNames(config: string): string[] {
  const { code, literals } = maskConfig(config);
  const body = effectiveBody(code);
  if (body === undefined) return [];
  // cf's config puts env at the top level or inside worker; both are read.
  const worker = topLevelObject(body, "worker", literals);
  const names: string[] = [];
  for (const env of [topLevelObject(body, "env", literals), worker === undefined ? undefined : topLevelObject(worker, "env", literals)]) {
    if (env !== undefined) names.push(...secretsIn(env, literals));
  }
  return names;
}

function secretsIn(env: string, literals: string[]): string[] {
  const d = depths(env);
  const names: string[] = [];
  for (const m of env.matchAll(/(?:(?<![\w$])([A-Z][A-Z0-9_]*)|\u0000(\d+)\u0000)\s*:\s*bindings\.secret\(\)/g)) {
    if (d[m.index!] !== 0) continue;
    const name = m[1] ?? plainLiteral(literals[Number(m[2])]);
    if (name && SECRET_NAME.test(name)) names.push(name);
  }
  return names;
}

/**
 * The post-deploy ISA probe result from Bunker's exit: only 0 passes. 2 (manual or gated rows awaiting
 * evidence) is unresolved, never a pass: it is `fail: probes unresolved (…)` until the evidence is complete
 *. 1 is `fail (<n>)`, and anything else (a timeout's null status, a crash, a signal)
 * is `fail: probes did not finish (…)`. Every non-pass starts with "fail", which is what the
 * deploy command's final gate reads.
 */
/** Bunker exit 2: no row failed, and manual or gated rows await evidence. Airlock reports it live and unverified, never a pass and never exit 10 (Airlock ISC-68). */
export const PROBES_AWAITING_EVIDENCE = "fail: probes unresolved (manual or gated rows await evidence; complete them and rerun)";

export function probeOutcome(status: number | null, signal: string | null, failing: number, summary?: string): string {
  if (status === 0) return "pass";
  // Bunker also exits 2 on a usage error, which runs nothing and prints no summary line: that is unresolved, never live-and-fine.
  if (status === 2) return failing === 0 && summary !== "" ? PROBES_AWAITING_EVIDENCE : "fail: probes unresolved (bunker exited 2 with no summary or with failing rows; rerun the ISA probes)";
  if (status === 1) return `fail (${failing})`;
  return `fail: probes did not finish (${status !== null ? `exit ${status}` : signal ? `signal ${signal}` : "timeout"})`;
}

/**
 * Airlock's exit code when the upload went live but a check after it failed (secrets lost, ISA probes, social
 * card). It differs from 2, which every refusal before the upload uses, so a deploy script can still run its
 * post-deploy steps for the version that is already live, such as a cache purge, and then fail. Origin:
 * a failing probe on a site skipped the purge that keeps browsers from caching blank pages.
 */
export const DEPLOYED_BUT_CHECK_FAILED = 10;

/** Airlock's own exit for cf's exit `code`: a cf failure that happens to be 10 reads as 1, so 10 always means "live". */
/**
 * Verify a Cloudflare resource is gone after deletion (Verification rule 6). For a cf call whose
 * verb is `delete`, run the matching `get` for the same resource, with confirmation flags dropped;
 * null when the call is not a delete.
 */
export function deleteVerifyCall(args: string[]): string[] | null {
  const i = args.indexOf("delete");
  if (i < 1) return null;
  // Help and dry-run calls delete nothing, so there is nothing to verify (ISC-269).
  if (args.some((a) => a === "--help" || a === "-h" || a === "--dry-run")) return null;
  return [...args.slice(0, i), "get", ...args.slice(i + 1)].filter((a) => a !== "--force" && a !== "-f" && a !== "-y" && a !== "--yes" && a !== "-q");
}
/** The resource a verify call asks about: the first positional after `get`. */
export function verifyTarget(call: string[]): string | null {
  const i = call.indexOf("get");
  const id = i >= 0 ? call[i + 1] : undefined;
  if (id && !id.startsWith("-")) return id;
  // A zone is the one resource cf names by a flag rather than a positional (ISC-270). Elsewhere a flag such as
  // `dns records delete --zone-id` names the parent, and a 404 on the parent must never read as the child gone.
  return call[0] === "zones" && i === 1 ? zoneFlagValue(call) : null;
}
function zoneFlagValue(call: string[]): string | null {
  for (let k = 0; k < call.length; k++) {
    const a = call[k]!;
    if (a === "--zone" || a === "-z" || a === "--zone-id") { const v = call[k + 1]; return v && !v.startsWith("-") ? v : null; }
    const m = a.match(/^--zone(?:-id)?=(.+)$/);
    if (m) return m[1]!;
  }
  return null;
}
/**
 * What the authority says after a delete: still-there (the get succeeds), gone (an HTTP 404 that names this resource),
 * or unknown. A bare "not found" is never proof: "command not found" or a wrong zone would read as a delete that took.
 */
export function deleteOutcome(code: number, output: string, resourceId: string | null): "gone" | "still-there" | "unknown" {
  if (code === 0) return "still-there";
  if (resourceId === null) return "unknown";
  if (/\b404\b/.test(output) && output.includes(resourceId)) return "gone";
  // Cloudflare can return 400 with error 1001 for a missing zone (ISC-270). The delete for this ID
  // already succeeded, so this code proves absence only on that exact zone lookup.
  // The same code for a sub-resource or another ID leaves the outcome unknown.
  const zonePath = new RegExp(`HTTP /zones/${resourceId}(?![\\w/])`);
  if (/^[0-9a-f]{32}$/.test(resourceId) && output.includes("[1001]") && output.includes("Invalid zone identifier") && zonePath.test(output)) return "gone";
  return "unknown";
}

export function cfExitForCaller(code: number): number {
  return code === DEPLOYED_BUT_CHECK_FAILED ? 1 : code;
}

/**
 * The result of the post-deploy SocialCard run, as the deploy ledger and the final gate read it.
 * Every non-pass starts with "fail" except the two honest "nothing to check" outcomes, so the gate still
 * blocks. Exit 4 is a run that finished: a skipped target was not declared, so it names that, not a crash.
 */
export function socialCardOutcome(status: number | null, signal: string | null): string {
  if (status === 0) return "pass";
  if (status === 1) return "fail";
  if (status === 3) return "no shareable page (every page skipped)";
  if (status === 4) return "fail: skipped target not declared (add socialCardSkip or --allow-skip)";
  return `fail: check did not finish (${status !== null ? `exit ${status}` : signal ? `signal ${signal}` : "timeout"})`;
}

/** Cloudflare throttled the account (code 971 or HTTP 429). */
export const THROTTLED = /\[971\]|429 Too Many Requests/;
/** The connection to Cloudflare dropped or an edge answered with a gateway error: a blip, not a bad build. */
const NETWORK_DROP = /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|UND_ERR_[A-Z_]+|502 Bad Gateway|503 Service Unavailable|504 Gateway Time-?out/;

/**
 * Why a failed cf run is worth running again, or null when it is not. A throttle retries any verb.
 * A dropped connection retries only a deploy: a deploy re-uploads the same build and at worst makes one
 * more version, while a write verb (d1 execute, kv put, secret put) may have landed before the drop and
 * must never run twice (a deploy can die on `fetch failed` mid-upload).
 */
export function retryReason(output: string, isDeploy: boolean): "throttled" | "network" | null {
  if (THROTTLED.test(output)) return "throttled";
  if (isDeploy && NETWORK_DROP.test(output)) return "network";
  return null;
}

// The pinned cf help tree supplies these paths. The permission prompt covers
// confirm-only deletes. Dependency overrides always require an explicit flag.
export const DELETE_FORCE = {
  "confirm-only": `
account-tags delete
accounts applications delete
accounts billing payment-methods delete
accounts delete
accounts members delete
accounts subscriptions delete
accounts tokens delete
acm custom-trust-store delete
addressing address-maps accounts delete
addressing address-maps delete
addressing address-maps ips delete
addressing address-maps zones delete
addressing prefixes bgp-prefixes delete
addressing prefixes delegations delete
addressing prefixes delete
addressing prefixes service-bindings delete
addressing regional_hostnames delete
ai finetunes delete
ai-gateway custom-domains delete
ai-gateway custom-providers delete
ai-gateway dynamic-routing delete
ai-gateway gateways delete
ai-gateway gateways providers delete
ai-gateway logs delete
ai-search delete
ai-search items delete
ai-search namespace delete
ai-search tokens delete
alerting destinations pagerduty delete
alerting destinations webhooks delete
alerting policies delete
alerting silences delete
api-security schema-validation schemas delete
api-security schema-validation settings operations delete
api-security token-validation configurations delete
api-security token-validation rules delete
api-security vulnerability-scanner credential-sets credentials delete
api-security vulnerability-scanner credential-sets delete
api-security vulnerability-scanner scans delete
api-security vulnerability-scanner target-environments delete
artifacts namespaces delete
artifacts namespaces repos delete
billing profiles delete
botnet-feed configs asn delete
brand-protection logos delete
browser-run crawl delete
browser-run devtools browser delete
builds deploy-hooks delete
builds repos connections delete
builds tokens delete
builds triggers delete
builds triggers environment-variables delete
builds workers delete
cache origin-cloud-regions delete
cache settings smart-tiered-cache delete
cache settings variants delete
client-certificates delete
client-side-security policies delete
cloudforce-one credential-monitor domains delete
cloudforce-one events dataset delete
cloudforce-one events dataset groups delete
cloudforce-one events dataset groups members delete
cloudforce-one events dataset indicators delete
cloudforce-one events dataset indicators relationships delete
cloudforce-one events dataset permissions delete
cloudforce-one events delete delete
cloudforce-one events queries delete
cloudforce-one events tags categories delete
cloudforce-one events tags delete
cloudforce-one events tags relationships delete
cloudforce-one priority-intelligence delete
cloudforce-one priority-intelligence interests delete
cloudforce-one requests assets delete
cloudforce-one requests delete
cloudforce-one requests message delete
cloudforce-one requests priority delete
cloudforce-one rules delete
cloudforce-one rules email delete
cloudforce-one rules exemptions delete
cloudforce-one scans config delete
cloudforce-one threat-events categories delete
cloudforce-one threat-events event-tags delete
cloudforce-one threat-events relate delete
cloudforce-one threat-signals curated-feeds delete
cloudforce-one threat-signals feeds delete
cloudforce-one threat-signals skills delete
connectors delete
containers applications delete
containers images delete
containers registries delete
content-scan expressions delete
custom-certificates delete
custom-csrs delete
custom-hostnames certificate-pack certificates delete
custom-hostnames delete
custom-hostnames fallback-origin delete
custom-nameservers delete
d1 delete
diagnostics endpoint-healthchecks delete
dls regional_services prefix_bindings delete
dns dnssec delete
dns records delete
dns settings account views delete
dns zone-transfers acls delete
dns zone-transfers incoming delete
dns zone-transfers outgoing delete
dns zone-transfers peers delete
dns zone-transfers tsigs delete
dns-firewall delete
email-routing addresses delete
email-routing rules delete
email-security allow-policies delete
email-security block-senders delete
email-security content-policies delete
email-security domains delete
email-security impersonation-registry delete
email-security investigate bulk delete
email-security sending-domain-restrictions delete
email-security trusted-domains delete
email-security url-ignore-patterns delete
email-sending subdomains delete
email-sending suppressions delete
fieldExtractors delete
firewall access-rules delete
firewall lockdowns delete
firewall ua-rules delete
flagship apps delete
flagship apps flags delete
healthchecks delete
healthchecks previews delete
hostnames settings tls delete
hyperdrive delete
iam resource-groups delete
iam sso delete
iam user-groups delete
iam user-groups members delete
images delete
images import delete
images import sources delete
images keys delete
images variants delete
intel indicator-feeds permissions delete
intel sinkholes delete
intel sinkholes ingresses delete
keyless-certificates delete
kv bulk delete
kv keys delete
kv namespaces delete
leaked-credential-checks detections delete
load-balancers account delete
load-balancers monitor-groups delete
load-balancers monitors delete
load-balancers pools delete
logos delete
logpush account-jobs delete
logpush transformers delete
logs control cmb config delete
logs datasets delete
magic-cloud-networking catalog-syncs delete
magic-cloud-networking cloud-integrations delete
magic-network-monitoring configs delete
magic-network-monitoring rules delete
magic-transit advanced-tcp-protection configs prefixes delete
magic-transit apps delete
magic-transit bgp-filter-profiles delete
magic-transit cf1-sites delete
magic-transit cf1-sites ramps delete
magic-transit gre-tunnels delete
magic-transit ipsec-tunnels delete
magic-transit pcaps ownership delete
magic-transit redundancy-groups delete
magic-transit routes delete
magic-transit sites acls delete
magic-transit sites app-configuration delete
magic-transit sites delete
magic-transit sites lans delete
magic-transit sites netflow-config delete
magic-transit sites wans delete
managed-transforms delete
mcp portals delete
mcp servers delete
mesh nodes delete
mtls-certificates delete
network routes cidr delete
network routes hostname delete
network subnets warp delete
network virtual-networks delete
network-interconnects cnis delete
network-interconnects interconnects delete
oauth-clients delete
observability destinations delete
observability issues automations delete
observability queries delete
observability tracing rules delete
observability tracing settings delete
organization delete
organization member delete
origin-ca-certificates delete
origin-tls-client-auth hostname-certificates delete
origin-tls-client-auth zone-certificates delete
page-rules delete
pages projects delete
pages projects deployments tails delete
pages projects domains delete
pay-per-crawl crawler stripe delete
pay-per-crawl publisher stripe delete
pipelines delete
pipelines sinks delete
pipelines streams delete
queries delete
queues consumers delete
queues delete
queues subscriptions delete
r2 buckets cors delete
r2 buckets delete
r2 buckets domains custom delete
r2 buckets event-notifications delete
r2 buckets locks delete
r2 buckets sippy delete
r2 objects delete
r2 super-slurper jobs delete
r2-data-catalog delete
realtime kit meetings participants delete
realtime kit presets delete
realtime kit webhooks delete
realtime moq relays delete
realtime moq relays tokens delete
realtime sfu apps delete
realtime turn keys delete
resource-sharing delete
resource-sharing excluded-recipients delete
resource-sharing recipients delete
resource-sharing resources delete
rules lists delete
rules lists items delete
rulesets account-rulesets delete
rulesets account-rulesets rules delete
rulesets account-rulesets versions delete
rum rules delete
rum site-info delete
scim groups delete
scim users delete
secrets-store secrets delete
security-txt delete
smart-shield health-checks delete
snippets delete
snippets rules delete
spectrum apps delete
speed pages tests delete
speed schedule delete
ssl certificate-packs delete
stream keys delete
stream live-inputs delete
stream live-inputs outputs delete
stream videos audio-tracks delete
stream videos captions language delete
stream videos delete
stream videos downloads delete
stream watermarks delete
stream webhooks delete
tenant-custom-nameservers delete
tunnels delete
turnstile widgets delete
url-normalization delete
user firewall access-rules delete
user load-balancers monitors delete
user load-balancers pools delete
user memberships delete
user subscriptions delete
user tokens delete
vectorize delete
vectorize metadata-index delete
waiting-rooms delete
waiting-rooms events delete
waiting-rooms rules delete
web-assets labels user delete
web-assets operations delete
web-assets operations labels delete
web3 hostnames delete
web3 hostnames ipfs-universal-paths content-lists entries delete
workers deployments delete
workers secrets delete
workers versions delete
workers-for-platforms dispatch-namespaces delete
workers-vpc services delete
workflows delete
workflows instances delete
zero-trust access applications cas delete
zero-trust access applications delete
zero-trust access applications policies delete
zero-trust access bookmarks delete
zero-trust access certificates delete
zero-trust access custom-pages delete
zero-trust access gateway-ca delete
zero-trust access groups delete
zero-trust access idp-federation-grants delete
zero-trust access policies delete
zero-trust access service-tokens delete
zero-trust access tags delete
zero-trust access targets delete
zero-trust access users delete
zero-trust casb integrations delete
zero-trust casb policies delete
zero-trust casb webhooks delete
zero-trust devices delete
zero-trust devices deployment-groups delete
zero-trust devices ip-profiles delete
zero-trust devices networks delete
zero-trust devices posture integrations delete
zero-trust devices posture rules delete
zero-trust devices profiles custom delete
zero-trust devices registrations delete
zero-trust devices settings delete
zero-trust dex rules delete
zero-trust dex tests delete
zero-trust dlp custom-prompt-topics delete
zero-trust dlp data-classes delete
zero-trust dlp data-tag-categories delete
zero-trust dlp data-tags delete
zero-trust dlp datasets delete
zero-trust dlp document-fingerprints delete
zero-trust dlp email rules delete
zero-trust dlp entries delete
zero-trust dlp profiles custom delete
zero-trust dlp sensitivity-groups delete
zero-trust dlp sensitivity-levels delete
zero-trust dlp settings delete
zero-trust gateway certificates delete
zero-trust gateway lists delete
zero-trust gateway locations delete
zero-trust gateway pacfiles delete
zero-trust gateway proxy-endpoints delete
zero-trust gateway rules delete
zero-trust identity-providers delete
zero-trust risk-scoring integrations delete
zero-trust users mfa authenticators delete
zones delete
zones holds delete
zones origin-tls-compliance-modes delete
zones subscriptions delete
`.trim().split("\n"),
  "dependency-override": `
magic-cloud-networking on-ramps delete
pages projects deployments delete
workers delete
workers-for-platforms dispatch-namespaces scripts delete
`.trim().split("\n"),
  "no-force": `
auth delete
logpush account-validate destination delete
zero-trust access targets bulk delete
`.trim().split("\n"),
} satisfies Record<string, readonly string[]>;

const CONFIRM_ONLY_FORCE = new Set(DELETE_FORCE["confirm-only"]);
const GLOBAL_VALUE_FLAGS = new Set(["--zone", "-z", "--profile", "--mode", "-m", "--persist-to"]);

export function withConfirmForce(args: readonly string[]): string[] {
  const out = [...args];
  const separator = out.indexOf("--");
  const options = separator < 0 ? out : out.slice(0, separator);
  if (options.some((a) => /^(?:--(?:no-)?force|-f|--help|-h)(?:=|$)/.test(a))) return out;
  const path: string[] = [];
  for (let i = 0; i < options.length; i++) {
    const word = options[i]!;
    if (GLOBAL_VALUE_FLAGS.has(word)) { i++; continue; }
    if (word.startsWith("-")) continue;
    path.push(word);
    if (!CONFIRM_ONLY_FORCE.has(path.join(" "))) continue;
    out.splice(options.length, 0, "--force");
    break;
  }
  return out;
}


/** One deploy-ledger row, as far as ISC-70 reads it. */
type LiveLedgerRow = { worker?: string; cfExit?: number; head?: string; stage?: { rolledBack?: { restored?: boolean } | null } | null };

/**
 * The commit live on `worker` now (ISC-70): the head of its newest ledger row that deployed (cf exit 0) and was not
 * rolled back. Waived or unreviewed deploys count, because they serve all the same. Null when the Worker has none.
 */
export function currentLiveHead(ledgerText: string, worker: string): string | null {
  const lines = ledgerText.trimEnd().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const r = JSON.parse(lines[i]!) as LiveLedgerRow;
      if (r.worker === worker && r.cfExit === 0 && typeof r.head === "string" && /^[0-9a-f]{40}$/.test(r.head) && !r.stage?.rolledBack?.restored) return r.head;
    } catch { /* a partial line */ }
  }
  return null;
}

/** The git questions ISC-70 asks of the deploy checkout; Airlock answers them with git, the tests with a temp repo. */
export type LiveGit = { inRepo: () => boolean; has: (sha: string) => boolean; fetch: () => void; isAncestor: (sha: string) => boolean };

/**
 * ISC-70: a deploy whose HEAD does not contain the commit live on its Worker would take that release down, so it stops
 * before any slow work. A checkout outside git, or a Worker with no recorded live deploy, has nothing to compare and passes.
 */
export function containsLiveOutcome(live: string | null, worker: string, git: LiveGit): { ok: true } | { ok: false; error: string } {
  if (!live || !git.inRepo()) return { ok: true };
  if (!git.has(live)) git.fetch();
  if (git.has(live) && git.isAncestor(live)) return { ok: true };
  return { ok: false, error: `deploy stopped: HEAD does not contain ${live.slice(0, 9)}, the commit live on ${worker} now, so this build would take that release down. Nothing was uploaded. Bring this checkout up to date (git fetch, then merge or rebase origin/main) and deploy again; to go back to an older version on purpose, roll back with \`workers deployments create\`.` };
}

/** The one Cloudflare ruleset phase Airlock admits: the zone's Single Redirect rules (public #3084). */
export const REDIRECT_PHASE = "http_request_dynamic_redirect";

/**
 * Why Airlock refuses a `rulesets` call, or null for the one admitted shape:
 * `rulesets account-rulesets phases get|update http_request_dynamic_redirect` with the zone named on the call
 * (`-z <zone>`, `--zone <zone>` or `--zone=<zone>`). The zone is never taken from CLOUDFLARE_ZONE_ID, since
 * without -z cf addresses the account-level ruleset. An empty or ambiguous zone flag refuses. `update` replaces
 * every rule in the phase, so the caller reads with `get` first.
 */
export function rulesetsRefusal(args: readonly string[]): string | null {
  const admitted = args[1] === "account-rulesets" && args[2] === "phases"
    && (args[3] === "get" || args[3] === "update") && args[4] === REDIRECT_PHASE;
  if (!admitted) {
    return `rulesets is limited to "account-rulesets phases get|update ${REDIRECT_PHASE} -z <zone>" (got "${args.slice(1, 5).join(" ")}").`;
  }
  const zones: string[] = [];
  const rest = args.slice(5);
  for (let k = 0; k < rest.length; k++) {
    const a = rest[k]!;
    if (a === "-z" || a === "--zone") {
      const v = rest[k + 1];
      if (!v || v.startsWith("-") || !v.trim()) return zoneMissing();
      zones.push(v);
      k++;
      continue;
    }
    const m = a.match(/^--zone=(.*)$/);
    if (m) {
      if (!m[1]!.trim()) return zoneMissing();
      zones.push(m[1]!);
    }
  }
  return zones.length ? null : zoneMissing();
}

function zoneMissing(): string {
  return `rulesets needs the zone on the call: add -z <zone> (a zone is never taken from the environment, and an account-level ruleset is refused).`;
}
