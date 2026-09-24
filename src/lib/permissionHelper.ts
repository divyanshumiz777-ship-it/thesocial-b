import DiscordServer from "../models/DiscordServer.ts";

export const checkPermission = async (
  serverId: string,
  userId: string,
  requiredRole: string
): Promise<boolean> => {
  // exists(), not findOne(): only the yes/no is used, and findOne shipped
  // back the whole server document (embedded members + joinRequests arrays)
  // on every permission check.
  const server = await DiscordServer.exists({
    _id: serverId,
    $or: [
      { owner: userId },
      {
        members: {
          $elemMatch: { user: userId, roles: { $in: [requiredRole, "owner"] } },
        },
      },
    ],
  });

  return !!server;
};
