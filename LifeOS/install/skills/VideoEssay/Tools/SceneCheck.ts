#!/usr/bin/env bun
/**
 * SceneCheck.ts — lint and preview a concept run's bespoke scenes (Tools/SceneContract.ts) before anything renders.
 *
 *   bun SceneCheck.ts preview --run <slug|dir> --beat <id> --at 0.5,2,4.25 [--file <path.scene.ts>] [--guides] [--out <dir>]
 *       writes <out | run/Scenes/preview/<id>>/t<sec>.png (1920x1080, exactly what the render shows at that beat-local
 *       second: the run's ground, the scene, its chapter card, the disclaimer overlay in its window, the progress line,
 *       the real badge at rest and the corner logo), prints each path; exit 0, 2 on usage
 *   bun SceneCheck.ts lint --run <slug|dir> [--beat <id>] [--file <path.scene.ts>] [--json]
 *       static rules (TypeScript compiler API) then runtime rules (Chrome, the real page and badge); writes
 *       Scenes/lint/<id>.json, and records a beat's own module in Scenes/manifest.json (the sha Build stages);
 *       exit 0 when every scene passes, 1 on any problem, 2 on usage
 *
 * --file checks a candidate (Scenes/.candidates/<id>.<n>.scene.ts) in place of the beat's module; --guides outlines the
 * safe box, the room, the badge keep-out and the live overlays in magenta, in previews only.
 *
 * The bench stages a one-beat copy of the run (Build.stageRun into a temp dir under the OS tmpdir) and composes it with
 * Compose.composeBench: the same Page.mount and bundle as the render, no audio and no HyperFrames, one Chrome
 * (DesignAudit's sandboxed AuditBrowser) with a few tabs.
 *
 * The static rules are an allow-list: a name the module does not declare (resolved by the compiler's binder) must be
 * one of GLOBAL_USE in its allowed form, and members that walk out of the scene's own elements or write around the kit
 * are refused. Behind them sit the page's Content-Security-Policy (Compose PAGE_CSP: no eval, no frames, no remote
 * loads) and the bench's runtime checks: nothing outside the scene's root changes during update, no frame or loader
 * element appears, the disclaimer keeps its text, and the page asks for nothing outside its stage. One sample may run
 * SAMPLE_RUN_MS (CDP terminates a runaway update, and the lint stops there) and the whole lint BENCH_CAP_S.
 */
import { createRequire } from "node:module";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as TS from "typescript";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";
import type { EssayProps, SceneModuleVisual } from "./CompositionTypes.ts";
import { argValue, hasFlag, readJson, resolveRunDir, runPaths, sha256, writeJson, type Post, type Script, type Timeline } from "./Lib.ts";
import { disclaimerWindow, type Rect } from "./Theme.ts";

// ---------- files ----------

export type SceneRule = "import" | "global" | "clock" | "random" | "network" | "async" | "colour-literal" | "font-literal" | "tag" | "post-verbatim" | "text-off-board" | "frame" | "safe" | "keep-out" | "overlay" | "colour" | "face" | "case" | "determinism" | "throws" | "still" | "budget";
export interface SceneProblem { rule: SceneRule; detail: string; at?: number; line?: number }
export interface SceneLintReport { beat: string; file: string; sha256: string; ok: boolean; problems: SceneProblem[]; samples: number; ms: number }

/** Where a run keeps its scenes, their candidates, lint reports, previews and the manifest. */
export function scenePaths(runDir: string) {
  const dir = join(runDir, "Scenes");
  return { dir, candidates: join(dir, ".candidates"), lint: join(dir, "lint"), preview: join(dir, "preview"), manifest: join(dir, "manifest.json"), module: (id: string) => join(dir, `${id}.scene.ts`) };
}

/**
 * One scene as last linted: the bytes (sha256) Build may stage, and whether they passed. AuthorScenes adds how the scene
 * came to be (origin, beatSha256, attempts, model, seconds); recordSceneLint keeps those when it relints the same bytes.
 */
export interface SceneManifestEntry { file: string; sha256: string; lint: { ok: boolean; sha256: string; at: string; report: string; problems: number }; origin?: "generated" | "hand"; beatSha256?: string; attempts?: number; model?: string | null; seconds?: number }
export interface SceneManifest { version: 1; scenes: Record<string, SceneManifestEntry> }

/** Scenes/manifest.json, or undefined when no scene was ever linted. Throws on a malformed file. */
export function readSceneManifest(runDir: string): SceneManifest | undefined {
  const p = scenePaths(runDir).manifest;
  if (!existsSync(p)) return undefined;
  const m = readJson<SceneManifest>(p);
  if (m?.version !== 1 || typeof m.scenes !== "object" || !m.scenes) throw new Error(`${p}: not a version-1 scene manifest`);
  for (const [id, e] of Object.entries(m.scenes)) if (typeof e?.sha256 !== "string" || typeof e.lint?.ok !== "boolean") throw new Error(`${p}: scene ${id} needs sha256 and lint.ok`);
  return m;
}

/**
 * Write a lint report to Scenes/lint/<id>.json and, when the report is of the beat's own module (Scenes/<id>.scene.ts),
 * record it in Scenes/manifest.json: the sha256 and verdict Build checks before it stages the scene. A candidate's
 * report is written but never recorded; promote a candidate by copying it to the module path and recording its report.
 * The entry is merged, never replaced: relinting the bytes an entry already records keeps its origin, beatSha256,
 * attempts, model and seconds (so a generated scene stays generated, and AuthorScenes --force still re-authors it);
 * bytes the entry does not record (an edit by hand, or a file with no entry) are recorded as origin "hand".
 */
export function recordSceneLint(runDir: string, report: SceneLintReport): void {
  const sp = scenePaths(runDir);
  invariant(/^[a-z][a-z0-9-]{0,31}$/.test(report.beat), `scene lint report beat id ${report.beat} is not a beat id`);
  invariant(/^[0-9a-f]{64}$/.test(report.sha256), "a scene lint report carries the sha256 of the bytes it linted");
  invariant(report.ok === (report.problems.length === 0), "a scene lint report is ok exactly when it has no problems");
  const reportPath = join(sp.lint, `${report.beat}.json`);
  writeJson(reportPath, report);
  const module = sp.module(report.beat);
  if (resolve(report.file) !== resolve(module)) return;
  invariant(existsSync(module) && sha256(readFileSync(module)) === report.sha256, `${module} changed while it was linted: lint it again`);
  const m = readSceneManifest(runDir) ?? { version: 1 as const, scenes: {} };
  const prior = m.scenes[report.beat];
  const lineage = prior && (prior.sha256 === report.sha256 || prior.origin === "hand") ? prior : { origin: "hand" as const, attempts: 0, model: null };
  const entry: SceneManifestEntry = { ...lineage, file: relative(runDir, module), sha256: report.sha256, lint: { ok: report.ok, sha256: report.sha256, at: new Date().toISOString(), report: relative(runDir, reportPath), problems: report.problems.length } };
  invariant(entry.origin === "generated" || entry.origin === "hand", `manifest ${report.beat}: an entry names its origin`);
  invariant(entry.origin !== "generated" || entry.sha256 === prior?.sha256, `manifest ${report.beat}: only the bytes AuthorScenes recorded stay generated`);
  m.scenes[report.beat] = entry;
  writeJson(sp.manifest, m);
}

// ---------- static rules (TypeScript compiler API, no browser) ----------

const GLOBAL_IDS = new Set(["document", "window", "globalThis", "self", "top", "parent", "navigator", "location", "localStorage", "sessionStorage", "indexedDB", "process", "Bun", "Deno"]);
/** Member names that reach the prototype chain or, from any node, the document. */
const GLOBAL_MEMBERS = new Set(["constructor", "prototype", "__proto__", "ownerDocument", "defaultView", "getRootNode"]);
/**
 * Members that walk from a scene's own elements to the rest of the page (or carry an event's page context), or write
 * to an element around the kit's guards: all styling goes through kit.css and every attribute through kit.attrs, which
 * refuse url(), href, src, on* and type keys; animate() and the Web Animations API run on the wall clock.
 */
const ESCAPE_MEMBERS = new Set([
  "parentNode", "parentElement", "offsetParent", "closest", "ownerSVGElement", "viewportElement", "nearestViewportElement", "farthestViewportElement",
  "previousSibling", "nextSibling", "previousElementSibling", "nextElementSibling", "assignedSlot", "timeStamp", "currentTarget", "srcElement", "location",
  "style", "setAttribute", "setAttributeNS", "setAttributeNode", "setAttributeNodeNS", "attributes", "animate", "getAnimations", "addEventListener", "attachShadow", "shadowRoot",
]);
/** Strings that name the prototype chain: refused anywhere, so no key built at run time can spell one either. */
const PROTO_STRINGS = new Set(["constructor", "prototype", "__proto__"]);
/** Style keys that run on the wall clock (CSS animations and transitions), in camel and hyphen case. */
const WALL_CLOCK_KEY = /^(?:-webkit-)?(?:animation|transition)(?:$|[A-Z-])/;
const MATH_MEMBERS = new Set("abs acos acosh asin asinh atan atan2 atanh cbrt ceil clz32 cos cosh exp expm1 floor fround hypot imul log log10 log1p log2 max min pow round sign sin sinh sqrt tan tanh trunc E LN10 LN2 LOG10E LOG2E PI SQRT1_2 SQRT2".split(" "));
/**
 * The only free names a scene may read, and how (scenes otherwise read only their own names, kit and env): `value` any
 * use, `call` as a call, `construct` with new, `members` as Name.<member>. Math only as Math.<member> (never random,
 * never aliased or destructured); nothing here reaches the page, a clock, chance or the prototype chain.
 */
const GLOBAL_USE: Readonly<Record<string, { value?: boolean; call?: boolean; construct?: boolean; members?: ReadonlySet<string> }>> = {
  Math: { members: MATH_MEMBERS },
  Number: { call: true, members: new Set(["isFinite", "isInteger", "isNaN", "isSafeInteger", "parseFloat", "parseInt", "EPSILON", "MAX_SAFE_INTEGER", "MIN_SAFE_INTEGER", "MAX_VALUE", "MIN_VALUE", "POSITIVE_INFINITY", "NEGATIVE_INFINITY", "NaN"]) },
  String: { call: true, members: new Set(["fromCharCode", "fromCodePoint", "raw"]) },
  Boolean: { call: true },
  Array: { members: new Set(["from", "isArray", "of"]) },
  Object: { members: new Set(["keys", "values", "entries", "freeze", "fromEntries"]) },
  JSON: { members: new Set(["stringify", "parse"]) },
  Map: { construct: true },
  Set: { construct: true },
  Error: { construct: true, call: true }, TypeError: { construct: true, call: true }, RangeError: { construct: true, call: true },
  Infinity: { value: true }, NaN: { value: true }, undefined: { value: true },
  isFinite: { value: true }, isNaN: { value: true }, parseFloat: { value: true }, parseInt: { value: true },
};
const ALLOWED_GLOBALS_TEXT = "Math.<member> (not random), Number, String, Boolean, Array.from/isArray/of, Object.keys/values/entries/freeze/fromEntries, JSON, new Map, new Set, new Error (TypeError, RangeError), Infinity, NaN, undefined, isFinite, isNaN, parseFloat, parseInt";
const CLOCK_IDS = new Set(["Date", "performance", "setTimeout", "setInterval", "requestAnimationFrame", "queueMicrotask", "requestIdleCallback"]);
const NETWORK_IDS = new Set(["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "Image"]);
const ASYNC_IDS = new Set(["Promise", "eval", "Function"]);
const HTML_MEMBERS = new Set(["innerHTML", "outerHTML", "insertAdjacentHTML"]);
const FONT_KEY_NAMES = new Set(["fontFamily", "font", "fontWeight", "fontStyle", "font-family", "font-weight", "font-style"]);
const URL_ATTRS = new Set(["href", "xlink:href", "src", "srcset"]);
const TEXT_MEMBERS = new Set(["textContent", "innerText", "nodeValue", "data"]);
const SCENE_TAG_NAMES = new Set(["div", "span", "code", "p", "b", "i", "em", "strong"]);
const SVG_TAG_NAMES = new Set(["svg", "g", "path", "line", "rect", "circle", "ellipse", "polyline", "polygon", "text", "tspan", "defs", "linearGradient", "radialGradient", "stop", "clipPath", "mask", "marker"]);
/** CSS named colours (CSS Color 4), lowercase; transparent and currentcolor are allowed and not listed. */
export const NAMED_COLOURS = new Set("aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen".split(" "));

let tsModule: typeof TS | undefined;
/** The skill's pinned TypeScript (Tools/node_modules/typescript), loaded on first use so Build never pays for it. */
function loadTs(): typeof TS {
  tsModule ??= createRequire(import.meta.url)("typescript") as typeof TS;
  return tsModule;
}

const words = (s: string): string[] => s.toLowerCase().replace(/[’‘]/g, "'").split(/[^\p{L}\p{N}']+/u).filter(Boolean);
const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").trim();

/** On-screen text the board allows: empty, or equal to or a prefix of an onScreenText entry, case-insensitively. */
export function onBoard(s: string, board: readonly string[]): boolean {
  const t = norm(s);
  return t === "" || board.some((e) => norm(e).startsWith(t));
}

/** The six (or n) consecutive post words a string repeats, or undefined. */
export function postVerbatim(s: string, postText: string, n = 6): string | undefined {
  const w = words(s);
  if (w.length < n) return undefined;
  const grams = new Set<string>();
  const p = words(postText);
  for (let i = 0; i + n <= p.length; i++) grams.add(p.slice(i, i + n).join(" "));
  for (let i = 0; i + n <= w.length; i++) { const g = w.slice(i, i + n).join(" "); if (grams.has(g)) return g; }
  return undefined;
}

/** A url() that is not a local fragment reference, or a scheme or protocol-relative path at the start. */
const remote = (s: string): boolean => /^\s*(?:https?:|data:|javascript:|blob:|file:|\/\/)/i.test(s) || /url\(\s*(?!['"]?#)/i.test(s);
const hexColour = /(^|[^\w&#])#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})(?![\w-])/i;
const fnColour = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i;

/**
 * The static rules over a scene's source: every rule SceneCheck can decide without running it (import, global, clock,
 * random, network, async, colour-literal, font-literal, tag, post-verbatim, text-off-board), plus the module limits
 * (400 lines, 24 KB) and the module shape (only const literals, pure helper functions and the default export at the
 * top level; nothing runs at load). Each problem carries its 1-based line.
 */
export function staticLint(source: string, o: { onScreenText: readonly string[]; postText: string }): SceneProblem[] {
  const ts = loadTs();
  const out: SceneProblem[] = [];
  const bytes = Buffer.byteLength(source, "utf8"), lineCount = source.split("\n").length;
  if (bytes > 24 * 1024 || lineCount > 400) out.push({ rule: "global", detail: `module is ${lineCount} lines, ${bytes} bytes: a scene is at most 400 lines and 24 KB` });
  if (source.includes("\u{FFFD}")) out.push({ rule: "global", detail: "module is not valid UTF-8" });
  const sf = ts.createSourceFile("scene.ts", source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const lineOf = (n: TS.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const add = (rule: SceneRule, n: TS.Node, detail: string) => out.push({ rule, detail, line: lineOf(n) });
  for (const d of (sf as unknown as { parseDiagnostics?: TS.Diagnostic[] }).parseDiagnostics ?? []) out.push({ rule: "throws", detail: `syntax: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`, line: d.start !== undefined ? sf.getLineAndCharacterOfPosition(d.start).line + 1 : undefined });

  // The module's shape: what may sit at the top level.
  const pure = (e: TS.Expression): boolean => {
    if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isTypeAssertionExpression(e)) return pure(e.expression);
    if (ts.isStringLiteral(e) || ts.isNumericLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) || e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword || e.kind === ts.SyntaxKind.NullKeyword || ts.isIdentifier(e)) return true;
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return true;
    if (ts.isPrefixUnaryExpression(e)) return pure(e.operand);
    if (ts.isBinaryExpression(e)) return pure(e.left) && pure(e.right);
    if (ts.isConditionalExpression(e)) return pure(e.condition) && pure(e.whenTrue) && pure(e.whenFalse);
    if (ts.isTemplateExpression(e)) return e.templateSpans.every((s) => pure(s.expression));
    if (ts.isPropertyAccessExpression(e)) return pure(e.expression);
    if (ts.isArrayLiteralExpression(e)) return e.elements.every((x) => !ts.isSpreadElement(x) && pure(x));
    if (ts.isObjectLiteralExpression(e)) return e.properties.every((p) => ts.isPropertyAssignment(p) ? pure(p.initializer) : ts.isShorthandPropertyAssignment(p) || ts.isMethodDeclaration(p));
    return false;
  };
  const exported = (s: TS.Statement) => (ts.getCombinedModifierFlags(s as unknown as TS.Declaration) & ts.ModifierFlags.Export) !== 0;
  let hasDefault = false;
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) {
      const spec = ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : "?";
      const clause = st.importClause;
      const typeOnly = !!clause && (clause.isTypeOnly || (!clause.name && !!clause.namedBindings && ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.every((e) => e.isTypeOnly)));
      if (spec !== "videoessay:scene" || !typeOnly) add("import", st, `import from "${spec}": the only import allowed is a type-only import from "videoessay:scene"`);
      continue;
    }
    if (ts.isExportAssignment(st)) { hasDefault = true; if (!pure(st.expression)) add("global", st, "export default must name the scene, not run code"); continue; }
    if (ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st)) continue;
    if (ts.isFunctionDeclaration(st)) { if (exported(st) && st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) hasDefault = true; continue; }
    if (ts.isVariableStatement(st)) {
      if (exported(st)) add("import", st, "a scene exports only its default");
      if (!(st.declarationList.flags & ts.NodeFlags.Const)) add("global", st, "top level: only const declarations");
      for (const d of st.declarationList.declarations) if (d.initializer && !pure(d.initializer)) add("global", d, `top level: ${d.name.getText(sf)} runs code at module load (only literals and functions may sit here)`);
      continue;
    }
    if (ts.isExportDeclaration(st)) { add("import", st, "a scene re-exports nothing"); continue; }
    add("global", st, `top level holds only const literals, pure helper functions and the default export (found ${ts.SyntaxKind[st.kind]})`);
  }
  if (!hasDefault) out.push({ rule: "throws", detail: "no default export: the module must end with: export default scene" });

  // Names resolve with the compiler's own binder (no lib, nothing else in the program): a name declared in this module
  // resolves to its declaration here; anything else is free, and a free name must be on the GLOBAL_USE allow-list.
  const program = ts.createProgram({
    rootNames: [sf.fileName],
    options: { noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.ES2022 },
    host: {
      getSourceFile: (f) => (f === sf.fileName || f.endsWith("/" + sf.fileName) ? sf : undefined), getDefaultLibFileName: () => "lib.d.ts", writeFile: () => {},
      getCurrentDirectory: () => "", getDirectories: () => [], fileExists: (f) => f === sf.fileName, readFile: () => undefined, getCanonicalFileName: (f) => f,
      useCaseSensitiveFileNames: () => true, getNewLine: () => "\n",
    },
  });
  const checker = program.getTypeChecker();
  const isLocal = (s: TS.Symbol | undefined) => !!s?.declarations?.length && s.declarations.every((d) => d.getSourceFile() === sf);
  /** An identifier that names a declaration, a member, a label or an import, rather than reading a value. */
  const notRead = (n: TS.Identifier): boolean => {
    const p = n.parent;
    if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassDeclaration(p) || ts.isClassExpression(p) || ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p) || ts.isEnumMember(p) || ts.isEnumDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodSignature(p)) && p.name === n) return true;
    if (ts.isBindingElement(p) && (p.name === n || p.propertyName === n)) return true;
    if ((ts.isPropertyAccessExpression(p) && p.name === n) || (ts.isQualifiedName(p) && p.right === n)) return true;
    return ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p) || ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isExportSpecifier(p) || ts.isMetaProperty(p) || ts.isTypeParameterDeclaration(p);
  };
  const blockListed = (name: string) => GLOBAL_IDS.has(name) || CLOCK_IDS.has(name) || NETWORK_IDS.has(name) || ASYNC_IDS.has(name) || name === "crypto" || name === "require";
  /** The allow-list over one free name read at `n`. */
  const freeName = (n: TS.Identifier) => {
    const name = n.text;
    if (blockListed(name)) return; // reported by its own rule above
    if (name === "arguments") { add("global", n, "arguments: a scene reads only its own names, kit and env"); return; }
    const use = GLOBAL_USE[name];
    if (!use) { add("global", n, `${name}: not a name a scene may read (its own names, kit, env, and ${ALLOWED_GLOBALS_TEXT})`); return; }
    const p = n.parent;
    if (use.value) return;
    if (ts.isPropertyAccessExpression(p) && p.expression === n) {
      if (use.members?.has(p.name.text)) return;
      if (name === "Math" && p.name.text === "random") return; // the random rule's
      add("global", n, `${name}.${p.name.text}: not an allowed member (${ALLOWED_GLOBALS_TEXT})`);
      return;
    }
    if (ts.isCallExpression(p) && p.expression === n && use.call) return;
    if (ts.isNewExpression(p) && p.expression === n && use.construct) return;
    add("global", n, `${name} used as a value: only ${use.members ? `${name}.<member>` : ""}${use.call ? `${use.members ? " or " : ""}${name}(…)` : ""}${use.construct ? `new ${name}(…)` : ""}, never aliased, destructured or passed on`);
  };
  const memberRule = (name: string, n: TS.Node) => {
    if (GLOBAL_MEMBERS.has(name)) add("global", n, `member .${name}`);
    if (ESCAPE_MEMBERS.has(name)) add("global", n, `member .${name}: a scene touches only its own elements, through the kit (kit.css, kit.attrs)`);
    if (HTML_MEMBERS.has(name)) add("async", n, `member .${name}: scenes build DOM through the kit, never markup`);
    if (FONT_KEY_NAMES.has(name)) add("font-literal", n, `.${name}: type is set only through kit.text and kit.typeStyle`);
  };
  /** A string literal under any parentheses or type assertions, or undefined. */
  const literal = (e: TS.Expression | undefined): string | undefined => {
    while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isTypeAssertionExpression(e) || ts.isNonNullExpression(e))) e = e.expression;
    return e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) ? e.text : undefined;
  };
  const textArg = (e: TS.Expression | undefined, n: TS.Node) => {
    const s = literal(e);
    if (s === undefined) return;
    if (!onBoard(s, o.onScreenText)) add("text-off-board", n, `on-screen text "${s}" is not on the board (onScreenText)`);
  };
  const visit = (n: TS.Node): void => {
    if (ts.isTypeNode(n) || ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isImportDeclaration(n)) return;
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) add("import", n, "dynamic import()");
    if (ts.isMetaProperty(n) && n.keywordToken === ts.SyntaxKind.ImportKeyword) add("import", n, "import.meta");
    if (n.kind === ts.SyntaxKind.ThisKeyword) add("global", n, "this: a scene reads only its own names, kit and env");
    if (ts.isIdentifier(n) && !notRead(n)) {
      const p = n.parent;
      const sym = ts.isShorthandPropertyAssignment(p) && p.name === n ? checker.getShorthandAssignmentValueSymbol(p) : checker.getSymbolAtLocation(n);
      if (!isLocal(sym)) freeName(n);
    }
    if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
      const key = n.propertyName ?? n.name;
      if (ts.isIdentifier(key) || ts.isStringLiteral(key)) memberRule(key.text, key);
      else if (ts.isComputedPropertyName(key) && literal(key.expression) === undefined && !ts.isNumericLiteral(key.expression)) add("global", key, `computed destructuring key [${key.expression.getText(sf)}]: only a string or number literal key`);
    }
    if (ts.isComputedPropertyName(n) && ts.isObjectLiteralExpression(n.parent.parent) && literal(n.expression) === undefined && !ts.isNumericLiteral(n.expression)) add("global", n, `computed key [${n.expression.getText(sf)}]: only a string or number literal key`);
    if (ts.isIdentifier(n)) {
      const p = n.parent;
      const isName = (ts.isPropertyAccessExpression(p) && p.name === n) || (ts.isPropertyAssignment(p) && p.name === n) || ((ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p)) && p.name === n) || (ts.isQualifiedName(p) && p.right === n);
      if (!isName) {
        if (GLOBAL_IDS.has(n.text)) add("global", n, n.text);
        if (CLOCK_IDS.has(n.text)) add("clock", n, `${n.text}: a scene is a function of t alone`);
        if (n.text === "crypto") add("random", n, "crypto");
        if (NETWORK_IDS.has(n.text)) add("network", n, n.text);
        if (ASYNC_IDS.has(n.text)) add("async", n, n.text);
        if (n.text === "require") add("import", n, "require");
      }
    }
    if (ts.isPropertyAccessExpression(n)) {
      memberRule(n.name.text, n.name);
      if (ts.isIdentifier(n.expression) && n.expression.text === "Math" && n.name.text === "random") add("random", n, "Math.random");
    }
    if (ts.isElementAccessExpression(n)) {
      const k = n.argumentExpression;
      if (ts.isStringLiteral(k) || ts.isNoSubstitutionTemplateLiteral(k)) { memberRule(k.text, k); if (ts.isIdentifier(n.expression) && n.expression.text === "Math" && k.text === "random") add("random", n, "Math.random"); }
      else if (!ts.isNumericLiteral(k)) add("global", n, `computed member access [${k.getText(sf)}]: only a string or number literal key`);
    }
    if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name))) {
      const key = n.name.text;
      if (FONT_KEY_NAMES.has(key)) add("font-literal", n, `style key ${key}: type is set only through kit.text and kit.typeStyle`);
      if (WALL_CLOCK_KEY.test(key)) add("clock", n, `style key ${key}: CSS animations and transitions run on the wall clock; set every value from t in update`);
      if (HTML_MEMBERS.has(key) || ESCAPE_MEMBERS.has(key) || GLOBAL_MEMBERS.has(key)) add("global", n, `key ${key}: an object copied onto an element could set it`);
      if (URL_ATTRS.has(key) || (/^on/i.test(key) && ts.isStringLiteral(n.name))) add("network", n, `attribute ${key}`);
    }
    if ((ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n)) && n.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) add("async", n, "async function");
    if ((ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n)) && n.asteriskToken) add("async", n, "generator");
    if (ts.isAwaitExpression(n) || ts.isYieldExpression(n)) add("async", n, ts.isAwaitExpression(n) ? "await" : "yield");
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      const s = n.text;
      if (PROTO_STRINGS.has(s.trim())) add("global", n, `"${s}": names the prototype chain`);
      const local = s.replace(/url\(\s*['"]?#[^)]*\)/gi, "");
      if (hexColour.test(local) || fnColour.test(local)) add("colour-literal", n, `colour literal "${s.slice(0, 60)}": paint only env.colors`);
      else if (!onBoard(s, o.onScreenText) && words(local).some((w) => NAMED_COLOURS.has(w))) add("colour-literal", n, `named colour in "${s.slice(0, 60)}": paint only env.colors`);
      if (remote(s) || URL_ATTRS.has(s.toLowerCase())) add("network", n, `"${s.slice(0, 60)}": scenes load nothing`);
      const verbatim = postVerbatim(s, o.postText);
      if (verbatim) add("post-verbatim", n, `"${s.slice(0, 60)}" repeats the post ("${verbatim}")`);
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const m = n.expression.name.text, a = n.arguments;
      if ((m === "h" || m === "svg") && a[0]) {
        const tag = literal(a[0]);
        if (tag !== undefined && !(m === "h" ? SCENE_TAG_NAMES : SVG_TAG_NAMES).has(tag)) add("tag", a[0], `${m}("${tag}"): not a scene ${m === "h" ? "tag" : "svg tag"}`);
        for (const c of a.slice(2)) textArg(c, c);
      }
      if (m === "text") textArg(a[1], a[1] ?? n);
      if ((m === "setAttribute" || m === "setAttributeNS") && a.length) { const k = a[m === "setAttribute" ? 0 : 1]; if (k && ts.isStringLiteral(k) && (URL_ATTRS.has(k.text.toLowerCase()) || /^on/i.test(k.text))) add("network", k, `attribute ${k.text}`); }
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(n.left) && TEXT_MEMBERS.has(n.left.name.text)) textArg(n.right, n.right);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  for (const s of o.onScreenText) { const v = postVerbatim(s, o.postText); if (v) out.push({ rule: "post-verbatim", detail: `onScreenText "${s}" repeats the post ("${v}")` }); }
  return out;
}

// ---------- runtime rules (Chrome, the real page) ----------

/** The rules whose breach means the source must not run at all: the runtime bench is skipped for them. */
const UNSAFE: ReadonlySet<SceneRule> = new Set(["import", "global", "clock", "random", "network", "async"]);
const meets = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const inside = (r: Rect, box: Rect, tol = 0.5) => r.x >= box.x - tol && r.y >= box.y - tol && r.x + r.w <= box.x + box.w + tol && r.y + r.h <= box.y + box.h + tol;
const fmtRect = (r: Rect) => `${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.w)}×${Math.round(r.h)}`;

/** Where a beat's samples fall (beat-local seconds, on the frame grid): every 0.25 s over [0, seconds + 0.3], each moment ± 1 frame, and the settle. */
export function sampleTimes(seconds: number, moments: readonly (number | null)[], settle: number, fps = 30): number[] {
  const out = new Set<number>();
  const snap = (t: number) => Math.round(Math.max(0, Math.min(seconds + 0.3, t)) * fps) / fps;
  for (let k = 0; k * 0.25 <= seconds + 0.3 + 1e-9; k++) out.add(snap(k * 0.25));
  out.add(snap(seconds + 0.3));
  for (const m of moments) if (m !== null) for (const d of [-1, 0, 1]) out.add(snap(m + d / fps));
  out.add(snap(settle));
  return [...out].sort((a, b) => a - b);
}

const parseRgb = (s: string): [number, number, number, number] | undefined => {
  const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)/.exec(s);
  if (!m) return undefined;
  const a = m[4] === undefined ? 1 : m[4].endsWith("%") ? Number(m[4].slice(0, -1)) / 100 : Number(m[4]);
  return [Number(m[1]), Number(m[2]), Number(m[3]), a];
};
const hexRgb = (h: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];

/** A computed colour a scene may paint: transparent, one of env.colors, or a two-colour mix of them, each within 3 RGB levels. */
export function paletteColour(computed: string, colors: readonly string[], tol = 3): boolean {
  if (computed === "none" || computed === "transparent" || /^url\(/.test(computed)) return true;
  const c = parseRgb(computed);
  if (!c) return false;
  if (c[3] === 0) return true;
  const pal = colors.map(hexRgb);
  const close = (p: readonly number[]) => p.every((v, i) => Math.abs(v - c[i]) <= tol);
  if (pal.some(close)) return true;
  for (let i = 0; i < pal.length; i++) for (let j = i + 1; j < pal.length; j++) {
    const a = pal[i], d = pal[j].map((v, k) => v - a[k]);
    const dd = d.reduce((s, v) => s + v * v, 0);
    if (dd === 0) continue;
    const k = Math.min(1, Math.max(0, d.reduce((s, v, n) => s + v * (c[n] - a[n]), 0) / dd));
    if (close(a.map((v, n) => v + d[n] * k))) return true;
  }
  return false;
}

/** What the bench agent reads off the page at one sample; `outside` names what update changed outside the scene's root, if anything. */
interface PageSample { rects: Rect[]; colours: { prop: string; value: string; tag: string }[]; texts: { text: string; transform: string; family: string; weight: number; style: string; code: boolean }[]; outside: string | null }

/** The whole bench lint (page open to the last rule) stops here, so one scene can never hold the stage for long. */
export const BENCH_CAP_S = 120;
/** How long the bench page may take to build and lay out the scene before it counts as a throw. */
const BENCH_READY_MS = 45_000;
/** CDP's Runtime.evaluate timeout for one sample or paint: past it the page terminates the call (a runaway update). */
export const SAMPLE_RUN_MS = 2_000;
/** The same for the determinism read, which updates every sample three times. */
const DETERMINISM_RUN_MS = 20_000;

/** Requests the bench page made outside its own staged files: anything but data:, about: and file: under `dir`. */
export function foreignRequests(urls: readonly string[], dir: string): string[] {
  const own = pathToFileURL(resolve(dir)).href.replace(/\/?$/, "/");
  return [...new Set(urls)].filter((u) => !/^(?:data|about):/i.test(u) && !u.startsWith(own));
}

/**
 * Installed in the bench page (its source travels over CDP, so it uses nothing from this module): updates the mounted
 * scene at t and reads its ink, colours and type; serializes it for the determinism rule; times update for the budget.
 */
function benchAgent(id: string, disclaimer: string | null): void {
  const w = window as unknown as Record<string, any>;
  const B = w.__veSceneBench;
  const m = B.mountedScene(id);
  if (!m) throw new Error("scene " + id + " is not mounted");
  // Everything on the page outside the scene's own root, as a string: tags, attributes and text (script and style
  // text by length). A scene's update may change only what is inside its root.
  const outside = (): string => {
    const scope = m.instance.root as Element, parts: string[] = [];
    for (const el of Array.from(document.querySelectorAll("*"))) {
      if (scope.contains(el)) continue;
      parts.push(el.tagName + "|" + Array.from(el.attributes).map((a) => a.name + "=" + a.value).join("&"));
      for (const c of Array.from(el.childNodes)) if (c.nodeType === 3) parts.push("#" + (el.tagName === "STYLE" || el.tagName === "SCRIPT" ? String((c.textContent ?? "").length) : c.textContent));
    }
    return parts.join("\n");
  };
  const firstDiff = (a: string, b: string): string => {
    const x = a.split("\n"), y = b.split("\n");
    if (x.length !== y.length) return "element or text count " + x.length + " → " + y.length;
    const k = x.findIndex((v, i) => v !== y[i]);
    return (x[k] ?? "").slice(0, 80) + " → " + (y[k] ?? "").slice(0, 80);
  };
  const shapes = new Set(["path", "line", "rect", "circle", "ellipse", "polyline", "polygon", "text", "tspan"]);
  const visibleIn = (el: Element, root: Element): boolean => {
    let op = 1;
    for (let e: Element | null = el; e; e = e.parentElement) {
      const st = getComputedStyle(e);
      if (st.display === "none") return false;
      op *= Number(st.opacity);
      if (e === root) break;
    }
    return op > 0.001 && getComputedStyle(el).visibility === "visible";
  };
  const read = (root: HTMLElement) => {
    const colours: { prop: string; value: string; tag: string }[] = [];
    const texts: { text: string; transform: string; family: string; weight: number; style: string; code: boolean }[] = [];
    for (const el of [root, ...Array.from(root.querySelectorAll("*"))]) {
      if (!visibleIn(el, root)) continue;
      const st = getComputedStyle(el) as any, tag = el.tagName.toLowerCase();
      const own = Array.from(el.childNodes).filter((n) => n.nodeType === 3 && (n.textContent ?? "").trim()).map((n) => (n.textContent ?? "").trim());
      if (own.length) {
        colours.push({ prop: "color", value: st.color, tag });
        if (el instanceof SVGElement) colours.push({ prop: "fill", value: st.fill, tag });
        for (const text of own) texts.push({ text, transform: st.textTransform, family: st.fontFamily, weight: Number(st.fontWeight), style: st.fontStyle, code: !!el.closest("code") });
      }
      if (!(el instanceof SVGElement)) {
        colours.push({ prop: "background-color", value: st.backgroundColor, tag });
        for (const s of ["Top", "Right", "Bottom", "Left"]) if (parseFloat(st["border" + s + "Width"]) > 0 && st["border" + s + "Style"] !== "none") colours.push({ prop: "border-color", value: st["border" + s + "Color"], tag });
      } else if (shapes.has(tag)) {
        if (st.fill !== "none" && tag !== "line") colours.push({ prop: "fill", value: st.fill, tag });
        if (st.stroke !== "none" && parseFloat(st.strokeWidth) > 0) colours.push({ prop: "stroke", value: st.stroke, tag });
      } else if (tag === "stop") colours.push({ prop: "stop-color", value: st.stopColor, tag });
    }
    return { colours, texts };
  };
  const ser = (inst: { root: HTMLElement }) => inst.root.outerHTML + "|" + [inst.root, ...Array.from(inst.root.querySelectorAll("*"))].map((e) => getComputedStyle(e).transform).join(";");
  w.__veBench = {
    env: () => m.env,
    sample(t: number) {
      const before = outside();
      m.instance.update(t);
      const after = outside();
      return { rects: B.inkRects(m.instance.root), ...read(m.instance.root), outside: before === after ? null : firstDiff(before, after) };
    },
    // The page's own furniture is intact: no frame, object or loader element anywhere, and the disclaimer says what it was given.
    integrity() {
      const out: string[] = [];
      const foreign = document.querySelectorAll("iframe, frame, object, embed, portal, link, base, form, meta[http-equiv='refresh' i]");
      if (foreign.length) out.push(foreign.length + " element(s) that load or navigate (" + Array.from(foreign).map((e) => e.tagName.toLowerCase()).join(", ") + ")");
      const squash = (s: string) => s.replace(/\s+/g, "");
      const text = document.querySelector("[data-ve-disclaimer-text]");
      if (disclaimer !== null && (!text || squash(text.textContent ?? "") !== squash(disclaimer))) out.push("the disclaimer reads " + JSON.stringify((text?.textContent ?? "(gone)").slice(0, 80)) + ", not its configured text");
      if (disclaimer === null && text) out.push("a disclaimer appeared on a beat that has none");
      return out;
    },
    keepOut: () => B.keepOut(),
    paint(t: number) { w.__essayTimeline.seek(t, false); m.instance.update(Math.round(t * 30) / 30); return 0; },
    determinism(times: number[]) {
      const forward = times.map((t) => { m.instance.update(t); return ser(m.instance); });
      const reverse = [...times].reverse().map((t) => { m.instance.update(t); return ser(m.instance); }).reverse();
      const host = document.createElement("div");
      host.style.cssText = "position:absolute;left:0;top:0;width:1920px;height:1080px;visibility:hidden;pointer-events:none";
      (document.getElementById("stage") as HTMLElement).append(host);
      const fresh = m.rebuild();
      fresh.root.setAttribute("data-ve-block", id);
      host.append(fresh.root);
      if (fresh.layout) fresh.layout();
      const built = times.map((t) => { fresh.update(t); return ser(fresh); });
      const ms = times.map((t) => { const a = performance.now(); fresh.update(t); return performance.now() - a; }).sort((a, b) => a - b);
      host.remove();
      const bad: { t: number; how: string }[] = [];
      times.forEach((t, k) => {
        if (forward[k] !== reverse[k]) bad.push({ t, how: "painted in reverse order" });
        else if (forward[k] !== built[k]) bad.push({ t, how: "from a freshly built instance" });
      });
      m.instance.update(times[0]);
      return { bad, medianMs: ms[Math.floor(ms.length / 2)] ?? 0 };
    },
    guides(show: boolean, t: number) {
      const old = document.getElementById("ve-bench-guides");
      if (old) old.remove();
      if (!show) return 0;
      const g = document.createElement("div");
      g.id = "ve-bench-guides";
      g.style.cssText = "position:absolute;left:0;top:0;width:1920px;height:1080px;z-index:999;pointer-events:none";
      const env = m.env;
      const box = (r: { x: number; y: number; w: number; h: number }, dash: string) => { const d = document.createElement("div"); d.style.cssText = "position:absolute;box-sizing:border-box;border:3px " + dash + " #FF00FF;left:" + r.x + "px;top:" + r.y + "px;width:" + r.w + "px;height:" + r.h + "px"; g.append(d); };
      box(env.safe, "solid"); box(env.room, "dashed"); box(env.keepOut, "dotted");
      for (const o of env.overlays) if (t >= o.from && t <= o.to) box(o.rect, "dotted");
      (document.getElementById("root") as HTMLElement).append(g);
      return 0;
    },
  };
}

/** A silent mono 16-bit WAV of n seconds (the bench stages it in place of the narration it never plays). */
function silentWav(seconds: number, rate = 8000): Uint8Array {
  const n = Math.ceil(seconds * rate), buf = new Uint8Array(44 + n * 2), dv = new DataView(buf.buffer);
  const tag = (o: number, s: string) => { for (let i = 0; i < 4; i++) buf[o + i] = s.charCodeAt(i); };
  tag(0, "RIFF"); dv.setUint32(4, 36 + n * 2, true); tag(8, "WAVE"); tag(12, "fmt "); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); tag(36, "data"); dv.setUint32(40, n * 2, true);
  return buf;
}

/** Seconds past a beat's end the bench keeps on its timeline (samples run to seconds + 0.3). */
const BENCH_TAIL = 0.35;

interface RunView { dir: string; script: Script; timeline: Timeline; postText: string }

function loadRunView(runDir: string): RunView {
  const p = runPaths(runDir);
  const postPath = join(p.source, "post.json");
  const postText = existsSync(postPath) ? readJson<Post>(postPath).paragraphs.map((x) => x.text).join("\n") : "";
  return { dir: runDir, script: readJson<Script>(p.script), timeline: readJson<Timeline>(p.timeline), postText };
}

/** Scene beat `id` of a run: its script beat, index, start and length on the frame grid. Throws when it is not a scene beat. */
function sceneBeat(run: RunView, id: string): { beat: Script["beats"][number] & { visual: SceneModuleVisual }; index: number; start: number; seconds: number } {
  const index = run.script.beats.findIndex((b) => b.id === id);
  invariant(index >= 0, `no beat ${id} in ${run.dir}/Script.json`);
  const beat = run.script.beats[index];
  invariant(beat.visual.type === "scene", `beat ${id} is ${beat.visual.type}, not a scene`);
  const tb = run.timeline.beats.find((b) => b.id === id);
  invariant(tb, `no timeline beat ${id}`);
  const fps = run.timeline.fps, from = Math.round(tb.start * fps);
  return { beat: beat as Script["beats"][number] & { visual: SceneModuleVisual }, index, start: from / fps, seconds: Math.max(1, Math.round(tb.end * fps) - from) / fps };
}

/**
 * Stage and compose a one-beat bench of scene `id` with `file` as its module, in a temp dir: the run's run.json and
 * post with a one-beat script and timeline (the beat moved to 0, its words with it), staged by Build.stageRun (palette,
 * faces, badge, corner logo exactly as a render) and composed by Compose.composeBench. The disclaimer rides every beat
 * that starts inside its window, as in the render: the window is Theme disclaimerWindow of the run's whole length,
 * shifted to the beat's own time (props.disclaimerWindow), so a beat that opens at 3 s sees the plate until 5.1 s.
 */
async function composeSceneBench(run: RunView, id: string, file: string): Promise<{ entry: string; props: EssayProps; cleanup: () => void }> {
  const { stageRun } = await import("./Build.ts");
  const { composeBench } = await import("./Compose.ts");
  const { beat, start, seconds } = sceneBeat(run, id);
  const tmp = mkdtempSync(join(tmpdir(), "ve-scene-bench-"));
  const cleanup = () => rmSync(tmp, { recursive: true, force: true });
  try {
    const src = runPaths(run.dir), dst = runPaths(join(tmp, "run"));
    mkdirSync(dst.narration, { recursive: true });
    mkdirSync(dst.source, { recursive: true });
    if (existsSync(src.meta)) copyFileSync(src.meta, dst.meta);
    if (existsSync(join(src.source, "post.json"))) copyFileSync(join(src.source, "post.json"), join(dst.source, "post.json"));
    const tb = run.timeline.beats.find((b) => b.id === id)!;
    const total = seconds + BENCH_TAIL;
    writeJson(dst.script, { ...run.script, slug: `${run.script.slug}-bench`, beats: [beat] });
    writeJson(dst.timeline, { ...run.timeline, gap: 0, total, beats: [{ ...tb, start: 0, end: seconds, words: tb.words.map((w) => ({ ...w, s: w.s - start, e: w.e - start })) }] });
    writeFileSync(dst.narrationWav, silentWav(total));
    const stage = join(tmp, "stage");
    const { props } = stageRun(dirname(dst.meta), { stageDir: stage, sceneFiles: { [id]: resolve(file) } });
    const w = disclaimerWindow(run.timeline.total);
    if (props.disclaimer && start < w.to) props.disclaimerWindow = { from: 0, to: w.to - start };
    else delete props.disclaimer;
    const { entry } = await composeBench(stage, props);
    return { entry, props, cleanup };
  } catch (e) {
    cleanup();
    throw e;
  }
}

/** One Chrome for a run's scene checks, with up to `tabs` pages at once; calls past that wait their turn. */
export class SceneBench {
  private active = 0;
  private waiting: (() => void)[] = [];
  private constructor(private run: RunView, private browser: { open(file: string, timeoutMs?: number, o?: { watchRequests?: boolean }): Promise<any>; close(): Promise<void> }, private tabs: number) {}

  /** Reads the run's Script.json and timeline.json and launches one sandboxed Chrome (DesignAudit AuditBrowser). */
  static async open(runDir: string, o: { tabs?: number } = {}): Promise<SceneBench> {
    const { AuditBrowser } = await import("./DesignAudit.ts");
    return new SceneBench(loadRunView(runDir), await AuditBrowser.launch(), Math.max(1, o.tabs ?? 3));
  }

  private async turn<T>(f: () => Promise<T>): Promise<T> {
    if (this.active >= this.tabs) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
    try { return await f(); } finally { this.active--; this.waiting.shift()?.(); }
  }

  /**
   * Static then runtime rules for `file` as beat `beat`'s module; writes Scenes/lint/<beat>.json, and the manifest entry
   * when `file` is the beat's own module. Source a safety rule refuses is never run, except with `runRefused`, which runs
   * the runtime rules anyway (the page's CSP and the bench's own checks are the second layer, and SceneCheck.test.ts
   * proves them on code the static rules would stop); the scenes stage and the CLI never pass it.
   */
  lint(beat: string, file: string, o: { runRefused?: boolean } = {}): Promise<SceneLintReport> {
    return this.turn(async () => {
      const t0 = Date.now();
      const bytes = readFileSync(file);
      const { beat: b } = sceneBeat(this.run, beat);
      const problems = staticLint(bytes.toString("utf8"), { onScreenText: b.visual.onScreenText, postText: this.run.postText });
      let samples = 0;
      // Source that breaks a safety rule is never run.
      if (o.runRefused || !problems.some((p) => UNSAFE.has(p.rule))) {
        const r = await this.runtime(beat, file);
        problems.push(...r.problems);
        samples = r.samples;
      }
      const report: SceneLintReport = { beat, file: resolve(file), sha256: sha256(bytes), ok: problems.length === 0, problems, samples, ms: Date.now() - t0 };
      recordSceneLint(this.run.dir, report);
      return report;
    });
  }

  private async runtime(id: string, file: string): Promise<{ problems: SceneProblem[]; samples: number }> {
    const problems: SceneProblem[] = [];
    const seen = new Set<string>();
    const add = (p: SceneProblem) => { const k = `${p.rule}|${p.detail}`; if (!seen.has(k)) { seen.add(k); problems.push(p); } };
    let bench: Awaited<ReturnType<typeof composeSceneBench>>;
    try { bench = await composeSceneBench(this.run, id, file); }
    catch (e) { return { problems: [{ rule: "throws", detail: `bench: ${(e as Error).message.split("\n")[0]}` }], samples: 0 }; }
    const deadline = Date.now() + BENCH_CAP_S * 1000;
    const over = () => Date.now() > deadline;
    const overCap = (where: string) => add({ rule: "budget", detail: `the bench ran past its ${BENCH_CAP_S} s cap ${where}; stopped there` });
    let page: any;
    let samples = 0;
    try {
      try { page = await this.browser.open(bench.entry, BENCH_READY_MS, { watchRequests: true }); }
      catch (e) { return { problems: [{ rule: "throws", detail: `build or layout: ${(e as Error).message.split("\n")[0]}` }], samples: 0 }; }
      await page.eval(`(${benchAgent.toString()})(${JSON.stringify(id)}, ${JSON.stringify(bench.props.disclaimer ?? null)}), 0`);
      const env = await page.eval("window.__veBench.env()") as { start: number; exitAt: number; seconds: number; safe: Rect; keepOut: Rect; overlays: { rect: Rect; from: number; to: number }[]; colors: string[]; onScreenText: string[]; moments: { at: number | null }[] };
      const settle = Number(await page.eval(`Number(document.querySelector('[data-ve-beat=${JSON.stringify(id)}]').dataset.veSettle)`));
      const { KEEP_OUT } = await import("./Theme.ts");
      const dom = await page.eval("window.__veBench.keepOut()") as Rect;
      if ((["x", "y", "w", "h"] as const).some((k) => Math.abs(dom[k] - KEEP_OUT[k]) > 1)) add({ rule: "keep-out", detail: `the page's badge keep-out ${fmtRect(dom)} is not Theme KEEP_OUT ${fmtRect(KEEP_OUT)}` });
      for (const d of await page.eval("window.__veBench.integrity()") as string[]) add({ rule: "global", detail: `after build and layout: ${d}` });
      const times = sampleTimes(env.seconds, env.moments.map((m) => m.at), settle);
      const faces = bench.props.fonts;
      const frame = { x: 0, y: 0, w: 1920, h: 1080 };
      for (const t of times) {
        if (over()) { overCap(`at t=${t.toFixed(3)}`); return { problems, samples }; }
        let s: PageSample;
        const t0 = Date.now();
        try { s = await page.eval(`window.__veBench.sample(${t})`, { runMs: SAMPLE_RUN_MS, timeoutMs: SAMPLE_RUN_MS + 15_000 }) as PageSample; }
        catch (e) {
          // A sample that ran its whole allowance is a runaway update (CDP terminated it): later samples would only run away again.
          if (Date.now() - t0 >= SAMPLE_RUN_MS - 50) { add({ rule: "budget", detail: `update(${t.toFixed(3)}) ran past ${SAMPLE_RUN_MS} ms and was stopped (a runaway loop); no later sample was taken`, at: t }); return { problems, samples }; }
          add({ rule: "throws", detail: `update(${t.toFixed(3)}): ${(e as Error).message}`, at: t });
          continue;
        }
        samples++;
        if (s.outside) add({ rule: "global", detail: `update(${t.toFixed(3)}) changed the page outside its own root (${s.outside})`, at: t });
        for (const r of s.rects) {
          if (!inside(r, frame)) add({ rule: "frame", detail: `ink ${fmtRect(r)} leaves the frame`, at: t });
          else if (!inside(r, env.safe)) add({ rule: "safe", detail: `ink ${fmtRect(r)} leaves the safe box ${fmtRect(env.safe)}`, at: t });
          if (meets(r, env.keepOut)) add({ rule: "keep-out", detail: `ink ${fmtRect(r)} meets the badge keep-out ${fmtRect(env.keepOut)}`, at: t });
          for (const o of env.overlays) if (t >= o.from && t <= o.to && meets(r, o.rect)) add({ rule: "overlay", detail: `ink ${fmtRect(r)} meets an overlay ${fmtRect(o.rect)} inside its window ${o.from.toFixed(2)}–${o.to.toFixed(2)} s`, at: t });
        }
        for (const c of s.colours) if (!paletteColour(c.value, env.colors)) add({ rule: "colour", detail: `<${c.tag}> ${c.prop} ${c.value} is not an env colour or a mix of two`, at: t });
        for (const x of s.texts) {
          const fam = x.family.split(",")[0].trim().replace(/^["']|["']$/g, "");
          if (!faces.some((f) => f.family === fam && f.weight === x.weight && f.style === x.style)) add({ rule: "face", detail: `"${x.text.slice(0, 40)}" is set in ${fam} ${x.weight} ${x.style}, not a staged face`, at: t });
          if (!x.code && x.transform !== "uppercase" && /\p{Ll}/u.test(x.text) && x.text === x.text.toLowerCase()) add({ rule: "case", detail: `"${x.text.slice(0, 40)}" is all lowercase`, at: t });
          if (!onBoard(x.text, env.onScreenText)) add({ rule: "text-off-board", detail: `"${x.text.slice(0, 40)}" is not on the board`, at: t });
        }
      }
      if (over()) { overCap("before the determinism read"); return { problems, samples }; }
      try {
        const d = await page.eval(`window.__veBench.determinism(${JSON.stringify(times)})`, { runMs: DETERMINISM_RUN_MS, timeoutMs: DETERMINISM_RUN_MS + 15_000 }) as { bad: { t: number; how: string }[]; medianMs: number };
        if (d.bad.length) add({ rule: "determinism", detail: `${d.bad.length} sample(s) differ, first at ${d.bad[0].t.toFixed(3)} s ${d.bad[0].how}`, at: d.bad[0].t });
        if (d.medianMs > 8) add({ rule: "budget", detail: `median update ${d.medianMs.toFixed(2)} ms (budget 8 ms)` });
      } catch (e) { add({ rule: "throws", detail: `rebuild: ${(e as Error).message}` }); }
      const still = await this.still(page, env.start, env.exitAt, deadline);
      if (still === "over") overCap("in the still read");
      else for (const p of still) add(p);
      for (const d of await page.eval("window.__veBench.integrity()") as string[]) add({ rule: "global", detail: `after the samples: ${d}` });
      for (const err of page.errors as string[]) add({ rule: "throws", detail: err });
      for (const u of foreignRequests(page.requests as string[], dirname(bench.entry))) add({ rule: "network", detail: `the page asked for ${u.slice(0, 120)}: scenes load nothing` });
      return { problems, samples };
    } finally {
      await page?.close();
      bench.cleanup();
    }
  }

  /** The still rule: the composited frame at 4 fps and 480x270, badge column cut (Assay motionAnalysis), never still past Preview NEAR.still inside [start, exitAt]. "over" when the bench cap ran out first. */
  private async still(page: any, start: number, exitAt: number, deadline: number): Promise<SceneProblem[] | "over"> {
    const { motionAnalysis, MOTION } = await import("../../Assay/Tools/VideoEvalChecks.ts");
    const { grayDown, NEAR } = await import("./Preview.ts");
    const n = Math.floor((exitAt - start) * MOTION.fps) + 1;
    if (n < 2) return [];
    const stack = new Uint8Array(n * MOTION.w * MOTION.h);
    for (let i = 0; i < n; i++) {
      if (Date.now() > deadline) return "over";
      // A frame that throws is the throws rule's; the still read stops there.
      try { await page.eval(`window.__veBench.paint(${start + i / MOTION.fps})`, { runMs: SAMPLE_RUN_MS, timeoutMs: SAMPLE_RUN_MS + 15_000 }); } catch { return []; }
      stack.set(grayDown(await page.screenshot({ x0: 0, y0: 0, x1: 1920, y1: 1080 }), MOTION.w, MOTION.h), i * MOTION.w * MOTION.h);
    }
    const m = motionAnalysis(stack, MOTION.w, MOTION.h, Math.round(MOTION.w * MOTION.badgeCut));
    const out: SceneProblem[] = [];
    let runAt = -1;
    m.pairs.forEach((p: { kind: string }, i: number) => {
      const still = p.kind !== "content";
      if (still && runAt < 0) runAt = i;
      if ((!still || i === m.pairs.length - 1) && runAt >= 0) {
        const len = (i + (still ? 1 : 0) - runAt) / MOTION.fps;
        if (len > NEAR.still) out.push({ rule: "still", detail: `the frame holds still ${len.toFixed(2)} s from ${(start + runAt / MOTION.fps).toFixed(2)} s (at most ${NEAR.still} s)`, at: start + runAt / MOTION.fps });
        runAt = -1;
      }
    });
    return out;
  }

  /** PNGs of the bench at beat-local `times`, written to `<outDir | run/Scenes/preview/<beat>>/t<sec>.png`. */
  preview(beat: string, file: string, times: number[], o: { guides?: boolean; outDir?: string } = {}): Promise<string[]> {
    return this.turn(async () => {
      const outDir = o.outDir ?? join(scenePaths(this.run.dir).preview, beat);
      mkdirSync(outDir, { recursive: true });
      const bench = await composeSceneBench(this.run, beat, file);
      let page: any;
      try {
        page = await this.browser.open(bench.entry, 60_000);
        await page.eval(`(${benchAgent.toString()})(${JSON.stringify(beat)}, ${JSON.stringify(bench.props.disclaimer ?? null)}), 0`);
        const files: string[] = [];
        for (const t of times) {
          await page.eval(`window.__veBench.paint(${t}), window.__veBench.guides(${!!o.guides}, ${t})`);
          const f = join(outDir, `t${t}.png`);
          writeFileSync(f, await page.cdpPng());
          files.push(f);
        }
        return files;
      } finally {
        await page?.close();
        bench.cleanup();
      }
    });
  }

  async close(): Promise<void> { await this.browser.close(); }
}

// ---------- CLI ----------

const USAGE = [
  "usage: SceneCheck.ts preview --run <slug|dir> --beat <id> --at 0.5,2,4.25 [--file <path.scene.ts>] [--guides] [--out <dir>]",
  "       SceneCheck.ts lint --run <slug|dir> [--beat <id>] [--file <path.scene.ts>] [--json]",
].join("\n");

async function main(argv: string[]): Promise<number> {
  // A flag given without its value is a usage error, never a silent default.
  const flags = ["--run", "--beat", "--file", "--at", "--out"];
  if (flags.some((f) => argv.includes(f) && (!argValue(argv, f) || argValue(argv, f)!.startsWith("--")))) { console.error(USAGE); return 2; }
  const cmd = argv[0], run = argValue(argv, "--run"), beat = argValue(argv, "--beat"), file = argValue(argv, "--file");
  const at = argValue(argv, "--at");
  if ((cmd !== "preview" && cmd !== "lint") || !run || (cmd === "preview" && (!beat || !at)) || (file && !beat)) { console.error(USAGE); return 2; }
  const times = at ? at.split(",").map(Number) : [];
  if (times.some((t) => !Number.isFinite(t) || t < 0)) { console.error(USAGE); return 2; }
  const dir = resolveRunDir(run);
  const script = readJson<Script>(runPaths(dir).script);
  const beats = beat ? [beat] : script.beats.filter((b) => b.visual.type === "scene").map((b) => b.id);
  if (!beats.length) { console.error(`${dir}: no scene beats`); return 2; }
  const bench = await SceneBench.open(dir);
  try {
    if (cmd === "preview") {
      for (const f of await bench.preview(beat!, file ?? scenePaths(dir).module(beat!), times, { guides: hasFlag(argv, "--guides"), outDir: argValue(argv, "--out") })) console.log(f);
      return 0;
    }
    const reports = await Promise.all(beats.map((id) => bench.lint(id, file ?? scenePaths(dir).module(id))));
    if (hasFlag(argv, "--json")) console.log(JSON.stringify(reports, null, 2));
    else for (const r of reports) {
      console.log(`${r.ok ? "✓" : "✗"} ${r.beat} ${basename(r.file)} · ${r.samples} samples · ${(r.ms / 1000).toFixed(1)} s`);
      for (const p of r.problems) console.log(`  ${p.rule}${p.line ? ` (line ${p.line})` : ""}${p.at !== undefined ? ` @${p.at.toFixed(2)}s` : ""}: ${p.detail}`);
    }
    return reports.every((r) => r.ok) ? 0 : 1;
  } finally {
    await bench.close();
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
