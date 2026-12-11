/**
 * The rows of one enrichment reply, or a thrown error when the reply is not the shape asked for.
 * A reply with no rows array is a failed document: the caller counts it failed and never checkpoints it,
 * so it is read again on the next run (Vera ISA ISC-40). An explicit empty array is a real answer.
 */
export function rowsFrom<T>(parsed: unknown, slug: string): T[] {
  const rows = parsed && typeof parsed === "object" ? (parsed as { rows?: unknown }).rows : undefined;
  if (!Array.isArray(rows)) throw new Error(`enrichment reply for ${slug} has no rows array`);
  return rows as T[];
}
