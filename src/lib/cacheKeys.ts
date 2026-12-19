/**
 * Redis cache key builders. A key is written in one place and deleted in
 * another; building both from here keeps them identical.
 */

/** A GET response stored by middleware/cacheMiddleware.ts for one viewer. */
export function responseCacheKey(viewerId: string, pathAndSearch: string): string {
  return `cache:${viewerId}:${pathAndSearch}`;
}

/**
 * Page sizes whose newest page lib/channelPageCache.ts keeps in Redis: the
 * current default and clients' page size (30), plus 50, which app builds
 * released before that change still request. Others are never cached, so
 * evicting a channel deletes exactly these keys and needs no SCAN.
 */
export const OPENING_PAGE_LIMITS: readonly number[] = [30, 50];

/** A channel's newest page of messages, shared by every viewer. */
export function channelOpeningPageKey(channelId: string, limit: number): string {
  return `cache:channel:${channelId}:messages:1:${limit}`;
}
