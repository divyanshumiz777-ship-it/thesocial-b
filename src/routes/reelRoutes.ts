import { Hono, Context } from "hono";
import {
  trackReelEvent,
  createReel,
  getReelById,
  getUserReels,
  deleteReel,
  getComments,
  addComment,
  deleteComment,
  toggleCommentLike,
  getUserInteractions,
  togglePinReel,
} from "../controllers/reelController.ts";
import { getColdStartFeed } from "../lib/reelRecommendation.ts";
import { authMiddleware } from "../middleware/authMiddleware.ts";
import { filterReelsVisibleTo } from "../lib/creatorVisibility.ts";
import { resolvePersonalizedFeedPage } from "../lib/personalizedFeed.ts";

/** Every list below ranks by engagement or recency only; blocks and profile
 * privacy are applied on the way out (lib/creatorVisibility.ts). */
const visibleTo = <T,>(c: Context, reels: T[]) => filterReelsVisibleTo(c.get("user")?.id, reels);

export const reelRouter = new Hono();

/** `limit` query param, clamped — an unbounded one (limit=100000) loaded the
 * whole collection into memory. */
const parseLimit = (c: Context, fallback = 20, max = 50) =>
  Math.min(Math.max(Number.parseInt(c.req.query("limit") ?? String(fallback), 10) || fallback, 1), max);
const parsePage = (c: Context) => Math.max(1, Number.parseInt(c.req.query("page") ?? "1", 10) || 1);

/** These per-user routes take the id in the path for historical reasons, but
 * only ever answer for the caller: they used to serve anyone's personalized
 * feed and viewing analytics to anyone who asked. */
const isSelf = (c: Context, userId: string) => c.get("user")?.id === userId;

reelRouter.use(authMiddleware);

reelRouter.post("/track-event", trackReelEvent);

reelRouter.post("/create", createReel);

// Comment routes — registered before /:reelId to prevent wild-card capture.
// (There used to be a GET alias for the like toggle: a state-changing GET
// that any prefetch or retry could fire. No client uses it.)
reelRouter.post("/comments/:commentId/like", toggleCommentLike);
reelRouter.delete("/comments/:commentId", deleteComment);

reelRouter.get("/user/:userId", getUserReels);

// User interaction state (liked reels) for a batch of reel IDs
reelRouter.post("/interactions/batch", getUserInteractions);

reelRouter.get("/:reelId/comments", getComments);
reelRouter.post("/:reelId/comments", addComment);

reelRouter.patch("/:reelId/pin", togglePinReel);

reelRouter.get("/:reelId", getReelById);
reelRouter.delete("/:reelId", deleteReel);

reelRouter.get("/feed/personalized/:userId", async (c: Context) => {
  try {
    const { userId } = c.req.param();
    if (!isSelf(c, userId)) return c.json({ error: "Forbidden" }, 403);
    const limit = parseLimit(c);

    // `cursor` comes from the previous page's nextCursor. Without one this is
    // the first page (same response as before, plus nextCursor/source).
    const page = await resolvePersonalizedFeedPage(userId, limit, c.req.query("cursor"));

    return c.json(
      {
        feed: page.reels,
        count: page.reels.length,
        nextCursor: page.nextCursor,
        source: page.source,
        timestamp: new Date().toISOString(),
      },
      200,
    );
  } catch (error) {
    console.error("Error fetching personalized feed:", error);
    return c.json({ error: "Failed to fetch personalized feed" }, 500);
  }
});

reelRouter.post("/feed/cold-start/:userId", async (c: Context) => {
  try {
    const { userId } = c.req.param();
    if (!isSelf(c, userId)) return c.json({ error: "Forbidden" }, 403);
    const { interests, language, limit } = (await c.req.json().catch(() => null)) ?? {};

    const feed = await visibleTo(c, await getColdStartFeed(
      userId,
      Array.isArray(interests) ? interests.filter((t: unknown) => typeof t === "string") : [],
      typeof language === "string" ? language : "en",
      Math.min(Math.max(Number(limit) || 20, 1), 50),
    ));

    return c.json(
      {
        feed,
        count: feed.length,
        timestamp: new Date().toISOString(),
      },
      200,
    );
  } catch (error) {
    console.error("Error fetching cold start feed:", error);
    return c.json({ error: "Failed to fetch cold start feed" }, 500);
  }
});

reelRouter.get("/explore/trending", async (c: Context) => {
  try {
    const limit = parseLimit(c);
    const page = parsePage(c);

    const now = new Date();
    const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    const { Reel } = await import("../models/Reel.ts");

    // One extra row tells the client whether to offer more (the feed used
    // to dead-end after one page). Trending order shifts as counts change,
    // so a later page can repeat a reel — clients de-duplicate by id.
    const rows = await Reel.find({
      isDeleted: false,
      created_at: { $gte: twentyFourHoursAgo },
    })
      .sort({ viewCount: -1, shareCount: -1, likeCount: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit + 1)
      .select("-captionsVtt")
      .populate("creator_id", "name profilePic");
    // hasMore from the raw page: filtering can shrink a page without the list
    // having run out.
    const hasMore = rows.length > limit;
    const trendingReels = await visibleTo(c, hasMore ? rows.slice(0, limit) : rows);

    return c.json(
      {
        reels: trendingReels,
        count: trendingReels.length,
        page,
        hasMore,
      },
      200,
    );
  } catch (error) {
    console.error("Error fetching trending reels:", error);
    return c.json({ error: "Failed to fetch trending reels" }, 500);
  }
});

reelRouter.get("/explore/tag/:tag", async (c: Context) => {
  try {
    // Same normalisation createReel stores tags with: "#Travel" used to
    // find nothing because every stored tag is lower-case and '#'-less.
    const tag = (c.req.param("tag") ?? "").trim().toLowerCase().replace(/^#+/, "");
    const limit = parseLimit(c);
    const page = parsePage(c);

    const { Reel } = await import("../models/Reel.ts");

    const rows = await Reel.find({
      tags: tag,
      isDeleted: false,
    })
      .sort({ created_at: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit + 1)
      .select("-captionsVtt")
      .populate("creator_id", "name profilePic");
    const hasMore = rows.length > limit;
    const tagReels = await visibleTo(c, hasMore ? rows.slice(0, limit) : rows);

    return c.json(
      {
        reels: tagReels,
        tag,
        count: tagReels.length,
        page,
        hasMore,
      },
      200,
    );
  } catch (error) {
    console.error("Error fetching reels by tag:", error);
    return c.json({ error: "Failed to fetch reels by tag" }, 500);
  }
});

reelRouter.get("/explore/all", async (c: Context) => {
  try {
    const page = parsePage(c);
    const limit = parseLimit(c);

    const skip = (page - 1) * limit;

    const { Reel } = await import("../models/Reel.ts");

    // Independent reads — the count used to wait for the page + populate.
    const [allReels, total] = await Promise.all([
      Reel.find({ isDeleted: false })
        .sort({ created_at: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .select("-captionsVtt")
        .populate("creator_id", "name profilePic"),
      Reel.countDocuments({ isDeleted: false }),
    ]);

    return c.json(
      {
        reels: await visibleTo(c, allReels),
        pagination: {
          total,
          page,
          limit,
          pages: Math.ceil(total / limit),
        },
      },
      200,
    );
  } catch (error) {
    console.error("Error fetching all reels:", error);
    return c.json({ error: "Failed to fetch reels" }, 500);
  }
});

reelRouter.get("/analytics/:userId", async (c: Context) => {
  try {
    const { userId } = c.req.param();
    if (!isSelf(c, userId)) return c.json({ error: "Forbidden" }, 403);
    const days = Math.min(Math.max(Number.parseInt(c.req.query("days") ?? "7", 10) || 7, 1), 90);

    const { getFeedAnalytics } = await import("../lib/reelAnalytics.ts");
    const analytics = await getFeedAnalytics(userId, days);

    return c.json({ analytics, period: days }, 200);
  } catch (error) {
    console.error("Error fetching analytics:", error);
    return c.json({ error: "Failed to fetch analytics" }, 500);
  }
});

reelRouter.get("/tags/recommended/:userId", async (c: Context) => {
  try {
    const { userId } = c.req.param();
    if (!isSelf(c, userId)) return c.json({ error: "Forbidden" }, 403);
    const limit = parseLimit(c, 10);

    const { getRecommendedTags } = await import("../lib/reelAnalytics.ts");
    const tags = await getRecommendedTags(userId, limit);

    return c.json({ tags }, 200);
  } catch (error) {
    console.error("Error fetching recommended tags:", error);
    return c.json({ error: "Failed to fetch recommended tags" }, 500);
  }
});

reelRouter.get("/trending/24h", async (c: Context) => {
  try {
    const limit = parseLimit(c, 10);

    const { getTrendingReels24h } = await import("../lib/reelAnalytics.ts");
    const reels = await visibleTo(c, await getTrendingReels24h(limit));

    return c.json({ reels, count: reels.length }, 200);
  } catch (error) {
    console.error("Error fetching 24h trending reels:", error);
    return c.json({ error: "Failed to fetch trending reels" }, 500);
  }
});

reelRouter.post("/search", async (c: Context) => {
  try {
    const { query, filters, limit } = (await c.req.json().catch(() => null)) ?? {};

    if (!query || typeof query !== "string") {
      return c.json({ error: "Search query is required" }, 400);
    }

    const { searchReels } = await import("../lib/reelAnalytics.ts");
    const reels = await visibleTo(
      c,
      await searchReels(query, filters, Math.min(Math.max(Number(limit) || 20, 1), 50)),
    );

    return c.json({ reels, count: reels.length }, 200);
  } catch (error) {
    console.error("Error searching reels:", error);
    return c.json({ error: "Failed to search reels" }, 500);
  }
});
