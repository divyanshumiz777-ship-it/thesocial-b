import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";

// Socket side effects are not part of these reads.
vi.mock("../src/config/socket.ts", () => ({ getIoInstance: () => undefined }));

import { Hono } from "hono";
import Channel from "../src/models/Channel.ts";
import Message from "../src/models/Message.ts";
import { createMessage, getMessagesByChannelId } from "../src/controllers/messageController.ts";
import { markMessagesAsRead } from "../src/controllers/featureController.ts";
import { authMiddleware } from "../src/middleware/authMiddleware.ts";
import { sign } from "hono/jwt";
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import { serverRouter } from "../src/routes/serverRoutes.ts";
import { userRouter } from "../src/routes/userRoutes.ts";
import User from "../src/models/User.ts";
import DiscordServer from "../src/models/DiscordServer.ts";
import ServerMember from "../src/models/ServerMember.ts";
import AuditLog from "../src/models/AuditLog.ts";
import { MEMBER_PREVIEW_LIMIT } from "../src/lib/serverMembers.ts";
import { isCacheSkippedUrl } from "../src/lib/cachePolicy.ts";
import Group from "../src/models/Group.ts";
import { getUserGroups } from "../src/controllers/groupDmController.ts";
import { CHAT_ACTIVITY } from "../src/packages/shared/socketEvents.ts";
import { connectLiveTestDb, type LiveTestDb } from "./helpers/liveTestDb.ts";

/**
 * Big-server member lists: get-server returns a bounded preview + counts,
 * GET /server/:id/members pages/searches the full list, user-servers no
 * longer ships the roster. Real routes, auth and models against a throwaway
 * local MongoDB database; skips when no local mongod is reachable.
 */

const app = new Hono().route("/api/v1/server", serverRouter).route("/api/v1/user", userRouter);
app.get("/history/:channelId", authMiddleware, getMessagesByChannelId);
app.get("/groups", getUserGroups);
const run = randomUUID().slice(0, 6);
const BIG = 150;
let db: LiveTestDb;

const live = (name: string, fn: () => Promise<void>) =>
  it(name, async (ctx) => {
    if (!db?.connected) return ctx.skip();
    await fn();
  });

interface Person {
  id: string;
  token: string;
}
let users: Person[] = [];
let bigServerId = "";
let smallServerId = "";
let privateServerId = "";
let outsider: Person;

async function tokenFor(id: string, email: string) {
  return sign({ id, email, exp: Math.floor(Date.now() / 1000) + 3600 }, process.env.JWT_SECRET!);
}

async function get(path: string, who: Person) {
  const res = await app.request(path, { headers: { Authorization: `Bearer ${who.token}` } });
  return { status: res.status, body: (await res.json()) as any };
}

async function makeServer(name: string, members: Person[], opts: { visibility?: string; roles?: Record<number, string[]>; banned?: number[] } = {}) {
  const _id = new mongoose.Types.ObjectId();
  const rolesFor = (i: number) => opts.roles?.[i] ?? (i === 0 ? ["owner"] : ["member"]);
  await DiscordServer.create({
    _id,
    owner: members[0].id,
    name,
    visibility: opts.visibility ?? "public",
    members: members.map((m, i) => ({ user: m.id, roles: rolesFor(i) })),
  });
  await ServerMember.insertMany(
    members.map((m, i) => ({
      server: _id,
      user: m.id,
      roles: rolesFor(i),
      ...(opts.banned?.includes(i) ? { banned: { isBanned: true, reason: "spam (staff only)" } } : {}),
    })),
  );
  return String(_id);
}

beforeAll(async () => {
  db = await connectLiveTestDb("members");
  if (!db.connected) return;
  await Promise.all([User.init(), DiscordServer.init(), ServerMember.init(), AuditLog.init()]);
  const docs = await User.insertMany(
    Array.from({ length: BIG + 1 }, (_, i) => ({
      name: i === 42 ? "Zed (Regex) Example" : `Member ${String(i).padStart(3, "0")}`,
      email: `m${i}-${run}@members.test`,
      provider: "google",
    })),
  );
  users = await Promise.all(docs.map(async (u) => ({ id: String(u._id), token: await tokenFor(String(u._id), u.email) })));
  outsider = users.pop()!;
  // users[0] owner, users[1] admin, users[2] mod, users[3] banned, viewer users[BIG-1] joined last.
  bigServerId = await makeServer(`Big ${run}`, users, { roles: { 1: ["admin"], 2: ["mod"] }, banned: [3] });
  smallServerId = await makeServer(`Small ${run}`, users.slice(0, 5));
  privateServerId = await makeServer(`Private ${run}`, users.slice(0, 3), { visibility: "private" });
}, 60_000);

afterAll(async () => {
  await db?.drop();
});

live("group previews and unseen totals are scoped to each participant and follow read receipts", async () => {
  const group = await Group.create({
    name: "Inbox", owner: users[0].id, participants: users.slice(0, 3).map(u => u.id), isGroupDM: true,
  });
  const incoming = { groupId: group._id, sender: users[0].id };
  const msg = await Message.create({ ...incoming, content: "hello" });
  await Message.create({ ...incoming, readBy: [{ user: users[1].id, readAt: new Date() }], content: "seen" });
  await Message.create({ ...incoming, sender: users[1].id, attachments: ["image"] });
  await Message.create({ ...incoming, content: "hidden", deletedFor: [users[1].id] });
  await Message.create({ ...incoming, content: "deleted", deletedForEveryone: true });
  const row = async (person: Person) => (await get("/groups", person)).body.groups.find((g: any) => g._id === group.id);
  expect(await row(outsider)).toBeUndefined();
  expect(await row(users[1])).toMatchObject({ unreadCount: 1, lastMessage: { hasAttachments: true, sender: { _id: users[1].id, name: "Member 001" } } });
  expect(await row(users[2])).toMatchObject({ unreadCount: 4, lastMessage: { content: "hidden" } });
  const emit = vi.fn();
  const router = new Hono();
  router.post("/read", authMiddleware, async (c, next) => {
    c.set("io", { to: (room: string) => ({ emit: (event: string, data: unknown) => emit(room, event, data) }) });
    await next();
  }, markMessagesAsRead);
  const response = await router.request("/read", {
    method: "POST", headers: { Authorization: "Bearer " + users[1].token, "Content-Type": "application/json" },
    body: JSON.stringify({ messageIds: [msg.id, msg.id] }),
  });
  expect(response.status).toBe(200);
  expect(emit).toHaveBeenCalledWith(users[1].id, CHAT_ACTIVITY, { groupId: group.id });
  expect((await row(users[1])).unreadCount).toBe(0);
  expect((await row(users[2])).unreadCount).toBe(4);
});

live("a new channel message goes in full to the channel room only, and as a small chat:activity to the server", async () => {
  const channel = await Channel.create({
    name: "fanout", type: "Text", category: new mongoose.Types.ObjectId(), server: privateServerId,
  });
  const emit = vi.fn();
  const io = { to: (room: string) => ({ emit: (event: string, payload: unknown) => emit(room, event, payload) }) };
  const router = new Hono();
  router.post("/send/:channelId", authMiddleware, async (c, next) => { c.set("io", io); await next(); }, createMessage);
  const res = await router.request("/send/" + channel.id, {
    method: "POST", headers: { Authorization: "Bearer " + users[1].token, "Content-Type": "application/json" },
    body: JSON.stringify({ content: "hello fanout", serverId: privateServerId }),
  });
  expect(res.status).toBe(201);
  const messageId = String((await Message.findOne({ channel: channel.id }).lean())?._id);
  // The full message only reaches people in the channel room.
  const created = emit.mock.calls.filter(([, event]) => event === "messageCreated");
  expect(created).toHaveLength(1);
  expect(created[0][0]).toBe(channel.id);
  // The server room gets one small event: no message body, no server:new-message.
  const toServer = emit.mock.calls.filter(([room]) => room === privateServerId);
  expect(toServer).toEqual([[privateServerId, CHAT_ACTIVITY, { serverId: privateServerId, channelId: channel.id, messageId }]]);
  expect(emit.mock.calls.some(([, event]) => event === "server:new-message")).toBe(false);
});

live("channel reads reach the sender once and survive reopening without exposing readers to others", async () => {
  const channel = await Channel.create({
    name: "receipts", type: "Text", category: new mongoose.Types.ObjectId(), server: privateServerId,
  });
  const msg = await Message.create({ channel: channel.id, server: privateServerId, sender: users[0].id, content: "test" });
  const counts = "/api/v1/server/" + privateServerId + "/unread-counts";
  expect(isCacheSkippedUrl(counts)).toBe(true);
  expect((await get(counts, outsider)).status).toBe(403);
  expect((await get(counts, users[0])).body.counts[channel.id]).toBe(0);
  expect((await get(counts, users[1])).body.counts[channel.id]).toBe(1);
  const emit = vi.fn();
  const io = { to: (room: string) => ({ emit: (event: string, payload: unknown) => emit(room, event, payload) }) };
  const router = new Hono();
  router.post("/read", authMiddleware, async (c, next) => { c.set("io", io); await next(); }, markMessagesAsRead);
  const mark = (who: Person) => router.request("/read", {
    method: "POST", headers: { Authorization: "Bearer " + who.token, "Content-Type": "application/json" },
    body: JSON.stringify({ messageIds: [msg.id] }),
  });
  await mark(outsider);
  expect(emit).not.toHaveBeenCalled();
  expect((await mark(users[1])).status).toBe(200);
  await mark(users[1]);
  expect((await get(counts, users[1])).body.counts[channel.id]).toBe(0);
  expect((await get(counts, users[2])).body.counts[channel.id]).toBe(1);
  expect(emit).toHaveBeenCalledWith(users[1].id, CHAT_ACTIVITY, { serverId: privateServerId, channelId: channel.id });
  const reads = emit.mock.calls.filter(([, event]) => event === "message:read");
  expect(reads).toHaveLength(1);
  expect(reads[0][0]).toBe(users[0].id);
  expect(reads[0][2].readBy.user._id).toBe(users[1].id);
  const url = "/history/" + channel.id;
  const [sender, other] = await Promise.all([get(url, users[0]), get(url, users[2])]);
  const receipt = sender.body.messages[0].readBy[0];
  expect(receipt.user._id).toBe(users[1].id);
  expect(receipt.user.name).toBeTruthy();
  expect(receipt.user.email).toBeUndefined();
  expect(other.body.messages[0].readBy).toEqual([]);
});

live("history enforces private membership, deletion and sender projection on real MongoDB", async () => {
  const channel = await Channel.create({
    name: "history", type: "Text", category: new mongoose.Types.ObjectId(), server: privateServerId,
  });
  const url = "/history/" + channel.id;
  const base = { channel: channel._id, server: privateServerId, sender: users[0].id };
  const older = await Message.create({ ...base, content: "first", createdAt: new Date(1000) });
  const newer = await Message.create({ ...base, content: "second", deletedFor: [users[1].id] });
  expect((await get(url, outsider)).status).toBe(404);
  const [a, b] = await Promise.all([get(url + "?limit=1", users[1]), get(url + "?limit=1", users[2])]);
  expect(a.body.messages[0]._id).toBe(older.id);
  expect(b.body.messages[0]._id).toBe(newer.id);
  expect(b.body.messages[0].sender._id).toBe(users[0].id);
  expect(b.body.messages[0].sender.email).toBeUndefined();
  expect((await get(url + "?limit=1&page=2", users[1])).body.messages).toEqual([]);
  await Message.create({ ...base, content: "reply", replyTo: older._id });
  const reply = (await get(url, users[2])).body.messages.find((row: any) => row.replyTo);
  expect(reply.replyTo.sender._id).toBe(users[0].id);
});

describe("get-server member preview", () => {
  live("big server: bounded preview, true counts, viewer + staff included", async () => {
    const viewer = users[BIG - 1];
    const { status, body } = await get(`/api/v1/server/get-server/${bigServerId}`, viewer);
    expect(status).toBe(200);
    const s = body.server;
    expect(s.memberCount).toBe(BIG - 1); // one banned
    expect(s.membersTruncated).toBe(true);
    expect(s.members.length).toBeLessThanOrEqual(MEMBER_PREVIEW_LIMIT + 1);
    const ids = s.members.map((m: any) => m.user._id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(viewer.id);
    expect(ids).toEqual(expect.arrayContaining([users[0].id, users[1].id, users[2].id]));
  });

  live("small server: every member, not truncated", async () => {
    const { body } = await get(`/api/v1/server/get-server/${smallServerId}`, users[4]);
    expect(body.server.members).toHaveLength(5);
    expect(body.server.memberCount).toBe(5);
    expect(body.server.membersTruncated).toBe(false);
  });

  live("ban reasons are staff-only", async () => {
    const asMember = await get(`/api/v1/server/get-server/${bigServerId}`, users[10]);
    const banned = asMember.body.server.members.find((m: any) => m.user._id === users[3].id);
    expect(banned.banned).toEqual({ isBanned: true });
    const asAdmin = await get(`/api/v1/server/get-server/${bigServerId}`, users[1]);
    const seen = asAdmin.body.server.members.find((m: any) => m.user._id === users[3].id);
    expect(seen.banned.reason).toBe("spam (staff only)");
  });

  live("restricted card for outsiders of a private server still has the count", async () => {
    const { body } = await get(`/api/v1/server/get-server/${privateServerId}`, outsider);
    expect(body.server.restricted).toBe(true);
    expect(body.server.members).toEqual([]);
    expect(body.server.memberCount).toBe(3);
  });
});

describe("GET /server/:serverId/members", () => {
  it("is never served from the GET cache (role/ban changes show at once)", () => {
    expect(isCacheSkippedUrl("http://h/api/v1/server/abc/members?cursor=x&q=a")).toBe(true);
    expect(isCacheSkippedUrl("http://h/api/v1/server/get-server/abc")).toBe(false);
  });

  live("denies banned admins staff details and audit access", async () => {
    const id = await makeServer("Ban " + run, users.slice(0, 3), { roles: { 1: ["admin"] }, banned: [1] });
    for (const path of [id + "/members", "get-server/" + id]) {
      const { body } = await get("/api/v1/server/" + path, users[1]);
      const rows = (body.server ?? body).members;
      expect(rows.find((m: any) => m.user._id === users[1].id).banned).toEqual({ isBanned: true });
    }
    expect((await get("/api/v1/server/audit-logs/" + id, users[1])).status).toBe(403);
  });

  live("rejects malformed cursors and empty lookups", async () => {
    for (const query of ["cursor=bad", "ids=", "ids=,"]) {
      expect((await get("/api/v1/server/" + bigServerId + "/members?" + query, users[4])).status).toBe(400);
    }
  });

  live("applies reverse blocks before pagination and search lookahead", async () => {
    await User.updateOne({ _id: users[0].id }, { $addToSet: { blockedUsers: users[4].id } });
    try {
      for (const suffix of ["", "&q=member"]) {
        const { body } = await get("/api/v1/server/" + smallServerId + "/members?limit=4" + suffix, users[4]);
        expect(body.members.map((m: any) => m.user._id)).toEqual(users.slice(1, 5).map(u => u.id));
        expect(body.nextCursor).toBeNull();
      }
    } finally {
      await User.updateOne({ _id: users[0].id }, { $pull: { blockedUsers: users[4].id } });
    }
  });

  live("pages through every member exactly once", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const qs: string = cursor ? `&cursor=${cursor}` : "";
      const { status, body } = await get(`/api/v1/server/${bigServerId}/members?limit=40${qs}`, users[10]);
      expect(status).toBe(200);
      seen.push(...body.members.map((m: any) => m.user._id));
      cursor = body.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(Math.ceil(BIG / 40));
    expect(seen).toHaveLength(BIG);
    expect(new Set(seen).size).toBe(BIG);
  });

  live("searches name case-insensitively; regex characters are literal", async () => {
    const { body } = await get(`/api/v1/server/${bigServerId}/members?q=${encodeURIComponent("zed (regex")}`, users[10]);
    expect(body.members.map((m: any) => m.user._id)).toEqual([users[42].id]);
    const none = await get(`/api/v1/server/${bigServerId}/members?q=${encodeURIComponent(".*")}`, users[10]);
    expect(none.body.members).toEqual([]);
    const many = await get(`/api/v1/server/${bigServerId}/members?q=member 1&limit=5`, users[10]);
    expect(many.body.members).toHaveLength(5);
    expect(many.body.nextCursor).not.toBeNull();
  });

  live("looks up specific members by user id", async () => {
    const ids = [users[7].id, users[99].id, outsider.id];
    const { body } = await get(`/api/v1/server/${bigServerId}/members?ids=${ids.join(",")}`, users[10]);
    expect(body.members.map((m: any) => m.user._id).sort()).toEqual([users[7].id, users[99].id].sort());
    expect(body.nextCursor).toBeNull();
  });

  live("private server: outsiders get 403, members get the list", async () => {
    expect((await get(`/api/v1/server/${privateServerId}/members`, outsider)).status).toBe(403);
    const { status, body } = await get(`/api/v1/server/${privateServerId}/members`, users[2]);
    expect(status).toBe(200);
    expect(body.members).toHaveLength(3);
  });

  live("hides users the viewer blocked", async () => {
    const viewer = users[20];
    await User.updateOne({ _id: viewer.id }, { $set: { blockedUsers: [users[21].id] } });
    try {
      const { body } = await get(`/api/v1/server/${bigServerId}/members?ids=${users[21].id},${users[22].id}`, viewer);
      expect(body.members.map((m: any) => m.user._id)).toEqual([users[22].id]);
    } finally {
      await User.updateOne({ _id: viewer.id }, { $set: { blockedUsers: [] } });
    }
  });
});

describe("user-servers", () => {
  live("keeps totals on full and out-of-range pages and isolates viewers", async () => {
    const path = "/api/v1/user/user-servers";
    const viewer = users[4];
    const all = (await get(path, viewer)).body;
    expect(all.totalServers).toBe(all.servers.length);
    expect(all.totalServers).toBeGreaterThan(1);
    const first = (await get(path + "?page=1&limit=1", viewer)).body;
    expect(first.servers).toHaveLength(1);
    expect(first.totalPages).toBe(all.totalServers);
    const past = (await get(path + "?page=999&limit=1", viewer)).body;
    expect(past).toMatchObject({ servers: [], totalServers: all.totalServers, currentPage: 999 });
    expect((await get(path, outsider)).body).toMatchObject({ servers: [], totalServers: 0 });
  });


  live("no roster: only the viewer's own entry plus memberCount", async () => {
    const viewer = users[3 + 1];
    const { status, body } = await get(`/api/v1/user/user-servers`, viewer);
    expect(status).toBe(200);
    const big = body.servers.find((s: any) => s._id === bigServerId);
    const small = body.servers.find((s: any) => s._id === smallServerId);
    expect(big.memberCount).toBe(BIG - 1);
    expect(big.members).toHaveLength(1);
    expect(big.members[0].user._id).toBe(viewer.id);
    expect(small.memberCount).toBe(5);
    expect(JSON.stringify(body).length).toBeLessThan(10_000);
  });
});

describe("audit logs", () => {
  live("include display names for performedBy/targetUser", async () => {
    await AuditLog.create({
      server: smallServerId,
      action: "role_change",
      performedBy: users[0].id,
      targetUser: users[3].id,
      details: "test",
    });
    const { status, body } = await get(`/api/v1/server/audit-logs/${smallServerId}`, users[0]);
    expect(status).toBe(200);
    expect(body.users[users[0].id].name).toBe("Member 000");
    expect(body.users[users[3].id].name).toBe("Member 003");
  });
});
