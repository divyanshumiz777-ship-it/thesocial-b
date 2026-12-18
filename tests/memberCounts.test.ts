import { afterEach, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import ServerMember from "../src/models/ServerMember.ts";
import { memberCounts, invalidateMemberCount } from "../src/lib/memberCounts.ts";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("batches misses, shares overlapping reads, and refreshes large counts after two seconds", async () => {
  vi.useFakeTimers();
  const id = new Types.ObjectId();
  const empty = new Types.ObjectId();
  const aggregate = vi.spyOn(ServerMember, "aggregate").mockResolvedValue([
    { _id: id, active: 99999, total: 100000 },
  ]);
  const [page, card] = await Promise.all([memberCounts([id, empty]), memberCounts([id])]);
  expect(aggregate).toHaveBeenCalledTimes(1);
  expect(page.get(String(empty))).toEqual({ active: 0, total: 0 });
  expect(card.get(String(id))).toEqual({ active: 99999, total: 100000 });
  await memberCounts([id]);
  expect(aggregate).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(2001);
  await memberCounts([id]);
  expect(aggregate).toHaveBeenCalledTimes(2);
});

it("does not resurrect invalidated counts or cache failures", async () => {
  const id = new Types.ObjectId();
  const aggregate = vi.spyOn(ServerMember, "aggregate")
    .mockResolvedValueOnce([{ _id: id, active: 1000, total: 1000 }])
    .mockRejectedValueOnce(new Error("db unavailable"))
    .mockResolvedValueOnce([{ _id: id, active: 999, total: 1000 }]);
  const stale = memberCounts([id]);
  invalidateMemberCount(String(id));
  await stale;
  await expect(memberCounts([id])).rejects.toThrow("db unavailable");
  expect((await memberCounts([id])).get(String(id))?.active).toBe(999);
  expect(aggregate).toHaveBeenCalledTimes(3);
});
