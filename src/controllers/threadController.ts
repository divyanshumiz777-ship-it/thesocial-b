import { clampInt } from "../lib/safeRegex.ts";
import { Context } from "hono";
import mongoose, { Types } from "mongoose";
import Thread from "../models/Thread.ts";
import Channel from "../models/Channel.ts";
import DiscordServer from "../models/DiscordServer.ts";
import Message from "../models/Message.ts";
import { Server } from "socket.io";
import { forwardDeleteContent, isChatServiceEnabled } from "../lib/chatServiceClient.ts";

const hasPermission = async (
  c: Context,
  role: string,
  user: Types.ObjectId,
  serverId: Types.ObjectId
) => {
  const serverWithPermission = await DiscordServer.findOne({
    _id: serverId,
    members: {
      $elemMatch: {
        user: user,
        roles: role,
      },
    },
  });
  return serverWithPermission;
};

export const createThread = async (c: Context) => {
  const { channelId } = c.req.param();
  const body = await c.req.json();
  const { title, serverId } = body;
  const user = c.get("user").id;
  const io: Server = c.get("io");

  if (
    !mongoose.Types.ObjectId.isValid(channelId) ||
    !mongoose.Types.ObjectId.isValid(serverId)
  ) {
    return c.json({ error: "Invalid ID format" }, 400);
  }

  if (!title) return c.json({ error: "Title is required" }, 400);

  try {
    const allowed = await hasPermission(c, "create threads", user, serverId);

    if (!allowed) {
      return c.json(
        {
          error:
            "You do not have permission to create a thread in this server.",
        },
        403
      );
    }

    const thread = await Thread.create({
      title,
      channel: channelId,
      server: serverId,
      creator: user,
    });
    await Channel.findByIdAndUpdate(channelId, {
      $push: { threads: thread._id },
    });
    io.to(channelId).emit("threadCreated", thread);
    return c.json({ message: "Thread created successfully", thread });
  } catch (error) {
    console.error("Error creating thread:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const getThreads = async (c: Context) => {
  const { channelId } = c.req.param();
  const { serverId } = await c.req.json();
  const user = c.get("user").id;
  const page = parseInt(c.req.query("page") || "1");
  const limit = clampInt(c.req.query("limit"), 25, 1, 100);
  const skip = (page - 1) * limit;
  if (
    !mongoose.Types.ObjectId.isValid(channelId) ||
    !mongoose.Types.ObjectId.isValid(serverId)
  ) {
    return c.json({ error: "Invalid ID format" }, 400);
  }
  try {
    const allowed = await hasPermission(c, "view threads", user, serverId);
    if (!allowed)
      return c.json(
        { error: "You do not have permission to view threads in this server." },
        403
      );
    const channelExists = await Channel.findById(channelId);
    if (!channelExists) {
      return c.json({ error: "Channel not found" }, 404);
    }
    const threads = await Thread.find({ channel: channelId })
      .sort({ updatedAt: -1 })
      .skip(skip)
      .limit(limit);

    return c.json({ threads });
  } catch (error) {
    console.error("Error fetching threads:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const updateThread = async (c: Context) => {
  const { threadId } = c.req.param();
  const body = await c.req.json();
  const { title, serverId } = body;
  const user = c.get("user").id;
  const io: Server = c.get("io");

  if (
    !mongoose.Types.ObjectId.isValid(threadId) ||
    !mongoose.Types.ObjectId.isValid(serverId)
  ) {
    return c.json({ error: "Invalid thread ID format" }, 400);
  }

  if (!title) return c.json({ error: "Title is required" }, 400);

  try {
    const allowed = await hasPermission(c, "update threads", user, serverId);
    const threadCreator = await Thread.findOne({
      _id: threadId,
      creator: user,
    });

    if (!allowed && !threadCreator) {
      return c.json(
        {
          error:
            "You do not have permission to update a thread in this server.",
        },
        403
      );
    }

    const updatedThread = await Thread.findByIdAndUpdate(
      threadId,
      { title },
      { new: true }
    );
    if (!updatedThread) {
      return c.json({ error: "Thread not found" }, 404);
    }
    const channelIdString = updatedThread.channel.toString();
    if (!channelIdString) {
      return c.json({ error: "Invalid channel ID" }, 400);
    }
    io.to(channelIdString).emit("threadUpdated", updatedThread);
    return c.json({
      message: "Thread updated successfully",
      thread: updatedThread,
    });
  } catch (error) {
    console.error("Error updating thread:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const deleteThread = async (c: Context) => {
  const { threadId } = c.req.param();
  const { serverId } = await c.req.json();
  const user = c.get("user").id;
  const io: Server = c.get("io");

  if (
    !mongoose.Types.ObjectId.isValid(threadId) ||
    !mongoose.Types.ObjectId.isValid(serverId)
  ) {
    return c.json({ error: "Invalid ID format" }, 400);
  }

  try {
    const allowed = await hasPermission(c, "delete threads", user, serverId);
    const threadCreator = await Thread.findOne({
      _id: threadId,
      creator: user,
    });

    if (!allowed && !threadCreator) {
      return c.json(
        {
          error: "You do not have permission to delete threads in this server.",
        },
        403
      );
    }

    const deletedThread = await Thread.findByIdAndDelete(threadId);

    if (!deletedThread) {
      return c.json({ error: "Thread not found" }, 404);
    }

    // Best-effort — the Mongo delete has already committed either way; a
    // failure here only means this thread's content keeps surfacing through
    // search/the assistant a while longer, never a reason to roll back or
    // delay the actual delete.
    if (isChatServiceEnabled()) {
      void forwardDeleteContent("source", threadId, "thread");
    }

    const channelId = deletedThread.channel;

    await Channel.findByIdAndUpdate(channelId, {
      $pull: { threads: threadId },
    });

    const channelIdString = channelId.toString();
    if (!channelIdString) return c.json({ error: "Invalid channel ID" }, 400);
    io.to(channelIdString).emit("threadDeleted", threadId);

    return c.json({ message: "Thread deleted successfully" });
  } catch (error) {
    console.error("Error deleting thread:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const createMessage = async (c: Context) => {
  const { threadId } = c.req.param();
  const { content, channelId, serverId } = await c.req.json();
  const senderId = c.get("user").id;
  const io: Server = c.get("io");
  if (
    !mongoose.Types.ObjectId.isValid(threadId) ||
    !mongoose.Types.ObjectId.isValid(channelId)
  )
    return c.json({ error: "Invalid ID format" }, 400);
  if (!content) return c.json({ error: "Content is required" }, 400);
  try {
    const canUserSendMessages = await DiscordServer.findOne({
      _id: serverId,
      members: {
        $elemMatch: { user: senderId, roles: "send messages" },
      },
    });
    if (!canUserSendMessages)
      return c.json(
        { error: "You do not have permission to send messages" },
        403
      );
    const newMessage = await Message.create({
      content,
      sender: senderId,
      thread: threadId,
      channel: channelId,
    });
    await Thread.findByIdAndUpdate(threadId, {
      $addToSet: { senders: senderId },
    });
    io.to(channelId).emit("message", newMessage);
    return c.json({
      message: "Message created successfully",
      msg: newMessage,
    });
  } catch (error) {
    console.error("Error creating message:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const getMessages = async (c: Context) => {
  const { threadId } = c.req.param();
  const { serverId, channelId } = await c.req.json();
  const user = c.get("user").id;
  const page = parseInt(c.req.query("page") || "1");
  const limit = clampInt(c.req.query("limit"), 25, 1, 100);
  const skip = (page - 1) * limit;
  if (
    !mongoose.Types.ObjectId.isValid(threadId) ||
    !mongoose.Types.ObjectId.isValid(serverId)
  )
    return c.json({ error: "Invalid ID format" }, 400);
  try {
    const userInServer = await DiscordServer.findOne({
      _id: serverId,
      members: {
        $elemMatch: { user: user, roles: "view messages" },
      },
    });
    if (!userInServer)
      return c.json({ error: "You do not have permission to view messages" });
    const allowed = await hasPermission(c, "view messages", user, serverId);
    if (!allowed) {
      return c.json(
        {
          error: "You do not have permission to view messages in this server.",
        },
        403
      );
    }
    const channelExists = await Channel.findById(channelId);
    if (!channelExists) {
      return c.json({ error: "Channel not found" }, 404);
    }
    const messages = await Message.find({ thread: threadId })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      // Explicit projection: a bare populate("sender") returned each sender's
      // whole User document (email, friends, blockedUsers, settings, …).
      .populate("sender", "name profilePic username");
    return c.json({ messages });
  } catch (error) {
    console.error("Error fetching messages:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const deleteMessage = async (c: Context) => {
  const { messageId } = c.req.param();
  const { serverId, threadId } = await c.req.json();
  const user = c.get("user").id;
  const io: Server = c.get("io");
  if (!mongoose.Types.ObjectId.isValid(messageId))
    return c.json({ error: "Invalid message ID format" }, 400);
  try {
    const allowed = await hasPermission(c, "delete messages", user, serverId);
    const messageCreator = await Message.findOne({
      _id: messageId,
      sender: user,
    });

    if (!allowed && !messageCreator) {
      return c.json(
        {
          error:
            "You do not have permission to delete messages in this server.",
        },
        403
      );
    }
    const deletedMessage = await Message.findByIdAndDelete(messageId);
    if (!deletedMessage) {
      return c.json({ error: "Message not found" }, 404);
    }
    if (isChatServiceEnabled()) {
      void forwardDeleteContent("source", messageId, "message");
    }
    const channelId = deletedMessage.channel?.toString();
    if (!channelId) {
      return c.json({ error: "Invalid channel ID" }, 400);
    }
    io.to(channelId).emit("messageDeleted", messageId);
    return c.json({ message: "Message deleted successfully" }, 200);
  } catch (error) {
    console.error("Error deleting message:", error);
    return c.json({ error: "Failed to delete message" }, 500);
  }
};

export const updateMessage = async (c: Context) => {
  const { messageId } = c.req.param();
  const { content, serverId } = await c.req.json();
  const user = c.get("user").id;
  const io: Server = c.get("io");
  if (
    !mongoose.Types.ObjectId.isValid(messageId) ||
    !mongoose.Types.ObjectId.isValid(serverId)
  ) {
    return c.json({ error: "Invalid ID format" }, 400);
  }
  if (!content) {
    return c.json({ error: "Invalid message ID format" }, 400);
  }
  try {
    const allowed = await hasPermission(c, "update messages", user, serverId);
    const msgCreator = await Message.findOne({
      _id: messageId,
      sender: user,
    });

    if (!allowed && !msgCreator) {
      return c.json(
        {
          error:
            "You do not have permission to update messages in this server.",
        },
        403
      );
    }
    const updatedMessage = await Message.findByIdAndUpdate(
      messageId,
      { content },
      { new: true }
    );
    if (!updatedMessage) return c.json({ error: "Message not found" }, 404);
    const channelIdString = updatedMessage.channel?.toString();
    if (!channelIdString) {
      return c.json({ error: "Invalid channel ID" }, 400);
    }
    io.to(channelIdString).emit("messageUpdated", updatedMessage);
    return c.json({ message: "Message updated successfully" }, 200);
  } catch (error) {
    console.error("Error updating message", error);
    return c.json({ error: "Failed to update message" }, 500);
  }
};

export const toggleReaction = async (c: Context) => {
  const { messageId } = c.req.param();
  const { emoji, conversationId, serverId } = await c.req.json();
  const userId = c.get("user").id;
  if (
    !mongoose.Types.ObjectId.isValid(messageId) ||
    !mongoose.Types.ObjectId.isValid(conversationId)
  )
    return c.json({ error: "Invalid ID format" }, 400);

  try {
    const isMember = await DiscordServer.findOne({
      _id: serverId,
      members: {
        $elemMatch: { user: userId, roles: "add reactions" },
      },
    });
    if (!isMember) {
      return c.json(
        { error: "You do not have permission to add reactions" },
        403
      );
    }
    const message = await Message.findById(messageId);
    if (!message) return c.json({ error: "Message not found" }, 404);

    const userIdString = userId;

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
      const userObjectId = new Types.ObjectId(userId);
      if (newReactionIndex > -1) {
        message.reactions[newReactionIndex].users.push(userObjectId);
      } else {
        message.reactions.push({ emoji, users: [userObjectId] });
      }
    }

    await message.save();
    const io: Server = c.get("io");
    if (io && conversationId) {
      io.to(conversationId).emit("reactionUpdated", {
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
