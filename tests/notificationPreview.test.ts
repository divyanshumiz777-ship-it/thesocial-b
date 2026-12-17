import { beforeEach, expect, it, vi } from "vitest";
import type { Context, Next } from "hono";
import { notificationRouter } from "../src/routes/notificationRoutes.ts";

const db = vi.hoisted(() => ({
  note: vi.fn(), message: vi.fn(), conversation: vi.fn(), group: vi.fn(), seen: vi.fn(), lock: vi.fn(),
}));
vi.mock("../src/models/Notification.ts", () => ({ default: { findOne: db.note } }));
vi.mock("../src/models/Message.ts", () => ({ default: { findOne: db.message } }));
vi.mock("../src/models/Conversation.ts", () => ({ default: { findOne: db.conversation } }));
vi.mock("../src/models/ConversationReadStatus.ts", () => ({ default: { exists: db.seen } }));
vi.mock("../src/models/Group.ts", () => ({ default: { exists: db.group } }));
vi.mock("../src/lib/chatLock.ts", () => ({ loadChatLock: db.lock }));
vi.mock("../src/lib/webPush.ts", () => ({}));
vi.mock("../src/lib/fcmPush.ts", () => ({}));
vi.mock("../src/middleware/authMiddleware.ts", () => ({
  authMiddleware: async (c: Context, next: Next) => {
    if (!c.req.header("Authorization")) return c.body(null, 401);
    c.set("user", { id: "me" });
    await next();
  },
}));

const id = "a".repeat(24), thread = "b".repeat(24), messageId = "c".repeat(24);
const path = "/" + id + "/preview";
const query = (value: unknown) => ({ select: () => ({ lean: async () => value }) });
const preview = async () => {
  const res = await notificationRouter.request(path, { headers: { Authorization: "test" } });
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.status).toBe(200);
  return res.json();
};
const detail = { title: "Title", message: "Snippet" };
const note = { ...detail, sender: "sender", type: "dm_message", metadata: { conversationId: thread, messageId } };
beforeEach(() => {
  vi.resetAllMocks();
  db.note.mockReturnValue(query(note));
  db.lock.mockResolvedValue({ conversations: new Set(), groups: new Set() });
  db.message.mockReturnValue(query({ createdAt: new Date(10) }));
  db.conversation.mockReturnValue({ select: () => ({}) });
  db.group.mockResolvedValue(true);
});

it("requires authentication", async () => {
  expect((await notificationRouter.request(path)).status).toBe(401);
  expect(db.note).not.toHaveBeenCalled();
});
it("scopes lookup to unread DM/group notifications for this recipient", async () => {
  db.note.mockReturnValue(query(null));
  expect(await preview()).toEqual({ state: "read" });
  expect(db.note).toHaveBeenCalledWith({ _id: id, recipient: "me", read: false,
    type: { $in: ["dm_message", "group_message"] } });
  expect(db.message).not.toHaveBeenCalled();
});
it.each(["dm", "group"])("checks %s membership, deletion and current locks", async kind => {
  const dm = kind === "dm";
  const key = dm ? "conversationId" : "groupId";
  db.note.mockReturnValue(query({ ...note, type: kind + "_message", metadata: { [key]: thread, messageId } }));
  expect(await preview()).toEqual({ state: "preview", ...detail });
  expect(db.message).toHaveBeenCalledWith({ _id: messageId, [key]: thread, sender: "sender",
    deletedForEveryone: { $ne: true }, deletedFor: { $ne: "me" }, "readBy.user": { $ne: "me" } });
  expect(dm ? db.conversation : db.group).toHaveBeenCalledWith(expect.objectContaining({ _id: thread, participants: "me" }));
  db.lock.mockResolvedValueOnce({ [dm ? "conversations" : "groups"]: new Set([thread]) });
  expect(await preview()).toEqual({ state: "hidden" });
  db.message.mockReturnValueOnce(query(null));
  expect(await preview()).toEqual({ state: "read" });
  db.conversation.mockReturnValue({ select: () => null });
  db.group.mockResolvedValue(false);
  expect(await preview()).toEqual({ state: "read" });
});
it("suppresses DMs already read or cleared", async () => {
  db.seen.mockResolvedValueOnce(true);
  expect(await preview()).toEqual({ state: "read" });
  db.conversation.mockReturnValue({ select: () => ({ deletedAt: new Map([["me", new Date(11)]]) }) });
  expect(await preview()).toEqual({ state: "read" });
});
it("keeps locked-at-send notifications hidden without a message reference", async () => {
  db.note.mockReturnValue(query({ ...note, metadata: { lockedChat: true } }));
  expect(await preview()).toEqual({ state: "hidden" });
});
