/**
 * Label syntax — the one description of what sits between a secret's label and its value.
 *
 * Two detectors read labelled secrets out of free text: Replay's mask (`./mask.ts`, the record's masker, also bundled
 * into the Worker intake) and the shared redactor (`hooks/lib/label-redact.ts`, behind `Boundary.redact`, which the
 * issue boundary `LIFEOS/TOOLS/lib/WorkRedact.ts` runs). Both import the pieces below, so markdown decoration and an
 * auth scheme word are skipped the same way in both, and a fix to one is a fix to both.
 *
 * Pure regex sources, no imports: safe for hooks, tools and the Worker bundle alike.
 *
 * @version 1.0.0.0
 */

/** One markdown decoration character: emphasis, strike, code span, table cell boundary. */
export const DECOR_CHAR_SRC = String.raw`[*_~\x60|]`;

/**
 * Decoration after a ":" separator that is syntax, never the value (public issue #2434, @IvanLeontev-stack): the closing
 * markdown emphasis of a label (**Password:** x, *Token:* x), read only when a blank or the line's end follows so a value
 * that opens with * stays the value, then a table cell boundary (| **Password:** | x |).
 */
export const DECOR_AFTER_SRC = String.raw`(?:[ \t]*${DECOR_CHAR_SRC}{1,3}(?=[ \t]+[^\s#])){0,3}`;

/**
 * Markdown decoration closing a label before its separator (**Password**: x, `Password`: x). Never "=" on either
 * side: it is a separator itself, and `password === x` is a comparison that binds nothing. A run after the separator counts only when a value follows it on the line, so a run that is the
 * whole value (password=***, password: *** # note) stays the value and the closed set still judges it.
 */
export const DECOR_BEFORE_SRC = String.raw`[*~\x60]{0,3}`;

/**
 * An auth scheme word between a secret name's separator and its value (token: Bearer x; public issue #2435,
 * @IvanLeontev-stack): left in clear and the value after it masked, as the Authorization rule does.
 */
export const SCHEME_WORD_SRC = String.raw`(?:[Bb]earer|[Bb]asic|[Tt]oken|[Bb]ot|[Dd]igest)`;

/**
 * The scheme word, then the guard that it is never the value itself while a value follows it. Without the guard the
 * regex backtracks onto the word when the value after it is already a mask token, so masked output would rescan dirty.
 */
export const SCHEME_SRC = String.raw`(?:${SCHEME_WORD_SRC}[ \t]+)?(?!${SCHEME_WORD_SRC}[ \t]+\S)`;

/**
 * The guard a bare value reader puts in front of its run: a decoration run that DECOR_AFTER_SRC would have read as
 * syntax is never the value. Without it a backtracking regex gives the decoration up and takes it as the value when
 * what follows is already redacted, so `**Password:** [REDACTED]` lost its `**` instead of keeping it (public issue #2434).
 */
export const NOT_DECOR_VALUE_SRC = String.raw`(?!${DECOR_CHAR_SRC}{1,3}[ \t]+[^\s#])`;

// ── Loose labels: a secret named in prose rather than bound by "=" or a one-word key ──

/**
 * Names whose words are separated by a space (API key, client secret, access token): no key syntax spells them, so the
 * name-run rules never read them. Case-insensitive.
 */
export const SPACED_NAME_SRC = String.raw`(?:(?:api|access|private|secret|signing|encryption|auth)[ \t]key|client[ \t]secret|(?:auth|access|api|bearer|refresh)[ \t]token)`;

/** `pw`, the short password name (pw=…, pw: …), standing alone as a word. Case-insensitive. */
export const SHORT_PW_NAME_SRC = String.raw`pw`;

/**
 * Every name a loose separator may follow, longest first so `secret key` is read before `secret`. Case-insensitive.
 */
export const LOOSE_NAME_SRC = String.raw`(?:(?:api|access|private|secret|signing|encryption|auth)[ \t_-]?key|client[ \t_-]?secret|(?:auth|access|api|bearer|refresh)[ \t_-]?token|pass(?:word|wd|phrase)|pwd|pw|secret|token)`;

/**
 * A loose separator between a name and its value, each in its own group so the reader knows how much to trust it:
 * group A a spaced dash (password - x, en and em dash too), group B a copula (Password is x, token was: x), and with
 * neither a bare blank (token x). Each must be followed by a blank.
 */
export const LOOSE_SEP_SRC = String.raw`(?:[ \t]+([-–—])|[ \t]+(is|was)(?:[ \t]*:)?)?(?=[ \t])`;
