/**
 * When Crush Match accepts picks.
 *
 *   CRUSH_MODE=daily (default) — one round per college per day: picks open
 *     during CRUSH_DAILY_WINDOW (default "19:00-20:00", local time in
 *     CRUSH_TIMEZONE, default Asia/Kolkata) and matches are revealed the
 *     moment the window closes. "00:00-24:00" keeps picks open all day
 *     (testing), revealing at midnight.
 *   CRUSH_MODE=event — only admin-created events (CLAUDE.md §6.3 event mode,
 *     e.g. Valentine's week).
 *
 * Read on every call (not at import) so a restart with new env, and tests,
 * pick changes up.
 */

export type CrushMode = "daily" | "event";

export function crushMode(): CrushMode {
  return process.env.CRUSH_MODE?.trim().toLowerCase() === "event" ? "event" : "daily";
}

/** Minutes since local midnight; endMin may be 1440 ("24:00"). */
export interface DailyWindow {
  startMin: number;
  endMin: number;
}

export const DEFAULT_DAILY_WINDOW = "19:00-20:00";
export const DEFAULT_CRUSH_TIMEZONE = "Asia/Kolkata";

const warned = new Set<string>();
function warnOnce(msg: string) {
  if (warned.has(msg)) return;
  warned.add(msg);
  console.warn(msg);
}

function parseClock(s: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (min > 59 || h > 24 || (h === 24 && min !== 0)) return null;
  return h * 60 + min;
}

/** "HH:MM-HH:MM" → window; invalid input falls back to the default (with a warning). */
export function parseDailyWindow(raw: string | undefined = process.env.CRUSH_DAILY_WINDOW): DailyWindow {
  const value = raw?.trim() || DEFAULT_DAILY_WINDOW;
  const [a, b, extra] = value.split("-");
  const startMin = a !== undefined ? parseClock(a) : null;
  const endMin = b !== undefined ? parseClock(b) : null;
  if (extra !== undefined || startMin === null || endMin === null || startMin >= endMin || startMin >= 1440) {
    warnOnce(`[crush] invalid CRUSH_DAILY_WINDOW "${value}" — using ${DEFAULT_DAILY_WINDOW}`);
    return parseDailyWindow(DEFAULT_DAILY_WINDOW);
  }
  return { startMin, endMin };
}

export function crushTimeZone(): string {
  const tz = process.env.CRUSH_TIMEZONE?.trim() || DEFAULT_CRUSH_TIMEZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    warnOnce(`[crush] invalid CRUSH_TIMEZONE "${tz}" — using ${DEFAULT_CRUSH_TIMEZONE}`);
    return DEFAULT_CRUSH_TIMEZONE;
  }
}

/** Wall-clock parts of `instant` in `tz`. */
function zonedParts(instant: Date, tz: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { y: get("year"), mo: get("month"), d: get("day"), h: get("hour"), mi: get("minute"), s: get("second") };
}

/** tz offset from UTC at `instant`, in ms (IST → +19 800 000). */
function tzOffsetMs(instant: Date, tz: string): number {
  const p = zonedParts(instant, tz);
  const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/** Local calendar day of `instant` in `tz`, as "YYYY-MM-DD". */
export function localDayKey(instant: Date, tz: string): string {
  const p = zonedParts(instant, tz);
  return `${p.y}-${String(p.mo).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

export function addDays(dayKey: string, n: number): string {
  const [y, m, d] = dayKey.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** UTC instant of local `minutes` past midnight on `dayKey` in `tz`. */
function localTimeOn(dayKey: string, minutes: number, tz: string): Date {
  const [y, m, d] = dayKey.split("-").map(Number);
  const wall = Date.UTC(y, m - 1, d) + minutes * 60_000;
  // Two passes so a DST shift between the guess and the answer settles.
  let utc = wall - tzOffsetMs(new Date(wall), tz);
  utc = wall - tzOffsetMs(new Date(utc), tz);
  return new Date(utc);
}

export interface DailyRound {
  dayKey: string;
  opensAt: Date;
  locksAt: Date;
  revealAt: Date;
}

/** The round for local day `dayKey`; matches are revealed as the window closes. */
export function dailyRound(dayKey: string, tz = crushTimeZone(), win = parseDailyWindow()): DailyRound {
  const opensAt = localTimeOn(dayKey, win.startMin, tz);
  const locksAt = localTimeOn(dayKey, win.endMin, tz);
  return { dayKey, opensAt, locksAt, revealAt: locksAt };
}
