import { requestSilentDelivery } from "../lib/fcmPush.ts";
import { getPublicWebUrl } from "../lib/corsOrigins.ts";
import { Context } from "hono";
import {
  checkMatchAttachmentPolicy,
  countsTowardMedia,
  isMatchChat,
  notifyMatchMediaProgress,
  type MatchConversation,
} from "../lib/crush/matchMedia.ts";
import mongoose from "mongoose";
import Conversation, { pairKey } from "../models/Conversation.ts";
import Message from "../models/Message.ts";
import User from "../models/User.ts";
import ConversationReadStatus from "../models/ConversationReadStatus.ts";
import { Server } from "socket.io";
import {
  invalidateAfterDM,
  invalidateAfterFollowChange,
  invalidateViewerRoute,
  VIEWER_ROUTES,
} from "../lib/cacheInvalidation.ts";
import { formatSingleConversationForUser } from "../lib/dmFormatting.ts";
import { isMemberDmBlocked } from "../lib/serverPrivacy.ts";
import { deferFailure } from "../lib/deferFailure.ts";
import { canQuote } from "../lib/replyScope.ts";
import { isAcceptableClientAttachment } from "../lib/cloudinary.ts";
import { forwardDeleteContent, isChatServiceEnabled } from "../lib/chatServiceClient.ts";
import { isValidChatTheme } from "../constants/chatThemes.ts";
import { createNotification, sendNotificationViaSocket, syncReadNotifications } from "./notificationController.ts";
import { markDmDeliveredIfOnline, recordDmDelivered, NOTHING_READ } from "../lib/dmDelivery.ts";
import { LOCKED_CHAT_NOTIFICATION } from "../lib/chatLock.ts";

/**
 * Emits a lightweight conversation-list update to each participant's personal
 * room (every socket auto-joins its own `userId` room on connect). This is what
 * keeps the DM sidebar live — ordering, last-message preview and unread badges —
 * for conversations that are NOT currently open. The existing room-scoped events
 * (`dm:new-message`, `messageUpdated`, ...) are preserved for the open chat.
 */
export const emitConversationActivity = (
  io: Server | undefined,
  participantIds: (string | mongoose.Types.ObjectId)[],
  payload: {
    conversationId: string;
    type: "new" | "edit" | "delete";
    senderId?: string;
    messageId?: string;
    lastMessage?: unknown;
  }
) => {
  if (!io) return;
  for (const pid of participantIds) {
    if (!pid) continue;
    io.to(pid.toString()).emit("conversation:activity", payload);
  }
};

// Only gates "for-everyone" — un-sending a message the other participant(s)
// can already see. "for-me" (hiding it from your own view only) never
// affects anyone else, so it stays available regardless of age.
const DELETE_FOR_EVERYONE_WINDOW_MS = 24 * 60 * 60 * 1000;

// Shared by createDm's two idempotent-retry paths (the pre-check, and the
// duplicate-key race it can still lose to — see both call sites' own
// comments) so the response shape is identical either way to a normal
// first-time 201.
async function findByClientMessageId(
  conversationId: mongoose.Types.ObjectId,
  senderId: string,
  clientMessageId: string
) {
  return Message.findOne({ conversationId, sender: senderId, clientMessageId })
    .populate({ path: "sender", select: "name profilePic about" })
    .populate({
      path: "replyTo",
      populate: { path: "sender", select: "name profilePic" },
    });
}

export const createDm = async (c: Context) => {
  const senderId = c.get("user").id;
  const { receiverId, content, attachments, gifUrl, stickerUrl, replyTo, clientMessageId } =
    await c.req.json();
  const io = c.get("io") as Server | undefined;

  const hasAttachments =
    (Array.isArray(attachments) && attachments.length > 0) ||
    !!gifUrl ||
    !!stickerUrl;

  if (!senderId || !receiverId || (!content && !hasAttachments)) {
    return c.json({ error: "Missing required fields" }, 400);
  }
  if (
    !mongoose.Types.ObjectId.isValid(senderId) ||
    !mongoose.Types.ObjectId.isValid(receiverId)
  ) {
    return c.json({ error: "Invalid ID format" }, 400);
  }

  try {
    const participants = [senderId, receiverId].sort();

    // Every one of these four reads is independent of the other three — the
    // DM-privacy check and the conversation lookup both key off the raw id
    // strings, not off the sender/receiver documents — so they all go out at
    // once. They used to be three sequential steps (this pair, then
    // isMemberDmBlocked, then Conversation.findOne), each separated only
    // because the validation checks between them read top-to-bottom. Those
    // checks still run in exactly the same order and still short-circuit the
    // same way below; ordering the CHECKS no longer means paying for three
    // serial round trips to the database. On the common path where every
    // check passes, this is the difference between 3 round trips and 1.
    //
    // The last two are what the new message gets populated with below — the
    // sender's public profile (a separate, narrow read: `sender` above is the
    // full document the checks need, which must never be what's serialized)
    // and the replied-to message, whose id is known up front. Fetching them
    // here instead of re-reading the inserted message with a populate chain
    // takes 2-3 round trips off every send. Both are wasted only on a
    // rejected send. The prefetch id comes from the same schema cast
    // Message.create applies to `replyTo`, so it reads exactly the message
    // the insert will reference; a value that cast rejects isn't prefetched,
    // and Message.create rejects it exactly as before.
    let replyToId: mongoose.Types.ObjectId | null = null;
    if (replyTo) {
      try {
        replyToId = Message.schema.path("replyTo").cast(replyTo) ?? null;
      } catch {
        replyToId = null;
      }
    }
    // Start public display reads now, but let the guarded write overlap them.
    // deferFailure keeps early denials and retries independent of these reads.
    const profile = deferFailure(User.findById(senderId).select("name profilePic about"));
    const quote = deferFailure(
      replyToId
        ? Message.findById(replyToId)
            .populate({ path: "sender", select: "name profilePic" })
        : Promise.resolve(undefined)
    );

    const [sender, receiver, dmBlocked, existingConversation] =
      await Promise.all([
        User.findById(senderId),
        User.findById(receiverId),
        isMemberDmBlocked(senderId, receiverId),
        Conversation.findOne({ participants: { $all: participants } }),
      ]);
    if (!sender) {
      return c.json({ error: "Sender not found" }, 404);
    }
    if (!receiver) {
      return c.json({ error: "Receiver not found" }, 404);
    }
    if (receiver.accountStatus === "deleted") {
      return c.json({ error: "This account no longer exists.", code: "ACCOUNT_DELETED" }, 403);
    }

    if (receiver.blockedUsers?.some((u) => u.toString() === senderId)) {
      return c.json({ error: "You cannot send messages to this user" }, 403);
    }

    if (sender.blockedUsers?.some((u) => u.toString() === receiverId)) {
      return c.json(
        { error: "You have blocked this user. Unblock them to send messages." },
        403
      );
    }

    const isFriend = sender.friends?.includes(
      mongoose.Types.ObjectId.createFromHexString(receiverId)
    );

    // Crush matches can message without being friends (CLAUDE.md §5).
    const matchConv = existingConversation as unknown as MatchConversation | null;
    const isActiveMatch = isMatchChat(matchConv) && matchConv?.matchStatus === "active";

    if (!isFriend && !isActiveMatch) {
      return c.json(
        { error: "You can only message friends. Send a friend request first." },
        403
      );
    }

    // Matched chats: uploaded files only once both users allowed images,
    // images only, and a daily cap in the first week (CLAUDE.md §6.4). GIFs
    // and stickers come from the pickers, not the user's camera roll.
    if (matchConv && isMatchChat(matchConv) && Array.isArray(attachments) && attachments.length > 0) {
      const denied = await checkMatchAttachmentPolicy(matchConv, attachments);
      if (denied) return c.json({ error: denied.error, code: denied.code }, denied.status);
    }

    if (dmBlocked) {
      return c.json(
        {
          error:
            "Direct messages are disabled between members of a community you share.",
        },
        403
      );
    }

    // Only the very first message in a brand-new conversation pays for this
    // write; every subsequent send reuses what the lookup above already found.
    let conversation = existingConversation;
    if (!conversation) {
      try {
        conversation = await Conversation.create({
          participants,
          pairKey: pairKey(senderId, receiverId),
        });
      } catch (err) {
        // A concurrent first message between these two users won the insert
        // (see the pairKey index in models/Conversation.ts) — use its
        // conversation instead of failing this send or making a second one.
        if ((err as { code?: number })?.code !== 11000) throw err;
        conversation = await Conversation.findOne({
          participants: { $all: participants },
        }).read("primary");
        if (!conversation) throw err;
      }
    }

    // A client retrying a send whose OWN response it never received (a
    // client-side timeout/abort on a request that had actually already
    // succeeded — a real, confirmed occurrence: the mobile client's fetch
    // layer can spuriously time out or abort well after the server has
    // already committed the write) would otherwise post the same message
    // twice. Returning the already-created message instead — same shape,
    // 200 instead of 201 — makes this endpoint safe to retry, which is the
    // whole reason retries were disabled client-side before this existed.
    // Skipped for a conversation this request just created: it can't have
    // any messages yet, so the lookup could only ever come back empty.
    if (clientMessageId && existingConversation) {
      const existing = await findByClientMessageId(conversation._id, senderId, clientMessageId);
      if (existing) return c.json(existing, 200);
    }

    // Build the typed attachment list. GIFs/stickers arrive as URLs (from the
    // picker); files arrive as already-uploaded metadata (from /attachments/upload).
    const attachmentsV2: Array<Record<string, unknown>> = [];
    if (gifUrl) {
      attachmentsV2.push({ url: gifUrl, type: "gif", mimeType: "image/gif" });
    }
    if (stickerUrl) {
      attachmentsV2.push({
        url: stickerUrl,
        type: "sticker",
        mimeType: "image/png",
      });
    }
    if (Array.isArray(attachments)) {
      for (const a of attachments) {
        if (isAcceptableClientAttachment(a)) attachmentsV2.push(a);
      }
    }

    const readReplyTo = await quote;
    if (replyTo && (!replyToId || !canQuote(readReplyTo(), "conversationId", conversation._id, String(senderId)))) {
      return c.json({ error: "Reply unavailable" }, 400);
    }
    let newMessage;
    try {
      newMessage = await Message.create({
        content: content ?? "",
        sender: senderId,
        conversationId: conversation._id,
        attachments: attachmentsV2.map((a) => a.url as string),
        attachmentsV2,
        replyTo: replyToId ?? undefined,
        ...(clientMessageId ? { clientMessageId } : {}),
      });
    } catch (err) {
      // Lost a race against a concurrent identical retry (both passed the
      // pre-check above before either had inserted) — the Message model's
      // own sparse unique index on {conversationId, sender, clientMessageId}
      // is what actually makes this safe: whichever insert lands second
      // fails with E11000 instead of creating a duplicate. The OTHER one
      // already did everything (socket emit, notification) that a genuine
      // new message needs, so just return what it created.
      if (clientMessageId && (err as { code?: number })?.code === 11000) {
        const existing = await findByClientMessageId(conversation._id, senderId, clientMessageId);
        if (existing) return c.json(existing, 200);
      }
      throw err;
    }

    // Keep the conversation's denormalized message list current and bump
    // updatedAt. Sending a message also un-hides / un-deletes the conversation
    // for both participants (it just became active again). We must ALSO clear
    // each participant's per-user `deletedAt` cutoff — otherwise the conversation
    // resurfaces in the list but reads still filter out all history before the
    // old cutoff, producing a "ghost" empty conversation.
    // Still completes before the emits below, so a participant's client that
    // refetches on conversation:activity sees the conversation un-hidden.
    await Conversation.updateOne(
      { _id: conversation._id },
      {
        $push: { messages: newMessage._id },
        $pull: {
          hiddenFor: { $in: [senderId, receiverId] },
          deletedFor: { $in: [senderId, receiverId] },
        },
        $unset: {
          [`deletedAt.${senderId}`]: "",
          [`deletedAt.${receiverId}`]: "",
        },
      }
    );

    // Populated in memory with the docs read up front, instead of re-reading
    // the message just inserted. Assigning a document of the ref'd model
    // marks the path populated, so this serializes exactly as the old
    // findById + populate did — including null for a replied-to message
    // that no longer exists.
    const readSenderProfile = await profile;
    newMessage.set("sender", readSenderProfile());
    const replyToDoc = readReplyTo();
    if (replyToDoc !== undefined) newMessage.set("replyTo", replyToDoc);
    const populatedMessage = newMessage;

    if (io) {
      // Open chat (participants currently in the conversation room).
      io.to(conversation._id.toString()).emit(
        "dm:new-message",
        populatedMessage
      );
      // Sidebar/list update for everyone — even with the chat closed.
      emitConversationActivity(io, participants, {
        conversationId: conversation._id.toString(),
        type: "new",
        senderId: senderId.toString(),
        messageId: newMessage._id.toString(),
        lastMessage: populatedMessage,
      });
      // Grey double tick right away when the recipient's app is connected.
      void markDmDeliveredIfOnline(io, {
        conversationId: conversation._id.toString(),
        recipientId: receiverId.toString(),
        senderId: senderId.toString(),
        messageId: newMessage._id,
      });
      // Matched chat: a 3+ word message moves the image-unlock progress.
      if (isActiveMatch && countsTowardMedia(content)) {
        notifyMatchMediaProgress(io, conversation._id);
      }
    }

    // Every OTHER notification type in this app (calls, mentions, group-add,
    // moderation) creates a Notification, which is what actually triggers a
    // browser push (see notificationController.ts's createNotification ->
    // sendPushToUser) — an ordinary DM never did, so the socket emits above
    // were the ONLY delivery path: zero notification reached a backgrounded
    // tab or a closed app, even though the whole push pipeline (VAPID,
    // service worker, subscription) was already fully working for
    // everything else. A DM is inherently addressed directly at the
    // recipient — unlike a channel message, there's no "not a mention" case
    // — so this only respects "none" (fully opted out) and this specific
    // conversation being muted, not the "mentions"-only level (which exists
    // to suppress channel noise, not 1:1 messages).
    //
    // Deliberately OUTSIDE the `if (io)` block above: app.ts's io-attaching
    // middleware swallows a "Socket.IO instance not initialized yet" error
    // into a silent `c.set("io", undefined)` during the brief startup
    // window (and unconditionally in test runs) — nesting push delivery
    // inside that same `if (io)` meant a request landing in that window
    // still saved the message and returned 201, but silently skipped the
    // recipient's notification entirely, reproducing the exact "invisible
    // from the sender's point of view" failure this was meant to fix.
    // Notification creation (and the push it triggers) has no real
    // dependency on the realtime layer being up; only the optional
    // in-app-toast socket emit does.
    //
    // Fire-and-forget, matching sendPushToUser/sendFcmToUser inside
    // createNotification just below this. createNotification does ~3
    // sequential DB round trips (block-check, Notification.create, populated
    // findById) that have no bearing on this request's response — awaiting
    // it here made every DM send wait on that whole chain for nothing.
    // createNotification already catches all of its own errors internally
    // and resolves to null on failure, so this can never produce an
    // unhandled rejection and needs no .catch() here.
    const level = receiver.settings?.notifications?.level || "all";
    const isMuted = (receiver.settings?.mutedConversations || []).some(
      (id) => id?.toString() === conversation._id.toString()
    );
    if (level !== "none" && !isMuted) {
      const senderName = sender.name || "Someone";
      const snippet = content
        ? String(content).slice(0, 140)
        : hasAttachments
          ? "📎 Sent an attachment"
          : "";
      // A chat the recipient locked: no sender, preview or link to it (the
      // notification would otherwise reveal the hidden chat).
      const locked = (receiver.chatLock?.conversations ?? []).some(
        (id) => id?.toString() === conversation._id.toString()
      );
      void createNotification({
        recipient: receiverId,
        sender: senderId,
        type: "dm_message",
        title: locked ? LOCKED_CHAT_NOTIFICATION.title : senderName,
        message: locked ? LOCKED_CHAT_NOTIFICATION.message : snippet,
        metadata: locked
          ? { lockedChat: true, conversationId: conversation._id.toString() }
          : { conversationId: conversation._id.toString(), messageId: newMessage._id.toString() },
        actionUrl: locked
          ? `${getPublicWebUrl()}/community/me`
          : `${getPublicWebUrl()}/community/me?conversation=${conversation._id.toString()}`,
      }).then((notification) => {
        if (notification && io) sendNotificationViaSocket(io, receiverId, notification);
      });
    } else {
      void requestSilentDelivery(receiverId, { conversationId: conversation._id.toString() });
    }

    // Deliberately NOT calling invalidateAfterDM here (unlike every other DM
    // mutation in this file). Verified: CacheInvalidator.invalidateConversation's
    // two named patterns (dm/get-dm/*, user/conversations*) target routes that
    // are BOTH permanently in app.ts's cache skip list (socket provides
    // liveness for both) — those two Redis SCAN+DEL round trips always match
    // zero keys. Its third pattern, cache:${senderId}:*, IS real (senderId is
    // always passed) — it wipes every cached GET response for the sender's
    // account across unrelated routes (server details, channel details, follow
    // status, ...) — but nothing about sending a DM makes any of that stale,
    // so it was pure waste too: 2 guaranteed no-op Redis round trips plus a
    // needless cache-hit-rate hit for the sender, both sitting directly in
    // front of every send's response.
    return c.json(populatedMessage ?? newMessage, 201);
  } catch (error) {
    console.error("Error creating DM:", error);
    return c.json({ error: "Failed to create DM" }, 500);
  }
};
/**
 * Finds the existing conversation with `receiverId`, restoring it (unhiding /
 * un-deleting) for the CALLING user only if they'd previously removed it —
 * mirrors unhideConversation's per-user model, so opening the chat from this
 * side never silently un-hides it for the other participant too.
 *
 * When no conversation exists yet, this deliberately does NOT create one:
 * createDm creates the row atomically with the first message, so the other
 * participant never sees an empty thread before anything is said. Callers
 * get `{ exists: false }` and fall back to lazy create-on-first-send.
 */
export const findOrRestoreDm = async (c: Context) => {
  const currentUserId = c.get("user").id;
  const { receiverId } = await c.req.json().catch(() => ({}));
  const io = c.get("io") as Server | undefined;

  if (
    !receiverId ||
    !mongoose.Types.ObjectId.isValid(receiverId) ||
    !mongoose.Types.ObjectId.isValid(currentUserId)
  ) {
    return c.json({ error: "Invalid ID format" }, 400);
  }
  if (receiverId === currentUserId) {
    return c.json({ error: "Cannot start a conversation with yourself" }, 400);
  }

  try {
    // Independent reads, issued together; the checks below still run (and
    // short-circuit) in their original order.
    const participants = [currentUserId, receiverId].sort();
    const [me, other, conversation] = await Promise.all([
      User.findById(currentUserId).select("friends blockedUsers"),
      User.findById(receiverId).select("blockedUsers"),
      Conversation.findOne({ participants: { $all: participants } }),
    ]);
    if (!me) return c.json({ error: "User not found" }, 404);
    if (!other) return c.json({ error: "Receiver not found" }, 404);

    if (other.blockedUsers?.some((u) => u.toString() === currentUserId)) {
      return c.json({ error: "You cannot message this user" }, 403);
    }
    if (me.blockedUsers?.some((u) => u.toString() === receiverId)) {
      return c.json(
        { error: "You have blocked this user. Unblock them to send messages." },
        403
      );
    }

    const isFriend = me.friends?.some((f) => f.toString() === receiverId);
    // An active crush match can open their chat without being friends
    // (same rule as createDm).
    const matchConv = conversation as unknown as MatchConversation | null;
    const isActiveMatch = isMatchChat(matchConv) && matchConv?.matchStatus === "active";
    if (!isFriend && !isActiveMatch) {
      return c.json(
        { error: "You can only message friends. Send a friend request first." },
        403
      );
    }

    if (!conversation) {
      return c.json({ exists: false }, 200);
    }

    const wasHiddenOrDeleted = !!(
      conversation.hiddenFor?.some((u) => u?.toString() === currentUserId) ||
      conversation.deletedFor?.some((u) => u?.toString() === currentUserId) ||
      conversation.deletedAt?.get(currentUserId.toString())
    );

    if (wasHiddenOrDeleted) {
      conversation.hiddenFor = (conversation.hiddenFor ?? []).filter(
        (u) => u?.toString() !== currentUserId
      );
      conversation.deletedFor = (conversation.deletedFor ?? []).filter(
        (u) => u?.toString() !== currentUserId
      );
      conversation.deletedAt?.delete(currentUserId.toString());
      await conversation.save();
    }

    const populated = await Conversation.findById(conversation._id).populate({
      path: "participants",
      select: "name profilePic settings",
      match: { _id: { $ne: currentUserId } },
    });
    if (!populated) return c.json({ error: "Conversation not found" }, 404);

    const formatted = await formatSingleConversationForUser(
      populated,
      currentUserId
    );

    if (wasHiddenOrDeleted) {
      if (io) {
        io.to(currentUserId.toString()).emit("conversation:restored", {
          conversationId: conversation._id.toString(),
        });
      }
      await invalidateAfterDM(conversation._id.toString(), currentUserId);
    }

    return c.json({ exists: true, conversation: formatted }, 200);
  } catch (error) {
    console.error("Error finding/restoring DM:", error);
    return c.json({ error: "Failed to open conversation" }, 500);
  }
};

export const getDm = async (c: Context) => {
  const { conversationId } = c.req.param();
  const user = c.get("user");

  if (!mongoose.Types.ObjectId.isValid(conversationId))
    return c.json({ error: "Invalid ID format" }, 400);

  const limitRaw = parseInt(c.req.query("limit") || "50", 10);
  const limit = Number.isFinite(limitRaw)
    ? Math.min(Math.max(limitRaw, 1), 100)
    : 50;
  const cursor = c.req.query("cursor");
  if (cursor && !mongoose.Types.ObjectId.isValid(cursor)) {
    return c.json({ error: "Invalid cursor" }, 400);
  }

  try {
    const fetchPage = (deletedAt?: Date) => {
      const messageQuery: any = {
        conversationId,
        deletedFor: { $ne: user.id },
      };
      if (deletedAt) messageQuery.createdAt = { $gt: deletedAt };
      if (cursor) messageQuery._id = { $lt: cursor };

      return Message.find(messageQuery)
        .populate({
          path: "sender",
          select: "name profilePic about",
        })
        .populate({
          path: "replyTo",
          populate: { path: "sender", select: "name profilePic" },
        })
        .sort({ _id: -1 })
        .limit(limit + 1);
    };

    // The page only depends on the conversation for the caller's per-user
    // delete cutoff, which most users never set — so the no-cutoff page is
    // fetched speculatively alongside the conversation (every chat open and
    // scroll-up used to wait on the conversation read first). It's only used
    // when no cutoff applies; otherwise it's discarded and re-queried with
    // it, and nothing is returned before the participant check.
    // On the first page, also the viewer's own read marker: the app places
    // its "New messages" divider from it. (Clients mark the chat read a beat
    // AFTER this first fetch, so this is still the pre-open position.)
    const [conversation, speculativePage, readStatus] = await Promise.all([
      Conversation.findById(conversationId).select("participants deletedAt"),
      fetchPage(),
      cursor
        ? Promise.resolve(null)
        : Promise.resolve(
            ConversationReadStatus.findOne({ user: user?.id, conversation: conversationId }).select(
              "lastReadAt",
            ),
          ).catch(() => null),
    ]);
    if (!conversation) return c.json({ error: "Conversation not found" }, 404);

    const isParticipant = conversation.participants?.some(
      (p) => p?.toString() === user?.id?.toString()
    );
    if (!isParticipant) {
      return c.json(
        { error: "You are not a participant of this conversation" },
        403
      );
    }

    const deletedAt = conversation.deletedAt?.get(user?.id?.toString());
    const page = deletedAt ? await fetchPage(deletedAt) : speculativePage;

    const hasMore = page.length > limit;
    const trimmed = hasMore ? page.slice(0, limit) : page;
    const nextCursor = hasMore ? trimmed[trimmed.length - 1]._id : null;

    return c.json(
      {
        messages: trimmed.reverse(),
        nextCursor,
        hasMore,
        // First page only; null = never read this conversation.
        ...(cursor ? {} : { lastReadAt: readStatus?.lastReadAt ?? null }),
      },
      200
    );
  } catch (error) {
    console.error("Error fetching DM:", error);
    return c.json({ error: "Failed to fetch DM" }, 500);
  }
};
export const editMessage = async (c: Context) => {
  const { conversationId } = c.req.param();
  const { content, messageId } = await c.req.json();
  const userId = c.get("user").id;

  const io = c.get("io") as Server | undefined;

  if (!content) {
    return c.json({ error: "Content is required" }, 400);
  }
  if (
    !mongoose.Types.ObjectId.isValid(messageId) ||
    !mongoose.Types.ObjectId.isValid(conversationId)
  ) {
    return c.json({ error: "Invalid ID format" }, 400);
  }

  try {
    // conversationId is now part of the match filter itself, not just used
    // afterward for broadcast targeting — without it, the sender-ownership
    // check alone let a caller edit their own message while supplying an
    // UNRELATED conversationId in the URL, and the edited content/sender
    // identity would then broadcast (via io.to(conversationId) and
    // emitConversationActivity below) straight into that unrelated
    // conversation's real participants, leaking content and corrupting
    // their "last message" preview.
    //
    // The participants read (only for the activity emit) needs just the
    // route param, so it runs alongside the update instead of after it.
    const [updatedMessage, conversation] = await Promise.all([
      Message.findOneAndUpdate(
        { _id: messageId, sender: userId, conversationId },
        { content, edited: true },
        { new: true }
      )
        .populate({ path: "sender", select: "name profilePic about" })
        .populate({
          path: "replyTo",
          populate: { path: "sender", select: "name profilePic" },
        }),
      io
        ? Conversation.findById(conversationId).select("participants kind")
        : Promise.resolve(null),
    ]);

    if (!updatedMessage) {
      return c.json(
        { error: "Message not found or you don't have permission to edit it." },
        404
      );
    }

    if (io) {
      io.to(conversationId).emit("messageUpdated", updatedMessage);
      // An edit can change a message's word count (matched-chat progress).
      if ((conversation as { kind?: string } | null)?.kind === "match") {
        notifyMatchMediaProgress(io, conversationId);
      }

      emitConversationActivity(io, conversation?.participants ?? [], {
        conversationId,
        type: "edit",
        messageId: messageId.toString(),
        lastMessage: updatedMessage,
      });
    }

    await invalidateAfterDM(conversationId, userId);
    return c.json(updatedMessage, 200);
  } catch (error) {
    console.error("Error editing message:", error);
    return c.json({ error: "Failed to edit message" }, 500);
  }
};
export const deleteMessage = async (c: Context) => {
  const { conversationId } = c.req.param();
  const { messageId, deleteType } = await c.req.json();
  const userId = c.get("user").id;
  if (
    !mongoose.Types.ObjectId.isValid(messageId) ||
    !mongoose.Types.ObjectId.isValid(conversationId)
  )
    return c.json({ error: "Invalid ID format" }, 400);
  const io = c.get("io") as Server | undefined;
  try {
    // Unlike every OTHER function in this file (getDm, hideConversation,
    // deleteConversationForUser, clearConversation, markConversationRead,
    // ...), this one never checked the caller is actually a participant of
    // :conversationId, and never checked the message it's about to mutate
    // even BELONGS to that conversation — meaning any authenticated user
    // could push their own id onto ANY message's deletedFor (a "for-me"
    // delete, silently succeeding with 200) regardless of whether they have
    // any relationship to that conversation at all.
    //
    // Both reads key off request params, so they're issued together; the
    // checks still run in the original order (conversation 404/403 first)
    // and nothing is mutated until they all pass. messageId comes from the
    // body, so the message read's failure (e.g. a value that passes isValid
    // but not the query cast) only surfaces after those checks.
    const [conversation, readMessage] = await Promise.all([
      Conversation.findById(conversationId).select("participants kind"),
      deferFailure(Message.findById(messageId)),
    ]);
    if (!conversation) return c.json({ error: "Conversation not found" }, 404);
    const isParticipant = conversation.participants?.some(
      (p) => p?.toString() === userId?.toString()
    );
    if (!isParticipant) {
      return c.json(
        { error: "You are not a participant of this conversation" },
        403
      );
    }

    const message = readMessage();
    if (!message) {
      return c.json({ error: "Message not found" }, 404);
    }
    if (message.conversationId?.toString() !== conversationId) {
      return c.json({ error: "Message not found" }, 404);
    }

    if (
      deleteType === "for-everyone" &&
      message.sender.toString() !== userId.toString()
    ) {
      return c.json({ error: "Only the sender can delete for everyone" }, 403);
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

      if (io) {
        io.to(conversationId).emit("messageDeleted", {
          messageId,
          type: "for-everyone",
        });
        // Deleted messages stop counting toward matched-chat progress.
        if ((conversation as { kind?: string } | null)?.kind === "match") {
          notifyMatchMediaProgress(io, conversationId);
        }

        // Reuses the participants read at the top of this handler.
        emitConversationActivity(io, conversation.participants ?? [], {
          conversationId,
          type: "delete",
          messageId: messageId.toString(),
        });
      }

      // Only for "for-everyone" — a "for-me" hide is per-user (deletedFor)
      // and must not remove the message from search for the other
      // participant. Best-effort — the Mongo update already committed
      // either way.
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

      if (io) {
        io.to(userId).emit("messageDeletedForMe", {
          messageId,
          type: "for-me",
        });
        // Only the acting user's preview can change for a "for-me" delete.
        emitConversationActivity(io, [userId], {
          conversationId,
          type: "delete",
          messageId: messageId.toString(),
        });
      }
    }

    await invalidateAfterDM(conversationId, userId);
    return c.json({ message: "Message deleted successfully" }, 200);
  } catch (error) {
    console.error("Error deleting message:", error);
    return c.json({ error: "Failed to delete message" }, 500);
  }
};
export const deleteDm = async (c: Context) => {
  const { conversationId } = c.req.param();
  const userId = c.get("user").id;
  const io = c.get("io") as Server | undefined;
  if (!mongoose.Types.ObjectId.isValid(conversationId))
    return c.json({ error: "Invalid ID format" }, 400);
  try {
    const deletedConversation = await Conversation.findOneAndUpdate(
      {
        _id: conversationId,
        participants: { $in: [userId] },
      },
      { $pull: { participants: userId } },
      { new: true }
    );
    if (!deletedConversation) {
      return c.json(
        { error: "Conversation not found or user is not a participant." },
        404
      );
    }
    if (!deletedConversation.participants.length) {
      await Message.deleteMany({ conversationId });
      await Conversation.findByIdAndDelete(conversationId);

      // Best-effort — the Mongo deletes have already committed either way;
      // a failure here only means this conversation's messages keep
      // surfacing through search/the assistant a while longer.
      if (isChatServiceEnabled()) {
        void forwardDeleteContent("conversation", conversationId);
      }
    } else {
      if (io) {
        io.to(conversationId).emit("conversationUpdated", deletedConversation);
      }
    }
    await invalidateAfterDM(conversationId, userId);
    return c.json({ message: "DM deleted successfully" }, 200);
  } catch (error) {
    console.error("Error deleting DM:", error);
    return c.json({ error: "Failed to delete DM" }, 500);
  }
};

export const hideConversation = async (c: Context) => {
  const { conversationId } = c.req.param();
  const user = c.get("user");
  const io = c.get("io") as Server | undefined;

  if (!mongoose.Types.ObjectId.isValid(conversationId))
    return c.json({ error: "Invalid ID format" }, 400);

  try {
    const conversation = await Conversation.findById(conversationId);
    if (!conversation) {
      return c.json({ error: "Conversation not found" }, 404);
    }

    const isParticipant = conversation.participants?.some(
      (p) => p?.toString() === user?.id?.toString()
    );

    if (!isParticipant) {
      return c.json(
        { error: "You are not a participant of this conversation" },
        403
      );
    }

    if (!conversation.hiddenFor) {
      conversation.hiddenFor = [];
    }

    conversation.hiddenFor = conversation.hiddenFor.filter(
      (u) => u !== null && u !== undefined
    );

    const alreadyHidden = conversation.hiddenFor.some(
      (u) => u && u.toString() === user.id?.toString()
    );

    if (!alreadyHidden) {
      conversation.hiddenFor.push(new mongoose.Types.ObjectId(user.id));
      await conversation.save();
    }

    // Sync removal to all of THIS user's other tabs/devices. Scoped to the
    // acting user's personal room only — hiding is per-user, the other
    // participant must not be affected. Reuses the existing event the frontend
    // already handles (useDirectMessages onRemoved).
    if (io) {
      io.to(user.id.toString()).emit("conversation:removed", {
        conversationId,
      });
    }

    return c.json({ message: "Conversation hidden successfully" }, 200);
  } catch (error) {
    console.error("Error hiding conversation:", error);
    return c.json({ error: "Failed to hide conversation" }, 500);
  }
};

export const unhideConversation = async (c: Context) => {
  const { conversationId } = c.req.param();
  const user = c.get("user");
  const io = c.get("io") as Server | undefined;

  if (!mongoose.Types.ObjectId.isValid(conversationId))
    return c.json({ error: "Invalid ID format" }, 400);

  try {
    const conversation = await Conversation.findById(conversationId);
    if (!conversation) {
      return c.json({ error: "Conversation not found" }, 404);
    }

    const isParticipant = conversation.participants?.some(
      (p) => p?.toString() === user?.id?.toString()
    );

    if (!isParticipant) {
      return c.json(
        { error: "You are not a participant of this conversation" },
        403
      );
    }

    if (conversation.hiddenFor) {
      conversation.hiddenFor = conversation.hiddenFor.filter(
        (u) => u && u.toString() !== user.id?.toString()
      );
      await conversation.save();
    }

    // Tell this user's other tabs/devices to pull the conversation back into
    // the list. Scoped to the acting user's personal room only.
    if (io) {
      io.to(user.id.toString()).emit("conversation:restored", {
        conversationId,
      });
    }

    return c.json({ message: "Conversation unhidden successfully" }, 200);
  } catch (error) {
    console.error("Error unhiding conversation:", error);
    return c.json({ error: "Failed to unhide conversation" }, 500);
  }
};

export const getHiddenConversations = async (c: Context) => {
  const user = c.get("user");
  const userId = user.id;

  if (!mongoose.Types.ObjectId.isValid(userId))
    return c.json({ error: "Invalid user ID" }, 400);

  try {
    const userObjectId = new mongoose.Types.ObjectId(userId);
    const conversations = (await Conversation.find({
      participants: { $in: [userObjectId] },
      hiddenFor: { $in: [userObjectId] },
    })
      .populate({
        path: "participants",
        select: "name profilePic",
        match: { _id: { $ne: userId } },
      })
      .sort({ updatedAt: -1 })
      .lean()) as any[];

    if (!conversations.length) return c.json({ conversations: [] }, 200);
    // A chat that is both hidden and locked stays out of this list too —
    // showing it here would reveal the locked chat.
    const { loadChatLock } = await import("../lib/chatLock.ts");
    const lock = await loadChatLock(userId);
    const formatted = conversations
      .filter((conv) => !lock.conversations.has(String(conv._id)))
      .map((conv) => ({
        _id: conv._id,
        participants: conv.participants,
        createdAt: conv.createdAt,
        updatedAt: conv.updatedAt,
      }));

    return c.json({ conversations: formatted }, 200);
  } catch (error) {
    console.error("Error fetching hidden conversations:", error);
    return c.json({ error: "Failed to fetch hidden conversations" }, 500);
  }
};

export const deleteConversationForUser = async (c: Context) => {
  const { conversationId } = c.req.param();
  const user = c.get("user");
  const io = c.get("io") as Server | undefined;

  if (!mongoose.Types.ObjectId.isValid(conversationId))
    return c.json({ error: "Invalid ID format" }, 400);

  try {
    const conversation = await Conversation.findById(conversationId);
    if (!conversation) {
      return c.json({ error: "Conversation not found" }, 404);
    }

    const isParticipant = conversation.participants?.some((p) => {
      return p?.toString() === user?.id?.toString();
    });

    if (!isParticipant) {
      return c.json(
        { error: "You are not a participant of this conversation" },
        403
      );
    }

    if (!conversation.deletedFor) {
      conversation.deletedFor = [];
    }

    conversation.deletedFor = conversation.deletedFor.filter(
      (u) => u !== null && u !== undefined
    );

    const alreadyDeleted = conversation.deletedFor.some(
      (u) => u && u?.toString() === user?.id?.toString()
    );

    if (!alreadyDeleted) {
      conversation.deletedFor.push(new mongoose.Types.ObjectId(user.id));

      if (!conversation.deletedAt) {
        conversation.deletedAt = new Map();
      }
      conversation.deletedAt.set(user?.id?.toString(), new Date());

      await conversation.save();
    }

    // Per-user delete: sync removal to this user's other tabs/devices only.
    if (io) {
      io.to(user.id.toString()).emit("conversation:removed", {
        conversationId,
      });
    }

    return c.json({ message: "Conversation deleted successfully" }, 200);
  } catch (error) {
    console.error("Error deleting conversation:", error);
    return c.json({ error: "Failed to delete conversation" }, 500);
  }
};

/**
 * "Clear chat" — wipe the message history for THIS user only while keeping the
 * conversation in their list (composer stays usable, empty state shown). Unlike
 * deleteConversationForUser this does NOT add to `deletedFor`, so the row stays
 * visible; it only sets the per-user `deletedAt` cutoff so reads filter out all
 * prior messages. Per-user + reversible-on-new-message, reuses existing schema.
 */
export const clearConversation = async (c: Context) => {
  const { conversationId } = c.req.param();
  const user = c.get("user");
  const io = c.get("io") as Server | undefined;

  if (!mongoose.Types.ObjectId.isValid(conversationId))
    return c.json({ error: "Invalid ID format" }, 400);

  try {
    const conversation = await Conversation.findById(conversationId);
    if (!conversation) {
      return c.json({ error: "Conversation not found" }, 404);
    }

    const isParticipant = conversation.participants?.some(
      (p) => p?.toString() === user?.id?.toString()
    );
    if (!isParticipant) {
      return c.json(
        { error: "You are not a participant of this conversation" },
        403
      );
    }

    if (!conversation.deletedAt) conversation.deletedAt = new Map();
    conversation.deletedAt.set(user?.id?.toString(), new Date());
    await conversation.save();

    // Empty the open thread on every device of this user (the chat listens for
    // this and resets its messages; the conversation row stays in the list).
    if (io) {
      io.to(user.id.toString()).emit("conversation:cleared", {
        conversationId,
      });
    }

    return c.json({ message: "Conversation cleared successfully" }, 200);
  } catch (error) {
    console.error("Error clearing conversation:", error);
    return c.json({ error: "Failed to clear conversation" }, 500);
  }
};

export const blockUser = async (c: Context) => {
  const { userId } = c.req.param();
  const currentUser = c.get("user");
  const io = c.get("io") as Server | undefined;

  if (!mongoose.Types.ObjectId.isValid(userId))
    return c.json({ error: "Invalid ID format" }, 400);

  if (userId === currentUser.id) {
    return c.json({ error: "You cannot block yourself" }, 400);
  }

  try {
    const userToBlock = await User.findById(userId).select(
      "name profilePic about"
    );
    if (!userToBlock) {
      return c.json({ error: "User not found" }, 404);
    }

    const user = await User.findById(currentUser.id);
    if (!user) {
      return c.json({ error: "Current user not found" }, 404);
    }

    user.blockedUsers ??= [];

    const alreadyBlocked = user.blockedUsers.some(
      (u) => u?.toString() === userId.toString()
    );

    if (alreadyBlocked) {
      return c.json({ message: "User is already blocked" }, 200);
    }

    user.blockedUsers.push(mongoose.Types.ObjectId.createFromHexString(userId));
    await user.save();
    await invalidateViewerRoute(currentUser.id, VIEWER_ROUTES.blockedUsers);

    // What happens to the conversation is the blocker's choice.
    // keep = leave it visible · hide = hide for blocker · delete = remove for blocker.
    const body = (await c.req.json().catch(() => ({}))) as {
      conversationAction?: "keep" | "hide" | "delete";
    };
    const conversationAction = (
      ["keep", "hide", "delete"].includes(body.conversationAction ?? "")
        ? body.conversationAction
        : "hide"
    ) as "keep" | "hide" | "delete";

    const blockerId = mongoose.Types.ObjectId.createFromHexString(
      currentUser.id
    );
    const affectedConversationIds: string[] = [];

    if (conversationAction !== "keep") {
      const conversations = await Conversation.find({
        participants: { $all: [currentUser.id, userId] },
      });

      for (const conversation of conversations) {
        if (conversationAction === "hide") {
          conversation.hiddenFor = (conversation.hiddenFor ?? []).filter(
            (u) => u !== null && u !== undefined
          );
          if (
            !conversation.hiddenFor.some((u) => u?.toString() === currentUser.id)
          ) {
            conversation.hiddenFor.push(blockerId);
          }
        } else {
          // delete (per-user)
          conversation.deletedFor = (conversation.deletedFor ?? []).filter(
            (u) => u !== null && u !== undefined
          );
          if (
            !conversation.deletedFor.some(
              (u) => u?.toString() === currentUser.id
            )
          ) {
            conversation.deletedFor.push(blockerId);
          }
          if (!conversation.deletedAt) conversation.deletedAt = new Map();
          conversation.deletedAt.set(currentUser.id, new Date());
        }
        await conversation.save();
        affectedConversationIds.push(conversation._id.toString());
      }
    }

    if (io) {
      io.to(currentUser.id).emit("user:blocked", {
        blockedBy: currentUser.id,
        blockedUser: userId,
      });
      // Remove the conversation from the blocker's list on every device.
      for (const convId of affectedConversationIds) {
        io.to(currentUser.id).emit("conversation:removed", {
          conversationId: convId,
        });
      }
    }

    // Blocking changes what this pair may see of each other in cached
    // follow/profile responses (areBlocked gates those reads).
    await invalidateAfterFollowChange(currentUser.id, userId);

    return c.json(
      {
        message: "User blocked successfully",
        conversationAction,
        conversationIds: affectedConversationIds,
        blockedUser: {
          _id: userToBlock._id,
          name: userToBlock.name,
          profilePic: userToBlock.profilePic,
          about: userToBlock.about,
        },
      },
      200
    );
  } catch (error) {
    console.error("Error blocking user:", error);
    return c.json({ error: "Failed to block user" }, 500);
  }
};

export const unblockUser = async (c: Context) => {
  const { userId } = c.req.param();
  const currentUser = c.get("user");
  const io = c.get("io") as Server | undefined;

  if (!mongoose.Types.ObjectId.isValid(userId))
    return c.json({ error: "Invalid ID format" }, 400);

  try {
    const userToUnblock = await User.findById(userId).select(
      "name profilePic about"
    );
    if (!userToUnblock) {
      return c.json({ error: "User not found" }, 404);
    }

    const user = await User.findById(currentUser.id);
    if (!user) {
      return c.json({ error: "User not found" }, 404);
    }

    if (!user.blockedUsers || user.blockedUsers.length === 0) {
      return c.json({ message: "User is not blocked" }, 200);
    }

    const isBlocked = user.blockedUsers.some(
      (u) => u.toString() === userId.toString()
    );

    if (!isBlocked) {
      return c.json({ message: "User is not blocked" }, 200);
    }

    user.blockedUsers = user.blockedUsers.filter(
      (u) => u.toString() !== userId.toString()
    );
    await user.save();
    await invalidateViewerRoute(currentUser.id, VIEWER_ROUTES.blockedUsers);

    const conversations = await Conversation.find({
      participants: { $all: [currentUser.id, userId] },
    });

    // Fully reverse whatever the block did to the conversation: un-hide AND
    // un-delete (block could have used "delete"), and clear the per-user
    // deletedAt cutoff so prior history is visible again. Symmetric with block.
    const restoredConversationIds: string[] = [];
    for (const conversation of conversations) {
      let changed = false;
      if (conversation.hiddenFor?.some((u) => u?.toString() === currentUser.id)) {
        conversation.hiddenFor = conversation.hiddenFor.filter(
          (u) => u?.toString() !== currentUser.id
        );
        changed = true;
      }
      if (
        conversation.deletedFor?.some((u) => u?.toString() === currentUser.id)
      ) {
        conversation.deletedFor = conversation.deletedFor.filter(
          (u) => u?.toString() !== currentUser.id
        );
        changed = true;
      }
      if (conversation.deletedAt?.has(currentUser.id)) {
        conversation.deletedAt.delete(currentUser.id);
        changed = true;
      }
      if (changed) {
        await conversation.save();
        restoredConversationIds.push(conversation._id.toString());
      }
    }

    if (io) {
      io.to(currentUser.id).emit("user:unblocked", {
        unblockedBy: currentUser.id,
        unblockedUser: userId,
      });
      // Bring the conversation back on every device of the unblocker.
      for (const convId of restoredConversationIds) {
        io.to(currentUser.id).emit("conversation:restored", {
          conversationId: convId,
        });
      }
    }

    // Symmetric with blockUser: cached follow/profile reads between the pair
    // are gated on the block relationship that just changed.
    await invalidateAfterFollowChange(currentUser.id, userId);

    return c.json(
      {
        message: "User unblocked successfully",
        unblockedUser: {
          _id: userToUnblock._id,
          name: userToUnblock.name,
          profilePic: userToUnblock.profilePic,
          about: userToUnblock.about,
        },
      },
      200
    );
  } catch (error) {
    console.error("Error unblocking user:", error);
    return c.json({ error: "Failed to unblock user" }, 500);
  }
};

export const getBlockedUsers = async (c: Context) => {
  const currentUser = c.get("user");

  try {
    const user = await User.findById(currentUser.id).select("blockedUsers").populate(
      "blockedUsers",
      "name username profilePic about"
    ).lean();

    if (!user) {
      return c.json({ error: "User not found" }, 404);
    }

    const blockedUsers = (user.blockedUsers || []).map((blockedUser: any) => ({
      _id: blockedUser._id,
      name: blockedUser.name,
      username: blockedUser.username ?? "",
      profilePic: blockedUser.profilePic,
      about: blockedUser.about,
    }));

    return c.json(
      {
        blockedUsers,
        count: blockedUsers.length,
      },
      200
    );
  } catch (error) {
    console.error("Error fetching blocked users:", error);
    return c.json({ error: "Failed to fetch blocked users" }, 500);
  }
};

/**
 * Global, per-user mute — a brand new, separate, top-level User.mutedUsers
 * array field (NOT settings.mutedConversations, which is per-conversation and
 * stays completely untouched by this). Mutes only ever suppress notifications
 * FROM the muted user (see notificationController.ts's createNotification) —
 * never message delivery or conversation state, so unlike blockUser/
 * unblockUser above there is no Conversation touching and no
 * invalidateAfterFollowChange call (nothing cached keys off a mute
 * relationship the way follow/profile reads key off a block one).
 */
export const muteUser = async (c: Context) => {
  const { userId } = c.req.param();
  const currentUser = c.get("user");
  const io = c.get("io") as Server | undefined;

  if (!mongoose.Types.ObjectId.isValid(userId))
    return c.json({ error: "Invalid ID format" }, 400);

  if (userId === currentUser.id) {
    return c.json({ error: "You cannot mute yourself" }, 400);
  }

  try {
    const userToMute = await User.findById(userId).select(
      "name profilePic about"
    );
    if (!userToMute) {
      return c.json({ error: "User not found" }, 404);
    }

    const user = await User.findById(currentUser.id);
    if (!user) {
      return c.json({ error: "Current user not found" }, 404);
    }

    user.mutedUsers ??= [];

    const alreadyMuted = user.mutedUsers.some(
      (u) => u?.toString() === userId.toString()
    );

    if (alreadyMuted) {
      return c.json({ message: "User is already muted" }, 200);
    }

    user.mutedUsers.push(mongoose.Types.ObjectId.createFromHexString(userId));
    await user.save();

    if (io) {
      // Multi-device sync only — mute is one-directional and never visible
      // to the muted user, so this is scoped to the acting user's own room.
      io.to(currentUser.id).emit("user:muted", {
        mutedBy: currentUser.id,
        mutedUser: userId,
      });
    }

    return c.json(
      {
        message: "User muted successfully",
        mutedUser: {
          _id: userToMute._id,
          name: userToMute.name,
          profilePic: userToMute.profilePic,
          about: userToMute.about,
        },
      },
      200
    );
  } catch (error) {
    console.error("Error muting user:", error);
    return c.json({ error: "Failed to mute user" }, 500);
  }
};

export const unmuteUser = async (c: Context) => {
  const { userId } = c.req.param();
  const currentUser = c.get("user");
  const io = c.get("io") as Server | undefined;

  if (!mongoose.Types.ObjectId.isValid(userId))
    return c.json({ error: "Invalid ID format" }, 400);

  try {
    const userToUnmute = await User.findById(userId).select(
      "name profilePic about"
    );
    if (!userToUnmute) {
      return c.json({ error: "User not found" }, 404);
    }

    const user = await User.findById(currentUser.id);
    if (!user) {
      return c.json({ error: "User not found" }, 404);
    }

    if (!user.mutedUsers || user.mutedUsers.length === 0) {
      return c.json({ message: "User is not muted" }, 200);
    }

    const isMuted = user.mutedUsers.some(
      (u) => u.toString() === userId.toString()
    );

    if (!isMuted) {
      return c.json({ message: "User is not muted" }, 200);
    }

    user.mutedUsers = user.mutedUsers.filter(
      (u) => u.toString() !== userId.toString()
    );
    await user.save();

    if (io) {
      io.to(currentUser.id).emit("user:unmuted", {
        unmutedBy: currentUser.id,
        unmutedUser: userId,
      });
    }

    return c.json(
      {
        message: "User unmuted successfully",
        unmutedUser: {
          _id: userToUnmute._id,
          name: userToUnmute.name,
          profilePic: userToUnmute.profilePic,
          about: userToUnmute.about,
        },
      },
      200
    );
  } catch (error) {
    console.error("Error unmuting user:", error);
    return c.json({ error: "Failed to unmute user" }, 500);
  }
};

export const getMutedUsers = async (c: Context) => {
  const currentUser = c.get("user");

  try {
    const user = await User.findById(currentUser.id).populate(
      "mutedUsers",
      "name username profilePic about"
    );

    if (!user) {
      return c.json({ error: "User not found" }, 404);
    }

    const mutedUsers = (user.mutedUsers || []).map((mutedUser: any) => ({
      _id: mutedUser._id,
      name: mutedUser.name,
      username: mutedUser.username ?? "",
      profilePic: mutedUser.profilePic,
      about: mutedUser.about,
    }));

    return c.json(
      {
        mutedUsers,
        count: mutedUsers.length,
      },
      200
    );
  } catch (error) {
    console.error("Error fetching muted users:", error);
    return c.json({ error: "Failed to fetch muted users" }, 500);
  }
};

/**
 * Marks a conversation as read for the current user up to its latest message.
 * Upserts a ConversationReadStatus row (the source of truth for unread counts)
 * and notifies the user's OTHER devices so unread badges clear everywhere.
 */
export const markConversationRead = async (c: Context) => {
  const { conversationId } = c.req.param();
  const userId = c.get("user").id;
  const io = c.get("io") as Server | undefined;

  if (!mongoose.Types.ObjectId.isValid(conversationId))
    return c.json({ error: "Invalid ID format" }, 400);

  try {
    // The latest-message read only needs the route param, so it runs
    // alongside the participant check; the write still waits for the check.
    const [conversation, latestMessage] = await Promise.all([
      Conversation.findById(conversationId).select("participants"),
      Message.findOne({ conversationId }).sort({ createdAt: -1 }).select("_id"),
    ]);
    if (!conversation) {
      return c.json({ error: "Conversation not found" }, 404);
    }

    const isParticipant = conversation.participants?.some(
      (p) => p?.toString() === userId.toString()
    );
    if (!isParticipant) {
      return c.json(
        { error: "You are not a participant of this conversation" },
        403
      );
    }

    const now = new Date();
    // Reading also means delivered, and clears a "Mark as unread".
    await ConversationReadStatus.findOneAndUpdate(
      { user: userId, conversation: conversationId },
      {
        $set: { lastReadMessage: latestMessage?._id, lastReadAt: now, markedUnread: false },
        $max: { lastDeliveredAt: now },
      },
      { upsert: true, new: true }
    );

    await syncReadNotifications(String(userId), io, { conversationId, through: now });
    if (io) {
      // Sync read state across this user's devices (the personal room).
      io.to(userId.toString()).emit("conversation:read", {
        conversationId,
        userId: userId.toString(),
      });

      // Notify OTHER participants that this user has seen the conversation.
      const otherIds = conversation.participants?.filter(
        (p) => p?.toString() !== userId.toString()
      ) ?? [];
      for (const otherId of otherIds) {
        io.to(otherId.toString()).emit("message:seen", {
          conversationId,
          seenAt: now.toISOString(),
        });
      }
    }

    return c.json({ message: "Conversation marked as read" }, 200);
  } catch (error) {
    console.error("Error marking conversation as read:", error);
    return c.json({ error: "Failed to mark conversation as read" }, 500);
  }
};

/**
 * "Mark as unread" from the chat list. Only sets a marker for the caller's own
 * list: lastReadAt is left alone, so the other person's read (green) ticks
 * never go back. Opening the chat or "Mark as read" clears it.
 */
export const markConversationUnread = async (c: Context) => {
  const { conversationId } = c.req.param();
  const userId = c.get("user").id;
  const io = c.get("io") as Server | undefined;
  if (!mongoose.Types.ObjectId.isValid(conversationId))
    return c.json({ error: "Invalid ID format" }, 400);
  try {
    const isParticipant = await Conversation.exists({ _id: conversationId, participants: userId });
    if (!isParticipant) return c.json({ error: "Conversation not found" }, 404);
    await ConversationReadStatus.updateOne(
      { user: userId, conversation: conversationId },
      { $set: { markedUnread: true }, $setOnInsert: { lastReadAt: NOTHING_READ } },
      { upsert: true, setDefaultsOnInsert: false }
    );
    // The user's other devices update their list too.
    io?.to(userId.toString()).emit("conversation:unread", { conversationId });
    return c.json({ conversationId, markedUnread: true }, 200);
  } catch (error) {
    console.error("Error marking conversation as unread:", error);
    return c.json({ error: "Failed to mark as unread" }, 500);
  }
};

/**
 * Marks the conversation as delivered for the current user and notifies
 * other participants so their sent-message ticks advance to "delivered".
 */
export const markConversationDelivered = async (c: Context) => {
  const { conversationId } = c.req.param();
  const userId = c.get("user").id;
  const io = c.get("io") as Server | undefined;

  if (!mongoose.Types.ObjectId.isValid(conversationId))
    return c.json({ error: "Invalid ID format" }, 400);

  try {
    // Same shape as markConversationRead: the latest-message read runs
    // alongside the participant check; the write still waits for it.
    const [conversation, latestMessage] = await Promise.all([
      Conversation.findById(conversationId).select("participants"),
      Message.findOne({ conversationId }).sort({ createdAt: -1 }).select("_id"),
    ]);
    if (!conversation) return c.json({ error: "Conversation not found" }, 404);

    const isParticipant = conversation.participants?.some(
      (p) => p?.toString() === userId.toString()
    );
    if (!isParticipant)
      return c.json({ error: "Not a participant" }, 403);

    const now = new Date();
    // recordDmDelivered: a brand-new row must not get the schema's default
    // lastReadAt = now, which would show the chat as READ (the app now calls
    // this on its own — from a push received while closed — not only
    // together with mark-read).
    await recordDmDelivered(userId, conversationId, now, latestMessage?._id);

    if (io) {
      const otherIds = conversation.participants?.filter(
        (p) => p?.toString() !== userId.toString()
      ) ?? [];
      for (const otherId of otherIds) {
        io.to(otherId.toString()).emit("message:delivered", {
          conversationId,
          deliveredAt: now.toISOString(),
        });
      }
    }

    return c.json({ message: "Conversation marked as delivered" }, 200);
  } catch (error) {
    console.error("Error marking conversation as delivered:", error);
    return c.json({ error: "Failed to mark as delivered" }, 500);
  }
};

/**
 * Returns the OTHER participant's delivery + read status for this conversation.
 * The sender calls this on mount to hydrate tick display without waiting for a
 * socket event.
 */
export const getConvStatus = async (c: Context) => {
  const { conversationId } = c.req.param();
  const userId = c.get("user").id;

  if (!mongoose.Types.ObjectId.isValid(conversationId))
    return c.json({ error: "Invalid ID format" }, 400);

  try {
    const conversation = await Conversation.findById(conversationId).select(
      "participants"
    );
    if (!conversation) return c.json({ error: "Not found" }, 404);
    // Participants only — anyone with the id could read the other side's
    // read/delivered times.
    if (!conversation.participants?.some((p) => p?.toString() === userId.toString())) {
      return c.json({ error: "Not found" }, 404);
    }

    const otherParticipant = conversation.participants?.find(
      (p) => p?.toString() !== userId.toString()
    );
    if (!otherParticipant)
      return c.json({ lastDeliveredAt: null, lastSeenAt: null });

    const status = await ConversationReadStatus.findOne({
      user: otherParticipant,
      conversation: conversationId,
    }).select("lastDeliveredAt lastReadAt");

    return c.json({
      lastDeliveredAt: status?.lastDeliveredAt?.toISOString() ?? null,
      lastSeenAt: status?.lastReadAt?.toISOString() ?? null,
    });
  } catch (error) {
    console.error("Error fetching conv status:", error);
    return c.json({ error: "Failed to fetch status" }, 500);
  }
};

/**
 * Files shared in a conversation — flattened from message attachments.
 * Replaces the dead GET /conversation/:id/files the profile panel used to call.
 */
export const getConversationFiles = async (c: Context) => {
  const { conversationId } = c.req.param();
  const userId = c.get("user").id;

  if (!mongoose.Types.ObjectId.isValid(conversationId))
    return c.json({ error: "Invalid ID format" }, 400);

  try {
    const conversation = await Conversation.findById(conversationId).select(
      "participants deletedAt"
    );
    if (!conversation) return c.json({ error: "Conversation not found" }, 404);

    const isParticipant = conversation.participants?.some(
      (p) => p?.toString() === userId.toString()
    );
    if (!isParticipant) {
      return c.json(
        { error: "You are not a participant of this conversation" },
        403
      );
    }

    const deletedAt = conversation.deletedAt?.get(userId.toString());
    const query: Record<string, unknown> = {
      conversationId,
      deletedFor: { $ne: userId },
      deletedForEveryone: { $ne: true },
      attachmentsV2: { $exists: true, $ne: [] },
    };
    if (deletedAt) query.createdAt = { $gt: deletedAt };

    const messages = await Message.find(query)
      .sort({ createdAt: -1 })
      .select("attachmentsV2 sender createdAt")
      .populate({ path: "sender", select: "name" })
      .limit(200);

    const files: Array<Record<string, unknown>> = [];
    for (const msg of messages) {
      for (const att of msg.attachmentsV2 ?? []) {
        files.push({
          _id: `${msg._id}-${files.length}`,
          fileName: att.fileName || att.type,
          fileUrl: att.url,
          fileType: att.mimeType || att.type,
          fileSize: att.fileSize || 0,
          uploadedAt: (msg as any).createdAt,
          uploadedBy: msg.sender,
        });
      }
    }

    return c.json({ files, count: files.length }, 200);
  } catch (error) {
    console.error("Error fetching conversation files:", error);
    return c.json({ error: "Failed to fetch conversation files" }, 500);
  }
};

/** Whether the current user has muted this conversation. */
export const getConversationMuteStatus = async (c: Context) => {
  const { conversationId } = c.req.param();
  const userId = c.get("user").id;

  if (!mongoose.Types.ObjectId.isValid(conversationId))
    return c.json({ error: "Invalid ID format" }, 400);

  try {
    const user = await User.findById(userId).select(
      "settings.mutedConversations"
    );
    const isMuted = !!user?.settings?.mutedConversations?.some(
      (id) => id?.toString() === conversationId
    );
    return c.json({ isMuted }, 200);
  } catch (error) {
    console.error("Error fetching mute status:", error);
    return c.json({ error: "Failed to fetch mute status" }, 500);
  }
};

/** Mute/unmute a conversation for the current user (persisted per-user). */
export const setConversationMute = async (c: Context) => {
  const { conversationId } = c.req.param();
  const userId = c.get("user").id;
  const { mute } = (await c.req.json().catch(() => ({}))) as {
    mute?: boolean;
  };

  if (!mongoose.Types.ObjectId.isValid(conversationId))
    return c.json({ error: "Invalid ID format" }, 400);

  try {
    const convObjId = new mongoose.Types.ObjectId(conversationId);
    await User.findByIdAndUpdate(
      userId,
      mute
        ? { $addToSet: { "settings.mutedConversations": convObjId } }
        : { $pull: { "settings.mutedConversations": convObjId } }
    );
    return c.json({ success: true, isMuted: !!mute }, 200);
  } catch (error) {
    console.error("Error updating mute status:", error);
    return c.json({ error: "Failed to update mute status" }, 500);
  }
};

// Shared with chatThemeController.ts (which also validates group/community
// themes) — moved out to backend/src/constants/chatThemes.ts so both accept
// the exact same id set, including the legacy ids this route's existing
// callers may still submit.

/**
 * Per-viewer conversation theme (bubble/background reskin) — lives on THIS
 * user's own document, not the shared Conversation, so it's never visible to
 * or shared with the other participant.
 */
export const getConversationTheme = async (c: Context) => {
  const { conversationId } = c.req.param();
  const userId = c.get("user").id;

  if (!mongoose.Types.ObjectId.isValid(conversationId))
    return c.json({ error: "Invalid ID format" }, 400);

  try {
    const user = await User.findById(userId).select(
      "settings.conversationThemes"
    );
    const theme =
      user?.settings?.conversationThemes?.get(conversationId) ?? null;
    return c.json({ theme }, 200);
  } catch (error) {
    console.error("Error fetching conversation theme:", error);
    return c.json({ error: "Failed to fetch conversation theme" }, 500);
  }
};

/** Set (or clear, via theme: null/"default") this viewer's theme for a conversation. */
export const setConversationTheme = async (c: Context) => {
  const { conversationId } = c.req.param();
  const userId = c.get("user").id;
  const io = c.get("io") as Server | undefined;
  const { theme } = (await c.req.json().catch(() => ({}))) as {
    theme?: string | null;
  };

  if (!mongoose.Types.ObjectId.isValid(conversationId))
    return c.json({ error: "Invalid ID format" }, 400);

  try {
    const conversation = await Conversation.findById(conversationId).select(
      "participants"
    );
    if (!conversation) return c.json({ error: "Conversation not found" }, 404);
    const isParticipant = conversation.participants?.some(
      (p) => p?.toString() === userId.toString()
    );
    if (!isParticipant) {
      return c.json(
        { error: "You are not a participant of this conversation" },
        403
      );
    }

    const clearing = theme === null || theme === undefined || theme === "default";
    if (clearing) {
      await User.findByIdAndUpdate(userId, {
        $unset: { [`settings.conversationThemes.${conversationId}`]: "" },
      });
    } else {
      if (typeof theme !== "string" || !isValidChatTheme(theme)) {
        return c.json({ error: "Invalid theme" }, 400);
      }
      await User.findByIdAndUpdate(userId, {
        $set: { [`settings.conversationThemes.${conversationId}`]: theme },
      });
    }

    const resolvedTheme = clearing ? null : (theme as string);

    // Private to the viewer — sync to this user's OTHER tabs/devices only,
    // never to the other participant (who has their own independent choice).
    if (io) {
      io.to(userId.toString()).emit("conversation:themeChanged", {
        conversationId,
        theme: resolvedTheme,
      });
    }

    // GET .../theme/:conversationId is cached per-viewer (not in the app.ts
    // skip list) — without this, the write above wouldn't be visible until
    // the cache entry naturally expired.
    await invalidateAfterDM(conversationId, userId);

    return c.json({ success: true, theme: resolvedTheme }, 200);
  } catch (error) {
    console.error("Error setting conversation theme:", error);
    return c.json({ error: "Failed to set conversation theme" }, 500);
  }
};

export const toggleReaction = async (c: Context) => {
  const { messageId } = c.req.param();
  const { emoji, channelId } = await c.req.json();
  const userId = c.get("user").id;
  const io = c.get("io") as Server | undefined;
  if (
    !mongoose.Types.ObjectId.isValid(messageId) ||
    !mongoose.Types.ObjectId.isValid(channelId)
  )
    return c.json({ error: "Invalid ID format" }, 400);
  try {
    // channelId here is actually the conversationId (see this function's own
    // header comment on the misleadingly-named shared field) — this
    // endpoint had no participant check at all before this pass, meaning
    // any authenticated user could toggle their own reaction on a DM
    // message belonging to a conversation they have no part in, polluting
    // its reactions for whoever the real participants are.
    //
    // Both reads key off request params, so they're issued together; the
    // checks still run in the original order before anything is written.
    const [conversation, message] = await Promise.all([
      Conversation.findById(channelId).select("participants"),
      Message.findById(messageId),
    ]);
    if (!conversation) return c.json({ error: "Conversation not found" }, 404);
    const isConversationParticipant = conversation.participants?.some(
      (p) => p?.toString() === userId?.toString()
    );
    if (!isConversationParticipant) {
      return c.json(
        { error: "You are not a participant of this conversation" },
        403
      );
    }

    if (!message) return c.json({ error: "Message not found" }, 404);
    if (message.conversationId?.toString() !== channelId) {
      return c.json({ error: "Message not found" }, 404);
    }

    const userIdString = userId.toString();
    const userObjectId = new (mongoose.Types.ObjectId as any)(userIdString);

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

    if (io) {
      io.to(channelId).emit("reactionUpdated", {
        messageId: message._id,
        reactions: message.reactions,
      });
    }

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
