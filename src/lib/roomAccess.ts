import mongoose from "mongoose";
import Channel from "../models/Channel.ts";
import DiscordServer from "../models/DiscordServer.ts";
import ServerMember from "../models/ServerMember.ts";
import Conversation from "../models/Conversation.ts";
import Group from "../models/Group.ts";

/**
 * Read-access checks shared by the socket room joins (server.ts) and the
 * channel message endpoints (messageController.ts).
 *
 * Both used to accept any id from any signed-in user: joining a DM's socket
 * room delivered that conversation's edits and attachments live, joining a
 * channel room delivered every new message and live voice caption, and the
 * channel history/search endpoints returned everything — the only "secret"
 * was the ObjectId, which is partly predictable.
 *
 * The channel rule is the one join-server already applied: a public server's
 * channels are readable by anyone signed in (they're browsable), anything
 * else needs ownership or a ServerMember row. Every failure denies.
 */

const isId = (id: unknown): id is string =>
  typeof id === "string" && mongoose.Types.ObjectId.isValid(id);

// Opening a channel requests history and pins together. Only share pending
// checks for the exact same viewer and channel, never cache a decision.
const channelChecks = new Map<string, Promise<boolean>>();
export async function canReadChannel(channelId: unknown, userId: string): Promise<boolean> {
  if (!isId(channelId) || !userId) return false;
  const key = channelId + ":" + userId;
  let pending = channelChecks.get(key);
  if (!pending) {
    pending = readChannelAccess(channelId, userId).finally(() => channelChecks.delete(key));
    channelChecks.set(key, pending);
  }
  return pending;
}

async function readChannelAccess(channelId: string, userId: string): Promise<boolean> {
  try {
    // Resolve the parent and its access policy in one round trip, without
    // transferring the embedded roster or querying membership for public rooms.
    const [server] = await Channel.aggregate<{ _id: mongoose.Types.ObjectId; owner?: mongoose.Types.ObjectId; visibility?: string }>([
      { $match: { _id: new mongoose.Types.ObjectId(channelId) } },
      { $project: { server: 1 } },
      { $lookup: {
        from: DiscordServer.collection.name, localField: "server", foreignField: "_id",
        pipeline: [{ $project: { owner: 1, visibility: 1 } }], as: "parent",
      } },
      { $unwind: "$parent" },
      { $replaceWith: "$parent" },
    ]);
    if (!server) return false;
    if (server.visibility === "public" || server.owner?.toString() === userId) return true;
    return !!(await ServerMember.exists({
      server: server._id, user: userId, "banned.isBanned": { $ne: true },
    }));
  } catch {
    return false;
  }
}

/**
 * Same rule at the server level: public, or owner, or a member who isn't
 * banned. A ban keeps the ServerMember row (with banned.isBanned), so a
 * plain "has a row" check let banned users keep reading — and receiving live
 * — every channel of a private server.
 */
export async function canReadServer(serverId: unknown, userId: string): Promise<boolean> {
  if (!isId(serverId) || !userId) return false;
  try {
    const [server, membership] = await Promise.all([
      DiscordServer.findById(serverId).select("owner visibility").lean(),
      ServerMember.exists({ server: serverId, user: userId, "banned.isBanned": { $ne: true } }).catch(
        () => null,
      ),
    ]);
    if (!server) return false;
    return server.visibility === "public" || server.owner?.toString() === userId || !!membership;
  } catch {
    return false;
  }
}

/** Owner or an admin — the rule channel create/update/delete already use. */
export async function canManageServer(serverId: unknown, userId: string): Promise<boolean> {
  if (!isId(serverId) || !userId) return false;
  try {
    const [server, admin] = await Promise.all([
      DiscordServer.findById(serverId).select("owner").lean(),
      ServerMember.exists({ server: serverId, user: userId, roles: "admin" }).catch(() => null),
    ]);
    if (!server) return false;
    return server.owner?.toString() === userId || !!admin;
  } catch {
    return false;
  }
}

/**
 * Pulls a user's live sockets out of a server's rooms after they're kicked,
 * removed, banned or leave. Socket rooms are only re-checked on join, so a
 * removed member otherwise kept receiving every new message (and could keep
 * relaying voice signaling) until their socket happened to reconnect. Voice
 * peers are told the user left so they drop the peer connection too.
 * Best-effort: a failure here never fails the moderation action itself.
 */
export async function evictFromServerRooms(
  io: { in(room: string): { socketsLeave(rooms: string | string[]): void }; to(room: string): { emit(ev: string, payload: unknown): boolean } } | undefined,
  serverId: string,
  userId: string,
): Promise<void> {
  if (!io || !isId(serverId) || !userId) return;
  try {
    const channels = await Channel.find({ server: serverId }).select("_id type").lean();
    const channelIds = channels.map((ch) => String(ch._id));
    io.in(String(userId)).socketsLeave([String(serverId), ...channelIds]);
    for (const ch of channels) {
      const type = (ch as { type?: string }).type;
      if (type === "Voice" || type === "Video") {
        io.to(String(ch._id)).emit("webrtc:user-left", { userId: String(userId) });
      }
    }
  } catch (err) {
    console.error("evictFromServerRooms failed:", err);
  }
}

/** Same for a group DM: removed/left members stop receiving its messages. */
export function evictFromGroupRoom(
  io: { in(room: string): { socketsLeave(rooms: string | string[]): void } } | undefined,
  groupId: string,
  userId: string,
): void {
  if (!io || !isId(groupId) || !userId) return;
  try {
    io.in(String(userId)).socketsLeave(String(groupId));
  } catch (err) {
    console.error("evictFromGroupRoom failed:", err);
  }
}

/** "dm" rooms carry either a 1:1 Conversation id or a Group id. */
export async function canJoinDmRoom(roomId: unknown, userId: string): Promise<boolean> {
  if (!isId(roomId) || !isId(userId)) return false;
  try {
    const [conversation, group] = await Promise.all([
      Conversation.exists({ _id: roomId, participants: userId }),
      Group.exists({ _id: roomId, participants: userId }),
    ]);
    return !!conversation || !!group;
  } catch {
    return false;
  }
}
