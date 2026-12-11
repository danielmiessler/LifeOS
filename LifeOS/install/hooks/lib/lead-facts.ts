/**
 * @version 1.0.1.1
 * lead-facts.ts — the lead of a final answer and what code can see in it (interaction-upgrade ISA ISC-5).
 *
 * The plain-lead question system (hooks/plain-lead/plain-lead.system.json) declares one state
 * field, the lead, and four deterministic facts. This file is their one implementation: the design-time
 * projector and the Stop-time consumer both call it, so a case is measured on exactly what production
 * sends. Each fact decides a lead is not plain by itself (a path, a criterion tag, a code token, a machine
 * figure), so its pattern is narrow enough not to fire on a product called Wren.js or a camera called
 * LARK-742; the looser patterns that do are reported as hints and decide nothing. The patterns are the
 * designer's tested reference, carried over unchanged. Pure.
 */

import { withoutStateMark } from "./answer-state-core";

/** The lead: the 🎯 line when there is one, else the first non-empty line that is not a lone ◆, without its state
 * mark (✅ ❓ ❌ ⏳), so the check reads the words it was measured on (rich-format ISC-260). '' when none. */
export function extractLead(answer: string): string {
  const lines = (answer || '').split('\n');
  const marked = lines.find((l) => l.trim().startsWith('🎯'));
  const first = marked ?? lines.find((l) => l.trim() !== '' && l.trim() !== '◆');
  return first === undefined ? '' : withoutStateMark(first.trim().replace(/^🎯\s*/u, ''));
}

export type LeadFacts = {
  lead_has_path_token: boolean; lead_has_number_tag: boolean; lead_has_code_token: boolean; lead_has_machine_figure: boolean;
};

/** What the looser patterns saw. Declared by no rule since round 1 (they never fired on dev and the
 * flags they adjusted were cut); kept for a reviewer reading a logged row. */
export type LeadHints = { name_like: boolean; tag_like: boolean };

export const HARD_EXT = "tsx|jsx|mjs|cjs|json|jsonl|mdx|yml|yaml|toml|ini|cfg|conf|txt|log|csv|tsv|sql|html|htm|scss|xml|plist|lock|pdf|png|jpg|jpeg|gif|svg|mp3|mp4|wav|gz";
export const ALL_EXT = "ts|tsx|js|jsx|mjs|cjs|json|jsonl|md|mdx|py|rb|go|rs|sh|zsh|bash|yml|yaml|toml|ini|cfg|conf|env|txt|log|csv|tsv|sql|html|htm|css|scss|xml|plist|lock|swift|kt|java|cpp|lua|php|pdf|png|jpg|jpeg|gif|svg|mp3|mp4|mov|wav|zip|tar|gz";
export const RE = {
  piece_split: /\s+/,
  piece_www: /^[^A-Za-z0-9]*www\./i,
  token_split: /[\s()\[\]{}<>"'`“”‘’,;—–…]+/,
  strip_lead: /^\*+/,
  strip_trail: /[.:!?*]+$/,
  strip_line: /:\d+(?::\d+)?$/,
  host_first: /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\//,
  path_home: /^(?:~|\.{1,2})\/[A-Za-z0-9_.-]/,
  path_root: /^\/(?:Users|usr|tmp|etc|var|opt|private|Library|Applications|Volumes)\//,
  path_hard_ext: new RegExp("[A-Za-z0-9_-]\\.(?:" + HARD_EXT + ")$"),
  path_caps_md: /^(?:[A-Za-z0-9_.~\/-]*\/)?[A-Z][A-Z0-9_]+\.md$/,
  tag_isc: /(?<![A-Za-z0-9])ISC[- ]?#?\d+(?![A-Za-z0-9])/,
  tag_named: /(?<![A-Za-z0-9])(?:[Tt]icket|[Cc]riterion|[Pp]ull [Rr]equest|PR)\s+#\d+(?![A-Za-z0-9])/,
  code_flag: /(?<![A-Za-z0-9-])--[A-Za-z][A-Za-z0-9-]*/,
  code_snake: /(?<![A-Za-z0-9_])[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]*[A-Za-z0-9](?![A-Za-z0-9_])/,
  code_call: /[A-Za-z_][A-Za-z0-9_.]*\(\)/,
  fig_hash: /(?<![A-Za-z0-9])(?=[0-9a-f]{0,63}[a-f])(?=[0-9a-f]{0,63}[0-9])[0-9a-f]{7,64}(?![A-Za-z0-9])/,
  fig_exit: /\bexit(?:ed|s|ing)?(?:\s+with)?\s+(?:code|status)\s+(?:of\s+)?-?\d{1,3}\b/i,
  fig_ms: /(?<![A-Za-z0-9.])\d+(?:\.\d+)?\s?(?:ms|msec|[Mm]illiseconds?)(?![A-Za-z0-9])/,
  fig_ms_words: /(?<![A-Za-z])[Mm]illiseconds(?![A-Za-z])/,
  fig_ms_one: /(?<![A-Za-z])(?:a|one|per|each|sub)[\s-]+millisecond(?![A-Za-z])/i,
  like_slash: /^\/[A-Za-z_.][A-Za-z0-9_.\/-]*$/,
  like_segments: /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){2,}\/?$/,
  like_segments_mark: /[._]|[A-Za-z0-9][A-Z]|[A-Za-z][0-9]|[0-9][A-Za-z]/,
  like_segments_numeric: /^[0-9\/.-]+$/,
  like_ext: new RegExp("[A-Za-z0-9_-]\\.(?:" + ALL_EXT + ")$", "i"),
  like_dot: /^(?:[A-Za-z0-9_.~\/-]*\/)?\.[a-z][a-z0-9_-]+$/,
  like_key: /(?<![A-Za-z0-9])[A-Z]{2,10}-\d{3,}(?![A-Za-z0-9])/,
  like_hash_number: /(?<![A-Za-z0-9&#])#\d{2,}(?![A-Za-z0-9])/,
  like_backtick: /`[^`\n]+`/,
};
/** The lead without web and mail addresses, which are never file or code names. */
export function scanText(lead: string): string {
  return lead.split(RE.piece_split).filter((p) => p && !p.includes("://") && !p.includes("@") && !RE.piece_www.test(p)).join(" ");
}
/** The lead's tokens, with emphasis marks, sentence punctuation and line-number suffixes removed. */
export function tokensOf(scan: string): string[] {
  return scan.split(RE.token_split).map((t) => t.replace(RE.strip_lead, "").replace(RE.strip_trail, "").replace(RE.strip_line, "")).filter(Boolean);
}
/** The four facts, the two hints and, for a reviewer, which pattern matched what. */
export function facts(lead: string): { facts: LeadFacts; hints: LeadHints; why: string[] } {
  const scan = scanText(lead);
  const toks = tokensOf(scan);
  const why: string[] = [];
  const tok = (name: string, fn: (t: string) => boolean): boolean => { const hit = toks.find(fn); if (hit !== undefined) why.push(name + ":" + hit); return hit !== undefined; };
  const scn = (name: string, re: RegExp): boolean => { const m = re.exec(scan); if (m) why.push(name + ":" + m[0]); return !!m; };
  const or = (...xs: boolean[]): boolean => xs.some(Boolean);
  const path = or(
    tok("path_home", (T) => RE.path_home.test(T)),
    tok("path_root", (T) => RE.path_root.test(T)),
    tok("path_hard_ext", (T) => RE.path_hard_ext.test(T) && !RE.host_first.test(T)),
    tok("path_caps_md", (T) => RE.path_caps_md.test(T) && !RE.host_first.test(T)),
  );
  const tag = or(scn("tag_isc", RE.tag_isc), scn("tag_named", RE.tag_named));
  const code = or(scn("code_flag", RE.code_flag), scn("code_snake", RE.code_snake), scn("code_call", RE.code_call));
  const fig = or(scn("fig_hash", RE.fig_hash), scn("fig_exit", RE.fig_exit), scn("fig_ms", RE.fig_ms), scn("fig_ms_words", RE.fig_ms_words), scn("fig_ms_one", RE.fig_ms_one));
  const nameLike = or(
    tok("like_slash", (T) => RE.like_slash.test(T)),
    tok("like_segments", (T) => RE.like_segments.test(T) && RE.like_segments_mark.test(T) && !RE.like_segments_numeric.test(T)),
    tok("like_ext", (T) => RE.like_ext.test(T)),
    tok("like_dot", (T) => RE.like_dot.test(T)),
    scn("like_backtick", RE.like_backtick),
  );
  const tagLike = or(scn("like_key", RE.like_key), scn("like_hash_number", RE.like_hash_number));
  return { facts: { lead_has_path_token: path, lead_has_number_tag: tag, lead_has_code_token: code, lead_has_machine_figure: fig }, hints: { name_like: nameLike, tag_like: tagLike }, why };
}

/** The four deterministic facts of the plain-lead system, by their declared ids. */
export function leadFacts(lead: string): LeadFacts {
  return facts(lead).facts;
}
