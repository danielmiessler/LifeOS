// The Pulse modules no release payload carries: their backends (MODULE_BACKEND_PATHS in modules.ts) are private files, so a
// public install reports each one off. Kept free of node imports so the dashboard can read it as well as the daemon.
//
// The nav reads this before /api/config/modules answers (public issue #3301): until the module map lands, and if it never
// does, an entry backed by one of these stays out of the menus, so a public install never offers a page it cannot open.
// Every other entry keeps the fail-open rule. lib/modules.test.ts holds each key to a MODULE_BACKEND_PATHS entry.
export const PRIVATE_MODULES: ReadonlySet<string> = new Set(["homesecurity", "gauntlet", "campaigns", "da", "bunker", "pentest"])
