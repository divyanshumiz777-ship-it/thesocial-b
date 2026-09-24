import mongoose from "mongoose";
import ServerMember from "../models/ServerMember.ts";
import DiscordServer from "../models/DiscordServer.ts";

/**
 * A server's "Allow members to X each other" privacy toggle only makes sense
 * relative to servers the two users actually share — two strangers who don't
 * share a server are never affected by it. When they DO share one or more
 * servers, the toggle is permissive-by-default: it only blocks the action if
 * EVERY shared server has it turned off, so being in one open community
 * together is enough to allow it even if another shared community restricts it.
 */
async function blockedByEverySharedServer(
  userAId: string,
  userBId: string,
  flag: "allowMemberDMs" | "allowFriendRequests"
): Promise<boolean> {
  // One round trip (this sits on every 1:1 DM send): both users'
  // memberships grouped by server, keeping only servers every one of them
  // is in, each joined to its server doc. Previously two dependent steps —
  // both membership lists, then the shared servers' privacy.
  //
  // Cast through the schema path — exactly what the old
  // `ServerMember.find({ user })` query cast did (it also accepts e.g. an
  // `{ _id }` object) — and dedupe by value, so one user passed twice (even
  // in different hex case) counts once, as it did before.
  const castUser = (id: string) =>
    ServerMember.schema.path("user").cast(id) as mongoose.Types.ObjectId;
  const userIds = [
    ...new Map(
      [castUser(userAId), castUser(userBId)].map((oid) => [oid.toHexString(), oid])
    ).values(),
  ];
  const shared = await ServerMember.aggregate<{
    servers: { privacy?: Record<string, unknown> }[];
  }>([
    // `server: { $ne: null }` — a (schema-violating) membership row with a
    // missing/null server must not group into a shared "null" server; the
    // old distinct() never counted one as shared either.
    { $match: { user: { $in: userIds }, server: { $ne: null } } },
    { $group: { _id: "$server", users: { $addToSet: "$user" } } },
    // At least userIds.length distinct members, i.e. all of them.
    { $match: { [`users.${userIds.length - 1}`]: { $exists: true } } },
    {
      $lookup: {
        from: DiscordServer.collection.name,
        localField: "_id",
        foreignField: "_id",
        as: "servers",
      },
    },
    { $project: { "servers.privacy": 1 } },
  ]);
  if (shared.length === 0) return false;

  // A membership whose server doc no longer exists joins to nothing, which
  // is exactly what the old `DiscordServer.find({ _id: { $in } })` returned.
  const servers = shared.flatMap((row) => row.servers);
  return servers.every((s) => s.privacy?.[flag] === false);
}

export const isMemberDmBlocked = (userAId: string, userBId: string) =>
  blockedByEverySharedServer(userAId, userBId, "allowMemberDMs");

export const isFriendRequestBlocked = (userAId: string, userBId: string) =>
  blockedByEverySharedServer(userAId, userBId, "allowFriendRequests");
