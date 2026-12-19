import { Context } from "hono";
import User from "../models/User.ts";
import DiscordServer from "../models/DiscordServer.ts";
import Conversation from "../models/Conversation.ts";
import Message from "../models/Message.ts";
import ChannelReadStatus from "../models/ChannelReadStatus.ts";
import ConversationReadStatus from "../models/ConversationReadStatus.ts";
import { forwardCatchMeUpDigest, isChatServiceEnabled } from "../lib/chatServiceClient.ts";
import { invalidateViewerRoute, VIEWER_ROUTES } from "../lib/cacheInvalidation.ts";

const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;

// Below this away-duration, a proactive digest would just be noise — the
// user hasn't really "been away" in any meaningful sense.
const MIN_AWAY_MS = 2 * 60 * 60 * 1000; // 2 hours
// Floor on how often the digest can re-prompt, independent of awayMs — this
// is what actually prevents "every reconnect within the same day" spam,
// since a flaky connection can cause many short disconnects in a row.
const REPROMPT_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 hours

async function readMarkers(user: string, since: Date) {
  const filter = { user, lastReadAt: { $gt: since } };
  const [channels, conversations] = await Promise.all([
    ChannelReadStatus.find(filter).select("channel lastReadAt").lean(),
    ConversationReadStatus.find(filter).select("conversation lastReadAt").lean(),
  ]);
  return [
    ...channels.map(r => ({ channel: r.channel, createdAt: { $lte: r.lastReadAt } })),
    ...conversations.map(r => ({ conversationId: r.conversation, createdAt: { $lte: r.lastReadAt } })),
  ];
}

async function hasNewContentSince(userId: string, since: Date): Promise<boolean> {
  const [servers, conversations, markers] = await Promise.all([
    DiscordServer.find({ "members.user": userId }).distinct("_id"),
    Conversation.find({ participants: userId, deletedFor: { $ne: userId }, hiddenFor: { $ne: userId } }).distinct("_id"),
    readMarkers(userId, since),
  ]);
  if (!servers.length && !conversations.length) return false;
  return Boolean(await Message.exists({
    $or: [
      { server: { $in: servers }, channel: { $ne: null } },
      { conversationId: { $in: conversations } },
    ],
    createdAt: { $gt: since },
    sender: { $ne: userId },
    deletedFor: { $ne: userId },
    deletedForEveryone: { $ne: true },
    "readBy.user": { $ne: userId },
    ...(markers.length ? { $nor: markers } : {}),
  }));
}

// GET /api/v1/digest/catch-me-up/eligibility — cheap peek: should a proactive
// digest surface right now? No chat-service/LLM call, no watermark mutation.
// Gated on (a) the user having been away long enough to be worth a digest,
// (b) not having been prompted again too recently, and (c) there actually
// being new content since their last-seen digest window.
export const getCatchMeUpEligibility = async (c: Context) => {
  try {
    // no-cache, not no-store: browsers still re-check every time, but the
    // server's per-viewer Redis cache may keep the answer for 30 s (it asks
    // about hours of absence). ackCatchMeUpDigest deletes that copy.
    c.header("Cache-Control", "private, no-cache");
    const me = c.get("user");
    const userDoc = await User.findById(me.id).select("lastDisconnectedAt catchMeUpSeenAt createdAt");
    if (!userDoc) return c.json({ error: "User not found" }, 404);

    const now = Date.now();

    if (!userDoc.lastDisconnectedAt) {
      return c.json({ eligible: false, reason: "no-session-boundary-yet" });
    }
    const awayMs = now - userDoc.lastDisconnectedAt.getTime();
    if (awayMs < MIN_AWAY_MS) {
      return c.json({ eligible: false, reason: "not-away-long-enough", awayMs });
    }

    if (userDoc.catchMeUpSeenAt) {
      const sincePrompt = now - userDoc.catchMeUpSeenAt.getTime();
      if (sincePrompt < REPROMPT_INTERVAL_MS) {
        return c.json({ eligible: false, reason: "reprompt-interval-not-elapsed", awayMs });
      }
    }

    const since = userDoc.catchMeUpSeenAt ?? new Date(now - DEFAULT_WINDOW_MS);
    const hasContent = await hasNewContentSince(me.id, since);
    if (!hasContent) {
      return c.json({ eligible: false, reason: "no-new-content", awayMs });
    }

    return c.json({ eligible: true, since: since.toISOString(), awayMs });
  } catch {
    console.error("Error checking catch-me-up eligibility");
    return c.json({ error: "Internal server error" }, 500);
  }
};

// GET /api/v1/digest/catch-me-up — "while you were away" across every
// server the caller belongs to, plus DMs. Uses a dedicated watermark (User.catchMeUpSeenAt), not
// User.lastSeen — see the model's own comment on why lastSeen can't serve
// double duty here. A pure read: does NOT advance the watermark itself
// (see ackCatchMeUpDigest below) — a GET that mutates state made "peek
// without consuming" impossible for the eligibility check above.
export const getCatchMeUpDigest = async (c: Context) => {
  try {
    c.header("Cache-Control", "private, no-store");
    const me = c.get("user");
    const userDoc = await User.findById(me.id).select("catchMeUpSeenAt createdAt");
    if (!userDoc) return c.json({ error: "User not found" }, 404);

    const since = userDoc.catchMeUpSeenAt ?? new Date(Date.now() - DEFAULT_WINDOW_MS);

    if (!isChatServiceEnabled()) {
      return c.json({
        digest: null,
        since: since.toISOString(),
        available: false,
        totalMessageCount: 0,
        totalMentionCount: 0,
        servers: [],
        dmHighlights: [],
        reelHighlights: [],
      });
    }

    const through = new Date();
    const result = await forwardCatchMeUpDigest(me.id, since.toISOString());

    // A different device may have read or dismissed the report during generation.
    const [reads, latest] = await Promise.all([
      readMarkers(me.id, through),
      User.findById(me.id).select("catchMeUpSeenAt"),
    ]);
    if (!result || !latest || reads.length ||
        latest.catchMeUpSeenAt?.getTime() !== userDoc.catchMeUpSeenAt?.getTime()) {
      return c.json({
        digest: null,
        since: since.toISOString(),
        available: false,
        totalMessageCount: 0,
        totalMentionCount: 0,
        servers: [],
        dmHighlights: [],
        reelHighlights: [],
      });
    }

    return c.json({
      digest: result.totalMessageCount || result.dmHighlights?.length ? result.digest : null,
      through: through.toISOString(),
      since: result.since,
      available: true,
      totalMessageCount: result.totalMessageCount,
      totalMentionCount: result.totalMentionCount,
      servers: result.servers,
      dmHighlights: result.dmHighlights ?? [],
      reelHighlights: [],
    });
  } catch {
    console.error("Error building catch-me-up digest");
    return c.json({ error: "Internal server error" }, 500);
  }
};

// POST /api/v1/digest/catch-me-up/ack — advances the "seen" watermark.
// Called only on an explicit dismissal ("Got it"), never on a snooze — a
// snoozed digest must resurface with the SAME content next time, not have
// its window silently consumed.
export const ackCatchMeUpDigest = async (c: Context) => {
  try {
    c.header("Cache-Control", "private, no-store");
    const me = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const through = new Date(body?.through ?? Date.now());
    if (!Number.isFinite(through.getTime()) || through.getTime() > Date.now()) {
      return c.json({ error: "Invalid digest timestamp" }, 400);
    }
    const updated = await User.updateOne({ _id: me.id }, { $max: { catchMeUpSeenAt: through } });
    if (!updated.matchedCount) return c.json({ error: "User not found" }, 404);
    await invalidateViewerRoute(me.id, VIEWER_ROUTES.catchMeUpEligibility);

    return c.json({ success: true });
  } catch {
    console.error("Error acking catch-me-up digest");
    return c.json({ error: "Internal server error" }, 500);
  }
};
