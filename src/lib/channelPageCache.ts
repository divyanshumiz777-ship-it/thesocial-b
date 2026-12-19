/**
 * A Redis copy of each channel's newest page of messages, shared by every
 * viewer and every backend process for a few seconds. Opening a busy channel
 * is the most frequent read in the app, and the page is the same for
 * everyone (viewer-specific filtering happens after, in the controller).
 *
 * A new message does not evict the copy: a busy channel gets several a
 * second, which would empty it long before anyone read it. A hit reads the
 * messages created since the copy's newest one instead (a seek on the
 * {channel, createdAt} index, normally a few rows) and puts them on top.
 * The window reaches SKEW_MS further back, for a message that was stamped
 * before the copy was read but committed after it.
 *
 * Every other change to a message in the channel (edit, delete for anyone,
 * reaction, pin) evicts the copy, through the Message model's hooks, so a
 * copy never shows an old version of a changed message. One gap remains: a
 * copy whose read started before such a change and whose write landed after
 * the eviction can show the old version until it expires (TTL_S).
 */
import { cache } from "./redis.ts";
import { channelOpeningPageKey, OPENING_PAGE_LIMITS } from "./cacheKeys.ts";

export const TTL_S = 5;
const SKEW_MS = 3_000;

type Row = { _id?: unknown; createdAt?: unknown };
const time = (row: Row) => new Date(row.createdAt as string | Date).getTime() || 0;

/**
 * The newest `limit` messages of a channel. `read(since)` must return the
 * newest `limit` messages, created at or after `since` when given, newest
 * first, in the shape the page is served in.
 */
export async function openingPage<T extends Row>(
  channelId: string,
  limit: number,
  read: (since?: Date) => Promise<T[]>,
): Promise<T[]> {
  if (!OPENING_PAGE_LIMITS.includes(limit)) return read();
  const key = channelOpeningPageKey(channelId, limit);
  const copy = await cache.get<T[]>(key);
  if (!copy?.length) {
    const rows = await read();
    if (rows.length) void cache.setIfReady(key, rows, TTL_S);
    return rows;
  }
  const newest = Math.max(...copy.map(time));
  const fresh = await read(new Date(newest - SKEW_MS));
  if (!fresh.length) return copy;
  const freshIds = new Set(fresh.map((row) => String(row._id)));
  return [...fresh, ...copy.filter((row) => !freshIds.has(String(row._id)))]
    .sort((a, b) => time(b) - time(a))
    .slice(0, limit);
}

/** Evicts every cached size of a channel's newest page. */
export async function dropOpeningPages(channelId: string): Promise<void> {
  await Promise.all(OPENING_PAGE_LIMITS.map((limit) => cache.del(channelOpeningPageKey(channelId, limit))));
}
