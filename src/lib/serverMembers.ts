// Server member lists, sized for big servers.
//
// get-server and user-servers used to return EVERY member with a populated
// user on every call. A 10,000-member server made get-server 2.6 MB and
// user-servers 1 MB per request; in a load test the backend fell over (heap
// out of memory) at ~300 concurrent users. Every verified student auto-joins
// their college's default server, so that is the normal case, not an edge.
//
// Now:
//   - get-server returns a PREVIEW (the viewer, staff, then the first members)
//     plus memberCount and membersTruncated.
//   - GET /server/:serverId/members pages through the full list, searches it
//     (?q=) or looks up specific users (?ids=).
// The viewer's own entry is always in the preview, so "am I a member" and
// "what are my roles" checks keep working on older clients.
import mongoose from "mongoose";
import ServerMember from "../models/ServerMember.ts";
import User from "../models/User.ts";
import { memberCounts } from "./memberCounts.ts";
import { escapeRegex, MAX_SEARCH_LENGTH } from "./safeRegex.ts";

export const MEMBER_PREVIEW_LIMIT = 100;
export const MEMBER_PAGE_MAX = 100;
const STAFF_ROLES = ["owner", "admin", "mod"];
const STAFF_PREVIEW_LIMIT = 50;
export const MEMBER_USER_FIELDS = "name profilePic username";

type LeanMember = {
  _id: mongoose.Types.ObjectId;
  user?: { _id?: mongoose.Types.ObjectId } | mongoose.Types.ObjectId | null;
  roles?: string[];
  banned?: { isBanned?: boolean; reason?: string; bannedBy?: unknown } | null;
  muted?: { isMuted?: boolean; reason?: string; mutedBy?: unknown; expiresAt?: Date } | null;
  [key: string]: unknown;
};

export function memberUserId(m: Pick<LeanMember, "user">): string {
  const u = m.user as { _id?: unknown } | null | undefined;
  return String(u?._id ?? u ?? "");
}

export function isStaffRoles(roles: string[] | undefined): boolean {
  return !!roles?.some((r) => STAFF_ROLES.includes(r));
}

/** Ban/mute reasons and who did it are for staff only. */
export function sanitizeMember<T extends LeanMember>(m: T, viewerIsStaff: boolean): T {
  if (viewerIsStaff) return m;
  return {
    ...m,
    banned: m.banned ? { isBanned: m.banned.isBanned } : m.banned,
    muted: m.muted ? { isMuted: m.muted.isMuted, expiresAt: m.muted.expiresAt } : m.muted,
  };
}

/** Users hidden from the viewer: blocked by them or blocking them. */
// Community overview and history are requested together. Never retain a
// completed block lookup or share a mutable set between consumers.
const pendingBlocks = new Map<string, Promise<Set<string>>>();
export async function hiddenUserIdsFor(viewerId: string | undefined): Promise<Set<string>> {
  if (!viewerId || !mongoose.Types.ObjectId.isValid(viewerId)) return new Set();
  let pending = pendingBlocks.get(viewerId);
  if (!pending) {
    pending = readBlocks(viewerId).finally(() => pendingBlocks.delete(viewerId));
    pendingBlocks.set(viewerId, pending);
  }
  return new Set(await pending);
}

async function readBlocks(viewerId: string) {
  const [viewer, blockedBy] = await Promise.all([
    User.findById(viewerId).select("blockedUsers").lean<{ blockedUsers?: unknown[] } | null>(),
    User.find({ blockedUsers: viewerId }, "_id").lean(),
  ]);
  return new Set<string>([
    ...(viewer?.blockedUsers ?? []).map((u) => String(u)),
    ...blockedBy.map((u) => String(u._id)),
  ]);
}

export async function findViewerMembership(serverId: string, viewerId: string | undefined) {
  if (!viewerId || !mongoose.Types.ObjectId.isValid(viewerId)) return null;
  return ServerMember.findOne({ server: serverId, user: viewerId })
    .populate("user", MEMBER_USER_FIELDS)
    .lean<LeanMember | null>();
}

export async function countMembers(serverId: string) {
  const id = new mongoose.Types.ObjectId(serverId);
  return (await memberCounts([id])).get(String(id))!;
}

/**
 * The member preview get-server returns: staff first, then the viewer, then
 * the first members by join order. Bounded no matter how big the server is.
 */
function readPreview(serverId: string) {
  return Promise.all([
    ServerMember.find({ server: serverId, roles: { $in: STAFF_ROLES } })
      .sort({ _id: 1 })
      .limit(STAFF_PREVIEW_LIMIT)
      .populate("user", MEMBER_USER_FIELDS)
      .lean<LeanMember[]>(),
    ServerMember.find({ server: serverId })
      .sort({ _id: 1 })
      .limit(MEMBER_PREVIEW_LIMIT)
      .populate("user", MEMBER_USER_FIELDS)
      .lean<LeanMember[]>(),
    countMembers(serverId),
  ]);
}

// Share only overlapping roster reads. Authorization, blocks and the viewer's
// own membership are resolved independently on every request.
const previews = new Map<string, ReturnType<typeof readPreview>>();
export async function loadMemberPreview(serverId: string, viewerMembership: LeanMember | null) {
  let pending = previews.get(serverId);
  if (!pending) {
    pending = readPreview(serverId).finally(() => previews.delete(serverId));
    previews.set(serverId, pending);
  }
  const [staff, firstPage, counts] = await pending;
  const seen = new Set<string>();
  const members: LeanMember[] = [];
  for (const m of [...staff, ...(viewerMembership ? [viewerMembership] : []), ...firstPage]) {
    const key = String(m._id);
    if (seen.has(key)) continue;
    seen.add(key);
    members.push(m);
  }
  return {
    members,
    memberCount: counts.active,
    membersTruncated: counts.total > members.length,
  };
}

export interface MemberPageOptions {
  limit: number;
  hiddenUserIds: Set<string>;
  cursor?: string | null;
  q?: string | null;
  ids?: string[] | null;
}

/**
 * One page of a server's members. ?ids= looks up specific users (no paging),
 * ?q= searches name/username, otherwise pages by join order. The cursor is
 * the last ServerMember _id of the previous page.
 */
export async function loadMemberPage(serverId: string, opts: MemberPageOptions) {
  const serverOid = new mongoose.Types.ObjectId(serverId);
  // Exclude hidden users before counting the lookahead row, including in search.
  const hidden = Array.from(opts.hiddenUserIds, (id) => new mongoose.Types.ObjectId(id));
  const visible = hidden.length ? { user: { $nin: hidden } } : {};
  if (opts.ids) {
    const ids = opts.ids.filter((id) => mongoose.Types.ObjectId.isValid(id)).slice(0, MEMBER_PAGE_MAX);
    const members = await ServerMember.find({ server: serverOid, user: { $in: ids, $nin: hidden } })
      .populate("user", MEMBER_USER_FIELDS)
      .lean<LeanMember[]>();
    return { members, nextCursor: null as string | null };
  }

  const cursorFilter =
    opts.cursor && mongoose.Types.ObjectId.isValid(opts.cursor)
      ? { _id: { $gt: new mongoose.Types.ObjectId(opts.cursor) } }
      : {};
  const q = typeof opts.q === "string" ? opts.q.trim().slice(0, MAX_SEARCH_LENGTH) : "";
  let rows: LeanMember[];
  if (q) {
    const rx = new RegExp(escapeRegex(q), "i");
    rows = await ServerMember.aggregate<LeanMember>([
      { $match: { server: serverOid, ...visible, ...cursorFilter } },
      { $sort: { _id: 1 } },
      {
        $lookup: {
          from: User.collection.name,
          localField: "user",
          foreignField: "_id",
          pipeline: [{ $project: { name: 1, profilePic: 1, username: 1 } }],
          as: "user",
        },
      },
      { $unwind: "$user" },
      { $match: { $or: [{ "user.name": rx }, { "user.username": rx }] } },
      { $limit: opts.limit + 1 },
    ]);
  } else {
    rows = await ServerMember.find({ server: serverOid, ...visible, ...cursorFilter })
      .sort({ _id: 1 })
      .limit(opts.limit + 1)
      .populate("user", MEMBER_USER_FIELDS)
      .lean<LeanMember[]>();
  }
  const hasMore = rows.length > opts.limit;
  const members = hasMore ? rows.slice(0, opts.limit) : rows;
  return { members, nextCursor: hasMore ? String(members[members.length - 1]._id) : null };
}
