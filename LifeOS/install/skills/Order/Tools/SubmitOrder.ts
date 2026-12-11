#!/usr/bin/env bun
/** Gated wrapper for dd-cli. Existing purchase review, ceilings, and the CLI's
 * own Proceed? prompt still apply. Direct dd-cli execution is outside this wrapper.
 * Usage: SubmitOrder.ts <request.json> --issue-confirmation
 *        SubmitOrder.ts <request.json> --confirmation-token <principal-echo>
 *        SubmitOrder.ts <request.json> --standing   (the principal's standing approval: home address, default card, total
 *        with tip at or under the "Standing approval ceiling" line in Config.md; no token, and dd-cli runs with --yes)
 * Request: {cartUuid, tipCents, amountUsd, card, address, intent}.
 * The preview, account addresses and payment methods are re-read and bound to the token; amountUsd must equal the
 * preview total, address must be the account's default address id, and card must name the default card's last four.
 */
import { issue, requireConfirmation, probeConfirmation } from "../../../LIFEOS/TOOLS/Confirm.ts";
import { getClaudeDir } from "../../../LIFEOS/TOOLS/Paths.ts";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Spending ceiling used when Config.md names none. Config.md may set a different standing ceiling. */
export const DEFAULT_CEILING_USD = 75;
const CONFIG = join(getClaudeDir(), "LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Order/Config.md");

/**
 * The per-order ceiling in USD. Reads the line "Per-order ceiling: $N" from Config.md; a missing line keeps the safe default,
 * and a line that names a ceiling this tool cannot parse as a positive number is an error, never a silent fallback.
 * A missing Config.md is an error: the skill is not set up (see Setup.md).
 */
export function orderCeilingUsd(configPath = CONFIG): number {
  if (!existsSync(configPath)) throw new Error(`No order config at ${configPath}; set the skill up first (see Setup.md).`);
  const line = readFileSync(configPath, "utf8").split("\n").find((l) => /per-order ceiling/i.test(l));
  if (!line) return DEFAULT_CEILING_USD;
  const m = line.match(/\$\s?(\d+(?:\.\d+)?)/);
  const n = m ? Number(m[1]) : NaN;
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Config.md names a per-order ceiling this tool cannot read: "${line.trim()}". Write it as "Per-order ceiling: $75".`);
  return n;
}

/**
 * The standing-approval ceiling in USD: orders the principal asked for that go to the home address on the default card are
 * placed without a confirmation token up to this total, tip included (the principal's standing approval). Reads the line
 * "Standing approval ceiling: $N" from Config.md; with no such line there is no standing approval and the result is 0.
 * It can never exceed the per-order ceiling.
 */
export function standingCeilingUsd(configPath = CONFIG): number {
  if (!existsSync(configPath)) return 0;
  const line = readFileSync(configPath, "utf8").split("\n").find((l) => /standing approval ceiling/i.test(l));
  const n = Number(line?.match(/\$\s?(\d+(?:\.\d+)?)/)?.[1] ?? NaN);
  return Number.isFinite(n) && n > 0 ? Math.min(n, orderCeilingUsd(configPath)) : 0;
}

/** The home address id from Config.md's "Home address id" line (the first backticked number), or null. */
export function homeAddressId(configPath = CONFIG): string | null {
  if (!existsSync(configPath)) return null;
  const line = readFileSync(configPath, "utf8").split("\n").find((l) => /home address id/i.test(l));
  return line?.match(/`([\w-]+)`/)?.[1] ?? null;
}

const USD_AMOUNT = String.raw`\$?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?`;
const JSON_USD_KEYS = /^(?:grand[_ ]?)?total(?:_?usd)?$/i;
const JSON_CENTS_KEYS = /^(?:grand_?)?total_?cents$/i;
const JSON_AMOUNT = new RegExp(`^${USD_AMOUNT}$`);
const TEXT_TOTAL = /^[ \t]*(?:(?:grand|order)[ \t]+total\b|total(?:[ \t]+before[ \t]+tip\b|[ \t]*\(USD\))|total(?=[ \t]*(?:[:=$\d]|$)))[ \t]*(?:[:=][ \t]*)?/i;
const TEXT_AMOUNT = new RegExp(String.raw`^${USD_AMOUNT}(?=[ \t]*(?:USD[ \t]*)?$)`, "i");

function dollarAmount(match: RegExpMatchArray | null): number {
  return match ? Number(`${match[1]!.replace(/,/g, "")}.${match[2] ?? "0"}`) : NaN;
}

/** Read totals at the root of each JSON object and in its documented quote object. */
function readJsonTotals(preview: string, record: (amount: number) => boolean): boolean {
  const starts = /^[ \t]*[{\[]/gm;
  const tokens = /("(?:\\.|[^"\\])*")([ \t\r\n]*:)?|[{}\[\]]/g;
  const scalar = /\s*("(?:\\.|[^"\\])*"|[^,}\]\s]+)(?=\s*[,}\]])/y;
  const quoteObject = /\s*\{/y;
  for (let start = starts.exec(preview); start; start = starts.exec(preview)) {
    const root = starts.lastIndex - 1;
    const scopes: Array<"root" | "quote" | "nested"> = [];
    let quoteStart = -1;
    tokens.lastIndex = root;
    let token: RegExpExecArray | null;
    while ((token = tokens.exec(preview))) {
      const [raw, name, colon] = token;
      if (raw === "{" || raw === "[") {
        scopes.push(raw === "{" && token.index === root ? "root" : token.index === quoteStart ? "quote" : "nested");
      } else if (raw === "}" || raw === "]") {
        scopes.pop();
        if (!scopes.length) break;
      } else if (colon && scopes.at(-1) !== "nested") {
        const key = parsed(name!);
        if (typeof key !== "string") return false;
        if (key === "quote" && scopes.at(-1) === "root") {
          quoteObject.lastIndex = tokens.lastIndex;
          quoteStart = quoteObject.test(preview) ? quoteObject.lastIndex - 1 : -1;
          continue;
        }
        const cents = JSON_CENTS_KEYS.test(key);
        if (!cents && !JSON_USD_KEYS.test(key)) continue;
        // Preserve the numeric spelling so exponent notation and fractions of a cent fail closed.
        scalar.lastIndex = tokens.lastIndex;
        const value = scalar.exec(preview)?.[1];
        const amount = value?.startsWith('"') ? parsed(value) : value;
        if (typeof amount !== "string") return false;
        if (cents) {
          const integer = /^\d+$/.test(amount) ? Number(amount) : NaN;
          if (!Number.isSafeInteger(integer) || !record(integer / 100)) return false;
        } else if (!record(dollarAmount(amount.match(JSON_AMOUNT)))) return false;
      }
    }
    if (!token || !parsed(preview.slice(root, tokens.lastIndex))) return false;
    starts.lastIndex = tokens.lastIndex;
  }
  return true;
}

/** Read the highest grand total in the provider preview. An unreadable grand total blocks the order. */
export function previewTotalUsd(preview: string): number | null {
  let found: number | null = null;
  const record = (n: number) => {
    if (!Number.isFinite(n) || n < 0) return false; // $0 is a real total when credits cover the order (2026-12-05)
    found = found === null ? n : Math.max(found, n);
    return true;
  };
  if (!readJsonTotals(preview, record)) return null;
  for (const line of preview.split("\n")) {
    const field = line.match(TEXT_TOTAL);
    if (field && !record(dollarAmount(line.slice(field[0].length).trimEnd().match(TEXT_AMOUNT)))) return null;
  }
  return found;
}

/** Every object in a provider JSON payload, depth first, so a field is found under `structuredContent` or any wrapper. */
function objects(v: unknown, out: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(v)) for (const x of v) objects(x, out);
  else if (v && typeof v === "object") { out.push(v as Record<string, unknown>); for (const x of Object.values(v)) objects(x, out); }
  return out;
}
function parsed(text: string): unknown { try { return JSON.parse(text); } catch { return null; } }

/**
 * A provider JSON payload with its per-call metadata removed, for binding to a confirmation token. `address list` carries
 * a `trace_id` and a `timestamp` that change on every call, so binding the raw text made every token fail its echo
 * (2026-11-27). Everything else stays bound; text that is not a JSON object is bound as it is.
 */
export function stable(json: string): string {
  const v = parsed(json);
  if (!v || typeof v !== "object" || Array.isArray(v)) return json.trim();
  const { trace_id: _t, timestamp: _s, ...rest } = v as Record<string, unknown>;
  return JSON.stringify(rest);
}

/**
 * The id of the account-wide default delivery address from `address list` JSON, or null when exactly one entry is not
 * marked `is_default`. `order submit` has no address flag, so this is where the order goes; null means the wrapper refuses.
 */
export function defaultAddressId(json: string): string | null {
  const hits = objects(parsed(json)).filter((o) => o.is_default === true);
  if (hits.length !== 1) return null;
  const id = hits[0]!.address_id ?? hits[0]!.id;
  return typeof id === "string" || typeof id === "number" ? String(id) : null;
}

/**
 * The last four digits of the card `order submit` charges, from `payment-method list` JSON: the entry named by
 * `default_payment_method_id`, or the one marked `is_default`. dd-cli v0.2.6+ lists cards as `{card_id, display_name:
 * "Visa ending in 4242", is_default, is_expired}`, so the last four are read from `display_name` when no `last4` field
 * exists. Null when it cannot be told; the wrapper then refuses.
 */
export function defaultCardLast4(json: string): string | null {
  const all = objects(parsed(json));
  const defId = all.find((o) => o.default_payment_method_id != null)?.default_payment_method_id;
  const nameLast4 = (o: Record<string, unknown>) => String(o.display_name ?? "").match(/ending in (\d{4})\b/i)?.[1];
  const cards = all.filter((o) => o.last4 != null || o.last_four != null || nameLast4(o) != null);
  const card = defId != null ? cards.find((o) => String(o.id ?? o.payment_method_id ?? o.card_id) === String(defId)) : cards.filter((o) => o.is_default === true).at(0);
  const last4 = String(card?.last4 ?? card?.last_four ?? (card ? nameLast4(card) : "") ?? "");
  return /^\d{4}$/.test(last4) ? last4 : null;
}

type Request = { cartUuid: string; tipCents: number; amountUsd: number; card: string; address: string; intent: string };
/** dryRun: on the standing path, run every check against the live provider and stop before the submit (exit 0).
 *  onOutput: on the standing path, run the submit with --json-output and hand its stdout over (it is also printed). */
export type SubmitOptions = { dryRun?: boolean; onOutput?: (stdout: string) => void; beforeSubmit?: () => void };
/** With onOutput, a non-zero dd-cli submit exit comes back as PROVIDER_EXIT + its code, so it is never read as a gate refusal. */
export const PROVIDER_EXIT = 100;
export async function submitOrder(request: Request, token?: string, issueOnly = false, ceilingUsd = orderCeilingUsd(), readCli?: (args: string[]) => Promise<string>, standing = false, configPath = CONFIG, opts: SubmitOptions = {}): Promise<number> {
  if (!request || ![request.cartUuid, request.card, request.address, request.intent].every(v => typeof v === "string" && v.trim()) ||
      !Number.isSafeInteger(request.tipCents) || request.tipCents < 0 || !Number.isFinite(request.amountUsd) || request.amountUsd < 0 || request.amountUsd > ceilingUsd) {
    console.error(`Order refused: complete reviewed cart, card, address, tip and total at or below $${ceilingUsd} required; a higher total needs the principal to place the order themselves.`);
    return 2;
  }
  // Missing confirmation refuses before even launching the external CLI.
  if (!issueOnly && !token && !standing) {
    const result = requireConfirmation({ action: "order-submit", detail: JSON.stringify(request) });
    if (!result.ok) console.error(result.reason);
    return 1;
  }
  const cli = join(homedir(), ".local", "bin", "dd-cli");
  async function read(args: string[]): Promise<string> {
    if (readCli) return readCli(args);
    const child = Bun.spawn([cli, ...args, "--intent", request.intent], { stdout: "pipe", stderr: "pipe" });
    const [stdout, , code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error("DoorDash review failed; no submission attempted");
    return stdout;
  }
  const preview = await read(["order", "preview", "--cart-uuid", request.cartUuid, "--beautify"]);
  // The ceiling is enforced against the provider's own total, not only the caller-supplied amountUsd.
  const previewTotal = previewTotalUsd(preview);
  if (previewTotal === null) {
    console.error("Order refused: the provider's preview carries no readable total, so the ceiling cannot be checked. The principal places this order themselves.");
    return 2;
  }
  // The preview is fetched without the tip, and the tip is charged on submit, so the ceiling covers both.
  const chargedUsd = previewTotal + request.tipCents / 100;
  if (chargedUsd > ceilingUsd) {
    console.error(`Order refused: the provider's preview total $${previewTotal.toFixed(2)} plus the $${(request.tipCents / 100).toFixed(2)} tip is above the $${ceilingUsd} ceiling; a higher total needs the principal to place the order themselves.`);
    return 2;
  }
  // The confirmed amount must be the provider's preview total, not merely under the ceiling. The tip is not part of it:
  // it is confirmed separately as tipCents, bound to the token with the request, and counted in the ceiling check above.
  if (Math.round(request.amountUsd * 100) !== Math.round(previewTotal * 100)) {
    console.error(`Order refused: the confirmed total $${request.amountUsd.toFixed(2)} is not the provider's preview total $${previewTotal.toFixed(2)}; show the new preview and confirm again.`);
    return 2;
  }
  const addresses = await read(["--json-output", "address", "list"]);
  const deliverTo = defaultAddressId(addresses);
  if (deliverTo === null || deliverTo !== request.address.trim()) {
    console.error(`Order refused: the account's default delivery address (${deliverTo ?? "unreadable"}) is not the confirmed address ${request.address}; order submit delivers to the default, so set it with the principal's ok and confirm again.`);
    return 2;
  }
  const payments = await read(["--json-output", "payment-method", "list"]);
  const last4 = defaultCardLast4(payments);
  if (last4 === null || !new RegExp(`\\b${last4}\\b`).test(request.card)) {
    console.error(`Order refused: the account's default card (${last4 ? `ending ${last4}` : "unreadable"}) is not the confirmed card "${request.card}"; order submit charges the default card.`);
    return 2;
  }
  if (standing && !issueOnly && !token) {
    // Every check above still held: preview total, per-order ceiling, default address, default card. The standing
    // approval adds two limits of its own and replaces only the token echo and the provider's Proceed? prompt.
    const limit = standingCeilingUsd(configPath);
    if (chargedUsd > limit) {
      console.error(`Order refused: $${chargedUsd.toFixed(2)} with tip is above the $${limit} standing approval; show the total and get the principal's yes.`);
      return 2;
    }
    if (request.address !== homeAddressId(configPath)) {
      console.error("Order refused: the standing approval covers delivery to the home address only; show the total and get the principal's yes.");
      return 2;
    }
    if (readCli) return 0;
    if (opts.dryRun) { console.error(`Dry run: every check passed ($${chargedUsd.toFixed(2)} with tip, default address, default card); nothing submitted.`); return 0; }
    opts.beforeSubmit?.();
    if (opts.onOutput) {
      const child = Bun.spawn([cli, "--json-output", "order", "submit", "--cart-uuid", request.cartUuid, "--tip-cents", String(request.tipCents), "--yes", "--intent", request.intent], { stdout: "pipe", stderr: "inherit" });
      const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      // The provider's raw answer goes to stderr: the caller owns stdout (QuickOrder's one report line or JSON line).
      process.stderr.write(out.endsWith("\n") ? out : out + "\n");
      opts.onOutput(out);
      return code === 0 ? 0 : PROVIDER_EXIT + code;
    }
    const child = Bun.spawn([cli, "order", "submit", "--cart-uuid", request.cartUuid, "--tip-cents", String(request.tipCents), "--yes", "--intent", request.intent], { stdout: "inherit", stderr: "inherit" });
    return await child.exited;
  }
  // Payment methods are bound too, so a default-card change between challenge and echo voids the token.
  // Per-call metadata (trace id, server timestamp) is left out of the binding; see stable().
  const detail = JSON.stringify({ request, preview: preview.trim(), addresses: stable(addresses), payments: stable(payments) });
  if (issueOnly) {
    console.log(JSON.stringify({ action: "order-submit", detail, token: issue("order-submit", detail) }));
    return 0;
  }
  const result = requireConfirmation({ action: "order-submit", detail, token });
  if (!result.ok) { console.error(result.reason); return 1; }
  // Do not pass --yes: retain the provider's existing interactive confirmation.
  const child = Bun.spawn([cli, "order", "submit", "--cart-uuid", request.cartUuid, "--tip-cents", String(request.tipCents), "--intent", request.intent], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  return await child.exited;
}

if (import.meta.main) {
  if (process.argv.includes("--probe")) process.exit(probeConfirmation());
  try {
    const path = process.argv[2];
    if (!path) throw new Error("Usage: SubmitOrder.ts <request.json> --issue-confirmation | --confirmation-token <principal-echo>");
    const index = process.argv.indexOf("--confirmation-token");
    process.exit(await submitOrder(await Bun.file(path).json(), index < 0 ? undefined : process.argv[index + 1], process.argv.includes("--issue-confirmation"), undefined, undefined, process.argv.includes("--standing")));
  } catch (error) { console.error((error as Error).message); process.exit(1); }
}
