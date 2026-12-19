/**
 * Single source of truth for which GET responses the Redis response cache
 * (middleware/cacheMiddleware.ts) may ever store.
 *
 * Shared by app.ts (decides whether a request goes through the cache at all),
 * cacheMiddleware.ts (its own URL-substring skip list), and
 * lib/cacheInvalidation.ts — which uses canMatchCachedKey() to drop
 * invalidation patterns that can never match a stored key. Every pattern
 * costs a full-keyspace SCAN (see cache.delPattern in lib/redis.ts) whether
 * or not anything matches, so before this module existed, every write that
 * invalidated a skip-listed route (get-dm, groups, user-servers,
 * conversations, settings, ...) paid for SCANs guaranteed to delete nothing.
 * Keeping the lists here, rather than inline in app.ts, is what lets the
 * invalidator stay correct automatically if an entry is ever added/removed.
 */

// ── Path prefixes whose GETs are never cached (startsWith on the pathname) ────
//
// FIX 1: Original SKIP_CACHE_ROUTES didn't match real route paths, so:
//   - POST message send was skipped (correct — it's a POST, so already skipped)
//   - GET /message/get-messages/:channelId was NOT skipped even though:
//     (a) it has no auth → all users share cache:anonymous:... key (privacy leak)
//     (b) cacheInvalidation patterns targeted wrong paths so new messages
//         never evicted the cache → stale messages for up to 60s after send
//
// FIX 2: get-messages route now has authMiddleware added in messageRoutes.ts
//   (see that file). With auth, each user gets a scoped cache key.
//   But we still add get-messages to the skip list because socket events
//   provide liveness — there's no value in serving a cached message list
//   that's 60s stale when the socket already delivered the new message.
//
// The other affected routes (DM messages, conversations) are also skipped
// so they always reflect the latest data on mount.
export const CACHE_SKIP_PATH_PREFIXES: readonly string[] = [
  "/healthz", // a cached success can mask an outage during deployment
  "/api/v1/message/get-messages/", // socket provides liveness
  "/api/v1/dm/get-dm/", // same
  "/api/v1/dm/groups/", // group info/members/messages — same rationale as
  // get-dm above (socket provides liveness); also where a member's
  // presence dot lives, so a stale read here would look like the
  // gray-dot-while-online bug even after the actual presence fix.
  "/api/v1/user/conversations", // always needs fresh
  "/api/v1/dm/hidden-conversations", // must reflect hide/unhide immediately;
  // cache runs before authMiddleware → anonymous key shared across users
  "/api/v1/dm/theme/", // must reflect a just-set theme immediately on the
  // next open — invalidated on write too, but this is the same "socket
  // already provides liveness for THIS session" class of route as get-dm
  "/api/v1/chat-theme/", // generalized dm/group/community version of the
  // route above — same rationale, same requirement
  "/api/v1/notification", // always needs fresh
  "/api/v1/user/settings", // settings must be current
  "/api/v1/user/account-info", // gates the password-change form's visibility —
  // a stale cached response right after linking/unlinking a provider (or in a
  // test/dev cycle) would show the wrong form state or a confusing error
  "/api/v1/auth/", // never cache auth
  "/api/v1/user/friends", // always reflects current friend list
  "/api/v1/user/username", // availability must be live — a cached "available"
  // for a handle someone just took would let the form promise it
  "/api/v1/status", // status feed/viewers change by the second (posts, views,
  // expiry) and are per-viewer; sockets announce changes and clients refetch
  "/api/v1/dm/conv-status/", // the other side's delivered/read times: a chat
  // opened within a minute of a read showed stale ticks (cached 60s by default)
  "/api/v1/dm/mute-status/", // must reflect a mute toggled from the chat list
  "/api/v1/chat-lock", // lock state changes on every lock/unlock/code change
  "/api/v1/college/", // tier/age/opt-in drive access checks; must be live
  // right after verifying an email or setting a date of birth
  "/api/v1/crush/", // picks, matches and media consent are per-user and
  // change on every tap; a cached copy would resurrect a removed pick
  "/api/v1/dm/groups", // group list hides locked groups (and lists ONLY them
  // with a chat-lock token) — a cached copy would show the wrong set
  "/api/v1/assistant/", // per-user answers, plus /status diagnostics that must
  // reflect the live chat-service, not a cached probe
  "/api/v1/app-config", // feature switches read from env: flipping one on
  // Render must take effect on the restart, not after a Redis entry (which
  // survives restarts) expires
  "/api/v1/user/by-username/", // handle -> account: a rename must free the old
  // handle and resolve the new one immediately, not 10 minutes later
  "/api/v1/friends/requests/", // pending/sent requests must be fresh after accept/reject
  "/api/v1/friends/", // friend list via friend routes
  "/api/v1/user/user-servers", // cache runs before authMiddleware → key is "anonymous",
  // so all users would share one stale list (own created/joined servers wouldn't show)
  "/api/v1/saved-items", // save/unsave has no socket-based liveness to fall back on
  // (unlike messages/DMs above) — saveItem/unsaveItem never invalidated this GET's
  // cache entry, so the optimistic client-side toggle got silently reverted the
  // moment SWR's own revalidation re-fetched the still-cached (pre-toggle) list;
  // per-user list, cheap to compute, no benefit to caching it anyway
  "/api/v1/reels/", // every reel GET: counts, comments, feeds and creator
  // grids are kept live over the reel/creator socket rooms, and clients
  // re-read a reel/comment list precisely to catch up (a reel coming on
  // screen, a reconnect, reopening comments). Nothing ever invalidated these
  // entries, so those re-reads replayed up to 60s-old data — and
  // /reels/user/:id matched the "/user/" TTL rule, so a creator's grid was
  // frozen for 10 MINUTES: a just-uploaded reel missing, a deleted one still
  // there and still playable, with a comment on it "succeeding".
  "/api/v1/support", // help & feedback tickets: a user must see a ticket
  // they just filed and the team's reply the moment it lands
  "/api/v1/admin/support", // the admin ticket queue — same, from the other side
  "/api/v1/message/pinned", // same bug class: togglePinMessage emits
  // "message:pinned" over the socket, but every listener (including the
  // pinning user's own client) reacts to it by re-fetching this exact
  // GET — and togglePinMessage never invalidates this route's cache
  // entry, so the refetch just replayed the pre-pin cached list until
  // the cache entry happened to expire (which read as "fixes itself on
  // reload")
];

// ── URL substrings the middleware itself never caches (includes on the URL) ──
export const CACHE_SKIP_URL_SUBSTRINGS: readonly string[] = [
  "/api/v1/auth",
  "/api/v1/user/update",
  "/api/v1/user/settings",
  "/api/v1/dm/send",
  "/api/v1/channel/send-message",
  "/socket.io",
  // GET /server/:serverId/members: per-viewer, keyed by cursor/search, and must
  // show role/ban changes at once. Never cached, so invalidateServer needs no
  // extra keyspace SCAN for it.
  "/members",
  "/unread-counts", // Per-viewer receipts change independently of server metadata.
];

// ── Exact paths cached even though a skip prefix above covers them ──────────
//
// Each is per-viewer (the key carries the verified user id), rarely changes,
// and every write that changes it deletes its exact key (cacheInvalidation.ts
// invalidateViewerRoute), so a cached copy is never stale after a change the
// viewer made. Requested on every dashboard open; TTLs in cacheMiddleware.ts.
export const CACHE_ALLOWED_PATHS: readonly string[] = [
  "/api/v1/friends/nicknames", // set/remove nickname (friendController.ts)
];

export function isCacheSkippedPath(pathname: string): boolean {
  if (CACHE_ALLOWED_PATHS.includes(pathname)) return false;
  return CACHE_SKIP_PATH_PREFIXES.some((p) => pathname.startsWith(p));
}

export function isCacheSkippedUrl(url: string): boolean {
  return CACHE_SKIP_URL_SUBSTRINGS.some((s) => url.includes(s));
}

/**
 * Whether a `cache:<viewer>:<path-glob>` invalidation pattern can match any key
 * the middleware could have stored.
 *
 * Every key a pattern can match begins with the pattern's literal path prefix
 * (the text before its first glob metacharacter). If that prefix is itself
 * skip-listed, so is every path it could match, so no such key is ever
 * written. Patterns with no literal path (e.g. `cache:<userId>:*`) can match
 * anything and are always kept.
 */
export function canMatchCachedKey(pattern: string): boolean {
  const pathStart = pattern.indexOf(":/");
  if (pathStart === -1) return true;
  const literalPath = pattern.slice(pathStart + 1).split(/[*?[\\]/, 1)[0];
  return !isCacheSkippedPath(literalPath) && !isCacheSkippedUrl(literalPath);
}
