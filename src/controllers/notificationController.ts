import { clampInt } from "../lib/safeRegex.ts";
import { Context } from "hono";
import mongoose from "mongoose";
import Notification from "../models/Notification.ts";
import User from "../models/User.ts";
import { Server } from "socket.io";
import { sendPushToUser, type PushPayload } from "../lib/webPush.ts";
import { sendFcmToUser } from "../lib/fcmPush.ts";

interface UserPayload {
  id: string;
  email: string;
}

export async function sendGenericPush(recipient: string, options: Omit<PushPayload, "title" | "body">) {
  const payload = { ...options, title: "TheSocial", body: "You have a new notification." };
  await Promise.allSettled([sendPushToUser(recipient, payload), sendFcmToUser(recipient, payload)]);
}

export const createNotification = async (data: {
  recipient: string;
  sender?: string;
  type: string;
  title: string;
  message: string;
  metadata?: any;
  actionUrl?: string;
}, { push = true } = {}) => {
  try {
    // Part 9: suppress notifications between users with a block relationship
    // (either direction). Central choke point — covers mentions, friend adds,
    // server events, etc.
    //
    // Also folds in the global per-user mute (User.mutedUsers, a separate
    // top-level field from block — see User.ts's own comment) — but mute is
    // intentionally ONE-DIRECTIONAL, unlike block: only the RECIPIENT's own
    // mutedUsers list is checked against the sender. There is deliberately no
    // reverse check here — muting someone must never suppress notifications
    // going TO them, only notifications coming FROM them.
    //
    // The same two user reads also carry the fields the returned notification
    // is populated with (sender name/profilePic, recipient name), replacing
    // the old create → findById → populate re-read: 4 sequential round
    // trips down to 2, or 1 when there's no block check to wait for (the
    // reads then run alongside the insert).
    const needsBlockCheck = !!(
      data.sender &&
      data.recipient &&
      data.sender !== data.recipient
    );
    const loadUsers = () =>
      Promise.all([
        User.findById(data.recipient)
          .select("name blockedUsers mutedUsers")
          .lean(),
        data.sender
          ? User.findById(data.sender).select("name profilePic blockedUsers").lean()
          : Promise.resolve(null),
      ]);

    let recipient: Awaited<ReturnType<typeof loadUsers>>[0];
    let sender: Awaited<ReturnType<typeof loadUsers>>[1];
    let notification;
    if (needsBlockCheck) {
      [recipient, sender] = await loadUsers();
      const recipientBlockedSender = recipient?.blockedUsers?.some(
        (u) => u?.toString() === data.sender
      );
      const senderBlockedRecipient = sender?.blockedUsers?.some(
        (u) => u?.toString() === data.recipient
      );
      const recipientMutedSender = recipient?.mutedUsers?.some(
        (u) => u?.toString() === data.sender
      );
      if (recipientBlockedSender || senderBlockedRecipient || recipientMutedSender) {
        return null;
      }
      // Keep the sender for block checks, but never populate a locked group's sender.
      notification = await Notification.create(data.type === "group_message" && data.metadata?.lockedChat
        ? { ...data, sender: undefined } : data);
    } else {
      [[recipient, sender], notification] = await Promise.all([
        loadUsers(),
        Notification.create(data),
      ]);
    }

    // Same shape the lean populate produced: the stored fields, with
    // sender/recipient replaced by the selected user fields (null when the
    // referenced user doesn't exist; an unset sender stays unset).
    const populatedNotification: Record<string, any> = notification.toObject();
    if (populatedNotification.sender != null) {
      populatedNotification.sender = sender
        ? { _id: sender._id, name: sender.name, profilePic: sender.profilePic }
        : null;
    }
    if (populatedNotification.recipient != null) {
      populatedNotification.recipient = recipient
        ? { _id: recipient._id, name: recipient.name }
        : null;
    }

    // Fire-and-forget — a push failure (or no subscriptions/VAPID unset)
    // never blocks notification creation; the in-app notification already
    // exists regardless of push delivery. Web and native (FCM) are two
    // independent, equally-optional channels — a user may have subscriptions
    // on either, both, or neither.
    if (push) void sendGenericPush(data.recipient, {
      actionUrl: data.actionUrl,
      notificationId: notification._id.toString(),
      ...(!data.metadata?.lockedChat && ["dm_message", "group_message"].includes(data.type)
        ? { quickReply: true } : {}),
      // A ring that arrives after the call is over is just confusing.
      ...(data.type === "incoming_call" ? { ttlSeconds: 60 } : {}),
      // Message pushes say which chat they're for, so a phone with the app
      // closed can still report "delivered" (lib/dmDelivery.ts).
      ...(data.type === "dm_message" && typeof data.metadata?.conversationId === "string"
        ? { deliveryAck: { conversationId: data.metadata.conversationId } }
        : data.type === "group_message" && typeof data.metadata?.groupId === "string"
          ? { deliveryAck: { groupId: data.metadata.groupId } }
          : {}),
    });

    return populatedNotification;
  } catch (error) {
    console.error("Error creating notification");
    return null;
  }
};

// Historical recaps have no chat destination. Keep them out of both the list and badges.
const inboxFilter = (recipient: string) => ({ recipient, type: { $ne: "voice_session_summary" } });

export const getNotifications = async (
  c: Context<{ Variables: { user: UserPayload; io?: Server } }>
) => {
  const user = c.get("user");
  const page = parseInt(c.req.query("page") || "1", 10);
  const limit = clampInt(c.req.query("limit"), 20, 1, 100);
  const unreadOnly = c.req.query("unreadOnly") === "true";

  try {
    const inbox = inboxFilter(user.id);
    const unread = { ...inbox, read: false };
    const query = unreadOnly ? unread : inbox;

    const skip = (page - 1) * limit;

    const notifications = await Notification.find(query)
        .populate("sender", "name profilePic")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean();
    // A short first page is the whole inbox. Avoid two more database
    // operations and give the client counts from the same snapshot.
    const [total, separateUnreadCount] = page === 1 && notifications.length < limit
      ? [notifications.length, unreadOnly ? undefined : notifications.filter(n => n.read === false).length]
      : await Promise.all([
          Notification.countDocuments(query),
          unreadOnly ? undefined : Notification.countDocuments(unread),
        ]);
    const unreadCount = separateUnreadCount ?? total;

    return c.json(
      {
        notifications,
        pagination: {
          currentPage: page,
          totalPages: Math.ceil(total / limit),
          totalNotifications: total,
          unreadCount,
        },
      },
      200
    );
  } catch (error) {
    console.error("Error fetching notifications:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const getUnreadCount = async (
  c: Context<{ Variables: { user: UserPayload; io?: Server } }>
) => {
  const user = c.get("user");

  try {
    const unreadCount = await Notification.countDocuments({
      ...inboxFilter(user.id),
      read: false,
    });

    return c.json({ unreadCount }, 200);
  } catch (error) {
    console.error("Error fetching unread count:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const markAsRead = async (
  c: Context<{ Variables: { user: UserPayload; io?: Server } }>
) => {
  const user = c.get("user");
  const { notificationId } = c.req.param();

  if (!mongoose.Types.ObjectId.isValid(notificationId)) {
    return c.json({ error: "Invalid notification ID format" }, 400);
  }

  try {
    const notification = await Notification.findOneAndUpdate(
      { _id: notificationId, recipient: user.id },
      { read: true },
      { new: true }
    ).populate("sender", "name profilePic");

    if (!notification) {
      return c.json({ error: "Notification not found" }, 404);
    }

    c.get("io")?.to(String(user.id)).emit("notification:read");
    return c.json({ notification }, 200);
  } catch (error) {
    console.error("Error marking notification as read:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const markAllAsRead = async (
  c: Context<{ Variables: { user: UserPayload; io?: Server } }>
) => {
  const user = c.get("user");

  try {
    await Notification.updateMany(
      { recipient: user.id, read: false },
      { read: true }
    );

    c.get("io")?.to(String(user.id)).emit("notification:read");
    return c.json({ message: "All notifications marked as read" }, 200);
  } catch (error) {
    console.error("Error marking all notifications as read:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const deleteNotification = async (
  c: Context<{ Variables: { user: UserPayload; io?: Server } }>
) => {
  const user = c.get("user");
  const { notificationId } = c.req.param();

  if (!mongoose.Types.ObjectId.isValid(notificationId)) {
    return c.json({ error: "Invalid notification ID format" }, 400);
  }

  try {
    const notification = await Notification.findOneAndDelete({
      _id: notificationId,
      recipient: user.id,
    });

    if (!notification) {
      return c.json({ error: "Notification not found" }, 404);
    }

    return c.json({ message: "Notification deleted successfully" }, 200);
  } catch (error) {
    console.error("Error deleting notification:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const deleteAllRead = async (
  c: Context<{ Variables: { user: UserPayload; io?: Server } }>
) => {
  const user = c.get("user");

  try {
    const result = await Notification.deleteMany({
      recipient: user.id,
      read: true,
    });

    return c.json(
      {
        message: "All read notifications deleted",
        deletedCount: result.deletedCount,
      },
      200
    );
  } catch (error) {
    console.error("Error deleting read notifications:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const sendNotificationViaSocket = (
  io: Server | undefined,
  recipientId: string,
  notification: any
) => {
  if (io) {
    io.to(recipientId).emit("notification", notification);
  }
};

/**
 * Creates a notification and pushes it to the recipient's socket room
 * WITHOUT the caller waiting on it. createNotification costs its own round
 * trips (block check, insert), and awaiting it inline before responding is a
 * recurring source of write latency — a request should only wait for its own
 * write, never for someone else's notification row. Use this whenever the
 * response doesn't include the notification. createNotification already
 * swallows its own errors (resolving null); the catch covers the socket push.
 */
export const notifyInBackground = (
  io: Server | undefined,
  data: Parameters<typeof createNotification>[0]
): void => {
  void createNotification(data)
    .then((notification) => {
      if (notification) sendNotificationViaSocket(io, data.recipient, notification);
    })
    .catch((error) => console.error("Background notification failed:", error));
};

/** Only call after the conversation membership or message access check. */
export async function syncReadNotifications(
  recipient: string, io: Server | undefined,
  target: { conversationId: string; through: Date } | { messageIds: string[] },
) {
  if ("messageIds" in target && !target.messageIds.length) return;
  try {
    const result = await Notification.updateMany({
      recipient, read: false,
      ...("conversationId" in target
        ? { type: "dm_message", "metadata.conversationId": target.conversationId, createdAt: { $lte: target.through } }
        : { type: { $in: ["dm_message", "group_message", "message_mention"] },
            "metadata.messageId": { $in: target.messageIds } }),
    }, { $set: { read: true } });
    if (result.modifiedCount) io?.to(String(recipient)).emit("notification:read");
  } catch {
    console.warn("Notification read sync unavailable");
  }
}
