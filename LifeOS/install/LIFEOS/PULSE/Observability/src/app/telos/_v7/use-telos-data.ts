"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ApiError, useApi } from "@/lib/api";
import { useTemplateMode } from "@/lib/use-template-mode";
import { isScaffoldRow, sampleOf, type SampleTag } from "@/lib/samples";
import { ownTelosDimensions, type Telos } from "./data";
import { plainDeep } from "./plain";

// Type-stable skeleton for personalized installs where the API returns null
// for a field that hasn't been populated yet. Substituting empty arrays /
// blank objects keeps the Telos shape sound (consumers can iterate without
// nullchecking every access) while ensuring no fixture content leaks in.
// Renderers detect emptiness via `.length === 0` or empty-string fields and
// show empty-state guides instead of fixture flavor.
const EMPTY: Telos = {
  owner: { name: "", day: "", streak: 0 },
  idealState: { horizon: "", note: "" },
  dimensions: [],
  snapshot: [],
  problems: [],
  missions: [],
  goals: [],
  metrics: [],
  challenges: [],
  strategies: [],
  projects: [],
  team: [],
  budget: [],
  recommendations: [],
  stranded: { work_no_goal: [], goals_no_strategy: [], strategies_idle: [] },
  subtabs: [],
  preferences: { books: [], films: [], anime: [], characters: [], aphorisms: [], hobbies: [], literature: [] },
  narrativeSeed: { days_into: 0, push_name: "", current_work: "", via_strategy: "", addresses: "", moves_goal: "", serves_mission: "" },
  workNarrative: null,
  currentStateNarrative: null,
  idealStateNarrative: null,
  currentStateBullets: null,
  idealStateBullets: null,
  synthesisParagraph: null,
  synthesisSegments: null,
  recommendedNextAction: null,
};

// The page draws only what the API returned: real where populated, null/empty
// elsewhere (renderers show the shared empty state). `meta.isPersonalized` says
// whether any TELOS content exists yet; a fresh install is the same payload with
// nothing in it, so it draws the invitation to set Telos up, never sample data.
// An unreachable daemon is an error state (see useTelosData), not a page of samples.
export type ApiTelos = Partial<Telos> & { meta?: { isPersonalized?: boolean } };

/** The TELOS lists whose rows carry an id other rows link to. */
const ID_LISTS = ["problems", "missions", "goals", "challenges", "strategies"] as const;
/** Prose the server writes from the rows; one that quotes a placeholder is the template's sentence, not the reader's. */
const PROSE = ["currentStateNarrative", "idealStateNarrative", "synthesisParagraph", "recommendedNextAction"] as const;
const QUOTES_SCAFFOLD = /\(sample\b/i;

type Row = Record<string, unknown>;
const rowsOf = (v: unknown): Row[] | null => (Array.isArray(v) ? (v.filter((r) => r && typeof r === "object") as Row[]) : null);

/**
 * A set-up TELOS without the shipped scaffold's placeholder rows (Pulse ISA F67). A reader who has written some of TELOS
 * still has the scaffold's `(sample) …` rows in the sections they have not reached; those are not theirs and no Sample
 * mark covers them, so the page leaves them out, along with every link to them and any server prose that quotes them.
 * Pure: the answer is never changed.
 */
export function withoutScaffold(api: ApiTelos): ApiTelos {
  const out: Row = { ...api };
  const gone = new Set<string>();
  for (const key of ID_LISTS) {
    const rows = rowsOf(api[key]);
    if (!rows) continue;
    out[key] = rows.filter((r) => {
      const placeholder = isScaffoldRow(r.title);
      if (placeholder && r.id != null) gone.add(String(r.id));
      return !placeholder;
    });
  }
  // A row of the reader's that links to a placeholder keeps the link to nothing out.
  const unlink = (r: Row): Row =>
    Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Array.isArray(v) && v.every((x) => typeof x === "string") ? v.filter((x) => !gone.has(x)) : v]));
  if (gone.size) for (const key of ID_LISTS) out[key] = rowsOf(out[key])?.map(unlink) ?? out[key];
  for (const key of ["dimensions", "snapshot"] as const) {
    const rows = rowsOf(api[key]);
    if (rows) out[key] = rows.filter((r) => !isScaffoldRow(r.label));
  }
  for (const key of ["currentStateBullets", "idealStateBullets"] as const) {
    const rows = rowsOf(api[key]);
    if (!rows) continue;
    const mine = rows.filter((r) => !isScaffoldRow(r.label) && !isScaffoldRow(r.value));
    out[key] = mine.length ? mine : null;
  }
  const prefs = api.preferences as Record<string, unknown> | undefined;
  if (prefs && typeof prefs === "object") {
    out.preferences = Object.fromEntries(Object.entries(prefs).map(([k, v]) => [k, Array.isArray(v) ? v.filter((x) => !isScaffoldRow(x)) : v]));
  }
  for (const key of PROSE) if (typeof api[key] === "string" && QUOTES_SCAFFOLD.test(api[key] as string)) out[key] = null;
  const segments = rowsOf(api.synthesisSegments);
  if (segments?.some((s) => QUOTES_SCAFFOLD.test(String(s.text ?? "")) || (s.id != null && gone.has(String(s.id))))) out.synthesisSegments = null;
  return out as ApiTelos;
}

export function mergeTelos(given: ApiTelos | null): { telos: Telos; isPersonalized: boolean } {
  if (!given) return { telos: EMPTY, isPersonalized: false };
  // The shipped sample is drawn whole under its mark; the reader's own TELOS is drawn without the scaffold's placeholders.
  const api = sampleOf(given) ? given : withoutScaffold(given);
  const isPersonalized = api.meta?.isPersonalized === true;

  // Pass through what the API returned, but for null/missing fields use EMPTY
  // (type-stable blanks). This is what gives the renderer "real or empty".
  const passthrough = <K extends keyof Telos>(key: K): Telos[K] => {
    const v = api[key];
    if (v === null || v === undefined) return EMPTY[key];
    // Display strings in plain words (no .md names, backticks or file stems as words); ids and file names untouched.
    return plainDeep(v as Telos[K]);
  };
  return {
    isPersonalized,
    telos: {
      owner: passthrough("owner"),
      idealState: passthrough("idealState"),
      dimensions: passthrough("dimensions"),
      snapshot: passthrough("snapshot"),
      problems: passthrough("problems"),
      missions: passthrough("missions"),
      goals: passthrough("goals"),
      metrics: passthrough("metrics"),
      challenges: passthrough("challenges"),
      strategies: passthrough("strategies"),
      projects: passthrough("projects"),
      team: passthrough("team"),
      budget: passthrough("budget"),
      recommendations: passthrough("recommendations"),
      stranded: passthrough("stranded"),
      subtabs: passthrough("subtabs"),
      preferences: passthrough("preferences"),
      narrativeSeed: passthrough("narrativeSeed"),
      workNarrative: passthrough("workNarrative"),
      currentStateNarrative: passthrough("currentStateNarrative"),
      idealStateNarrative: passthrough("idealStateNarrative"),
      currentStateBullets: passthrough("currentStateBullets"),
      idealStateBullets: passthrough("idealStateBullets"),
      synthesisParagraph: passthrough("synthesisParagraph"),
      synthesisSegments: passthrough("synthesisSegments"),
      recommendedNextAction: passthrough("recommendedNextAction"),
    },
  };
}

export function useTelosData(): {
  telos: Telos | null;
  refetch: () => void;
  error: string | null;
  isPersonalized: boolean;
  /** The shipped sample's tag while TELOS was never set up (Pulse ISA F67); null on the reader's own TELOS. */
  sample: SampleTag | null;
} {
  // Start null (renders the loading state). A fetch-latency window or a failed
  // fetch must never draw a stand-in page over a personalized install.
  const [telos, setTelos] = useState<Telos | null>(null);
  const [isPersonalized, setIsPersonalized] = useState<boolean>(false);
  const [payloadError, setPayloadError] = useState<string | null>(null);
  const query = useApi<any>("/api/telos/overview");
  // The same flag /life and the "template content" banner read: the template's sample currents are not the reader's own.
  const template = useTemplateMode();
  const { refetch: queryRefetch, data: payload, error: fetchError } = query;

  const refetch = useCallback(() => {
    void queryRefetch();
  }, [queryRefetch]);

  useEffect(() => {
    if (payload === undefined) return;
    if (payload && typeof payload === "object" && !payload.error) {
      const merged = mergeTelos(payload as ApiTelos);
      setTelos(merged.telos);
      setIsPersonalized(merged.isPersonalized);
      setPayloadError(null);
    } else {
      // Error from the API: keep telos null so the page shows the error state.
      setPayloadError(payload?.error ?? "empty response");
    }
  }, [payload]);

  // Fetch failure (daemon restarting, network): error state, not fixture. The last good telos stays.
  const error = fetchError
    ? fetchError instanceof ApiError ? `status ${fetchError.status}` : fetchError.message
    : payloadError;

  // The shipped sample's dimensions are drawn as the sample they are, under its mark; only the template's own placeholder
  // currents, with no sample over them, read as not measured.
  const sample = sampleOf(payload);
  const own = useMemo(() => (telos && template && !sample ? { ...telos, dimensions: ownTelosDimensions(telos.dimensions, true) } : telos), [telos, template, sample]);

  return { telos: own, refetch, error, isPersonalized, sample };
}
