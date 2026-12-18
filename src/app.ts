import { Context, Hono } from "hono";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { getAllowedOrigins, matchOrigin } from "./lib/corsOrigins.ts";
import cacheMiddleware from "./middleware/cacheMiddleware.ts";
import { isCacheSkippedPath } from "./lib/cachePolicy.ts";
import requestLogger from "./middleware/requestLogger.ts";
import helmetMiddleware from "./middleware/helmetMiddleware.ts";
import Sentry from "./lib/sentry.ts";
import { systemMetrics } from "./middleware/systemMetrics.ts";
import { checkMongoHealth, checkRedisHealth } from "./lib/systemHealth.ts";
import { userRouter } from "./routes/userRoutes.ts";
import { authRouter } from "./routes/authRoutes.ts";
import { serverRouter } from "./routes/serverRoutes.ts";
import { categoryRouter } from "./routes/categoryRoutes.ts";
import { channelRouter } from "./routes/channelRoutes.ts";
import { messageRouter } from "./routes/messageRoutes.ts";
import { dmRouter } from "./routes/dmRoutes.ts";
import { chatThemeRouter } from "./routes/chatThemeRoutes.ts";
import { threadRouter } from "./routes/threadRoutes.ts";
import { notificationRouter } from "./routes/notificationRoutes.ts";
import { botRouter } from "./routes/botRoutes.ts";
import attachmentRoutes from "./routes/attachmentRoutes.ts";
import friendRoutes from "./routes/friendRoutes.ts";
import followRoutes from "./routes/followRoutes.ts";
import reportRoutes from "./routes/reportRoutes.ts";
import presenceRoutes from "./routes/presenceRoutes.ts";
import statusRoutes from "./routes/statusRoutes.ts";
import appConfigRoutes from "./routes/appConfigRoutes.ts";
import chatLockRoutes from "./routes/chatLockRoutes.ts";
import collegeRoutes from "./routes/collegeRoutes.ts";
import crushRoutes from "./routes/crushRoutes.ts";
import webrtcRoutes from "./routes/webrtcRoutes.ts";
import { reelRouter } from "./routes/reelRoutes.ts";
import { publicReelRouter } from "./routes/publicReelRoutes.ts";
import { assistantRouter } from "./routes/assistantRoutes.ts";
import { adminRouter } from "./routes/adminRoutes.ts";
import appealRoutes from "./routes/appealRoutes.ts";
import savedItemRoutes from "./routes/savedItemRoutes.ts";
import digestRoutes from "./routes/digestRoutes.ts";
import { reportClientError } from "./controllers/clientErrorController.ts";
import accountRoutes from "./routes/accountRoutes.ts";
import pushRoutes from "./routes/pushRoutes.ts";
import paymentRoutes from "./routes/paymentRoutes.ts";
import { voiceSessionRouter } from "./routes/voiceSessionRoutes.ts";
import supportRoutes from "./routes/supportRoutes.ts";
import { getIoInstance } from "./config/socket.ts";
import { rateLimit } from "./middleware/rateLimit.ts";

const app = new Hono();

// ── CORS ─────────────────────────────────────────────────────────────────────
// FIX: credentials:true requires an explicit origin, not "*"
//
// Origin resolution now lives in ./lib/corsOrigins.ts and is shared with the
// Socket.IO CORS config in server.ts — previously each layer had its own
// copy, and the Socket.IO copy was never updated when this one was fixed,
// silently breaking WebSocket CORS under a multi-origin FRONTEND_URL.

const allowedOrigins = getAllowedOrigins();

app.use(
  "*",
  cors({
    origin: (origin) => matchOrigin(origin, allowedOrigins),
    allowHeaders: ["Content-Type", "Authorization"],
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    credentials: true,
  }),
);

// ── Request body size limits ──────────────────────────────────────────────────
//
// There was no limit at all: handlers buffer multipart bodies whole
// (formData()/arrayBuffer()), so a few concurrent oversized uploads — even to
// the unauthenticated /auth/register — could run the 512MB instance out of
// memory, and any JSON route parsed bodies of any size. Uploads are capped
// just above the largest allowed file (100MB video, lib/fileUpload.ts); every
// other request at 2MB. Rejected from Content-Length before anything is read.
const UPLOAD_BODY_LIMIT = 105 * 1024 * 1024;
const DEFAULT_BODY_LIMIT = 2 * 1024 * 1024;
const tooLarge = (c: Context) => c.json({ error: "Request is too large" }, 413);
const uploadBodyLimit = bodyLimit({ maxSize: UPLOAD_BODY_LIMIT, onError: tooLarge });
const defaultBodyLimit = bodyLimit({ maxSize: DEFAULT_BODY_LIMIT, onError: tooLarge });
app.use("*", async (c: Context, next) => {
  const contentType = c.req.header("content-type") ?? "";
  return contentType.toLowerCase().startsWith("multipart/form-data")
    ? uploadBodyLimit(c, next)
    : defaultBodyLimit(c, next);
});

const isTest = process.env.NODE_ENV === "test";

if (!isTest) {
  app.use(systemMetrics);
  app.use(helmetMiddleware);
  app.use(requestLogger);
}

// ── Cache middleware with corrected skip list ─────────────────────────────────
//
// The skip list (and why each route is on it) lives in lib/cachePolicy.ts so
// lib/cacheInvalidation.ts can read the same list: invalidation patterns for
// skip-listed routes can never match a stored key, and are dropped there
// instead of each paying a full-keyspace SCAN.

if (!isTest) {
  app.use("*", async (c: Context, next) => {
    const path = new URL(c.req.url).pathname;

    // Skip cache for routes where stale data causes visible bugs
    if (isCacheSkippedPath(path)) {
      return next();
    }

    return cacheMiddleware(c, next);
  });
}

// ── io context injection ──────────────────────────────────────────────────────
//
// FIX: Original swallowed the error silently. We still don't throw
// (the server may briefly be in an init state) but we log in dev.

if (!isTest) {
  app.use(async (c: Context, next) => {
    try {
      const io = getIoInstance();
      c.set("io", io);
    } catch (error) {
      if (process.env.NODE_ENV === "development") {
        console.warn("Socket.IO not yet initialised for this request");
      }
    }
    await next();
  });
}

// ── Rate limit (applied after cache, before routes) ───────────────────────────
app.use("*", rateLimit);

// ── Health / meta ─────────────────────────────────────────────────────────────
app.get("/", (c) => c.text("TheSocial API"));
// Actually checks Mongo + Redis rather than just confirming the process is
// alive — Railway's own health check hits this, so a degraded dependency
// now surfaces as a failing deploy/restart instead of a silently-broken
// "ok". Bounded timeout (see systemHealth.ts) keeps this fast regardless.
app.get("/healthz", async (c) => {
  c.header("Cache-Control", "no-store");
  const [mongo, redisHealth] = await Promise.all([checkMongoHealth(), checkRedisHealth()]);
  const healthy = mongo.healthy && redisHealth.healthy;
  if (!healthy) console.warn("[healthz] degraded:", { mongo, redis: redisHealth });
  return c.json(
    {
      status: healthy ? "ok" : "degraded",
      uptime: process.uptime(),
      timestamp: Date.now(),
      // Public endpoint: health + latency only. The raw driver error strings
      // (hosts, IPs, cluster names) are logged, not returned.
      mongo: { healthy: mongo.healthy, latencyMs: mongo.latencyMs },
      redis: { healthy: redisHealth.healthy, latencyMs: redisHealth.latencyMs },
    },
    healthy ? 200 : 503,
  );
});

// ── Global error handler ──────────────────────────────────────────────────────
app.onError((err, c) => {
  Sentry.captureException(err);
  console.error("Unhandled error:", err.message);
  return c.json({ error: "Internal server error" }, 500);
});

// ── Routes ────────────────────────────────────────────────────────────────────
app.route("/api/v1/auth", authRouter);
app.route("/api/v1/user", userRouter);
app.route("/api/v1/server", serverRouter);
app.route("/api/v1/category", categoryRouter);
app.route("/api/v1/channel", channelRouter);
app.route("/api/v1/message", messageRouter);
app.route("/api/v1/dm", dmRouter);
app.route("/api/v1/chat-theme", chatThemeRouter);
app.route("/api/v1/thread", threadRouter);
app.route("/api/v1/notification", notificationRouter);
app.route("/api/v1/bot", botRouter);
app.route("/api/v1/attachments", attachmentRoutes);
app.route("/api/v1/friends", friendRoutes);
app.route("/api/v1/follow", followRoutes);
app.route("/api/v1/reports", reportRoutes);
app.route("/api/v1/presence", presenceRoutes);
app.route("/api/v1/status", statusRoutes);
app.route("/api/v1/app-config", appConfigRoutes);
app.route("/api/v1/chat-lock", chatLockRoutes);
app.route("/api/v1/college", collegeRoutes);
app.route("/api/v1/crush", crushRoutes);
app.route("/api/v1/webrtc", webrtcRoutes);
app.route("/api/v1/reels", reelRouter);
app.route("/api/v1/public/reels", publicReelRouter);
app.route("/api/v1/assistant", assistantRouter);
app.route("/api/v1/admin", adminRouter);
app.route("/api/v1/appeals", appealRoutes);
app.route("/api/v1/saved-items", savedItemRoutes);
app.route("/api/v1/digest", digestRoutes);
app.route("/api/v1/push", pushRoutes);
app.route("/api/v1/account", accountRoutes);
// Crash reports from the apps — see controllers/clientErrorController.ts.
app.post("/api/v1/client-errors", reportClientError);
app.route("/api/v1/payments", paymentRoutes);
app.route("/api/v1/voice", voiceSessionRouter);
app.route("/api/v1/support", supportRoutes);

export default app;
