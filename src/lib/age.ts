/**
 * Age from a date of birth, in whole years, as of `now` (UTC calendar).
 * Open Chat and Crush Match are 18+ only (CLAUDE.md §5).
 */
export function ageOn(dob: Date, now: Date = new Date()): number {
  let age = now.getUTCFullYear() - dob.getUTCFullYear();
  const m = now.getUTCMonth() - dob.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < dob.getUTCDate())) age -= 1;
  return age;
}

export function isAdult(dob: Date | null | undefined, now: Date = new Date()): boolean {
  if (!dob || Number.isNaN(dob.getTime())) return false;
  return ageOn(dob, now) >= 18;
}

/** Parse "YYYY-MM-DD" strictly; returns null for anything else or an impossible date. */
export function parseDob(value: unknown, now: Date = new Date()): Date | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const d = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) return null;
  if (d.getTime() > now.getTime()) return null;
  if (ageOn(d, now) > 120) return null;
  return d;
}
