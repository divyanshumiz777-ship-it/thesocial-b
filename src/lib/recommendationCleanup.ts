/**
 * Erases one user's reel-recommendation history — called from account
 * deletion (controllers/accountController.ts deleteAccount).
 *
 * deleteAccount already removed UserReelInteraction / UserReelPreference, but
 * two stores were left behind:
 *   - the `reelevents` collection: a per-event log (reel, event type, watch
 *     time, timestamp) with no TTL, which also feeds model retraining
 *     (services/recommendation-service/training/build_dataset.py);
 *   - the recommendation service's cached feature vector at
 *     `rec:feat:user:{id}` (it would expire within the hour anyway).
 *
 * Not covered: entries already sitting in the `reel:events` Redis stream.
 * The consumer acks them into `reelevents` (deleted here) and the stream is
 * length-capped, so they age out; scanning a ~1M-entry stream per deletion
 * to XDEL them is not worth it.
 *
 * Scoped strictly to the one exact user id: an invalid id deletes nothing.
 * Never throws — deletion of the account itself must not fail on this.
 */

import { Types } from "mongoose";
import { ReelEvent } from "../models/ReelEvent.ts";
import redis from "./redis.ts";

export const REC_FEATURE_KEY_PREFIX = "rec:feat:user:";

export interface RecommendationPurgeResult {
  reelEventsDeleted: number;
  featureCacheCleared: boolean;
}

export async function purgeRecommendationHistory(
  userId: string,
): Promise<RecommendationPurgeResult> {
  const result: RecommendationPurgeResult = { reelEventsDeleted: 0, featureCacheCleared: false };
  if (typeof userId !== "string" || !Types.ObjectId.isValid(userId)) return result;
  const uid = new Types.ObjectId(userId);

  try {
    const { deletedCount } = await ReelEvent.deleteMany({ user_id: uid });
    result.reelEventsDeleted = deletedCount ?? 0;
  } catch (error) {
    console.error("purgeRecommendationHistory: reelevents delete failed:", error);
  }

  try {
    await redis.del(`${REC_FEATURE_KEY_PREFIX}${userId}`);
    result.featureCacheCleared = true;
  } catch (error) {
    console.error("purgeRecommendationHistory: feature cache delete failed:", error);
  }

  return result;
}
