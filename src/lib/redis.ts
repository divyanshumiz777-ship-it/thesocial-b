import Redis from "ioredis";

// REDIS_URL must be set in every deployed environment. There used to be a
// hardcoded fallback here pointing at the PRODUCTION Redis, password included
// — which both published that password with the source and silently pointed
// any local run without REDIS_URL at production data.
if (!process.env.REDIS_URL && process.env.NODE_ENV === "production") {
  console.error("❌ REDIS_URL is not set — Redis features will not work in production");
}
const redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379";

const redis = new Redis(redisUrl, {
  // Every command rejects after 2s instead of queueing through the offline
  // retries: with Redis unreachable, each cached GET and each invalidating
  // write used to stall ~40s before failing. Every caller (cache helpers,
  // invalidation, the rate limiter) already treats a Redis error as a
  // cache miss / no-op. Safe because this client runs no blocking commands
  // (the Socket.IO adapter uses its own clients).
  commandTimeout: 2_000,
  maxRetriesPerRequest: 3,
  enableReadyCheck: true,
  enableOfflineQueue: true,
  retryStrategy(times) {
    const delay = Math.min(times * 50, 2000);
    return delay;
  },
  reconnectOnError(err) {
    const targetError = "READONLY";
    if (err.message.includes(targetError)) {
      return true;
    }
    return false;
  },
});

redis.on("connect", () => {
  console.log("✅ Redis connected successfully");
});

redis.on("error", (err) => {
  console.error("❌ Redis connection error:", err.message);
});

redis.on("ready", () => {
  console.log("✅ Redis is ready to accept commands");
});

redis.on("reconnecting", () => {
  console.log("🔄 Redis reconnecting...");
});

process.on("SIGINT", async () => {
  await redis.quit();
  console.log("Redis connection closed");
  process.exit(0);
});

const SCAN_COUNT = 1000;

export const cache = {
  async get<T>(key: string): Promise<T | null> {
    try {
      const data = await redis.get(key);
      return data ? JSON.parse(data) : null;
    } catch (error) {
      console.error(`Redis GET error for key ${key}:`, error);
      return null;
    }
  },

  async set(
    key: string,
    value: any,
    ttlSeconds: number = 300,
  ): Promise<boolean> {
    try {
      await redis.set(key, JSON.stringify(value), "EX", ttlSeconds);
      return true;
    } catch (error) {
      console.error(`Redis SET error for key ${key}:`, error);
      return false;
    }
  },

  /**
   * Best-effort background cache fill: skipped (resolves false) unless the
   * connection is ready right now. A fire-and-forget SET issued while ioredis
   * is reconnecting would sit in its offline queue and could land AFTER
   * another instance has already invalidated the key for a newer write,
   * replaying pre-write data for the whole TTL. Skipping just costs a miss.
   */
  async setIfReady(
    key: string,
    value: any,
    ttlSeconds: number = 300,
  ): Promise<boolean> {
    if (redis.status !== "ready") return false;
    return cache.set(key, value, ttlSeconds);
  },

  async del(key: string): Promise<boolean> {
    try {
      await redis.del(key);
      return true;
    } catch (error) {
      console.error(`Redis DEL error for key ${key}:`, error);
      return false;
    }
  },

  /**
   * SCAN's MATCH only filters what each call returns — every call still walks
   * COUNT slots of the WHOLE keyspace — so a pattern costs
   * ceil(totalKeys / COUNT) sequential round trips no matter how few keys it
   * deletes. COUNT is therefore set high (Redis handles a 1000-slot step in
   * well under a millisecond), and DELs are issued without awaiting them in
   * the loop: they go out on the same connection just ahead of the next SCAN
   * rather than each costing a round trip of their own.
   */
  async delPattern(pattern: string): Promise<number> {
    try {
      let total = 0;
      let cursor = "0";
      let delError: unknown = null;
      const deletions: Promise<unknown>[] = [];
      do {
        const [nextCursor, keys] = await redis.scan(
          cursor,
          "MATCH",
          pattern,
          "COUNT",
          SCAN_COUNT,
        );
        cursor = nextCursor;
        if (keys.length) {
          // .catch attached immediately so a failed DEL can't surface as an
          // unhandled rejection while the loop is still awaiting a SCAN.
          deletions.push(
            redis.del(...keys).catch((err) => {
              delError = err;
            }),
          );
          total += keys.length;
        }
      } while (cursor !== "0");
      await Promise.all(deletions);
      if (delError) throw delError;
      return total;
    } catch (error) {
      console.error(`Redis DEL pattern error for ${pattern}:`, error);
      return 0;
    }
  },

  async exists(key: string): Promise<boolean> {
    try {
      const result = await redis.exists(key);
      return result === 1;
    } catch (error) {
      console.error(`Redis EXISTS error for key ${key}:`, error);
      return false;
    }
  },

  async expire(key: string, seconds: number): Promise<boolean> {
    try {
      await redis.expire(key, seconds);
      return true;
    } catch (error) {
      console.error(`Redis EXPIRE error for key ${key}:`, error);
      return false;
    }
  },

  async mget<T>(keys: string[]): Promise<(T | null)[]> {
    try {
      const values = await redis.mget(...keys);
      return values.map((v) => (v ? JSON.parse(v) : null));
    } catch (error) {
      console.error(`Redis MGET error:`, error);
      return keys.map(() => null);
    }
  },

  async incr(key: string): Promise<number> {
    try {
      return await redis.incr(key);
    } catch (error) {
      console.error(`Redis INCR error for key ${key}:`, error);
      return 0;
    }
  },

  async setNX(
    key: string,
    value: any,
    ttlSeconds: number = 300,
  ): Promise<boolean> {
    try {
      const result = await redis.set(
        key,
        JSON.stringify(value),
        "EX",
        ttlSeconds,
        "NX",
      );
      return result === "OK";
    } catch (error) {
      console.error(`Redis SETNX error for key ${key}:`, error);
      return false;
    }
  },
};

export default redis;
