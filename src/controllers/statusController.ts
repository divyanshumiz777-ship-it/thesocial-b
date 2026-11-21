import type { Context } from "hono";
import mongoose from "mongoose";
import User from "../models/User.ts";
import { Status, type IStatus, type StatusAudienceMode } from "../models/Status.ts";
import { StatusView } from "../models/StatusView.ts";
import { ACTIVE_ACCOUNT_FILTER } from "../lib/accountStatus.ts";
import { isOwnCloudinaryUrl, deriveVideoThumbnailUrl } from "../lib/cloudinary.ts";
import { getIoInstance } from "../config/socket.ts";

/**
 * Status updates (WhatsApp-style "Status"): text cards, photos and videos
 * that disappear after 24 hours.
 *
 * Who sees what: only FRIENDS, narrowed by the audience the owner picked when
 * posting — all friends, all friends except some, or only some. Blocking in
 * either direction hides everything. Up to 20 can be live at once.
 *
 * Realtime (personal rooms): "status:new" / "status:deleted" to the audience,
 * "status:viewed" to the owner. Clients refetch the feed on the first two.
 */

export const STATUS_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_ACTIVE_STATUSES = 20;
const MAX_VIDEO_SECONDS = 60;
const MAX_AUDIENCE_USERS = 500;

type Lean<T> = T & { _id: mongoose.Types.ObjectId };
type OwnerLean = { _id: mongoose.Types.ObjectId; name: string; username?: string; profilePic?: string };

const ownerView = (u: OwnerLean) => ({
  _id: String(u._id),
  name: u.name,
  username: u.username ?? "",
  profilePic: u.profilePic ?? "",
});

function itemView(s: Lean<IStatus>, opts: { own: boolean; seen?: boolean }) {
  return {
    _id: String(s._id),
    kind: s.kind,
    ...(s.kind === "text" ? { text: s.text ?? "", background: s.background ?? "#128C7E", font: s.font ?? 0 } : {}),
    ...(s.kind !== "text" ? { mediaUrl: s.mediaUrl, thumbnailUrl: s.thumbnailUrl ?? "" } : {}),
    ...(s.kind === "video" ? { duration: s.duration ?? 0 } : {}),
    caption: s.caption ?? "",
    createdAt: s.createdAt,
    expiresAt: s.expiresAt,
    ...(opts.own
      ? { viewCount: s.viewCount ?? 0, audience: { mode: s.audience?.mode ?? "friends", users: (s.audience?.users ?? []).map(String) } }
      : { seen: !!opts.seen }),
  };
}

/** Mongo filter: statuses whose audience includes `viewerId`. */
function audienceIncludes(viewerId: mongoose.Types.ObjectId) {
  return {
    $or: [
      { "audience.mode": "friends" },
      { "audience.mode": "except", "audience.users": { $ne: viewerId } },
      { "audience.mode": "only", "audience.users": viewerId },
    ],
  };
}

function canSee(status: Lean<IStatus>, viewerId: string): boolean {
  const listed = (status.audience?.users ?? []).some((u) => String(u) === viewerId);
  const mode = status.audience?.mode ?? "friends";
  return mode === "friends" || (mode === "except" ? !listed : listed);
}

async function viewerContext(meId: string) {
  const me = await User.findById(meId)
    .select("friends blockedUsers settings.mutedStatusUsers settings.statusPrivacy")
    .lean<{
      friends?: mongoose.Types.ObjectId[];
      blockedUsers?: mongoose.Types.ObjectId[];
      settings?: { mutedStatusUsers?: mongoose.Types.ObjectId[]; statusPrivacy?: { mode?: StatusAudienceMode; users?: mongoose.Types.ObjectId[] } };
    } | null>();
  const blocked = new Set((me?.blockedUsers ?? []).map(String));
  const friendIds = (me?.friends ?? []).map(String).filter((id) => !blocked.has(id));
  return {
    me,
    friendIds,
    friendSet: new Set(friendIds),
    muted: new Set((me?.settings?.mutedStatusUsers ?? []).map(String)),
  };
}

function emitTo(userIds: Iterable<string>, event: string, payload: unknown) {
  try {
    const io = getIoInstance();
    for (const id of userIds) io.to(id).emit(event, payload);
  } catch {
    /* socket not up (tests / cold start) — clients refetch on reconnect */
  }
}

/** Friends of `ownerId` (minus blocks both ways) whom `status` is shared with. */
async function audienceOf(ownerId: string, status: Lean<IStatus>): Promise<string[]> {
  const owner = await User.findById(ownerId).select("friends blockedUsers").lean<{
    friends?: mongoose.Types.ObjectId[];
    blockedUsers?: mongoose.Types.ObjectId[];
  } | null>();
  const blockedByOwner = new Set((owner?.blockedUsers ?? []).map(String));
  const candidates = (owner?.friends ?? []).map(String).filter((id) => !blockedByOwner.has(id) && canSee(status, id));
  if (candidates.length === 0) return [];
  // Drop friends who blocked the owner.
  const blockers = await User.find({ _id: { $in: candidates }, blockedUsers: ownerId }).distinct("_id");
  const blockerSet = new Set(blockers.map(String));
  return candidates.filter((id) => !blockerSet.has(id));
}

// ── GET /status/feed ──────────────────────────────────────────────────────────
export const getStatusFeed = async (c: Context) => {
  const meId: string = c.get("user").id;
  try {
    const meObj = new mongoose.Types.ObjectId(meId);
    const { friendIds, muted } = await viewerContext(meId);
    const now = new Date();

    const [mineRaw, othersRaw, meUser] = await Promise.all([
      Status.find({ owner: meObj, expiresAt: { $gt: now } }).sort({ createdAt: 1 }).lean<Lean<IStatus>[]>(),
      friendIds.length
        ? Status.find({ owner: { $in: friendIds }, expiresAt: { $gt: now }, ...audienceIncludes(meObj) })
            .sort({ createdAt: 1 })
            .limit(2000)
            .lean<Lean<IStatus>[]>()
        : Promise.resolve([] as Lean<IStatus>[]),
      User.findById(meId).select("name username profilePic").lean<OwnerLean | null>(),
    ]);

    const ownerIds = [...new Set(othersRaw.map((s) => String(s.owner)))];
    const [owners, seenRows] = await Promise.all([
      ownerIds.length
        ? User.find({ _id: { $in: ownerIds }, blockedUsers: { $ne: meObj }, ...ACTIVE_ACCOUNT_FILTER })
            .select("name username profilePic")
            .lean<OwnerLean[]>()
        : Promise.resolve([] as OwnerLean[]),
      othersRaw.length
        ? StatusView.find({ viewer: meObj, status: { $in: othersRaw.map((s) => s._id) } }).select("status").lean<{ status: mongoose.Types.ObjectId }[]>()
        : Promise.resolve([] as { status: mongoose.Types.ObjectId }[]),
    ]);
    const ownerById = new Map(owners.map((o) => [String(o._id), o]));
    const seen = new Set(seenRows.map((r) => String(r.status)));

    const groups = new Map<string, { user: ReturnType<typeof ownerView>; items: ReturnType<typeof itemView>[] }>();
    for (const s of othersRaw) {
      const owner = ownerById.get(String(s.owner));
      if (!owner) continue; // blocked us, deactivated, deleted
      const key = String(s.owner);
      if (!groups.has(key)) groups.set(key, { user: ownerView(owner), items: [] });
      groups.get(key)!.items.push(itemView(s, { own: false, seen: seen.has(String(s._id)) }));
    }

    const recent: unknown[] = [];
    const viewed: unknown[] = [];
    const mutedGroups: unknown[] = [];
    const sorted = [...groups.values()]
      .map((g) => {
        const unseenCount = g.items.filter((i) => !("seen" in i && i.seen)).length;
        const latestAt = g.items[g.items.length - 1].createdAt;
        return { ...g, latestAt, unseenCount, allSeen: unseenCount === 0, muted: muted.has(g.user._id) };
      })
      .sort((a, b) => new Date(b.latestAt).getTime() - new Date(a.latestAt).getTime());
    for (const g of sorted) {
      if (g.muted) mutedGroups.push(g);
      else if (g.allSeen) viewed.push(g);
      else recent.push(g);
    }

    return c.json({
      mine: {
        user: meUser ? ownerView(meUser) : { _id: meId, name: "", username: "", profilePic: "" },
        items: mineRaw.map((s) => itemView(s, { own: true })),
      },
      recent,
      viewed,
      muted: mutedGroups,
      limit: MAX_ACTIVE_STATUSES,
    });
  } catch (error) {
    console.error("getStatusFeed error:", error);
    return c.json({ error: "Couldn't load status updates" }, 500);
  }
};

// ── POST /status ──────────────────────────────────────────────────────────────
function cleanAudience(
  raw: unknown,
  friendSet: Set<string>,
  fallback: { mode?: StatusAudienceMode; users?: mongoose.Types.ObjectId[] } | undefined,
): { mode: StatusAudienceMode; users: mongoose.Types.ObjectId[] } | { error: string } {
  const source = (raw && typeof raw === "object" ? raw : fallback) as { mode?: unknown; users?: unknown } | undefined;
  const mode = source?.mode === "except" || source?.mode === "only" ? source.mode : "friends";
  const users = Array.isArray(source?.users)
    ? [...new Set((source!.users as unknown[]).map(String))].filter((id) => friendSet.has(id)).slice(0, MAX_AUDIENCE_USERS)
    : [];
  if (mode === "only" && users.length === 0) return { error: "Pick at least one friend to share with." };
  return { mode, users: mode === "friends" ? [] : users.map((id) => new mongoose.Types.ObjectId(id)) };
}

export const createStatus = async (c: Context) => {
  const meId: string = c.get("user").id;
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Send the status as JSON.", code: "INVALID" }, 400);
  }
  const kind = body.kind;
  if (kind !== "text" && kind !== "image" && kind !== "video") {
    return c.json({ error: "Choose text, a photo or a video.", code: "INVALID" }, 400);
  }
  const text = typeof body.text === "string" ? body.text.trim() : "";
  const caption = typeof body.caption === "string" ? body.caption.trim().slice(0, 700) : "";
  if (kind === "text" && (!text || text.length > 700)) {
    return c.json({ error: text ? "Text status can be at most 700 characters." : "Write something first.", code: "INVALID" }, 400);
  }
  const mediaUrl = typeof body.mediaUrl === "string" ? body.mediaUrl : "";
  if (kind !== "text" && !isOwnCloudinaryUrl(mediaUrl, [kind])) {
    return c.json({ error: "Upload the photo or video first.", code: "INVALID" }, 400);
  }
  const duration = Number(body.duration);
  if (kind === "video" && (!Number.isFinite(duration) || duration <= 0 || duration > MAX_VIDEO_SECONDS)) {
    return c.json({ error: `Videos can be up to ${MAX_VIDEO_SECONDS} seconds.`, code: "INVALID" }, 400);
  }
  const background =
    typeof body.background === "string" && /^#[0-9a-fA-F]{6}$/.test(body.background) ? body.background : "#128C7E";
  const font = Number.isInteger(body.font) && (body.font as number) >= 0 && (body.font as number) <= 4 ? (body.font as number) : 0;
  const thumbnailUrl =
    kind === "image"
      ? mediaUrl
      : kind === "video"
        ? (typeof body.thumbnailUrl === "string" && isOwnCloudinaryUrl(body.thumbnailUrl, ["image", "video"])
            ? body.thumbnailUrl
            : deriveVideoThumbnailUrl(mediaUrl) ?? "")
        : undefined;

  try {
    const { me, friendSet } = await viewerContext(meId);
    const audience = cleanAudience(body.audience, friendSet, me?.settings?.statusPrivacy);
    if ("error" in audience) return c.json({ error: audience.error, code: "INVALID" }, 400);

    const now = Date.now();
    const active = await Status.countDocuments({ owner: meId, expiresAt: { $gt: new Date(now) } });
    if (active >= MAX_ACTIVE_STATUSES) {
      return c.json(
        {
          error: `You can have up to ${MAX_ACTIVE_STATUSES} status updates at a time. Delete one or wait for one to expire.`,
          code: "STATUS_LIMIT",
        },
        409,
      );
    }

    const status = await Status.create({
      owner: meId,
      kind,
      ...(kind === "text" ? { text, background, font } : { mediaUrl, thumbnailUrl }),
      ...(kind === "video" ? { duration: Math.round(duration * 10) / 10 } : {}),
      caption,
      audience,
      expiresAt: new Date(now + STATUS_TTL_MS),
    });
    const lean = status.toObject() as Lean<IStatus>;
    const recipients = await audienceOf(meId, lean);
    emitTo(recipients, "status:new", { ownerId: meId, statusId: String(status._id) });
    emitTo([meId], "status:new", { ownerId: meId, statusId: String(status._id) }); // my other devices

    return c.json({ status: itemView(lean, { own: true }), activeCount: active + 1, limit: MAX_ACTIVE_STATUSES }, 201);
  } catch (error) {
    console.error("createStatus error:", error);
    return c.json({ error: "Couldn't post your status. Please try again." }, 500);
  }
};

// ── DELETE /status/:id ────────────────────────────────────────────────────────
export const deleteStatus = async (c: Context) => {
  const meId: string = c.get("user").id;
  const id = c.req.param("id") ?? "";
  if (!mongoose.Types.ObjectId.isValid(id)) return c.json({ error: "Status not found" }, 404);
  try {
    const status = await Status.findOne({ _id: id, owner: meId }).lean<Lean<IStatus> | null>();
    if (!status) return c.json({ error: "Status not found" }, 404);
    const recipients = await audienceOf(meId, status);
    await Promise.all([Status.deleteOne({ _id: id }), StatusView.deleteMany({ status: id })]);
    emitTo([...recipients, meId], "status:deleted", { ownerId: meId, statusId: id });
    return c.json({ deleted: true });
  } catch (error) {
    console.error("deleteStatus error:", error);
    return c.json({ error: "Couldn't delete that status." }, 500);
  }
};

/** The status, if `meId` may view it right now (friend, in its audience, no blocks, not expired). */
async function visibleStatus(id: string, meId: string): Promise<Lean<IStatus> | null> {
  if (!mongoose.Types.ObjectId.isValid(id)) return null;
  const status = await Status.findOne({ _id: id, expiresAt: { $gt: new Date() } }).lean<Lean<IStatus> | null>();
  if (!status) return null;
  if (String(status.owner) === meId) return status;
  const { friendSet } = await viewerContext(meId);
  if (!friendSet.has(String(status.owner)) || !canSee(status, meId)) return null;
  const blockedMe = await User.exists({ _id: status.owner, blockedUsers: meId });
  return blockedMe ? null : status;
}

// ── POST /status/:id/view ─────────────────────────────────────────────────────
export const markStatusViewed = async (c: Context) => {
  const meId: string = c.get("user").id;
  const id = c.req.param("id") ?? "";
  try {
    const status = await visibleStatus(id, meId);
    if (!status) return c.json({ error: "Status not found" }, 404);
    if (String(status.owner) === meId) return c.json({ seen: true });

    const res = await StatusView.updateOne(
      { status: status._id, viewer: meId },
      { $setOnInsert: { owner: status.owner, viewedAt: new Date(), expiresAt: status.expiresAt } },
      { upsert: true },
    );
    if (res.upsertedCount === 1) {
      const updated = await Status.findOneAndUpdate({ _id: status._id }, { $inc: { viewCount: 1 } }, { new: true })
        .select("viewCount")
        .lean<{ viewCount: number } | null>();
      const viewer = await User.findById(meId).select("name username profilePic").lean<OwnerLean | null>();
      if (viewer) {
        emitTo([String(status.owner)], "status:viewed", {
          statusId: String(status._id),
          viewer: ownerView(viewer),
          viewedAt: new Date().toISOString(),
          viewCount: updated?.viewCount ?? 0,
        });
      }
    }
    return c.json({ seen: true });
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) return c.json({ seen: true }); // raced a duplicate
    console.error("markStatusViewed error:", error);
    return c.json({ error: "Couldn't record the view." }, 500);
  }
};

// ── GET /status/:id/viewers ───────────────────────────────────────────────────
export const getStatusViewers = async (c: Context) => {
  const meId: string = c.get("user").id;
  const id = c.req.param("id") ?? "";
  if (!mongoose.Types.ObjectId.isValid(id)) return c.json({ error: "Status not found" }, 404);
  try {
    const status = await Status.findOne({ _id: id, owner: meId }).select("viewCount").lean<{ viewCount: number } | null>();
    if (!status) return c.json({ error: "Status not found" }, 404);
    const rows = await StatusView.find({ status: id })
      .sort({ viewedAt: -1 })
      .limit(1000)
      .populate<{ viewer: OwnerLean & { accountStatus?: string } }>("viewer", "name username profilePic accountStatus")
      .lean();
    const viewers = rows
      .filter((r) => r.viewer && r.viewer.accountStatus !== "deleted")
      .map((r) => ({ user: ownerView(r.viewer), viewedAt: r.viewedAt }));
    return c.json({ viewers, viewCount: status.viewCount ?? viewers.length });
  } catch (error) {
    console.error("getStatusViewers error:", error);
    return c.json({ error: "Couldn't load who viewed it." }, 500);
  }
};

// ── Privacy (default audience) ────────────────────────────────────────────────
export const getStatusPrivacy = async (c: Context) => {
  const meId: string = c.get("user").id;
  try {
    const me = await User.findById(meId)
      .select("settings.statusPrivacy")
      .populate("settings.statusPrivacy.users", "name username profilePic")
      .lean<{ settings?: { statusPrivacy?: { mode?: StatusAudienceMode; users?: OwnerLean[] } } } | null>();
    const p = me?.settings?.statusPrivacy;
    return c.json({ mode: p?.mode ?? "friends", users: (p?.users ?? []).filter(Boolean).map(ownerView) });
  } catch (error) {
    console.error("getStatusPrivacy error:", error);
    return c.json({ error: "Couldn't load status privacy." }, 500);
  }
};

export const updateStatusPrivacy = async (c: Context) => {
  const meId: string = c.get("user").id;
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Send { mode, users }" }, 400);
  }
  try {
    const { friendSet } = await viewerContext(meId);
    const audience = cleanAudience(body, friendSet, undefined);
    if ("error" in audience) return c.json({ error: audience.error, code: "INVALID" }, 400);
    await User.updateOne(
      { _id: meId },
      { $set: { "settings.statusPrivacy.mode": audience.mode, "settings.statusPrivacy.users": audience.users } },
    );
    return c.json({ mode: audience.mode, users: audience.users.map(String) });
  } catch (error) {
    console.error("updateStatusPrivacy error:", error);
    return c.json({ error: "Couldn't save status privacy." }, 500);
  }
};

// ── Mute someone's updates ────────────────────────────────────────────────────
export const muteStatusUser = async (c: Context) => {
  const meId: string = c.get("user").id;
  const userId = c.req.param("userId") ?? "";
  if (!mongoose.Types.ObjectId.isValid(userId) || userId === meId) return c.json({ error: "Invalid user" }, 400);
  await User.updateOne({ _id: meId }, { $addToSet: { "settings.mutedStatusUsers": new mongoose.Types.ObjectId(userId) } });
  return c.json({ muted: true });
};

export const unmuteStatusUser = async (c: Context) => {
  const meId: string = c.get("user").id;
  const userId = c.req.param("userId") ?? "";
  if (!mongoose.Types.ObjectId.isValid(userId)) return c.json({ error: "Invalid user" }, 400);
  await User.updateOne({ _id: meId }, { $pull: { "settings.mutedStatusUsers": new mongoose.Types.ObjectId(userId) } });
  return c.json({ muted: false });
};
