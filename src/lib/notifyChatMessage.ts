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
import { LARGE_SERVER_MEMBERS, effectiveServerLevel } from "../packages/shared/notificationDefaults.ts";

type Audience =
  | { groupId: string; name: string; ids: Set<string> }
  | { serverId: string; channelId: string; name: string; ids: Set<string>; memberCount: number };

// Both lookups run once per message in a busy server, so they are cached
// briefly per process. A stale count only matters right at the size limit; a
// new "All messages" choice is applied at once on the instance that saved it
// (forgetServerNotificationChoice) and within a minute everywhere else.
const CACHE_MS = 60_000;
const memberCountCache = new Map<string, { value: number; at: number }>();
const allLevelCache = new Map<string, { value: string[]; at: number }>();

async function cached<T>(cache: Map<string, { value: T; at: number }>, key: string, load: () => Promise<T>) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = await load();
  cache.set(key, { value, at: Date.now() });
  if (cache.size > 5000) cache.delete(cache.keys().next().value!);
  return value;
}

const memberCount = (serverId: string) => cached(memberCountCache, serverId, () =>
  ServerMember.countDocuments({ server: serverId, "banned.isBanned": { $ne: true } }));

// Users who chose "All messages" for this server themselves.
const allLevelUsers = (serverId: string) => cached(allLevelCache, serverId, async () =>
  (await User.find({ [`settings.serverNotificationOverrides.${serverId}.level`]: "all" }).select("_id").lean())
    .map(user => String(user._id)));

export function forgetServerNotificationChoice(serverId: string) {
  allLevelCache.delete(serverId);
}

async function audience(
  message: Pick<IMessage, "sender" | "groupId" | "channel" | "server">,
  mentions: Set<string>,
): Promise<Audience | null> {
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
  // A big server only notifies mentions and people who chose "All messages"
  // for it, so only those members (and the sender, for the mute check) are
  // loaded instead of the whole roster.
  const count = await memberCount(serverId);
  const candidates = count > LARGE_SERVER_MEMBERS
    ? new Set([sender, ...mentions, ...(await allLevelUsers(serverId))])
    : null;
  const members = await ServerMember.find(candidates
    ? { server: serverId, user: { $in: [...candidates] } }
    : { server: serverId }).select("user banned.isBanned muted").lean();
  const ids = new Set<string>();
  if (server.owner && (!candidates || candidates.has(String(server.owner)))) ids.add(String(server.owner));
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
  return ids.has(sender) ? { serverId, channelId, name: channel.name, ids, memberCount: count } : null;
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
    const mentions = new Set(message.mentions?.map(String));
    const [target, author] = await Promise.all([
      audience(message, mentions),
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
        const level = effectiveServerLevel(override?.level, global?.level, target.memberCount);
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
