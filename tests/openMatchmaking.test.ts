import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Redis from "ioredis";
import { randomUUID } from "node:crypto";
import { refreshWaiting, claimPair, dequeue, enqueue, findAndClaimPartner, getWaiting, type WaitingEntry } from "../src/lib/openChat/matchmaking.ts";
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
const entry = (userId: string, tags: string[] = [tag], mode: "text" | "video" = "text"): WaitingEntry => ({
  userId,
  mode,
  tags,
  socketId: `sock-${userId}`,
  joinedAt: Date.now(),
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

describe("open chat matchmaking (local Redis)", () => {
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
