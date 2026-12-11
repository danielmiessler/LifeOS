import { getDAName } from "../../hooks/lib/identity";
import { invariant } from "./Invariant";

const URL_RE = /https?:\/\/[^\s)"'\]]+/;
const ANSWER_AUTHORS = new Set([getDAName().toLowerCase(), "da", "lifeos", "assistant"]);
const ANSWER_TYPES = new Set(["research", "analysis", "answer"]);

function frontmatter(markdown: string): Record<string, unknown> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(markdown);
  if (!match) return {};
  const value = Bun.YAML.parse(match[1]);
  invariant(value !== null && typeof value === "object" && !Array.isArray(value), "artifact frontmatter must be a YAML mapping");
  return value as Record<string, unknown>;
}

/** Refuse an answer-class artifact unless its provenance and confidence are explicit. */
export function assertAnswerArtifact(markdown: string): void {
  const fm = frontmatter(markdown);
  const answerClass = (typeof fm.authored_by === "string" && ANSWER_AUTHORS.has(fm.authored_by.toLowerCase()))
    || (typeof fm.type === "string" && ANSWER_TYPES.has(fm.type.toLowerCase()));
  if (!answerClass) return;
  invariant((typeof fm.confidence === "string" && fm.confidence.trim().length > 0)
    || (typeof fm.confidence === "number" && Number.isFinite(fm.confidence))
    || typeof fm.confidence === "boolean", "answer-class artifact must state confidence in frontmatter");
  invariant(URL_RE.test(markdown) || fm.source_kind === "internal", "answer-class artifact must carry a source URL or source_kind: internal");
}
