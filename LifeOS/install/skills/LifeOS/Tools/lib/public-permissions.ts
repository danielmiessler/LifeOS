import { LEGACY_EXEC_ALLOW } from "./exec-allow";

/**
 * Permission rules for public installs.
 *
 * An allow rule can bypass the classifier when the user has no auto-mode policy.
 * Scope edit rules to user data and ask before actions that can change running
 * code, read credentials, or contact external services.
 *
 * Claude Code evaluates deny, then ask, then allow, first match wins, and Edit rules cover every file-writing tool
 * (code.claude.com/docs/en/permissions). The blanket "Edit(~/.claude/**)" is replaced by allows for the two data trees
 * only, so new system surfaces ask by default. Actions on code and command-running
 * config inside those trees still ask. InstallEngine.grantDataHome covers the separate data home.
 *
 * Bash path rules match command text. Filesystem read denies apply to resolved paths while the sandbox is active.
 */

/** The data trees the system keeps current without a prompt. */
export const PUBLIC_EDIT_ALLOW: readonly string[] = ["Edit(~/.claude/LIFEOS/USER/**)", "Edit(~/.claude/LIFEOS/MEMORY/**)"];

const ROOT = "~/.claude";
const USER = `${ROOT}/LIFEOS/USER`;
const MEMORY = `${ROOT}/LIFEOS/MEMORY`;
const DATA = "~/.config/LIFEOS";
const DATA_USER = `${DATA}/USER`;
const GIT_EDIT_ASK = [".git", ".git/**", "**/.git", "**/.git/**"];
const SHARED_EDIT_ASK = [
  ...["ts", "tsx", "js", "mjs", "cjs", "sh", "zsh", "bash", "py", "swift", "lua"].map((ext) => `**/*.${ext}`),
  ...GIT_EDIT_ASK,
];

const SYSTEM_EDIT_ASK = [
  "hooks/**", "skills/**", "agents/**", "commands/**", "plugins/**", "settings*.json",
  "CLAUDE.md", ".mcp.json", "MCPs/**", "LIFEOS/CONSTITUTION.md", "LIFEOS/TOOLS/**", "LIFEOS/STATUSLINE/**",
  "LIFEOS/PULSE/**", "LIFEOS/WORKFLOWS/**",
];

const USER_CONTROL_PATHS = [
  "CONFIG/**",
  "CUSTOMIZATIONS/**",
  "SECURITY/**",
  "WORKFLOWS/**",
  "WORK/config.yaml", "INBOX/senders.yaml", "CONDUIT/config.json", "RELAY/state/bridge-config.json",
];

// The pre-install skill cannot import the runtime StartupContext. The audit test checks this list against it.
const USER_EDIT_ASK = [
  ...USER_CONTROL_PATHS,
  "CONFIG/services.json",
  "CONFIG/settings.user.json",
  "PRINCIPAL/PRINCIPAL_IDENTITY.md",
  "DIGITAL_ASSISTANT/DA_IDENTITY.md",
  "CONFIG/PREFERENCES.md",
];

const FIRST_RUN_NOTE = "STATE/first-run-note.md";

// Startup instructions, merge authority, terminal endpoints, and hook coverage are consumed outside the sandbox.
const MEMORY_DENY_WRITE = [
  FIRST_RUN_NOTE, "STATE/startup-prompt.md", "STATE/settings-merge-snapshot.json",
  "STATE/kitty-env.json", "STATE/kitty-sessions/**", "STATE/function-hooks/**", "STATE/prompt-origin/**",
  "STATE/work-repo-verification.json", "STATE/Proof/receipts/**",
  "STATE/mail-gate/command-recipients.json", "STATE/pii-skip-approvals.jsonl", "STATE/agent-budget/extensions.jsonl",
];

const editAsk = (prefix: string, paths: readonly string[]) => paths.map((path) => `Edit(${prefix}/${path})`);

export const dataHomeEditAsk = (prefix: string): string[] =>
  editAsk(prefix, [...SHARED_EDIT_ASK, ...USER_EDIT_ASK, `MEMORY/${FIRST_RUN_NOTE}`]);

/** Edits that change what runs or what the model is told require a prompt. */
export const PUBLIC_EDIT_ASK: readonly string[] = [
  ...editAsk(ROOT, [...SHARED_EDIT_ASK, ...SYSTEM_EDIT_ASK]),
  ...editAsk(USER, USER_EDIT_ASK),
  ...editAsk(DATA_USER, [...SHARED_EDIT_ASK, ...USER_CONTROL_PATHS]),
  ...editAsk(MEMORY, [FIRST_RUN_NOTE]),
  "Edit(**/.git)",
  "Edit(**/.git/**)",
];

/** Credential files outside ~/.claude/.env: never read. A Read deny also blocks edits to them. */
export const CREDENTIAL_PATHS: readonly string[] = [
  "~/.netrc", "~/.npmrc", "~/.pypirc", "~/.git-credentials", "~/.config/gh/hosts.yml",
  "~/.docker/config.json", "~/.kube/config", "~/.aws/credentials", "~/.ssh/id_*",
  "~/.claude/.credentials.json", "~/.codex/auth.json", "~/.config/gcloud/**",
];

// Sandbox.carbon2.test.ts checks these portable paths against the worker credential policy in Sandbox.ts.
const CREDENTIAL_DIRECTORIES = [
  "~/.ssh", "~/.aws", "~/.gnupg", "~/.config/gh", "~/.config/hub", "~/.config/gcloud", "~/.azure",
  "~/.kube", "~/.docker", "~/.password-store", "~/.config/op", "~/.gemini", "~/.codex",
  "~/Library/Keychains", "~/Library/Cookies", "~/Library/Containers/com.apple.Safari", "~/Library/Safari",
  "~/.mozilla", "~/.config/google-chrome", "~/.config/chromium", "~/.config/BraveSoftware",
  "~/.config/microsoft-edge", "~/.config/vivaldi", "~/.local/share/keyrings", "/Library/Keychains",
  ...["Google/Chrome", "Google/Chrome Beta", "Google/Chrome Canary", "Chromium", "BraveSoftware", "Microsoft Edge",
    "Arc", "Vivaldi", "com.operasoftware.Opera", "Firefox", "zen"].map((browser) => `~/Library/Application Support/${browser}`),
  `${USER}/CONFIG/CREDENTIALS`, `${DATA_USER}/CONFIG/CREDENTIALS`,
];

const CREDENTIAL_FILES = [
  "~/.netrc", "~/.git-credentials", "~/.config/git/credentials", "~/.npmrc", "~/.yarnrc", "~/.yarnrc.yml", "~/.pypirc",
  "~/.cargo/credentials", "~/.cargo/credentials.toml", "~/.gem/credentials", "~/.terraform.d/credentials.tfrc.json",
  "/private/var/db/SystemKey",
  `${ROOT}/.credentials.json`, `${ROOT}/.env`, `${ROOT}/.env.*`, `${ROOT}/credentials.env`,
  `${DATA}/.env`, `${DATA}/credentials.env`, `${DATA_USER}/.env`,
];

const KEYCHAIN_COMMANDS = ["security", "/usr/bin/security"];
const KEYCHAIN_DENIES = ["find-generic-password*", "find-internet-password*", "dump-keychain*", "*lifeos-age-identity*", "*lifeos-sendgate-mint*"];

// Linux keeps the send-gate mint key in the Secret Service (libsecret), so the same key gets the Linux readers denied
// by name: the secret-tool verbs, the service name, and the D-Bus and Python clients that reach it without secret-tool.
const LINUX_KEYRING_DENIES = [
  "*secret-tool lookup*", "*secret-tool search*", "*lifeos-sendgate-mint*",
  "*org.freedesktop.secrets*", "*org.freedesktop.Secret.*", "*secretstorage*",
];

// With the sandbox unavailable, path-bearing arguments can be relative to the shell's cwd or expanded from HOME.
const credentialOperand = (path: string) => path.replace(/^(?:~\/|\/)/, "");
const CREDENTIAL_OPERANDS = [
  ...CREDENTIAL_DIRECTORIES.map((path) => `${credentialOperand(path)}/`),
  ...CREDENTIAL_FILES.filter((path) => !path.endsWith("*")).map(credentialOperand),
  "CONFIG/CREDENTIALS/", ".env", "credentials.env",
];

const REMOTE_ALL = "Bash(git remote:*)";
const REMOTE_INSPECTION = ["Bash(git remote)", "Bash(git remote -v)", "Bash(git remote --verbose)", "Bash(git remote get-url:*)", "Bash(git remote show -n:*)"];
const REMOTE_MUTATIONS = ["add", "remove", "rm", "rename", "set-url", "set-head", "set-branches", "prune", "update"];
const GIT_MUTATIONS = ["commit", ...REMOTE_MUTATIONS.flatMap((verb) => [`remote ${verb}`, `remote * ${verb}`])];
const commandForms = (command: string) => [`Bash(${command})`, `Bash(${command} *)`];

export const PUBLIC_DENY: readonly string[] = [
  // The Read tool is pre-approved bare, so every credential folder and file the sandbox denies to the shell is
  // denied to Read as well. Project and install .env files stay asks (PUBLIC_READ_ASK, settings ask rules), and the
  // install's own USER/CONFIG/CREDENTIALS stays out: no deny touches LifeOS user data, and setup writes keys there.
  ...new Set([
    ...CREDENTIAL_PATHS,
    ...CREDENTIAL_DIRECTORIES.filter((d) => !d.startsWith(USER) && !d.startsWith(DATA_USER)).map((d) => `${d}/**`),
    ...CREDENTIAL_FILES.filter((f) => !/(^|\/)(\.env(\.\*)?|credentials\.env)$/.test(f)),
  ].map((p) => `Read(${p})`)),
  ...CREDENTIAL_PATHS.map((p) => `Bash(* ${p}*)`),
  ...KEYCHAIN_COMMANDS.flatMap((bin) => KEYCHAIN_DENIES.map((verb) => `Bash(${bin} ${verb})`)),
  ...LINUX_KEYRING_DENIES.map((rule) => `Bash(${rule})`),
  // The evidence GrantMint reads that a prompt came from the principal: nothing an agent runs may read or write it.
  "Bash(*STATE/prompt-origin*)", "Bash(*HookBridge.ts prompt-origin*)", `Edit(${MEMORY}/STATE/prompt-origin/**)`,
];

/** A project's own env files are often needed for dev work, so they ask instead of deny. */
export const PUBLIC_READ_ASK: readonly string[] = ["Read(**/.env)", "Read(**/.env.*)"];

export const PUBLIC_BASH_ASK: readonly string[] = [
  "Bash(git * --output*)", "Bash(git *--output=*)",
  ...KEYCHAIN_COMMANDS.map((bin) => `Bash(${bin} *)`),
  ...CREDENTIAL_DIRECTORIES.map((path) => `Bash(* ${path}/*)`),
  ...CREDENTIAL_FILES.map((path) => `Bash(* ${path.endsWith("*") ? path : `${path}*`})`),
  ...new Set(CREDENTIAL_OPERANDS.map((path) => `Bash(* *${path}*)`)),
  ...[...CREDENTIAL_DIRECTORIES.map(credentialOperand), "CONFIG/CREDENTIALS"].map((path) => `Bash(cd *${path}*)`),
  ...["git", "*/git"].flatMap((bin) => GIT_MUTATIONS.flatMap((verb) => [
    ...commandForms(`${bin} ${verb}`), ...commandForms(`${bin} * ${verb}`),
  ])),
  ...["launchctl", "*/launchctl"].flatMap((bin) => ["start", "stop"].flatMap((verb) => commandForms(`${bin} ${verb}`))),
];

const BLANKET_EDIT = "Edit(~/.claude/**)";

/** Retired pre-approvals are removed by exact rule string. */
export const PUBLIC_ALLOW_DROP: readonly string[] = [
  BLANKET_EDIT, "NotebookEdit", "Bash(pbpaste)", "Bash(pbcopy)", "Bash(git fetch:*)", "Bash(git pull:*)",
  REMOTE_ALL, "Bash(git commit:*)", "Bash(launchctl start:*)", "Bash(launchctl stop:*)",
  "Edit(~/Projects/**)", "Edit(~/Downloads/**)", "Edit(**/tmp/**)", "Edit(/private/tmp/**)", "Edit(/tmp/**)",
  "Edit(/var/folders/**)", "Edit(tmp/**)",
];

const ADD = { allow: PUBLIC_EDIT_ALLOW, ask: [...PUBLIC_EDIT_ASK, ...PUBLIC_READ_ASK, ...PUBLIC_BASH_ASK], deny: PUBLIC_DENY };

const sandboxPath = (path: string) => path.endsWith("/**") ? path.slice(0, -3) : path;
const sandboxPaths = (prefix: string, paths: readonly string[]) => [...new Set(paths.map((path) => `${prefix}/${sandboxPath(path)}`))];
const sandboxUserDeny = (prefix: string) => [
  ...sandboxPaths(prefix, [...SHARED_EDIT_ASK, ...USER_EDIT_ASK, "**/.env", "**/.env.*"]),
  ...sandboxPaths(`${prefix}/MEMORY`, MEMORY_DENY_WRITE),
];

const SANDBOX_FILESYSTEM = {
  allowWrite: [MEMORY, USER, DATA_USER],
  denyWrite: [
    ...sandboxPaths(ROOT, [...GIT_EDIT_ASK, ...SYSTEM_EDIT_ASK]),
    ...sandboxUserDeny(USER),
    ...sandboxUserDeny(DATA_USER),
    ...sandboxPaths(MEMORY, [...SHARED_EDIT_ASK, ...MEMORY_DENY_WRITE]),
    // Match the data home restrictions installed by InstallEngine.grantDataHome.
    ...sandboxPaths(DATA_USER, ["CONFIG/CREDENTIALS", "PRINCIPAL/PRINCIPAL_MEMORY.md", "DIGITAL_ASSISTANT/DA_MEMORY.md"]),
  ],
  denyRead: [...new Set([...CREDENTIAL_PATHS, ...CREDENTIAL_DIRECTORIES, ...CREDENTIAL_FILES, "**/.env*", "**/credentials.env"])],
};

type Perms = Record<string, unknown>;
type Bucket = keyof typeof ADD;
export interface PermissionChange { bucket: Bucket; rule: string; action: "added" | "removed" }
const BUCKETS = ["allow", "ask", "deny"] as const;

function appendValues(value: unknown): unknown[] | undefined {
  if (!value || typeof value !== "object" || !("__merge" in value) || value.__merge !== "append") return undefined;
  if ("values" in value && Array.isArray(value.values)) return value.values;
  return undefined;
}

const rules = (value: unknown): unknown[] => Array.isArray(value) ? value : appendValues(value) ?? [];
const identity = (rule: string) => rule;

/** Compare rule lists, including append annotations, without reporting other settings values. */
export function permissionChanges(before: Perms, after: Perms): PermissionChange[] {
  return BUCKETS.flatMap((bucket) => {
    const old = new Set(rules(before[bucket]));
    const next = new Set(rules(after[bucket]));
    return [
      ...[...old].flatMap((rule) => typeof rule === "string" && !next.has(rule) ? [{ bucket, rule, action: "removed" as const }] : []),
      ...[...next].flatMap((rule) => typeof rule === "string" && !old.has(rule) ? [{ bucket, rule, action: "added" as const }] : []),
    ];
  });
}

interface HardeningOptions {
  mapRule?: (rule: string) => string;
  mapSandboxPath?: (path: string) => string;
  sandboxDataHome?: string;
  overlay?: boolean;
  preserveAllow?: boolean;
  retireExec?: boolean;
  settings?: Perms;
}

const record = (value: unknown): Perms | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Perms : undefined;

function sandboxRecord(current: Perms, key: string, path: string): Perms {
  if (!Object.hasOwn(current, key)) current[key] = {};
  const value = record(current[key]);
  if (!value || Object.hasOwn(value, "__merge")) throw new Error(`invalid ${path} block`);
  return value;
}

function addSandboxEntries(current: Perms, key: string, entries: string[], path: string, overlay: boolean, retired: readonly unknown[] = []): void {
  if (!Object.hasOwn(current, key)) current[key] = [];
  const value = current[key];
  const existing = Array.isArray(value) ? value : overlay ? appendValues(value) : undefined;
  if (!existing || existing.some((entry) => typeof entry !== "string")) throw new Error(`invalid ${path} list`);
  for (let i = existing.length - 1; i >= 0; i--) if (retired.includes(existing[i])) existing.splice(i, 1);
  for (const entry of entries) if (!existing.includes(entry)) existing.push(entry);
}

function hardenSandbox(settings: Perms, mapPath: (path: string) => string, overlay: boolean): void {
  const sandbox = sandboxRecord(settings, "sandbox", "sandbox");
  // Missing overlay keys inherit at merge time, including the live sandbox opt-out.
  if (!overlay) {
    const network = sandboxRecord(sandbox, "network", "sandbox.network");
    if (!Object.hasOwn(sandbox, "enabled")) sandbox.enabled = true;
    if (!Object.hasOwn(sandbox, "autoAllowBashIfSandboxed")) sandbox.autoAllowBashIfSandboxed = true;
    if (!Object.hasOwn(network, "allowLocalBinding")) network.allowLocalBinding = true;
    addSandboxEntries(network, "allowedDomains", [], "sandbox.network.allowedDomains", false);
  }
  if (overlay && !Object.hasOwn(sandbox, "filesystem")) return;
  const filesystem = sandboxRecord(sandbox, "filesystem", "sandbox.filesystem");
  for (const [key, entries] of Object.entries(SANDBOX_FILESYSTEM)) {
    if (overlay && !Object.hasOwn(filesystem, key)) continue;
    const mapped = entries.map(mapPath);
    // Move shipped grants to the selected roots and keep existing restrictions.
    const retired = key === "allowWrite" ? entries.filter((entry) => !mapped.includes(entry)) : [];
    addSandboxEntries(filesystem, key, mapped, `sandbox.filesystem.${key}`, overlay, retired);
  }
}

/** Apply the shipped policy in place while preserving the user layer's append semantics. */
export function hardenPublicPermissions(perms: Perms, options: HardeningOptions = {}): Perms {
  const { mapRule = identity, mapSandboxPath = mapRule, sandboxDataHome, overlay = false, preserveAllow = false, retireExec = false, settings } = options;
  const dataHome = sandboxDataHome?.replace(/\/$/, "");
  const mapPermission = (rule: string) => {
    if (!dataHome) return mapRule(rule);
    const editPrefix = `Edit(${DATA}/`;
    if (rule.startsWith(editPrefix)) {
      const absoluteMarker = dataHome.startsWith("/") ? "/" : "";
      return `Edit(${absoluteMarker}${dataHome}/${rule.slice(editPrefix.length)}`;
    }
    const bashPrefix = `Bash(* ${DATA}/`;
    if (rule.startsWith(bashPrefix)) return `Bash(* ${dataHome}/${rule.slice(bashPrefix.length)}`;
    return mapRule(rule);
  };
  // Release export already filters exec rules as a class. The installer revokes only the exact legacy entries.
  const retired = retireExec ? [...PUBLIC_ALLOW_DROP, ...LEGACY_EXEC_ALLOW] : PUBLIC_ALLOW_DROP;
  const drop = new Set([...retired, ...retired.map(mapPermission)]);
  for (const bucket of BUCKETS) {
    const current = perms[bucket];
    const appended = appendValues(current);
    const remove = current && typeof current === "object" && "__merge" in current && current.__merge === "remove";
    if (overlay && remove && bucket === "allow") continue;
    if (current !== undefined && !Array.isArray(current) && !(overlay && (appended || remove))) {
      throw new Error(`invalid permissions.${bucket} rule list`);
    }
    const existing = rules(current);
    const next = existing.filter((rule) => bucket !== "allow" || typeof rule !== "string" || !drop.has(rule));
    if (bucket === "allow" && existing.includes(REMOTE_ALL)) {
      for (const rule of REMOTE_INSPECTION) if (!next.includes(rule)) next.push(rule);
    }
    // Existing profiles keep their narrower allow list. Replace the retired blanket only with its data-tree subset.
    const replaceBlanket = existing.includes(BLANKET_EDIT) || existing.includes(mapRule(BLANKET_EDIT));
    if (bucket !== "allow" || !preserveAllow || replaceBlanket) {
      for (const rule of ADD[bucket].map(mapPermission)) if (!next.includes(rule)) next.push(rule);
    }
    if (current === undefined && !next.length) continue;
    // A formerly nonempty override must not turn into an empty overlay array, which MergeSettings treats as inheritance.
    if (overlay && bucket === "allow" && Array.isArray(current) && current.length && !next.length) {
      perms[bucket] = { __merge: "remove" };
    } else {
      perms[bucket] = overlay && (appended || !Array.isArray(current)) ? { __merge: "append", values: next } : next;
    }
  }
  // A user layer without a sandbox inherits it from the system layer.
  if (settings && (!overlay || Object.hasOwn(settings, "sandbox"))) {
    hardenSandbox(settings, (path) => dataHome !== undefined && path.startsWith(`${DATA}/`)
      ? dataHome + path.slice(DATA.length)
      : mapSandboxPath(path), overlay);
  }
  return perms;
}

export function hardenSettingsPermissions(settings: Perms, options?: HardeningOptions): PermissionChange[] {
  const current = settings.permissions === undefined ? {} : settings.permissions;
  if (!current || typeof current !== "object" || Array.isArray(current)) throw new Error("invalid permissions block");
  const before = current as Perms;
  const after = hardenPublicPermissions({ ...before }, { ...options, retireExec: true, settings });
  settings.permissions = after;
  return permissionChanges(before, after);
}

/** Check the permission rules and, when given the full public settings, the Bash sandbox. */
export function publicPermissionFailures(perms: Perms | undefined, settings?: Perms): string[] {
  const failures: string[] = [];
  for (const bucket of BUCKETS) {
    for (const rule of ADD[bucket]) if (!rules(perms?.[bucket]).includes(rule)) failures.push(`permissions.${bucket} is missing ${rule}`);
  }
  for (const rule of PUBLIC_ALLOW_DROP) if (rules(perms?.allow).includes(rule)) failures.push(`permissions.allow pre-approves ${rule}`);
  if (settings) {
    const sandbox = record(settings.sandbox);
    const filesystem = record(sandbox?.filesystem);
    const network = record(sandbox?.network);
    if (sandbox?.enabled !== true) failures.push("sandbox.enabled must be true");
    if (sandbox?.autoAllowBashIfSandboxed !== true) failures.push("sandbox.autoAllowBashIfSandboxed must be true");
    if (network?.allowLocalBinding !== true) failures.push("sandbox.network.allowLocalBinding must be true");
    if (!Array.isArray(network?.allowedDomains) || network.allowedDomains.length !== 0) failures.push("sandbox.network.allowedDomains must be empty");
    for (const [key, entries] of Object.entries(SANDBOX_FILESYSTEM)) {
      const existing = filesystem?.[key];
      for (const path of entries) {
        if (!Array.isArray(existing) || !existing.includes(path)) failures.push(`sandbox.filesystem.${key} is missing ${path}`);
      }
    }
  }
  return failures;
}
