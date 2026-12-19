import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Redis from "ioredis";
import { randomUUID } from "node:crypto";
import { clusterPresenceKeys, createClusterPresence } from "../src/lib/clusterPresence.ts";
import type { PresenceEvent } from "../src/lib/presence.ts";

// Two "processes" in one test, sharing the local test Redis (REDIS_URL from
// tests/setup.ts). Every key lives under a per-run prefix and is deleted by
// that prefix afterwards.
const url = process.env.REDIS_URL as string;
const prefix = `test:presence:${randomUUID().slice(0, 8)}:`;
const redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1 });
const clients: Redis[] = [];
const instances: { close(): void }[] = [];
let available = true;

beforeAll(async () => {
  try {
    await redis.connect();
    await redis.ping();
  } catch {
    available = false;
  }
});

afterAll(async () => {
  for (const instance of instances) instance.close();
  if (available) {
    const keys = await redis.keys(`${prefix}*`);
    if (keys.length) await redis.del(...keys);
  }
  for (const client of clients) client.disconnect();
  redis.disconnect();
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function process_(processId: string, sweep = false) {
  const commands = new Redis(url);
  const subscriber = new Redis(url);
  clients.push(commands, subscriber);
  const events: PresenceEvent[] = [];
  const persist = vi.fn(async () => {});
  const presence = createClusterPresence({
    redis: commands,
    subscriber,
    processId,
    persist,
    onChange: (event) => events.push(event),
    prefix,
    sweep,
    heartbeatMs: 60_000,
    processTtlMs: 120_000,
  });
  instances.push(presence);
  await presence.ready;
  return { presence, events, persist, commands };
}

const offline = (events: PresenceEvent[], userId: string) =>
  events.filter((e) => e.userId === userId && !e.online);

describe("cluster presence (Redis)", () => {
  it("keeps a user online while another process still has a socket", async () => {
    if (!available) return;
    const a = await process_("A");
    const b = await process_("B");
    a.presence.updatePresence("u1", "sa", "online");
    b.presence.updatePresence("u1", "sb", "online");
    await wait(100);
    expect(a.events.filter((e) => e.userId === "u1")).toEqual([
      expect.objectContaining({ userId: "u1", online: true, status: "online" }),
    ]);

    a.presence.updatePresence("u1", "sa", null);
    await wait(2300); // past the 2 s grace on A
    expect(offline(a.events, "u1")).toHaveLength(0);
    expect(offline(b.events, "u1")).toHaveLength(0);
    expect(a.presence.snapshot().onlineUserIds).toContain("u1");

    b.presence.updatePresence("u1", "sb", null);
    await wait(2300);
    expect(offline(a.events, "u1")).toHaveLength(1);
    expect(offline(b.events, "u1")).toHaveLength(1);
    expect(b.persist).toHaveBeenCalledWith("u1", expect.any(Date));
    expect(a.presence.snapshot().onlineUserIds).not.toContain("u1");
    expect(await redis.hget(clusterPresenceKeys(prefix).all, "u1")).toBeNull();
  });

  it("merges every process's users into the snapshot, with statuses", async () => {
    if (!available) return;
    const a = await process_("C");
    const b = await process_("D");
    a.presence.updatePresence("x", "s1", "online");
    b.presence.updatePresence("y", "s2", "idle");
    b.presence.updatePresence("z", "s3", "dnd");
    await wait(100);
    const snap = a.presence.snapshot();
    expect(snap.onlineUserIds).toEqual(expect.arrayContaining(["x", "y", "z"]));
    expect(snap.statuses).toMatchObject({ y: "idle", z: "dnd" });
    expect(snap.statuses.x).toBeUndefined();
    expect(a.presence.onlineCount()).toBeGreaterThanOrEqual(3);
    // A third process starting now loads the same view from Redis.
    const c = await process_("E");
    expect(c.presence.snapshot().onlineUserIds).toEqual(expect.arrayContaining(["x", "y", "z"]));
  });

  it("includes this process's own user before the Redis round trip", async () => {
    if (!available) return;
    const a = await process_("F");
    a.presence.updatePresence("self", "s1", "idle");
    const snap = a.presence.snapshot(); // synchronously, as on connect
    expect(snap.onlineUserIds).toContain("self");
    expect(snap.statuses.self).toBe("idle");
  });

  it("combines statuses across processes (dnd > online > idle)", async () => {
    if (!available) return;
    const a = await process_("G");
    const b = await process_("H");
    a.presence.updatePresence("m", "s1", "idle");
    await wait(50);
    b.presence.updatePresence("m", "s2", "dnd");
    await wait(100);
    expect(a.presence.snapshot().statuses.m).toBe("dnd");
    b.presence.updatePresence("m", "s2", null, true);
    await wait(100);
    expect(a.presence.snapshot().statuses.m).toBe("idle");
    expect(offline(a.events, "m")).toHaveLength(0);
    expect(a.events.filter((e) => e.userId === "m").map((e) => e.status)).toEqual(["idle", "dnd", "idle"]);
  });

  it("does not flash offline when a user moves to another process inside the grace", async () => {
    if (!available) return;
    const a = await process_("I");
    const b = await process_("J");
    a.presence.updatePresence("mover", "s1", "online");
    await wait(50);
    a.presence.updatePresence("mover", "s1", null);
    await wait(500);
    b.presence.updatePresence("mover", "s2", "online");
    await wait(2300);
    expect(offline(a.events, "mover")).toHaveLength(0);
    expect(a.events.filter((e) => e.userId === "mover")).toHaveLength(1);
    expect(b.presence.snapshot().onlineUserIds).toContain("mover");
  });

  it("removes the users of a process that died", async () => {
    if (!available) return;
    const dead = await process_("K");
    const live = await process_("L", true);
    dead.presence.updatePresence("ghost", "s1", "online");
    live.presence.updatePresence("alive", "s2", "online");
    await wait(100);
    dead.presence.close();
    await redis.del(clusterPresenceKeys(prefix).proc("K")); // heartbeat expired
    await live.presence.sweepDead();
    await wait(100);
    expect(offline(live.events, "ghost")).toHaveLength(1);
    expect(live.presence.snapshot().onlineUserIds).not.toContain("ghost");
    expect(live.presence.snapshot().onlineUserIds).toContain("alive");
    expect(await redis.sismember(clusterPresenceKeys(prefix).procs, "K")).toBe(0);
  });
});
