import { expect, it, vi } from "vitest";
import { Types } from "mongoose";
import ConversationReadStatus from "../src/models/ConversationReadStatus.ts";
import { peerReceipts } from "../src/lib/dmFormatting.ts";

vi.mock("../src/models/ConversationReadStatus.ts", () => ({ default: { find: vi.fn() } }));

it("batches only exact DM peer pairs and indexes sparse receipts by conversation", async () => {
  const [me, a, b, first, second] = Array.from({ length: 5 }, () => new Types.ObjectId());
  const receipt = { conversation: second, lastDeliveredAt: new Date(), lastReadAt: new Date(0) };
  const lean = vi.fn().mockResolvedValue([receipt]);
  vi.mocked(ConversationReadStatus.find).mockReturnValue({ select: () => ({ lean }) } as any);
  const result = await peerReceipts([
    { _id: first, participants: [me, a] },
    { _id: second, participants: [b, me] },
    { _id: new Types.ObjectId(), participants: [a, b] },
    { _id: new Types.ObjectId(), participants: [me, a, b] },
  ], String(me));
  expect(ConversationReadStatus.find).toHaveBeenCalledWith({
    $or: [{ conversation: first, user: a }, { conversation: second, user: b }],
  });
  expect(result.get(String(second))).toEqual(receipt);
  expect(result.has(String(first))).toBe(false);
  expect((await peerReceipts([], String(me))).size).toBe(0);
  expect(ConversationReadStatus.find).toHaveBeenCalledTimes(1);
});
