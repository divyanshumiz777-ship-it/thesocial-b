import { describe, it, expect, vi, beforeEach } from "vitest";

// In-memory stand-in for the Redis cache the ranked list lives in.
const store = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../src/lib/redis.ts", () => ({
  default: {},
  cache: {
    get: vi.fn(async (k: string) => (store.has(k) ? structuredClone(store.get(k)) : null)),
    set: vi.fn(async (k: string, v: unknown) => {
      store.set(k, structuredClone(v));
    }),
  },
}));
vi.mock("../src/lib/aiServiceClient.ts", () => ({
  isRecommendationServiceEnabled: vi.fn(),
  fetchRecommendedFeed: vi.fn(),
}));
vi.mock("../src/lib/reelRecommendation.ts", () => ({ getPersonalizedFeed: vi.fn() }));
vi.mock("../src/models/Reel.ts", () => ({ Reel: { find: vi.fn() } }));
vi.mock("../src/models/UserReelInteraction.ts", () => ({ UserReelInteraction: { find: vi.fn() } }));
// Visibility filtering has its own suite (creatorVisibility.test.ts); here it is
// an identity pass-through so these tests keep asserting source selection.
vi.mock("../src/lib/creatorVisibility.ts", () => ({
  filterReelsVisibleTo: vi.fn(async (_viewer: unknown, reels: unknown[]) => reels),
}));

import {
  resolvePersonalizedFeedPage,
  REC_LIST_SIZE,
  __resetPersonalizedFeedForTests,
} from "../src/lib/personalizedFeed.ts";
import { isRecommendationServiceEnabled, fetchRecommendedFeed } from "../src/lib/aiServiceClient.ts";
import { getPersonalizedFeed } from "../src/lib/reelRecommendation.ts";
import { Reel } from "../src/models/Reel.ts";
import { UserReelInteraction } from "../src/models/UserReelInteraction.ts";

const USER = "507f1f77bcf86cd799439000";
const HEURISTIC = [{ _id: "heuristic", videoUrl: "heuristic" }];
const id = (n: number) => `507f1f77bcf86cd7994${String(n).padStart(5, "0")}`;
const IDS = Array.from({ length: 120 }, (_, i) => id(i + 1));

let seen = new Set<string>();

/** Reel.find(...).select().populate() resolves the requested ids (reversed,
 * to prove the feed restores rank order), minus `missing`. */
function mockReels(missing: Set<string> = new Set()) {
  (Reel.find as any).mockImplementation((q: any) => {
    const ids: string[] = q._id.$in.map(String).filter((x: string) => !missing.has(x));
    return {
      select: vi.fn().mockReturnThis(),
      populate: vi.fn().mockResolvedValue(ids.reverse().map((x) => ({ _id: { toString: () => x } }))),
    };
  });
  (UserReelInteraction.find as any).mockImplementation(() => ({
    distinct: vi.fn().mockResolvedValue([...seen]),
  }));
}

const ids = (page: { reels: any[] }) => page.reels.map((r) => r._id.toString());

beforeEach(() => {
  vi.clearAllMocks();
  __resetPersonalizedFeedForTests();
  store.clear();
  seen = new Set();
  (getPersonalizedFeed as any).mockResolvedValue(HEURISTIC);
  (isRecommendationServiceEnabled as any).mockReturnValue(true);
  (fetchRecommendedFeed as any).mockResolvedValue(IDS);
  mockReels();
});

describe("resolvePersonalizedFeedPage", () => {
  it("flag OFF → heuristic feed, no cursor; rec service not called", async () => {
    (isRecommendationServiceEnabled as any).mockReturnValue(false);
    const page = await resolvePersonalizedFeedPage(USER, 20);
    expect(page).toEqual({ reels: HEURISTIC, nextCursor: null, source: "heuristic" });
    expect(fetchRecommendedFeed).not.toHaveBeenCalled();
  });

  it("computes the ranked list in the background with a long timeout, not the 250ms hot-path budget", async () => {
    await resolvePersonalizedFeedPage(USER, 20);
    expect(fetchRecommendedFeed).toHaveBeenCalledWith(USER, {
      limit: REC_LIST_SIZE,
      seen: [],
      timeoutMs: 20_000,
      retries: 0,
    });
  });

  it("pages through the ranked list in rank order with a cursor — no gaps, no repeats", async () => {
    const served: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 6; i++) {
      const page = await resolvePersonalizedFeedPage(USER, 20, cursor);
      expect(page.source).toBe("recommendation");
      served.push(...ids(page));
      cursor = page.nextCursor;
    }
    expect(served).toEqual(IDS);
    expect(cursor).toBeNull();
    expect(getPersonalizedFeed).not.toHaveBeenCalled();
  });

  it("running low extends the SAME list in place, so the client's cursor stays valid", async () => {
    const extra = Array.from({ length: 30 }, (_, i) => id(500 + i));
    const p1 = await resolvePersonalizedFeedPage(USER, 50);
    // the refill asks the service for more; it returns some already-queued reels plus new ones
    (fetchRecommendedFeed as any).mockResolvedValue([...IDS.slice(100), ...extra]);
    const p2 = await resolvePersonalizedFeedPage(USER, 50, p1.nextCursor); // 20 left → refill
    await new Promise((r) => setTimeout(r, 0));
    const p3 = await resolvePersonalizedFeedPage(USER, 50, p2.nextCursor);
    expect(ids(p3)).toEqual([...IDS.slice(100), ...extra]);
    // p3 was served with p2's cursor (the ORIGINAL list id) — the list grew in place
    expect(p2.nextCursor?.split(".")[0]).toBe(p1.nextCursor?.split(".")[0]);
    expect(p3.nextCursor).toBeNull();
    // calls: [0] initial list, [1] p1's refill, [2] p2's refill — each refill
    // excludes everything already queued (all 120 at that point)
    const refill = (fetchRecommendedFeed as any).mock.calls[2][1];
    expect(refill.seen).toEqual(IDS);
  });

  it("skips reels already interacted with and deleted ones, and still fills the page", async () => {
    seen = new Set([IDS[0], IDS[3]]);
    mockReels(new Set([IDS[5]]));
    const p1 = await resolvePersonalizedFeedPage(USER, 5);
    expect(ids(p1)).toEqual([IDS[1], IDS[2], IDS[4], IDS[6], IDS[7]]);
    // the cursor stops right after the last reel served, so IDS[8] is next
    const p2 = await resolvePersonalizedFeedPage(USER, 1, p1.nextCursor);
    expect(ids(p2)).toEqual([IDS[8]]);
  });

  it("no list and the service slow → heuristic now, ranked list on the next request", async () => {
    let finish: (v: string[]) => void = () => {};
    (fetchRecommendedFeed as any).mockImplementation(
      () => new Promise<string[]>((resolve) => (finish = resolve)),
    );
    const first = await resolvePersonalizedFeedPage(USER, 20);
    expect(first.source).toBe("heuristic");

    finish(IDS);
    await new Promise((r) => setTimeout(r, 0));
    const second = await resolvePersonalizedFeedPage(USER, 20);
    expect(second.source).toBe("recommendation");
    expect(fetchRecommendedFeed).toHaveBeenCalledTimes(1);
  });

  it("service returns nothing or throws → heuristic", async () => {
    (fetchRecommendedFeed as any).mockResolvedValue(null);
    expect((await resolvePersonalizedFeedPage(USER, 20)).reels).toBe(HEURISTIC);

    store.clear();
    (fetchRecommendedFeed as any).mockRejectedValue(new Error("ECONNREFUSED"));
    expect((await resolvePersonalizedFeedPage(USER, 20)).reels).toBe(HEURISTIC);
  });

  it("a cursor for a list that was replaced starts the new list over", async () => {
    const p1 = await resolvePersonalizedFeedPage(USER, 20);
    const reordered = [...IDS].reverse();
    store.set(`rec:feed:list:${USER}`, { id: "newlist", ids: reordered, computedAt: Date.now() });
    const p2 = await resolvePersonalizedFeedPage(USER, 5, p1.nextCursor);
    expect(ids(p2)).toEqual(reordered.slice(0, 5));
  });

  it("mid-scroll, an exhausted or unavailable list ends the feed instead of restarting it", async () => {
    seen = new Set(IDS);
    const first = await resolvePersonalizedFeedPage(USER, 20);
    expect(first.source).toBe("heuristic"); // everything seen → heuristic on a first page
    const later = await resolvePersonalizedFeedPage(USER, 20, "abc.10");
    expect(later).toEqual({ reels: [], nextCursor: null, source: "recommendation" });

    (isRecommendationServiceEnabled as any).mockReturnValue(false);
    expect(await resolvePersonalizedFeedPage(USER, 20, "abc.10")).toEqual({
      reels: [],
      nextCursor: null,
      source: "heuristic",
    });
  });

  it("a stale list is still served, and replaced in the background", async () => {
    store.set(`rec:feed:list:${USER}`, { id: "old", ids: IDS, computedAt: Date.now() - 60 * 60_000 });
    const page = await resolvePersonalizedFeedPage(USER, 20);
    expect(page.source).toBe("recommendation");
    expect(ids(page)).toEqual(IDS.slice(0, 20));
    expect(fetchRecommendedFeed).toHaveBeenCalledTimes(1);
  });
});
