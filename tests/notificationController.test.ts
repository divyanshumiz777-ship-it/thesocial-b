import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/models/User.ts", () => ({ default: { findById: vi.fn() } }));
vi.mock("../src/models/Notification.ts", () => ({ default: { find: vi.fn(), countDocuments: vi.fn(), create: vi.fn(), updateMany: vi.fn() } }));
vi.mock("../src/lib/webPush.ts", () => ({ sendPushToUser: vi.fn() }));
vi.mock("../src/lib/fcmPush.ts", () => ({ sendFcmToUser: vi.fn() }));

import { sendPushToUser } from "../src/lib/webPush.ts";
import { sendFcmToUser } from "../src/lib/fcmPush.ts";
import User from "../src/models/User.ts";
import Notification from "../src/models/Notification.ts";
import {
  createNotification,
  getNotifications,
  getUnreadCount,
  syncReadNotifications,
  notifyInBackground,
} from "../src/controllers/notificationController.ts";

const SENDER = "507f1f77bcf86cd799439001";
const RECIPIENT = "507f1f77bcf86cd799439002";

const flushBackgroundWork = () => new Promise((resolve) => setImmediate(resolve));

function userQuery(doc: any) {
  return { select: vi.fn(() => ({ lean: vi.fn().mockResolvedValue(doc) })) };
}

function mockUsers(users: Record<string, any>) {
  (User.findById as any).mockImplementation((id: string) => userQuery(users[id] ?? null));
}

// Notification.create resolves a doc whose toObject() carries the stored
// fields — sender/recipient as ids, like the real model.
function mockCreate() {
  (Notification.create as any).mockImplementation(async (data: any) => ({
    _id: "notif1",
    toObject: () => ({ _id: "notif1", read: false, ...data }),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mockCreate();
});

it("excludes historical voice recaps from the inbox and both unread counts", async () => {
  const query = {
    populate: vi.fn().mockReturnThis(), sort: vi.fn().mockReturnThis(),
    skip: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), lean: async () => Array(20).fill({ read: false }),
  };
  vi.mocked(Notification.find).mockReturnValue(query as any);
  const ctx = { get: () => ({ id: RECIPIENT }), req: { query: () => undefined }, json: vi.fn() };
  await getNotifications(ctx as any);
  await getUnreadCount(ctx as any);
  const filter = { recipient: RECIPIENT, type: { $ne: "voice_session_summary" } };
  expect(Notification.find).toHaveBeenCalledWith(filter);
  expect(vi.mocked(Notification.countDocuments).mock.calls).toEqual([
    [filter], [{ ...filter, read: false }], [{ ...filter, read: false }],
  ]);
});

it("uses one full count for both unread-only totals, independent of page size", async () => {
  const query = {
    populate: vi.fn().mockReturnThis(), sort: vi.fn().mockReturnThis(),
    skip: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), lean: async () => [],
  };
  vi.mocked(Notification.find).mockReturnValue(query as any);
  vi.mocked(Notification.countDocuments).mockResolvedValueOnce(23);
  const ctx = {
    get: () => ({ id: RECIPIENT }),
    req: { query: (key: string) => key === "unreadOnly" ? "true" : key === "page" ? "3" : undefined },
    json: vi.fn(),
  };
  await getNotifications(ctx as any);
  const filter = { recipient: RECIPIENT, read: false, type: { $ne: "voice_session_summary" } };
  expect(Notification.find).toHaveBeenCalledWith(filter);
  expect(vi.mocked(Notification.countDocuments).mock.calls).toEqual([[filter]]);
  expect(ctx.json.mock.calls[0][0].pagination).toMatchObject({
    totalNotifications: 23, unreadCount: 23, totalPages: 2,
  });
});

it("counts a complete first page without database count queries", async () => {
  vi.mocked(Notification.find).mockReturnValue({
    populate: vi.fn().mockReturnThis(), sort: vi.fn().mockReturnThis(),
    skip: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(),
    lean: async () => [{ read: true }, { read: false }],
  } as any);
  const ctx = { get: () => ({ id: RECIPIENT }), req: { query: () => undefined }, json: vi.fn() };
  await getNotifications(ctx as any);
  expect(Notification.countDocuments).not.toHaveBeenCalled();
  expect(ctx.json.mock.calls[0][0].pagination).toMatchObject({ totalNotifications: 2, unreadCount: 1 });
});

it("declares an index covering the unread badge filter", async () => {
  const { default: model } = await vi.importActual<typeof import("../src/models/Notification.ts")>(
    "../src/models/Notification.ts"
  );
  expect(model.schema.indexes().map(([keys]) => keys)).toContainEqual({
    recipient: 1, read: 1, type: 1,
  });
});

describe("createNotification", () => {
  it.each(["dm_message", "group_message"])("keeps %s sender and preview inside the app", async type => {
    mockUsers({ [SENDER]: { _id: SENDER, name: "Ada" }, [RECIPIENT]: { _id: RECIPIENT } });
    const item = await createNotification({
      recipient: RECIPIENT, sender: SENDER, type, title: "Ada", message: "Private preview",
    });
    expect(item).toMatchObject({ sender: { name: "Ada" }, message: "Private preview" });
    for (const send of [sendPushToUser, sendFcmToUser]) {
      expect(send).toHaveBeenCalledWith(RECIPIENT, {
        title: "TheSocial", body: "You have a new notification.", notificationId: "notif1",
        quickReply: true, actionUrl: undefined,
      });
    }
  });

  it("returns the populated shape from the users read for the block check (no re-read)", async () => {
    mockUsers({
      [SENDER]: { _id: SENDER, name: "Sender", profilePic: "s.jpg", blockedUsers: [] },
      [RECIPIENT]: { _id: RECIPIENT, name: "Recipient", blockedUsers: [], mutedUsers: [] },
    });

    const result: any = await createNotification({
      recipient: RECIPIENT,
      sender: SENDER,
      type: "follow",
      title: "t",
      message: "m",
    });

    expect(result.sender).toEqual({ _id: SENDER, name: "Sender", profilePic: "s.jpg" });
    expect(result.recipient).toEqual({ _id: RECIPIENT, name: "Recipient" });
    expect(result.type).toBe("follow");
    expect(result.message).toBe("m");
    for (const send of [sendPushToUser, sendFcmToUser]) {
      expect(send).toHaveBeenCalledWith(RECIPIENT, expect.objectContaining({
        title: "TheSocial", body: "You have a new notification.",
      }));
    }
    // Block/mute lists are never part of the returned shape.
    expect(JSON.stringify(result)).not.toContain("blockedUsers");
    expect(User.findById).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["the recipient blocked the sender", { blockedUsers: [SENDER], mutedUsers: [] }, { blockedUsers: [] }],
    ["the sender blocked the recipient", { blockedUsers: [], mutedUsers: [] }, { blockedUsers: [RECIPIENT] }],
    ["the recipient muted the sender", { blockedUsers: [], mutedUsers: [SENDER] }, { blockedUsers: [] }],
  ])("returns null and inserts nothing when %s", async (_label, recipient, sender) => {
    mockUsers({
      [SENDER]: { _id: SENDER, name: "Sender", ...sender },
      [RECIPIENT]: { _id: RECIPIENT, name: "Recipient", ...recipient },
    });

    const result = await createNotification({
      recipient: RECIPIENT,
      sender: SENDER,
      type: "follow",
      title: "t",
      message: "m",
    });

    expect(result).toBeNull();
    expect(Notification.create).not.toHaveBeenCalled();
  });

  it("with no sender: populates the recipient and leaves sender unset", async () => {
    mockUsers({ [RECIPIENT]: { _id: RECIPIENT, name: "Recipient" } });

    const result: any = await createNotification({
      recipient: RECIPIENT,
      type: "banned",
      title: "t",
      message: "m",
    });

    expect(result.recipient).toEqual({ _id: RECIPIENT, name: "Recipient" });
    expect(result).not.toHaveProperty("sender");
    expect(Notification.create).toHaveBeenCalledTimes(1);
  });

  it("populates a sender whose account no longer exists as null, as populate did", async () => {
    mockUsers({ [RECIPIENT]: { _id: RECIPIENT, name: "Recipient", blockedUsers: [], mutedUsers: [] } });

    const result: any = await createNotification({
      recipient: RECIPIENT,
      sender: SENDER,
      type: "follow",
      title: "t",
      message: "m",
    });

    expect(result.sender).toBeNull();
  });

  it("resolves null (never rejects) when the insert fails", async () => {
    mockUsers({ [RECIPIENT]: { _id: RECIPIENT, name: "Recipient" } });
    (Notification.create as any).mockRejectedValue(new Error("db down"));

    await expect(
      createNotification({ recipient: RECIPIENT, type: "banned", title: "t", message: "m" })
    ).resolves.toBeNull();
  });
});

describe("notifyInBackground", () => {
  function makeIo() {
    const emitted: { room: string; event: string; payload: any }[] = [];
    const io: any = {
      to: (room: string) => ({
        emit: (event: string, payload: any) => emitted.push({ room, event, payload }),
      }),
    };
    return { io, emitted };
  }

  it("returns immediately, then creates the notification and pushes it to the recipient's room", async () => {
    mockUsers({
      [SENDER]: { _id: SENDER, name: "Sender", blockedUsers: [] },
      [RECIPIENT]: { _id: RECIPIENT, name: "Recipient", blockedUsers: [], mutedUsers: [] },
    });
    const { io, emitted } = makeIo();

    const returned = notifyInBackground(io, {
      recipient: RECIPIENT,
      sender: SENDER,
      type: "follow",
      title: "t",
      message: "m",
    });
    expect(returned).toBeUndefined();
    expect(emitted).toEqual([]);

    await flushBackgroundWork();

    expect(emitted).toHaveLength(1);
    expect(emitted[0].room).toBe(RECIPIENT);
    expect(emitted[0].event).toBe("notification");
    expect(emitted[0].payload._id).toBe("notif1");
  });

  it("emits nothing (and doesn't throw) when the notification is suppressed or fails", async () => {
    mockUsers({
      [SENDER]: { _id: SENDER, name: "Sender", blockedUsers: [] },
      [RECIPIENT]: { _id: RECIPIENT, name: "Recipient", blockedUsers: [SENDER], mutedUsers: [] },
    });
    const { io, emitted } = makeIo();

    notifyInBackground(io, {
      recipient: RECIPIENT,
      sender: SENDER,
      type: "follow",
      title: "t",
      message: "m",
    });
    await flushBackgroundWork();

    expect(emitted).toEqual([]);
  });
});

it("clears only this recipient's DM alerts through the read timestamp", async () => {
  const emit = vi.fn();
  const io = { to: vi.fn(() => ({emit})) };
  const through = new Date();
  (Notification.updateMany as any).mockResolvedValue({modifiedCount: 2});
  await syncReadNotifications(RECIPIENT, io as any, { conversationId: "abc", through });
  expect(Notification.updateMany).toHaveBeenCalledWith({
    recipient: RECIPIENT, read: false, type: "dm_message", "metadata.conversationId": "abc",
    createdAt: { $lte: through },
  }, { $set: { read: true } });
  expect(io.to).toHaveBeenCalledWith(RECIPIENT);
  expect(emit).toHaveBeenCalledWith("notification:read");
});
