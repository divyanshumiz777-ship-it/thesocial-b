import { cache } from "./redis.ts";
import { canMatchCachedKey } from "./cachePolicy.ts";
import { responseCacheKey } from "./cacheKeys.ts";
import { invalidateMemberCount } from "./memberCounts.ts";

export class CacheInvalidator {
  static async invalidateServer(serverId: string) {
    invalidateMemberCount(serverId);
    const patterns = [
      `cache:*:/api/v1/server/get-server/${serverId}*`,
      `cache:*:/api/v1/user/user-servers*`,
    ];
    return sumDeleted(patterns);
  }

  static async invalidateChannel(channelId: string, serverId?: string) {
    const patterns = [`cache:*:/api/v1/channel/${channelId}*`];
    if (serverId) {
      patterns.push(`cache:*:/api/v1/server/get-server/${serverId}*`);
    }
    return sumDeleted(patterns);
  }

  /** FIX: corrected path to match /api/v1/message/get-messages/:channelId */
  static async invalidateMessages(channelId: string) {
    const patterns = [`cache:*:/api/v1/message/get-messages/${channelId}*`];
    return sumDeleted(patterns);
  }

  static async invalidateConversation(conversationId: string, userId?: string) {
    const patterns = [
      `cache:*:/api/v1/dm/get-dm/${conversationId}*`,
      `cache:*:/api/v1/user/conversations*`,
    ];
    if (userId) {
      patterns.push(`cache:${userId}:*`);
    }
    return sumDeleted(patterns);
  }

  static async invalidateUser(userId: string) {
    const patterns = [
      `cache:${userId}:*`,
      `cache:*:/api/v1/user/user-detail/${userId}*`,
      `cache:*:/api/v1/user/settings*`,
    ];
    return sumDeleted(patterns);
  }

  static async invalidateGroup(groupId: string) {
    const patterns = [
      `cache:*:/api/v1/dm/groups/${groupId}*`,
      `cache:*:/api/v1/dm/groups/my-groups*`,
    ];
    return sumDeleted(patterns);
  }

  /**
   * Follow-graph mutation (follow/unfollow/accept/reject, and block/unblock,
   * which changes what the pair may see of each other). Evicts, for BOTH
   * parties: their follow namespace (status/followers/following/mutual/
   * suggested/mute, under any viewer's key) and their profile view
   * (user-detail carries follower/following counts + privacy-gated fields).
   */
  static async invalidateFollowGraph(userA: string, userB: string) {
    const patterns = [
      `cache:*:/api/v1/follow/${userA}*`,
      `cache:*:/api/v1/follow/${userB}*`,
      `cache:${userA}:/api/v1/follow/*`,
      `cache:${userB}:/api/v1/follow/*`,
      `cache:*:/api/v1/user/user-detail/${userA}*`,
      `cache:*:/api/v1/user/user-detail/${userB}*`,
    ];
    return sumDeleted(patterns);
  }

  static async invalidateAll() {
    return cache.delPattern("cache:*");
  }

  static async invalidateKey(key: string) {
    return cache.del(key);
  }
}

/**
 * Patterns that can never match a stored key (their route is on the cache
 * skip list — see canMatchCachedKey) are dropped rather than scanned: each
 * one is a full-keyspace SCAN that is guaranteed to delete nothing. The rest
 * run concurrently — each is an independent SCAN loop, so running them one
 * after another only multiplied the round trips every write waited on.
 */
async function sumDeleted(patterns: string[]): Promise<number> {
  const live = patterns.filter(canMatchCachedKey);
  if (live.length === 0) return 0;
  const counts = await Promise.all(live.map((p) => cache.delPattern(p)));
  return counts.reduce((sum, n) => sum + n, 0);
}

/** Cached per-viewer routes that are deleted by exact key, not by pattern. */
export const VIEWER_ROUTES = {
  blockedUsers: "/api/v1/dm/blocked-users",
  nicknames: "/api/v1/friends/nicknames",
  catchMeUpEligibility: "/api/v1/digest/catch-me-up/eligibility",
} as const;

/**
 * Deletes one viewer's cached copy of a route requested without a query
 * string. One DEL, no SCAN. Awaited by the write that changed the route's
 * data, so the viewer's next read can't be served the old copy.
 */
export async function invalidateViewerRoute(userId: string, path: string) {
  return cache.del(responseCacheKey(userId, path));
}

// ── Convenience helpers (called from controllers after mutations) ─────────────

/**
 * The message-list pattern is skip-listed (the socket provides liveness), so
 * canMatchCachedKey drops it; the patterns that actually run come from
 * invalidateChannel, and all run concurrently.
 *
 * Known trade-off, kept deliberately: nothing a message changes is read from
 * get-server (the only field a send touches there is the channel's
 * denormalized `senders` set, which no client reads), so evicting every
 * viewer's get-server here is not needed for message data itself. But it
 * currently also refreshes get-server after writes that never invalidate it
 * themselves — e.g. profile name/avatar edits and block/unblock (both change
 * the member list get-server serves). Dropping this eviction would turn
 * "stale until the next message in that server" into "stale for the full
 * TTL" for those, so it stays until every get-server-affecting write
 * invalidates on its own.
 */
export async function invalidateAfterMessage(
  channelId: string,
  serverId?: string,
) {
  await Promise.all([
    CacheInvalidator.invalidateMessages(channelId),
    serverId
      ? CacheInvalidator.invalidateChannel(channelId, serverId)
      : Promise.resolve(0),
  ]);
}

export async function invalidateAfterDM(
  conversationId: string,
  userId: string,
) {
  await CacheInvalidator.invalidateConversation(conversationId, userId);
}

export async function invalidateAfterServerUpdate(serverId: string) {
  await CacheInvalidator.invalidateServer(serverId);
}

export async function invalidateAfterUserUpdate(userId: string) {
  await CacheInvalidator.invalidateUser(userId);
}

export async function invalidateAfterFollowChange(
  userA: string,
  userB: string,
) {
  await CacheInvalidator.invalidateFollowGraph(userA, userB);
}

export default CacheInvalidator;
