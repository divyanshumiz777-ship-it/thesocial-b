import { expect, it, vi } from "vitest";
import { isSessionAccountActive, markAccountStatus } from "../src/lib/accountStatus.ts";

const read = vi.hoisted(() => vi.fn());
vi.mock("../src/models/User.ts", () => ({
  default: { findById: (id: string) => ({ select: () => ({ lean: () => read(id) }) }) },
}));
vi.mock("../src/lib/chatServiceClient.ts", () => ({}));

it("coalesces cold dashboard reads without sharing across users or undoing a deactivation", async () => {
  const a = "507f1f77bcf86cd799439011";
  const b = "507f1f77bcf86cd799439012";
  read.mockResolvedValue({ accountStatus: "active" });
  const batch = Array.from({ length: 13 }, () => isSessionAccountActive(a));
  const other = isSessionAccountActive(b);
  markAccountStatus(a, "deactivated");
  expect(await Promise.all(batch)).toEqual(Array(13).fill(false));
  expect(await other).toBe(true);
  expect(await isSessionAccountActive(a)).toBe(false);
  expect(read).toHaveBeenCalledTimes(2);
});
