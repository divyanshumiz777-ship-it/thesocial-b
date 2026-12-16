import type Redis from "ioredis";
import { ANY_TAG, openKeys, WAITING_TTL_S, type OpenMode } from "./openKeys.ts";

/**
 * Open Chat matchmaking on Redis (CLAUDE.md §6.5).
 *
 *   open:waiting:{userId}       hash {mode, tags, socketId, joinedAt}, TTL 120 s
 *   open:queue:{mode}:{tag}     list of waiting userIds (stale entries skipped)
 *
 * The claim is one Lua script: it deletes BOTH waiting hashes only if both
 * still exist, so a user can never be handed to two partners — whichever
 * matcher runs second finds a key gone and moves on.
 */

const CLAIM_LUA = `
if KEYS[1] == KEYS[2] then return nil end
if ARGV[1] ~= '' and (redis.call('HGET', KEYS[1], 'socketId') ~= ARGV[1] or redis.call('HGET', KEYS[2], 'socketId') ~= ARGV[2]) then return nil end
if redis.call('HGET', KEYS[1], 'mode') ~= redis.call('HGET', KEYS[2], 'mode') then return nil end
if redis.call('EXISTS', KEYS[1]) == 1 and redis.call('EXISTS', KEYS[2]) == 1 then
  local a = redis.call('HGETALL', KEYS[1])
  local b = redis.call('HGETALL', KEYS[2])
  redis.call('DEL', KEYS[1], KEYS[2])
  return {a, b}
end
return nil
`;

export interface WaitingEntry {
  userId: string;
  mode: OpenMode;
  tags: string[];
  socketId: string;
  joinedAt: number;
}

function hashToEntry(userId: string, flat: string[] | Record<string, string>): WaitingEntry | null {
  const h: Record<string, string> = Array.isArray(flat)
    ? Object.fromEntries(Array.from({ length: flat.length / 2 }, (_, i) => [flat[2 * i], flat[2 * i + 1]]))
    : flat;
  if (!h.mode || !h.socketId) return null;
  let tags: string[] = [];
  try {
    tags = JSON.parse(h.tags ?? "[]");
  } catch {
    tags = [];
  }
  return { userId, mode: h.mode as OpenMode, tags, socketId: h.socketId, joinedAt: Number(h.joinedAt) || 0 };
}

export async function enqueue(redis: Redis, entry: WaitingEntry, includeGeneral: boolean): Promise<void> {
  const tx = redis.multi();
  tx.del(openKeys.waiting(entry.userId));
  tx.hmset(openKeys.waiting(entry.userId), {
    mode: entry.mode,
    tags: JSON.stringify(entry.tags),
    socketId: entry.socketId,
    joinedAt: String(entry.joinedAt),
  });
  tx.expire(openKeys.waiting(entry.userId), WAITING_TTL_S);
  for (const tag of entry.tags) {
    tx.lrem(openKeys.queue(entry.mode, tag), 0, entry.userId);
    tx.rpush(openKeys.queue(entry.mode, tag), entry.userId);
  }
  if (includeGeneral || entry.tags.length === 0) {
    tx.lrem(openKeys.queue(entry.mode, ANY_TAG), 0, entry.userId);
    tx.rpush(openKeys.queue(entry.mode, ANY_TAG), entry.userId);
  }
  await tx.exec();
}

/** Renew only our own search. Retry general fallback on the next tick if Redis fails. */
export async function refreshWaiting(redis: Redis, entry: WaitingEntry, addGeneral: boolean): Promise<boolean> {
  const result = await redis.eval(`
    if redis.call('HGET', KEYS[1], 'socketId') ~= ARGV[1] then return 0 end
    if ARGV[4] == '1' then
      redis.call('LREM', KEYS[2], 0, ARGV[2])
      redis.call('RPUSH', KEYS[2], ARGV[2])
    end
    return redis.call('EXPIRE', KEYS[1], ARGV[3])
  `, 2, openKeys.waiting(entry.userId), openKeys.queue(entry.mode, ANY_TAG),
    entry.socketId, entry.userId, WAITING_TTL_S, addGeneral ? "1" : "0");
  return result === 1;
}

export async function dequeue(redis: Redis, userId: string, mode: OpenMode, tags: string[], socketId = ""): Promise<void> {
  // A delayed disconnect or match cleanup must not remove a newer device's wait.
  const keys = [openKeys.waiting(userId), ...[...tags, ANY_TAG].map(t => openKeys.queue(mode, t))];
  await redis.eval(`
    local owner = redis.call('HGET', KEYS[1], 'socketId')
    if owner and ARGV[2] ~= '' and owner ~= ARGV[2] then return 0 end
    redis.call('DEL', KEYS[1])
    for i = 2, #KEYS do redis.call('LREM', KEYS[i], 0, ARGV[1]) end
    return 1
  `, keys.length, ...keys, userId, socketId);
}

export async function getWaiting(redis: Redis, userId: string): Promise<WaitingEntry | null> {
  const h = await redis.hgetall(openKeys.waiting(userId));
  return h && Object.keys(h).length ? hashToEntry(userId, h) : null;
}

/** Atomically take both users out of waiting. Null if either is gone. */
export async function claimPair(
  redis: Redis,
  a: string,
  b: string,
  socketA = "", socketB = "",
): Promise<[WaitingEntry, WaitingEntry] | null> {
  const res = (await redis.eval(CLAIM_LUA, 2, openKeys.waiting(a), openKeys.waiting(b), socketA, socketB)) as [string[], string[]] | null;
  if (!res) return null;
  const ea = hashToEntry(a, res[0]);
  const eb = hashToEntry(b, res[1]);
  return ea && eb ? [ea, eb] : null;
}

export interface FindPartnerOptions {
  /** May these two be paired? (not blocked, not recently paired, ...) */
  compatible: (me: WaitingEntry, otherId: string) => Promise<boolean>;
  scanLimit?: number;
  offsets?: Map<string, number>;
}

/**
 * Look for a partner for `me` in its tag queues, then (when it's in it) the
 * general queue. Returns the claimed pair, or null to keep waiting.
 */
export async function findAndClaimPartner(
  redis: Redis,
  me: WaitingEntry,
  useGeneral: boolean,
  opts: FindPartnerOptions,
): Promise<[WaitingEntry, WaitingEntry] | null> {
  const queues = me.tags.map((t) => openKeys.queue(me.mode, t));
  if (useGeneral || me.tags.length === 0) queues.push(openKeys.queue(me.mode, ANY_TAG));
  const limit = opts.scanLimit ?? 50;
  const tried = new Set<string>([me.userId]);
  for (const q of queues) {
    // Advance each queue independently so an incompatible prefix cannot starve later users.
    const start = opts.offsets?.get(q) ?? 0;
    const ids = await redis.lrange(q, start, start + limit - 1);
    opts.offsets?.set(q, ids.length === limit ? start + limit : 0);
    for (const otherId of ids) {
      if (tried.has(otherId)) continue;
      tried.add(otherId);
      const other = await getWaiting(redis, otherId);
      if (!other) {
        await redis.eval(`
          if redis.call('EXISTS', KEYS[1]) == 0 then redis.call('LREM', KEYS[2], 0, ARGV[1]) end
        `, 2, openKeys.waiting(otherId), q, otherId);
        continue;
      }
      if (other.mode !== me.mode) continue;
      if (!(await opts.compatible(me, otherId))) continue;
      const pair = await claimPair(redis, me.userId, otherId, me.socketId, other.socketId);
      if (pair) {
        // Best-effort queue cleanup; stale ids are skipped anyway.
        await Promise.allSettled([
          dequeue(redis, me.userId, me.mode, me.tags, me.socketId),
          dequeue(redis, otherId, other.mode, other.tags, other.socketId),
        ]);
        return pair;
      }
      // I was claimed by someone else, or they were — stop if it was me.
      if (!(await redis.exists(openKeys.waiting(me.userId)))) return null;
    }
  }
  return null;
}
