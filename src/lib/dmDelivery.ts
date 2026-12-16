import mongoose from "mongoose";
import type { Server } from "socket.io";
import Conversation from "../models/Conversation.ts";
import ConversationReadStatus from "../models/ConversationReadStatus.ts";
import Group from "../models/Group.ts";
import Message from "../models/Message.ts";

/**
 * Server-side "delivered" ticks (WhatsApp's grey double tick).
 *
 * Delivery used to be reported only by the recipient's app when it OPENED the
 * chat — together with "read" — so a sender never saw a delivered-but-unread
 * state. A message now counts as delivered as soon as the recipient's device
 * has it:
 *   - sent while their app is connected   → markDmDeliveredIfOnline / markGroupDeliveredToOnline
 *   - their app connects later            → deliverPendingOnConnect
 *   - app closed but the phone is online  → the push arrives and the app's
 *     background handler calls PUT /dm/mark-delivered (mobile pushNotifications.ts)
 * "Read" (green) still comes only from actually opening the chat.
 *
 * Read-status rows created here must NOT pick up the schema default
 * lastReadAt = now — that would mark the chat read (and turn the sender's
 * ticks green). New rows get lastReadAt = epoch instead, which reads as
 * "nothing read yet" everywhere lastReadAt is used.
 */

export const NOTHING_READ = new Date(0);

async function hasLiveSocket(io: Server, userId: string): Promise<boolean> {
  try {
    // A local member proves presence. A local miss still needs the Redis adapter.
    if (io.sockets?.adapter?.rooms?.get(userId)?.size) return true;
    // Cluster-wide (Redis adapter): the personal room every socket joins.
    return (await io.in(userId).fetchSockets()).length > 0;
  } catch {
    return false;
  }
}

/** Raise `userId`'s delivered high-water mark for a DM without touching read state. */
export async function recordDmDelivered(userId: string, conversationId: string, at: Date, messageId?: unknown) {
  await ConversationReadStatus.updateOne(
    { user: userId, conversation: conversationId },
    {
      $max: { lastDeliveredAt: at },
      ...(messageId ? { $set: { lastDeliveredMessage: messageId } } : {}),
      $setOnInsert: { lastReadAt: NOTHING_READ },
    },
    { upsert: true, setDefaultsOnInsert: false },
  );
}

/** Right after a DM is sent: delivered now if the recipient's app is connected. */
export async function markDmDeliveredIfOnline(
  io: Server,
  args: { conversationId: string; recipientId: string; senderId: string; messageId: unknown },
): Promise<void> {
  try {
    if (!(await hasLiveSocket(io, args.recipientId))) return;
    const now = new Date();
    await recordDmDelivered(args.recipientId, args.conversationId, now, args.messageId);
    io.to(args.senderId).emit("message:delivered", {
      conversationId: args.conversationId,
      deliveredAt: now.toISOString(),
    });
  } catch (err) {
    console.warn("[delivery] dm send-time delivery failed:", err);
  }
}

/** Right after a group message is sent: delivered to every member whose app is connected. */
export async function markGroupDeliveredToOnline(
  io: Server,
  args: { groupId: string; messageId: mongoose.Types.ObjectId | string; senderId: string; memberIds: string[] },
): Promise<void> {
  try {
    const others = args.memberIds.filter((id) => id !== args.senderId);
    const online = (
      await Promise.all(others.map(async (id) => ((await hasLiveSocket(io, id)) ? id : null)))
    ).filter((id): id is string => !!id);
    if (online.length === 0) return;
    await Message.updateOne(
      { _id: args.messageId },
      { $addToSet: { deliveredTo: { $each: online.map((id) => new mongoose.Types.ObjectId(id)) } } },
    );
    for (const userId of online) {
      io.to(args.senderId).emit("message:delivered", { groupId: args.groupId, messageId: args.messageId, userId });
    }
  } catch (err) {
    console.warn("[delivery] group send-time delivery failed:", err);
  }
}

// One catch-up per user per window: a flaky connection reconnects often.
const CONNECT_CATCHUP_THROTTLE_MS = 15_000;
const lastCatchup = new Map<string, number>();
const LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CHATS = 200;

/**
 * The user's app just connected: everything sent to them while they were
 * away has now reached the device. Bounded to chats active in the last 30
 * days (at most 200 of each kind).
 */
export async function deliverPendingOnConnect(io: Server, userId: string): Promise<void> {
  const now = Date.now();
  if (now - (lastCatchup.get(userId) ?? 0) < CONNECT_CATCHUP_THROTTLE_MS) return;
  lastCatchup.set(userId, now);
  if (lastCatchup.size > 50_000) lastCatchup.clear();

  try {
    const since = new Date(now - LOOKBACK_MS);
    const deliveredAt = new Date(now);
    const userObjectId = new mongoose.Types.ObjectId(userId);

    // ── 1:1 DMs: conversation-level high-water mark ──
    const convs = await Conversation.find({ participants: userObjectId, updatedAt: { $gt: since } })
      .select("participants updatedAt")
      .sort({ updatedAt: -1 })
      .limit(MAX_CHATS)
      .lean<{ _id: mongoose.Types.ObjectId; participants: mongoose.Types.ObjectId[]; updatedAt: Date }[]>();
    if (convs.length > 0) {
      const statuses = await ConversationReadStatus.find({
        user: userObjectId,
        conversation: { $in: convs.map((c) => c._id) },
      })
        .select("conversation lastDeliveredAt lastReadAt")
        .lean<{ conversation: mongoose.Types.ObjectId; lastDeliveredAt?: Date; lastReadAt?: Date }[]>();
      const byConv = new Map(statuses.map((s) => [String(s.conversation), s]));
      const pending = convs.filter((c) => {
        const s = byConv.get(String(c._id));
        const reached = Math.max(s?.lastDeliveredAt?.getTime() ?? 0, s?.lastReadAt?.getTime() ?? 0);
        return reached < new Date(c.updatedAt).getTime();
      });
      if (pending.length > 0) {
        await ConversationReadStatus.bulkWrite(
          pending.map((c) => ({
            updateOne: {
              filter: { user: userObjectId, conversation: c._id },
              update: { $max: { lastDeliveredAt: deliveredAt }, $setOnInsert: { lastReadAt: NOTHING_READ } },
              upsert: true,
              setDefaultsOnInsert: false,
            },
          })),
        );
        for (const c of pending) {
          for (const p of c.participants) {
            if (String(p) === userId) continue;
            io.to(String(p)).emit("message:delivered", {
              conversationId: String(c._id),
              deliveredAt: deliveredAt.toISOString(),
            });
          }
        }
      }
    }

    // ── Group chats: per-message deliveredTo ──
    const groups = await Group.find({ participants: userObjectId, isGroupDM: true, updatedAt: { $gt: since } })
      .select("_id")
      .sort({ updatedAt: -1 })
      .limit(MAX_CHATS)
      .lean<{ _id: mongoose.Types.ObjectId }[]>();
    if (groups.length > 0) {
      const undelivered = await Message.find({
        groupId: { $in: groups.map((g) => g._id) },
        sender: { $ne: userObjectId },
        deliveredTo: { $ne: userObjectId },
        createdAt: { $gt: since },
      })
        .select("_id sender groupId")
        .limit(2_000)
        .lean<{ _id: mongoose.Types.ObjectId; sender?: mongoose.Types.ObjectId; groupId: mongoose.Types.ObjectId }[]>();
      if (undelivered.length > 0) {
        await Message.updateMany(
          { _id: { $in: undelivered.map((m) => m._id) } },
          { $addToSet: { deliveredTo: userObjectId } },
        );
        for (const m of undelivered) {
          if (!m.sender) continue;
          io.to(String(m.sender)).emit("message:delivered", {
            groupId: String(m.groupId),
            messageId: m._id,
            userId,
          });
        }
      }
    }
  } catch (err) {
    console.warn("[delivery] connect catch-up failed:", err);
  }
}
