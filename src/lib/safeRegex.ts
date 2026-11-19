/**
 * Turns user-typed search text into a safe, literal, case-insensitive Mongo
 * $regex. Search boxes used to pass the raw text straight into $regex: an
 * unbalanced "(" or a trailing "\" made the query throw (a 500 / "Search
 * failed" for a perfectly ordinary search), and a pathological pattern could
 * burn Atlas CPU on an unindexed scan. Escaped and length-capped, the input
 * can only ever mean "contains this text".
 */
export const MAX_SEARCH_LENGTH = 64;

export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function containsText(raw: unknown): { $regex: string; $options: "i" } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().slice(0, MAX_SEARCH_LENGTH);
  if (!trimmed) return null;
  return { $regex: escapeRegex(trimmed), $options: "i" };
}

/** Clamps a ?limit= / ?skip= query value (NaN, negatives and huge values). */
export function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
