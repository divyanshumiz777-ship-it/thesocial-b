import { beforeEach, expect, it, vi } from "vitest";
import { Types } from "mongoose";

const db = vi.hoisted(() => ({
  message: vi.fn(), group: vi.fn(), channel: vi.fn(), server: vi.fn(), members: vi.fn(),
  user: vi.fn(), users: vi.fn(), create: vi.fn(), claim: vi.fn(), web: vi.fn(), fcm: vi.fn(),
  silent: vi.fn(), emit: vi.fn(), count: vi.fn(),
}));
vi.mock("../src/models/Message.ts", () => ({ default: { findById: db.message } }));
vi.mock("../src/models/Group.ts", () => ({ default: { findById: db.group } }));
vi.mock("../src/models/Channel.ts", () => ({ default: { findOne: db.channel } }));
vi.mock("../src/models/DiscordServer.ts", () => ({ default: { findById: db.server } }));
vi.mock("../src/models/ServerMember.ts", () => ({ default: { find: db.members, countDocuments: db.count } }));
vi.mock("../src/models/User.ts", () => ({ default: { findById: db.user, find: db.users } }));
vi.mock("../src/models/Notification.ts", () => ({ default: { create: db.create } }));
vi.mock("../src/lib/redis.ts", () => ({ default: { set: db.claim } }));
vi.mock("../src/lib/webPush.ts", () => ({ sendPushToUser: db.web }));
vi.mock("../src/lib/fcmPush.ts", () => ({ sendFcmToUser: db.fcm, requestSilentDelivery: db.silent }));
vi.mock("../src/config/socket.ts", () => ({
  getIoInstance: () => ({ to: (id: string) => ({ emit: (...args: unknown[]) => db.emit(id, ...args) }) }),
}));

import { notifyChatMessage } from "../src/lib/notifyChatMessage.ts";

const [sender, server, channel, groupId, id, a, b, c, d, e, f, outsider] =
  Array.from({ length: 12 }, () => String(new Types.ObjectId()));
const query = (value: unknown) => ({ select: () => ({ lean: async () => value }) });
const generic = { title: "TheSocial", body: "You have a new notification." };
const message = { _id: id, sender, content: "secret" };
const actionUrl = `/community/${server}/${channel}?messageId=${id}`;

beforeEach(() => {
  vi.resetAllMocks();
  db.claim.mockResolvedValue("OK");
  db.create.mockImplementation(async data => ({ _id: "note", toObject: () => ({ ...data }) }));
  db.user.mockImplementation(key => query({ _id: key, name: "Ada", blockedUsers: key === sender ? [f] : [] }));
  db.users.mockImplementation(filter => query(filter._id ? filter._id.$in.map((_id: string) => ({ _id })) : []));
  db.count.mockResolvedValue(5);
  db.message.mockReturnValue(query({ ...message, server, channel, mentions: [a, a, outsider, sender] }));
  db.server.mockReturnValue(query({ owner: b }));
  db.channel.mockReturnValue(query({ name: "private" }));
  db.members.mockReturnValue(query([{ user: sender }, { user: a }, { user: b }, { user: f },
    { user: c, banned: { isBanned: true } }]));
  db.group.mockReturnValue(query({ name: "private", participants: [sender, a, a, b, c, d, f] }));
});

it("pushes once per eligible member, with inbox and socket only for mentions", async () => {
  db.claim.mockResolvedValueOnce("OK").mockResolvedValueOnce(null);
  await Promise.all([notifyChatMessage(id), notifyChatMessage(id)]);
  expect(db.claim).toHaveBeenCalledWith(`push:chat:${id}`, "1", "EX", 86400, "NX");
  expect(db.channel).toHaveBeenCalledWith({ _id: channel, server, type: "Text" });
  expect(db.members).toHaveBeenCalledWith({ server });
  expect(db.users).toHaveBeenCalledWith({
    _id: { $in: [b, a] }, blockedUsers: { $ne: sender }, mutedUsers: { $ne: sender },
  });
  expect(db.create).toHaveBeenCalledTimes(1);
  expect(db.emit).toHaveBeenCalledWith(a, "notification", expect.objectContaining({
    type: "message_mention", metadata: { serverId: server, channelId: channel, messageId: id },
    message: "Ada: secret", actionUrl,
  }));
  for (const send of [db.web, db.fcm]) {
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith(a, { ...generic, actionUrl, notificationId: "note" });
    expect(send).toHaveBeenCalledWith(b, { ...generic, actionUrl });
  }
});

it("delivers a newly inserted message even if Redis is temporarily down", async () => {
  db.claim.mockRejectedValueOnce(new Error("offline"));
  await notifyChatMessage(id);
  expect(db.create).toHaveBeenCalledTimes(1);
  expect(db.fcm).toHaveBeenCalledTimes(2);
  expect(db.web).toHaveBeenCalledWith(b, { ...generic, actionUrl });
});

it("applies per-server overrides, hard mute, mentions-only and push-off independently", async () => {
  db.members.mockReturnValue(query([sender, a, b, c, d, e].map(user => ({ user }))));
  db.message.mockReturnValue(query({ ...message, server, channel, mentions: [a, c, d] }));
  db.users.mockReturnValue(query([
    { _id: a, settings: { notifications: { push: false, level: "mentions" } } },
    { _id: b, settings: { notifications: { level: "mentions" } } },
    { _id: c, settings: { mutedServers: [server] } },
    { _id: d, settings: { serverNotificationOverrides: new Map([[server, { level: "none" }]]) } },
    { _id: e, settings: { notifications: { push: false, level: "none" },
      serverNotificationOverrides: { [server]: { level: "all", push: true } } } },
  ]));
  await notifyChatMessage(id);
  expect(db.emit.mock.calls.map(([user]) => user)).toEqual([a]);
  expect(db.web.mock.calls).toEqual([[e, { ...generic, actionUrl }]]);
  expect(db.fcm.mock.calls).toEqual(db.web.mock.calls);
});

it("keeps group inbox, quick reply, locked redaction and silent delivery separate", async () => {
  db.message.mockReturnValue(query({ ...message, groupId }));
  db.users.mockReturnValue(query([
    { _id: a, settings: { notifications: { level: "mentions" } } },
    { _id: b, chatLock: { groups: [groupId] } },
    { _id: c, settings: { notifications: { level: "none" } } },
    { _id: d, settings: { notifications: { push: false } } },
  ]));
  await notifyChatMessage(id);
  expect(db.users.mock.calls[0][0]._id.$in).toEqual([a, b, c, d]);
  expect(db.emit).toHaveBeenCalledTimes(3);
  expect(db.emit).toHaveBeenCalledWith(b, "notification", {
    recipient: expect.anything(), type: "group_message", title: "TheSocial", message: "New message",
    metadata: { lockedChat: true, groupId },
  });
  expect(db.silent).toHaveBeenCalledTimes(2);
  for (const user of [c, d]) expect(db.silent).toHaveBeenCalledWith(user, { groupId });
  const payload = { ...generic, notificationId: "note", deliveryAck: { groupId } };
  for (const send of [db.web, db.fcm]) {
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith(a, { ...payload, quickReply: true,
      actionUrl: `/community/me?group=${groupId}&messageId=${id}` });
    expect(send).toHaveBeenCalledWith(b, payload);
  }
});

it("skips deleted, system, DM, mismatched, banned and nonmember sends", async () => {
  for (const extra of [{ deletedForEveryone: true }, { systemInfo: {} }, { conversationId: a }]) {
    db.message.mockReturnValue(query({ ...message, groupId, ...extra }));
    await notifyChatMessage(id);
  }
  db.group.mockReturnValue(query({ participants: [a] }));
  await notifyChatMessage(id);
  db.message.mockReturnValue(query({ ...message, server, channel }));
  db.channel.mockReturnValueOnce(query(null));
  await notifyChatMessage(id);
  db.members.mockReturnValue(query([{ user: sender, banned: { isBanned: true } }, { user: a }]));
  await notifyChatMessage(id);
  expect(db.claim).not.toHaveBeenCalled();
  expect(db.users).not.toHaveBeenCalled();
});

it("big servers notify only mentions and members who chose All messages, without loading the roster", async () => {
  const big = String(new Types.ObjectId());
  const bigUrl = `/community/${big}/${channel}?messageId=${id}`;
  db.count.mockResolvedValue(5000);
  db.message.mockReturnValue(query({ ...message, server: big, channel, mentions: [a] }));
  db.members.mockReturnValue(query([sender, a, e].map(user => ({ user }))));
  db.users.mockImplementation(filter => {
    if (!filter._id) {
      expect(filter).toEqual({ [`settings.serverNotificationOverrides.${big}.level`]: "all" });
      return query([{ _id: e }]);
    }
    return query([
      { _id: a },
      { _id: e, settings: { serverNotificationOverrides: { [big]: { level: "all" } } } },
    ]);
  });
  await notifyChatMessage(id);
  // Only the sender, the mention and the "All messages" member are loaded; the
  // owner (b) is not a candidate.
  expect(db.members).toHaveBeenCalledWith({ server: big, user: { $in: [sender, a, e] } });
  expect(db.users).toHaveBeenCalledWith(expect.objectContaining({ _id: { $in: [a, e] } }));
  expect(db.emit.mock.calls.map(([user]) => user)).toEqual([a]);
  // Sent in parallel, so in any order.
  expect(db.web).toHaveBeenCalledTimes(2);
  expect(db.web).toHaveBeenCalledWith(a, { ...generic, actionUrl: bigUrl, notificationId: "note" });
  expect(db.web).toHaveBeenCalledWith(e, { ...generic, actionUrl: bigUrl });
});
