import mongoose from "mongoose";
import { getIoInstance } from "../config/socket.ts";
import { createNotification, sendGenericPush, sendNotificationViaSocket } from "../controllers/notificationController.ts";
import Channel from "../models/Channel.ts";
import DiscordServer from "../models/DiscordServer.ts";
import Group from "../models/Group.ts";
import Message, { type IMessage } from "../models/Message.ts";
import ServerMember from "../models/ServerMember.ts";
import User from "../models/User.ts";
import { LOCKED_CHAT_NOTIFICATION } from "./chatLock.ts";
import { requestSilentDelivery } from "./fcmPush.ts";
import redis from "./redis.ts";

type Audience =
  | { groupId: string; name: string; ids: Set<string> }
  | { serverId: string; channelId: string; name: string; ids: Set<string> };

async function audience(message: Pick<IMessage, "sender" | "groupId" | "channel" | "server">): Promise<Audience | null> {
  const sender = String(message.sender);
  if (message.groupId) {
    if (message.channel || message.server) return null;
    const group = await Group.findById(message.groupId).select("name participants isDisabled isGroupDM").lean();
    if (!group || group.isDisabled || group.isGroupDM === false) return null;
    const ids = new Set(group.participants.map(String));
    return ids.has(sender) ? { groupId: String(message.groupId), name: group.name, ids } : null;
  }

  if (!message.server || !message.channel) return null;
  const serverId = String(message.server);
  const channelId = String(message.channel);
  // Same parent as canReadChannel. Public browsing does not subscribe a visitor.
  const [channel, server] = await Promise.all([
    Channel.findOne({ _id: channelId, server: serverId, type: "Text" }).select("name").lean(),
    DiscordServer.findById(serverId).select("owner").lean(),
  ]);
  if (!channel || !server) return null;
  const members = await ServerMember.find({ server: serverId }).select("user banned.isBanned muted").lean();
  const ids = new Set<string>();
  if (server.owner) ids.add(String(server.owner));
  for (const member of members) {
    const id = String(member.user);
    if (member.banned?.isBanned) {
      ids.delete(id);
      continue;
    }
    // A moderation mute prevents sending. Recipient notification mutes live on User.
    const mute = member.muted;
    if (id === sender && mute?.isMuted && (!mute.expiresAt || mute.expiresAt > new Date())) return null;
    ids.add(id);
  }
  return ids.has(sender) ? { serverId, channelId, name: channel.name, ids } : null;
}

type Preferences = { level?: "all" | "mentions" | "none"; push?: boolean };
type Viewer = {
  _id: mongoose.Types.ObjectId;
  chatLock?: { groups?: mongoose.Types.ObjectId[] };
  settings?: {
    notifications?: Preferences;
    mutedServers?: mongoose.Types.ObjectId[];
    serverNotificationOverrides?: Record<string, Preferences> | Map<string, Preferences>;
  };
};

/** Invoke after a new group/channel insert, including forwards. DMs have their own path. */
export async function notifyChatMessage(messageId: string): Promise<void> {
  if (!mongoose.isObjectIdOrHexString(messageId)) return;
  try {
    const message = await Message.findById(messageId)
      .select("sender groupId channel server conversationId mentions deletedFor deletedForEveryone systemInfo callInfo content attachments attachmentsV2")
      .lean();
    if (!message || message.conversationId || message.deletedForEveryone || message.systemInfo || message.callInfo) return;
    messageId = String(message._id);
    const sender = String(message.sender);
    const [target, author] = await Promise.all([
      audience(message),
      User.findById(sender).select("name blockedUsers").lean(),
    ]);
    if (!target || !author) return;
    target.ids.delete(sender);
    for (const id of [...(message.deletedFor ?? []), ...(author.blockedUsers ?? [])]) target.ids.delete(String(id));
    if (!target.ids.size) return;

    // Only a successful new insert enters this path. Redis provides additional
    // duplicate suppression, but a cache outage must not swallow new alerts.
    const claim = await redis.set(`push:chat:${messageId}`, "1", "EX", 86400, "NX")
      .catch(() => undefined);
    if (claim === null) return;

    const mentions = new Set(message.mentions?.map(String));
    const snippet = message.content?.slice(0, 140) ||
      (message.attachmentsV2?.length || message.attachments?.length ? "📎 Sent an attachment" : "New message");
    const senderName = author.name || "Someone";
    const deliver = async ({ _id, settings, chatLock }: Viewer) => {
      const recipient = String(_id);
      const global = settings?.notifications;
      let note;
      if ("groupId" in target) {
        const { groupId } = target;
        // Like DMs, group chats are included at the mentions-only level.
        if (global?.level === "none") {
          await requestSilentDelivery(recipient, { groupId });
          return;
        }
        const locked = chatLock?.groups?.some(id => String(id) === groupId);
        const push = global?.push !== false;
        note = await createNotification({
          recipient, sender, type: "group_message",
          ...(locked ? { ...LOCKED_CHAT_NOTIFICATION, metadata: { lockedChat: true, groupId } } : {
            title: `${senderName} in ${target.name}`, message: snippet,
            metadata: { groupId, messageId },
            actionUrl: `/community/me?group=${groupId}&messageId=${messageId}`,
          }),
        }, { push });
        if (note && !push) await requestSilentDelivery(recipient, { groupId });
      } else {
        const { serverId, channelId } = target;
        if (settings?.mutedServers?.some(id => String(id) === serverId)) return;
        const overrides = settings?.serverNotificationOverrides;
        const override = overrides instanceof Map ? overrides.get(serverId) : overrides?.[serverId];
        const level = override?.level ?? global?.level ?? "all";
        const push = override?.push ?? global?.push ?? true;
        const actionUrl = `/community/${serverId}/${channelId}?messageId=${messageId}`;
        if (!mentions.has(recipient)) {
          if (level === "all" && push) await sendGenericPush(recipient, { actionUrl });
          return;
        }
        if (level !== "all" && level !== "mentions") return;
        note = await createNotification({
          recipient, sender, type: "message_mention", actionUrl,
          title: `Mentioned in #${target.name}`, message: `${senderName}: ${snippet}`,
          metadata: { serverId, channelId, messageId },
        }, { push });
      }
      if (note) sendNotificationViaSocket(getIoInstance(), recipient, note);
    };

    // Bound concurrent sends and avoid loading every member's settings at once.
    const ids = [...target.ids];
    for (let i = 0; i < ids.length; i += 32) {
      const viewers = await User.find({
        _id: { $in: ids.slice(i, i + 32) }, blockedUsers: { $ne: sender }, mutedUsers: { $ne: sender },
      }).select("settings.notifications " + ("groupId" in target
        ? "chatLock.groups" : `settings.mutedServers settings.serverNotificationOverrides.${target.serverId}`))
        .lean<Viewer[]>();
      const results = await Promise.allSettled(viewers.map(deliver));
      if (results.some(result => result.status === "rejected")) console.error("Chat notification delivery failed");
    }
  } catch {
    console.error("Chat notification fan-out failed");
  }
}
