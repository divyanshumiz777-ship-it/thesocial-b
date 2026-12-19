// Per-server notification level, shared by the backend (who gets notified)
// and the web/mobile settings screens (what they show as the current level).
//
// In a big server, "all messages" would push every member for every message
// (a college's default server holds every student), so with no choice made
// for that server, big servers fall back to mentions-only. Picking a level
// for that server, "all" included, always wins.
export type ServerNotifyLevel = "all" | "mentions" | "none";

/** Servers with more members than this default to mentions-only. */
export const LARGE_SERVER_MEMBERS = 100;

export function effectiveServerLevel(
  overrideLevel: ServerNotifyLevel | undefined,
  globalLevel: ServerNotifyLevel | undefined,
  memberCount: number | undefined,
): ServerNotifyLevel {
  if (overrideLevel) return overrideLevel;
  const level = globalLevel ?? "all";
  return level === "all" && (memberCount ?? 0) > LARGE_SERVER_MEMBERS ? "mentions" : level;
}
