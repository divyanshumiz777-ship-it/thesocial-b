import type { Context } from "hono";
import mongoose from "mongoose";
import { loadChatLock } from "../lib/chatLock.ts";
import Conversation from "../models/Conversation.ts";
import ConversationReadStatus from "../models/ConversationReadStatus.ts";
import Group from "../models/Group.ts";
import Message from "../models/Message.ts";
import Notification from "../models/Notification.ts";

export async function notificationPreview(c: Context<{ Variables: { user: { id: string } } }>) {
  const recipient = c.get("user").id;
  const id = c.req.param("notificationId");
  const read = () => c.json({ state: "read" } as const);
  if (!mongoose.isObjectIdOrHexString(id)) return read();

  const note = await Notification.findOne({
    _id: id, recipient, read: false, type: { $in: ["dm_message", "group_message"] },
  }).select("type metadata title message sender").lean();
  if (!note) return read();
  // Locked-at-send notifications intentionally omit the message reference.
  if (note.metadata?.lockedChat) return c.json({ state: "hidden" });
  const dm = note.type === "dm_message";
  const key = dm ? "conversationId" : "groupId";
  const thread = String(note.metadata?.[key]);
  const messageId = note.metadata?.messageId;
  if (!mongoose.isObjectIdOrHexString(thread) || !mongoose.isObjectIdOrHexString(messageId)) return read();

  const lock = await loadChatLock(recipient);
  if ((dm ? lock.conversations : lock.groups).has(thread.toLowerCase())) {
    return c.json({ state: "hidden" });
  }

  const membership = { _id: thread, participants: recipient };
  const message = await Message.findOne({
    _id: messageId, [key]: thread, sender: note.sender,
    deletedForEveryone: { $ne: true }, deletedFor: { $ne: recipient },
    "readBy.user": { $ne: recipient },
  }).select("createdAt").lean();
  if (!message) return read();
  if (dm) {
    const conversation = await Conversation.findOne({
      ...membership, deletedFor: { $ne: recipient },
    }).select("deletedAt");
    if (!conversation) return read();
    const cutoff = conversation.deletedAt?.get(recipient);
    if (cutoff && message.createdAt <= cutoff) return read();
    if (await ConversationReadStatus.exists({
      user: recipient, conversation: thread, lastReadAt: { $gte: message.createdAt },
    })) return read();
  } else if (!(await Group.exists(membership))) {
    return read();
  }
  return c.json({ state: "preview", title: note.title, message: note.message });
}
