import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";

// Socket and notification side effects are captured, not sent.
vi.mock("../src/config/socket.ts", () => ({ getIoInstance: () => undefined }));
const notified: any[] = [];
vi.mock("../src/controllers/notificationController.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  notifyInBackground: (_io: unknown, data: unknown) => notified.push(data),
}));

import { Hono } from "hono";
import { sign } from "hono/jwt";
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import supportRoutes from "../src/routes/supportRoutes.ts";
import { adminRouter } from "../src/routes/adminRoutes.ts";
import User from "../src/models/User.ts";
import SupportTicket from "../src/models/SupportTicket.ts";
import AuditLog from "../src/models/AuditLog.ts";
import redis from "../src/lib/redis.ts";
import { ADMIN_EMAIL } from "../src/lib/admin.ts";
import { SUPPORT_CREATE_LIMIT } from "../src/lib/supportTicket.ts";
import { connectLiveTestDb, type LiveTestDb } from "./helpers/liveTestDb.ts";

/**
 * Help & feedback tickets end to end: the real routes, auth, admin guard,
 * controller, model and audit log against a throwaway local MongoDB
 * database, plus the real local Redis for the per-user rate limit. Skips
 * when no local mongod is reachable (set TEST_MONGO_URI).
 */

const app = new Hono().route("/api/v1/support", supportRoutes).route("/api/v1/admin", adminRouter);
const run = randomUUID().slice(0, 6);
let db: LiveTestDb;
let redisUp = false;
let seq = 0;
const usedIds: string[] = [];

const live = (name: string, fn: () => Promise<void>) =>
  it(name, async (ctx) => {
    if (!db?.connected) return ctx.skip();
    await fn();
  });

beforeAll(async () => {
  db = await connectLiveTestDb("support");
  if (!db.connected) return;
  await Promise.all([User.init(), SupportTicket.init(), AuditLog.init()]);
  redisUp = await Promise.race([
    redis.ping().then((r) => r === "PONG").catch(() => false),
    new Promise<boolean>((r) => setTimeout(() => r(false), 1500)),
  ]);
}, 30_000);

afterAll(async () => {
  // Only this run's own rate-limit keys.
  if (redisUp && usedIds.length) {
    await redis.del(...usedIds.flatMap((id) => [`rl:support:create:${id}`, `rl:support:reply:${id}`])).catch(() => 0);
  }
  await db?.drop();
});

beforeEach(() => {
  notified.length = 0;
});

interface Person {
  id: string;
  token: string;
}

async function makeUser(opts: { admin?: boolean } = {}): Promise<Person> {
  const n = ++seq;
  const email = opts.admin ? ADMIN_EMAIL : `support${n}-${run}@personal.test`;
  const u = await User.create({ name: `Person ${n}`, email, provider: "google" });
  const id = String(u._id);
  usedIds.push(id);
  const token = await sign({ id, email, exp: Math.floor(Date.now() / 1000) + 3600 }, process.env.JWT_SECRET!);
  return { id, token };
}

async function call(p: Person | null, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api/v1${path}`, {
    method,
    headers: {
      ...(p ? { Authorization: `Bearer ${p.token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const ticketBody = (over: Record<string, unknown> = {}) => ({
  category: "bug",
  subject: "Messages don't send",
  message: "When I press send nothing happens in group chats.",
  context: { platform: "web", appVersion: "web", route: "/community/me?secret=1", userAgent: "Vitest" },
  ...over,
});

describe("support tickets (user)", () => {
  live("needs a session", async () => {
    expect((await call(null, "GET", "/support/tickets")).status).toBe(401);
    expect((await call(null, "POST", "/support/tickets", ticketBody())).status).toBe(401);
  });

  live("creates a ticket with a derived priority and sanitized context", async () => {
    const u = await makeUser();
    const r = await call(u, "POST", "/support/tickets", ticketBody({ category: "safety", priority: "low", status: "resolved" }));
    expect(r.status).toBe(201);
    expect(r.body.ticket).toMatchObject({ category: "safety", priority: "high", status: "open", replies: [] });
    expect(r.body.ticket.context).toEqual({ platform: "web", appVersion: "web", route: "/community/me", userAgent: "Vitest" });
    const stored = await SupportTicket.findById(r.body.ticket._id).lean();
    expect(String(stored?.user)).toBe(u.id);
  });

  live("validates input", async () => {
    const u = await makeUser();
    expect((await call(u, "POST", "/support/tickets", ticketBody({ category: "nope" }))).status).toBe(400);
    expect((await call(u, "POST", "/support/tickets", ticketBody({ subject: "" }))).status).toBe(400);
    expect((await call(u, "POST", "/support/tickets", ticketBody({ message: "x".repeat(4001) }))).status).toBe(400);
    expect(
      (await call(u, "POST", "/support/tickets", ticketBody({ attachments: ["https://evil.example/a.png"] }))).status,
    ).toBe(400);
    expect(await SupportTicket.countDocuments({ user: u.id })).toBe(0);
  });

  live("rate-limits ticket creation per user (5 per hour)", async () => {
    // Needs the local Redis (127.0.0.1:6379); the limiter fails open without it.
    expect(redisUp).toBe(true);
    const u = await makeUser();
    for (let i = 0; i < SUPPORT_CREATE_LIMIT.max; i++) {
      expect((await call(u, "POST", "/support/tickets", ticketBody({ subject: `Report ${i}` }))).status).toBe(201);
    }
    const blocked = await call(u, "POST", "/support/tickets", ticketBody({ subject: "One more" }));
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe("RATE_LIMITED");
    // Someone else is unaffected.
    const other = await makeUser();
    expect((await call(other, "POST", "/support/tickets", ticketBody())).status).toBe(201);
  });

  live("lists only my tickets, newest first, with cursor paging", async () => {
    const me = await makeUser();
    const other = await makeUser();
    for (const s of ["First one", "Second one", "Third one"]) {
      await call(me, "POST", "/support/tickets", ticketBody({ subject: s }));
    }
    await call(other, "POST", "/support/tickets", ticketBody({ subject: "Not mine" }));

    const p1 = await call(me, "GET", "/support/tickets?limit=2");
    expect(p1.status).toBe(200);
    expect(p1.body.tickets.map((t: any) => t.subject)).toEqual(["Third one", "Second one"]);
    expect(p1.body.tickets[0].message).toBeUndefined();
    expect(p1.body.nextCursor).toBeTruthy();
    const p2 = await call(me, "GET", `/support/tickets?limit=2&cursor=${encodeURIComponent(p1.body.nextCursor)}`);
    expect(p2.body.tickets.map((t: any) => t.subject)).toEqual(["First one"]);
    expect(p2.body.nextCursor).toBeNull();
    expect((await call(me, "GET", "/support/tickets?cursor=junk")).status).toBe(400);
  });

  live("someone else's ticket is a 404 for read, reply and close", async () => {
    const owner = await makeUser();
    const intruder = await makeUser();
    const t = (await call(owner, "POST", "/support/tickets", ticketBody())).body.ticket;
    expect((await call(intruder, "GET", `/support/tickets/${t._id}`)).status).toBe(404);
    expect((await call(intruder, "POST", `/support/tickets/${t._id}/reply`, { message: "hi" })).status).toBe(404);
    expect((await call(intruder, "POST", `/support/tickets/${t._id}/close`)).status).toBe(404);
    expect((await call(owner, "GET", "/support/tickets/not-an-id")).status).toBe(404);
    const after = await SupportTicket.findById(t._id).lean();
    expect(after?.status).toBe("open");
    expect(after?.replies).toHaveLength(0);
  });

  live("owner replies (even text starting with $), a resolved ticket reopens, a closed one refuses", async () => {
    const u = await makeUser();
    const t = (await call(u, "POST", "/support/tickets", ticketBody())).body.ticket;
    const r1 = await call(u, "POST", `/support/tickets/${t._id}/reply`, { message: "$replies <b>still</b> broken" });
    expect(r1.status).toBe(200);
    expect(r1.body.ticket.replies).toEqual([expect.objectContaining({ from: "user", message: "$replies still broken" })]);
    expect(r1.body.ticket.replies[0].authorId).toBeUndefined();

    await SupportTicket.updateOne({ _id: t._id }, { $set: { status: "resolved" } });
    const r2 = await call(u, "POST", `/support/tickets/${t._id}/reply`, { message: "Happened again" });
    expect(r2.body.ticket.status).toBe("open");

    const closed = await call(u, "POST", `/support/tickets/${t._id}/close`);
    expect(closed.body.ticket.status).toBe("closed");
    const refused = await call(u, "POST", `/support/tickets/${t._id}/reply`, { message: "one more thing" });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("TICKET_CLOSED");
    expect((await SupportTicket.findById(t._id).lean())?.replies).toHaveLength(2);
    expect((await call(u, "POST", `/support/tickets/${t._id}/reply`, { message: "  " })).status).toBe(400);
  });
});

describe("support tickets (admin)", () => {
  live("admin routes are 403 for non-admins", async () => {
    const u = await makeUser();
    const t = (await call(u, "POST", "/support/tickets", ticketBody())).body.ticket;
    expect((await call(u, "GET", "/admin/support/tickets")).status).toBe(403);
    expect((await call(u, "GET", `/admin/support/tickets/${t._id}`)).status).toBe(403);
    expect((await call(u, "PATCH", `/admin/support/tickets/${t._id}`, { status: "resolved" })).status).toBe(403);
    expect((await call(u, "POST", `/admin/support/tickets/${t._id}/reply`, { message: "x" })).status).toBe(403);
    expect((await SupportTicket.findById(t._id).lean())?.status).toBe("open");
    expect(notified).toHaveLength(0);
  });

  live("admin lists with filters, replies (generic notification + audit log) and updates", async () => {
    const admin = await makeUser({ admin: true });
    const u = await makeUser();
    const t = (await call(u, "POST", "/support/tickets", ticketBody({ category: "feedback", subject: "Love it" }))).body
      .ticket;
    await call(u, "POST", "/support/tickets", ticketBody({ category: "safety", subject: "Someone is harassing me" }));

    const list = await call(admin, "GET", "/admin/support/tickets?status=open&priority=low");
    expect(list.status).toBe(200);
    expect(list.body.tickets.map((x: any) => x._id)).toContain(t._id);
    expect(list.body.tickets.every((x: any) => x.priority === "low" && x.status === "open")).toBe(true);
    expect((await call(admin, "GET", "/admin/support/tickets?status=bogus")).status).toBe(400);

    const one = await call(admin, "GET", `/admin/support/tickets/${t._id}`);
    expect(one.body.ticket.user).toMatchObject({ _id: u.id });

    const reply = await call(admin, "POST", `/admin/support/tickets/${t._id}/reply`, { message: "Thanks! Noted." });
    expect(reply.status).toBe(200);
    expect(reply.body.ticket.status).toBe("in_progress");
    expect(reply.body.ticket.replies.at(-1)).toMatchObject({ from: "admin", authorId: admin.id, message: "Thanks! Noted." });

    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({
      recipient: u.id,
      type: "support_reply",
      title: "New notification",
      message: "You have a new notification. Open TheSocial to see it.",
      actionUrl: `/support?ticket=${t._id}`,
    });
    expect(JSON.stringify(notified[0])).not.toContain("Thanks! Noted.");

    // The user sees the reply, without the admin's id.
    const mine = await call(u, "GET", `/support/tickets/${t._id}`);
    expect(mine.body.ticket.replies.at(-1)).toEqual(expect.objectContaining({ from: "admin", message: "Thanks! Noted." }));
    expect(mine.body.ticket.replies.at(-1).authorId).toBeUndefined();

    const upd = await call(admin, "PATCH", `/admin/support/tickets/${t._id}`, { status: "resolved", priority: "normal" });
    expect(upd.status).toBe(200);
    expect(upd.body.ticket).toMatchObject({ status: "resolved", priority: "normal" });
    expect(notified).toHaveLength(2);
    expect(notified[1]).toMatchObject({ type: "support_reply", title: "New notification" });

    // Priority-only change: audit-logged, but no notification.
    await call(admin, "PATCH", `/admin/support/tickets/${t._id}`, { priority: "high" });
    expect(notified).toHaveLength(2);
    // No-op change: nothing logged.
    await call(admin, "PATCH", `/admin/support/tickets/${t._id}`, { priority: "high" });
    expect((await call(admin, "PATCH", `/admin/support/tickets/${t._id}`, { status: "nope" })).status).toBe(400);

    const logs = await AuditLog.find({ scope: "platform", targetType: "support_ticket", targetId: t._id })
      .sort({ createdAt: 1, _id: 1 })
      .lean();
    expect(logs.map((l) => l.action)).toEqual([
      "support_ticket_reply",
      "support_ticket_updated",
      "support_ticket_updated",
    ]);
    expect(logs.every((l) => String(l.performedBy) === admin.id && String(l.targetUser) === u.id && !l.server)).toBe(true);
    expect(logs[1].details).toContain("status in_progress -> resolved");
    expect(logs.some((l) => (l.details ?? "").includes("Thanks! Noted."))).toBe(false);

    expect((await call(admin, "GET", `/admin/support/tickets/${new mongoose.Types.ObjectId()}`)).status).toBe(404);
  });

  live("server audit logs still require a server", async () => {
    const someone = await makeUser();
    await expect(AuditLog.create({ action: "x", performedBy: someone.id })).rejects.toThrow(/server/);
  });
});
