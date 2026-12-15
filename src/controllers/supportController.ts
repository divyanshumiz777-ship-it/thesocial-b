import type { Context } from "hono";
import type { Server } from "socket.io";
import mongoose from "mongoose";
import SupportTicket, { type ISupportTicket } from "../models/SupportTicket.ts";
import AuditLog from "../models/AuditLog.ts";
import { notifyInBackground } from "./notificationController.ts";
import { consumeRateLimit } from "../middleware/rateLimit.ts";
import { clampInt } from "../lib/safeRegex.ts";
import {
  SUPPORT_CREATE_LIMIT,
  SUPPORT_LIMITS,
  SUPPORT_REPLY_LIMIT,
  decodeCursor,
  derivePriority,
  encodeCursor,
  isSupportPriority,
  isSupportStatus,
  isSupportCategory,
  parseMessage,
  parseNewTicket,
} from "../lib/supportTicket.ts";

/**
 * "Help & feedback": users file tickets (bug, feedback, feature request,
 * account, safety, other) and talk to the team in a reply thread; platform
 * admins triage them. Routes: routes/supportRoutes.ts (/api/v1/support) and
 * routes/adminRoutes.ts (/api/v1/admin/support, behind requireAdmin).
 *
 * - A user only ever sees their own tickets: anyone else's id is a 404, the
 *   same answer as an id that doesn't exist.
 * - Every admin write goes to the audit log (CLAUDE.md §6.6), as a
 *   platform-scoped entry.
 * - The user hears about admin replies and status changes in-app; the text
 *   is generic because it doubles as push / lock-screen text (§6.7).
 * - Nothing here is ever cached (cachePolicy.ts skip list).
 */

interface AuthUser {
  id: string;
  email?: string;
}

const PAGE_DEFAULT = 20;
const PAGE_MAX = 50;
const NOT_FOUND = { error: "Ticket not found" } as const;
const CLOSED = {
  error: "This ticket is closed. Open a new one if you still need help.",
  code: "TICKET_CLOSED",
} as const;

// Lock-screen / email safe (CLAUDE.md §6.7): no names, no ticket content.
export const SUPPORT_NOTIFICATION_TITLE = "New notification";
export const SUPPORT_NOTIFICATION_MESSAGE = "You have a new notification. Open TheSocial to see it.";

type TicketLean = ISupportTicket & { _id: mongoose.Types.ObjectId };

/** What the ticket owner sees: admin identities are not exposed. */
function toUserView(t: TicketLean) {
  return {
    _id: String(t._id),
    category: t.category,
    subject: t.subject,
    message: t.message,
    status: t.status,
    priority: t.priority,
    context: t.context ?? {},
    attachments: t.attachments ?? [],
    replies: (t.replies ?? []).map((r) => ({
      _id: String(r._id),
      from: r.from,
      message: r.message,
      at: r.at,
    })),
    lastActivityAt: t.lastActivityAt,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

function toUserSummary(t: TicketLean) {
  const replies = t.replies ?? [];
  const last = replies[replies.length - 1];
  return {
    _id: String(t._id),
    category: t.category,
    subject: t.subject,
    status: t.status,
    priority: t.priority,
    replyCount: replies.length,
    lastReplyFrom: last?.from ?? null,
    lastActivityAt: t.lastActivityAt,
    createdAt: t.createdAt,
  };
}

function adminUserOf(u: unknown) {
  if (u && typeof u === "object" && "name" in (u as object)) {
    const p = u as { _id?: unknown; name?: string; username?: string };
    return { _id: String(p._id), name: p.name ?? "", username: p.username ?? null };
  }
  return u ? { _id: String(u), name: "", username: null } : null;
}

function toAdminView(t: TicketLean) {
  return {
    ...toUserView(t),
    user: adminUserOf(t.user),
    replies: (t.replies ?? []).map((r) => ({
      _id: String(r._id),
      from: r.from,
      authorId: String(r.authorId),
      message: r.message,
      at: r.at,
    })),
  };
}

/** Mongo filter for "after this cursor"; null = first page; false = malformed. */
function cursorFilter(raw: unknown): Record<string, unknown> | null | false {
  if (raw === undefined || raw === null || raw === "") return null;
  const c = decodeCursor(raw);
  if (!c) return false;
  const id = new mongoose.Types.ObjectId(c.id);
  return { $or: [{ createdAt: { $lt: c.createdAt } }, { createdAt: c.createdAt, _id: { $lt: id } }] };
}

function nextCursorOf(items: TicketLean[], limit: number): string | null {
  if (items.length <= limit) return null;
  const last = items[limit - 1];
  return encodeCursor(new Date(last.createdAt), String(last._id));
}

const validId = (id: string | undefined): id is string => !!id && /^[a-f0-9]{24}$/i.test(id);

async function readJson(c: Context): Promise<Record<string, unknown>> {
  const body = await c.req.json().catch(() => ({}));
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

function emitAdminQueue(c: Context, ticketId: string, priority: string) {
  // Live admin dashboards refresh their queue; ids only, no content.
  const io = c.get("io") as Server | undefined;
  io?.to("admin-live").emit("admin:support-ticket", { ticketId, priority });
}

// ── User ──────────────────────────────────────────────────────────────────

export const createTicket = async (c: Context) => {
  const me = c.get("user") as AuthUser;
  const parsed = parseNewTicket(await readJson(c));
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);

  // Per user, not per IP: a shared campus IP must not lock out everyone else.
  const allowed = await consumeRateLimit(
    `support:create:${me.id}`,
    SUPPORT_CREATE_LIMIT.windowMs,
    SUPPORT_CREATE_LIMIT.max,
  );
  if (!allowed) {
    return c.json(
      {
        error: "You've sent several requests in the last hour. Please wait a bit before sending another.",
        code: "RATE_LIMITED",
      },
      429,
    );
  }

  const { category, subject, message, context, attachments } = parsed.value;
  const ticket = await SupportTicket.create({
    user: me.id,
    category,
    subject,
    message,
    context,
    attachments,
    priority: derivePriority(category),
    status: "open",
    lastActivityAt: new Date(),
  });

  emitAdminQueue(c, String(ticket._id), ticket.priority);
  return c.json({ ticket: toUserView(ticket.toObject() as TicketLean) }, 201);
};

export const listMyTickets = async (c: Context) => {
  const me = c.get("user") as AuthUser;
  const limit = clampInt(c.req.query("limit"), PAGE_DEFAULT, 1, PAGE_MAX);
  const after = cursorFilter(c.req.query("cursor"));
  if (after === false) return c.json({ error: "Invalid cursor" }, 400);

  const items = (await SupportTicket.find({ user: me.id, ...(after ?? {}) })
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .select("-message -context -attachments -replies.message")
    .lean()) as unknown as TicketLean[];

  return c.json({
    tickets: items.slice(0, limit).map(toUserSummary),
    nextCursor: nextCursorOf(items, limit),
  });
};

export const getMyTicket = async (c: Context) => {
  const me = c.get("user") as AuthUser;
  const id = c.req.param("id");
  if (!validId(id)) return c.json(NOT_FOUND, 404);
  const ticket = (await SupportTicket.findOne({ _id: id, user: me.id }).lean()) as TicketLean | null;
  if (!ticket) return c.json(NOT_FOUND, 404);
  return c.json({ ticket: toUserView(ticket) });
};

export const replyToMyTicket = async (c: Context) => {
  const me = c.get("user") as AuthUser;
  const id = c.req.param("id");
  if (!validId(id)) return c.json(NOT_FOUND, 404);
  const parsed = parseMessage((await readJson(c)).message, 1);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);

  const existing = (await SupportTicket.findOne({ _id: id, user: me.id })
    .select("status replies._id")
    .lean()) as TicketLean | null;
  if (!existing) return c.json(NOT_FOUND, 404);
  if (existing.status === "closed") return c.json(CLOSED, 409);
  if ((existing.replies?.length ?? 0) >= SUPPORT_LIMITS.replies) {
    return c.json({ error: "This conversation is too long. Please open a new ticket.", code: "TOO_MANY_REPLIES" }, 409);
  }
  const allowed = await consumeRateLimit(
    `support:reply:${me.id}`,
    SUPPORT_REPLY_LIMIT.windowMs,
    SUPPORT_REPLY_LIMIT.max,
  );
  if (!allowed) return c.json({ error: "You're replying too fast. Please wait a bit.", code: "RATE_LIMITED" }, 429);

  const now = new Date();
  const reply = {
    _id: new mongoose.Types.ObjectId(),
    from: "user",
    authorId: new mongoose.Types.ObjectId(me.id),
    message: parsed.value,
    at: now,
  };
  // The status filter makes the closed check atomic with the write (a close
  // racing this reply wins), and a reply on a resolved ticket reopens it.
  const updated = (await SupportTicket.findOneAndUpdate(
    { _id: id, user: me.id, status: { $ne: "closed" } },
    [
      {
        $set: {
          // $literal: in a pipeline a message starting with "$" would
          // otherwise be read as a field path.
          replies: { $concatArrays: [{ $ifNull: ["$replies", []] }, { $literal: [reply] }] },
          lastActivityAt: now,
          updatedAt: now,
          status: { $cond: [{ $eq: ["$status", "resolved"] }, "open", "$status"] },
        },
      },
    ],
    { new: true },
  ).lean()) as TicketLean | null;
  if (!updated) return c.json(CLOSED, 409);

  emitAdminQueue(c, id, updated.priority);
  return c.json({ ticket: toUserView(updated) });
};

export const closeMyTicket = async (c: Context) => {
  const me = c.get("user") as AuthUser;
  const id = c.req.param("id");
  if (!validId(id)) return c.json(NOT_FOUND, 404);
  const updated = (await SupportTicket.findOneAndUpdate(
    { _id: id, user: me.id },
    { $set: { status: "closed", lastActivityAt: new Date() } },
    { new: true },
  ).lean()) as TicketLean | null;
  if (!updated) return c.json(NOT_FOUND, 404);
  return c.json({ ticket: toUserView(updated) });
};

// ── Admin ─────────────────────────────────────────────────────────────────

export const adminListTickets = async (c: Context) => {
  const status = c.req.query("status");
  const priority = c.req.query("priority");
  const category = c.req.query("category");
  if (category && !isSupportCategory(category)) return c.json({ error: "Invalid category" }, 400);
  if (status && !isSupportStatus(status)) return c.json({ error: "Invalid status" }, 400);
  if (priority && !isSupportPriority(priority)) return c.json({ error: "Invalid priority" }, 400);
  const limit = clampInt(c.req.query("limit"), PAGE_DEFAULT, 1, PAGE_MAX);
  const after = cursorFilter(c.req.query("cursor"));
  if (after === false) return c.json({ error: "Invalid cursor" }, 400);

  const filter: Record<string, unknown> = { ...(after ?? {}) };
  if (status) filter.status = status;
  if (priority) filter.priority = priority;
  if (category) filter.category = category;

  const [items, counts] = await Promise.all([
    SupportTicket.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .select("-context -attachments -replies.message")
      .populate("user", "name username")
      .lean() as unknown as Promise<TicketLean[]>,
    SupportTicket.aggregate<{ _id: string; n: number }>([
      { $match: { status: { $in: ["open", "in_progress"] } } },
      { $group: { _id: "$status", n: { $sum: 1 } } },
    ]),
  ]);

  return c.json({
    tickets: items.slice(0, limit).map((t) => {
      const replies = t.replies ?? [];
      return {
        _id: String(t._id),
        user: adminUserOf(t.user),
        category: t.category,
        subject: t.subject,
        preview: (t.message ?? "").slice(0, 200),
        status: t.status,
        priority: t.priority,
        replyCount: replies.length,
        lastReplyFrom: replies[replies.length - 1]?.from ?? null,
        lastActivityAt: t.lastActivityAt,
        createdAt: t.createdAt,
      };
    }),
    nextCursor: nextCursorOf(items, limit),
    counts: Object.fromEntries(counts.map((r) => [r._id, r.n])),
  });
};

export const adminGetTicket = async (c: Context) => {
  const id = c.req.param("id");
  if (!validId(id)) return c.json(NOT_FOUND, 404);
  const ticket = (await SupportTicket.findById(id).populate("user", "name username").lean()) as TicketLean | null;
  if (!ticket) return c.json(NOT_FOUND, 404);
  return c.json({ ticket: toAdminView(ticket) });
};

async function writeAudit(adminId: string, action: string, ticket: TicketLean, details: string) {
  await AuditLog.create({
    scope: "platform",
    action,
    performedBy: adminId,
    targetUser: ticket.user,
    targetType: "support_ticket",
    targetId: ticket._id,
    details: details.slice(0, 500),
  });
}

/** `ticket.user` must be the unpopulated id. */
function notifyTicketOwner(c: Context, ticket: TicketLean) {
  const io = c.get("io") as Server | undefined;
  notifyInBackground(io, {
    recipient: String(ticket.user),
    type: "support_reply",
    title: SUPPORT_NOTIFICATION_TITLE,
    message: SUPPORT_NOTIFICATION_MESSAGE,
    actionUrl: `/support?ticket=${String(ticket._id)}`,
    metadata: { ticketId: String(ticket._id) },
  });
}

export const adminUpdateTicket = async (c: Context) => {
  const admin = c.get("user") as AuthUser;
  const id = c.req.param("id");
  if (!validId(id)) return c.json(NOT_FOUND, 404);
  const body = await readJson(c);
  if (body.status === undefined && body.priority === undefined) {
    return c.json({ error: "Send status and/or priority" }, 400);
  }
  if (body.status !== undefined && !isSupportStatus(body.status)) return c.json({ error: "Invalid status" }, 400);
  if (body.priority !== undefined && !isSupportPriority(body.priority)) {
    return c.json({ error: "Invalid priority" }, 400);
  }

  const before = (await SupportTicket.findById(id).select("user status priority").lean()) as TicketLean | null;
  if (!before) return c.json(NOT_FOUND, 404);

  const set: Record<string, unknown> = {};
  const changes: string[] = [];
  if (body.status !== undefined && body.status !== before.status) {
    set.status = body.status;
    set.lastActivityAt = new Date();
    changes.push(`status ${before.status} -> ${body.status}`);
  }
  if (body.priority !== undefined && body.priority !== before.priority) {
    set.priority = body.priority;
    changes.push(`priority ${before.priority} -> ${body.priority}`);
  }

  const updated = (await (changes.length
    ? SupportTicket.findByIdAndUpdate(id, { $set: set }, { new: true })
    : SupportTicket.findById(id)
  )
    .populate("user", "name username")
    .lean()) as TicketLean | null;
  if (!updated) return c.json(NOT_FOUND, 404);

  if (changes.length) {
    await writeAudit(admin.id, "support_ticket_updated", before, `Ticket ${id}: ${changes.join("; ")}`);
    // Only a status change is news to the user; priority is internal triage.
    if (set.status) notifyTicketOwner(c, before);
  }
  return c.json({ ticket: toAdminView(updated) });
};

export const adminReplyToTicket = async (c: Context) => {
  const admin = c.get("user") as AuthUser;
  const id = c.req.param("id");
  if (!validId(id)) return c.json(NOT_FOUND, 404);
  const body = await readJson(c);
  const parsed = parseMessage(body.message, 1);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  // Optional status in the same request ("reply and mark resolved").
  if (body.status !== undefined && !isSupportStatus(body.status)) return c.json({ error: "Invalid status" }, 400);

  const before = (await SupportTicket.findById(id).select("user status replies._id").lean()) as TicketLean | null;
  if (!before) return c.json(NOT_FOUND, 404);
  if ((before.replies?.length ?? 0) >= SUPPORT_LIMITS.replies) {
    return c.json({ error: "This conversation has reached its reply limit." }, 409);
  }

  const now = new Date();
  // Answering an open ticket moves it to in progress unless told otherwise.
  const nextStatus =
    (body.status as string | undefined) ?? (before.status === "open" ? "in_progress" : before.status);
  const updated = (await SupportTicket.findByIdAndUpdate(
    id,
    {
      $push: { replies: { from: "admin", authorId: admin.id, message: parsed.value, at: now } },
      $set: { lastActivityAt: now, status: nextStatus },
    },
    { new: true },
  )
    .populate("user", "name username")
    .lean()) as TicketLean | null;
  if (!updated) return c.json(NOT_FOUND, 404);

  const statusNote = nextStatus !== before.status ? `; status ${before.status} -> ${nextStatus}` : "";
  await writeAudit(admin.id, "support_ticket_reply", before, `Ticket ${id}: admin reply${statusNote}`);
  notifyTicketOwner(c, before);

  return c.json({ ticket: toAdminView(updated) });
};
