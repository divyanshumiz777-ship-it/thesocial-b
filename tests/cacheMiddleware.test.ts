import { describe, it, expect, vi, beforeEach, beforeAll } from "vitest";
import { sign } from "hono/jwt";

const store = new Map<string, any>();

vi.mock("../src/lib/redis.ts", () => ({
  default: {},
  cache: {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: any) => {
      store.set(key, value);
      return true;
    }),
    // The middleware's background fill; the connection is "ready" here.
    setIfReady: vi.fn(async (key: string, value: any) => {
      store.set(key, value);
      return true;
    }),
    del: vi.fn(async (key: string) => store.delete(key)),
    delPattern: vi.fn(async (pattern: string) => {
      // Translate the redis glob to a regex for the in-memory store.
      const re = new RegExp(
        "^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$"
      );
      let n = 0;
      for (const key of [...store.keys()]) {
        if (re.test(key)) {
          store.delete(key);
          n++;
        }
      }
      return n;
    }),
  },
}));

import cacheMiddleware from "../src/middleware/cacheMiddleware";
import { CacheInvalidator, invalidateViewerRoute, VIEWER_ROUTES } from "../src/lib/cacheInvalidation";
import { cache } from "../src/lib/redis.ts";
import { canMatchCachedKey, isCacheSkippedPath } from "../src/lib/cachePolicy.ts";

const SECRET = "test-secret-key-for-testing-only";
const USER_A = "507f1f77bcf86cd799439011";
const USER_B = "507f1f77bcf86cd799439012";

let tokenA: string;
let tokenB: string;
let forgedToken: string;

beforeAll(async () => {
  (process.env as any).JWT_SECRET = SECRET;
  tokenA = await sign({ id: USER_A, email: "a@x.com" }, SECRET, "HS256");
  tokenB = await sign({ id: USER_B, email: "b@x.com" }, SECRET, "HS256");
  // Signed with the WRONG secret but claiming to be user A — must not key as A.
  forgedToken = await sign({ id: USER_A, email: "a@x.com" }, "attacker-secret", "HS256");
});

beforeEach(() => {
  store.clear();
  vi.clearAllMocks();
});

/** Minimal Hono-Context stand-in covering exactly what the middleware touches. */
function makeContext(opts: {
  method?: string;
  path?: string;
  token?: string;
  responseBody?: any;
  responseHeaders?: Record<string, string>;
}) {
  const headers: Record<string, string> = {};
  const c: any = {
    req: {
      method: opts.method ?? "GET",
      url: `http://localhost:8000${opts.path ?? "/api/v1/user/user-detail/xyz"}`,
      header: (name: string) =>
        name === "Authorization" && opts.token ? `Bearer ${opts.token}` : undefined,
    },
    res: undefined as Response | undefined,
    header: (k: string, v: string) => {
      headers[k] = v;
    },
    json: (body: any) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  };
  const next = vi.fn(async () => {
    c.res = new Response(JSON.stringify(opts.responseBody ?? { fresh: true }), {
      status: 200,
      headers: { "content-type": "application/json", ...opts.responseHeaders },
    });
  });
  return { c, next, headers };
}

describe("cacheMiddleware — per-viewer key isolation", () => {
  it("keys a verified token by its user id", async () => {
    const { c, next } = makeContext({ token: tokenA, responseBody: { who: "A" } });
    await cacheMiddleware(c, next);
    expect(next).toHaveBeenCalled();
    expect(store.has(`cache:${USER_A}:/api/v1/user/user-detail/xyz`)).toBe(true);
  });

  it("two different users never share a cache entry for the same path", async () => {
    const a = makeContext({ token: tokenA, responseBody: { who: "A" } });
    await cacheMiddleware(a.c, a.next);

    const b = makeContext({ token: tokenB, responseBody: { who: "B" } });
    await cacheMiddleware(b.c, b.next);

    // B's request must NOT be served A's cached response.
    expect(b.next).toHaveBeenCalled();
    expect(store.get(`cache:${USER_A}:/api/v1/user/user-detail/xyz`)).toEqual({ who: "A" });
    expect(store.get(`cache:${USER_B}:/api/v1/user/user-detail/xyz`)).toEqual({ who: "B" });
  });

  it("a forged token (wrong signature) keys as anonymous — no cache poisoning under the victim's id", async () => {
    const { c, next } = makeContext({ token: forgedToken, responseBody: { who: "anon-view" } });
    await cacheMiddleware(c, next);
    expect(store.has(`cache:${USER_A}:/api/v1/user/user-detail/xyz`)).toBe(false);
    expect(store.has(`cache:anonymous:/api/v1/user/user-detail/xyz`)).toBe(true);
  });

  it("no token keys as anonymous", async () => {
    const { c, next } = makeContext({ responseBody: { who: "anon" } });
    await cacheMiddleware(c, next);
    expect(store.has("cache:anonymous:/api/v1/user/user-detail/xyz")).toBe(true);
  });

  it("serves a HIT from the viewer's own entry without calling next", async () => {
    store.set(`cache:${USER_A}:/api/v1/user/user-detail/xyz`, { cached: true });
    const { c, next } = makeContext({ token: tokenA });
    const res = await cacheMiddleware(c, next);
    expect(next).not.toHaveBeenCalled();
    expect(await (res as Response).json()).toEqual({ cached: true });
  });

  it("never stores a response the handler marked Cache-Control: no-store", async () => {
    const { c, next } = makeContext({
      token: tokenA,
      path: "/api/v1/webrtc/turn-credentials",
      responseBody: { iceServers: [] },
      responseHeaders: { "cache-control": "no-store" },
    });
    await cacheMiddleware(c, next);
    expect(next).toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it("skips non-GET requests entirely", async () => {
    const { c, next } = makeContext({ method: "POST", token: tokenA });
    await cacheMiddleware(c, next);
    expect(next).toHaveBeenCalled();
    expect(store.size).toBe(0);
  });
});

describe("CacheInvalidator.invalidateFollowGraph", () => {
  it("evicts both parties' follow namespaces and profile views, across all viewers", async () => {
    // Entries that must be evicted:
    store.set(`cache:${USER_B}:/api/v1/follow/${USER_A}/status`, {});
    store.set(`cache:anonymous:/api/v1/follow/${USER_A}/followers`, {});
    store.set(`cache:${USER_A}:/api/v1/follow/${USER_B}/following?cursor=x`, {});
    store.set(`cache:${USER_A}:/api/v1/follow/suggested`, {});
    store.set(`cache:${USER_B}:/api/v1/user/user-detail/${USER_A}`, {});
    store.set(`cache:anonymous:/api/v1/user/user-detail/${USER_B}`, {});
    // Entry that must SURVIVE (unrelated third parties):
    store.set(`cache:third:/api/v1/user/user-detail/unrelated-user`, {});
    store.set(`cache:third:/api/v1/follow/unrelated-user/status`, {});

    await CacheInvalidator.invalidateFollowGraph(USER_A, USER_B);

    expect(store.has(`cache:${USER_B}:/api/v1/follow/${USER_A}/status`)).toBe(false);
    expect(store.has(`cache:anonymous:/api/v1/follow/${USER_A}/followers`)).toBe(false);
    expect(store.has(`cache:${USER_A}:/api/v1/follow/${USER_B}/following?cursor=x`)).toBe(false);
    expect(store.has(`cache:${USER_A}:/api/v1/follow/suggested`)).toBe(false);
    expect(store.has(`cache:${USER_B}:/api/v1/user/user-detail/${USER_A}`)).toBe(false);
    expect(store.has(`cache:anonymous:/api/v1/user/user-detail/${USER_B}`)).toBe(false);

    expect(store.has(`cache:third:/api/v1/user/user-detail/unrelated-user`)).toBe(true);
    expect(store.has(`cache:third:/api/v1/follow/unrelated-user/status`)).toBe(true);
    expect(cache.delPattern).toHaveBeenCalled();
  });
});

describe("cachePolicy.canMatchCachedKey — dead invalidation patterns are dropped", () => {
  it("drops patterns whose literal path prefix is skip-listed (never cached)", () => {
    expect(canMatchCachedKey("cache:*:/api/v1/dm/groups/abc*")).toBe(false);
    expect(canMatchCachedKey("cache:*:/api/v1/dm/groups/my-groups*")).toBe(false);
    expect(canMatchCachedKey("cache:*:/api/v1/message/get-messages/abc*")).toBe(false);
    expect(canMatchCachedKey("cache:*:/api/v1/dm/get-dm/abc*")).toBe(false);
    expect(canMatchCachedKey("cache:*:/api/v1/user/conversations*")).toBe(false);
    expect(canMatchCachedKey("cache:*:/api/v1/user/user-servers*")).toBe(false);
    // Skipped by the middleware's own URL-substring list.
    expect(canMatchCachedKey("cache:*:/api/v1/user/settings*")).toBe(false);
  });

  it("keeps patterns that can match a cached route, and viewer-wide patterns", () => {
    expect(canMatchCachedKey("cache:*:/api/v1/server/get-server/abc*")).toBe(true);
    expect(canMatchCachedKey("cache:*:/api/v1/user/user-detail/abc*")).toBe(true);
    expect(canMatchCachedKey(`cache:${USER_A}:/api/v1/follow/*`)).toBe(true);
    expect(canMatchCachedKey(`cache:${USER_A}:*`)).toBe(true);
    expect(canMatchCachedKey("cache:*")).toBe(true);
  });

  it("agrees with the middleware: a path is skipped iff every key under it is uncacheable", () => {
    expect(isCacheSkippedPath("/api/v1/dm/groups/abc/messages")).toBe(true);
    expect(isCacheSkippedPath("/api/v1/server/get-server/abc")).toBe(false);
  });
});

describe("CacheInvalidator — skips SCANs that can never match", () => {
  it("invalidateGroup makes no Redis calls at all (both patterns are skip-listed)", async () => {
    await CacheInvalidator.invalidateGroup("abc");
    expect(cache.delPattern).not.toHaveBeenCalled();
  });

  it("invalidateServer only scans the live get-server pattern", async () => {
    store.set(`cache:${USER_A}:/api/v1/server/get-server/srv1`, {});
    store.set(`cache:${USER_B}:/api/v1/server/get-server/srv2`, {});
    await CacheInvalidator.invalidateServer("srv1");
    expect(cache.delPattern).toHaveBeenCalledTimes(1);
    expect(cache.delPattern).toHaveBeenCalledWith("cache:*:/api/v1/server/get-server/srv1*");
    expect(store.has(`cache:${USER_A}:/api/v1/server/get-server/srv1`)).toBe(false);
    expect(store.has(`cache:${USER_B}:/api/v1/server/get-server/srv2`)).toBe(true);
  });

  it("invalidateConversation keeps the viewer-wide pattern and drops the dead route patterns", async () => {
    store.set(`cache:${USER_A}:/api/v1/follow/x/status`, {});
    await CacheInvalidator.invalidateConversation("conv1", USER_A);
    expect(cache.delPattern).toHaveBeenCalledTimes(1);
    expect(cache.delPattern).toHaveBeenCalledWith(`cache:${USER_A}:*`);
    expect(store.has(`cache:${USER_A}:/api/v1/follow/x/status`)).toBe(false);
  });
});

describe("dashboard routes cached per viewer", () => {
  it("caches nicknames and blocked users, but no other /friends/ route", () => {
    expect(isCacheSkippedPath("/api/v1/friends/nicknames")).toBe(false);
    expect(isCacheSkippedPath("/api/v1/dm/blocked-users")).toBe(false);
    expect(isCacheSkippedPath("/api/v1/digest/catch-me-up/eligibility")).toBe(false);
    expect(isCacheSkippedPath("/api/v1/friends/requests/pending")).toBe(true);
    expect(isCacheSkippedPath("/api/v1/friends/")).toBe(true);
    expect(isCacheSkippedPath("/api/v1/friends/nicknames/extra")).toBe(true);
  });

  it("a write deletes exactly that viewer's cached copy", async () => {
    for (const [viewer, token] of [[USER_A, tokenA], [USER_B, tokenB]] as const) {
      const { c, next } = makeContext({ path: VIEWER_ROUTES.blockedUsers, token, responseBody: { viewer } });
      await cacheMiddleware(c, next);
    }
    expect(store.has(`cache:${USER_A}:${VIEWER_ROUTES.blockedUsers}`)).toBe(true);

    await invalidateViewerRoute(USER_A, VIEWER_ROUTES.blockedUsers);

    expect(store.has(`cache:${USER_A}:${VIEWER_ROUTES.blockedUsers}`)).toBe(false);
    expect(store.has(`cache:${USER_B}:${VIEWER_ROUTES.blockedUsers}`)).toBe(true);
    expect(cache.delPattern).not.toHaveBeenCalled();
  });

  it("stores eligibility for 30 s and nicknames for 60 s", async () => {
    for (const path of [VIEWER_ROUTES.catchMeUpEligibility, VIEWER_ROUTES.nicknames]) {
      const { c, next } = makeContext({ path, token: tokenA, responseHeaders: { "cache-control": "private, no-cache" } });
      await cacheMiddleware(c, next);
    }
    const ttls = vi.mocked(cache.setIfReady).mock.calls.map(([key, , ttl]) => [key, ttl]);
    expect(ttls).toEqual([
      [`cache:${USER_A}:${VIEWER_ROUTES.catchMeUpEligibility}`, 30],
      [`cache:${USER_A}:${VIEWER_ROUTES.nicknames}`, 60],
    ]);
  });
});
