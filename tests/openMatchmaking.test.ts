import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import Redis from "ioredis";
import { randomUUID } from "node:crypto";
import { matchRetryDelay, refreshWaiting, claimPair, dequeue, enqueue, findAndClaimPartner, getWaiting, type WaitingEntry } from "../src/lib/openChat/matchmaking.ts";
import { ANY_TAG, openKeys } from "../src/lib/openChat/openKeys.ts";

// Runs against the LOCAL Redis (127.0.0.1:6379) with unique per-run tags
// and user ids; every key it writes is deleted by exact name afterwards.
const redis = new Redis("redis://127.0.0.1:6379", { lazyConnect: true, maxRetriesPerRequest: 1 });
let available = true;
const run = randomUUID().slice(0, 8);
const tag = `t${run}`;
const users: string[] = [];
const uid = () => {
  const id = `test-${run}-${users.length}`;
  users.push(id);
  return id;
};
const joinedAt = Date.now();
const entry = (userId: string, tags: string[] = [tag], mode: "text" | "video" = "text"): WaitingEntry => ({
  userId,
  mode,
  tags,
  socketId: `sock-${userId}`,
  joinedAt,
});
const always = { compatible: async () => true };

beforeAll(async () => {
  try {
    await redis.connect();
    await redis.ping();
  } catch {
    available = false;
  }
});

afterAll(async () => {
  if (available) {
    const keys = [
      ...users.map((u) => openKeys.waiting(u)),
      openKeys.queue("text", tag),
      openKeys.queue("video", tag),
    ];
    await redis.del(...keys);
    for (const u of users) {
      await redis.lrem(openKeys.queue("text", ANY_TAG), 0, u);
      await redis.lrem(openKeys.queue("video", ANY_TAG), 0, u);
    }
  }
  redis.disconnect();
});

it("limits fast retries but catches up a missed general fallback", () => {
  for (const misses of [1, 2, 3]) {
    expect(matchRetryDelay(misses, false)).toBeLessThan(500);
  }
  for (const misses of [0, 4, 20]) {
    expect(matchRetryDelay(misses, false)).toBeGreaterThanOrEqual(2000);
    expect(matchRetryDelay(misses, true)).toBeLessThan(500);
  }
});

describe("open chat matchmaking (local Redis)", () => {
  it("two approved pages racing for one peer never consume the blocked alternative", async ctx => {
    if (!available) ctx.skip();
    const target = entry(uid()), blocked = entry(uid()), a = entry(uid()), b = entry(uid());
    const waits = [target, blocked, a, b];
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    let arrivals = 0;
    const compatiblePage = async (_: WaitingEntry, ids: string[]) => {
      if (++arrivals === 2) release();
      await ready;
      expect(ids).toContain(target.userId);
      expect(ids).toContain(blocked.userId);
      return new Set([target.userId]);
    };
    try {
      for (const e of waits) await enqueue(redis, e, false);
      const results = await Promise.all([a, b].map(me =>
        findAndClaimPartner(redis, me, false, { compatiblePage })));
      expect(results.filter(Boolean)).toHaveLength(1);
      const winner = results[0] ?? results[1];
      expect(winner?.[1]).toEqual(target);
      const loser = results[0] ? b : a;
      expect(await getWaiting(redis, loser.userId)).toEqual(loser);
      expect(await getWaiting(redis, blocked.userId)).toEqual(blocked);
    } finally {
      for (const e of waits) await dequeue(redis, e.userId, e.mode, e.tags);
    }
  });

  it("rejects a stale initiator replaced during page approval on the same socket", async ctx => {
    if (!available) ctx.skip();
    const me = entry(uid()), peer = entry(uid());
    const replacement = { ...me, joinedAt: me.joinedAt + 1 };
    try {
      for (const e of [me, peer]) await enqueue(redis, e, false);
      const pair = await findAndClaimPartner(redis, me, false, {
        compatiblePage: async (_, ids) => {
          await enqueue(redis, replacement, false);
          return new Set(ids);
        },
      });
      expect(pair).toBeNull();
      expect(await getWaiting(redis, me.userId)).toEqual(replacement);
      expect(await getWaiting(redis, peer.userId)).toEqual(peer);
    } finally {
      for (const e of [me, peer]) await dequeue(redis, e.userId, e.mode, e.tags);
    }
  });

  it("checks one page once and claims the next peer after a race", async ctx => {
    if (!available) ctx.skip();
    const first = entry(uid()), second = entry(uid()), me = entry(uid());
    for (const e of [first, second, me]) await enqueue(redis, e, false);
    const compatiblePage = vi.fn(async (_: WaitingEntry, ids: string[]) => {
      await enqueue(redis, { ...first, joinedAt: first.joinedAt + 1 }, false);
      return new Set(ids);
    });
    try {
      expect(await findAndClaimPartner(redis, me, false, { compatiblePage })).toEqual([me, second]);
      expect(compatiblePage).toHaveBeenCalledTimes(1);
      expect(compatiblePage).toHaveBeenCalledWith(me, [first.userId, second.userId]);
      expect((await getWaiting(redis, first.userId))?.joinedAt).toBe(first.joinedAt + 1);
    } finally {
      for (const e of [first, second, me]) await dequeue(redis, e.userId, e.mode, e.tags);
    }
  });

  it("checks reverse recent membership at claim time", async ctx => {
    if (!available) ctx.skip();
    const peer = entry(uid()), me = entry(uid());
    vi.stubEnv("OPEN_RECENT_TTL_S", "60");
    try {
      for (const e of [peer, me]) await enqueue(redis, e, false);
      const pair = await findAndClaimPartner(redis, me, false, {
        compatiblePage: async (_, ids) => {
          await redis.sadd(openKeys.recent(peer.userId), me.userId);
          return new Set(ids);
        },
      });
      expect(pair).toBeNull();
      expect(await getWaiting(redis, peer.userId)).toEqual(peer);
    } finally {
      vi.unstubAllEnvs();
      await redis.del(openKeys.recent(peer.userId));
      for (const e of [peer, me]) await dequeue(redis, e.userId, e.mode, e.tags);
    }
  });

  it("a stale laptop cannot claim a match or remove a newer phone wait", async ctx => {
    if (!available) ctx.skip();
    const a = uid(), b = uid();
    await enqueue(redis, { ...entry(a), socketId: "phone" }, false);
    await enqueue(redis, entry(b), false);
    expect(await findAndClaimPartner(redis, entry(a), false, always)).toBeNull();
    expect(await refreshWaiting(redis, entry(a), true)).toBe(false);
    expect(await redis.lrange(openKeys.queue("text", ANY_TAG), 0, -1)).not.toContain(a);
    await dequeue(redis, a, "text", [tag], entry(a).socketId);
    expect((await getWaiting(redis, a))?.socketId).toBe("phone");
    expect(await findAndClaimPartner(redis, entry(b), false, always)).not.toBeNull();
  });

  it("spreads first probes and wraps bounded pages without skipping the tail", async ctx => {
    if (!available) ctx.skip();
    const peers = Array.from({ length: 5 }, () => entry(uid()));
    const me = entry(uid());
    const seen: string[] = [];
    const options = {
      scanLimit: 2, offsets: new Map<string, number>(), onContention: vi.fn(),
      compatible: async (_: WaitingEntry, id: string) => { seen.push(id); return false; },
    };
    for (const peer of [...peers, me]) await enqueue(redis, peer, false);
    const random = vi.spyOn(Math, "random").mockReturnValue(0.7);
    try {
      await findAndClaimPartner(redis, me, false, options);
      expect(seen).toEqual([peers[4].userId]);
      expect(options.onContention).toHaveBeenCalled();
      await findAndClaimPartner(redis, me, false, options);
      await findAndClaimPartner(redis, me, false, options);
      expect(seen).toEqual([4, 0, 1, 2, 3].map(i => peers[i].userId));
      options.offsets.clear();
      random.mockReturnValue(0.9);
      await findAndClaimPartner(redis, me, false, options);
      expect(seen.slice(5)).toEqual([peers[0].userId]);
    } finally {
      random.mockRestore();
      for (const peer of [...peers, me]) await dequeue(redis, peer.userId, "text", [tag]);
    }
  });

  it("ignores an old device's queue when the user changes interests", async ctx => {
    if (!available) ctx.skip();
    const other = entry(uid()), me = entry(uid());
    const phone = { ...other, tags: [tag + "-phone"], socketId: "phone" };
    await enqueue(redis, other, false);
    await enqueue(redis, phone, false);
    await enqueue(redis, me, false);
    try {
      expect(await findAndClaimPartner(redis, me, false, always)).toBeNull();
      expect(await getWaiting(redis, other.userId)).toEqual(phone);
    } finally {
      await dequeue(redis, other.userId, "text", [tag, ...phone.tags]);
      await dequeue(redis, me.userId, "text", [tag]);
    }
  });

  it("advances past an incompatible prefix on retry", async ctx => {
    if (!available) ctx.skip();
    const blocked = entry(uid()), partner = entry(uid()), me = entry(uid());
    for (const e of [blocked, partner, me]) await enqueue(redis, e, false);
    const options = {
      scanLimit: 1, offsets: new Map<string, number>(),
      compatible: async (_: WaitingEntry, id: string) => id !== blocked.userId,
    };
    expect(await findAndClaimPartner(redis, me, false, options)).toBeNull();
    expect((await findAndClaimPartner(redis, me, false, options))?.[1]).toEqual(partner);
    await dequeue(redis, blocked.userId, "text", [tag]);
  });

  it("pairs two users waiting on the same tag and removes both from waiting", async (ctx) => {
    if (!available) ctx.skip();
    const a = uid();
    const b = uid();
    await enqueue(redis, entry(a), false);
    await enqueue(redis, entry(b), false);
    const pair = await findAndClaimPartner(redis, entry(b), false, always);
    expect(pair?.map((p) => p.userId).sort()).toEqual([a, b].sort());
    expect(await getWaiting(redis, a)).toBeNull();
    expect(await getWaiting(redis, b)).toBeNull();
    expect(await redis.lrange(openKeys.queue("text", tag), 0, -1)).not.toContain(a);
  });

  it("never hands one user to two partners when claims race", async (ctx) => {
    if (!available) ctx.skip();
    const target = uid();
    const c1 = uid();
    const c2 = uid();
    for (const u of [target, c1, c2]) await enqueue(redis, entry(u), false);
    const results = await Promise.all([claimPair(redis, c1, target), claimPair(redis, c2, target)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    await dequeue(redis, c1, "text", [tag]);
    await dequeue(redis, c2, "text", [tag]);
  });

  it("skips incompatible partners, other modes and stale queue entries", async (ctx) => {
    if (!available) ctx.skip();
    const me = uid();
    const blocked = uid();
    const video = uid();
    const ghost = uid();
    await enqueue(redis, entry(blocked), false);
    await enqueue(redis, entry(video, [tag], "video"), false);
    await redis.rpush(openKeys.queue("text", tag), ghost); // no waiting hash
    await enqueue(redis, entry(me), false);
    const pair = await findAndClaimPartner(redis, entry(me), false, {
      compatible: async (_m, other) => other !== blocked,
    });
    expect(pair).toBeNull();
    expect(await redis.lrange(openKeys.queue("text", tag), 0, -1)).not.toContain(ghost);
    expect(await getWaiting(redis, me)).not.toBeNull();
    for (const u of [me, blocked]) await dequeue(redis, u, "text", [tag]);
    await dequeue(redis, video, "video", [tag]);
  });

  it("falls back to the general queue only once a user is in it", async (ctx) => {
    if (!available) ctx.skip();
    const a = uid();
    const b = uid();
    await enqueue(redis, entry(a, [`${tag}-x`]), true); // already in general
    await enqueue(redis, entry(b, [`${tag}-y`]), false);
    expect(await findAndClaimPartner(redis, entry(b, [`${tag}-y`]), false, always)).toBeNull();
    const pair = await findAndClaimPartner(redis, entry(b, [`${tag}-y`]), true, always);
    expect(pair?.map((p) => p.userId).sort()).toEqual([a, b].sort());
    await redis.del(openKeys.queue("text", `${tag}-x`), openKeys.queue("text", `${tag}-y`));
  });
});
