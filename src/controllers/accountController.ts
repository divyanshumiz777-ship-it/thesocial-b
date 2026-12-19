import type { Context } from "hono";
import CrushPick from "../models/CrushPick.ts";
import CrushMatch from "../models/CrushMatch.ts";
import mongoose from "mongoose";
import argon2 from "argon2";
import type { Server } from "socket.io";
import User from "../models/User.ts";
import DiscordServer from "../models/DiscordServer.ts";
import ServerMember from "../models/ServerMember.ts";
import Group from "../models/Group.ts";
import FriendRequest from "../models/FriendRequest.ts";
import Follow from "../models/Follow.ts";
import { PushSubscription } from "../models/PushSubscription.ts";
import SavedItem from "../models/SavedItem.ts";
import Notification from "../models/Notification.ts";
import FriendNickname from "../models/FriendNickname.ts";
import { UserReelInteraction } from "../models/UserReelInteraction.ts";
import { UserReelPreference } from "../models/UserReelPreference.ts";
import { verifyTotpCode, verifyAndConsumeBackupCode } from "../lib/twoFactor.ts";
import {
  DELETED_USER_NAME,
  changeAccountStatus,
  hideReelsForDeactivation,
  restoreReelsHiddenByDeactivation,
} from "../lib/accountStatus.ts";
import {
  invalidateAfterServerUpdate,
  invalidateAfterUserUpdate,
} from "../lib/cacheInvalidation.ts";
import type { AccountActionSchema } from "../lib/validators.ts";
import { phoneDigits } from "../lib/phoneAccount.ts";
import { forwardDeleteContent, isChatServiceEnabled } from "../lib/chatServiceClient.ts";
import { purgeRecommendationHistory } from "../lib/recommendationCleanup.ts";

/**
 * Self-service account lifecycle (Settings → Account, web and Android):
 *
 *   POST /api/v1/account/deactivate  hide the profile and reels, sign out
 *                                    every device; signing in again restores it
 *   POST /api/v1/account/delete      permanently delete
 *
 * Deletion keeps what the user wrote in shared spaces — messages, reels,
 * comments — attributed to "Deleted user", and erases everything that
 * identifies them: name, username, email, photo, bio, password, Google link,
 * 2FA secrets, friends, follows, push registrations, saved items,
 * notifications, recommendation history (interactions, preferences and the
 * raw reel-event log; events already queued in the length-capped Redis
 * stream age out on their own) and their entries in the assistant's search
 * index. The account document survives only as an anonymous placeholder
 * those kept messages point at.
 */

// 403, never 401, for a wrong password/code: the mobile client treats
// repeated 401s on an authenticated route as a dead session and signs out.
type ConfirmFailure = { status: 400 | 403; message: string; code: string };

export async function confirmIdentity(
  user: InstanceType<typeof User>,
  body: AccountActionSchema,
): Promise<ConfirmFailure | null> {
  if (user.provider === "credentials") {
    if (!body.password || !user.password) {
      return { status: 400, message: "Enter your password to continue.", code: "PASSWORD_REQUIRED" };
    }
    const ok = await argon2.verify(user.password, body.password).catch(() => false);
    if (!ok) return { status: 403, message: "That password isn't right.", code: "WRONG_PASSWORD" };
  } else if (user.provider === "phone") {
    // Phone accounts have neither a password nor a real email address;
    // typing the account's phone number is the deliberate-action check.
    if (!user.phoneNumber || phoneDigits(body.confirmPhone) !== phoneDigits(user.phoneNumber)) {
      return {
        status: 400,
        message: "Type your account's phone number to confirm.",
        code: "PHONE_CONFIRMATION_REQUIRED",
      };
    }
  } else if (body.confirmEmail?.trim().toLowerCase() !== user.email) {
    // Google accounts have no password; typing the account's email is the
    // deliberate-action check instead.
    return {
      status: 400,
      message: "Type your account's email address to confirm.",
      code: "EMAIL_CONFIRMATION_REQUIRED",
    };
  }

  if (user.twoFactorEnabled) {
    if (!body.twoFactorCode) {
      return { status: 400, message: "Enter your two-factor code to continue.", code: "TWO_FACTOR_REQUIRED" };
    }
    const totpOk = user.twoFactorSecret
      ? await verifyTotpCode(user.twoFactorSecret, body.twoFactorCode)
      : false;
    if (!totpOk) {
      const remaining = await verifyAndConsumeBackupCode(
        user.twoFactorBackupCodes ?? [],
        body.twoFactorCode,
      );
      if (remaining === null) {
        return { status: 403, message: "Invalid two-factor code", code: "WRONG_TWO_FACTOR" };
      }
      user.twoFactorBackupCodes = remaining;
    }
  }
  return null;
}

export async function loadForConfirmation(userId: string) {
  // "+"-prefixed fields only — mixing with an unprefixed name would turn this
  // into an inclusion projection and drop every other field (see loginUser).
  return User.findById(userId).select(
    "+password +twoFactorSecret +twoFactorBackupCodes",
  );
}

/**
 * Drop the account from the AI assistant's search index: the profile
 * (name, bio, status) and their notifications. Without this a deleted
 * account stayed findable through the assistant — contradicting the privacy
 * policy's "permanently erases your profile" — and a deactivated one kept
 * showing up despite being hidden everywhere else. Fire-and-forget like every
 * other index sync: Mongo is already committed, and the assistant also
 * re-checks account status at query time. Reactivation re-indexes the
 * profile (lib/accountStatus.ts reactivateIfDeactivated).
 */
function removeFromAssistantIndex(userId: string) {
  if (isChatServiceEnabled()) void forwardDeleteContent("user", userId);
}

/** Ends every live session: sockets now, HTTP on the next request. */
function signOutEverywhere(c: Context, userId: string, status: "deactivated" | "deleted") {
  changeAccountStatus(userId, status);
  const io = c.get("io" as never) as Server | undefined;
  io?.to(userId).emit("account:status", { status });
  io?.in(userId).disconnectSockets(true);
}

export const deactivateAccount = async (
  c: Context<any, any, { in: { json: AccountActionSchema }; out: { json: AccountActionSchema } }>,
) => {
  const { id } = c.get("user");
  const body = c.req.valid("json");
  try {
    const user = await loadForConfirmation(id);
    if (!user || user.accountStatus === "deleted") {
      return c.json({ message: "Account not found" }, 404);
    }
    const failure = await confirmIdentity(user, body);
    if (failure) return c.json({ message: failure.message, code: failure.code }, failure.status);

    user.accountStatus = "deactivated";
    user.deactivatedAt = new Date();
    await user.save();
    await Promise.all([
      hideReelsForDeactivation(id),
      // A deactivated account gets no notifications; devices re-register
      // on the sign-in that reactivates it.
      PushSubscription.deleteMany({ user: new mongoose.Types.ObjectId(id) }),
    ]);
    await invalidateAfterUserUpdate(id).catch(() => {});
    removeFromAssistantIndex(id);

    signOutEverywhere(c, id, "deactivated");
    return c.json({
      message: "Your account is deactivated. Sign in again any time to reactivate it.",
    });
  } catch (error) {
    console.error("[account] deactivate failed:", error);
    return c.json({ message: "Couldn't deactivate your account. Please try again." }, 500);
  }
};

/**
 * Hands each server the user owns to its most senior remaining admin (then
 * mod, then member) so the community keeps someone who can manage it, and
 * removes the user from every server they were in.
 */
async function leaveAllServers(userId: string): Promise<string[]> {
  const uid = new mongoose.Types.ObjectId(userId);
  const servers = await DiscordServer.find({
    $or: [{ owner: uid }, { "members.user": uid }],
  })
    .select("owner members")
    .lean<{ _id: mongoose.Types.ObjectId; owner: mongoose.Types.ObjectId; members: { user: mongoose.Types.ObjectId; roles?: string[]; banned?: { isBanned?: boolean } }[] }[]>();

  const touched: string[] = [];
  for (const server of servers) {
    const serverId = String(server._id);
    if (String(server.owner) === userId) {
      const others = (server.members ?? []).filter(
        (m) => String(m.user) !== userId && !m.banned?.isBanned,
      );
      const successor =
        others.find((m) => m.roles?.includes("admin")) ??
        others.find((m) => m.roles?.includes("mod")) ??
        others[0];
      if (successor) {
        await DiscordServer.updateOne(
          { _id: server._id, "members.user": successor.user },
          { $set: { owner: successor.user, "members.$.roles": ["owner"] } },
        );
        await ServerMember.updateOne(
          { server: server._id, user: successor.user },
          { $set: { roles: ["owner"] } },
          { upsert: true },
        );
      }
      // No one left to inherit it: the server stays, owned by the
      // anonymized "Deleted user" placeholder, with its content intact.
    }
    await DiscordServer.updateOne({ _id: server._id }, { $pull: { members: { user: uid } } });
    await ServerMember.deleteOne({ server: server._id, user: uid });
    touched.push(serverId);
  }
  return touched;
}

/** Same for group chats: ownership passes to an admin, else a participant. */
async function leaveAllGroups(userId: string): Promise<void> {
  const uid = new mongoose.Types.ObjectId(userId);
  const groups = await Group.find({ $or: [{ owner: uid }, { participants: uid }] })
    .select("owner admins participants")
    .lean<{ _id: mongoose.Types.ObjectId; owner?: mongoose.Types.ObjectId; admins?: mongoose.Types.ObjectId[]; participants: mongoose.Types.ObjectId[] }[]>();

  for (const group of groups) {
    const update: Record<string, unknown> = {
      $pull: { participants: uid, admins: uid },
    };
    if (group.owner && String(group.owner) === userId) {
      const successor =
        (group.admins ?? []).find((a) => String(a) !== userId) ??
        group.participants.find((p) => String(p) !== userId);
      if (successor) update.$set = { owner: successor };
    }
    await Group.updateOne({ _id: group._id }, update);
  }
}

export const deleteAccount = async (
  c: Context<any, any, { in: { json: AccountActionSchema }; out: { json: AccountActionSchema } }>,
) => {
  const { id } = c.get("user");
  const body = c.req.valid("json");

  if ((body.confirmText ?? "").trim().toUpperCase() !== "DELETE") {
    return c.json(
      { message: 'Type DELETE to confirm. This can\'t be undone.', code: "CONFIRMATION_REQUIRED" },
      400,
    );
  }

  try {
    const user = await loadForConfirmation(id);
    if (!user || user.accountStatus === "deleted") {
      return c.json({ message: "Account not found" }, 404);
    }
    const failure = await confirmIdentity(user, body);
    if (failure) return c.json({ message: failure.message, code: failure.code }, failure.status);

    const uid = new mongoose.Types.ObjectId(id);

    // 1. Anonymize the account itself. The email becomes a unique,
    //    undeliverable placeholder on our own domain, which frees the real
    //    address for a brand-new sign-up.
    await User.updateOne(
      { _id: uid },
      {
        $set: {
          name: DELETED_USER_NAME,
          email: `deleted-${id}@thesocialapp.xyz`,
          profilePic: "",
          bannerUrl: "",
          about: "",
          provider: "deleted",
          accountStatus: "deleted",
          deletedAt: new Date(),
          deactivatedAt: null,
          twoFactorEnabled: false,
          tipsEnabled: false,
          friends: [],
          blockedUsers: [],
          mutedUsers: [],
          servers: [],
          roles: [],
          tier: "open",
          crushOptIn: false,
          ageVerified18: false,
        },
        $unset: {
          // College platform data (CLAUDE.md §12.10). Removing the email
          // hash frees the college email for a fresh account.
          dob: 1,
          collegeId: 1,
          collegeEmailHash: 1,
          collegeEmailEnc: 1,
          collegeVerifiedAt: 1,
          nickname: 1,
          interests: 1,
          username: 1,
          password: 1,
          providerAccountId: 1,
          // Frees the number for a new sign-up, like the email above.
          phoneNumber: 1,
          phoneVerifiedAt: 1,
          twoFactorSecret: 1,
          twoFactorBackupCodes: 1,
          resetPasswordToken: 1,
          resetPasswordExpires: 1,
          resetPasswordAttempts: 1,
          customStatus: 1,
          termsAcceptedAt: 1,
        },
      },
      { strict: false },
    );
    signOutEverywhere(c, id, "deleted");
    removeFromAssistantIndex(id);

    // 2. Unlink them from everyone else and erase personal records.
    const serverIds = await leaveAllServers(id);
    await Promise.all([
      // Their crush picks and matches go too (their matched chats are
      // handled with the rest of their conversations below).
      CrushPick.deleteMany({ fromUserId: uid }),
      CrushMatch.deleteMany({ $or: [{ userA: uid }, { userB: uid }] }),
      leaveAllGroups(id),
      User.updateMany(
        { $or: [{ friends: uid }, { blockedUsers: uid }, { mutedUsers: uid }] },
        { $pull: { friends: uid, blockedUsers: uid, mutedUsers: uid } },
      ),
      FriendRequest.deleteMany({ $or: [{ sender: uid }, { receiver: uid }] }),
      Follow.deleteMany({ $or: [{ follower: uid }, { followee: uid }] }),
      FriendNickname.deleteMany({ $or: [{ owner: uid }, { friend: uid }] }),
      PushSubscription.deleteMany({ user: uid }),
      SavedItem.deleteMany({ user: uid }),
      Notification.deleteMany({ $or: [{ recipient: uid }, { sender: uid }] }),
      UserReelInteraction.deleteMany({ user_id: uid }),
      UserReelPreference.deleteMany({ user_id: uid }),
      purgeRecommendationHistory(id),
      // Reels hidden by an earlier deactivation come back as "Deleted user"
      // content, like everything else they posted.
      restoreReelsHiddenByDeactivation(id),
    ]);

    await Promise.all([
      invalidateAfterUserUpdate(id).catch(() => {}),
      ...serverIds.map((s) => invalidateAfterServerUpdate(s).catch(() => {})),
    ]);

    return c.json({ message: "Your account has been deleted." });
  } catch (error) {
    console.error("[account] delete failed:", error);
    return c.json({ message: "Couldn't delete your account. Please try again." }, 500);
  }
};
