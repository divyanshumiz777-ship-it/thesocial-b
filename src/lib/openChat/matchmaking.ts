import type Redis from "ioredis";
import { ANY_TAG, openKeys, recentTtlSeconds, WAITING_TTL_S, type OpenMode } from "./openKeys.ts";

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
    general: includeGeneral || !entry.tags.length ? "1" : "0",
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
      redis.call('HSET', KEYS[1], 'general', '1')
    end
    return redis.call('EXPIRE', KEYS[1], ARGV[3])
  `, 2, openKeys.waiting(entry.userId), openKeys.queue(entry.mode, ANY_TAG),
    entry.socketId, entry.userId, WAITING_TTL_S, addGeneral ? "1" : "0");
  return result === 1;
}

export async function dequeue(redis: Redis, userId: string, mode: OpenMode, tags: string[], socketId = "", claimed = false): Promise<void> {
  // A delayed disconnect or match cleanup must not remove a newer device's wait.
  const keys = [openKeys.waiting(userId), ...[...tags, ANY_TAG].map(t => openKeys.queue(mode, t))];
  await redis.eval(`
    local owner = redis.call('HGET', KEYS[1], 'socketId')
    if owner and ARGV[3] == '1' then return 0 end
    if owner and ARGV[2] ~= '' and owner ~= ARGV[2] then return 0 end
    redis.call('DEL', KEYS[1])
    for i = 2, #KEYS do redis.call('LREM', KEYS[i], 0, ARGV[1]) end
    return 1
  `, keys.length, ...keys, userId, socketId, claimed ? "1" : "0");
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

// Read a circular page against one queue snapshot. Spread initial probes across
// busy queues, then walk consecutive pages. A shrinking queue wraps immediately.
const PAGE_LUA = `
local n = redis.call('LLEN', KEYS[1])
if n == 0 then return {0, 0} end
local count = math.min(n, tonumber(ARGV[1]))
local start = tonumber(ARGV[2])
if start < 0 then
  start = n > 3 and math.floor(n * tonumber(ARGV[3])) or 0
end
start = start % n
local ids = redis.call('LRANGE', KEYS[1], start, start + count - 1)
if #ids < count then
  local rest = redis.call('LRANGE', KEYS[1], 0, count - #ids - 1)
  for _, id in ipairs(rest) do table.insert(ids, id) end
end
local page = {(start + count) % n, n}
for _, id in ipairs(ids) do
  if id ~= ARGV[5] then
    local hash = redis.call('HGETALL', ARGV[4] .. id)
    if #hash == 0 then
      redis.call('LREM', KEYS[1], 0, id)
    else
      table.insert(page, {id, hash})
    end
  end
end
return page
`;

// Try the whole approved page atomically. A lost race costs no extra round
// trip. Socket and join time bind approval to the exact searches inspected.
const CLAIM_PAGE_LUA = `
local function current(index)
  local j = index * 3
  local h = redis.call('HMGET', KEYS[index*2+1], 'socketId', 'joinedAt', 'mode')
  return h[1] == ARGV[j+3] and h[2] == ARGV[j+4] and h[3] == ARGV[1]
end
if not current(0) then return -1 end
for index = 1, #KEYS/2 - 1 do
  if current(index) and (ARGV[2] == '0' or
    (redis.call('SISMEMBER', KEYS[2], ARGV[5 + index*3]) == 0 and
     redis.call('SISMEMBER', KEYS[index*2+2], ARGV[5]) == 0)) then
    redis.call('DEL', KEYS[1], KEYS[index*2+1])
    return index
  end
end
return 0
`;

/** Briefly accelerate paging, then back off for persistently incompatible queues. */
export function matchRetryDelay(consecutiveMisses: number, fallbackDue: boolean): number {
  const fast = fallbackDue || (consecutiveMisses > 0 && consecutiveMisses <= 3);
  return fast ? 200 + Math.random() * 300 : 2000 + Math.random() * 1000;
}

export interface FindPartnerOptions {
  onContention?: () => void;
  /** May these two be paired? (not blocked, not recently paired, ...) */
  compatible?: (me: WaitingEntry, otherId: string) => Promise<boolean>;
  compatiblePage?: (me: WaitingEntry, ids: string[]) => Promise<Set<string>>;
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
  const tags = new Set(me.tags);
  if (useGeneral || !tags.size) tags.add(ANY_TAG);
  const limit = Math.max(1, Math.min(50, Math.floor(opts.scanLimit ?? 8) || 1));
  const tried = new Set<string>([me.userId]);
  for (const tag of tags) {
    const q = openKeys.queue(me.mode, tag);
    const [next, size, ...rows] = await redis.eval(
      PAGE_LUA, 1, q, limit, opts.offsets?.get(q) ?? -1, Math.random(), openKeys.waiting(""), me.userId,
    ) as [number, number, ...[string, string[]][]];
    opts.offsets?.set(q, next);
    if (size > limit) opts.onContention?.();
    const candidates: WaitingEntry[] = [];
    for (const [id, flat] of rows) {
      if (tried.has(id)) continue;
      const other = hashToEntry(id, flat);
      if (!other || other.mode !== me.mode) continue;
      const general = flat.findIndex((key, i) => i % 2 === 0 && key === "general");
      if (tag === ANY_TAG ? general >= 0 && flat[general + 1] === "0" : !other.tags.includes(tag)) continue;
      tried.add(id);
      candidates.push(other);
    }
    if (!candidates.length) continue;
    const allowed = await opts.compatiblePage?.(me, candidates.map(c => c.userId));
    const approved: WaitingEntry[] = [];
    for (const c of candidates) {
      if (allowed ? allowed.has(c.userId) : await opts.compatible?.(me, c.userId)) approved.push(c);
    }
    if (!approved.length) continue;
    const entries = [me, ...approved];
    const keys = entries.flatMap(e => [openKeys.waiting(e.userId), openKeys.recent(e.userId)]);
    const result = await redis.eval(CLAIM_PAGE_LUA, keys.length, ...keys, me.mode, recentTtlSeconds(),
      ...entries.flatMap(e => [e.socketId, String(e.joinedAt), e.userId])) as number;
    if (result < 0) return null;
    if (!result) {
      opts.onContention?.();
      continue;
    }
    const pair: [WaitingEntry, WaitingEntry] = [me, entries[result]];
    await Promise.allSettled(pair.map(e => dequeue(redis, e.userId, e.mode, e.tags, e.socketId, true)));
    return pair;
  }
  return null;
}
