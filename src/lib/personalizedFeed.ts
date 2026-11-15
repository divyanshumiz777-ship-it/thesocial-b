import { Types } from "mongoose";
import { Reel } from "../models/Reel.ts";
import { UserReelInteraction } from "../models/UserReelInteraction.ts";
import { cache } from "./redis.ts";
import logger from "./logger.ts";
import { getPersonalizedFeed } from "./reelRecommendation.ts";
import { isRecommendationServiceEnabled, fetchRecommendedFeed } from "./aiServiceClient.ts";
import { filterReelsVisibleTo } from "./creatorVisibility.ts";

/**
 * "For You" feed, served from a per-user ranked list the recommendation
 * service computes IN THE BACKGROUND.
 *
 * It used to be called inline on every feed request with a 250ms budget —
 * less than its ~6 sequential database round trips need — so in practice most
 * requests timed out and quietly got the heuristic feed. It also produced only
 * one page: everything after the first 20 reels came from the chronological
 * explore list.
 *
 * Now:
 *  - The service ranks REC_LIST_SIZE reels for the user with a generous
 *    timeout, off the request path; the list is cached in Redis.
 *  - Every page reads the cached list through an opaque cursor
 *    ("<listId>.<offset>"), skipping reels the user already interacted with
 *    and anything they may not see (blocks, private profiles, deactivated
 *    creators — filterReelsVisibleTo).
 *  - No list yet (first visit, or it expired): start computing one and wait at
 *    most REC_FIRST_WAIT_MS for it; otherwise serve the heuristic feed now and
 *    the ranked list from the next request on.
 *  - A stale list (older than REC_LIST_FRESH_MS) is still served on a first
 *    page, and replaced in the background. A list running out is topped up the
 *    same way.
 */

export const REC_LIST_SIZE = 200;
const REC_LIST_TTL_SECONDS = 60 * 60;
const REC_LIST_FRESH_MS = 10 * 60_000;
const REC_REFRESH_TIMEOUT_MS = 20_000;
const REC_FIRST_WAIT_MS = 300;
/** Recompute in the background once fewer than this many pages remain. */
const REFILL_WHEN_PAGES_LEFT = 2;

interface RecList {
  id: string;
  ids: string[];
  computedAt: number;
}

export interface PersonalizedFeedPage {
  reels: any[];
  /** Pass back as `cursor` for the next page; null = this feed is done. */
  nextCursor: string | null;
  source: "recommendation" | "heuristic";
}

const listKey = (userId: string) => `rec:feed:list:${userId}`;

/** One refresh per user at a time (per process). */
const inFlight = new Map<string, Promise<RecList | null>>();

/** Test hook: forget in-flight refreshes between test cases. */
export function __resetPersonalizedFeedForTests() {
  inFlight.clear();
}

/** Longest a list may grow by extension before only a replace resets it. */
const MAX_LIST_LENGTH = 1000;

/**
 * "replace": a brand-new ranked list (new id — old cursors start over).
 * "extend": top up the current list in place (same id, so every cursor the
 *   client holds stays valid), asking the service only for reels that aren't
 *   already in it.
 */
export function refreshRecList(
  userId: string,
  mode: "replace" | "extend" = "replace",
  current?: RecList,
): Promise<RecList | null> {
  const running = inFlight.get(userId);
  if (running) return running;
  const job = (async () => {
    const already = mode === "extend" && current ? current.ids : [];
    const ids = await fetchRecommendedFeed(userId, {
      limit: REC_LIST_SIZE,
      // The service already excludes everything the user interacted with;
      // this also excludes what's queued but not yet watched (it caps at 500).
      seen: already.slice(-500),
      timeoutMs: REC_REFRESH_TIMEOUT_MS,
      retries: 0,
    });
    if (!ids || ids.length === 0) return null;

    let list: RecList;
    const latest = mode === "extend" ? await cache.get<RecList>(listKey(userId)) : null;
    if (latest && Array.isArray(latest.ids) && current && latest.id === current.id) {
      const have = new Set(latest.ids);
      const added = ids.filter((rid) => !have.has(rid));
      list = { ...latest, ids: [...latest.ids, ...added].slice(0, MAX_LIST_LENGTH) };
    } else {
      list = { id: Date.now().toString(36), ids: Array.from(new Set(ids)), computedAt: Date.now() };
    }
    await cache.set(listKey(userId), list, REC_LIST_TTL_SECONDS);
    return list;
  })()
    .catch((error) => {
      logger.warn(
        { userId, error: error instanceof Error ? error.message : String(error) },
        "personalized feed: background refresh failed",
      );
      return null;
    })
    .finally(() => inFlight.delete(userId));
  inFlight.set(userId, job);
  return job;
}

export function parseFeedCursor(cursor: unknown): { listId: string; offset: number } | null {
  if (typeof cursor !== "string") return null;
  const m = /^([a-z0-9]{1,16})\.(\d{1,4})$/.exec(cursor);
  return m ? { listId: m[1], offset: Number(m[2]) } : null;
}

const withTimeout = <T>(work: Promise<T>, ms: number): Promise<T | null> =>
  Promise.race([work, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);

const toObjectIds = (ids: string[]) =>
  ids.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id));

/** Reels from `ids` in the given order — skipping deleted ones and any the
 * user has already interacted with (viewed, liked, skipped...). */
async function loadUnseenInOrder(userId: string, ids: string[]): Promise<any[]> {
  const oids = toObjectIds(ids);
  if (oids.length === 0) return [];
  const [seen, reels] = await Promise.all([
    UserReelInteraction.find({ user_id: new Types.ObjectId(userId), reel_id: { $in: oids } }).distinct(
      "reel_id",
    ),
    Reel.find({ _id: { $in: oids }, isDeleted: false })
      .select("-captionsVtt")
      .populate("creator_id", "name profilePic"),
  ]);
  const seenSet = new Set(seen.map((id: unknown) => String(id)));
  const byId = new Map<string, any>(reels.map((r: any) => [r._id.toString(), r]));
  return ids
    .filter((id) => !seenSet.has(id))
    .map((id) => byId.get(id))
    .filter((r) => r != null);
}

async function pageFromRecList(
  userId: string,
  limit: number,
  cursor: { listId: string; offset: number } | null,
): Promise<PersonalizedFeedPage | null> {
  let list = await cache.get<RecList>(listKey(userId));
  if (!list || !Array.isArray(list.ids)) {
    list = await withTimeout(refreshRecList(userId), REC_FIRST_WAIT_MS);
    if (!list) return null;
  } else if (!cursor && Date.now() - list.computedAt > REC_LIST_FRESH_MS) {
    void refreshRecList(userId);
  }

  // Same list → continue where the client left off. A list replaced in the
  // meantime starts over; reels already interacted with are skipped anyway.
  let offset = cursor && cursor.listId === list.id ? Math.min(cursor.offset, list.ids.length) : 0;
  const window = Math.max(limit * 2, 20);
  const out: any[] = [];

  while (out.length < limit && offset < list.ids.length) {
    const slice = list.ids.slice(offset, offset + window);
    const visible = await filterReelsVisibleTo(userId, await loadUnseenInOrder(userId, slice));
    const servedThrough = new Map(slice.map((id, i) => [id, offset + i + 1]));
    let next = offset + slice.length;
    for (const reel of visible) {
      out.push(reel);
      if (out.length === limit) {
        // Stop right after the last reel served, so nothing is skipped.
        next = servedThrough.get(reel._id.toString()) ?? next;
        break;
      }
    }
    offset = next;
  }

  if (list.ids.length - offset < limit * REFILL_WHEN_PAGES_LEFT) {
    void refreshRecList(userId, "extend", list);
  }

  if (out.length === 0) {
    // Everything in the list has been seen. On a first page let the
    // heuristic answer; mid-scroll, tell the client this feed is done.
    return cursor ? { reels: [], nextCursor: null, source: "recommendation" } : null;
  }
  return {
    reels: out,
    nextCursor: offset < list.ids.length ? `${list.id}.${offset}` : null,
    source: "recommendation",
  };
}

export async function resolvePersonalizedFeedPage(
  userId: string,
  limit: number,
  cursor?: string | null,
): Promise<PersonalizedFeedPage> {
  const parsed = parseFeedCursor(cursor);
  if (isRecommendationServiceEnabled()) {
    try {
      const page = await pageFromRecList(userId, limit, parsed);
      if (page) {
        logger.info(
          { userId, reason: "rec-list", count: page.reels.length, paged: !!parsed },
          "personalized feed: served from recommendation list",
        );
        return page;
      }
    } catch (error) {
      logger.warn(
        { userId, error: error instanceof Error ? error.message : String(error) },
        "personalized feed: recommendation list failed — falling back to heuristic",
      );
    }
  }
  // A cursor only ever comes from a recommendation page; if that path is now
  // unavailable mid-scroll, end this feed rather than restart it.
  if (parsed) return { reels: [], nextCursor: null, source: "heuristic" };
  const reels = await filterReelsVisibleTo(userId, await getPersonalizedFeed(userId, limit));
  return { reels, nextCursor: null, source: "heuristic" };
}
