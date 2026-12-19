import type { Server } from "socket.io";
import { Types } from "mongoose";
import Message from "../models/Message.ts";
import { hiddenUserIdsFor } from "./serverMembers.ts";
import { CHAT_ACTIVITY } from "../packages/shared/socketEvents.ts";

// Send only an invalidation. The authenticated list APIs apply the viewer's
// membership, hidden-message and chat-lock filters before returning previews.
export function groupActivity(io: Server | undefined, groupId: string, participants: readonly unknown[]) {
  if (!io) return;
  for (const id of new Set(participants.map(String))) {
    io.to(id).emit(CHAT_ACTIVITY, { groupId });
  }
}

// The one server-wide event per new channel message: it is sent to every
// online member, so it stays tiny. The full message goes only to the channel
// room ("messageCreated"); a client viewing the channel that never got that
// messageId refetches (join-race fallback).
export function channelActivity(io: Server | undefined, server: unknown, channel: unknown, viewer?: string, messageId?: string) {
  if (!io || !server || !channel) return;
  const serverId = String(server);
  io.to(viewer || serverId).emit(CHAT_ACTIVITY, { serverId, channelId: String(channel), ...(messageId ? { messageId } : {}) });
}

type Room = { groupId?: unknown; server?: unknown; channel?: unknown };
export function readActivity(io: Server | undefined, viewer: string, messages: Room[]) {
  const seen = new Set<string>();
  for (const m of messages) {
    const id = String(m.groupId || m.channel);
    if (seen.has(id)) continue;
    seen.add(id);
    if (m.groupId) groupActivity(io, id, [viewer]);
    else channelActivity(io, m.server, m.channel, viewer);
  }
}

function visibleTo(viewer: Types.ObjectId) {
  return { deletedFor: { $ne: viewer }, deletedForEveryone: { $ne: true }, thread: null };
}

export async function channelCounts(server: string, channels: Types.ObjectId[], viewer: Types.ObjectId) {
  const counts: Record<string, number> = Object.fromEntries(channels.map(id => [String(id), 0]));
  if (!channels.length) return counts;
  const hidden = await hiddenUserIdsFor(String(viewer));
  const rows = await Message.aggregate([
    { $match: {
      ...visibleTo(viewer), server: new Types.ObjectId(server), channel: { $in: channels },
      sender: { $nin: [viewer, ...Array.from(hidden, id => new Types.ObjectId(id))] },
      "readBy.user": { $ne: viewer }, systemInfo: null,
    } },
    { $group: { _id: "$channel", count: { $sum: 1 } } },
  ]);
  for (const row of rows) counts[String(row._id)] = row.count;
  return counts;
}

export async function groupSummaries(ids: Types.ObjectId[], viewer: Types.ObjectId) {
  if (!ids.length) return new Map();
  // One aggregation across the already authorized groups. Keep preview and
  // count from the same snapshot, including the sender's own latest message.
  const rows = await Message.aggregate([
    { $match: { ...visibleTo(viewer), groupId: { $in: ids }, systemInfo: null } },
    { $sort: { groupId: 1, _id: -1 } },
    { $group: {
      _id: "$groupId",
      unreadCount: { $sum: { $cond: [{ $and: [
        { $ne: ["$sender", viewer] },
        { $not: [{ $in: [viewer, { $ifNull: ["$readBy.user", []] }] }] },
      ] }, 1, 0] } },
      lastMessage: { $first: {
        _id: "$_id", createdAt: "$createdAt", sender: "$sender",
        content: { $substrCP: [{ $ifNull: ["$content", ""] }, 0, 180] },
        hasAttachments: { $or: [
          { $gt: [{ $size: { $ifNull: ["$attachments", []] } }, 0] },
          { $gt: [{ $size: { $ifNull: ["$attachmentsV2", []] } }, 0] },
        ] },
      } },
    } },
  ]);
  return new Map(rows.map(row => [String(row._id), row]));
}
