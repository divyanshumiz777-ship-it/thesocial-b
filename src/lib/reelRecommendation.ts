import { Reel } from "../models/Reel.ts";
import { UserReelInteraction } from "../models/UserReelInteraction.ts";
import { UserReelPreference } from "../models/UserReelPreference.ts";
import Follow from "../models/Follow.ts";
import { Types } from "mongoose";
import { cache } from "./redis.ts";

export interface ReelScoreResult {
  reelId: string;
  score: number;
  reason: string;
}

export const calculateReelScore = (
  interaction: any,
  reelAgeDays: number,
): number => {
  const baseScore =
    interaction.watch_time * 0.4 +
    (interaction.liked ? 3 : 0) +
    (interaction.shared ? 5 : 0) +
    (interaction.commented ? 4 : 0) -
    (interaction.skipped ? 2 : 0);

  const freshnessBoost = Math.max(0, 10 - reelAgeDays) * 0.5;

  return baseScore + freshnessBoost;
};

export const calculateTrendingScore = (
  reel: any,
  ageInHours: number,
): number => {
  const watchTimeContribution = reel.viewCount / Math.max(1, ageInHours);
  const shareContribution = reel.shareCount * 2;

  return watchTimeContribution + shareContribution;
};

/**
 * Loads reels by id in the given order, dropping any deleted since.
 *
 * The feed cache used to hold the fully populated reel documents for 5
 * minutes, so every reload inside that window showed counts as they were
 * when the feed was built (a reel with 40 new likes still said 3), and a
 * reel deleted in the meantime kept playing. Now only the ORDER is cached —
 * the expensive part — and the documents are read fresh every time.
 */
const hydrateInOrder = async (ids: string[]): Promise<any[]> => {
  if (ids.length === 0) return [];
  const reels = await Reel.find({ _id: { $in: ids }, isDeleted: false })
    .select("-captionsVtt")
    .populate("creator_id", "name profilePic");
  const byId = new Map(reels.map((r) => [r._id.toString(), r]));
  return ids.map((id) => byId.get(id)).filter((r) => r != null);
};

export const getPersonalizedFeed = async (
  userId: string,
  limit: number = 20,
): Promise<any[]> => {
  // New key name: the old one held whole documents, not an id list.
  const cacheKey = `reel:feed-ids:${userId}:${limit}`;
  const cachedIds = await cache.get<string[]>(cacheKey);
  if (Array.isArray(cachedIds)) return hydrateInOrder(cachedIds);

  try {
    const userObjId = Types.ObjectId.createFromHexString(userId);

    const tagFrequency: Record<string, number> = {};
    const audioIds = new Set<string>();

    // Stage 1 — the user's signals. The interactions → liked-reels chain and
    // the follow graph are independent, so they run concurrently (these, and
    // the three feed queries below, used to be nine strictly sequential
    // queries). Internal-only reads: lean, with just the fields used.
    const [{ userInteractions, likedReels }, followedCreatorIds] =
      await Promise.all([
        (async () => {
          const interactions = await UserReelInteraction.find({
            user_id: userObjId,
          })
            .sort({ created_at: -1 })
            .limit(50)
            .select("reel_id liked commented")
            .lean();
          const engagedIds = interactions
            .filter((i: any) => i.liked || i.commented)
            .map((i: any) => i.reel_id);
          // An empty $in can only return nothing — skip the round trip.
          const liked = engagedIds.length
            ? await Reel.find({ _id: { $in: engagedIds } })
                .select("tags audio_id creator_id")
                .lean()
            : [];
          return { userInteractions: interactions, likedReels: liked };
        })(),
        // Real followed-creator signal (was previously derived from a boolean
        // per-reel interaction flag and pushed the wrong id — reel_id instead
        // of the creator's user id — into this set, so it never actually
        // matched anything). Follow.ts now gives us the real graph.
        Follow.find({
          follower: userObjId,
          status: "accepted",
        }).distinct("followee"),
      ]);
    const creatorIds = new Set<string>(
      followedCreatorIds.map((id) => id.toString()),
    );

    likedReels.forEach((reel: any) => {
      (reel.tags ?? []).forEach((tag: string) => {
        tagFrequency[tag] = (tagFrequency[tag] ?? 0) + 1;
      });
      if (reel.audio_id) {
        audioIds.add(reel.audio_id);
      }
      if (reel.creator_id) {
        creatorIds.add(reel.creator_id.toString());
      }
    });

    const topTags = Object.entries(tagFrequency)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 5)
      .map(([tag]) => tag);

    const personalizedCount = Math.floor((limit * 60) / 100);
    const trendingCount = Math.floor((limit * 30) / 100);
    const randomCount = limit - personalizedCount - trendingCount;

    const now = new Date();
    const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const interactedIds = userInteractions.map((i: any) => i.reel_id);

    const personalizedQuery = () =>
      Reel.find({
        $or: [
          { tags: { $in: topTags } },
          {
            creator_id: {
              $in: Array.from(creatorIds).map((id) =>
                Types.ObjectId.createFromHexString(id),
              ),
            },
          },
          { audio_id: { $in: Array.from(audioIds) } },
        ],
        isDeleted: false,
        _id: { $nin: interactedIds },
      })
        .sort({ created_at: -1 })
        .limit(personalizedCount)
        .select("-captionsVtt");
    const trendingQuery = (exclude: unknown[], overfetch: number) =>
      Reel.find({
        isDeleted: false,
        created_at: { $gte: twentyFourHoursAgo },
        _id: { $nin: [...exclude, ...interactedIds] },
      })
        .sort({ viewCount: -1, shareCount: -1 })
        .limit(trendingCount + overfetch)
        .select("-captionsVtt");
    const randomQuery = (exclude: unknown[], overfetch: number) =>
      Reel.find({
        isDeleted: false,
        _id: { $nin: [...exclude, ...interactedIds] },
      })
        .sort({ created_at: -1 })
        .limit(randomCount + overfetch)
        .select("-captionsVtt");

    let personalizedReels;
    let trendingReels;
    let randomReels;
    if (personalizedCount > 0 && trendingCount > 0 && randomCount > 0) {
      // Stage 2 — the three sections, concurrently. Each excludes the
      // sections before it, which used to force them to run one after
      // another. Now each excludes only the interacted reels and over-fetches
      // by the most the earlier sections could remove (trending by P, random
      // by P + T), so dropping earlier sections' ids in memory yields exactly
      // the reels the sequential queries returned, in the same order.
      const [personalized, trendingCandidates, randomCandidates] =
        await Promise.all([
          personalizedQuery(),
          trendingQuery([], personalizedCount),
          randomQuery([], personalizedCount + trendingCount),
        ]);
      const taken = new Set(personalized.map((r) => r._id.toString()));
      personalizedReels = personalized;
      trendingReels = trendingCandidates
        .filter((r) => !taken.has(r._id.toString()))
        .slice(0, trendingCount);
      for (const r of trendingReels) taken.add(r._id.toString());
      randomReels = randomCandidates
        .filter((r) => !taken.has(r._id.toString()))
        .slice(0, randomCount);
    } else {
      // A section count of 0 (limit < 4) makes that query's limit(0) —
      // i.e. unlimited — so the over-fetch bound above wouldn't hold. Keep
      // the original sequential shape for these degenerate sizes (no client
      // requests them; both use limit=20).
      personalizedReels = await personalizedQuery();
      trendingReels = await trendingQuery(
        personalizedReels.map((r) => r._id),
        0,
      );
      randomReels = await randomQuery(
        [...personalizedReels, ...trendingReels].map((r) => r._id),
        0,
      );
    }

    const feedReels = [...personalizedReels, ...trendingReels, ...randomReels];
    // One populate for the whole feed instead of one per section.
    await Reel.populate(feedReels, { path: "creator_id", select: "name profilePic" });

    // Not awaited: filling the cache doesn't need to hold up the response.
    // (cache.set never rejects, and serializes the value synchronously.)
    void cache.set(
      cacheKey,
      feedReels.map((r) => r._id.toString()),
      300,
    ); // 5-min TTL
    return feedReels;
  } catch (error) {
    console.error("Error getting personalized feed:", error);
    throw error;
  }
};

export const getColdStartFeed = async (
  userId: string,
  interests: string[] = [],
  language: string = "en",
  limit: number = 20,
): Promise<any[]> => {
  try {
    const userObjId = Types.ObjectId.createFromHexString(userId);

    let preference = await UserReelPreference.findOne({ user_id: userObjId });

    if (!preference) {
      preference = new UserReelPreference({
        user_id: userObjId,
        preferred_tags: interests,
        preferred_language: language,
      });
      await preference.save();
    }

    const interestCount = Math.floor((limit * 60) / 100);
    const trendingCount = limit - interestCount;

    const interestReels =
      interests.length > 0
        ? await Reel.find({
            tags: { $in: interests },
            language,
            isDeleted: false,
          })
            .sort({ created_at: -1 })
            .limit(interestCount)
            .populate("creator_id", "name profilePic")
        : [];

    const now = new Date();
    const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    const trendingReels = await Reel.find({
      isDeleted: false,
      created_at: { $gte: twentyFourHoursAgo },
      _id: { $nin: interestReels.map((r) => r._id) },
    })
      .sort({ viewCount: -1, likeCount: -1 })
      .limit(trendingCount)
      .populate("creator_id", "name profilePic");

    return [...interestReels, ...trendingReels];
  } catch (error) {
    console.error("Error getting cold start feed:", error);
    throw error;
  }
};

export const applyFreshnessBoost = (
  reel: any,
  boostFactor: number = 1.5,
): number => {
  const createdAt = new Date(reel.created_at);
  const now = new Date();
  const ageInHours = (now.getTime() - createdAt.getTime()) / (1000 * 60 * 60);

  if (ageInHours < 24) {
    return calculateTrendingScore(reel, ageInHours) * boostFactor;
  }

  return calculateTrendingScore(reel, ageInHours);
};
