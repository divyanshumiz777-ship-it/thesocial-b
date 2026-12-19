import type Redis from "ioredis";
import { createPresence, type PresenceEvent, type PresenceStatus } from "./presence.ts";

/**
 * Presence shared by several backend processes (BACKEND_WORKERS > 1).
 *
 * Each process still runs lib/presence.ts for its own sockets, unchanged:
 * per-socket statuses, and the 2 s grace before its last socket for a user
 * counts as gone. What that local tracker used to broadcast now goes to
 * Redis instead:
 *
 *   {prefix}u:{userId}          hash  processId -> that process's status
 *   {prefix}all                 hash  userId -> status across all processes
 *   {prefix}procusers:{procId}  set   users a process has a status for
 *   {prefix}proc:{procId}       key   heartbeat (expires if the process dies)
 *   {prefix}procs               set   processes that wrote presence
 *
 * One Lua script updates a process's entry, recomputes the user's combined
 * status (dnd > online > idle, offline only when no process has the user)
 * and, only when that combined status changed, PUBLISHes it. So a user who
 * reconnects to another worker inside the grace never goes offline, and
 * offline is published once, after their last socket anywhere is gone.
 *
 * Every process subscribes to those changes, keeps a mirror of who is
 * online (for presence:snapshot and the admin count) and hands each change
 * to `onChange`, which feeds the per-process presence:batch for its own
 * sockets. A crashed process stops its heartbeat; the sweep then removes
 * its users the same way a disconnect would.
 */

const SET_SCRIPT = `
if ARGV[3] == "" then
  redis.call("HDEL", KEYS[1], ARGV[2])
  redis.call("SREM", KEYS[3], ARGV[1])
else
  redis.call("HSET", KEYS[1], ARGV[2], ARGV[3])
  redis.call("SADD", KEYS[3], ARGV[1])
end
local agg = ""
for _, v in ipairs(redis.call("HVALS", KEYS[1])) do
  if v == "dnd" then agg = "dnd"
  elseif v == "online" and agg ~= "dnd" then agg = "online"
  elseif v == "idle" and agg == "" then agg = "idle" end
end
local prev = redis.call("HGET", KEYS[2], ARGV[1]) or ""
if agg == "" then
  redis.call("HDEL", KEYS[2], ARGV[1])
else
  redis.call("HSET", KEYS[2], ARGV[1], agg)
end
if prev ~= agg then
  redis.call("PUBLISH", ARGV[4], ARGV[1] .. "|" .. agg .. "|" .. ARGV[5])
end
return agg
`;

type PresenceRedis = Redis & {
  clusterPresenceSet(
    userKey: string,
    allKey: string,
    procUsersKey: string,
    userId: string,
    procId: string,
    status: string,
    channel: string,
    ts: string,
  ): Promise<string>;
};

export interface ClusterPresenceOptions {
  redis: Redis;
  /** A dedicated connection; it is put into subscriber mode. */
  subscriber: Redis;
  processId: string;
  persist: (userId: string, at: Date) => Promise<void>;
  /** A user's presence changed somewhere in the cluster. */
  onChange: (event: PresenceEvent) => void;
  /** Remove dead processes' users (one process per host is enough). */
  sweep?: boolean;
  prefix?: string;
  heartbeatMs?: number;
  processTtlMs?: number;
}

export function clusterPresenceKeys(prefix = "presence:cluster:") {
  return {
    user: (userId: string) => `${prefix}u:${userId}`,
    all: `${prefix}all`,
    procUsers: (procId: string) => `${prefix}procusers:${procId}`,
    proc: (procId: string) => `${prefix}proc:${procId}`,
    procs: `${prefix}procs`,
    channel: `${prefix}changes`,
  };
}

const STATUSES = new Set(["online", "idle", "dnd"]);

export function createClusterPresence(options: ClusterPresenceOptions) {
  const {
    subscriber,
    processId,
    persist,
    onChange,
    sweep = false,
    heartbeatMs = 5_000,
    processTtlMs = 15_000,
  } = options;
  const keys = clusterPresenceKeys(options.prefix);
  const redis = options.redis as PresenceRedis;
  if (typeof redis.clusterPresenceSet !== "function") {
    redis.defineCommand("clusterPresenceSet", { numberOfKeys: 3, lua: SET_SCRIPT });
  }

  const setStatus = (userId: string, procId: string, status: PresenceStatus | "") =>
    redis.clusterPresenceSet(
      keys.user(userId),
      keys.all,
      keys.procUsers(procId),
      userId,
      procId,
      status,
      keys.channel,
      String(Date.now()),
    );

  /** Cluster-wide view, kept from the change stream. */
  const mirror = new Map<string, PresenceStatus>();
  let buffered: string[] | null = [];

  const apply = (message: string, notify: boolean) => {
    const [userId, status, ts] = message.split("|");
    if (!userId) return;
    const time = Number(ts) || Date.now();
    if (STATUSES.has(status)) {
      mirror.set(userId, status as PresenceStatus);
      if (notify) onChange({ userId, online: true, status: status as PresenceStatus, ts: time });
    } else {
      mirror.delete(userId);
      if (notify) onChange({ userId, online: false, ts: time });
    }
  };

  // Reload the whole map (start-up, and after the subscriber reconnects,
  // since anything published while it was away is lost). Messages that
  // arrive meanwhile are replayed afterwards, in order; each carries the
  // user's full state, so replaying an older one is followed by the newer.
  const resync = async (notify: boolean) => {
    buffered ??= [];
    try {
      const all = await redis.hgetall(keys.all);
      const previous = new Map(mirror);
      mirror.clear();
      for (const [userId, status] of Object.entries(all)) {
        if (STATUSES.has(status)) mirror.set(userId, status as PresenceStatus);
      }
      if (notify) {
        const now = Date.now();
        for (const [userId, status] of mirror) {
          if (previous.get(userId) !== status) onChange({ userId, online: true, status, ts: now });
        }
        for (const userId of previous.keys()) {
          if (!mirror.has(userId)) onChange({ userId, online: false, ts: now });
        }
      }
    } catch (err) {
      console.error("[presence] cluster resync failed:", (err as Error).message);
    } finally {
      const pending = buffered ?? [];
      buffered = null;
      for (const message of pending) apply(message, true);
    }
  };

  subscriber.on("message", (channel: string, message: string) => {
    if (channel !== keys.channel) return;
    if (buffered) buffered.push(message);
    else apply(message, true);
  });
  let subscribedOnce = false;
  subscriber.on("ready", () => {
    // ioredis re-subscribes by itself after a reconnect; the map needs a
    // reload, once that re-subscribe has gone out.
    if (subscribedOnce) {
      buffered ??= [];
      setTimeout(() => void resync(true), 500).unref?.();
    }
  });
  const ready = subscriber
    .subscribe(keys.channel)
    .then(() => {
      subscribedOnce = true;
      return resync(false);
    })
    .catch((err) => console.error("[presence] cluster subscribe failed:", (err as Error).message));

  // Local per-socket tracking is lib/presence.ts as before; its changes go
  // to Redis. Commands on one connection run in order, so this process's
  // own sequence of changes for a user reaches Redis in order.
  const local = createPresence(
    (event) => {
      setStatus(event.userId, processId, event.online ? event.status ?? "online" : "").catch((err) =>
        console.error("[presence] cluster update failed:", (err as Error).message),
      );
    },
    persist,
  );

  const heartbeat = async () => {
    try {
      await redis
        .multi()
        .set(keys.proc(processId), "1", "PX", processTtlMs)
        .sadd(keys.procs, processId)
        .exec();
    } catch (err) {
      console.error("[presence] heartbeat failed:", (err as Error).message);
    }
  };

  /** Removes every user of each process whose heartbeat has expired. */
  const sweepDead = async () => {
    const procs = await redis.smembers(keys.procs);
    for (const procId of procs) {
      if (procId === processId) continue;
      if (await redis.exists(keys.proc(procId))) continue;
      const users = await redis.smembers(keys.procUsers(procId));
      for (const userId of users) await setStatus(userId, procId, "");
      await redis.multi().del(keys.procUsers(procId)).srem(keys.procs, procId).exec();
    }
  };

  void heartbeat();
  const timer = setInterval(() => {
    void heartbeat();
    if (sweep) sweepDead().catch((err) => console.error("[presence] sweep failed:", (err as Error).message));
  }, heartbeatMs);
  timer.unref?.();

  function snapshot() {
    const onlineUserIds: string[] = [];
    const statuses: Record<string, PresenceStatus> = Object.create(null);
    for (const [id, status] of mirror) {
      onlineUserIds.push(id);
      if (status !== "online") statuses[id] = status;
    }
    // This process's own users count even before their change has made the
    // round trip through Redis (the connecting user is one of them).
    for (const [id, entry] of local.onlineUsers) {
      if (mirror.has(id)) continue;
      onlineUserIds.push(id);
      if (entry.status !== "online") statuses[id] = entry.status;
    }
    return { onlineUserIds, statuses, ts: Date.now() };
  }

  function onlineCount() {
    let n = mirror.size;
    for (const id of local.onlineUsers.keys()) if (!mirror.has(id)) n++;
    return n;
  }

  return {
    updatePresence: local.updatePresence,
    snapshot,
    onlineCount,
    ready,
    sweepDead,
    close() {
      clearInterval(timer);
    },
  };
}
