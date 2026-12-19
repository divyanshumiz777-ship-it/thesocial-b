import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Redis from "ioredis";
import { randomUUID } from "node:crypto";
import { Server } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import { createClusterRoomSizes, roomCountOwner, routeRoomCounts } from "../src/lib/clusterRooms.ts";
import { createRoomCountBatcher } from "../src/lib/socketThrottle.ts";
import { createVoiceConsentStore } from "../src/lib/voiceConsentStore.ts";
import { requestedWorkers } from "../src/lib/clusterMode.ts";

// Two Socket.IO servers joined by the Redis adapter (the local test Redis,
// a per-run channel prefix), as two cluster workers would be. Room members
// are added straight to each server's local adapter.
const url = process.env.REDIS_URL as string;
const run = randomUUID().slice(0, 8);
const probe = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1 });
const clients: Redis[] = [];
const servers: Server[] = [];
let available = true;

beforeAll(async () => {
  try {
    await probe.connect();
    await probe.ping();
  } catch {
    available = false;
    return;
  }
  for (let i = 0; i < 2; i++) {
    const pub = new Redis(url);
    const sub = pub.duplicate();
    clients.push(pub, sub);
    const io = new Server();
    io.adapter(createAdapter(pub, sub, { key: `test-io-${run}`, requestsTimeout: 1000 }));
    servers.push(io);
  }
  await new Promise((resolve) => setTimeout(resolve, 200)); // subscriptions
});

afterAll(async () => {
  // Never attached to an HTTP server, so only the adapter needs closing.
  for (const io of servers) await (io.of("/").adapter as unknown as { close(): Promise<void> | void }).close();
  if (available) {
    const keys = await probe.keys(`test:voice:${run}:*`);
    if (keys.length) await probe.del(...keys);
  }
  for (const c of clients) c.disconnect();
  probe.disconnect();
});

const join = (io: Server, socketId: string, room: string) =>
  io.sockets.adapter.addAll(socketId as never, new Set([room]));

describe("cluster room sizes", () => {
  it("adds every process's local count", async () => {
    if (!available) return;
    const [a, b] = servers;
    const sizesA = createClusterRoomSizes(a);
    createClusterRoomSizes(b);
    join(a, "a1", "room-1");
    join(b, "b1", "room-1");
    join(b, "b2", "room-1");
    join(b, "b3", "room-2");
    expect(sizesA.local("room-1")).toBe(1);
    // Same-tick calls share one request.
    const [one, two, none] = await Promise.all([sizesA.size("room-1"), sizesA.size("room-2"), sizesA.size("room-x")]);
    expect([one, two, none]).toEqual([3, 1, 0]);
  });

  it("sends each room's count from its owner worker only", async () => {
    if (!available) return;
    const [a, b] = servers;
    const owner0 = "room-owned-by-0";
    let owner1 = "r";
    for (let i = 0; roomCountOwner(owner1, 2) !== 1; i++) owner1 = `r${i}`;
    expect(roomCountOwner(owner0, 2) === 0 || roomCountOwner(owner0, 2) === 1).toBe(true);
    const batcherA = vi.fn();
    const batcherB = vi.fn();
    const emitA = routeRoomCounts(a, { index: 0, workers: 2, batcher: batcherA, ms: 20 });
    routeRoomCounts(b, { index: 1, workers: 2, batcher: batcherB, ms: 20 });
    emitA(owner1, "channel"); // a join on worker 0 in a room worker 1 owns
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(batcherA).not.toHaveBeenCalled();
    expect(batcherB).toHaveBeenCalledWith(owner1, "channel");
  });

  it("batches cluster counts that arrive as promises", async () => {
    vi.useFakeTimers();
    try {
      const emit = vi.fn();
      const batch = createRoomCountBatcher(async (room) => (room === "s" ? 7 : 0), emit);
      batch("s", "server");
      batch("c", "channel");
      await vi.advanceTimersByTimeAsync(1000);
      expect(emit.mock.calls).toEqual([
        ["s", "server:member-count", { serverId: "s", count: 7 }],
        ["c", "channel:member-count", { channelId: "c", count: 0 }],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("shared voice caption consent", () => {
  it("grants, checks the channel, revokes and clears", async () => {
    if (!available) return;
    const store = createVoiceConsentStore(probe, `test:voice:${run}:`);
    expect(await store.allows("s1", "ch1", "u1")).toBe(false);
    await store.grant("s1", "ch1", "u1");
    expect(await store.allows("s1", "ch1", "u1")).toBe(true);
    expect(await store.allows("s1", "other-channel", "u1")).toBe(false);
    expect(await store.allows("s1", "ch1", "u2")).toBe(false);
    await store.revoke("s1", "u1");
    expect(await store.allows("s1", "ch1", "u1")).toBe(false);
    await store.grant("s1", "ch1", "u1");
    await store.clear("s1");
    expect(await store.allows("s1", "ch1", "u1")).toBe(false);
  });
});

describe("BACKEND_WORKERS", () => {
  it("defaults to one process", () => {
    expect(requestedWorkers(undefined)).toBe(1);
    expect(requestedWorkers("")).toBe(1);
    expect(requestedWorkers("1")).toBe(1);
    expect(requestedWorkers("junk")).toBe(1);
    expect(requestedWorkers("4")).toBe(4);
    expect(requestedWorkers("auto")).toBeGreaterThanOrEqual(1);
  });
});
