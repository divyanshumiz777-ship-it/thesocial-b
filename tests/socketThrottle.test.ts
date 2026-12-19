import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRoomCountBatcher, createTypingThrottle } from "../src/lib/socketThrottle.ts";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("re-broadcasts typing at most every 2.5 s per user and room, and stops only after a start", () => {
  let t = 0;
  const typing = createTypingThrottle(2500, () => t);
  expect(typing.shouldBroadcast("c1-u1")).toBe(true);
  t = 1000;
  expect(typing.shouldBroadcast("c1-u1")).toBe(false);
  expect(typing.shouldBroadcast("c2-u1")).toBe(true); // other room
  expect(typing.shouldBroadcast("c1-u2")).toBe(true); // other user
  t = 2600;
  expect(typing.shouldBroadcast("c1-u1")).toBe(true);
  expect(typing.end("c1-u1")).toBe(true);
  expect(typing.end("c1-u1")).toBe(false); // no start broadcast since: no stop
  expect(typing.shouldBroadcast("c1-u1")).toBe(true); // a new burst starts at once
  typing.forgetUser("u1");
  expect(typing.end("c1-u1")).toBe(false);
  expect(typing.end("c2-u1")).toBe(false);
  expect(typing.end("c1-u2")).toBe(true);
});

it("sends one count per room per second, only the room's own event, with the latest count", async () => {
  const sizes: Record<string, number> = { s1: 3, c1: 2, x: 1 };
  const emit = vi.fn();
  const counts = createRoomCountBatcher((id) => sizes[id] ?? 0, emit, 1000);
  counts("s1", "server");
  counts("c1", "channel");
  sizes.s1 = 4;
  counts("s1");
  counts("x"); // kind unknown: both events, as before
  expect(emit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  expect(emit.mock.calls).toEqual([
    ["s1", "server:member-count", { serverId: "s1", count: 4 }],
    ["c1", "channel:member-count", { channelId: "c1", count: 2 }],
    ["x", "server:member-count", { serverId: "x", count: 1 }],
    ["x", "channel:member-count", { channelId: "x", count: 1 }],
  ]);
  sizes.c1 = 0;
  counts("c1");
  await vi.advanceTimersByTimeAsync(1000);
  expect(emit).toHaveBeenLastCalledWith("c1", "channel:member-count", { channelId: "c1", count: 0 });
  await vi.advanceTimersByTimeAsync(5000);
  expect(emit).toHaveBeenCalledTimes(5);
});
