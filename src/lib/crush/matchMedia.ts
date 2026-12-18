import mongoose from "mongoose";
import Conversation, { type MediaState } from "../../models/Conversation.ts";
import Message from "../../models/Message.ts";
import UserReport from "../../models/UserReport.ts";
import { PLATFORM_EVENTS } from "../../constants/platformEvents.ts";

/**
 * Image sharing in matched chats (CLAUDE.md §6.4):
 *
 *   locked → eligible → requested → both_agreed
 *                                       ↓
 *                                    revoked (either user, or a report)
 *
 * Eligible once BOTH users have sent ≥20 messages of ≥3 words, 24 h have
 * passed since the match, and neither has an open report against the other.
 * The server enforces `both_agreed` on every send (dmController.createDm) —
 * hiding the button in the UI is not security.
 */
export const MEDIA_MIN_MESSAGES = 20;
export const MEDIA_MIN_WORDS = 3;
export const MEDIA_MIN_AGE_MS = 24 * 60 * 60 * 1000;
/** First-week cap: images per chat per rolling 24 h. */
export const MEDIA_FIRST_WEEK_DAILY_CAP = 10;
export const MEDIA_FIRST_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export interface MatchConversation {
  _id: mongoose.Types.ObjectId;
  participants: mongoose.Types.ObjectId[];
  kind?: string;
  matchStatus?: string;
  matchedAt?: Date;
  mediaState?: MediaState;
  mediaAllowedBy?: mongoose.Types.ObjectId[];
}

export interface Eligibility {
  eligible: boolean;
  messageCounts: Record<string, number>;
  msUntilAgeOk: number;
  openReport: boolean;
}

export function isMatchChat(conv: Pick<MatchConversation, "kind" | "matchStatus"> | null | undefined): boolean {
  return !!conv && conv.kind === "match";
}

/** Pure rule, separated for tests. */
export function evaluateEligibility(input: {
  participantIds: string[];
  messageCounts: Record<string, number>;
  matchedAt: Date | undefined;
  openReport: boolean;
  now?: Date;
}): Eligibility {
  const now = input.now ?? new Date();
  const matchedAt = input.matchedAt ? new Date(input.matchedAt).getTime() : now.getTime();
  const msUntilAgeOk = Math.max(0, matchedAt + MEDIA_MIN_AGE_MS - now.getTime());
  const enoughMessages = input.participantIds.every((id) => (input.messageCounts[id] ?? 0) >= MEDIA_MIN_MESSAGES);
  return {
    eligible: enoughMessages && msUntilAgeOk === 0 && !input.openReport,
    messageCounts: input.messageCounts,
    msUntilAgeOk,
    openReport: input.openReport,
  };
}

export async function computeEligibility(conv: MatchConversation, now = new Date()): Promise<Eligibility> {
  const participantIds = conv.participants.map(String);
  const counts = await Message.aggregate<{ _id: mongoose.Types.ObjectId; n: number }>([
    { $match: { conversationId: conv._id, sender: { $in: conv.participants }, deletedForEveryone: { $ne: true } } },
    {
      $project: {
        sender: 1,
        words: { $size: { $regexFindAll: { input: { $ifNull: ["$content", ""] }, regex: /\S+/ } } },
      },
    },
    { $match: { words: { $gte: MEDIA_MIN_WORDS } } },
    { $group: { _id: "$sender", n: { $sum: 1 } } },
  ]);
  const messageCounts: Record<string, number> = Object.fromEntries(participantIds.map((id) => [id, 0]));
  for (const row of counts) messageCounts[String(row._id)] = row.n;

  const [a, b] = conv.participants;
  const openReport = !!(await UserReport.exists({
    status: "pending",
    $or: [
      { reporter: a, reportedUser: b },
      { reporter: b, reportedUser: a },
    ],
  }));
  return evaluateEligibility({ participantIds, messageCounts, matchedAt: conv.matchedAt, openReport, now });
}

/** Next state when `userId` taps "Allow images". Null = not allowed now. */
export function nextStateOnAllow(
  state: MediaState,
  allowedBy: string[],
  userId: string,
  eligible: boolean,
): { state: MediaState; allowedBy: string[] } | null {
  if (state === "both_agreed") return { state, allowedBy };
  if (!eligible) return null;
  const set = new Set(state === "revoked" || state === "locked" || state === "eligible" ? [] : allowedBy);
  set.add(userId);
  return { state: set.size >= 2 ? "both_agreed" : "requested", allowedBy: [...set] };
}

/**
 * Current state, promoting locked → eligible (and an ineligible requested
 * chat back down) as the rules change. Persists any change.
 */
export async function refreshMediaState(conv: MatchConversation): Promise<{ state: MediaState; eligibility: Eligibility }> {
  const eligibility = await computeEligibility(conv);
  let state: MediaState = conv.mediaState ?? "locked";
  // A report after consent revokes it (handled at report time); an open
  // report also keeps a not-yet-agreed chat from progressing.
  if (state === "locked" && eligibility.eligible) state = "eligible";
  if ((state === "eligible" || state === "requested") && !eligibility.eligible) state = "locked";
  if (state !== (conv.mediaState ?? "locked")) {
    await Conversation.updateOne(
      { _id: conv._id },
      { $set: { mediaState: state, mediaStateChangedAt: new Date(), ...(state === "locked" ? { mediaAllowedBy: [] } : {}) } },
    );
  }
  return { state, eligibility };
}

/** A report between two users revokes image consent in their match chat. */
export async function revokeMediaForPair(userA: string, userB: string): Promise<string | null> {
  if (!mongoose.Types.ObjectId.isValid(userA) || !mongoose.Types.ObjectId.isValid(userB)) return null;
  const conv = await Conversation.findOneAndUpdate(
    {
      kind: "match",
      participants: { $all: [new mongoose.Types.ObjectId(userA), new mongoose.Types.ObjectId(userB)] },
      mediaState: { $in: ["requested", "both_agreed", "eligible"] },
    },
    { $set: { mediaState: "revoked", mediaStateChangedAt: new Date(), mediaAllowedBy: [] } },
    { new: true },
  ).select("_id");
  return conv ? String(conv._id) : null;
}

/**
 * Send-time check used by createDm. Returns an error message, or null when
 * the attachments may go through.
 */
export async function checkMatchAttachmentPolicy(
  conv: MatchConversation,
  uploads: Array<{ type?: unknown; mimeType?: unknown }>,
  now = new Date(),
): Promise<{ status: 403 | 429; error: string; code: string } | null> {
  if (!isMatchChat(conv) || uploads.length === 0) return null;
  if (conv.matchStatus !== "active" || conv.mediaState !== "both_agreed") {
    return { status: 403, error: "Images are locked in this chat until you both allow them.", code: "MEDIA_LOCKED" };
  }
  // Images only — no video or other files in matched chats at launch.
  const allImages = uploads.every(
    (a) => a.type === "image" || (typeof a.mimeType === "string" && a.mimeType.startsWith("image/")),
  );
  if (!allImages) return { status: 403, error: "Only images can be shared in this chat.", code: "MEDIA_IMAGES_ONLY" };
  const matchedAt = conv.matchedAt ? new Date(conv.matchedAt).getTime() : 0;
  if (now.getTime() - matchedAt < MEDIA_FIRST_WEEK_MS) {
    const sentToday = await Message.countDocuments({
      conversationId: conv._id,
      createdAt: { $gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
      "attachmentsV2.type": "image",
    });
    if (sentToday + uploads.length > MEDIA_FIRST_WEEK_DAILY_CAP) {
      return { status: 429, error: "Daily image limit reached for this chat. Try again tomorrow.", code: "MEDIA_DAILY_CAP" };
    }
  }
  return null;
}

/** Words the eligibility count sees (same rule as computeEligibility's /\S+/). */
export function countWords(text: unknown): number {
  return typeof text === "string" ? (text.match(/\S+/g) ?? []).length : 0;
}

/** Can a sent message with `content` move the "You n/20 · Them n/20" progress? */
export function countsTowardMedia(content: unknown): boolean {
  return countWords(content) >= MEDIA_MIN_WORDS;
}

// States whose progress or eligibility a message change can move. Agreed,
// revoked and requested-by-one chats only change through allow/revoke/report.
const PROGRESS_STATES: ReadonlySet<string> = new Set(["locked", "eligible", "requested"]);

type Emitter = { to: (room: string) => { emit: (event: string, payload: unknown) => unknown } };

/**
 * After a message in a matched chat is sent, edited or deleted: re-check the
 * image rules (persisting locked <-> eligible) and push `media:state` to both
 * people. Both clients refetch the progress on that event, so the
 * "You n/20 · Them n/20" banner updates live instead of on the next reload.
 * Fire-and-forget: never delays or fails the message request itself.
 */
export function notifyMatchMediaProgress(io: Emitter | null | undefined, conversationId: unknown): void {
  if (!io || !conversationId || !mongoose.Types.ObjectId.isValid(String(conversationId))) return;
  void (async () => {
    const conv = await Conversation.findById(String(conversationId))
      .select("participants kind matchStatus matchedAt mediaState")
      .lean<MatchConversation | null>();
    if (!conv || !isMatchChat(conv) || conv.matchStatus !== "active") return;
    if (!PROGRESS_STATES.has(conv.mediaState ?? "locked")) return;
    const { state } = await refreshMediaState(conv);
    for (const uid of conv.participants) {
      io.to(String(uid)).emit(PLATFORM_EVENTS.MEDIA_STATE, { chatId: String(conv._id), mediaState: state });
    }
  })().catch((err) => console.error("[matchMedia] progress update failed:", (err as Error)?.message));
}
