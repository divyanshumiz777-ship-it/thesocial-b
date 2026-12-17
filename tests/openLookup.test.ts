import { it, expect, vi } from "vitest";
import { batchById } from "../src/lib/openChat/lookup.ts";

it("routes unordered records by identity, limits batch size and never caches a prior decision", async () => {
  const read = vi.fn(async (ids: string[]) => ids.reverse().filter(id => id !== "3").map(_id => ({ _id })));
  const get = batchById(read);
  const ids = Array.from({ length: 1000 }, (_, i) => String(i));
  const result = await Promise.all(ids.map(get));
  expect(result.map(row => row?._id ?? null)).toEqual(ids.map(id => id === "3" ? null : id));
  expect(read).toHaveBeenCalledTimes(11);
  read.mockResolvedValueOnce([]);
  expect(await get("9")).toBeNull();
});

it("rejects every affected lookup on failure, then starts a fresh batch", async () => {
  const read = vi.fn(async (ids: string[]) => ids.map(_id => ({ _id })));
  read.mockRejectedValueOnce(new Error("unavailable"));
  const get = batchById(read);
  expect((await Promise.allSettled([get("a"), get("b")])).map(x => x.status)).toEqual(["rejected","rejected"]);
  expect(await get("b")).toEqual({ _id: "b" });
});
