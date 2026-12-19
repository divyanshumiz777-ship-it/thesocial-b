import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/models/Message.ts", () => ({
  default: { findById: vi.fn(), aggregate: vi.fn() },
}));
vi.mock("../src/models/User.ts", () => ({
  default: { findById: vi.fn(), find: vi.fn(), collection: { name: "users" } },
}));
vi.mock("../src/lib/cacheInvalidation.ts", () => ({
  invalidateAfterMessage: vi.fn(),
}));
// The Redis page cache has its own tests (channelPageCache.test.ts); here
// every opening page is read from (mocked) Mongo.
vi.mock("../src/lib/channelPageCache.ts", () => ({
  openingPage: (_channel: string, _limit: number, read: () => Promise<unknown[]>) => read(),
}));
vi.mock("../src/lib/chatServiceClient.ts", () => ({
  isChatServiceEnabled: () => false,
  forwardDeleteContent: vi.fn(),
}));
const { canReadChannel } = vi.hoisted(() => ({ canReadChannel: vi.fn() }));
vi.mock("../src/lib/roomAccess.ts", () => ({ canReadChannel }));

import Message from "../src/models/Message.ts";
import User from "../src/models/User.ts";
import { channelMentionRecipients, deleteMessage, getMessagesByChannelId } from "../src/controllers/messageController.ts";

const SENDER_ID = "507f1f77bcf86cd799439001";
const OTHER_USER_ID = "507f1f77bcf86cd799439099";
const MESSAGE_ID = "507f1f77bcf86cd799439abc";
const CHANNEL_ID = "507f1f77bcf86cd799439def";

function mockContext(opts: { userId?: string; messageId?: string; body?: any }) {
  const calls: { body: any; status: number }[] = [];
  const io = { to: vi.fn().mockReturnValue({ emit: vi.fn() }) };
  const c: any = {
    get: (key: string) => (key === "user" ? (opts.userId ? { id: opts.userId } : null) : io),
    req: {
      param: () => ({ messageId: opts.messageId ?? MESSAGE_ID }),
      json: async () => opts.body ?? {},
    },
    json: (body: any, status = 200) => {
      calls.push({ body, status });
      return { body, status };
    },
  };
  return { c, calls, io };
}

function makeMessage(overrides: any = {}) {
  return {
    _id: MESSAGE_ID,
    sender: SENDER_ID,
    channel: CHANNEL_ID,
    server: "507f1f77bcf86cd799439fed",
    createdAt: new Date(),
    deletedFor: [] as any[],
    save: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("deleteMessage (channel messages)", () => {
  // Regression test for a confirmed bug: the handler used to destructure a
  // non-existent `user` route param (only :messageId is registered on the
  // route) instead of reading the authenticated user via c.get("user"),
  // which made the sender-equality check always false and 403'd every
  // caller unconditionally — including a message's own sender.
  it("lets the message's own sender delete their own message (for-me)", async () => {
    (Message.findById as any).mockResolvedValue(makeMessage());

    const { c, calls } = mockContext({ userId: SENDER_ID, body: {} });
    await deleteMessage(c);

    expect(calls[0].status).toBe(200);
  });

  it("lets the message's own sender delete their own message (for-everyone)", async () => {
    const message = makeMessage();
    (Message.findById as any).mockResolvedValue(message);

    const { c, calls } = mockContext({ userId: SENDER_ID, body: { deleteType: "for-everyone" } });
    await deleteMessage(c);

    expect(calls[0].status).toBe(200);
    expect(message.deletedForEveryone).toBe(true);
    expect(message.content).toBe("[This message was deleted]");
  });

  // Regression test for a confirmed bug: the ownership check ran
  // unconditionally before branching on deleteType, so a non-sender's
  // "for-me" (hide-from-my-own-view-only) delete 403'd too — contradicting
  // the mobile/web clients' own assumption that any member can hide any
  // message from just their own view. Scoped the check to "for-everyone"
  // only, mirroring dmController.ts's deleteMessage exactly.
  it("lets a different user delete a message for themselves only (for-me)", async () => {
    const message = makeMessage();
    (Message.findById as any).mockResolvedValue(message);

    const { c, calls } = mockContext({ userId: OTHER_USER_ID, body: {} });
    await deleteMessage(c);

    expect(calls[0].status).toBe(200);
    expect(message.deletedForEveryone).not.toBe(true);
  });

  it("403s when a different user tries to delete someone else's message for everyone", async () => {
    (Message.findById as any).mockResolvedValue(makeMessage());

    const { c, calls } = mockContext({ userId: OTHER_USER_ID, body: { deleteType: "for-everyone" } });
    await deleteMessage(c);

    expect(calls[0].status).toBe(403);
  });

  it("401s when there is no authenticated user", async () => {
    const { c, calls } = mockContext({ userId: undefined, body: {} });
    await deleteMessage(c);

    expect(calls[0].status).toBe(401);
    expect(Message.findById).not.toHaveBeenCalled();
  });

  it("403s a for-everyone delete past the 24h window", async () => {
    const old = makeMessage({ createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) });
    (Message.findById as any).mockResolvedValue(old);

    const { c, calls } = mockContext({ userId: SENDER_ID, body: { deleteType: "for-everyone" } });
    await deleteMessage(c);

    expect(calls[0].status).toBe(403);
    expect(old.save).not.toHaveBeenCalled();
  });

  it("allows a for-me delete past the 24h window (no time restriction on for-me)", async () => {
    const old = makeMessage({ createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) });
    (Message.findById as any).mockResolvedValue(old);

    const { c, calls } = mockContext({ userId: SENDER_ID, body: {} });
    await deleteMessage(c);

    expect(calls[0].status).toBe(200);
    expect(old.deletedFor.map((id: any) => id.toString())).toContain(SENDER_ID);
  });

  it("404s when the message doesn't exist", async () => {
    (Message.findById as any).mockResolvedValue(null);

    const { c, calls } = mockContext({ userId: SENDER_ID, body: {} });
    await deleteMessage(c);

    expect(calls[0].status).toBe(404);
  });
});

function mockChannelReadContext(viewerId: string) {
  const calls: { body: any; status: number }[] = [];
  const c: any = {
    get: (key: string) => (key === "user" ? { id: viewerId } : {}),
    req: {
      param: () => ({ channelId: CHANNEL_ID }),
      query: () => "",
    },
    json: (body: any, status = 200) => {
      calls.push({ body, status });
      return { body, status };
    },
  };
  return { c, calls };
}

describe("getMessagesByChannelId (channel messages)", () => {
  // Regression test for a confirmed bug: unlike dmController.ts's getDm
  // (which filters `deletedFor: { $ne: user.id }`), this query never
  // excluded messages the viewer had deleted "for me" — a for-me delete
  // would silently reappear on the very next fetch (reconnect resync,
  // remount, pagination).
  beforeEach(() => {
    canReadChannel.mockReset();
    canReadChannel.mockResolvedValue(true);
    (User.findById as any).mockReturnValue({ select: () => ({ lean: async () => ({ blockedUsers: [] }) }) });
    (User.find as any).mockReturnValue({ lean: async () => [] });
  });

  it("404s without reading messages when the viewer can't read the channel", async () => {
    canReadChannel.mockResolvedValue(false);
    (Message.aggregate as any).mockClear();

    const { c, calls } = mockChannelReadContext(OTHER_USER_ID);
    await getMessagesByChannelId(c);

    expect(canReadChannel).toHaveBeenCalledWith(CHANNEL_ID, OTHER_USER_ID);
    expect(calls.at(-1)?.status).toBe(404);
    expect(Message.aggregate).not.toHaveBeenCalled();
  });

  it("shares pending block lookups only for the same viewer and refreshes after completion", async () => {
    const find = vi.mocked(User.find);
    find.mockClear();
    (Message.aggregate as any).mockResolvedValue([{ sender: { _id: OTHER_USER_ID } }]);
    const read = async (id: string) => {
      const { c, calls } = mockChannelReadContext(id);
      await getMessagesByChannelId(c);
      expect(calls[0].status).toBe(200);
      return calls[0].body.messages.length;
    };
    expect(await Promise.all([read(SENDER_ID), read(SENDER_ID), read(OTHER_USER_ID)])).toEqual([1, 1, 1]);
    expect(find).toHaveBeenCalledTimes(2);
    (User.find as any).mockReturnValueOnce({ lean: async () => [{ _id: OTHER_USER_ID }] });
    expect(await read(SENDER_ID)).toBe(0);
    expect(find).toHaveBeenCalledTimes(3);
  });

  it("refills a shared opening page only for the viewer who deleted a message", async () => {
    const deleted = { _id: MESSAGE_ID, deletedFor: [SENDER_ID] };
    const replacement = { _id: "replacement" };
    vi.mocked(Message.aggregate).mockClear();
    (Message.aggregate as any).mockResolvedValueOnce([deleted])
      .mockResolvedValueOnce([replacement]);
    const a = mockChannelReadContext(SENDER_ID);
    const b = mockChannelReadContext(OTHER_USER_ID);
    await Promise.all([getMessagesByChannelId(a.c), getMessagesByChannelId(b.c)]);
    expect(a.calls[0].body.messages).toEqual([replacement]);
    expect(b.calls[0].body.messages).toEqual([deleted]);
    expect(Message.aggregate).toHaveBeenCalledTimes(2);

    const filter = (Message.aggregate as any).mock.calls[1][0][0].$match;
    expect(String(filter.channel)).toBe(CHANNEL_ID);
    expect(String(filter.deletedFor.$ne)).toBe(SENDER_ID);
  });
});

it("batches channel mentions and skips muted, disabled and missing users", async () => {
  (User.find as any).mockReturnValue({ lean: async () => [
    { _id: SENDER_ID, settings: { mutedServers: ["server"] } },
    { _id: OTHER_USER_ID, settings: { notifications: { level: "none" } } },
    { _id: MESSAGE_ID, settings: { notifications: { level: "mentions" } } },
    { _id: CHANNEL_ID },
  ] });
  const ids = [SENDER_ID, OTHER_USER_ID, MESSAGE_ID, CHANNEL_ID, "a".repeat(24)];
  expect(await channelMentionRecipients([...ids, MESSAGE_ID.toUpperCase(), "bad"], "server"))
    .toEqual([MESSAGE_ID, CHANNEL_ID]);
  expect(User.find).toHaveBeenCalledTimes(1);
  expect(User.find).toHaveBeenCalledWith({ _id: { $in: ids } },
    "settings.notifications.level settings.mutedServers");
  expect(User.findById).not.toHaveBeenCalled();
});

it("skips the query for invalid mentions", async () => {
  expect(await channelMentionRecipients([null, "bad"], "server")).toEqual([]);
  expect(User.find).not.toHaveBeenCalled();
});
