import { Context } from "hono";
import { Reel } from "../models/Reel.ts";
import { UserReelInteraction } from "../models/UserReelInteraction.ts";
import { ReelComment } from "../models/ReelComment.ts";
import User from "../models/User.ts";
import Follow from "../models/Follow.ts";
import { Types } from "mongoose";
import { getIoInstance } from "../config/socket.ts";
import {
  isReelEventStreamEnabled,
  publishReelEvent,
  computeCompletionRate,
} from "../lib/reelEventStream.ts";
import { getPersonalizedFeed } from "../lib/reelRecommendation.ts";
import {
  isRecommendationServiceEnabled,
  fetchRecommendedFeed,
} from "../lib/aiServiceClient.ts";
import { canViewFullProfile } from "../lib/profilePrivacy.ts";
import { canViewRelationships } from "./followController.ts";
import { filterReelsVisibleTo } from "../lib/creatorVisibility.ts";
import {
  forwardGenerateReelCaptions,
  forwardDeleteContent,
  forwardIngestDocument,
  isChatServiceEnabled,
} from "../lib/chatServiceClient.ts";
import logger from "../lib/logger.ts";
import { deriveVideoThumbnailUrl, isOwnCloudinaryUrl } from "../lib/cloudinary.ts";
import { getProfileVisibility } from "../lib/profilePrivacy.ts";
import { getAllowedOrigins } from "../lib/corsOrigins.ts";

const MAX_PINNED_REELS = 3;
const MAX_COMMENT_LENGTH = 500;
const MAX_CAPTION_LENGTH = 500;
const MAX_TAGS = 10;

const REDACTED_AUTHOR = { name: "Private User", profilePic: "", username: undefined };

const COMMENT_AUTHOR_FIELDS = "name profilePic username settings.privacy.profileVisibility";

/** A 24-hex ObjectId string. Anything else used to reach
 * `Types.ObjectId.createFromHexString` / a cast and surface as a 500. */
export const isObjectIdString = (v: unknown): v is string =>
  typeof v === "string" && /^[a-f0-9]{24}$/i.test(v);

const isDuplicateKey = (err: unknown) => (err as { code?: number })?.code === 11000;

/** The web page a shared reel link opens (frontend app/reels/[reelId]). */
export const reelShareUrl = (reelId: string) => `${getAllowedOrigins()[0]}/reels/${reelId}`;

/**
 * The client-facing shape of a comment. `likedBy` is dropped — it is the full
 * list of user ids who liked it (unbounded, and nobody's business), and the
 * author's privacy setting is only needed server-side for redaction.
 */
function publicComment(raw: any) {
  const { likedBy: _likedBy, ...rest } = raw;
  const author = rest.user_id;
  if (author && typeof author === "object" && "settings" in author) {
    const { settings: _settings, ...authorRest } = author;
    rest.user_id = authorRest;
  }
  return rest;
}

/**
 * One idempotent write per interaction event. Upsert, so the first event for
 * a user+reel creates the row; on the unique {user_id, reel_id} index, two
 * concurrent FIRST events race and the loser's insert fails with E11000 —
 * which used to surface as a 500 (e.g. "view" and "like" on a brand-new reel
 * fired a few ms apart). By the time it fails the row exists, so retrying is
 * a plain update.
 */
async function upsertInteraction(
  user_id: Types.ObjectId,
  reel_id: Types.ObjectId,
  update: Record<string, unknown>,
) {
  const filter = { user_id, reel_id };
  try {
    await UserReelInteraction.updateOne(filter, update, { upsert: true });
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
    await UserReelInteraction.updateOne(filter, update);
  }
}

const TRACKABLE_EVENTS = new Set([
  "view",
  "watch_time",
  "like",
  "share",
  "comment",
  "skip",
  "follow_creator",
  "completed",
  "save",
  "rewatch",
]);

/**
 * Redacts a populated user_id/creator_id ref to identity-only when the
 * viewer can't see that author's full profile (private/friends/followers
 * tiers). Keeps the same shape so existing frontend rendering doesn't branch.
 */
/**
 * Pure: the viewer's friend set and the set of these authors they follow are
 * passed in, so the caller can load them concurrently with its own reads
 * rather than after them.
 */
function redactRestrictedAuthors<T extends { user_id?: any }>(
  docs: T[],
  viewerId: string,
  friendSet: Set<string>,
  followingSet: Set<string>,
): T[] {
  return docs.map((d) => {
    const author = d.user_id;
    const authorId = author?._id?.toString();
    if (!author || !authorId || authorId === viewerId) return d;

    const allowed = canViewFullProfile(author, {
      viewerId,
      isFriend: friendSet.has(authorId),
      isFollower: followingSet.has(authorId),
    });
    if (allowed) return d;

    return { ...d, user_id: { _id: author._id, ...REDACTED_AUTHOR } };
  });
}

const broadcastToRoom = (room: string, event: string, payload: object) => {
  try {
    getIoInstance().to(room).emit(event, payload);
  } catch {
    // socket not initialised yet in tests / cold start — safe to ignore
  }
};

const broadcastReel = (reelId: string, event: string, payload: object) =>
  broadcastToRoom(`reel:${reelId}`, event, payload);

// Fire-and-forget — never awaited by createReel. Captions are a nice-to-have
// enhancement, never a gate on the reel existing/being playable; a reel with
// captionsStatus="unavailable" just renders with no <track> element.
async function generateReelCaptionsAsync(reelId: string, videoUrl: string) {
  try {
    const result = await forwardGenerateReelCaptions(videoUrl);
    await Reel.updateOne(
      { _id: reelId },
      result
        ? { $set: { captionsVtt: result.vtt, captionsStatus: "ready" } }
        : { $set: { captionsStatus: "unavailable" } },
    );
    // Captions finish well after the reel is already on people's screens —
    // without this, the CC control only appeared after a feed reload.
    if (result) {
      broadcastReel(reelId, "reel:captions-updated", { reelId, captionsStatus: "ready" });
    }
  } catch (err) {
    console.error("Caption generation failed for reel", reelId, err);
    await Reel.updateOne({ _id: reelId }, { $set: { captionsStatus: "unavailable" } }).catch(() => {});
  }
}

const broadcastCreator = (creatorId: string, event: string, payload: object) =>
  broadcastToRoom(`creator:${creatorId}`, event, payload);

/**
 * Puts a user's like on a reel into the DESIRED state — not a toggle.
 *
 * "like" used to flip whatever was stored. A request that reached the server
 * but whose response was lost (a timeout, a cold start), then retried, flipped
 * it straight back — the user tapped Like once and ended up not liking it. A
 * stale client (interactions batch failed to load, so the heart showed empty
 * on an already-liked reel) had the same effect in reverse. With an explicit
 * target state every retry is a no-op.
 *
 * Both writes are conditional, so concurrent requests can't double-count:
 * the interaction row only changes if it isn't already in the target state,
 * and likeCount only moves when it did. `desired` undefined is the legacy
 * toggle (older clients), resolved against the stored state once.
 *
 * Returns null when the reel doesn't exist or was deleted.
 */
async function setReelLike(
  user_id: Types.ObjectId,
  reel_id: Types.ObjectId,
  desired: boolean | undefined,
): Promise<{ liked: boolean; likeCount: number; changed: boolean } | null> {
  const [exists, current] = await Promise.all([
    Reel.exists({ _id: reel_id, isDeleted: false }),
    desired === undefined
      ? UserReelInteraction.findOne({ user_id, reel_id }).select("liked").lean()
      : Promise.resolve(null),
  ]);
  if (!exists) return null;
  const target = desired ?? !current?.liked;

  const now = new Date();
  let changed = false;
  try {
    const res = await UserReelInteraction.updateOne(
      { user_id, reel_id, liked: target ? { $ne: true } : true },
      { $set: { liked: target, last_interaction_at: now, updated_at: now } },
      // Only a like can create the row — unliking something never liked is a no-op.
      { upsert: target },
    );
    changed = res.modifiedCount + res.upsertedCount > 0;
  } catch (err) {
    // The row exists and is already liked: the conditional filter skipped it,
    // so the upsert tried to insert a second row and hit the unique index.
    if (!isDuplicateKey(err)) throw err;
  }

  let reel: { likeCount: number } | null;
  if (changed && target) {
    reel = await Reel.findOneAndUpdate(
      { _id: reel_id },
      { $inc: { likeCount: 1 } },
      { new: true, projection: { likeCount: 1 } },
    ).lean();
  } else if (changed) {
    reel =
      (await Reel.findOneAndUpdate(
        { _id: reel_id, likeCount: { $gt: 0 } },
        { $inc: { likeCount: -1 } },
        { new: true, projection: { likeCount: 1 } },
      ).lean()) ??
      // Already at 0: nothing to decrement.
      (await Reel.findById(reel_id).select("likeCount").lean());
  } else {
    reel = await Reel.findById(reel_id).select("likeCount").lean();
  }
  return { liked: target, likeCount: Math.max(0, reel?.likeCount ?? 0), changed };
}

/** The interaction-row update for every event except "like" (setReelLike). */
function interactionUpdateFor(
  event_type: string,
  body: { watch_time?: unknown; saved?: unknown },
): Record<string, unknown> {
  const now = new Date();
  const base = { last_interaction_at: now, updated_at: now };
  switch (event_type) {
    case "view":
      return { $set: { ...base, watch_time: 0 } };
    case "watch_time": {
      const wt = Number(body.watch_time);
      return { $set: Number.isFinite(wt) && wt >= 0 ? { ...base, watch_time: wt } : base };
    }
    case "share":
      return { $set: { ...base, shared: true } };
    case "comment":
      return { $set: { ...base, commented: true } };
    case "skip":
      return { $set: { ...base, skipped: true } };
    case "follow_creator":
      return { $set: { ...base, follow_creator: true } };
    case "completed":
      return { $set: { ...base, completed: true } };
    case "save":
      // Explicit state, same reasoning as likes. Clients only ever sent this
      // event when SAVING, but it used to toggle — save, unsave, save left the
      // row saved:false. No `saved` field means "saved".
      return { $set: { ...base, saved: typeof body.saved === "boolean" ? body.saved : true } };
    case "rewatch":
      return { $set: base, $inc: { rewatch_count: 1 } };
  }
  return { $set: base };
}

/**
 * Hydrate Recommendation Service reel IDs back into the exact response shape the
 * feed already returns (populated Reel docs), preserving recommendation order.
 * Reads only — no writes.
 */
const hydratePersonalizedReels = async (
  reelIds: string[],
): Promise<any[]> => {
  const objectIds = reelIds
    .map((id) => {
      try {
        return Types.ObjectId.createFromHexString(id);
      } catch {
        return null;
      }
    })
    .filter((id): id is Types.ObjectId => id !== null);

  if (objectIds.length === 0) return [];

  const reels = await Reel.find({
    _id: { $in: objectIds },
    isDeleted: false,
  })
    .select("-captionsVtt")
    .populate("creator_id", "name profilePic");

  // Preserve the order returned by the Recommendation Service.
  const byId = new Map<string, any>(
    reels.map((r: any) => [r._id.toString(), r]),
  );
  return reelIds.map((id) => byId.get(id)).filter((r) => r != null);
};

/**
 * Personalized feed source with gated Recommendation Service integration.
 *
 * REC_SERVICE_ENABLED=false (default): returns the existing heuristic feed
 * (reelRecommendation.getPersonalizedFeed) exactly as before.
 *
 * REC_SERVICE_ENABLED=true: calls the Recommendation Service (250ms timeout,
 * 1 retry, circuit breaker). On timeout / unavailable / empty / invalid /
 * breaker-open / any exception it immediately falls back to the heuristic.
 * The rec path never throws; the response shape is unchanged.
 */
export const resolvePersonalizedFeed = async (
  userId: string,
  limit: number,
): Promise<any[]> => {
  // Both sources (recommendation service and heuristic fallback) rank by
  // engagement/recency only, so blocks and profile privacy are enforced here,
  // at the single exit, rather than trusted to either source.
  return filterReelsVisibleTo(userId, await resolveUnfilteredFeed(userId, limit));
};

const resolveUnfilteredFeed = async (
  userId: string,
  limit: number,
): Promise<any[]> => {
  if (isRecommendationServiceEnabled()) {
    try {
      // retries: 0 — fetchRecommendedFeed's own retry loop doesn't forward
      // its retries option down into callInternalService, so leaving this
      // unset let a slow-but-not-yet-tripped-breaker service cost up to
      // ~500ms (two back-to-back 250ms-timeout attempts) before falling
      // back. Capping at a single attempt bounds worst-case added latency to
      // ~250ms and lets the circuit breaker — not per-request retries —
      // absorb sustained slowness.
      const reelIds = await fetchRecommendedFeed(userId, { limit, retries: 0 });
      if (reelIds && reelIds.length > 0) {
        const hydrated = await hydratePersonalizedReels(reelIds);
        if (hydrated.length > 0) {
          logger.info(
            { userId, reason: "rec-ok", count: hydrated.length },
            "resolvePersonalizedFeed: served from recommendation service",
          );
          return hydrated;
        }
        logger.info(
          { userId, reason: "empty-hydration" },
          "resolvePersonalizedFeed: recommendation ids returned no hydratable reels — falling back",
        );
      } else {
        logger.info(
          { userId, reason: "empty-or-unavailable" },
          "resolvePersonalizedFeed: recommendation service returned nothing — falling back",
        );
      }
    } catch (error) {
      logger.warn(
        { userId, reason: "exception", error: error instanceof Error ? error.message : String(error) },
        "resolvePersonalizedFeed: recommendation service call threw — falling back to heuristic",
      );
    }
  } else {
    logger.debug({ userId, reason: "disabled" }, "resolvePersonalizedFeed: recommendation service disabled");
  }
  // Default + fallback: existing heuristic — behavior identical to today.
  return getPersonalizedFeed(userId, limit);
};

export const trackReelEvent = async (c: Context) => {
  try {
    const user_id = c.get("user").id;
    const body = await c.req.json().catch(() => null);
    const { reel_id, event_type, watch_time } = body ?? {};

    if (!reel_id || !event_type) {
      return c.json(
        { error: "Missing required fields: reel_id, event_type" },
        400,
      );
    }
    if (!isObjectIdString(reel_id)) {
      return c.json({ error: "Invalid reel_id" }, 400);
    }
    if (!TRACKABLE_EVENTS.has(event_type)) {
      return c.json({ error: `Unknown event_type: ${String(event_type)}` }, 400);
    }

    const userObj = Types.ObjectId.createFromHexString(user_id);
    const reelObj = Types.ObjectId.createFromHexString(reel_id);
    const response: Record<string, unknown> = { message: "Event tracked successfully" };

    if (event_type === "like") {
      const result = await setReelLike(
        userObj,
        reelObj,
        typeof body.liked === "boolean" ? body.liked : undefined,
      );
      if (!result) return c.json({ error: "Reel not found" }, 404);
      if (result.changed) {
        // Absolute count, plus who and to what: the liker's OTHER devices
        // use userId+liked to update their own heart, everyone else just
        // takes the count.
        broadcastReel(reel_id, "reel:like-updated", {
          reelId: reel_id,
          likeCount: result.likeCount,
          userId: user_id,
          liked: result.liked,
        });
      }
      response.liked = result.liked;
      response.likeCount = result.likeCount;
    } else {
      // The interaction row is written BEFORE the counter: if it fails, the
      // count must not move.
      await upsertInteraction(userObj, reelObj, interactionUpdateFor(event_type, body));
      if (event_type === "view") {
        await Reel.updateOne({ _id: reelObj, isDeleted: false }, { $inc: { viewCount: 1 } });
      } else if (event_type === "share") {
        const updated = await Reel.findOneAndUpdate(
          { _id: reelObj, isDeleted: false },
          { $inc: { shareCount: 1 } },
          { new: true, projection: { shareCount: 1 } },
        ).lean();
        if (updated) {
          broadcastReel(reel_id, "reel:share-updated", {
            reelId: reel_id,
            shareCount: updated.shareCount,
          });
          response.shareCount = updated.shareCount;
        }
      }
    }

    // Fire-and-forget: mirror the event to the Redis Stream for the
    // Recommendation Service. Fully gated (REC_EVENT_STREAM_ENABLED, default
    // OFF). Runs in a detached async task that is never awaited and never
    // throws, so it cannot block or affect this response. The reel-duration
    // lookup (for completion_rate) only runs when watch_time is present; if the
    // duration is unavailable, completion_rate is null.
    if (isReelEventStreamEnabled()) {
      void (async () => {
        let completion_rate: number | null = null;
        if (typeof watch_time === "number") {
          const reel = await Reel.findById(reel_id).select("duration");
          completion_rate = computeCompletionRate(watch_time, reel?.duration);
        }
        await publishReelEvent({
          user_id,
          reel_id,
          event_type,
          watch_time,
          completion_rate,
          ts: Date.now(),
        });
      })().catch(() => {});
    }

    return c.json(response, 200);
  } catch (error) {
    console.error("Error tracking reel event:", error);
    return c.json({ error: "Failed to track reel event" }, 500);
  }
};

/** Lower-cased, '#'-stripped, de-duplicated, capped — the same normalisation
 * both upload modals already apply, enforced here for any other caller. */
function normalizeTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const out = new Set<string>();
  for (const t of tags) {
    if (typeof t !== "string") continue;
    const clean = t.trim().toLowerCase().replace(/^#+/, "").slice(0, 50);
    if (clean) out.add(clean);
    if (out.size >= MAX_TAGS) break;
  }
  return [...out];
}

export const createReel = async (c: Context) => {
  try {
    const creator_id = c.get("user").id;
    const body = await c.req.json().catch(() => null);
    const {
      videoUrl,
      thumbnailUrl,
      caption,
      tags,
      language,
      audio_id,
      audioName,
      duration,
    } = body ?? {};

    const durationSeconds = Number(duration);
    if (typeof videoUrl !== "string" || !videoUrl.trim() || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
      return c.json(
        { error: "Missing required fields: videoUrl, duration" },
        400,
      );
    }
    // Only media our own upload endpoint produced (see isOwnCloudinaryUrl).
    if (!isOwnCloudinaryUrl(videoUrl, ["video"])) {
      return c.json({ error: "videoUrl must be a video uploaded to TheSocial" }, 400);
    }
    if (thumbnailUrl != null && thumbnailUrl !== "" && !isOwnCloudinaryUrl(thumbnailUrl, ["image", "video"])) {
      return c.json({ error: "thumbnailUrl must be an image uploaded to TheSocial" }, 400);
    }
    if (caption != null && (typeof caption !== "string" || caption.length > MAX_CAPTION_LENGTH)) {
      // Previously reached the schema's maxlength validator and came back as
      // a bare 500 "Failed to create reel" with no hint why.
      return c.json({ error: `Caption must be ${MAX_CAPTION_LENGTH} characters or fewer` }, 400);
    }

    const creatorObj = Types.ObjectId.createFromHexString(creator_id);

    // Retry-safe. The video was already uploaded in a separate request, so
    // its URL is unique to this one upload: a "create" that reached the
    // server but whose response was lost (timeout, cold start, a client
    // retry) finds the reel it already made instead of publishing the same
    // video twice.
    const existing = await Reel.findOne({ creator_id: creatorObj, videoUrl, isDeleted: false })
      .select("-captionsVtt")
      .populate("creator_id", "name profilePic");
    if (existing) {
      return c.json({ message: "Reel created successfully", reel: existing, duplicate: true }, 200);
    }

    // The uploader never sends a thumbnail today — derive one from the
    // video's own first frame rather than leaving every reel without a
    // thumbnail. Only used as a fallback: an explicitly supplied
    // thumbnailUrl (if a future upload flow ever sends one) still wins.
    const resolvedThumbnailUrl = thumbnailUrl || deriveVideoThumbnailUrl(videoUrl);

    const reel = new Reel({
      creator_id: creatorObj,
      videoUrl,
      thumbnailUrl: resolvedThumbnailUrl,
      caption: typeof caption === "string" ? caption.trim() : undefined,
      tags: normalizeTags(tags),
      language: typeof language === "string" && language ? language : "en",
      audio_id,
      audioName,
      duration: durationSeconds,
    });

    await reel.save();

    await reel.populate("creator_id", "name profilePic");

    void generateReelCaptionsAsync(reel._id.toString(), videoUrl);

    // Index the reel so it is findable by caption/tags right away (mirrors the
    // forwardDeleteContent call in the soft-delete path below). The chunker
    // enforces its own rule that only public, non-deleted reels are indexed,
    // so a private draft correctly produces no chunks rather than needing a
    // condition here.
    if (isChatServiceEnabled()) {
      void forwardIngestDocument("reel", reel._id.toString());
    }

    // Only worth telling followers about public reels — a private draft
    // publishing shouldn't ping everyone who follows this creator.
    if (reel.isPublic) {
      broadcastCreator(creator_id, "creator:newReel", {
        creatorId: creator_id,
        reelId: reel._id.toString(),
        thumbnail: reel.thumbnailUrl ?? "",
      });
    }

    return c.json({ message: "Reel created successfully", reel }, 201);
  } catch (error) {
    console.error("Error creating reel:", error);
    return c.json({ error: "Failed to create reel" }, 500);
  }
};

// Public, no-auth preview for share links — ReelsTab.tsx's handleShare()
// builds a link to /reels/:reelId via navigator.share/clipboard, but no
// matching page/route ever existed, so every reel share 404s for whoever
// receives it. This only exposes fields already fine for anyone with the
// link to see (no email, unlike the authenticated getReelById below).
export const getPublicReelPreview = async (c: Context) => {
  try {
    const { reelId } = c.req.param();
    if (!isObjectIdString(reelId)) return c.json({ error: "Reel not found" }, 404);
    const reel = await Reel.findOne({ _id: reelId, isDeleted: false })
      .select("videoUrl thumbnailUrl caption likeCount commentCount shareCount creator_id")
      .populate("creator_id", "name profilePic")
      .lean();
    if (!reel) {
      return c.json({ error: "Reel not found" }, 404);
    }
    return c.json({ reel }, 200);
  } catch (error) {
    console.error("Error fetching public reel preview:", error);
    return c.json({ error: "Failed to fetch reel" }, 500);
  }
};

// Public, no-auth — a <track src> request from a <video> element can't carry
// an Authorization header, so this must be reachable without one, same as
// getPublicReelPreview above. Returns 404 both when the reel doesn't exist
// and when captions were never generated/failed — the frontend only ever
// renders the <track> element when captionsStatus is already known to be
// "ready" (see ReelsTab.tsx), so a 404 here would only happen for a stale
// reference or a direct hit on this URL.
export const getReelCaptionsVtt = async (c: Context) => {
  try {
    const { reelId } = c.req.param();
    if (!isObjectIdString(reelId)) return c.json({ error: "Captions not available" }, 404);
    const reel = await Reel.findOne({ _id: reelId, isDeleted: false })
      .select("captionsVtt captionsStatus")
      .lean();
    if (!reel || reel.captionsStatus !== "ready" || !reel.captionsVtt) {
      return c.json({ error: "Captions not available" }, 404);
    }
    return c.text(reel.captionsVtt, 200, { "Content-Type": "text/vtt; charset=utf-8" });
  } catch (error) {
    console.error("Error fetching reel captions:", error);
    return c.json({ error: "Failed to fetch captions" }, 500);
  }
};

export const getReelById = async (c: Context) => {
  try {
    const { reelId } = c.req.param();
    if (!isObjectIdString(reelId)) return c.json({ error: "Reel not found" }, 404);

    // Deleted reels are gone (they used to come back from here), the creator's
    // email is nobody else's business, and the VTT body is fetched separately
    // by whoever actually turns captions on. Clients also call this to refresh
    // a reel's live counts when it comes on screen — a 404 tells them it was
    // deleted in the meantime.
    const reel = await Reel.findOne({ _id: reelId, isDeleted: false })
      .select("-captionsVtt")
      .populate("creator_id", "name profilePic");

    // Same visibility rule as the creator's grid: a reel from someone who
    // blocked you (or whose profile you may not see) reads as not found, not
    // as "forbidden", so a share link doesn't confirm the reel exists.
    if (!reel || (await filterReelsVisibleTo(c.get("user")?.id, [reel])).length === 0) {
      return c.json({ error: "Reel not found" }, 404);
    }

    return c.json({ reel, shareUrl: reelShareUrl(reelId) }, 200);
  } catch (error) {
    console.error("Error fetching reel:", error);
    return c.json({ error: "Failed to fetch reel" }, 500);
  }
};

export const getUserReels = async (c: Context) => {
  try {
    const { userId } = c.req.param();
    const viewer = c.get("user");
    if (!isObjectIdString(userId)) return c.json({ error: "User not found" }, 404);
    const limit = Math.min(
      Number.parseInt(c.req.query("limit") ?? "20", 10) || 20,
      50,
    );
    const sort = c.req.query("sort") ?? "newest";

    // Cursor mode (opaque skip-offset token) takes precedence when present —
    // this is what the infinite-scroll grid uses. Page mode is kept as-is for
    // existing callers (e.g. the one-shot limit=50 fetch predating this).
    const cursorParam = c.req.query("cursor");
    const page = cursorParam ? null : Math.max(1, Number.parseInt(c.req.query("page") ?? "1", 10) || 1);
    const skip = cursorParam
      ? Math.max(Number.parseInt(cursorParam, 10) || 0, 0)
      : (page! - 1) * limit;

    if (!(await canViewRelationships(userId, viewer.id))) {
      return c.json(
        {
          restricted: true,
          message:
            "This creator's reels are not available due to their privacy settings.",
          reels: [],
          nextCursor: null,
          pagination: { total: 0, page: page ?? 1, limit, pages: 0 },
        },
        200,
      );
    }

    const filter = {
      creator_id: Types.ObjectId.createFromHexString(userId),
      isDeleted: false,
    };

    // Pinned reels always float to the top regardless of sort — matches
    // Instagram's actual behavior (pinning isn't a separate filter mode).
    const sortSpec: Record<string, 1 | -1> =
      sort === "popular"
        ? { isPinned: -1, viewCount: -1, shareCount: -1, likeCount: -1 }
        : sort === "liked"
          ? { isPinned: -1, likeCount: -1, created_at: -1 }
          : { isPinned: -1, created_at: -1 };

    const [reels, total] = await Promise.all([
      Reel.find(filter)
        .sort(sortSpec)
        .skip(skip)
        .limit(limit)
        .select("-captionsVtt")
        .populate("creator_id", "name profilePic"),
      Reel.countDocuments(filter),
    ]);

    const hasMore = skip + reels.length < total;

    return c.json(
      {
        restricted: false,
        reels,
        nextCursor: hasMore ? String(skip + limit) : null,
        pagination: {
          total,
          page: page ?? Math.floor(skip / limit) + 1,
          limit,
          pages: Math.ceil(total / limit),
        },
      },
      200,
    );
  } catch (error) {
    console.error("Error fetching user reels:", error);
    return c.json({ error: "Failed to fetch user reels" }, 500);
  }
};

export const togglePinReel = async (c: Context) => {
  try {
    const { reelId } = c.req.param();
    const userId = c.get("user").id;
    if (!isObjectIdString(reelId)) return c.json({ error: "Reel not found" }, 404);
    // Optional explicit target state — a retried PATCH (or a double click)
    // used to flip it back. Absent means toggle (older clients).
    const body = await c.req.json().catch(() => null);

    const reel = await Reel.findOne({ _id: reelId, isDeleted: false });
    if (!reel) return c.json({ error: "Reel not found" }, 404);
    if (reel.creator_id.toString() !== userId) {
      return c.json({ error: "Unauthorized to pin this reel" }, 403);
    }

    const target = typeof body?.pinned === "boolean" ? body.pinned : !reel.isPinned;
    if (target !== reel.isPinned) {
      if (target) {
        const pinnedCount = await Reel.countDocuments({
          creator_id: reel.creator_id,
          isPinned: true,
          isDeleted: false,
        });
        if (pinnedCount >= MAX_PINNED_REELS) {
          return c.json(
            { error: `You can pin up to ${MAX_PINNED_REELS} reels` },
            400,
          );
        }
        reel.isPinned = true;
        reel.pinnedAt = new Date();
      } else {
        reel.isPinned = false;
        reel.pinnedAt = undefined;
      }
      await reel.save();
      broadcastCreator(userId, "creator:reelUpdated", {
        creatorId: userId,
        reelId,
        isPinned: reel.isPinned,
      });
    }

    return c.json({
      message: reel.isPinned ? "Reel pinned" : "Reel unpinned",
      isPinned: reel.isPinned,
    });
  } catch (error) {
    console.error("Error toggling pin:", error);
    return c.json({ error: "Failed to toggle pin" }, 500);
  }
};

export const deleteReel = async (c: Context) => {
  try {
    const { reelId } = c.req.param();
    const userId = c.get("user").id;
    if (!isObjectIdString(reelId)) return c.json({ error: "Reel not found" }, 404);

    const reel = await Reel.findById(reelId).select("creator_id isDeleted").lean();

    if (!reel) {
      return c.json({ error: "Reel not found" }, 404);
    }

    if (reel.creator_id.toString() !== userId) {
      return c.json({ error: "Unauthorized to delete this reel" }, 403);
    }

    // Conditional, so a retried DELETE (or two tabs) is a no-op the second
    // time instead of re-announcing the deletion.
    const res = await Reel.updateOne(
      { _id: reelId, isDeleted: false },
      { $set: { isDeleted: true, isPinned: false, updated_at: new Date() } },
    );

    if (res.modifiedCount > 0) {
      // Everyone currently watching it, and every open profile grid of this
      // creator, drop it now — it used to keep playing (and accepting likes
      // and comments) on other screens until their next full reload.
      broadcastReel(reelId, "reel:deleted", { reelId });
      broadcastCreator(userId, "creator:reelDeleted", { creatorId: userId, reelId });

      // Best-effort — the soft-delete has already committed either way; a
      // failure here only means this reel keeps surfacing through
      // search/the assistant a while longer, never a reason to roll it back.
      if (isChatServiceEnabled()) {
        void forwardDeleteContent("source", reelId, "reel");
      }
    }

    return c.json({ message: "Reel deleted successfully" }, 200);
  } catch (error) {
    console.error("Error deleting reel:", error);
    return c.json({ error: "Failed to delete reel" }, 500);
  }
};

export const getComments = async (c: Context) => {
  try {
    const { reelId } = c.req.param();
    const userId = c.get("user").id;
    if (!isObjectIdString(reelId)) return c.json({ error: "Reel not found" }, 404);

    const limit = Math.min(Math.max(Number.parseInt(c.req.query("limit") ?? "20", 10) || 20, 1), 50);
    // Cursor mode: `before` = the oldest comment id the client already has.
    // Offset paging (`page`) shifted by one row for every comment posted
    // while the panel was open — now that new comments arrive live, "load
    // more" then repeated or skipped comments. `page` is kept for older
    // clients.
    const before = c.req.query("before");
    if (before !== undefined && before !== "" && !isObjectIdString(before)) {
      return c.json({ error: "Invalid cursor" }, 400);
    }
    const page = Math.max(1, Number.parseInt(c.req.query("page") ?? "1", 10) || 1);
    const skip = before !== undefined ? 0 : (page - 1) * limit;

    const reelObj = Types.ObjectId.createFromHexString(reelId);
    const filter = { reel_id: reelObj, isDeleted: false, parentCommentId: null };
    const pageFilter = before
      ? { ...filter, _id: { $lt: Types.ObjectId.createFromHexString(before) } }
      : filter;

    // Round trip 1: the page (one extra row to know if there's more), the
    // total, the viewer's friends and the reel itself are independent.
    // Round trip 2: the authors' profiles (populate) and which of those
    // authors the viewer follows — both need only the page's author ids.
    const [rows, total, viewer, reel] = await Promise.all([
      ReelComment.find(pageFilter)
        .sort({ _id: -1 })
        .skip(skip)
        .limit(limit + 1),
      ReelComment.countDocuments(filter),
      User.findById(userId).select("friends"),
      Reel.findOne({ _id: reelObj, isDeleted: false }).select("creator_id").lean(),
    ]);
    if (!reel) return c.json({ error: "Reel not found" }, 404);

    const hasMore = rows.length > limit;
    const comments = hasMore ? rows.slice(0, limit) : rows;

    const authorIds = Array.from(
      new Set(
        comments
          .map((c: any) => c.user_id?.toString())
          .filter((id): id is string => !!id && id !== userId),
      ),
    );
    const [, followingRows] = await Promise.all([
      ReelComment.populate(comments, { path: "user_id", select: COMMENT_AUTHOR_FIELDS }),
      authorIds.length
        ? Follow.find({
            follower: userId,
            followee: { $in: authorIds },
            status: "accepted",
          }).distinct("followee")
        : Promise.resolve([]),
    ]);

    const userObjId = new Types.ObjectId(userId);
    const plainComments = comments.map((c: any) => c.toObject());
    const redacted = redactRestrictedAuthors(
      plainComments,
      userId,
      new Set((viewer?.friends ?? []).map((f) => f.toString())),
      new Set(followingRows.map((id) => id.toString())),
    );
    const isReelOwner = reel.creator_id.toString() === userId;
    const commentsWithMeta = redacted.map((c: any) => {
      const isOwn = c.user_id?._id?.toString() === userId;
      return {
        ...publicComment(c),
        isLiked: (c.likedBy ?? []).some((id: Types.ObjectId) => id.equals(userObjId)),
        isOwn,
        canDelete: isOwn || isReelOwner,
      };
    });

    return c.json(
      {
        comments: commentsWithMeta,
        total,
        page,
        hasMore,
        nextCursor: hasMore ? String(comments[comments.length - 1]._id) : null,
      },
      200,
    );
  } catch (error) {
    console.error("Error fetching comments:", error);
    return c.json({ error: "Failed to fetch comments" }, 500);
  }
};

export const addComment = async (c: Context) => {
  try {
    const { reelId } = c.req.param();
    const userId = c.get("user").id;
    if (!isObjectIdString(reelId)) return c.json({ error: "Reel not found" }, 404);

    const body = await c.req.json().catch(() => null);
    const content = typeof body?.content === "string" ? body.content.trim() : "";
    if (!content) {
      return c.json({ error: "Comment content is required" }, 400);
    }
    if (content.length > MAX_COMMENT_LENGTH) {
      return c.json({ error: `Comments can be at most ${MAX_COMMENT_LENGTH} characters` }, 400);
    }
    const parentCommentId = body?.parentCommentId;
    if (parentCommentId != null && !isObjectIdString(parentCommentId)) {
      return c.json({ error: "Invalid parentCommentId" }, 400);
    }
    const clientCommentId =
      typeof body?.clientCommentId === "string" && body.clientCommentId.length > 0 && body.clientCommentId.length <= 100
        ? body.clientCommentId
        : undefined;

    // Commenting on a deleted (or never-existing) reel used to succeed: the
    // comment was stored and the dead reel's counter bumped.
    const reel = await Reel.findOne({ _id: reelId, isDeleted: false }).select("creator_id").lean();
    if (!reel) return c.json({ error: "This reel is no longer available" }, 404);
    const userObj = Types.ObjectId.createFromHexString(userId);
    const reelObj = Types.ObjectId.createFromHexString(reelId);

    const comment = new ReelComment({
      reel_id: reelObj,
      user_id: userObj,
      content,
      parentCommentId: parentCommentId ? Types.ObjectId.createFromHexString(parentCommentId) : null,
      ...(clientCommentId ? { clientCommentId } : {}),
    });

    try {
      await comment.save();
    } catch (err) {
      // A retry of a send that already landed (its response was lost): the
      // unique {user_id, clientCommentId} index rejected the second copy.
      // Answer with the stored comment — no second count bump, no second
      // broadcast (the first request already did both).
      if (!clientCommentId || !isDuplicateKey(err)) throw err;
      const [existing, current] = await Promise.all([
        ReelComment.findOne({ user_id: userObj, clientCommentId })
          .read("primary")
          .populate("user_id", COMMENT_AUTHOR_FIELDS),
        Reel.findById(reelObj).select("commentCount").lean(),
      ]);
      if (!existing || existing.isDeleted) throw err;
      return c.json(
        {
          comment: { ...publicComment(existing.toObject()), isLiked: false, isOwn: true, canDelete: true },
          commentCount: current?.commentCount ?? 0,
          duplicate: true,
        },
        200,
      );
    }

    // Independent once the comment exists, so they run concurrently.
    const [, updatedReel] = await Promise.all([
      comment.populate("user_id", COMMENT_AUTHOR_FIELDS),
      Reel.findOneAndUpdate(
        { _id: reelObj, isDeleted: false },
        { $inc: { commentCount: 1 } },
        { new: true, projection: { commentCount: 1 } },
      ).lean(),
    ]);
    if (!updatedReel) {
      // Deleted between the check above and the increment.
      await ReelComment.deleteOne({ _id: comment._id });
      return c.json({ error: "This reel is no longer available" }, 404);
    }

    // Recommendation signal; never worth failing the comment over.
    void upsertInteraction(userObj, reelObj, interactionUpdateFor("comment", {})).catch(() => {});

    const raw = comment.toObject() as any;
    const own = { ...publicComment(raw), isLiked: false, isOwn: true, canDelete: true };

    // Everyone else watching gets the comment itself, not just the new
    // count. The author is redacted unless their profile is public: the
    // GET path redacts per viewer, and a broadcast can't — so it errs on the
    // private side (viewers allowed to see more get it on their next load).
    // isOwn/canDelete are always false here: receivers derive their own
    // from the author id and the reel's creator.
    const broadcastAuthor =
      getProfileVisibility(raw.user_id) === "public"
        ? own.user_id
        : { _id: raw.user_id?._id, ...REDACTED_AUTHOR };
    broadcastReel(reelId, "reel:comment-updated", {
      reelId,
      commentCount: updatedReel.commentCount,
      comment: { ...own, user_id: broadcastAuthor, isOwn: false, canDelete: false },
    });

    return c.json({ comment: own, commentCount: updatedReel.commentCount }, 201);
  } catch (error) {
    console.error("Error adding comment:", error);
    return c.json({ error: "Failed to add comment" }, 500);
  }
};

export const deleteComment = async (c: Context) => {
  try {
    const { commentId } = c.req.param();
    const userId = c.get("user").id;
    if (!isObjectIdString(commentId)) return c.json({ error: "Comment not found" }, 404);

    const comment = await ReelComment.findById(commentId).select("user_id reel_id").lean();
    if (!comment) return c.json({ error: "Comment not found" }, 404);
    // The author can delete their comment, and so can the reel's creator
    // (moderating their own reel) — previously only the author could.
    if (comment.user_id.toString() !== userId) {
      const reel = await Reel.findById(comment.reel_id).select("creator_id").lean();
      if (!reel || reel.creator_id.toString() !== userId) {
        return c.json({ error: "Unauthorized" }, 403);
      }
    }

    // Conditional: only the request that actually flips it decrements the
    // count. A retried DELETE used to decrement a second time (the comment
    // was already deleted, but nothing checked).
    const res = await ReelComment.updateOne(
      { _id: commentId, isDeleted: false },
      { $set: { isDeleted: true } },
    );

    let commentCount: number;
    if (res.modifiedCount > 0) {
      const updatedReel =
        (await Reel.findOneAndUpdate(
          { _id: comment.reel_id, commentCount: { $gt: 0 } },
          { $inc: { commentCount: -1 } },
          { new: true, projection: { commentCount: 1 } },
        ).lean()) ?? (await Reel.findById(comment.reel_id).select("commentCount").lean());
      commentCount = Math.max(0, updatedReel?.commentCount ?? 0);
      broadcastReel(comment.reel_id.toString(), "reel:comment-updated", {
        reelId: comment.reel_id.toString(),
        commentCount,
        commentId,
      });
    } else {
      const current = await Reel.findById(comment.reel_id).select("commentCount").lean();
      commentCount = Math.max(0, current?.commentCount ?? 0);
    }

    return c.json({ message: "Comment deleted", commentCount }, 200);
  } catch (error) {
    console.error("Error deleting comment:", error);
    return c.json({ error: "Failed to delete comment" }, 500);
  }
};

/**
 * Sets the viewer's like on a comment to `liked` (explicit state, same
 * reasoning as setReelLike — a retried toggle used to flip it back). Both
 * directions are single conditional updates: the old read-modify-save lost
 * concurrent likes (two viewers read likeCount N, both saved N + 1).
 */
export const toggleCommentLike = async (c: Context) => {
  try {
    const { commentId } = c.req.param();
    const userId = c.get("user").id;
    if (!isObjectIdString(commentId)) return c.json({ error: "Comment not found" }, 404);
    const userObjId = Types.ObjectId.createFromHexString(userId);
    const commentObj = Types.ObjectId.createFromHexString(commentId);

    const body = await c.req.json().catch(() => null);
    let target: boolean;
    if (typeof body?.liked === "boolean") {
      target = body.liked;
    } else {
      const alreadyLiked = await ReelComment.exists({ _id: commentObj, likedBy: userObjId });
      target = !alreadyLiked;
    }

    let doc = target
      ? await ReelComment.findOneAndUpdate(
          { _id: commentObj, isDeleted: false, likedBy: { $ne: userObjId } },
          { $addToSet: { likedBy: userObjId }, $inc: { likeCount: 1 } },
          { new: true, projection: { likeCount: 1, reel_id: 1 } },
        ).lean()
      : await ReelComment.findOneAndUpdate(
          { _id: commentObj, isDeleted: false, likedBy: userObjId },
          { $pull: { likedBy: userObjId }, $inc: { likeCount: -1 } },
          { new: true, projection: { likeCount: 1, reel_id: 1 } },
        ).lean();
    const changed = !!doc;
    if (!doc) {
      // Already in the target state (or gone).
      doc = await ReelComment.findOne({ _id: commentObj, isDeleted: false })
        .select("likeCount reel_id")
        .lean();
      if (!doc) return c.json({ error: "Comment not found" }, 404);
    }
    const likeCount = Math.max(0, doc.likeCount ?? 0);

    if (changed) {
      // Comment likes were never broadcast — other viewers' counts stayed
      // frozen until they reopened the panel.
      broadcastReel(doc.reel_id.toString(), "reel:comment-liked", {
        reelId: doc.reel_id.toString(),
        commentId,
        likeCount,
        userId,
        liked: target,
      });
    }

    return c.json({ liked: target, likeCount }, 200);
  } catch (error) {
    console.error("Error toggling comment like:", error);
    return c.json({ error: "Failed to toggle like" }, 500);
  }
};

export const getUserInteractions = async (c: Context) => {
  try {
    const userId = c.get("user").id;
    const body = await c.req.json().catch(() => null);
    const reelIds: unknown = body?.reelIds;

    if (!Array.isArray(reelIds) || reelIds.length === 0) {
      return c.json({ interactions: {} }, 200);
    }
    // One malformed id used to 500 the whole batch (and with it every
    // heart on the screen).
    const validIds = reelIds.filter(isObjectIdString).slice(0, 200);
    if (validIds.length === 0) {
      return c.json({ interactions: {} }, 200);
    }

    const interactions = await UserReelInteraction.find({
      user_id: new Types.ObjectId(userId),
      reel_id: { $in: validIds.map((id) => new Types.ObjectId(id)) },
    }).select("reel_id liked shared saved");

    const result: Record<string, { liked: boolean; shared: boolean; saved: boolean }> = {};
    for (const interaction of interactions) {
      result[interaction.reel_id.toString()] = {
        liked: interaction.liked,
        shared: interaction.shared,
        saved: interaction.saved,
      };
    }

    return c.json({ interactions: result }, 200);
  } catch (error) {
    console.error("Error fetching user interactions:", error);
    return c.json({ error: "Failed to fetch interactions" }, 500);
  }
};
