import { expect, it, vi } from "vitest";
import { sharedProbe, writeMetricSample } from "../src/lib/systemHealth.ts";
import { isCacheSkippedPath } from "../src/lib/cachePolicy.ts";

it("never serves an old health check through the response cache", () => {
  expect(isCacheSkippedPath("/healthz")).toBe(true);
});

const pipeline = vi.hoisted(() => ({ hincrby: vi.fn(), expire: vi.fn(), exec: vi.fn(async () => []) }));
vi.mock("../src/lib/redis.ts", () => ({ default: { pipeline: () => pipeline } }));

it("batches request metrics while preserving counts, durations and latency buckets", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    writeMetricSample(200, 10);
    writeMetricSample(401, 20);
    writeMetricSample(503, 100);
    await vi.advanceTimersByTimeAsync(101);
    expect(pipeline.exec).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(pipeline.hincrby.mock.calls.map(([,k,v]) => [k,v]))).toEqual({
      total: 3, "4xx": 1, err: 1, dur_sum_ms: 130, b_lt50: 2, b_lt250: 1,
    });
  } finally { vi.useRealTimers(); }
});

it("shares a pending health check without caching success or failure", async () => {
  const ping = vi.fn<() => Promise<number>>()
    .mockResolvedValueOnce(1)
    .mockRejectedValueOnce(new Error("timeout"))
    .mockResolvedValueOnce(2);
  const probe = sharedProbe(ping);
  const batch = await Promise.all(Array.from({ length: 50 }, probe));
  expect(batch).toEqual(Array(50).fill(1));
  expect(ping).toHaveBeenCalledTimes(1);
  await expect(Promise.all([probe(), probe()])).rejects.toThrow("timeout");
  expect(await probe()).toBe(2);
  expect(ping).toHaveBeenCalledTimes(3);
});
