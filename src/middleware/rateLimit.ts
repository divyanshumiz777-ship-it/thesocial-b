import { Context, Next } from "hono";
import redis from "../lib/redis.ts";

// "Fail open on error" (below) only protects requests from a Redis call
// that actually REJECTS. ioredis's default enableOfflineQueue queues
// commands and keeps retrying while disconnected rather than rejecting
// immediately — so a genuinely unreachable Redis (e.g. REDIS_URL pointing
// at a host the server can't route to) doesn't error, it just never
// settles. That took down every route in production: each request sat
// inside this middleware, awaiting a Redis call that would never resolve
// or reject, until the client itself gave up (visible as HTTP 499s, 44s to
// 5+ minutes each). A race against a short timeout is what actually
// enforces "never block the request", independent of whether Redis fails
// fast, hangs, or is simply slow.
const REDIS_TIMEOUT_MS = 300;

// Load tests only (Test/thesocial-loadtest/run-local.ps1 sets it). Turns off
// every Redis rate limit so k6 measures the app, not the limiter. Must never
// be set in a real deployment.
const RATE_LIMIT_DISABLED = process.env.LOADTEST_DISABLE_RATE_LIMIT === "1"
  && process.env.MONGO_URI === "mongodb://127.0.0.1:27993/loadtest?directConnection=true"
  && process.env.REDIS_URL === "redis://127.0.0.1:29866"
  && process.env.PORT === "8100";
if (RATE_LIMIT_DISABLED) {
  console.warn("[rateLimit] LOADTEST_DISABLE_RATE_LIMIT=1: ALL rate limits are OFF (load testing only)");
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("redis timeout")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

// Lua sliding-window script:
// KEYS[1] = sorted-set key
// ARGV[1] = current timestamp (ms)
// ARGV[2] = window size (ms)
// ARGV[3] = max requests
// Returns current request count; 0 means Redis error (fail-open)
const SLIDING_WINDOW_SCRIPT = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
redis.call('ZADD', key, now, now)
redis.call('ZREMRANGEBYSCORE', key, 0, now - window)
local count = redis.call('ZCARD', key)
redis.call('EXPIRE', key, math.ceil(window / 1000))
return count
`;

// Route-class limits
function getLimit(path: string): { window: number; max: number } {
  if (path.startsWith("/api/v1/auth/")) return { window: 60_000, max: 10 };
  // College email codes. Per IP, and a whole campus can share one NAT IP, so
  // this is generous; per-user abuse is stopped by the 60 s resend cooldown
  // and the 5-try limit in collegeController.
  if (path.startsWith("/api/v1/college/verify/")) return { window: 60_000, max: 30 };
  // Every assistant chat/search is an LLM or embedding call against one
  // shared provider quota — far tighter than the general API budget.
  if (path.startsWith("/api/v1/assistant/") && !path.startsWith("/api/v1/assistant/capabilities"))
    return { window: 60_000, max: 20 };
  // Catch-me-up is one LLM call per request too (its 60s response cache is
  // bypassed by any extra query param) — same tight budget as the assistant.
  if (path.startsWith("/api/v1/digest/")) return { window: 60_000, max: 20 };
  // Tapping through friends' updates records a view per status.
  if (path.startsWith("/api/v1/status")) return { window: 60_000, max: 240 };
  // Crash reports are unauthenticated and each stores up to ~17KB: at the
  // default 60/min one IP could fill the database. A real app reports a
  // handful of crashes, not one a second.
  if (path.startsWith("/api/v1/client-errors")) return { window: 60_000, max: 5 };
  // Razorpay's own signature verification (inside handleRazorpayWebhook) is
  // the real gate here — a per-IP cap tuned for a browser client would risk
  // dropping legitimate webhook deliveries during a burst of renewal events
  // (e.g. many subscriptions all billing on the 1st of the month).
  if (path.startsWith("/api/v1/payments/webhook")) return { window: 60_000, max: 500 };
  // Appeals/reports are low-frequency-legitimate-use, sensitive actions —
  // an unmoderated high-volume path here becomes a harassment vector against
  // whoever ends up reviewing them (admins, the appealed-against user).
  if (path.startsWith("/api/v1/appeals") || path.startsWith("/api/v1/reports/"))
    return { window: 60_000, max: 10 };
  if (
    path.startsWith("/api/v1/message/") ||
    path.startsWith("/api/v1/dm/") ||
    // Reels fire several requests per swipe on their own (view, watch_time,
    // a live-count refresh, an interactions batch per page) and every reel
    // call shares one bucket (keyed by the /api/v1/reels prefix) — at the
    // default 60/min, ordinary fast swiping got likes and comments 429'd.
    path.startsWith("/api/v1/reels/")
  )
    return { window: 60_000, max: 200 };
  return { window: 60_000, max: 60 };
}

// Production runs on Render, whose edge is Cloudflare: Cloudflare sets
// CF-Connecting-IP to the address that actually connected and OVERWRITES any
// value a client sent, so it can't be forged through that path. The old code
// read X-Real-IP (client-settable, or absent) unless TRUSTED_PROXY was set —
// which it never was — so either every user shared one "unknown" bucket
// (10 sign-ins per minute for the whole app) or a client could dodge limits
// by sending a different X-Real-IP on each request.
let warnedUnknownIp = false;
export function extractIp(c: Context): string {
  const cf = c.req.header("cf-connecting-ip") || c.req.header("true-client-ip");
  if (cf) return cf.trim();
  const forwarded = c.req.header("x-forwarded-for");
  if (forwarded && process.env.TRUSTED_PROXY === "true") {
    return forwarded.split(",")[0].trim();
  }
  const realIp = c.req.header("x-real-ip");
  if (realIp) return realIp.trim();
  if (!warnedUnknownIp && process.env.NODE_ENV === "production") {
    warnedUnknownIp = true;
    console.warn("[rateLimit] no client-IP header on requests — all clients share one rate-limit bucket");
  }
  return "unknown";
}

/**
 * Per-key sliding-window check on the same Redis script as the middleware
 * below — for limits keyed by something other than IP + path (e.g. "5 support
 * tickets per user per hour"). Returns true when the request is allowed.
 * Fails open (allowed) on a Redis error or timeout, same as the middleware.
 */
// Same window logic, but the set member is ARGV[3] (unique per hit) so two
// hits in the same millisecond both count.
const KEYED_WINDOW_SCRIPT = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
redis.call('ZADD', key, now, ARGV[3])
redis.call('ZREMRANGEBYSCORE', key, 0, now - window)
local count = redis.call('ZCARD', key)
redis.call('EXPIRE', key, math.ceil(window / 1000))
return count
`;

export async function consumeRateLimit(key: string, windowMs: number, max: number): Promise<boolean> {
  if (RATE_LIMIT_DISABLED) return true;
  try {
    const now = Date.now();
    const count = (await withTimeout(
      redis.eval(
        KEYED_WINDOW_SCRIPT,
        1,
        `rl:${key}`,
        now.toString(),
        windowMs.toString(),
        `${now}-${Math.random().toString(36).slice(2, 10)}`,
      ),
      REDIS_TIMEOUT_MS,
    )) as number;
    return count <= max;
  } catch {
    return true;
  }
}

export const rateLimit = async (c: Context, next: Next) => {
  if (RATE_LIMIT_DISABLED) return next();
  const ip = extractIp(c);
  const path = new URL(c.req.url).pathname;
  const { window, max } = getLimit(path);
  const now = Date.now();
  // Buckets are the first three path segments (/api/v1/<area>). The college
  // verify endpoints get their own, tighter bucket so profile reads on the
  // same screen don't use up the code-sending allowance (and vice versa).
  const bucket = path.startsWith("/api/v1/college/verify/")
    ? "/api/v1/college/verify"
    : path.split("/").slice(0, 4).join("/");
  const key = `rl:${ip}:${bucket}`;

  try {
    const count = (await withTimeout(
      redis.eval(
        SLIDING_WINDOW_SCRIPT,
        1,
        key,
        now.toString(),
        window.toString(),
        max.toString()
      ),
      REDIS_TIMEOUT_MS
    )) as number;

    if (count > max) {
      return c.json({ error: "Rate limit exceeded. Try again later." }, 429);
    }
  } catch {
    // Fail-open: a Redis error OR a timeout (see withTimeout above) should
    // never block requests.
  }

  await next();
};
