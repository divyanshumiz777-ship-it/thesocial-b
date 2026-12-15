import { requestSilentDelivery } from "../lib/fcmPush.ts";
﻿import { Context, Hono } from "hono";
import { markGroupDeliveredToOnline } from "../lib/dmDelivery.ts";
import { loadChatLock, listScope, LOCKED_CHAT_NOTIFICATION } from "../lib/chatLock.ts";
import { getPublicWebUrl } from "../lib/corsOrigins.ts";
import { clampInt } from "../lib/safeRegex.ts";
import { getIoInstance } from "../config/socket.ts";
import Group from "../models/Group.ts";
import Conversation from "../models/Conversation.ts";
import Message from "../models/Message.ts";
import User from "../models/User.ts";
import { verify } from "hono/jwt";
import mongoose from "mongoose";
import { uploadOnCloudinary, isAcceptableClientAttachment } from "../lib/cloudinary.ts";
import { getCloudinaryResourceType } from "../lib/fileUpload.ts";
import CacheInvalidator from "../lib/cacheInvalidation.ts";
import { forwardDeleteContent, isChatServiceEnabled } from "../lib/chatServiceClient.ts";
import { createNotification, sendNotificationViaSocket } from "./notificationController.ts";
import { getActiveGroupCall } from "../lib/groupCallService.ts";
import { deferFailure } from "../lib/deferFailure.ts";
import { evictFromGroupRoom } from "../lib/roomAccess.ts";
import { isSessionAccountActive } from "../lib/accountStatus.ts";

const groupDmController = new Hono();

/** Hard cap on group size — a cheap guard against runaway/abusive add-member calls. */
const MAX_GROUP_PARTICIPANTS = 100;

// See deleteGroupMessage — only gates a sender deleting their own message.
const DELETE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Normalize any of: a plain id string, a Mongoose ObjectId, or a populated
 * user object ({ _id, ... }) → its hex id string. Used both to compare
 * identities and to address a user's personal socket room.
 */
function idString(value: any): string | null {
  if (!value) return null;
  if (typeof value === "string") return value;
  if (value._id) return value._id.toString();
  return typeof value.toString === "function" ? value.toString() : null;
}

/**
 * Emit a group event to each given user's PERSONAL room (room name === userId,
 * auto-joined and JWT-verified in server.ts). Personal-room delivery is what
 * reaches members who don't currently have the group open — a sidebar in
 * another tab, and crucially a just-removed member who is no longer in the
 * group room at all. Every frontend handler for these events is written to be
 * idempotent, so a member who is BOTH in the group room and their personal
 * room receiving the same event twice is harmless. We deliberately target
 * personal rooms rather than io.to(groupId) so the "you were kicked / the
 * group was deleted / you were added" cases actually reach the affected user.
 */
function notifyUsers(userIds: any[], event: string, payload: any): void {
  const io = getIoInstance();
  const seen = new Set<string>();
  for (const raw of userIds) {
    const id = idString(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    io.to(id).emit(event, payload);
  }
}

/**
 * Permanent record of a membership change, rendered as a pill in the group
 * thread (same convention as a DM call-log entry — see Message.callInfo).
 * Reuses the exact same Message + "groupMessage" emit shape a normal group
 * message uses, so the group chat's existing live-update path renders it
 * with zero extra wiring — only the render branch needs to check systemInfo.
 */
async function createGroupSystemMessage(
  groupId: string,
  type: "member_added" | "member_removed" | "member_left",
  actorId: string,
  targets: { id: string; name: string }[]
): Promise<void> {
  const actor = await User.findById(actorId).select("name");
  const actorName = actor?.name || "Someone";
  const targetNames = targets.map((t) => t.name).join(", ");
  const content =
    type === "member_added"
      ? `${actorName} added ${targetNames}`
      : type === "member_removed"
        ? `${actorName} removed ${targetNames}`
        : `${actorName} left the group`;

  const message = new Message({
    sender: new mongoose.Types.ObjectId(actorId),
    content,
    groupId: new mongoose.Types.ObjectId(groupId),
    systemInfo: {
      type,
      actor: new mongoose.Types.ObjectId(actorId),
      targets: targets.map((t) => new mongoose.Types.ObjectId(t.id)),
    },
  });
  await message.save();
  await message.populate("sender", "name profilePic");

  getIoInstance()
    .to(groupId)
    .emit("groupMessage", { groupId, message: message.toObject() });
}

/** Map a file's MIME type to the attachmentsV2 `type` discriminator the UI
 * uses (RichMessageDisplay renders images/videos/audio inline, everything
 * else as a document chip). */
function inferAttachmentType(
  mimeType: string
): "image" | "video" | "gif" | "audio" | "document" {
  if (!mimeType) return "document";
  if (mimeType === "image/gif") return "gif";
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("video/")) return "video";
  if (mimeType.startsWith("audio/")) return "audio";
  return "document";
}

async function verifyJWT(token: string): Promise<any> {
  try {
    const secret = process.env.JWT_SECRET as string;
    const decoded = await verify(token, secret, "HS256");
    // Single-purpose tokens (2FA challenge, native handoff) are not sessions.
    if ((decoded as { purpose?: unknown })?.purpose !== undefined) return null;
    // Same account-status gate as authMiddleware: these routes verify tokens
    // themselves, so a deactivated/deleted account's other devices kept
    // reading and sending group messages for the token's whole lifetime.
    const id = getUserIdFromJWT(decoded);
    if (!id || !(await isSessionAccountActive(String(id)))) return null;
    return decoded;
  } catch (error) {
    console.error("JWT verification error:", error);
    return null;
  }
}

function getUserIdFromJWT(decoded: any): string | null {
  return decoded?.userId || decoded?.id || null;
}

// Shared by sendMessage's two idempotent-retry paths (the pre-check, and the
// duplicate-key race it can still lose to — see both call sites' own
// comments below) — mirrors dmController.ts's findByClientMessageId exactly,
// keyed on groupId instead of conversationId. Populate calls match whatever
// sendMessage's own success response already populates, so a retried send
// gets back the identical shape as a fresh 201 would have.
async function findByClientMessageId(
  groupId: string,
  senderId: string,
  clientMessageId: string
) {
  return Message.findOne({ groupId, sender: senderId, clientMessageId })
    .populate("sender", "name profilePic")
    .populate({
      path: "replyTo",
      populate: { path: "sender", select: "name profilePic" },
    });
}

async function isUserAuthorized(
  groupId: string,
  userId: string
): Promise<{ isOwner: boolean; isAdmin: boolean; group: any }> {
  const group = await Group.findById(groupId);
  if (!group) {
    return { isOwner: false, isAdmin: false, group: null };
  }

  const isOwner = group.owner?.toString() === userId;
  const isAdmin = group.admins?.some((id: any) => id.toString() === userId);

  return { isOwner, isAdmin, group };
}

export const createGroup = async (c: Context) => {
  try {
    const token = c.req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return c.json({ error: "Unauthorized" }, 401);

    const decoded = await verifyJWT(token);
    if (!decoded) return c.json({ error: "Invalid token" }, 401);

    const body = await c.req.parseBody();
    const name = body.name as string;
    const memberIds = JSON.parse(
      (body.members || body.memberIds || "[]") as string
    );
    const iconFile = body.icon as File | undefined;

    if (!name || !Array.isArray(memberIds) || memberIds.length < 2) {
      return c.json({ error: "Need at least 2 members and a group name" }, 400);
    }

    const userId = decoded.id || decoded.userId;
    // Ids are validated (an invalid one threw inside the ObjectId cast — a
    // 500) and the size cap that addMembers enforces applies here too; the
    // member list was unbounded at creation.
    if (!memberIds.every((id: unknown) => typeof id === "string" && mongoose.Types.ObjectId.isValid(id))) {
      return c.json({ error: "Invalid member id" }, 400);
    }
    if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
      return c.json({ error: "Group name must be 1-100 characters" }, 400);
    }
    const allMembers = [...new Set([String(userId), ...memberIds])];

    if (allMembers.length < 2) {
      return c.json({ error: "Need at least 2 members" }, 400);
    }
    if (allMembers.length > MAX_GROUP_PARTICIPANTS) {
      return c.json({ error: `Groups can have at most ${MAX_GROUP_PARTICIPANTS} members` }, 400);
    }

    let iconUrl: string | undefined = undefined;

    if (iconFile && iconFile instanceof File) {
      try {
        const arrayBuffer = await iconFile.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);

        const uploadResult = await uploadOnCloudinary(buffer, {
          folder: "group-icons",
          resource_type: "image",
        });

        if (uploadResult?.secure_url) {
          iconUrl = uploadResult.secure_url;
        }
      } catch (error) {
        console.error("Error uploading group icon:", error);
      }
    }

    const group = new Group({
      name: name.trim(),
      icon: iconUrl,
      owner: new mongoose.Types.ObjectId(userId as string),
      admins: [new mongoose.Types.ObjectId(userId as string)],
      participants: allMembers.map((id) => new mongoose.Types.ObjectId(id)),
      messages: [],
      isGroupDM: true,
      isDisabled: false,
    });

    await group.save();
    await group.populate("participants", "name profilePic status");

    const io = getIoInstance();
    for (const memberId of allMembers) {
      io.to(memberId.toString()).emit("group-dm:created", {
        groupId: group._id,
        name: group.name,
        icon: group.icon,
        members: allMembers,
        owner: userId,
      });
    }

    return c.json(
      {
        success: true,
        group: group.toObject(),
        _id: group._id,
        groupId: group._id,
      },
      201
    );
  } catch (error) {
    console.error("Error creating group DM:", error);
    return c.json({ error: "Failed to create group DM" }, 500);
  }
};

export const addMembers = async (c: Context) => {
  try {
    const token = c.req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return c.json({ error: "Unauthorized" }, 401);

    const decoded = await verifyJWT(token);
    if (!decoded) return c.json({ error: "Invalid token" }, 401);

    const { groupId } = c.req.param();
    const { memberIds } = await c.req.json();

    if (!Array.isArray(memberIds) || memberIds.length === 0) {
      return c.json({ error: "No members provided" }, 400);
    }

    const userId = getUserIdFromJWT(decoded);
    if (!userId) {
      return c.json({ error: "Invalid token payload" }, 401);
    }

    const { isOwner, isAdmin, group } = await isUserAuthorized(groupId, userId);

    if (!group) {
      return c.json({ error: "Group not found" }, 404);
    }

    if (!isOwner && !isAdmin) {
      return c.json({ error: "Only owner and admins can add members" }, 403);
    }

    if (group.isDisabled) {
      return c.json({ error: "This group is disabled" }, 403);
    }

    const newMembers = memberIds.filter(
      (id: string) => !group.participants.some((p: any) => p.toString() === id)
    );

    if (newMembers.length === 0) {
      return c.json({ error: "Those users are already in the group" }, 400);
    }

    if (group.participants.length + newMembers.length > MAX_GROUP_PARTICIPANTS) {
      return c.json(
        { error: `Groups can have at most ${MAX_GROUP_PARTICIPANTS} members` },
        400
      );
    }

    group.participants.push(
      ...newMembers.map((id: string) => new mongoose.Types.ObjectId(id))
    );
    await group.save();

    await group.populate("participants", "name profilePic");

    // Notify every current participant (existing members' lists update; the
    // newly-added members — who were NOT in the group room — get the group
    // pushed into their sidebar via their personal room).
    notifyUsers(group.participants, "group-dm:members-added", {
      groupId,
      newMembers,
      allMembers: group.participants,
    });

    try {
      const addedUsers = group.participants.filter((p: any) =>
        newMembers.includes(p._id.toString())
      );
      await createGroupSystemMessage(
        groupId,
        "member_added",
        userId,
        addedUsers.map((u: any) => ({ id: u._id.toString(), name: u.name }))
      );

      // The system-message pill above only shows once the new member
      // actually opens the group — this is what tells them right away, the
      // same way a server's join-request/invite events already notify.
      //
      // Not awaited — the response doesn't include any of it. Sent in small
      // concurrent batches rather than all at once: a single add can bring in
      // up to MAX_GROUP_PARTICIPANTS members, and each notification is
      // several queries, which in one burst would queue every other request
      // on this instance behind them in the 50-connection pool.
      const io = getIoInstance();
      void (async () => {
        try {
          const actor = await User.findById(userId).select("name");
          const NOTIFY_BATCH = 10;
          for (let i = 0; i < addedUsers.length; i += NOTIFY_BATCH) {
            await Promise.all(
              addedUsers.slice(i, i + NOTIFY_BATCH).map(async (addedUser: any) => {
                const recipient = addedUser._id.toString();
                const notification = await createNotification({
                  recipient,
                  sender: userId,
                  type: "member_joined",
                  title: "Added to a group",
                  message: `${actor?.name || "Someone"} added you to "${group.name || "a group"}"`,
                  actionUrl: `/community/me?group=${groupId}`,
                  metadata: { groupId },
                });
                if (notification) sendNotificationViaSocket(io, recipient, notification);
              })
            );
          }
        } catch (err) {
          console.error("Failed to create group-add notifications:", err);
        }
      })();
    } catch (err) {
      console.error("Failed to create group system message/notification:", err);
    }

    return c.json({ success: true, group });
  } catch (error) {
    console.error("Error adding members:", error);
    return c.json({ error: "Failed to add members" }, 500);
  }
};

export const removeMember = async (c: Context) => {
  try {
    const token = c.req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return c.json({ error: "Unauthorized" }, 401);

    const decoded = await verifyJWT(token);
    if (!decoded) return c.json({ error: "Invalid token" }, 401);

    const { groupId, memberId } = c.req.param();

    const userId = getUserIdFromJWT(decoded);
    if (!userId) {
      return c.json({ error: "Invalid token payload" }, 401);
    }

    const { isOwner, isAdmin, group } = await isUserAuthorized(groupId, userId);

    if (!group) {
      return c.json({ error: "Group not found" }, 404);
    }

    if (!isOwner && !isAdmin) {
      return c.json({ error: "Only owner and admins can remove members" }, 403);
    }

    if (group.isDisabled) {
      return c.json({ error: "This group is disabled" }, 403);
    }

    if (memberId === userId) {
      return c.json(
        { error: "Use “Leave group” to remove yourself" },
        400
      );
    }

    if (memberId === group.owner?.toString()) {
      return c.json({ error: "The group owner can't be removed" }, 400);
    }

    const targetIsAdmin = group.admins?.some(
      (a: any) => a.toString() === memberId
    );
    // An admin can remove regular members, but only the owner can remove
    // another admin. (Owner removal is already blocked above.)
    if (targetIsAdmin && !isOwner) {
      return c.json({ error: "Only the owner can remove an admin" }, 403);
    }

    const wasMember = group.participants.some(
      (p: any) => p.toString() === memberId
    );
    if (!wasMember) {
      return c.json({ error: "That person isn't in this group" }, 404);
    }

    group.participants = group.participants.filter(
      (p: any) => p.toString() !== memberId
    );

    if (group.admins) {
      group.admins = group.admins.filter((a: any) => a.toString() !== memberId);
    }

    await group.save();
    await group.populate("participants", "name profilePic");

    // Remaining members' lists update; the removed member (no longer in the
    // group room) is told via their personal room so their own UI reacts.
    // ...which was only true after a reconnect: socket rooms aren't
    // re-checked, so the removed member kept receiving the group's messages
    // live. Pull their sockets out now.
    evictFromGroupRoom(getIoInstance(), groupId, String(memberId));
    notifyUsers(
      [...group.participants, memberId],
      "group-dm:member-removed",
      {
        groupId,
        removedMemberId: memberId,
        remainingMembers: group.participants,
      }
    );

    try {
      // The removed user is no longer in group.participants by this point
      // (filtered out above, before the populate() call) — fetched
      // separately since there's nowhere left to read their name from.
      const removedUser = await User.findById(memberId).select("name");
      await createGroupSystemMessage(groupId, "member_removed", userId, [
        { id: memberId, name: removedUser?.name || "A member" },
      ]);
    } catch (err) {
      console.error("Failed to create group system message:", err);
    }

    return c.json({ success: true, group });
  } catch (error) {
    console.error("Error removing member:", error);
    return c.json({ error: "Failed to remove member" }, 500);
  }
};

export const makeAdmin = async (c: Context) => {
  try {
    const token = c.req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return c.json({ error: "Unauthorized" }, 401);

    const decoded = await verifyJWT(token);
    if (!decoded) return c.json({ error: "Invalid token" }, 401);

    const { groupId, memberId } = c.req.param();

    const userId = getUserIdFromJWT(decoded);
    if (!userId) {
      return c.json({ error: "Invalid token payload" }, 401);
    }

    const { isOwner, group } = await isUserAuthorized(groupId, userId);

    if (!group) {
      return c.json({ error: "Group not found" }, 404);
    }

    if (!isOwner) {
      return c.json({ error: "Only owner can make admins" }, 403);
    }

    if (group.isDisabled) {
      return c.json({ error: "This group is disabled" }, 403);
    }

    const memberExists = group.participants.some(
      (p: any) => p.toString() === memberId
    );
    if (!memberExists) {
      return c.json({ error: "Member not found in group" }, 404);
    }

    if (group.admins?.some((a: any) => a.toString() === memberId)) {
      return c.json({ error: "Member is already an admin" }, 400);
    }

    group.admins.push(new mongoose.Types.ObjectId(memberId));
    await group.save();

    notifyUsers(group.participants, "group-dm:member-promoted", {
      groupId,
      memberId,
      promotedBy: userId,
    });

    return c.json({ success: true, group });
  } catch (error) {
    console.error("Error making admin:", error);
    return c.json({ error: "Failed to make admin" }, 500);
  }
};

export const removeAdmin = async (c: Context) => {
  try {
    const token = c.req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return c.json({ error: "Unauthorized" }, 401);

    const decoded = await verifyJWT(token);
    if (!decoded) return c.json({ error: "Invalid token" }, 401);

    const { groupId, memberId } = c.req.param();

    const userId = getUserIdFromJWT(decoded);
    if (!userId) {
      return c.json({ error: "Invalid token payload" }, 401);
    }

    const { isOwner, group } = await isUserAuthorized(groupId, userId);

    if (!group) {
      return c.json({ error: "Group not found" }, 404);
    }

    if (!isOwner) {
      return c.json({ error: "Only owner can remove admin role" }, 403);
    }

    if (group.isDisabled) {
      return c.json({ error: "This group is disabled" }, 403);
    }

    // The owner is always effectively an admin — don't let them be demoted
    // out of the admins list (keeps role state coherent).
    if (memberId === group.owner?.toString()) {
      return c.json({ error: "The group owner can't be demoted" }, 400);
    }

    if (group.admins) {
      group.admins = group.admins.filter((a: any) => a.toString() !== memberId);
      await group.save();
    }

    notifyUsers(group.participants, "group-dm:member-demoted", {
      groupId,
      memberId,
      demotedBy: userId,
    });

    return c.json({ success: true, group });
  } catch (error) {
    console.error("Error removing admin:", error);
    return c.json({ error: "Failed to remove admin" }, 500);
  }
};

export const leaveGroup = async (c: Context) => {
  try {
    const token = c.req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return c.json({ error: "Unauthorized" }, 401);

    const decoded = await verifyJWT(token);
    if (!decoded) return c.json({ error: "Invalid token" }, 401);

    const { groupId } = c.req.param();

    const userId = getUserIdFromJWT(decoded);
    if (!userId) {
      return c.json({ error: "Invalid token payload" }, 401);
    }

    const group = await Group.findById(groupId);
    if (!group) return c.json({ error: "Group not found" }, 404);

    if (group.owner?.toString() === userId) {
      return c.json(
        {
          error:
            "As the owner you can't leave — delete the group instead.",
        },
        400
      );
    }

    const wasMember = group.participants.some(
      (p: any) => p.toString() === userId
    );
    if (!wasMember) {
      return c.json({ error: "You're not a member of this group" }, 400);
    }

    group.participants = group.participants.filter(
      (p: any) => p.toString() !== userId
    );

    if (group.admins) {
      group.admins = group.admins.filter((a: any) => a.toString() !== userId);
    }

    await group.save();

    // Remaining members' lists update; the leaver's own sidebar drops the
    // group via their personal room (they've left the group room).
    evictFromGroupRoom(getIoInstance(), groupId, String(userId));
    notifyUsers([...group.participants, userId], "group-dm:member-left", {
      groupId,
      userId,
      remainingCount: group.participants.length,
    });

    try {
      const leftUser = await User.findById(userId).select("name");
      await createGroupSystemMessage(groupId, "member_left", userId, [
        { id: userId, name: leftUser?.name || "A member" },
      ]);
    } catch (err) {
      console.error("Failed to create group system message:", err);
    }

    return c.json({ success: true });
  } catch (error) {
    console.error("Error leaving group:", error);
    return c.json({ error: "Failed to leave group" }, 500);
  }
};

export const updateGroup = async (c: Context) => {
  try {
    const token = c.req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return c.json({ error: "Unauthorized" }, 401);

    const decoded = await verifyJWT(token);
    if (!decoded) return c.json({ error: "Invalid token" }, 401);

    const { groupId } = c.req.param();
    const { name, description, icon, isDisabled } = await c.req.json();

    const userId = getUserIdFromJWT(decoded);
    if (!userId) {
      return c.json({ error: "Invalid token payload" }, 401);
    }

    const { isOwner, isAdmin, group } = await isUserAuthorized(groupId, userId);

    if (!group) {
      return c.json({ error: "Group not found" }, 404);
    }

    if (!isOwner && !isAdmin) {
      return c.json({ error: "Only owner and admins can update group" }, 403);
    }

    if (isDisabled !== undefined && !isOwner) {
      return c.json({ error: "Only owner can disable/enable group" }, 403);
    }

    if (name !== undefined) {
      const trimmed = name.trim();
      if (!trimmed) {
        return c.json({ error: "Group name can't be empty" }, 400);
      }
      group.name = trimmed;
    }
    if (description !== undefined) group.description = description;
    if (icon !== undefined) group.icon = icon;
    if (isDisabled !== undefined) group.isDisabled = isDisabled;

    await group.save();

    notifyUsers(group.participants, "group-dm:updated", {
      groupId,
      name: group.name,
      description: group.description,
      icon: group.icon,
      isDisabled: group.isDisabled,
      updatedBy: userId,
    });

    return c.json({ success: true, group });
  } catch (error) {
    console.error("Error updating group:", error);
    return c.json({ error: "Failed to update group" }, 500);
  }
};

export const deleteGroup = async (c: Context) => {
  try {
    const token = c.req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return c.json({ error: "Unauthorized" }, 401);

    const decoded = await verifyJWT(token);
    if (!decoded) return c.json({ error: "Invalid token" }, 401);

    const { groupId } = c.req.param();

    const userId = getUserIdFromJWT(decoded);
    if (!userId) {
      return c.json({ error: "Invalid token payload" }, 401);
    }

    const group = await Group.findById(groupId);
    if (!group) return c.json({ error: "Group not found" }, 404);

    if (group.owner?.toString() !== userId) {
      return c.json({ error: "Only the group owner can delete the group" }, 403);
    }

    // Capture the recipient set BEFORE deletion — after findByIdAndDelete the
    // participants are gone, and members who don't have the group open aren't
    // in the group room, so we fan out to each one's personal room.
    const recipients = [...group.participants];

    await Message.deleteMany({ groupId });
    await Group.findByIdAndDelete(groupId);

    // Best-effort — the Mongo deletes have already committed either way; a
    // failure here only means this group's messages keep surfacing through
    // search/the assistant a while longer.
    if (isChatServiceEnabled()) {
      void forwardDeleteContent("group", groupId);
    }

    notifyUsers(recipients, "group-dm:deleted", { groupId });

    return c.json({ success: true });
  } catch (error) {
    console.error("Error deleting group:", error);
    return c.json({ error: "Failed to delete group" }, 500);
  }
};

export const getGroupMembers = async (c: Context) => {
  try {
    const token = c.req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return c.json({ error: "Unauthorized" }, 401);

    const decoded = await verifyJWT(token);
    if (!decoded) return c.json({ error: "Invalid token" }, 401);

    const { groupId } = c.req.param();

    const userId = getUserIdFromJWT(decoded);
    if (!userId) return c.json({ error: "Invalid token payload" }, 401);

    const group = await Group.findById(groupId).populate(
      "participants",
      "name username profilePic status"
    );

    if (!group) return c.json({ error: "Group not found" }, 404);

    // Membership check — only participants (or the owner) may read the member
    // list. Previously any authenticated user could enumerate any group's
    // members by id. (Members' emails are no longer included at all.)
    const isMember =
      group.owner?.toString() === userId ||
      (group.participants as any[]).some((p) => p._id.toString() === userId);
    if (!isMember) {
      return c.json({ error: "You are not a member of this group" }, 403);
    }

    const members = (group.participants as any[]).map((p) => ({
      _id: p._id,
      name: p.name,
      username: p.username ?? "",
      profilePic: p.profilePic,
      status: p.status,
      isOwner: p._id.toString() === group.owner?.toString(),
      isAdmin: group.admins?.some(
        (a: any) => a.toString() === p._id.toString()
      ),
    }));

    return c.json({ success: true, members, isDisabled: group.isDisabled });
  } catch (error) {
    console.error("Error fetching members:", error);
    return c.json({ error: "Failed to fetch members" }, 500);
  }
};

async function migrateConversationToGroup(conversationId: string) {
  try {
    const existingGroup = await Group.findById(conversationId);
    if (existingGroup) return existingGroup;

    const conversation = await Conversation.findById(conversationId).populate(
      "participants"
    );
    if (!conversation) return null;

    if (!conversation.participants || conversation.participants.length < 2) {
      return null;
    }

    const firstParticipant = (conversation.participants as any)[0];
    const group = new Group({
      _id: conversationId,
      name: `Group - ${conversation.participants.length} members`,
      icon: "https://res.cloudinary.com/dv4wxcduy/image/upload/v1234567890/default-group-icon.png",
      owner: firstParticipant._id,
      admins: [firstParticipant._id],
      participants: conversation.participants.map((p: any) => p._id),
      messages: [],
      isGroupDM: true,
      isDisabled: false,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
    });

    await group.save();
    console.log(
      `[Migration] Converted Conversation ${conversationId} to Group`
    );
    return group;
  } catch (error) {
    console.error(
      `[Migration] Error migrating conversation ${conversationId}:`,
      error
    );
    return null;
  }
}

export const getUserGroups = async (c: Context) => {
  try {
    const token = c.req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return c.json({ error: "Unauthorized" }, 401);

    const decoded = await verifyJWT(token);
    if (!decoded) return c.json({ error: "Invalid token" }, 401);

    const userId = decoded.userId || decoded.id;
    if (!userId) {
      return c.json({ error: "Invalid token payload" }, 401);
    }

    const userObjectId = new mongoose.Types.ObjectId(userId as string);

    const [allGroups, lock] = await Promise.all([
      Group.find({
        participants: userObjectId,
        isGroupDM: true,
      })
        .populate("participants", "name profilePic")
        .populate("owner", "name profilePic")
        .sort({ updatedAt: -1 }),
      loadChatLock(String(userId)),
    ]);

    // Locked groups are left out — or, with a chat-lock token and ?locked=1,
    // they're the only ones listed (see lib/chatLock.ts).
    const scope = listScope(c, String(userId), lock);
    if (scope === null) {
      return c.json({ error: "Enter your secret code again.", code: "LOCK_TOKEN_REQUIRED" }, 403);
    }
    const groups = allGroups.filter((g) => lock.groups.has(g._id.toString()) === (scope === "locked"));

    return c.json({ success: true, groups });
  } catch (error) {
    console.error("Error fetching user groups:", error);
    return c.json({ error: "Failed to fetch groups" }, 500);
  }
};

async function getGroupOrConversation(groupId: string) {
  const groupDoc = await Group.findById(groupId);
  if (groupDoc) return { source: "group", doc: groupDoc };

  const convDoc = await Conversation.findById(groupId).populate("participants");
  if (
    convDoc &&
    Array.isArray((convDoc as any).participants) &&
    (convDoc as any).participants.length >= 2
  ) {
    const migrated = await migrateConversationToGroup(groupId);
    if (migrated) {
      return { source: "migrated", doc: migrated };
    }
  }

  return { source: null, doc: null };
}

export const getGroup = async (c: Context) => {
  try {
    // Auth + membership required. This endpoint returns participants' emails
    // and the last 50 messages; it previously had NO token check at all, so
    // anyone who knew/guessed a groupId could read all of it (IDOR).
    const token = c.req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return c.json({ error: "Unauthorized" }, 401);

    const decoded = await verifyJWT(token);
    if (!decoded) return c.json({ error: "Invalid token" }, 401);

    const userId = getUserIdFromJWT(decoded);
    if (!userId) return c.json({ error: "Invalid token payload" }, 401);

    const { groupId } = c.req.param();

    if (!mongoose.Types.ObjectId.isValid(groupId)) {
      return c.json({ error: "Invalid group ID" }, 400);
    }

    const { source, doc: group } = await getGroupOrConversation(groupId);

    if (!group) return c.json({ error: "Group not found" }, 404);

    // participants are raw ObjectIds at this point (populate happens below).
    const isMember =
      group.owner?.toString() === userId ||
      (group.participants as any[]).some((p) => p.toString() === userId);
    if (!isMember) {
      return c.json({ error: "You are not a member of this group" }, 403);
    }

    if (source === "group" || source === "migrated") {
      // Both populates (one call — Mongoose runs the paths concurrently) and
      // the message preview are independent once membership is confirmed, so
      // they go out together instead of as three sequential steps.
      const [, messages] = await Promise.all([
        group.populate([
          { path: "participants", select: "name profilePic status" },
          { path: "owner", select: "name profilePic" },
        ]),
        // Excludes messages this user has "for-me" deleted from their own
        // view — same filter getGroupMessages applies; without it this
        // embedded preview would leak a hidden message's content back to the
        // very user who hid it.
        Message.find({ groupId: group._id, deletedFor: { $ne: userId } })
          .sort({ createdAt: -1 })
          .limit(50)
          .populate("sender", "name profilePic")
          .lean(),
      ]);
      return c.json({ success: true, group: { ...group.toObject(), messages } });
    }

    return c.json({ success: true, group });
  } catch (error) {
    console.error("Error fetching group:", error);
    return c.json({ error: "Failed to fetch group" }, 500);
  }
};

export const sendMessage = async (c: Context) => {
  try {
    const token = c.req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return c.json({ error: "Unauthorized" }, 401);

    const decoded = await verifyJWT(token);
    if (!decoded) return c.json({ error: "Invalid token" }, 401);

    const { groupId } = c.req.param();

    let content = "";
    let replyTo: string | null = null;
    // Idempotency key (see findByClientMessageId's own comment below) — read
    // from BOTH parsing branches further down, alongside content/replyTo.
    let clientMessageId: string | undefined;
    // Attachments are stored as attachmentsV2 (the shape the whole app
    // renders — see MessageBubble/RichMessageDisplay and dmController). The
    // group send path previously wrote a single `fileUrl` string, which no
    // renderer reads, so uploaded images/files never showed.
    const attachmentsV2: Array<Record<string, unknown>> = [];

    const contentType = c.req.header("content-type") || "";

    const addUrlAttachments = (body: any) => {
      if (body?.gifUrl) {
        attachmentsV2.push({
          url: body.gifUrl,
          type: "gif",
          mimeType: "image/gif",
        });
      }
      if (Array.isArray(body?.attachments)) {
        for (const a of body.attachments) if (isAcceptableClientAttachment(a)) attachmentsV2.push(a);
      }
    };

    if (contentType.includes("multipart/form-data")) {
      // { all: true } so multiple files sent under the same "attachments"
      // field arrive as an array rather than just the last one.
      const body = await c.req.parseBody({ all: true });
      content = (body.content as string) || "";
      replyTo = (body.replyTo as string) || null;
      clientMessageId = (body.clientMessageId as string) || undefined;

      const raw = body.attachments;
      const files = Array.isArray(raw) ? raw : raw ? [raw] : [];
      // Uploaded concurrently rather than one after another; results keep
      // the order the files were attached, and a failed upload is still
      // logged and skipped without failing the send.
      const uploaded = await Promise.all(
        files.map(async (f) => {
          if (!(f instanceof File)) return null;
          try {
            const buffer = Buffer.from(await f.arrayBuffer());
            const attachmentType = inferAttachmentType(f.type);
            const uploadResult = await uploadOnCloudinary(buffer, {
              folder: "group-messages",
              resource_type: getCloudinaryResourceType(attachmentType),
            });
            const url = uploadResult?.secure_url || uploadResult?.url;
            return url
              ? {
                  url,
                  type: attachmentType,
                  fileName: f.name,
                  fileSize: f.size,
                  mimeType: f.type,
                }
              : null;
          } catch (error) {
            console.error("Error uploading group attachment:", error);
            return null;
          }
        })
      );
      for (const attachment of uploaded) {
        if (attachment) attachmentsV2.push(attachment);
      }
    } else {
      // JSON (plain text, gifs/stickers, or pre-uploaded attachment metadata).
      try {
        const body = await c.req.json();
        content = body.content || "";
        replyTo = body.replyTo || null;
        clientMessageId = body.clientMessageId || undefined;
        addUrlAttachments(body);
      } catch {
        const body = await c.req.parseBody({ all: true });
        content = (body.content as string) || "";
      }
    }

    if (!content && attachmentsV2.length === 0) {
      return c.json({ error: "Message content is required" }, 400);
    }

    const userId = getUserIdFromJWT(decoded);
    if (!userId) {
      return c.json({ error: "Invalid token payload" }, 401);
    }

    if (!mongoose.Types.ObjectId.isValid(groupId)) {
      return c.json({ error: "Invalid group ID" }, 400);
    }

    // Built once, with the same construction the insert has always used,
    // so the prefetch below reads exactly the message the new one will
    // reference (a raw value can pass isValid yet be rejected by a query
    // cast — e.g. a JSON number).
    const replyToId =
      replyTo && mongoose.Types.ObjectId.isValid(replyTo)
        ? new mongoose.Types.ObjectId(replyTo)
        : null;

    // Every read the send needs is independent of the others — the
    // membership read, the idempotency pre-check, and the two docs the new
    // message gets populated with (the sender is the requester; the
    // replied-to message's id is known up front) — so they're issued together
    // instead of as a serial chain around the insert. The gates below still
    // run in their original order. The other three are deferred (see
    // lib/deferFailure.ts) — each surfaces its result, or its failure, only
    // where the old code ran it: the pre-check after the membership/disabled
    // gates (clientMessageId is raw client input, so its cast can fail), the
    // populate docs after the save.
    const [group, readExisting, readSender, readReplyTo] = await Promise.all([
      Group.findById(groupId),
      // A client retrying a send whose OWN response it never received (a
      // client-side timeout/abort on a request that had actually already
      // succeeded server-side) would otherwise post the same message twice —
      // mirrors dmController.ts's createDm pre-check exactly, keyed on groupId.
      deferFailure(
        clientMessageId
          ? findByClientMessageId(groupId, userId, clientMessageId)
          : Promise.resolve(null)
      ),
      deferFailure(User.findById(userId).select("name profilePic")),
      deferFailure(
        replyToId
          ? Message.findById(replyToId)
              .populate("sender", "name profilePic")
              
          : Promise.resolve(undefined)
      ),
    ]);
    if (!group) return c.json({ error: "Group not found" }, 404);

    const isParticipant = group.participants.some(
      (p: any) => p.toString() === userId
    );
    if (!isParticipant && group.owner?.toString() !== userId) {
      return c.json({ error: "Not a member of this group" }, 403);
    }

    if (group.isDisabled) {
      return c.json({ error: "This group is disabled" }, 403);
    }

    const existing = readExisting();
    if (existing) return c.json({ success: true, message: existing.toObject() }, 200);

    let message;
    try {
      message = new Message({
        sender: new mongoose.Types.ObjectId(userId as string),
        content: content || "",
        attachmentsV2,
        groupId: new mongoose.Types.ObjectId(groupId),
        createdAt: new Date(),
        replyTo: replyToId ?? undefined,
        ...(clientMessageId ? { clientMessageId } : {}),
      });

      await message.save();
    } catch (err) {
      // Lost a race against a concurrent identical retry (both passed the
      // pre-check above before either had inserted) — the Message model's
      // sparse unique index on {groupId, sender, clientMessageId} is what
      // actually makes this safe: whichever insert lands second fails with
      // E11000 instead of creating a duplicate. The OTHER one already did
      // everything (socket emit, notification) a genuine new message needs,
      // so just return what it created.
      //
      // Known limitation, not fixed here: the multipart branch above uploads
      // any file attachments BEFORE this point, so a retried multipart send
      // that hits this race would still re-upload the raw file even though
      // the resulting message correctly dedupes below — this mobile client
      // never actually sends multipart to this endpoint (attachments are
      // pre-uploaded via messageActionsApi.ts's uploadMessageAttachment), so
      // this is a real but unexercised gap.
      if (clientMessageId && (err as { code?: number })?.code === 11000) {
        const existing = await findByClientMessageId(groupId, userId, clientMessageId);
        if (existing) return c.json({ success: true, message: existing.toObject() }, 200);
      }
      throw err;
    }

    // Populated in memory with the docs read up front, instead of a populate
    // after the save (one more round trip, two for a reply's nested sender).
    // Assigning a document of the ref'd model marks the path populated, so
    // toObject() yields exactly what that populate did — including null for
    // a sender or replied-to message that no longer exists.
    message.set("sender", readSender());
    if (replyToId) message.set("replyTo", readReplyTo());

    const io = getIoInstance();
    io.to(groupId).emit("groupMessage", {
      groupId,
      message: message.toObject(),
    });
    // Grey double tick right away for members whose app is connected.
    void markGroupDeliveredToOnline(io, {
      groupId,
      messageId: message._id,
      senderId: userId,
      memberIds: group.participants.map((p: any) => p.toString()),
    });

    // Same gap as 1:1 DMs (see dmController.ts's createDm) — group messages
    // only ever reached an open, connected socket; a backgrounded/closed app
    // got nothing. No per-group mute setting exists (only mutedServers/
    // mutedConversations), so this only respects the recipient's global
    // notifications.level opt-out.
    //
    // Fire-and-forget, and fanned out with Promise.all rather than a
    // sequential loop — this was the single largest source of send latency in
    // the whole app. createNotification does ~3 sequential DB round trips of
    // its own (block-check, Notification.create, populated findById), and this
    // previously ran that entire chain SEQUENTIALLY, once per group member,
    // with the response blocked behind all of it: an N-member group paid
    // 3 x N sequential round trips before the sender's own send request could
    // return. Nothing in the 201 response body depends on any of it. Matches
    // the `void createNotification(...)` treatment createDm already gives the
    // identical 1:1 case; createNotification catches all its own errors and
    // resolves to null on failure, so this can't produce an unhandled
    // rejection (the outer try/catch stays for the User.find above it).
    void (async () => {
      try {
        const senderName = (message.sender as any)?.name || "Someone";
        const snippet = content
          ? String(content).slice(0, 140)
          : attachmentsV2.length > 0
            ? "📎 Sent an attachment"
            : "";
        const recipientIds = group.participants
          .map((p: any) => p.toString())
          .filter((id: string) => id !== userId);
        const recipients = await User.find({
          _id: { $in: recipientIds },
        }).select("settings.notifications.level chatLock.groups");
        await Promise.all(
          recipients.map(async (recipient) => {
            const level =
              (recipient as any).settings?.notifications?.level || "all";
            if (level === "none") {
              await requestSilentDelivery(recipient._id.toString(), { groupId });
              return;
            }
            // A group this member locked: no group name, sender or preview.
            const locked = ((recipient as any).chatLock?.groups ?? []).some(
              (g: any) => g?.toString() === groupId
            );
            const notification = await createNotification({
              recipient: recipient._id.toString(),
              sender: userId,
              type: "group_message",
              title: locked ? LOCKED_CHAT_NOTIFICATION.title : `${senderName} in ${group.name}`,
              message: locked ? LOCKED_CHAT_NOTIFICATION.message : snippet,
              metadata: locked ? { lockedChat: true, groupId } : { groupId, messageId: message._id.toString() },
              actionUrl: locked
                ? `${getPublicWebUrl()}/community/me`
                : `${getPublicWebUrl()}/community/me?group=${groupId}`,
            });
            if (notification)
              sendNotificationViaSocket(io, recipient._id.toString(), notification);
          })
        );
      } catch (err) {
        console.error("Failed to create group message notifications:", err);
      }
    })();

    // Deliberately NOT calling CacheInvalidator.invalidateGroup here. Verified
    // dead work: app.ts's cache skip-list permanently excludes every
    // `/api/v1/dm/groups/` route (socket provides liveness — see that list's
    // own comment), so nothing under that prefix is ever written to the cache,
    // and invalidateGroup's two patterns (`.../dm/groups/${groupId}*` and
    // `.../dm/groups/my-groups*`) can only ever match zero keys. It was not
    // free, though: cache.delPattern (lib/redis.ts) implements each pattern as
    // a full SCAN loop that walks the ENTIRE Redis keyspace — MATCH filters
    // what SCAN returns, it does not let SCAN skip non-matching keys — so this
    // cost a keyspace-proportional burst of round trips, awaited, in front of
    // every group message's response, to delete nothing. Same reasoning (and
    // the same fix) as dmController.ts's createDm and its invalidateAfterDM.
    return c.json({ success: true, message: message.toObject() }, 201);
  } catch (error) {
    console.error("Error sending message:", error);
    return c.json({ error: "Failed to send message" }, 500);
  }
};

const editGroupMessage = async (c: Context) => {
  try {
    const token = c.req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return c.json({ error: "Unauthorized" }, 401);
    const decoded = await verifyJWT(token);
    if (!decoded) return c.json({ error: "Invalid token" }, 401);
    const userId = getUserIdFromJWT(decoded);
    if (!userId) return c.json({ error: "Invalid token payload" }, 401);
    const { groupId, messageId } = c.req.param();
    const { content } = await c.req.json();

    if (!content || !content.trim()) {
      return c.json({ error: "Message content cannot be empty" }, 400);
    }

    // Both reads key off route params, so they're issued together; the
    // checks still run in their original order before anything is written,
    // and a failed message read (e.g. a malformed id) only surfaces after
    // them. Only the membership fields are read from the group.
    const [group, readMessage] = await Promise.all([
      Group.findById(groupId).select("participants owner").lean(),
      deferFailure(Message.findById(messageId)),
    ]);
    if (!group) return c.json({ error: "Group not found" }, 404);

    const isParticipant = (group.participants ?? []).some(
      (p: any) => p.toString() === userId
    );
    if (!isParticipant && group.owner?.toString() !== userId) {
      return c.json({ error: "Not a member of this group" }, 403);
    }

    const message = readMessage();
    if (!message) return c.json({ error: "Message not found" }, 404);
    // groupId/messageId are independent route params — without this, editing
    // your OWN message id would succeed even if that message actually lives
    // in a different group/DM/channel than the one named in the URL,
    // mutating it there and broadcasting/invalidating the WRONG room.
    if (message.groupId?.toString() !== groupId) {
      return c.json({ error: "Message not found" }, 404);
    }

    if (message.sender.toString() !== userId) {
      return c.json({ error: "You can only edit your own messages" }, 403);
    }

    message.content = content.trim();
    message.edited = true;
    await message.save();

    // One populate call: on a saved document each `await doc.populate()`
    // runs its own query, so two calls were two sequential round trips.
    await message.populate([
      { path: "sender", select: "name profilePic" },
      {
        path: "replyTo",
        populate: { path: "sender", select: "name profilePic" },
      },
      // Same shape as getGroupMessages — an edit replaces the client's copy,
      // so bare-id receipts here wiped the ones it had.
      { path: "readBy.user", select: "name profilePic" },
    ]);

    const updated = withPopulatedReaders(message.toObject());
    const io = getIoInstance();
    io.to(groupId).emit("messageUpdated", updated);

    await CacheInvalidator.invalidateGroup(groupId);
    return c.json({ success: true, message: updated }, 200);
  } catch (error) {
    console.error("Error editing message:", error);
    return c.json({ error: "Failed to edit message" }, 500);
  }
};

const deleteGroupMessage = async (c: Context) => {
  try {
    const token = c.req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return c.json({ error: "Unauthorized" }, 401);
    const decoded = await verifyJWT(token);
    if (!decoded) return c.json({ error: "Invalid token" }, 401);
    const userId = getUserIdFromJWT(decoded);
    if (!userId) return c.json({ error: "Invalid token payload" }, 401);
    const { groupId, messageId } = c.req.param();
    // Same DELETE-with-JSON-body pattern messageController.ts's channel
    // deleteMessage already uses — a body-less DELETE (every caller before
    // this pass) parses to {} and falls through to the unchanged hard-delete
    // path below.
    const { deleteType } = await c.req.json().catch(() => ({}));

    // Both reads key off route params, so they're issued together; the
    // checks still run in their original order before anything is written,
    // and a failed message read (e.g. a malformed id) only surfaces after
    // them. Only the membership fields are read from the group.
    const [group, readMessage] = await Promise.all([
      Group.findById(groupId).select("participants owner admins").lean(),
      deferFailure(Message.findById(messageId)),
    ]);
    if (!group) return c.json({ error: "Group not found" }, 404);

    const isParticipant = (group.participants ?? []).some(
      (p: any) => p.toString() === userId
    );
    const isOwner = group.owner?.toString() === userId;
    const isAdmin = group.admins?.some((a: any) => a.toString() === userId);

    if (!isParticipant && !isOwner) {
      return c.json({ error: "Not a member of this group" }, 403);
    }

    const message = readMessage();
    if (!message) return c.json({ error: "Message not found" }, 404);
    // groupId and messageId are independent route params — without this,
    // isOwner/isAdmin/isParticipant above (computed against the URL's
    // groupId) would authorize acting on a message that belongs to a
    // COMPLETELY UNRELATED group/DM/channel: anyone who owns/admins any
    // group at all could hard-delete any message anywhere by pairing their
    // own group's id with someone else's messageId. Message not belonging
    // to this group is indistinguishable from it not existing, from this
    // route's point of view.
    if (message.groupId?.toString() !== groupId) {
      return c.json({ error: "Message not found" }, 404);
    }

    // "for-me" hides the message from just the acting user's own view — any
    // member may do this to any message, sender or not (mirrors dmController
    // .ts's/messageController.ts's identical "for-me" semantics) — so this
    // branches BEFORE the self-delete/owner/admin authorization check below,
    // which only ever gated the hard-delete ("for-everyone", the only mode
    // that existed before this pass) path.
    if (deleteType === "for-me") {
      if (!message.deletedFor) message.deletedFor = [];
      if (!message.deletedFor.some((id: any) => id.toString() === userId)) {
        message.deletedFor.push(new mongoose.Types.ObjectId(userId));
      }
      await message.save();

      const io = getIoInstance();
      io.to(userId).emit("messageDeletedForMe", { messageId, type: "for-me" });

      return c.json({ success: true, messageId }, 200);
    }

    const isSelfDelete = message.sender.toString() === userId;
    if (!isSelfDelete && !isOwner && !isAdmin) {
      return c.json({ error: "Not authorized to delete this message" }, 403);
    }

    // Only gates deleting your own message. An owner/admin removing someone
    // ELSE's message is moderation, not the sender reconsidering something
    // they said — that should stay available regardless of age.
    if (
      isSelfDelete &&
      Date.now() - message.createdAt.getTime() > DELETE_WINDOW_MS
    ) {
      return c.json(
        { error: "This message is too old to delete" },
        403
      );
    }

    await Message.findByIdAndDelete(messageId);

    // This path (deleteType absent or "for-everyone") is always a genuine
    // hard delete — a real removal, not a tombstone-in-place like DM/
    // channel's "for-everyone" — so unlike those, there's no chunker-quirk
    // risk in forwarding a delete here.
    if (isChatServiceEnabled()) {
      void forwardDeleteContent("source", messageId, "message");
    }

    const io = getIoInstance();
    io.to(groupId).emit("messageDeleted", messageId);

    await CacheInvalidator.invalidateGroup(groupId);
    return c.json({ success: true, messageId }, 200);
  } catch (error) {
    console.error("Error deleting message:", error);
    return c.json({ error: "Failed to delete message" }, 500);
  }
};

const toggleGroupReaction = async (c: Context) => {
  try {
    const token = c.req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return c.json({ error: "Unauthorized" }, 401);
    const decoded = await verifyJWT(token);
    if (!decoded) return c.json({ error: "Invalid token" }, 401);
    const authUserId = getUserIdFromJWT(decoded);
    if (!authUserId) return c.json({ error: "Invalid token payload" }, 401);
    const { groupId, messageId } = c.req.param();
    const { emoji } = await c.req.json();

    if (!emoji) {
      return c.json({ error: "Emoji is required" }, 400);
    }

    // Both reads key off route params, so they're issued together; the
    // checks still run in their original order before anything is written,
    // and a failed message read (e.g. a malformed id) only surfaces after
    // them. Only the membership fields are read from the group.
    const [group, readMessage] = await Promise.all([
      Group.findById(groupId).select("participants owner").lean(),
      deferFailure(Message.findById(messageId)),
    ]);
    if (!group) return c.json({ error: "Group not found" }, 404);

    const isParticipant = (group.participants ?? []).some(
      (p: any) => p.toString() === authUserId
    );
    if (!isParticipant && group.owner?.toString() !== authUserId) {
      return c.json({ error: "Not a member of this group" }, 403);
    }

    const message = readMessage();
    if (!message) return c.json({ error: "Message not found" }, 404);
    // groupId/messageId are independent route params — without this, a
    // member of THIS group could toggle a reaction on a message that
    // actually belongs to a different group/DM/channel entirely, polluting
    // that message's reactions for whoever legitimately sees it there.
    if (message.groupId?.toString() !== groupId) {
      return c.json({ error: "Message not found" }, 404);
    }

    const userObjectId = new mongoose.Types.ObjectId(authUserId);

    const reactionIndex = message.reactions.findIndex((r) => r.emoji === emoji);

    if (reactionIndex > -1) {
      const hasReacted = message.reactions[reactionIndex].users.some(
        (u) => u.toString() === userObjectId.toString()
      );

      if (hasReacted) {
        message.reactions[reactionIndex].users = message.reactions[
          reactionIndex
        ].users.filter((u) => u.toString() !== userObjectId.toString());

        if (message.reactions[reactionIndex].users.length === 0) {
          message.reactions.splice(reactionIndex, 1);
        }
      } else {
        message.reactions.forEach((reaction) => {
          reaction.users = reaction.users.filter(
            (u) => u.toString() !== userObjectId.toString()
          );
        });
        message.reactions = message.reactions.filter((r) => r.users.length > 0);

        message.reactions[reactionIndex].users.push(userObjectId);
      }
    } else {
      message.reactions.forEach((reaction) => {
        reaction.users = reaction.users.filter(
          (u) => u.toString() !== userObjectId.toString()
        );
      });
      message.reactions = message.reactions.filter((r) => r.users.length > 0);

      message.reactions.push({
        emoji,
        users: [userObjectId],
      });
    }

    await message.save();

    const io = getIoInstance();
    io.to(groupId).emit("reactionUpdated", {
      messageId,
      reactions: message.reactions,
    });

    return c.json({ success: true, reactions: message.reactions }, 200);
  } catch (error) {
    console.error("Error toggling reaction:", error);
    return c.json({ error: "Failed to toggle reaction" }, 500);
  }
};

/**
 * Marks every message in a group as delivered to the calling user — called
 * when their client opens the group chat. Mirrors markMessagesAsRead's exact
 * per-message emit pattern (featureController.ts) so a group message's
 * sender learns about delivery through the same "message:delivered" channel
 * their personal room already receives, just keyed to their own room instead
 * of a new one. Unlike 1:1 DMs (a single conversation-level lastDeliveredAt
 * high-water-mark), a group has multiple recipients, so delivery has to be
 * tracked per-message (deliveredTo) to know when ALL of them have it.
 */
export const markGroupDelivered = async (c: Context) => {
  try {
    const token = c.req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return c.json({ error: "Unauthorized" }, 401);
    const decoded = await verifyJWT(token);
    if (!decoded) return c.json({ error: "Invalid token" }, 401);
    const userId = getUserIdFromJWT(decoded);
    if (!userId) return c.json({ error: "Invalid token payload" }, 401);

    const { groupId } = c.req.param();
    if (!mongoose.Types.ObjectId.isValid(groupId)) {
      return c.json({ error: "Invalid group ID" }, 400);
    }

    // Membership is checked BEFORE the message read here, unlike the other
    // group reads: that read is unbounded (every message not yet delivered
    // to the caller — for a non-member, nearly the whole history), so it
    // must never run for someone who isn't in the group.
    const group = await Group.findById(groupId).select("participants owner").lean();
    if (!group) return c.json({ error: "Group not found" }, 404);

    const isMember =
      group.owner?.toString() === userId ||
      (group.participants ?? []).some((p: any) => p.toString() === userId);
    if (!isMember) {
      return c.json({ error: "Not a member of this group" }, 403);
    }

    const userObjectId = new mongoose.Types.ObjectId(userId);

    // Only messages from OTHER senders, not already delivered to this user —
    // own messages don't need a self-delivery ack, and this keeps the update
    // (and the resulting emits) limited to what actually changed.
    const undelivered = await Message.find({
      groupId: group._id,
      sender: { $ne: userObjectId },
      deliveredTo: { $ne: userObjectId },
    })
      .select("_id sender")
      .lean();

    if (undelivered.length === 0) {
      return c.json({ success: true, count: 0 }, 200);
    }

    await Message.updateMany(
      { _id: { $in: undelivered.map((m) => m._id) } },
      { $addToSet: { deliveredTo: userObjectId } }
    );

    const io = getIoInstance();
    for (const msg of undelivered) {
      if (!msg.sender) continue;
      io.to(msg.sender.toString()).emit("message:delivered", {
        groupId,
        messageId: msg._id,
        userId,
      });
    }

    return c.json({ success: true, count: undelivered.length }, 200);
  } catch (error) {
    console.error("Error marking group messages delivered:", error);
    return c.json({ error: "Failed to mark messages delivered" }, 500);
  }
};

// After populating `readBy.user`: drops receipts whose reader came back null
// (a deleted account, or a legacy entry saved with no user at all) — both
// clients read `r.user._id` straight off every receipt.
function withPopulatedReaders<T extends { readBy?: Array<{ user?: unknown } | null | undefined> }>(
  message: T
): T {
  if (!message.readBy?.length) return message;
  const readBy = message.readBy.filter((r) => r?.user != null);
  return readBy.length === message.readBy.length ? message : { ...message, readBy };
}

export const getGroupMessages = async (c: Context) => {
  try {
    const token = c.req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return c.json({ error: "Unauthorized" }, 401);

    const decoded = await verifyJWT(token);
    if (!decoded) return c.json({ error: "Invalid token" }, 401);

    const { groupId } = c.req.param();
    // clampInt: a non-numeric ?limit= used to become NaN and a 500.
    const limit = clampInt(c.req.query("limit"), 30, 1, 100);
    // Cursor for "load older": a message _id; we return the page of messages
    // strictly older than it. Absent → the newest page. This is what powers
    // WhatsApp-style scroll-up loading (open on the newest, page backwards),
    // replacing the old page/skip model that opened on the OLDEST messages.
    const before = c.req.query("before");

    if (!mongoose.Types.ObjectId.isValid(groupId)) {
      return c.json({ error: "Invalid group ID" }, 400);
    }

    const userId = getUserIdFromJWT(decoded);
    if (!userId) return c.json({ error: "Invalid token payload" }, 401);

    // Excludes messages this user has "for-me" deleted from their own view —
    // mirrors dmController.ts's getDm / messageController.ts's
    // getMessagesByChannelId, which already apply this same filter.
    const query: Record<string, unknown> = {
      groupId: new mongoose.Types.ObjectId(groupId),
      deletedFor: { $ne: userId },
    };
    if (before && mongoose.Types.ObjectId.isValid(before)) {
      query._id = { $lt: new mongoose.Types.ObjectId(before) };
    }

    // The page only needs the route param, so it's fetched alongside the
    // membership read instead of after it — and never returned unless the
    // membership check below passes.
    //
    // Fetch newest-first (limit + 1 to detect more), then hand back in
    // chronological order so the client can append the page above what it
    // already has. _id is monotonic with creation time, so it doubles as the
    // sort key and the cursor (matches the 1:1 DM getDm pattern).
    const [group, rows] = await Promise.all([
      Group.findById(groupId).select("participants owner").lean(),
      Message.find(query)
        .sort({ _id: -1 })
        .limit(limit + 1)
        .populate("sender", "name profilePic username")
        .populate({
          path: "replyTo",
          populate: { path: "sender", select: "name profilePic" },
        })
        // Receipts are read by id on both clients (`r.user._id`): web's
        // useReadReceipts, mobile's unread divider and mark-read effect. Left
        // as bare ids, every message looked unread on each open — the divider
        // sat above messages already read, everything was re-marked read, and
        // "seen" ticks/reader avatars vanished on reload. Mongoose runs the
        // populate paths concurrently, so this adds no round trip.
        .populate("readBy.user", "name profilePic")
        .lean(),
    ]);
    if (!group) return c.json({ error: "Group not found" }, 404);

    const isParticipant = (group.participants ?? []).some(
      (p: any) => p.toString() === userId
    );
    if (!isParticipant && group.owner?.toString() !== userId) {
      return c.json({ error: "Not a member of this group" }, 403);
    }

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    // oldest → newest for display
    const messages = pageRows.reverse().map(withPopulatedReaders);
    const nextCursor = messages.length > 0 ? String(messages[0]._id) : null;

    return c.json({ messages, hasMore, nextCursor });
  } catch (error) {
    console.error("Error fetching group messages:", error);
    return c.json({ error: "Failed to fetch messages" }, 500);
  }
};

// Lets a group chat, on open/reload, show "call in progress — tap to join"
// even if the viewer wasn't around for the transient group-call:incoming
// ring (app closed, tab not open) — there's no persistent equivalent of that
// socket event otherwise.
export const getGroupCallStatus = async (c: Context) => {
  try {
    const token = c.req.header("Authorization")?.replace("Bearer ", "");
    if (!token) return c.json({ error: "Unauthorized" }, 401);

    const decoded = await verifyJWT(token);
    if (!decoded) return c.json({ error: "Invalid token" }, 401);

    const userId = getUserIdFromJWT(decoded);
    if (!userId) return c.json({ error: "Invalid token payload" }, 401);

    const { groupId } = c.req.param();
    if (!mongoose.Types.ObjectId.isValid(groupId)) {
      return c.json({ error: "Invalid group ID" }, 400);
    }

    // Independent reads, issued together; the call is only returned once
    // membership is confirmed.
    const [group, call] = await Promise.all([
      Group.findById(groupId).select("participants").lean(),
      getActiveGroupCall(groupId),
    ]);
    if (!group) return c.json({ error: "Group not found" }, 404);
    const isMember = (group.participants || []).some((p: any) => p.toString() === userId);
    if (!isMember) {
      return c.json({ error: "You are not a member of this group" }, 403);
    }

    return c.json({ call });
  } catch (error) {
    console.error("Error fetching group call status:", error);
    return c.json({ error: "Failed to fetch group call status" }, 500);
  }
};

groupDmController.get("/my-groups", getUserGroups);
groupDmController.get("/:groupId", getGroup);
groupDmController.post("/create", createGroup);
groupDmController.post("/:groupId/add-members", addMembers);
groupDmController.delete("/:groupId/remove-member/:memberId", removeMember);
groupDmController.post("/:groupId/make-admin/:memberId", makeAdmin);
groupDmController.delete("/:groupId/remove-admin/:memberId", removeAdmin);
groupDmController.post("/:groupId/leave", leaveGroup);
groupDmController.put("/:groupId/update", updateGroup);
groupDmController.delete("/:groupId/delete", deleteGroup);
groupDmController.get("/:groupId/members", getGroupMembers);
groupDmController.get("/:groupId/call", getGroupCallStatus);
groupDmController.get("/:groupId/messages", getGroupMessages);
groupDmController.put("/:groupId/mark-delivered", markGroupDelivered);
groupDmController.post("/:groupId/messages", sendMessage);
groupDmController.put("/:groupId/messages/:messageId", editGroupMessage);
groupDmController.delete("/:groupId/messages/:messageId", deleteGroupMessage);
groupDmController.put(
  "/:groupId/messages/:messageId/reaction",
  toggleGroupReaction
);

export default groupDmController;
