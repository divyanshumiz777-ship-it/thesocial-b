import { getPublicWebUrl } from "../lib/corsOrigins.ts";
import { Context } from "hono";
import { Server } from "socket.io";
import Message from "../models/Message.ts";
import mongoose from "mongoose";
import Channel from "../models/Channel.ts";
import ChannelReadStatus from "../models/ChannelReadStatus.ts";
import ServerMember from "../models/ServerMember.ts";
import DiscordServer from "../models/DiscordServer.ts";
import { canReadChannel } from "../lib/roomAccess.ts";
import { hiddenUserIdsFor } from "../lib/serverMembers.ts";
import { uploadOnCloudinary } from "../lib/cloudinary.ts";
import { Buffer } from "node:buffer";
import User from "../models/User.ts";
import {
  createNotification,
  sendNotificationViaSocket,
} from "./notificationController.ts";
import {
  markdownToHtml,
  markdownToPlainText,
  hasMarkdown,
} from "../lib/markdown.ts";
import { invalidateAfterMessage } from "../lib/cacheInvalidation.ts";
import { fireWebhooksForEvent } from "../lib/webhookEvents.ts";
import {
  getFileType as getSharedFileType,
  validateFile,
  getCloudinaryResourceType,
} from "../lib/fileUpload.ts";
import { forwardDeleteContent, isChatServiceEnabled } from "../lib/chatServiceClient.ts";
import { deferFailure } from "../lib/deferFailure.ts";

// Only gates "for-everyone" — see deleteMessage below. "for-me" (hiding a
// message from your own view only) never affects anyone else, so it stays
// available regardless of age.
const DELETE_FOR_EVERYONE_WINDOW_MS = 24 * 60 * 60 * 1000;

// Shared by createMessage's two idempotent-retry paths (the pre-check, and
// the duplicate-key race it can still lose to — see both call sites' own
// comments below) so the response shape is identical either way to a normal
// first-time 201. Populate chain matches createMessage's own success-path
// populate exactly (see the `populatedMessage` lookup further down).
async function findByClientMessageId(
  channelId: string,
  senderId: string,
  clientMessageId: string
) {
  return Message.findOne({ channel: channelId, sender: senderId, clientMessageId })
    .populate("sender", "name profilePic")
    .populate({
      path: "replyTo",
      populate: { path: "sender", select: "name profilePic" },
    });
}

export const searchMessages = async (c: Context) => {
  const { channelId } = c.req.param();
  const query = (c.req.query("q") || "").slice(0, 200);
  const limit = Math.min(50, Math.max(1, Number.parseInt(c.req.query("limit") || "20", 10) || 20));
  const skip = Math.max(0, Number.parseInt(c.req.query("skip") || "0", 10) || 0);
  if (!channelId || !query) {
    return c.json({ error: "Channel ID and query required" }, 400);
  }
  // Same read rule as the channel's history and its socket room — searching
  // used to work on any channel id, including private servers'.
  if (!(await canReadChannel(channelId, c.get("user")?.id))) {
    return c.json({ error: "Channel not found" }, 404);
  }
  try {
    const filter = { channel: channelId, $text: { $search: query } };
    // Independent reads, issued together.
    const [total, messages] = await Promise.all([
      Message.countDocuments(filter),
      Message.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);
    return c.json({ messages, total, limit, skip }, 200);
  } catch (error) {
    return c.json({ error: "Search failed" }, 500);
  }
};

export async function channelMentionRecipients(mentions: unknown[], serverId: string) {
  const ids = [...new Set(mentions.flatMap(id =>
    typeof id === "string" && mongoose.Types.ObjectId.isValid(id) ? [id.toLowerCase()] : []
  ))];
  if (!ids.length) return [];

  const recipients = await User.find(
    { _id: { $in: ids } },
    "settings.notifications.level settings.mutedServers"
  ).lean();
  return recipients.flatMap(({ _id, settings }) => {
    const level = settings?.notifications?.level || "all";
    if (level !== "all" && level !== "mentions") return [];
    if (settings?.mutedServers?.some(id => String(id) === serverId)) return [];
    return [String(_id)];
  });
}

export const createMessage = async (c: Context) => {
  try {
    const io: Server = c.get("io");
    if (!io) return c.json({ error: "Socket.IO instance not available" }, 500);

    const { channelId } = c.req.param();
    const user = c.get("user");
    const contentType = c.req.header("content-type") || "";
    const senderId = user.id;

    let content = "";
    let serverId = "";
    let mentions: any[] = [];
    let replyToId: string | null = null;
    let gifUrl: string | null = null;
    let stickerUrl: string | null = null;
    let clientMessageId: string | null = null;
    const attachmentFiles: File[] = [];

    if (contentType.includes("application/json")) {
      const body = await c.req.json();
      content = body.content ?? "";
      serverId = body.serverId ?? "";
      mentions = Array.isArray(body.mentions) ? body.mentions : [];
      replyToId = body.replyTo ?? null;
      gifUrl = body.gifUrl ?? null;
      stickerUrl = body.stickerUrl ?? null;
      clientMessageId = body.clientMessageId ?? null;
    } else {
      const formData = await c.req.formData();
      content = (formData.get("content") as string) ?? "";
      serverId = (formData.get("serverId") as string) ?? "";
      const mentionsString = formData.get("mentions") as string | null;
      mentions = mentionsString ? JSON.parse(mentionsString) : [];
      replyToId = (formData.get("replyTo") as string | null) ?? null;
      gifUrl = (formData.get("gifUrl") as string | null) ?? null;
      stickerUrl = (formData.get("stickerUrl") as string | null) ?? null;
      clientMessageId = (formData.get("clientMessageId") as string | null) ?? null;

      let index = 0;
      while (formData.get(`attachment${index}`)) {
        const file = formData.get(`attachment${index}`) as File;
        if (file) attachmentFiles.push(file);
        index++;
      }

      const singleAttachment = formData.get("attachment") as File | null;
      if (singleAttachment) {
        attachmentFiles.push(singleAttachment);
      }
    }

    if (
      !mongoose.Types.ObjectId.isValid(channelId) ||
      !mongoose.Types.ObjectId.isValid(senderId) ||
      !mongoose.Types.ObjectId.isValid(serverId)
    ) {
      return c.json({ error: "Invalid ID format" }, 400);
    }

    // serverId is fully client-supplied (the request body) and is what the
    // ban/mute check right below authorizes against — without this,
    // `channelId` (the route param the message actually gets created in and
    // broadcast to) is never verified to belong to that same server. An
    // attacker in good standing on their OWN server could otherwise pair
    // its serverId with ANY other server's channelId and inject a message
    // there, completely bypassing that channel's real membership/ban/mute
    // enforcement — the ban/mute check would only ever run against the
    // attacker's own unrelated server.
    //
    // This lookup, the idempotency pre-check, and the ban/mute lookup below
    // are mutually independent — each keys off the route param / body / token
    // directly, none reads another's result — so all three are issued at once
    // instead of as three serial round trips. Everything they GATE still
    // happens in the original order immediately below (channel-mismatch 404,
    // then the idempotent-retry 200, then banned/muted 403), so no request can
    // observe a different outcome than before; only the waiting changed. This
    // sits directly in front of the socket emit, so a round trip saved here is
    // a round trip off how long the RECIPIENT waits to see the message.
    //
    // The sender's own profile is fetched here too, for the same reason: it's
    // what the new message's `sender` gets populated with below, and it only
    // needs the token's id (wasted only on a rejected send). It's deferred
    // (see lib/deferFailure.ts): the old code only read it after the insert,
    // so its failure must not pre-empt the gates or the idempotent-retry 200.
    const [channelForAuth, existingForRetry, membership, readSender] = await Promise.all([
      // `name` is for the mention notifications further down.
      Channel.findById(channelId).select("server name").lean(),
      // A client retrying a send whose OWN response it never received (a
      // client-side timeout/abort on a request that had actually already
      // succeeded — see dmController.ts's createDm for the identical,
      // confirmed real-world occurrence this mirrors) would otherwise post the
      // same message twice. Returning the already-created message instead —
      // same shape, 200 instead of 201 — makes this endpoint safe to retry.
      // Still resolved before the Cloudinary upload loop below, so a retried
      // multipart send (with an attachment) skips re-uploading the file
      // entirely, not just re-creating the message — see
      // sendChannelMessageWithAttachment's own comment (serverApi.ts) for why
      // that's a strict improvement over group DM's equivalent gap, where the
      // upload happens inline during body-parsing, before any idempotency
      // check could ever run.
      clientMessageId
        ? findByClientMessageId(channelId, senderId, clientMessageId)
        : Promise.resolve(null),
      ServerMember.findOne(
        { server: serverId, user: senderId },
        "banned muted"
      ).lean(),
      deferFailure(User.findById(senderId).select("name profilePic")),
    ]);

    if (!channelForAuth || channelForAuth.server?.toString() !== serverId) {
      return c.json({ error: "Channel not found" }, 404);
    }

    if (existingForRetry) return c.json(existingForRetry, 200);

    // No ServerMember row used to mean "allowed": a kicked member (kick and
    // leave delete the row) — or anyone at all, given the ids — could keep
    // posting. Posting now needs a membership row, or ownership.
    if (!membership && !(await DiscordServer.exists({ _id: serverId, owner: senderId }))) {
      return c.json({ error: "Join this server to post here" }, 403);
    }
    if (membership?.banned?.isBanned) {
      return c.json({ error: "You are banned from this server" }, 403);
    }
    if (
      membership?.muted?.isMuted &&
      (!membership.muted.expiresAt || membership.muted.expiresAt > new Date())
    ) {
      return c.json({ error: "You are muted in this server" }, 403);
    }

    const getFileType = (
      file: File
    ): "image" | "video" | "document" | "audio" => {
      const mimeType = file.type;
      if (mimeType.startsWith("image/")) return "image";
      if (mimeType.startsWith("video/")) return "video";
      if (mimeType.startsWith("audio/")) return "audio";
      return "document";
    };

    const attachments = [];
    const attachmentsV2 = [];

    if (gifUrl) {
      attachments.push(gifUrl);
      attachmentsV2.push({
        url: gifUrl,
        type: "gif",
        mimeType: "image/gif",
      });
    }

    if (stickerUrl) {
      attachments.push(stickerUrl);
      attachmentsV2.push({
        url: stickerUrl,
        type: "sticker",
        mimeType: "image/png",
      });
    }

    // Same type/size rules as DM/group attachments (attachmentController):
    // channel sends used to push any file type of any size to Cloudinary.
    for (const attachmentFile of attachmentFiles) {
      const validation = validateFile(attachmentFile);
      if (!validation.valid) {
        return c.json({ error: validation.error ?? "Unsupported file" }, 400);
      }
    }

    // Uploaded concurrently rather than one after another; results are still
    // appended in the order the files were attached. As before, any failed
    // upload rejects and fails the send.
    const uploads = await Promise.all(
      attachmentFiles.map(async (attachmentFile) => {
        const arrayBuffer = await attachmentFile.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);

        const fileType = getFileType(attachmentFile);

        const cloudinaryResponse = await uploadOnCloudinary(buffer, {
          folder: `attachments/${fileType}s`,
          resource_type: getCloudinaryResourceType(fileType),
        });
        return { attachmentFile, fileType, cloudinaryResponse };
      })
    );

    for (const { attachmentFile, fileType, cloudinaryResponse } of uploads) {
      if (cloudinaryResponse) {
        attachments.push(cloudinaryResponse.secure_url);
        attachmentsV2.push({
          url: cloudinaryResponse.secure_url,
          type: fileType,
          fileName: attachmentFile.name,
          fileSize: attachmentFile.size,
          mimeType: attachmentFile.type,
        });
      }
    }

    // The replied-to message only needs the client-supplied id, so it is
    // read alongside the insert rather than via a populate afterwards. The
    // prefetch id comes from the same schema cast Message.create applies to
    // `replyTo` (so e.g. an `{ _id }` body value is prefetched exactly when the
    // insert stores it as a reference); a value that cast rejects isn't
    // prefetched, and Message.create rejects it exactly as before.
    let replyToRef: mongoose.Types.ObjectId | null = null;
    if (replyToId) {
      try {
        replyToRef = Message.schema.path("replyTo").cast(replyToId) ?? null;
      } catch {
        replyToRef = null;
      }
    }

    let newMessage;
    let readReplyTo;
    try {
      // The reply read is deferred so its failure can never mask the
      // insert's own E11000 (the retry-race path below) — it surfaces after
      // the insert, as the old post-insert populate's did.
      [newMessage, readReplyTo] = await Promise.all([
        Message.create({
          channel: channelId,
          server: serverId,
          sender: senderId,
          content,
          formattedContent: hasMarkdown(content)
            ? markdownToHtml(content)
            : content,
          plainText: markdownToPlainText(content),
          mentions,
          attachments,
          attachmentsV2,
          replyTo: replyToId || undefined,
          ...(clientMessageId ? { clientMessageId } : {}),
        }),
        deferFailure(
          replyToRef
            ? Message.findById(replyToRef)
                .populate("sender", "name profilePic")
                
            : Promise.resolve(undefined)
        ),
      ]);
    } catch (err) {
      // Lost a race against a concurrent identical retry (both passed the
      // pre-check above before either had inserted) — the Message model's
      // own sparse unique index on {channel, sender, clientMessageId} is
      // what actually makes this safe: whichever insert lands second fails
      // with E11000 instead of creating a duplicate. The OTHER one already
      // did everything (socket emit, webhook, mention notifications) a
      // genuine new message needs, so just return what it created.
      if (clientMessageId && (err as { code?: number })?.code === 11000) {
        const existing = await findByClientMessageId(channelId, senderId, clientMessageId);
        if (existing) return c.json(existing, 200);
      }
      throw err;
    }

    // Populated in memory with the docs fetched above, instead of re-reading
    // the message just inserted (findById → populate sender/replyTo → nested
    // replyTo.sender: up to three more round trips, all in front of the
    // socket emit). Assigning a document of the ref'd model marks the path
    // populated, so this serializes exactly as the populate did — including
    // null for a sender or replied-to message that no longer exists.
    newMessage.set("sender", readSender());
    const replyToDoc = readReplyTo();
    if (replyToDoc !== undefined) newMessage.set("replyTo", replyToDoc);
    const populatedMessage = newMessage;

    io.to(channelId).emit("messageCreated", populatedMessage);
    io.to(serverId.toString()).emit("server:new-message", {
      serverId: serverId.toString(),
      channelId: channelId.toString(),
      message: populatedMessage,
    });

    // Fire-and-forget — never awaited, must never add latency to sending a
    // message. A server admin's own configured webhook (Discord/Slack/
    // Zapier) sees this exactly like the existing manual "Test Payload".
    void fireWebhooksForEvent(serverId.toString(), "message_created", {
      channelId: channelId.toString(),
      sender: { id: senderId, name: user.name },
      content,
      messageId: newMessage._id.toString(),
    }, io);

    // Keep preference reads and notification writes off the send path.
    if (mentions.length > 0) {
      void (async () => {
        try {
          const channelName = channelForAuth.name || "channel";
          const senderName =
            (populatedMessage as any)?.sender?.name || "Someone";
          const snippet = String(content || "").slice(0, 140);

          const recipients = await channelMentionRecipients(mentions, String(serverId));
          await Promise.all(
            recipients.map(async (recipientId) => {
              const actionUrl = `${
                getPublicWebUrl()
              }/community/${serverId}/${channelId}?messageId=${String(
                (populatedMessage as any)?._id
              )}`;

              const notif = await createNotification({
                recipient: String(recipientId),
                sender: String(senderId),
                type: "message_mention",
                title: `Mentioned in #${channelName}`,
                message: `${senderName}: ${snippet}`,
                metadata: {
                  serverId,
                  channelId,
                  messageId: String((populatedMessage as any)?._id),
                },
                actionUrl,
              });

              if (notif) {
                sendNotificationViaSocket(io, String(recipientId), notif);
              }
            })
          );
        } catch {
          console.error("Failed to create mention notifications");
        }
      })();
    }

    // Both of these are bookkeeping the sender's own response never reads, and
    // the message itself already went out over the socket above — so neither
    // belongs in front of the 201.
    //
    // `senders` is a denormalized "who has ever posted here" set used by
    // unrelated reads; it being a few milliseconds late is unobservable.
    //
    // invalidateAfterMessage evicts this server's cached get-server for every
    // viewer — not needed for the message itself, but deliberately kept (see
    // its doc comment in lib/cacheInvalidation.ts). Running it after the
    // response keeps the eviction without charging every sender for it.
    // .exec() rather than relying on .catch() alone to kick the Query off — a
    // Mongoose Query is lazy, and making execution explicit here means this
    // write can never silently stop happening.
    void Channel.updateOne({ _id: channelId }, {
      $addToSet: { senders: senderId },
    })
      .exec()
      .catch((e) => console.error("Failed to update channel senders:", e));

    void invalidateAfterMessage(channelId, serverId).catch((e) =>
      console.error("Failed to invalidate message cache:", e)
    );

    return c.json(populatedMessage, 201);
  } catch (error) {
    console.error("Error creating message:", error);
    return c.json({ error: "Failed to create message" }, 500);
  }
};

async function fetchPage(channel: string, skip: number, limit: number, viewerId?: string) {
  // Page on the channel/createdAt index before joining public sender fields.
  // Aggregation does not apply Mongoose's ObjectId casts.
  const rows = await Message.aggregate<{
    deletedFor?: mongoose.Types.ObjectId[]; replyTo?: unknown; sender?: { _id: mongoose.Types.ObjectId };
  }>([
    { $match: {
      channel: new mongoose.Types.ObjectId(channel),
      ...(viewerId ? { deletedFor: { $ne: new mongoose.Types.ObjectId(viewerId) } } : {}),
    } },
    { $sort: { createdAt: -1 } },
    { $skip: skip },
    { $limit: limit },
    { $lookup: {
      from: User.collection.name, localField: "sender", foreignField: "_id",
      pipeline: [{ $project: { name: 1, profilePic: 1 } }], as: "sender",
    } },
    { $set: { sender: { $ifNull: [{ $first: "$sender" }, null] } } },
  ]);
  if (rows.some(row => row.replyTo)) {
    await Message.populate(rows, {
      path: "replyTo", options: { lean: true },
      populate: { path: "sender", select: "name profilePic" },
    });
  }
  return rows;
}

// Share only overlapping reads of the newest page. Older offsets depend
// on every prior deletion, so those always use the viewer-specific query.
const openingPages = new Map<string, Promise<Awaited<ReturnType<typeof fetchPage>>>>();
async function historyPage(channel: string, viewerId: string, skip: number, limit: number) {
  if (!viewerId || !mongoose.Types.ObjectId.isValid(viewerId)) return null;
  if (skip) return fetchPage(channel, skip, limit, viewerId);
  const key = channel + ":" + limit;
  let pending = openingPages.get(key);
  if (!pending) {
    pending = fetchPage(channel, 0, limit).finally(() => openingPages.delete(key));
    openingPages.set(key, pending);
  }
  const page = await pending;
  // Refill from Mongo so deletions never leave gaps or shift the next page.
  const normalizedId = viewerId.toLowerCase();
  if (page.some(m => m.deletedFor?.some(id => String(id).toLowerCase() === normalizedId))) {
    return fetchPage(channel, 0, limit, viewerId);
  }
  return page;
}

export const getMessagesByChannelId = async (c: Context) => {
  const { channelId } = c.req.param();
  const viewer = c.get("user");

  const page = Math.max(1, parseInt(c.req.query("page") || "1") || 1);
  const limit = Math.min(100, Math.max(1, parseInt(c.req.query("limit") || "50") || 50));
  const skip = (page - 1) * limit;
  if (!channelId) {
    return c.json({ error: "Channel ID is required" }, 400);
  }
  if (!mongoose.Types.ObjectId.isValid(channelId)) {
    return c.json({ error: "Invalid channel ID format" }, 400);
  }
  // Channel history had no access check at all: any signed-in user could
  // read any channel — private servers included — given its id.
  try {
    // Fetch the viewer's block list alongside authorization. Only start
    // reading messages once access has been granted.
    const [hiddenUserIds, messages] = await Promise.all([
      hiddenUserIdsFor(viewer?.id),
      canReadChannel(channelId, viewer?.id).then((allowed) => {
        if (!allowed) return null;
        return historyPage(channelId, viewer?.id, skip, limit);
      }),
    ]);
    if (!messages) return c.json({ error: "Channel not found" }, 404);

    const visible = hiddenUserIds.size
      ? messages.filter((m: any) => !hiddenUserIds.has(m.sender?._id?.toString()))
      : messages;

    // hasMore is derived from the raw (pre-block-filter) page size, not
    // visible.length — filtering out a blocked user's messages can shrink a
    // full page below `limit` for reasons that have nothing to do with
    // history actually running out, which would otherwise make pagination
    // stop early for anyone who happens to have blocked/been blocked by a
    // chatty member of the channel.
    return c.json({ messages: visible || [], hasMore: messages.length === limit }, 200);
  } catch (error) {
    console.error("Error fetching messages:", error);
    return c.json({ error: "Failed to fetch messages" }, 500);
  }
};

export const deleteMessage = async (c: Context) => {
  const { messageId } = c.req.param();
  const user = c.get("user");
  const userId = user?.id;
  const { deleteType } = await c.req.json().catch(() => ({}));
  const io: Server = c.get("io");
  if (!user || !userId) {
    return c.json({ error: "Authentication required" }, 401);
  }
  if (!messageId) {
    return c.json({ error: "Message ID is required" }, 400);
  }
  if (!mongoose.Types.ObjectId.isValid(messageId)) {
    return c.json({ error: "Invalid message ID format" }, 400);
  }
  try {
    const message = await Message.findById(messageId);

    if (!message) {
      return c.json({ error: "Message not found" }, 404);
    }

    // Scoped to "for-everyone" only — mirrors dmController.ts's deleteMessage
    // exactly. A "for-me" hide is a per-viewer visibility flag (deletedFor),
    // not a mutation of the shared message, so any channel member may apply
    // it to their own view regardless of who sent the message (matching the
    // mobile/web client's own canDelete assumption: "any member can hide
    // ANY message from just their own view, sender or not").
    if (deleteType === "for-everyone" && message.sender.toString() !== userId) {
      return c.json(
        { error: "You do not have permission to delete this message" },
        403
      );
    }

    const channelIdString = message.channel?.toString();
    if (!channelIdString) {
      return c.json({ error: "Invalid channel ID" }, 400);
    }

    if (
      deleteType === "for-everyone" &&
      Date.now() - message.createdAt.getTime() > DELETE_FOR_EVERYONE_WINDOW_MS
    ) {
      return c.json(
        { error: "This message is too old to delete for everyone" },
        403
      );
    }

    if (deleteType === "for-everyone") {
      message.deletedForEveryone = true;
      message.content = "[This message was deleted]";
      message.attachmentsV2 = [];
      message.attachments = [];
      await message.save();

      io.to(channelIdString).emit("messageDeleted", {
        messageId,
        type: "for-everyone",
      });

      // Only for "for-everyone" — NOT "for-me". A "for-me" hide is a
      // per-user visibility flag (deletedFor), and a pre-existing chunker
      // quirk (normalize_channel_message) already excludes a whole chunk if
      // ANY member has deletedFor set on it, backwards from the per-user ACL
      // DM/group messages get. Forwarding a delete here would make that
      // worse — an immediate global hide instead of just a stale one until
      // the next re-ingest — so only a genuine for-everyone delete tombstones.
      if (isChatServiceEnabled()) {
        void forwardDeleteContent("source", messageId, "message");
      }
    } else {
      if (!message.deletedFor) {
        message.deletedFor = [];
      }

      if (!message.deletedFor.includes(new mongoose.Types.ObjectId(userId))) {
        message.deletedFor.push(new mongoose.Types.ObjectId(userId));
      }

      await message.save();

      io.to(userId).emit("messageDeletedForMe", {
        messageId,
        type: "for-me",
      });
    }

    await invalidateAfterMessage(channelIdString, message.server?.toString());
    return c.json({ message: "Message deleted successfully" }, 200);
  } catch (error) {
    console.error("Error deleting message:", error);
    return c.json({ error: "Failed to delete message" }, 500);
  }
};

export const updateMessage = async (c: Context) => {
  try {
    const io: Server = c.get("io");
    const { messageId } = c.req.param();
    const user = c.get("user");

    if (!user || !user.id) {
      console.error("Authentication failed: User not found or missing ID");
      return c.json({ error: "Authentication required" }, 401);
    }

    const contentType = c.req.header("content-type") || "";

    let content: string;
    let senderId: string;
    let attachmentFile: File | null = null;

    if (contentType.includes("application/json")) {
      const body = await c.req.json();
      content = body.content;
      senderId = user.id;
    } else {
      const formData = await c.req.formData();
      content = formData.get("content") as string;
      senderId = user.id;
      attachmentFile = formData.get("attachment") as File | null;
    }

    if (
      !mongoose.Types.ObjectId.isValid(messageId) ||
      !mongoose.Types.ObjectId.isValid(senderId)
    ) {
      return c.json({ error: "Invalid message or user ID format" }, 400);
    }

    const originalMessage = await Message.findOne({
      _id: messageId,
      sender: senderId,
    });

    if (!originalMessage) {
      return c.json(
        { error: "Message not found or you don't have permission to edit it." },
        403
      );
    }

    let newAttachmentUrl: string | null = null;
    if (attachmentFile) {
      const arrayBuffer = await attachmentFile.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      const cloudinaryResponse = await uploadOnCloudinary(buffer, {
        folder: "attachments",
        resource_type: getCloudinaryResourceType(
          getSharedFileType(attachmentFile.type)
        ),
      });

      if (cloudinaryResponse) {
        newAttachmentUrl = cloudinaryResponse.secure_url;
      }
    }

    const updateOperation: any = {
      $set: {
        content,
        formattedContent: hasMarkdown(content)
          ? markdownToHtml(content)
          : content,
        plainText: markdownToPlainText(content),
        edited: true,
      },
    };

    if (newAttachmentUrl) {
      updateOperation.$push = { attachments: newAttachmentUrl };
    }

    const updatedMessage = await Message.findByIdAndUpdate(
      messageId,
      updateOperation,
      { new: true }
    )
      .populate("sender", "name profilePic")
      .populate({
        path: "replyTo",
        populate: { path: "sender", select: "name profilePic" },
      });

    if (!updatedMessage) {
      return c.json({ error: "Message not found" }, 404);
    }

    const channelIdString = updatedMessage.channel?.toString();
    if (channelIdString) {
      io.to(channelIdString).emit("messageUpdated", updatedMessage);
      await invalidateAfterMessage(channelIdString, updatedMessage.server?.toString());
    }

    return c.json(updatedMessage, 200);
  } catch (error) {
    console.error("Error updating message:", error);
    return c.json({ error: "Failed to update message" }, 500);
  }
};

export const toggleReaction = async (c: Context) => {
  const { messageId } = c.req.param();
  const { emoji } = await c.req.json();
  const user = c.get("user");
  const io: Server = c.get("io");

  if (!user) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  if (!mongoose.Types.ObjectId.isValid(messageId))
    return c.json({ error: "Invalid ID format" }, 400);

  try {
    const message = await Message.findById(messageId);
    if (!message) return c.json({ error: "Message not found" }, 404);
    if (!message.channel) return c.json({ error: "Message not found" }, 404);
    // This handler previously had NO authorization check at all — not even
    // the flawed kind — and separately trusted a client-supplied `channelId`
    // in the body (used only to pick the socket room to broadcast into)
    // without ever checking it matched this message's real channel. Fixed
    // by deriving the channel/server from the MESSAGE itself (never
    // client-supplied) for both the ban/mute check and the broadcast target
    // below, so a forged channelId can no longer authorize against an
    // unrelated server or redirect the reactionUpdated broadcast into an
    // arbitrary room.
    //
    // The membership read is started alongside the channel read, keyed on
    // the message's own stored `server` (validated against its channel when
    // the message was created). It's only USED if the channel's real server
    // matches; otherwise it's discarded and re-read against channel.server —
    // so authorization still derives from the channel, while the common case
    // saves a serial round trip.
    const [channel, speculativeMembership] = await Promise.all([
      Channel.findById(message.channel).select("server").lean(),
      message.server
        ? ServerMember.findOne(
            { server: message.server, user: user.id },
            "banned muted"
          ).lean()
        : Promise.resolve(null),
    ]);
    if (!channel) return c.json({ error: "Message not found" }, 404);
    const membership =
      message.server && String(message.server) === String(channel.server)
        ? speculativeMembership
        : await ServerMember.findOne(
            { server: channel.server, user: user.id },
            "banned muted"
          ).lean();
    // Same membership rule as posting (see createMessage).
    if (!membership && !(await DiscordServer.exists({ _id: channel.server, owner: user.id }))) {
      return c.json({ error: "Join this server to react here" }, 403);
    }
    if (membership?.banned?.isBanned) {
      return c.json({ error: "You are banned from this server" }, 403);
    }
    if (
      membership?.muted?.isMuted &&
      (!membership.muted.expiresAt || membership.muted.expiresAt > new Date())
    ) {
      return c.json({ error: "You are muted in this server" }, 403);
    }

    const userIdString = user.id;
    const userObjectId = new mongoose.Types.ObjectId(user.id);

    const reactionIndex = message.reactions.findIndex((r) => r.emoji === emoji);
    const hasThisReaction =
      reactionIndex > -1 &&
      message.reactions[reactionIndex].users.some(
        (u) => u.toString() === userIdString
      );

    if (hasThisReaction) {
      const userIndex = message.reactions[reactionIndex].users.findIndex(
        (u) => u.toString() === userIdString
      );
      message.reactions[reactionIndex].users.splice(userIndex, 1);

      if (message.reactions[reactionIndex].users.length === 0) {
        message.reactions.splice(reactionIndex, 1);
      }
    } else {
      for (const reaction of message.reactions) {
        const userIndex = reaction.users.findIndex(
          (u) => u.toString() === userIdString
        );
        if (userIndex > -1) {
          reaction.users.splice(userIndex, 1);
        }
      }

      message.reactions = message.reactions.filter((r) => r.users.length > 0);

      const newReactionIndex = message.reactions.findIndex(
        (r) => r.emoji === emoji
      );
      if (newReactionIndex > -1) {
        message.reactions[newReactionIndex].users.push(userObjectId);
      } else {
        message.reactions.push({ emoji, users: [userObjectId] });
      }
    }

    await message.save();

    io.to(message.channel.toString()).emit("reactionUpdated", {
      messageId: message._id,
      reactions: message.reactions,
    });

    return c.json(
      {
        message: "Reaction updated successfully",
        reactions: message.reactions,
      },
      200
    );
  } catch (error) {
    console.error("Error adding reaction:", error);
    return c.json({ error: "Failed to add reaction" }, 500);
  }
};

export const updateLastReadMessage = async (c: Context) => {
  try {
    const { channelId } = c.req.param();
    const user = c.get("user");
    const { messageId } = await c.req.json();

    if (
      !mongoose.Types.ObjectId.isValid(channelId) ||
      !mongoose.Types.ObjectId.isValid(user.id) ||
      !mongoose.Types.ObjectId.isValid(messageId)
    ) {
      return c.json({ error: "Invalid ID format" }, 400);
    }

    await ChannelReadStatus.findOneAndUpdate(
      { user: user.id, channel: channelId },
      {
        lastReadMessage: messageId,
        lastReadAt: new Date(),
      },
      { upsert: true, new: true }
    );

    return c.json({ message: "Last read message updated successfully" }, 200);
  } catch (error) {
    console.error("Error updating last read message:", error);
    return c.json({ error: "Failed to update last read message" }, 500);
  }
};

export const getLastReadMessage = async (c: Context) => {
  try {
    const { channelId } = c.req.param();
    const user = c.get("user");

    if (
      !mongoose.Types.ObjectId.isValid(channelId) ||
      !mongoose.Types.ObjectId.isValid(user.id)
    ) {
      return c.json({ error: "Invalid ID format" }, 400);
    }

    const readStatus = await ChannelReadStatus.findOne({
      user: user.id,
      channel: channelId,
    });

    if (!readStatus) {
      return c.json({ lastReadMessage: null }, 200);
    }

    return c.json(
      {
        lastReadMessage: readStatus.lastReadMessage,
        lastReadAt: readStatus.lastReadAt,
      },
      200
    );
  } catch (error) {
    console.error("Error fetching last read message:", error);
    return c.json({ error: "Failed to fetch last read message" }, 500);
  }
};
