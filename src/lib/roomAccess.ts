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

export async function canReadChannel(channelId: unknown, userId: string): Promise<boolean> {
  if (!isId(channelId) || !userId) return false;
  try {
    const channel = await Channel.findById(channelId).select("server").lean();
    if (!channel?.server) return false;
    const [server, membership] = await Promise.all([
      DiscordServer.findById(channel.server).select("owner visibility").lean(),
      ServerMember.exists({ server: channel.server, user: userId }).catch(() => null),
    ]);
    if (!server) return false;
    return (
      server.visibility === "public" ||
      server.owner?.toString() === userId ||
      !!membership
    );
  } catch {
    return false;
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
