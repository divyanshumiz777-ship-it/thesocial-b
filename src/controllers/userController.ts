import { clampInt } from "../lib/safeRegex.ts";
import { ACTIVE_ACCOUNT_FILTER, isInactiveAccount, inactiveAccountResponse } from "../lib/accountStatus.ts";
// Lets the Settings UI decide whether to show the change-password form at
// all — an OAuth-only account (provider !== "credentials") has no local
// password to change, and submitting that form for one always 400s from
// changePassword below ("This account doesn't use a password to sign in.").
// Surfacing that up front avoids a user filling out both fields just to
// hit a confusing error after the fact.
export const getAccountInfo = async (c: Context) => {
  const { id } = c.get("user");
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return c.json({ error: "Invalid user ID format" }, 400);
  }
  // +password only — provider is already on the default projection; see
  // the comment on loginUser in authController.ts for why mixing a plain
  // field name in here alongside "+password" would be a real bug, not just
  // style.
  const user = await User.findById(id).select("+password");
  if (!user) {
    return c.json({ error: "User not found" }, 404);
  }
  // signInMethod tells Settings how to confirm sensitive actions (password,
  // the account's email for Google, the phone number for phone accounts).
  return c.json({
    hasPassword: !!user.password && user.provider === "credentials",
    signInMethod: user.provider === "credentials" ? "password" : user.provider === "phone" ? "phone" : "google",
    phoneNumber: user.phoneNumber ?? null,
    email: isPlaceholderEmail(user.email) ? "" : user.email,
  });
};

export const getUserSettings = async (c: Context) => {
  const { id } = c.get("user");
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return c.json({ error: "Invalid user ID format" }, 400);
  }
  try {
    const user = await User.findById(id).select("settings");
    if (!user) {
      return c.json({ error: "User not found" }, 404);
    }
    return c.json({ settings: user.settings }, 200);
  } catch (error) {
    console.error("Error fetching user settings:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const updateUserSettings = async (c: Context) => {
  const { id } = c.get("user");
  const body = await c.req.json();
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return c.json({ error: "Invalid user ID format" }, 400);
  }
  try {
    const allowedFields = [
      "privacy",
      "notifications",
      "theme",
      "language",
      "accessibility",
      "connectedAccounts",
      "mutedServers",
    ];
    const update: any = {};
    for (const field of allowedFields) {
      if (body[field] !== undefined) {
        if (field === "theme" && typeof body[field] === "string") {
          update[`settings.${field}`] = body[field].replace(
            /[^a-zA-Z0-9_-]/g,
            ""
          );
        } else if (field === "language" && typeof body[field] === "string") {
          update[`settings.${field}`] = body[field].replace(/[^a-zA-Z-]/g, "");
        } else if (
          field === "connectedAccounts" &&
          Array.isArray(body[field])
        ) {
          update[`settings.${field}`] = body[field].map((acc: any) => ({
            provider: String(acc.provider).replace(/[^a-zA-Z0-9_-]/g, ""),
            accountId: String(acc.accountId).replace(/[^a-zA-Z0-9_-]/g, ""),
          }));
        } else if (field === "mutedServers" && Array.isArray(body[field])) {
          const cleaned = body[field].filter((id: any) =>
            mongoose.Types.ObjectId.isValid(String(id))
          );
          update[`settings.${field}`] = cleaned;
        } else if (
          field === "notifications" &&
          typeof body[field] === "object"
        ) {
          // Dotted per-field paths, NOT `settings.notifications` as a whole
          // object — a $set on the whole embedded object REPLACES it, so a
          // request that only ever sends the one field the user just toggled
          // (by design — see accessibility below) silently wiped every
          // sibling notification field on every save.
          const notif = body[field] || {};
          if (typeof notif.email === "boolean")
            update["settings.notifications.email"] = notif.email;
          if (typeof notif.push === "boolean")
            update["settings.notifications.push"] = notif.push;
          if (["all", "mentions", "none"].includes(notif.level))
            update["settings.notifications.level"] = notif.level;
        } else if (field === "privacy" && typeof body[field] === "object") {
          // Dotted, validated per-field paths — same reason as notifications
          // above. `settings.privacy` used to be $set as a whole, unchecked
          // object: saving profile visibility from the profile editor wiped
          // every other privacy choice (including who can see last seen), and
          // any extra keys in the body were written straight into the doc.
          const privacy = body[field] || {};
          if (["public", "private", "friends"].includes(privacy.profileVisibility))
            update["settings.privacy.profileVisibility"] = privacy.profileVisibility;
          if (typeof privacy.allowDMRequests === "boolean")
            update["settings.privacy.allowDMRequests"] = privacy.allowDMRequests;
          if (["everyone", "friends", "nobody"].includes(privacy.lastSeenVisibility))
            update["settings.privacy.lastSeenVisibility"] = privacy.lastSeenVisibility;
        } else if (field === "accessibility" && typeof body[field] === "object") {
          // Same fix as notifications above: dotted per-field paths so
          // toggling one accessibility setting (fontScale/highContrast/
          // motionPreference) can never reset the other two — this was the
          // exact bug reported ("only able to update one setting at a time,
          // the rest get reset").
          const a11y = body[field] || {};
          if (["sm", "md", "lg", "xl"].includes(a11y.fontScale))
            update["settings.accessibility.fontScale"] = a11y.fontScale;
          if (typeof a11y.highContrast === "boolean")
            update["settings.accessibility.highContrast"] = a11y.highContrast;
          if (["system", "reduce", "no-preference"].includes(a11y.motionPreference))
            update["settings.accessibility.motionPreference"] = a11y.motionPreference;
        } else {
          update[`settings.${field}`] = body[field];
        }
      }
    }
    const user = await User.findByIdAndUpdate(
      id,
      { $set: update },
      { new: true }
    ).select("settings");
    if (!user) {
      return c.json({ error: "User not found" }, 404);
    }
    await invalidateAfterUserUpdate(id);
    syncUserToAssistantIndex(id);
    return c.json({ settings: user.settings }, 200);
  } catch (error) {
    console.error("Error updating user settings:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

/**
 * Per-server notification override — this is what makes a server's
 * "Notification Settings" panel actually scoped to that server instead of
 * silently rewriting settings.notifications (the GLOBAL default shared by
 * every community/DM). Passing an empty body clears the override for this
 * server, reverting it to the global default.
 */
export const updateServerNotificationSettings = async (c: Context) => {
  const { id } = c.get("user");
  const { serverId } = c.req.param();
  if (
    !mongoose.Types.ObjectId.isValid(id) ||
    !mongoose.Types.ObjectId.isValid(serverId)
  ) {
    return c.json({ error: "Invalid ID format" }, 400);
  }
  const body = await c.req.json().catch(() => ({}));

  const override: Record<string, unknown> = {};
  if (typeof body.email === "boolean") override.email = body.email;
  if (typeof body.push === "boolean") override.push = body.push;
  if (["all", "mentions", "none"].includes(body.level)) {
    override.level = body.level;
  }

  try {
    const hasOverride = Object.keys(override).length > 0;
    const update = hasOverride
      ? { $set: { [`settings.serverNotificationOverrides.${serverId}`]: override } }
      : { $unset: { [`settings.serverNotificationOverrides.${serverId}`]: "" } };

    const user = await User.findByIdAndUpdate(id, update, { new: true }).select(
      "settings"
    );
    if (!user) return c.json({ error: "User not found" }, 404);
    forgetServerNotificationChoice(serverId);

    // Personal-room broadcast so every OTHER open tab/device of this same
    // user picks the change up live — this used to have revalidateOnFocus
    // and revalidateOnReconnect explicitly disabled with nothing replacing
    // them, so a second tab just never saw it change.
    const io = c.get("io") as Server | undefined;
    if (io) {
      io.to(id).emit("user:server-notifications-updated", {
        serverId,
        override: hasOverride ? override : null,
      });
    }

    return c.json({ settings: user.settings }, 200);
  } catch (error) {
    console.error("Error updating server notification settings:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};
import mongoose from "mongoose";
import argon2 from "argon2";
import { Context } from "hono";
import { verify } from "hono/jwt";
import User from "../models/User.ts";
import DiscordServer from "../models/DiscordServer.ts";
import { Server } from "socket.io";
import {
  canViewFullProfile,
  getProfileVisibility,
  redactedProfileView,
  fullProfileView,
  buildProfileView,
} from "../lib/profilePrivacy.ts";
import {
  notifyInBackground,
} from "./notificationController.ts";
import { invalidateAfterUserUpdate, invalidateAfterServerUpdate } from "../lib/cacheInvalidation.ts";
import AuditLog from "../models/AuditLog.ts";
import { broadcastProfileChange } from "../lib/profileBroadcast.ts";
import ServerMember from "../models/ServerMember.ts";
import { memberCounts } from "../lib/memberCounts.ts";
import Follow from "../models/Follow.ts";
import { Reel } from "../models/Reel.ts";
import { canViewRelationships } from "./followController.ts";
import { peerReceipts, redactParticipant } from "../lib/dmFormatting.ts";
import { ChangePasswordSchema } from "../lib/validators.ts";
import { syncUserToAssistantIndex } from "../lib/chatServiceClient.ts";
import { evictFromServerRooms } from "../lib/roomAccess.ts";
import { normalizeUsername, usernameError } from "../lib/usernameRules.ts";
import { ensureUsername, suggestUsernames, isDuplicateUsernameError } from "../lib/username.ts";
import { isPlaceholderEmail } from "../lib/phoneAccount.ts";
import { linkPhone, unlinkPhone } from "./phoneAuthController.ts";
import { forgetServerNotificationChoice } from "../lib/notifyChatMessage.ts";
export { linkPhone, unlinkPhone };

function computeCreatorLevel(followerCount: number): string {
  if (followerCount >= 10000) return "Top Creator";
  if (followerCount >= 1000) return "Established Creator";
  if (followerCount >= 100) return "Rising Creator";
  return "New Creator";
}

/** Aggregate creator/social stats shown on a profile — always computed,
 * regardless of privacy restriction (follower/following/post counts are
 * shown even on locked profiles, matching the convention every mainstream
 * social platform uses; the underlying content itself stays gated). */
type StatsMembership = {
  servers?: { toString(): string }[];
  friends?: { toString(): string }[];
};

/**
 * The count queries behind a profile's stats. Split from buildCreatorStats so
 * getUser can run them in the same round trip as its own target/viewer reads,
 * instead of after them (they only need the target's id).
 */
function fetchCreatorCounts(targetId: string) {
  const targetObjId = new mongoose.Types.ObjectId(targetId);
  return Promise.all([
    Follow.countDocuments({ followee: targetId, status: "accepted" }),
    Follow.countDocuments({ follower: targetId, status: "accepted" }),
    Reel.aggregate([
      { $match: { creator_id: targetObjId, isDeleted: false } },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          totalLikes: { $sum: "$likeCount" },
          totalViews: { $sum: "$viewCount" },
        },
      },
    ]),
  ]);
}

/**
 * Pure: derives the stats payload from fetchCreatorCounts' result plus the
 * already-loaded target and (optional, never the target themself) viewer docs
 * — both only need `servers` and `friends`. Previously this re-fetched the
 * target and the viewer that getUser had already loaded.
 */
function buildCreatorStats(
  [followerCount, followingCount, reelAgg]: Awaited<ReturnType<typeof fetchCreatorCounts>>,
  target: StatsMembership | null,
  viewer: StatsMembership | null
) {
  const reelCount = reelAgg[0]?.count ?? 0;
  const isCreator = reelCount > 0;

  let mutualFriendsCount = 0;
  let mutualCommunitiesCount = 0;
  if (target && viewer) {
    const targetFriendSet = new Set(
      (target.friends ?? []).map((f) => f.toString())
    );
    mutualFriendsCount = (viewer.friends ?? []).filter((f) =>
      targetFriendSet.has(f.toString())
    ).length;

    const targetServerSet = new Set(
      (target.servers ?? []).map((s) => s.toString())
    );
    mutualCommunitiesCount = (viewer.servers ?? []).filter((s) =>
      targetServerSet.has(s.toString())
    ).length;
  }

  return {
    followerCount,
    followingCount,
    reelCount,
    totalLikes: reelAgg[0]?.totalLikes ?? 0,
    totalViews: reelAgg[0]?.totalViews ?? 0,
    communitiesJoinedCount: target?.servers?.length ?? 0,
    mutualFriendsCount,
    mutualCommunitiesCount,
    isCreator,
    creatorLevel: isCreator ? computeCreatorLevel(followerCount) : null,
  };
}

export const getAllUsers = async (c: Context) => {
  try {
    const auth = c.get("user");
    const authId = auth?.id;

    if (authId && mongoose.Types.ObjectId.isValid(authId)) {
      const me = await User.findById(authId).select("friends blockedUsers");
      const friendSet = new Set((me?.friends || []).map(String));
      const myBlocked = (me?.blockedUsers || []).map((b) => b.toString());

      // Part 9: a blocked user (either direction) must not appear in
      // suggestions/listings — exclude self, users I blocked, and users who
      // blocked me.
      // Capped: this returned EVERY account in the database to any signed-in
      // caller — an enumeration/scraping vector and an unbounded query. No
      // client calls it today; search (friendController.searchUsers) is the
      // supported way to find people.
      const users = await User.find({
        _id: { $ne: authId, $nin: myBlocked },
        blockedUsers: { $ne: authId },
        ...ACTIVE_ACCOUNT_FILTER,
      }).limit(50);

      const myFollowingIds = new Set(
        (
          await Follow.find({
            follower: authId,
            followee: { $in: users.map((u) => u._id) },
            status: "accepted",
          }).distinct("followee")
        ).map((id) => id.toString())
      );

      // Uses the same buildProfileView pipeline as getUser/getUserProfile/
      // searchUsers so "friends"/"followers"/"private" are all honoured
      // consistently (previously this only redacted "private", leaving
      // "friends"-only profiles fully exposed to non-friend viewers here).
      const enriched = users.map((u) => {
        const isFriend = friendSet.has(String(u._id));
        const isFollower = myFollowingIds.has(String(u._id));
        const view = buildProfileView(u, {
          viewerId: authId,
          isFriend,
          isFollower,
        });
        return { ...view, isFriend };
      });

      if (enriched.length === 0) {
        return c.json({ message: "No users found" }, 404);
      }
      return c.json({ users: enriched }, 200);
    }

    // Unreachable behind authMiddleware, but never answer with raw user
    // documents (emails, settings, provider ids) if that ever changes.
    return c.json({ error: "Unauthorized" }, 401);
  } catch (error) {
    console.error("Error fetching users:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const getUser = async (c: Context) => {
  const { id } = c.req.param();

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return c.json({ error: "Invalid user ID format" }, 400);
  }

  try {
    // This route is public, so resolve the viewer from the bearer token when
    // present — needed to honour "friends"/"private" visibility. Resolved
    // first (it's pure CPU) so every read below can go out in one round trip.
    let viewerId: string | null = null;
    const authHeader = c.req.header("Authorization");
    if (authHeader?.startsWith("Bearer ")) {
      try {
        const decoded = (await verify(
          authHeader.slice(7),
          process.env.JWT_SECRET as string,
          "HS256"
        )) as { id?: string; purpose?: unknown };
        // A single-purpose token (2FA challenge, native handoff) is not a session.
        viewerId = decoded?.purpose === undefined ? decoded?.id ?? null : null;
      } catch {
        viewerId = null; // anonymous viewer
      }
    }
    const hasOtherViewer = !!viewerId && viewerId !== id;

    // All independent reads — previously 5 sequential round trips, fetching
    // the target and the viewer twice each.
    const [user, viewer, followEdge, counts] = await Promise.all([
      User.findById(id),
      hasOtherViewer
        ? User.findById(viewerId).select("friends servers")
        : Promise.resolve(null),
      hasOtherViewer
        ? Follow.exists({ follower: viewerId, followee: id, status: "accepted" })
        : Promise.resolve(null),
      fetchCreatorCounts(id),
    ]);
    if (!user) {
      return c.json({ message: "No user found" }, 404);
    }
    if (isInactiveAccount(user) && viewerId !== id) {
      return inactiveAccountResponse(c, user);
    }
    // Your own profile is where you'd go to see or change your handle — an
    // account from before handles existed gets one here.
    if (viewerId === id && !user.username) await ensureUsername(user);

    const isFriend = !!viewer?.friends?.some((f) => f.toString() === id);
    const isFollower = !!followEdge;

    const visibility = getProfileVisibility(user);
    const stats = buildCreatorStats(counts, user, viewer);

    if (canViewFullProfile(user, { viewerId, isFriend, isFollower })) {
      // Curated view only — never return the raw Mongoose doc, which would
      // leak friends/blockedUsers/settings/providerAccountId/reset tokens.
      return c.json(
        {
          user: { ...fullProfileView(user, { includeEmail: viewerId === id }), stats },
          restricted: false,
          visibility,
        },
        200
      );
    }

    // Restricted: identity only, plus the always-visible aggregate counts.
    return c.json(
      { user: { ...redactedProfileView(user), stats }, restricted: true, visibility },
      200
    );
  } catch (error) {
    console.error("Error fetching user:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const listFriends = async (c: Context) => {
  const { id } = c.get("user");
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return c.json({ error: "Invalid user ID format" }, 400);
  }
  try {
    // Only the friends array is read — not the viewer's whole document.
    const me = await User.findById(id).select("friends").populate({
      path: "friends",
      select: "name profilePic",
    }).lean();
    const friends = Array.isArray(me?.friends) ? (me.friends as any) : [];
    return c.json({ friends }, 200);
  } catch (error) {
    console.error("Error listing friends:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const addFriend = async (c: Context) => {
  const { id } = c.get("user");
  const { friendId } = await c.req.json();
  if (
    !mongoose.Types.ObjectId.isValid(id) ||
    !mongoose.Types.ObjectId.isValid(friendId)
  ) {
    return c.json({ error: "Invalid ID format" }, 400);
  }
  if (id === friendId) {
    return c.json({ error: "Cannot add yourself as friend" }, 400);
  }
  try {
    const [me, friend] = await Promise.all([
      User.findByIdAndUpdate(
        id,
        { $addToSet: { friends: friendId } },
        { new: true }
      ).select("friends name"),
      User.findByIdAndUpdate(
        friendId,
        { $addToSet: { friends: id } },
        { new: true }
      ).select("friends name"),
    ]);
    if (!me || !friend) return c.json({ error: "User not found" }, 404);

    const io = c.get("io" as any) as Server | undefined;
    // Not awaited — the response doesn't include it (see notifyInBackground).
    notifyInBackground(io, {
      recipient: friendId,
      sender: id,
      type: "friend_accepted",
      title: "New Friend",
      message: `${me.name} added you as a friend`,
      metadata: {
        friendId: id,
        friendName: me.name,
      },
      actionUrl: `/community/me/friends`,
    });

    return c.json({ message: "Friend added" }, 200);
  } catch (error) {
    console.error("Error adding friend:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const removeFriend = async (c: Context) => {
  const { id } = c.get("user");
  const { friendId } = await c.req.json();
  if (
    !mongoose.Types.ObjectId.isValid(id) ||
    !mongoose.Types.ObjectId.isValid(friendId)
  ) {
    return c.json({ error: "Invalid ID format" }, 400);
  }
  try {
    await Promise.all([
      User.findByIdAndUpdate(id, { $pull: { friends: friendId } }),
      User.findByIdAndUpdate(friendId, { $pull: { friends: id } }),
    ]);
    return c.json({ message: "Friend removed" }, 200);
  } catch (error) {
    console.error("Error removing friend:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const editUser = async (c: Context) => {
  const { id } = c.req.param();
  const body = await c.req.json();
  const { name, profilePic } = body;
  const editorId = c.get("user").id;

  if (
    !mongoose.Types.ObjectId.isValid(id) ||
    !mongoose.Types.ObjectId.isValid(editorId)
  ) {
    return c.json({ error: "Invalid ID format" }, 400);
  }

  if (id !== editorId) {
    return c.json({ error: "Permission denied" }, 403);
  }

  try {
    const user = await User.findById(id);
    if (!user) {
      return c.json({ message: "No such user exists" }, 404);
    }
    if (name) user.name = name;
    if (profilePic) user.profilePic = profilePic;
    await user.save();

    // Same authoritative broadcast as updateProfile so this alternate write
    // path can't silently leave other viewers stale.
    broadcastProfileChange({
      _id: user._id,
      name: user.name,
      profilePic: user.profilePic,
      // @ts-ignore - about field exists but not in the User type
      about: user.about,
    });

    await invalidateAfterUserUpdate(id);
    syncUserToAssistantIndex(id);
    return c.json({ message: "User updated successfully", user }, 200);
  } catch (error) {
    console.error("Error updating user:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

// editUser above never handled a password field (it only ever wrote name/
// profilePic) — the Settings page's "Update Password" form posted here for
// months and got a silent, no-op "success" back, never actually changing
// anything. Real support lives in its own endpoint: requires proving the
// CURRENT password (never trust a body-supplied id/password swap on a
// bearer-authenticated request), scoped strictly to the caller's own
// account via authMiddleware's c.get("user").id, never a body/param id.
export const changePassword = async (
  c: Context<any, any, { in: { json: ChangePasswordSchema }; out: { json: ChangePasswordSchema } }>,
) => {
  const { id } = c.get("user");
  const { currentPassword, newPassword } = c.req.valid("json");

  const user = await User.findById(id).select("+password");
  if (!user || !user.password || user.provider !== "credentials") {
    // No local password to change against (OAuth-only account) or user
    // vanished mid-session — 400, not 404/401: this JWT is valid, the
    // action just isn't available for this account.
    return c.json({ error: "This account doesn't use a password to sign in." }, 400);
  }

  const currentOk = await argon2.verify(user.password, currentPassword);
  if (!currentOk) {
    // 400, not 401 — see the matching comment in twoFactorController.ts's
    // disableTwoFactor: apiClient.ts force-signs-out after 2 consecutive
    // 401s, which a mistyped current password here must not trigger.
    return c.json({ error: "Current password is incorrect." }, 400);
  }

  user.password = await argon2.hash(newPassword);
  await user.save();

  return c.json({ success: true });
};

// Retired. This handler read route params (deleteId, userId) its route never
// had, so it answered 400 to every call — and if those params were ever
// "fixed", it would have let any server owner hard-delete ANY user's
// account. Account deletion is self-service now: POST /api/v1/account/delete
// (controllers/accountController.ts), which anonymizes instead of
// hard-deleting so messages others received stay readable.
export const deleteUser = async (c: Context) => {
  return c.json(
    { error: "Gone. Use POST /api/v1/account/delete to delete your own account." },
    410,
  );
};

export const updateLastSeen = async (c: Context) => {
  const { id } = c.get("user");

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return c.json({ error: "Invalid user ID format" }, 400);
  }

  try {
    const updatedUser = await User.findByIdAndUpdate(
      id,
      { lastSeen: new Date() },
      { new: true }
    ).select("lastSeen");

    if (!updatedUser) {
      return c.json({ error: "User not found" }, 404);
    }

    return c.json(
      { message: "Last seen updated", lastSeen: updatedUser.lastSeen },
      200
    );
  } catch (error) {
    console.error("Error updating last seen:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const joinServer = async (c: Context) => {
  const user = c.get("user");
  const id = user.id;
  const { id: serverId } = c.req.param();

  if (
    !mongoose.Types.ObjectId.isValid(id) ||
    !mongoose.Types.ObjectId.isValid(serverId)
  ) {
    return c.json({ error: "Invalid user ID or server ID format" }, 400);
  }

  // Existence only — not the whole doc with its members/joinRequests arrays.
  const serverExists = await DiscordServer.exists({ _id: serverId });

  if (!serverExists) {
    return c.json({ error: "Server not found" }, 404);
  }

  try {
    const io: Server = c.get("io");
    if (!io) {
      return c.json({ error: "Socket.IO instance not available" }, 500);
    }
    // The three membership writes are independent (all three always ran,
    // even when the user update found nothing), so they go out together.
    const [updatedUser, updatedServer] = await Promise.all([
      User.findByIdAndUpdate(
        id,
        { $addToSet: { servers: serverId } },
        { new: true }
      ),
      DiscordServer.findByIdAndUpdate(serverId, {
        $addToSet: { members: { user: id, roles: ["member"] } },
      }),
      ServerMember.findOneAndUpdate(
        { server: serverId, user: id },
        { $set: { roles: ["member"] } },
        { upsert: true }
      ),
    ]);
    // The roster get-server serves just changed. This join never evicted it,
    // so the joiner's own pre-join cached copy (they had the server open to
    // click Join) could keep showing them as a non-member for up to the
    // cache TTL — the recurring stale-get-server bug class.
    await invalidateAfterServerUpdate(serverId);
    if (!updatedUser) {
      return c.json({ error: "User not found" }, 404);
    }
    io.to(serverId).emit("userJoined", updatedUser);
    return c.json(
      { message: "Joined server successfully", server: updatedServer },
      200
    );
  } catch (error) {
    console.error("Error joining server:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const leaveServer = async (c: Context) => {
  const user = c.get("user");
  const id = user.id;
  const { id: serverId } = c.req.param();

  if (
    !mongoose.Types.ObjectId.isValid(id) ||
    !mongoose.Types.ObjectId.isValid(serverId)
  ) {
    return c.json({ error: "Invalid user ID or server ID format" }, 400);
  }

  // Only `owner` is read — not the whole doc with its members/joinRequests.
  const serverExists = await DiscordServer.findById(serverId)
    .select("owner")
    .lean<{ owner: mongoose.Types.ObjectId }>();

  if (!serverExists) {
    return c.json({ error: "Server not found" }, 404);
  }
  // The owner previously had no guard here at all: they could "leave" their
  // own server, removing themselves from members/ServerMember while
  // `DiscordServer.owner` stayed pointed at them — an orphaned server with
  // no member who can manage it, matching removeMember's and leaveGroup's
  // existing owner block (serverController.ts, groupDmController.ts).
  if (serverExists.owner.toString() === id) {
    return c.json(
      { error: "The server owner can't leave. Transfer ownership or delete the server instead." },
      403
    );
  }

  try {
    const io: Server = c.get("io");
    if (!io) {
      return c.json({ error: "Socket.IO instance not available" }, 500);
    }
    const updatedUser = await User.findByIdAndUpdate(
      id,
      { $pull: { servers: serverId } },
      { new: true }
    );
    if (!updatedUser) return c.json({ error: "User not found" }, 404);
    await Promise.all([
      DiscordServer.updateOne(
        { _id: serverId },
        { $pull: { members: { user: id } } }
      ),
      ServerMember.deleteOne({ server: serverId, user: id }),
    ]);
    // Both still finish before the userLeft emit and the response.
    await Promise.all([
      invalidateAfterServerUpdate(serverId),
      AuditLog.create({
        server: serverId,
        action: "leave_server",
        performedBy: id,
        targetUser: id,
        details: `User ${id} left the server`,
      }),
    ]);
    io.to(serverId).emit("userLeft", { userId: id, serverId: serverId });
    void evictFromServerRooms(io, serverId, id);
    return c.json(
      { message: "Left server successfully", user: updatedUser },
      200
    );
  } catch (error) {
    console.error("Error leaving server:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const userServers = async (c: Context) => {
  const { id } = c.get("user");

  const page = parseInt(c.req.query("page") || "1", 10);
  const limit = clampInt(c.req.query("limit"), 50, 1, 100);
  const skip = (page - 1) * limit;

  try {
    // Use the same membership collection as channel access. Matching an
    // embedded roster with $elemMatch walks a large array for every viewer.
    const joined = await ServerMember.distinct("server", { user: id });
    const query = { $or: [{ owner: id }, { _id: { $in: joined } }] };

    // A short first page gives the exact total without a second roster
    // query. Keep later pages parallel, including out-of-range requests.
    const [servers, pageTotal] = await Promise.all([
      DiscordServer.find(query)
        .select("-members -joinRequests")
        .populate("owner", "name profilePic")
        .sort({ updatedAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      page === 1 ? null : DiscordServer.countDocuments(query),
    ]);

    if (!servers.length) {
      const totalServers = pageTotal ?? 0;
      return c.json({
        servers: [],
        totalPages: Math.ceil(totalServers / limit),
        currentPage: page,
        totalServers,
      });
    }

    const serverIds = servers.map((sv) => sv._id);
    const [totalServers, counts, mine] = await Promise.all([
      pageTotal ?? (servers.length < limit ? servers.length : DiscordServer.countDocuments(query)),
      memberCounts(serverIds),
      ServerMember.find({ server: { $in: serverIds }, user: id })
        .populate("user", "name profilePic")
        .lean(),
    ]);
    const mineBy = new Map(mine.map((m) => [String(m.server), m]));

    return c.json({
      servers: servers.map((sv) => {
        const own = mineBy.get(String(sv._id));
        return {
          ...sv,
          members: own ? [own] : [],
          memberCount: counts.get(String(sv._id))?.active ?? 0,
        };
      }),
      totalPages: Math.ceil(totalServers / limit),
      currentPage: page,
      totalServers,
    });
  } catch (error) {
    console.error("Error fetching user servers:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

/** View another user's PUBLIC communities — the "View Communities" profile
 * action. Privacy-gated the same way as followers/following/reels; ALSO only
 * ever returns publicly-visible communities regardless of profile privacy,
 * since community visibility is a separate, stricter axis than profile
 * visibility — a public profile shouldn't leak private server membership. */
export const getUserCommunities = async (c: Context) => {
  try {
    const { id: targetId } = c.req.param();
    const viewer = c.get("user");
    if (!targetId || !mongoose.Types.ObjectId.isValid(targetId)) {
      return c.json({ error: "Invalid user ID" }, 400);
    }

    if (!(await canViewRelationships(targetId, viewer.id))) {
      return c.json({ error: "This account's communities are private" }, 403);
    }

    const target = await User.findById(targetId).select("servers");
    if (!target) {
      return c.json({ error: "User not found" }, 404);
    }

    const communities = await DiscordServer.find({
      _id: { $in: target.servers ?? [] },
      visibility: "public",
    })
      .select("name description imageUrl visibility")
      .lean();

    return c.json({ communities });
  } catch (error) {
    console.error("Error fetching user communities:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const getUserConversations = async (c: Context) => {
  const { id } = c.get("user");

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return c.json({ error: "Invalid user ID format" }, 400);
  }

  try {
    const Conversation = (await import("../models/Conversation.ts")).default;
    const Message = (await import("../models/Message.ts")).default;
    const ConversationReadStatus = (
      await import("../models/ConversationReadStatus.ts")
    ).default;

    // This is the DM sidebar, loaded on every app start and never cached, so
    // it is built in two round trips of independent queries rather than the
    // old dependent chain (find → populate → read statuses → per
    // conversation: findOne → sender populate → count), which cost ~6.
    //
    // Round trip 1: the conversation list and this user's read state don't
    // depend on each other. Read statuses are keyed on the user alone
    // (served by the {user, conversation} index prefix) instead of waiting
    // for the conversation ids; rows for hidden/deleted conversations are
    // simply never looked up. Read statuses stay hydrated on purpose: the
    // lastReadAt default (Date.now) must keep applying to legacy rows that
    // lack it, exactly as before.
    // Chat lock + per-chat mute ride along in round trip 1 (parallel, no
    // extra latency): locked chats are left out of this list — or, with a
    // valid chat-lock token and ?locked=1, they are the ONLY ones listed.
    const { loadChatLock, listScope } = await import("../lib/chatLock.ts");
    const [conversations, readStatuses, lock, viewerSettings] = await Promise.all([
      Conversation.find({
        participants: { $in: [id] },
        $or: [{ hiddenFor: { $exists: false } }, { hiddenFor: { $nin: [id] } }],
        $and: [
          {
            $or: [
              { deletedFor: { $exists: false } },
              { deletedFor: { $nin: [id] } },
            ],
          },
        ],
      })
        // Only what the response needs — notably NOT `messages`, which grows
        // by one id with every DM ever sent in the conversation.
        .select("participants deletedAt createdAt updatedAt")
        .sort({ updatedAt: -1 })
        .lean<
          {
            _id: mongoose.Types.ObjectId;
            participants: mongoose.Types.ObjectId[];
            // lean(): the deletedAt Map arrives as a plain object.
            deletedAt?: Record<string, Date>;
            createdAt: Date;
            updatedAt: Date;
          }[]
        >(),
      ConversationReadStatus.find({ user: id }).select("conversation lastReadAt markedUnread"),
      loadChatLock(id),
      User.findById(id).select("settings.mutedConversations").lean<{
        settings?: { mutedConversations?: mongoose.Types.ObjectId[] };
      }>(),
    ]);

    const scope = listScope(c, id, lock);
    if (scope === null) {
      return c.json({ error: "Enter your secret code again.", code: "LOCK_TOKEN_REQUIRED" }, 403);
    }
    const visibleConversations = conversations.filter(
      (conv) => lock.conversations.has(conv._id.toString()) === (scope === "locked")
    );
    const markedUnreadConvs = new Set(
      readStatuses.filter((rs) => rs.markedUnread).map((rs) => rs.conversation.toString())
    );
    const mutedConvs = new Set(
      (viewerSettings?.settings?.mutedConversations ?? []).map((m) => m.toString())
    );

    const lastReadByConv = new Map<string, Date>(
      readStatuses.map((rs) => [rs.conversation.toString(), rs.lastReadAt])
    );
    const viewerObjectId = new mongoose.Types.ObjectId(id);

    const plans = visibleConversations.map((conv) => {
      // Per-user "delete conversation" hides everything before this cutoff.
      const deletedAt = conv.deletedAt?.[id.toString()];
      const lastReadAt = lastReadByConv.get(conv._id.toString());
      // Unread = messages from the other participant after the later of
      // {last read, delete cutoff}.
      const cutoffs = [lastReadAt, deletedAt].filter(Boolean) as Date[];
      const unreadCutoff = cutoffs.length
        ? new Date(Math.max(...cutoffs.map((d) => d.getTime())))
        : null;
      return { conv, deletedAt, unreadCutoff };
    });

    // Every participant, INCLUDING the viewer: the viewer's own name is what
    // a last message they sent resolves to. Fetched as full (hydrated)
    // documents with the same defaults the old populate applied.
    const participantIds = [
      ...new Set(visibleConversations.flatMap((conv) => conv.participants.map(String))),
    ];

    // Round trip 2: participants, each conversation's latest visible message,
    // and every unread count — all computable from round trip 1's results.
    const [receipts, participantDocs, lastMsgDocs, unreadRows] = await Promise.all([
      peerReceipts(visibleConversations, id.toString()),
      participantIds.length
        ? User.find({ _id: { $in: participantIds } }).select(
            "name profilePic settings.privacy.profileVisibility"
          )
        : Promise.resolve([]),
      Promise.all(
        plans.map(({ conv, deletedAt }) => {
          // Latest message visible to this user (skips messages they deleted
          // for themselves, and anything before their delete cutoff).
          const lastMsgQuery: Record<string, unknown> = {
            conversationId: conv._id,
            deletedFor: { $ne: id },
          };
          if (deletedAt) lastMsgQuery.createdAt = { $gt: deletedAt };
          return Message.findOne(lastMsgQuery)
            .sort({ createdAt: -1 })
            .select("content sender createdAt edited attachmentsV2")
            .lean<{
              _id: mongoose.Types.ObjectId;
              content: string;
              sender?: mongoose.Types.ObjectId | null;
              createdAt: Date;
              edited?: boolean;
              attachmentsV2?: unknown[];
            }>();
        })
      ),
      // One aggregate instead of one countDocuments per conversation (which
      // queued behind the 50-connection pool for users with many DMs). The
      // $or is rooted with conversationId equality in every branch, so each
      // branch is planned on its own against {conversationId, createdAt} —
      // the same index work the per-conversation counts did. aggregate()
      // does no casting, hence the explicit ObjectId for the viewer.
      plans.length
        ? Message.aggregate<{ _id: mongoose.Types.ObjectId; n: number }>([
            {
              $match: {
                $or: plans.map(({ conv, unreadCutoff }) => ({
                  conversationId: conv._id,
                  sender: { $ne: viewerObjectId },
                  // Excluding messages deleted for everyone or for this user.
                  deletedForEveryone: { $ne: true },
                  deletedFor: { $ne: viewerObjectId },
                  ...(unreadCutoff ? { createdAt: { $gt: unreadCutoff } } : {}),
                })),
              },
            },
            { $group: { _id: "$conversationId", n: { $sum: 1 } } },
          ])
        : Promise.resolve([]),
    ]);

    const userById = new Map<string, any>(
      participantDocs.map((u: any) => [u._id.toString(), u])
    );
    // A last message's sender is a participant in practice; resolve any that
    // somehow isn't with one extra lookup rather than silently dropping it.
    const queriedIds = new Set(participantIds);
    const strayIds = [
      ...new Set(
        lastMsgDocs
          .map((m) => (m?.sender ? m.sender.toString() : null))
          .filter((s): s is string => !!s && !queriedIds.has(s))
      ),
    ];
    if (strayIds.length) {
      const strays = await User.find({ _id: { $in: strayIds } }).select("name");
      for (const u of strays) userById.set(u._id.toString(), u);
    }
    // Same shape the old `.populate({ path: "sender", select: "name" })`
    // produced: { _id, name }, or null when the user no longer exists.
    const senderOf = (sender: mongoose.Types.ObjectId | null | undefined) => {
      if (sender == null) return sender;
      const u = userById.get(sender.toString());
      return u ? { _id: u._id, name: u.name } : null;
    };

    const unreadByConv = new Map<string, number>(
      unreadRows.map((r) => [r._id.toString(), r.n])
    );

    const formattedConversations = plans.map(({ conv }, i) => {
      const lastMsgDoc = lastMsgDocs[i];
      const lastMessage = lastMsgDoc
        ? {
            _id: lastMsgDoc._id,
            content: lastMsgDoc.content,
            sender: senderOf(lastMsgDoc.sender),
            createdAt: lastMsgDoc.createdAt,
            edited: lastMsgDoc.edited || false,
            attachmentsV2: lastMsgDoc.attachmentsV2 || [],
          }
        : null;

      // The other participants, in stored order, skipping any whose account
      // no longer exists — what the old populate's `match: {_id: {$ne: id}}`
      // produced. Redacts profilePic for participants who set visibility to
      // "private"; "friends" accounts are fine — DM contacts are effectively
      // friends.
      const redactedParticipants = conv.participants
        .map(String)
        .filter((pid) => pid !== id.toString())
        .map((pid) => userById.get(pid))
        .filter(Boolean)
        .map(redactParticipant);

      return {
        _id: conv._id,
        participants: redactedParticipants,
        lastMessage,
        lastDeliveredAt: receipts.get(String(conv._id))?.lastDeliveredAt ?? null,
        lastSeenAt: receipts.get(String(conv._id))?.lastReadAt ?? null,
        unreadCount: unreadByConv.get(conv._id.toString()) ?? 0,
        // "Mark as unread" from the list (doesn't change unreadCount or the
        // other person's read ticks).
        markedUnread: markedUnreadConvs.has(conv._id.toString()),
        muted: mutedConvs.has(conv._id.toString()),
        locked: scope === "locked",
        createdAt: conv.createdAt,
        updatedAt: conv.updatedAt,
        lastActivityAt: lastMessage?.createdAt ?? conv.updatedAt,
      };
    });

    // Authoritative ordering: most recent activity first.
    formattedConversations.sort(
      (a, b) =>
        new Date(b.lastActivityAt).getTime() -
        new Date(a.lastActivityAt).getTime()
    );

    return c.json({ conversations: formattedConversations }, 200);
  } catch (error) {
    console.error("Error fetching user conversations:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const updateProfile = async (c: Context) => {
  const { id } = c.req.param();
  const { id: userId } = c.get("user");

  if (
    !mongoose.Types.ObjectId.isValid(id) ||
    !mongoose.Types.ObjectId.isValid(userId)
  ) {
    return c.json({ error: "Invalid ID format" }, 400);
  }

  if (id !== userId) {
    return c.json({ error: "You can only update your own profile" }, 403);
  }

  try {
    const body = await c.req.parseBody();
    const { name, about } = body;
    let profilePic = body.profilePic as File | undefined;

    const user = await User.findById(id);
    if (!user) {
      return c.json({ error: "User not found" }, 404);
    }

    if (name && typeof name === "string") {
      user.name = name.trim().substring(0, 50);
    }

    if (about !== undefined) {
      if (typeof about === "string") {
        // @ts-ignore - about field exists but not in type
        user.about = about.trim().substring(0, 190);
      }
    }

    if (profilePic && profilePic.size > 0) {
      const { uploadOnCloudinary } = await import("../lib/cloudinary.ts");
      const arrayBuffer = await profilePic.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      const cloudinaryResponse = await uploadOnCloudinary(buffer, {
        folder: "profile_pics",
      });

      if (cloudinaryResponse) {
        user.profilePic = cloudinaryResponse.secure_url;
      }
    }

    await user.save();

    // Authoritative, server-side global broadcast — reaches every connected
    // viewer regardless of the editor's own socket state or which surface
    // shows the avatar. Replaces the old self-room-only emit + the fragile
    // client re-emit in MyProfileEditor.
    broadcastProfileChange({
      _id: user._id,
      name: user.name,
      profilePic: user.profilePic,
      // @ts-ignore - about field exists but not in the User type
      about: user.about,
    });

    await invalidateAfterUserUpdate(id);
    syncUserToAssistantIndex(id);
    return c.json(
      {
        message: "Profile updated successfully",
        user: {
          _id: user._id,
          name: user.name,
          email: user.email,
          profilePic: user.profilePic,
          // @ts-ignore
          about: user.about,
        },
      },
      200
    );
  } catch (error) {
    console.error("Error updating profile:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

// ── Usernames (@handles) ─────────────────────────────────────────────────────
// Rules live in lib/usernameRules.ts. Two self-made changes are allowed per
// 14 days — enough to fix a typo, not enough to keep cycling handles to
// dodge blocks or pass for someone else. The automatic handle given at
// sign-up doesn't count.
const USERNAME_CHANGE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const USERNAME_CHANGES_PER_WINDOW = 2;

/** GET /user/username/check?username= — live availability for the edit form. */
export const checkUsername = async (c: Context) => {
  const { id } = c.get("user");
  const username = normalizeUsername(c.req.query("username"));
  const reason = usernameError(username);
  if (reason) return c.json({ username, available: false, code: "INVALID", reason }, 200);
  try {
    const holder = await User.findOne({ username }).select("_id").lean<{ _id: unknown } | null>();
    if (!holder) return c.json({ username, available: true }, 200);
    if (String(holder._id) === id) return c.json({ username, available: true, current: true }, 200);
    return c.json(
      {
        username,
        available: false,
        code: "TAKEN",
        reason: "That username is taken.",
        suggestions: await suggestUsernames(username),
      },
      200,
    );
  } catch (error) {
    console.error("Error checking username:", error);
    return c.json({ error: "Couldn't check that username" }, 500);
  }
};

/**
 * GET /user/username/available?username= — the same check for sign-up forms,
 * where there is no account (and no token) yet.
 */
export const checkUsernamePublic = async (c: Context) => {
  const username = normalizeUsername(c.req.query("username"));
  const reason = usernameError(username);
  if (reason) return c.json({ username, available: false, code: "INVALID", reason }, 200);
  try {
    if (!(await User.exists({ username }))) return c.json({ username, available: true }, 200);
    return c.json(
      { username, available: false, code: "TAKEN", reason: "That username is taken.", suggestions: await suggestUsernames(username) },
      200,
    );
  } catch (error) {
    console.error("Error checking username:", error);
    return c.json({ error: "Couldn't check that username" }, 500);
  }
};

/** PUT /user/username { username } — change your own handle. */
export const changeUsername = async (c: Context) => {
  const { id } = c.get("user");
  let body: { username?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Send the new username as JSON." }, 400);
  }
  const username = normalizeUsername(body?.username);
  const reason = usernameError(username);
  if (reason) return c.json({ error: reason, code: "INVALID" }, 400);

  try {
    const user = await User.findById(id).select("name username usernameChangedAt profilePic about");
    if (!user) return c.json({ error: "User not found" }, 404);
    if (user.username === username) return c.json({ username }, 200);

    const now = Date.now();
    const recent = (user.usernameChangedAt ?? [])
      .map((d) => new Date(d).getTime())
      .filter((t) => now - t < USERNAME_CHANGE_WINDOW_MS)
      .sort((a, b) => a - b);
    if (recent.length >= USERNAME_CHANGES_PER_WINDOW) {
      const retryAt = new Date(recent[recent.length - USERNAME_CHANGES_PER_WINDOW] + USERNAME_CHANGE_WINDOW_MS);
      const when = retryAt.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
      return c.json(
        {
          error: `You've already changed your username twice in the last 14 days. You can change it again on ${when}.`,
          code: "COOLDOWN",
          retryAt: retryAt.toISOString(),
        },
        429,
      );
    }

    const taken = async () =>
      c.json(
        { error: "That username is taken.", code: "TAKEN", suggestions: await suggestUsernames(username) },
        409,
      );
    if (await User.exists({ username, _id: { $ne: id } })) return taken();

    try {
      await User.updateOne(
        { _id: id },
        {
          $set: { username },
          // Keep only the last few — the cooldown never looks further back.
          $push: { usernameChangedAt: { $each: [new Date(now)], $slice: -5 } },
        },
      );
    } catch (err) {
      if (isDuplicateUsernameError(err)) return taken(); // lost a race for it
      throw err;
    }

    broadcastProfileChange({
      _id: user._id,
      name: user.name,
      profilePic: user.profilePic,
      // @ts-ignore - about field exists but not in the User type
      about: user.about,
      username,
    });
    await invalidateAfterUserUpdate(id);
    syncUserToAssistantIndex(id);

    const changesLeft = USERNAME_CHANGES_PER_WINDOW - recent.length - 1;
    return c.json({ username, changesLeft }, 200);
  } catch (error) {
    console.error("Error changing username:", error);
    return c.json({ error: "Couldn't change your username. Please try again." }, 500);
  }
};

/**
 * GET /user/by-username/:username — resolves a handle to an account id, for
 * short profile links (/u/<handle>) and exact @handle lookups. Public, like
 * /user-detail/:id; the profile it leads to applies its own visibility rules.
 */
export const getUserByUsername = async (c: Context) => {
  const username = normalizeUsername(c.req.param("username"));
  if (!/^[a-z0-9._]{1,30}$/.test(username)) return c.json({ error: "No user with that username" }, 404);
  try {
    const user = await User.findOne({ username, ...ACTIVE_ACCOUNT_FILTER })
      .select("_id username")
      .lean<{ _id: unknown; username: string } | null>();
    if (!user) return c.json({ error: "No user with that username" }, 404);
    return c.json({ userId: String(user._id), username: user.username }, 200);
  } catch (error) {
    console.error("Error resolving username:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};
