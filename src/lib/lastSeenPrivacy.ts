/**
 * "Last seen" privacy.
 *
 * Who may see when someone was last on TheSocial is their choice:
 * settings.privacy.lastSeenVisibility = "everyone" (default) | "friends" |
 * "nobody". You always see your own.
 *
 * The timestamp is served ONLY by POST /api/v1/presence/last-seen, which
 * applies this rule. It used to ride along in many payloads (friend lists,
 * requests, conversation participants, search results, profiles, group
 * members, block/mute lists) and in the presence:update broadcast that goes
 * to every connected client — none of which could honour a per-person
 * choice — so it was removed from all of them.
 */

export type LastSeenVisibility = "everyone" | "friends" | "nobody";

export const LAST_SEEN_VISIBILITIES: readonly LastSeenVisibility[] = ["everyone", "friends", "nobody"];

export function lastSeenVisibilityOf(user: {
  settings?: { privacy?: { lastSeenVisibility?: string | null } | null } | null;
}): LastSeenVisibility {
  const v = user?.settings?.privacy?.lastSeenVisibility;
  return v === "friends" || v === "nobody" ? v : "everyone";
}

/**
 * Whether `viewerId` may see `target`'s last-seen time. `isFriend` is
 * whether the two are friends (only consulted for "friends").
 */
export function canSeeLastSeen(
  target: { _id: unknown; settings?: { privacy?: { lastSeenVisibility?: string | null } | null } | null },
  viewerId: string,
  isFriend: boolean,
): boolean {
  if (String(target._id) === viewerId) return true;
  const visibility = lastSeenVisibilityOf(target);
  if (visibility === "everyone") return true;
  if (visibility === "friends") return isFriend;
  return false;
}
