/** Redis keys for Open Chat (CLAUDE.md §6.5, §10). Build them only here. */
export type OpenMode = "text" | "video";
export const ANY_TAG = "_any";

export const openKeys = {
  queue: (mode: OpenMode, tag: string) => `open:queue:${mode}:${tag}`,
  waiting: (userId: string) => `open:waiting:${userId}`,
  session: (sessionId: string) => `open:session:${sessionId}`,
  userSession: (userId: string) => `open:user:${userId}`,
  recent: (userId: string) => `open:recent:${userId}`,
  sessionCount: (userId: string) => `rl:open:sessions:${userId}`,
  reportedCount: (userId: string) => `open:reported:${userId}`,
  room: (sessionId: string) => `open:${sessionId}`,
};

export const WAITING_TTL_S = 120;
export const SESSION_TTL_S = 2 * 60 * 60;
export const RECENT_TTL_S = 60 * 60;

/**
 * How long two people who just chatted are kept apart (CLAUDE.md §6.5: the
 * same pair isn't rematched). OPEN_RECENT_TTL_S overrides the 1-hour
 * default; 0 turns the rule off (testing with two accounts, or very low
 * traffic). Read per call so a restart with new env applies.
 */
export function recentTtlSeconds(): number {
  const raw = process.env.OPEN_RECENT_TTL_S?.trim();
  if (!raw) return RECENT_TTL_S;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : RECENT_TTL_S;
}
export const GENERAL_FALLBACK_MS = 10_000;
export const MAX_SESSIONS_PER_HOUR = 60;
/** Reports received in 24 h before a user is put on cooldown. */
export const REPORT_COOLDOWN_THRESHOLD = 3;
export const MAX_TAGS = 5;
export const MAX_MESSAGE_LENGTH = 1000;
