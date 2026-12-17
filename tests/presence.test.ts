import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPresence } from "../src/lib/presence.ts";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("keeps another device online across duplicate departures and a quick return", async () => {
  const publish = vi.fn();
  const persist = vi.fn(async () => {});
  const { updatePresence: set } = createPresence(publish, persist);
  set("u", "web", "online");
  set("u", "phone", "online");
  set("u", "web", "idle");
  set("u", "web", null, true);
  set("u", "web", null);
  await vi.advanceTimersByTimeAsync(3000);
  set("u", "phone", null);
  await vi.advanceTimersByTimeAsync(1900);
  set("u", "phone", "online");
  await vi.advanceTimersByTimeAsync(3000);
  expect(persist).not.toHaveBeenCalled();
  expect(publish).toHaveBeenCalledTimes(1);
});

it("persists the departure time before offline, without publishing last seen", async () => {
  const publish = vi.fn();
  const persist = vi.fn(async () => { expect(publish).toHaveBeenCalledTimes(1); });
  const { updatePresence: set } = createPresence(publish, persist);
  set("u", "web", "online");
  const at = new Date();
  set("u", "web", null);
  await vi.advanceTimersByTimeAsync(2000);
  expect(persist).toHaveBeenCalledWith("u", at);
  expect(publish).toHaveBeenLastCalledWith({ userId: "u", online: false, ts: Date.now() });
});

it("suppresses late offline when reconnecting during persistence", async () => {
  const publish = vi.fn();
  let finish!: () => void;
  const { updatePresence: set } = createPresence(publish, () => new Promise<void>(resolve => { finish = resolve; }));
  set("u", "a", "online");
  set("u", "a", null, true);
  set("u", "b", "online");
  finish();
  await vi.advanceTimersByTimeAsync(3000);
  expect(publish).toHaveBeenCalledTimes(1);
});
