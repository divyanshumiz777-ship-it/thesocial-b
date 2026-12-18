import { notifyChatMessage } from "../lib/notifyChatMessage.ts";
import { channelActivity, groupActivity } from "../lib/chatInbox.ts";
import { Context } from "hono";
import type { Server } from "socket.io";
import mongoose from "mongoose";
import Message from "../models/Message.ts";
import Conversation from "../models/Conversation.ts";
import Group from "../models/Group.ts";
import DiscordServer from "../models/DiscordServer.ts";
import ServerMember from "../models/ServerMember.ts";
import Channel from "../models/Channel.ts";
import User from "../models/User.ts";
import { isMemberDmBlocked } from "../lib/serverPrivacy.ts";
import { invalidateAfterMessage, invalidateAfterDM } from "../lib/cacheInvalidation.ts";
import CacheInvalidator from "../lib/cacheInvalidation.ts";
import { fireWebhooksForEvent } from "../lib/webhookEvents.ts";
import { emitConversationActivity } from "./dmController.ts";
import {
  checkMatchAttachmentPolicy,
  countsTowardMedia,
  isMatchChat,
  notifyMatchMediaProgress,
  type MatchConversation,
} from "../lib/crush/matchMedia.ts";

// Everything the forward-destination picker needs in one round trip: DMs,
// group DMs, and servers with their (text-only — you can't forward a
// message into a voice/video channel) channels. Assembled server-side
// rather than composed from three separately-shaped existing hooks, so the
// picker gets one complete, consistently-shaped response instead of
// stitching together partial data (e.g. DiscordServer.channels is normally
// just an array of ids, not populated with names, everywhere else it's used).
export const getForwardTargets = async (c: Context) => {
  try {
    const requester = c.get("user");
    const userId = requester.id;

    const [conversations, groups, servers] = await Promise.all([
      Conversation.find({
        participants: userId,
        hiddenFor: { $ne: userId },
        deletedFor: { $ne: userId },
      })
        .select("participants")
        .populate("participants", "name profilePic")
        .sort({ updatedAt: -1 })
        .limit(50)
        .lean(),
      Group.find({ participants: userId, isGroupDM: true })
        .select("name icon")
        .sort({ updatedAt: -1 })
        .limit(50)
        .lean(),
      DiscordServer.find({ $or: [{ owner: userId }, { "members.user": userId }] })
        .select("name imageUrl channels")
        .populate({ path: "channels", select: "name type", match: { type: "Text" } })
        .sort({ updatedAt: -1 })
        .limit(50)
        .lean(),
    ]);

    return c.json({
      conversations: conversations.map((conv: any) => {
        const other = conv.participants.find((p: any) => p._id.toString() !== userId);
        return {
          _id: conv._id,
          otherUserId: other?._id?.toString() ?? "",
          name: other?.name ?? "Unknown",
          profilePic: other?.profilePic ?? "",
        };
      }),
      groups: groups.map((g: any) => ({ _id: g._id, name: g.name, icon: g.icon ?? "" })),
      servers: servers.map((s: any) => ({
        _id: s._id,
        name: s.name,
        imageUrl: s.imageUrl ?? "",
        channels: (s.channels || [])
          .filter(Boolean)
          .map((ch: any) => ({ _id: ch._id, name: ch.name })),
      })),
    });
  } catch (error) {
    console.error("Error fetching forward targets:", error);
    return c.json({ error: "Failed to fetch forward targets" }, 500);
  }
};

// A forward fans out to several destinations at once (mirrors WhatsApp/
// Telegram's multi-select forward) — capped well above any real use to keep
// this from being a spam vector.
const MAX_TARGETS = 20;

type ForwardTarget =
  | { type: "channel"; channelId: string; serverId: string }
  | { type: "conversation"; conversationId: string }
  | { type: "group"; groupId: string };

function isValidTarget(t: any): t is ForwardTarget {
  if (!t || typeof t !== "object") return false;
  if (t.type === "channel") return mongoose.Types.ObjectId.isValid(t.channelId) && mongoose.Types.ObjectId.isValid(t.serverId);
  if (t.type === "conversation") return mongoose.Types.ObjectId.isValid(t.conversationId);
  if (t.type === "group") return mongoose.Types.ObjectId.isValid(t.groupId);
  return false;
}

// Loads the source message ONLY if the requester actually had access to it —
// a member of its server (channel messages), a participant in its
// conversation (1:1 DM), or a participant/owner of its group (group DM).
// Never trusts a bare messageId alone; forwarding must not become a way to
// read content the requester was never part of.
async function loadForwardableSource(messageId: string, requesterId: string) {
  const source = await Message.findById(messageId).populate("sender", "name");
  if (!source || !source.sender) return null;
  if (source.deletedForEveryone) return null;
  if (source.deletedFor?.some((id) => id.toString() === requesterId)) return null;

  if (source.channel && source.server) {
    const isMember = await ServerMember.exists({ server: source.server, user: requesterId });
    if (!isMember) return null;
  } else if (source.conversationId) {
    const conv = await Conversation.findById(source.conversationId).select("participants");
    if (!conv || !conv.participants.some((p: any) => p.toString() === requesterId)) return null;
  } else if (source.groupId) {
    const group = await Group.findById(source.groupId).select("participants owner");
    const inGroup =
      !!group &&
      (group.participants.some((p: any) => p.toString() === requesterId) ||
        group.owner?.toString() === requesterId);
    if (!inGroup) return null;
  } else {
    // A call-log entry or some other shape with no known destination — never
    // forwardable.
    return null;
  }

  return source;
}

export const forwardMessage = async (c: Context) => {
  try {
    const requester = c.get("user");
    const io: Server | undefined = c.get("io");
    const { messageId } = c.req.param();
    if (!mongoose.Types.ObjectId.isValid(messageId)) {
      return c.json({ error: "Invalid message ID" }, 400);
    }

    const body = await c.req.json().catch(() => ({}));
    const targets = Array.isArray(body?.targets) ? body.targets : [];
    if (targets.length === 0) {
      return c.json({ error: "At least one forward target is required" }, 400);
    }
    if (targets.length > MAX_TARGETS) {
      return c.json({ error: `Cannot forward to more than ${MAX_TARGETS} destinations at once` }, 400);
    }
    if (!targets.every(isValidTarget)) {
      return c.json({ error: "One or more targets are invalid" }, 400);
    }

    const source = await loadForwardableSource(messageId, requester.id);
    if (!source) {
      return c.json({ error: "Message not found or not accessible" }, 404);
    }

    const forwardedFrom = {
      messageId: source._id,
      senderId: (source.sender as any)._id,
      senderName: (source.sender as any).name || "Unknown",
    };

    const results = await Promise.all(
      (targets as ForwardTarget[]).map(async (target) => {
        try {
          if (target.type === "channel") {
            // Same gates as createMessage: the channel must belong to the
            // stated server (otherwise a member of server A could inject
            // into any channel of server B by pairing ids), and banned or
            // muted members can't post — their ServerMember row still exists.
            const [targetChannel, membership, ownsServer] = await Promise.all([
              mongoose.Types.ObjectId.isValid(target.channelId)
                ? Channel.findById(target.channelId).select("server").lean()
                : null,
              ServerMember.findOne({ server: target.serverId, user: requester.id }, "banned muted").lean(),
              DiscordServer.exists({ _id: target.serverId, owner: requester.id }),
            ]);
            if (!targetChannel || String(targetChannel.server) !== String(target.serverId)) {
              return { target, ok: false, error: "Channel not found" };
            }
            if (!membership && !ownsServer) return { target, ok: false, error: "Not a member of that server" };
            if (membership?.banned?.isBanned) return { target, ok: false, error: "You are banned from that server" };
            if (
              membership?.muted?.isMuted &&
              (!membership.muted.expiresAt || membership.muted.expiresAt > new Date())
            ) {
              return { target, ok: false, error: "You are muted in that server" };
            }

            const newMessage = await Message.create({
              channel: target.channelId,
              server: target.serverId,
              sender: requester.id,
              content: source.content,
              formattedContent: source.formattedContent,
              plainText: source.plainText,
              attachments: source.attachments,
              attachmentsV2: source.attachmentsV2,
              forwardedFrom,
            });
            const populated = await Message.findById(newMessage._id).populate("sender", "name profilePic");

            if (io) {
              io.to(target.channelId).emit("messageCreated", populated);
              io.to(target.serverId).emit("server:new-message", {
                serverId: target.serverId,
                channelId: target.channelId,
                message: populated,
              });
            }
            void fireWebhooksForEvent(target.serverId, "message_created", {
              channelId: target.channelId,
              // The forwarder's display name — never their email, which would
              // otherwise go to whatever third-party URL the server's admins
              // configured as a webhook.
              sender: {
                id: requester.id,
                name: ((populated?.sender as any)?.name as string | undefined) || "Unknown",
              },
              content: source.content,
              messageId: newMessage._id.toString(),
            }, io);
            channelActivity(io, target.serverId, target.channelId);
            void notifyChatMessage(String(newMessage._id)).catch(() => console.error("Channel notification failed"));
            await invalidateAfterMessage(target.channelId, target.serverId);

            return { target, ok: true, message: populated };
          }

          if (target.type === "conversation") {
            const conv = await Conversation.findById(target.conversationId);
            if (!conv || !conv.participants.some((p: any) => p.toString() === requester.id)) {
              return { target, ok: false, error: "Not a participant of that conversation" };
            }
            // Same gates as createDm — forwarding used to skip them all, so a
            // blocked user could keep landing messages in your DMs by
            // forwarding into the (kept) conversation.
            const otherId = conv.participants.map((p: any) => p.toString()).find((p: string) => p !== requester.id);
            if (otherId) {
              const [me, other, dmBlocked] = await Promise.all([
                User.findById(requester.id).select("blockedUsers friends").lean(),
                User.findById(otherId).select("blockedUsers accountStatus").lean(),
                isMemberDmBlocked(requester.id, otherId),
              ]);
              if (!other || other.accountStatus === "deleted") {
                return { target, ok: false, error: "This account no longer exists" };
              }
              const blocked =
                (other.blockedUsers ?? []).some((u: any) => u.toString() === requester.id) ||
                (me?.blockedUsers ?? []).some((u: any) => u.toString() === otherId);
              if (blocked) return { target, ok: false, error: "You can't send messages to this user" };
              if (!(me?.friends ?? []).some((f: any) => f.toString() === otherId)) {
                return { target, ok: false, error: "You can only message friends" };
              }
              if (dmBlocked) return { target, ok: false, error: "Direct messages are disabled in a community you share" };
            }

            // Matched chats: the same image lock as createDm (CLAUDE.md §6.4).
            // Forwarding used to skip it, so a friend+match could forward an
            // image into a chat whose images were still locked.
            const matchConv = conv as unknown as MatchConversation;
            const forwardedUploads = (source.attachmentsV2 ?? []) as Array<{ type?: unknown; mimeType?: unknown }>;
            const hasFiles = forwardedUploads.length > 0 || (source.attachments ?? []).length > 0;
            if (isMatchChat(matchConv) && hasFiles) {
              const denied = await checkMatchAttachmentPolicy(
                matchConv,
                forwardedUploads.length > 0 ? forwardedUploads : (source.attachments ?? []).map(() => ({})),
              );
              if (denied) return { target, ok: false, error: denied.error };
            }

            const newMessage = await Message.create({
              content: source.content,
              sender: requester.id,
              conversationId: conv._id,
              attachments: source.attachments,
              attachmentsV2: source.attachmentsV2,
              forwardedFrom,
            });
            await Conversation.findByIdAndUpdate(conv._id, { $push: { messages: newMessage._id } });
            const populated = await Message.findById(newMessage._id).populate("sender", "name profilePic about");

            if (io) {
              io.to(conv._id.toString()).emit("dm:new-message", populated);
              emitConversationActivity(io, conv.participants, {
                conversationId: conv._id.toString(),
                type: "new",
                senderId: requester.id,
                messageId: newMessage._id.toString(),
                lastMessage: populated,
              });
              if (isMatchChat(matchConv) && countsTowardMedia(source.content)) {
                notifyMatchMediaProgress(io, conv._id);
              }
            }
            await invalidateAfterDM(conv._id.toString(), requester.id);

            return { target, ok: true, message: populated };
          }

          // target.type === "group"
          const group = await Group.findById(target.groupId);
          const inGroup =
            !!group &&
            (group.participants.some((p: any) => p.toString() === requester.id) ||
              group.owner?.toString() === requester.id);
          if (!inGroup) return { target, ok: false, error: "Not a member of that group" };
          if (group.isDisabled) return { target, ok: false, error: "This group is disabled" };

          const newMessage = new Message({
            sender: requester.id,
            content: source.content,
            attachmentsV2: source.attachmentsV2,
            groupId: group._id,
            forwardedFrom,
            createdAt: new Date(),
          });
          await newMessage.save();
          await newMessage.populate("sender", "name profilePic");

          if (io) {
            io.to(group._id.toString()).emit("groupMessage", {
              groupId: group._id.toString(),
              message: newMessage.toObject(),
            });
          }
          groupActivity(io, String(group._id), group.participants);
          void notifyChatMessage(String(newMessage._id)).catch(() => console.error("Group notification failed"));
          await CacheInvalidator.invalidateGroup(group._id.toString());

          return { target, ok: true, message: newMessage.toObject() };
        } catch (err) {
          console.error("Error forwarding message to target:", target, err);
          return { target, ok: false, error: "Failed to forward to this destination" };
        }
      }),
    );

    const successCount = results.filter((r) => r.ok).length;
    return c.json({ results, successCount, totalCount: results.length }, 200);
  } catch (error) {
    console.error("Error forwarding message:", error);
    return c.json({ error: "Failed to forward message" }, 500);
  }
};
