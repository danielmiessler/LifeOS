/**
 * Replay core — the provenance config shape and its validator, split from provenance.ts.
 *
 * No imports, so a file loaded straight by Node (the Worker's cloudflare.config.ts, read by the
 * cf CLI) can validate provenance.json without pulling in row.ts, whose extensionless imports
 * only a bundler or Bun resolves. provenance.ts re-exports both names.
 *
 * @version 0.0.1.0
 */

export interface ProvenanceConfig {
  consulting: {
    /** Path patterns: leading ~/ is any home, * stays inside a segment, ** crosses segments; a pattern covers everything under it. */
    cwd_patterns: string[];
    /** Withhold a line whose text names a consulting path, even in a non-consulting session. */
    withhold_lines_naming_paths: boolean;
    /**
     * Customer names: a row whose text or keys name one, as a whole word and in any case, is withheld (#3100). It
     * covers a name that travels with no path (a session name, a task field, a commit message). Absent means none.
     */
    names?: string[];
  };
  /** Optional: an install with no multi-tenant app omits it, and then no tenant rule runs. */
  vector?: {
    home_tenant_id: string;
    home_tenant_slug: string;
    tenant_id_prefix: string;
    /** Regex source for a tenant slug (for example [a-z][a-z0-9]{1,15}). */
    slug_pattern: string;
    /** Rows from these apps (row.app or row.source) are the app's rows, so their tenant fields count even without the prefix. */
    apps: string[];
    /** Field names that hold a tenant id or slug, at any depth. */
    row_fields: string[];
    /** Other tenants known by slug; always withheld. */
    known_other_tenants: string[];
    /** <prefix><word> tokens that are the app's table or column names, not tenants. */
    schema_identifiers: string[];
    /** Synthetic tenants from that app's own tests; not withheld when they appear in text. */
    fixture_slugs: string[];
  };
}

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

/** Validate parsed provenance.json. Throws an Error naming the first bad field; unknown fields (_doc, evidence) are ignored. */
export function parseProvenanceConfig(raw: unknown): ProvenanceConfig {
  const fail = (msg: string): never => { throw new Error(`provenance config: ${msg}`); };
  if (!raw || typeof raw !== "object") fail("not an object");
  const r = raw as Record<string, any>;
  const c = r.consulting, v = r.vector;
  if (!c || typeof c !== "object") fail("consulting missing");
  if (v !== undefined && (!v || typeof v !== "object")) fail("vector must be an object when present");
  if (!strings(c.cwd_patterns)) fail("consulting.cwd_patterns must be a string array");
  for (const p of c.cwd_patterns as string[]) if (!p.startsWith("/") && !p.startsWith("~/")) fail(`pattern ${p} must start with / or ~/`);
  if (c.names !== undefined && !strings(c.names)) fail("consulting.names must be a string array");
  const names = ((c.names ?? []) as string[]).map((n) => n.trim());
  // A one-character name would withhold every row holding that letter as a word, so a name has at least two.
  for (const n of names) if (n.length < 2) fail(`consulting.names entry ${JSON.stringify(n)} must be at least two characters`);
  const consulting = { cwd_patterns: [...c.cwd_patterns], withhold_lines_naming_paths: c.withhold_lines_naming_paths !== false, names };
  if (v === undefined) return { consulting };
  for (const k of ["home_tenant_id", "home_tenant_slug", "tenant_id_prefix", "slug_pattern"]) if (typeof v[k] !== "string" || !v[k]) fail(`vector.${k} must be a non-empty string`);
  for (const k of ["apps", "row_fields", "known_other_tenants", "schema_identifiers", "fixture_slugs"]) if (!strings(v[k])) fail(`vector.${k} must be a string array`);
  let slugRe: RegExp;
  try { slugRe = new RegExp(`^(?:${v.slug_pattern})$`); } catch { return fail("vector.slug_pattern is not a regex"); }
  if (!slugRe.test(v.home_tenant_slug)) fail("vector.home_tenant_slug does not match slug_pattern");
  if (v.home_tenant_id !== v.tenant_id_prefix + v.home_tenant_slug) fail("vector.home_tenant_id must be tenant_id_prefix + home_tenant_slug");
  if ((v.known_other_tenants as string[]).includes(v.home_tenant_slug)) fail("the home tenant cannot be a known other tenant");
  return {
    consulting,
    vector: {
      home_tenant_id: v.home_tenant_id, home_tenant_slug: v.home_tenant_slug, tenant_id_prefix: v.tenant_id_prefix, slug_pattern: v.slug_pattern,
      apps: [...v.apps], row_fields: [...v.row_fields], known_other_tenants: [...v.known_other_tenants],
      schema_identifiers: [...v.schema_identifiers], fixture_slugs: [...v.fixture_slugs],
    },
  };
}
