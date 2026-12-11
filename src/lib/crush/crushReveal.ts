import mongoose from "mongoose";
import type { Server } from "socket.io";
import CrushEvent from "../../models/CrushEvent.ts";
import CrushPick from "../../models/CrushPick.ts";
import CrushMatch from "../../models/CrushMatch.ts";
import Conversation, { pairKey } from "../../models/Conversation.ts";
import User from "../../models/User.ts";
import redis from "../redis.ts";
import { decryptString, pairHash } from "../platformCrypto.ts";
import { notifyInBackground } from "../../controllers/notificationController.ts";
import { PLATFORM_EVENTS } from "../../constants/platformEvents.ts";

/**
 * The crush reveal (CLAUDE.md §6.3, §11 "crush.reveal"). At revealAt every
 * pick is checked for its reverse pairHash; mutual pairs become matches with
 * a locked-media chat, and both users are told at the same moment.
 *
 * Idempotent: the CrushMatch unique index (eventId, userA, userB) means a
 * re-run after a crash only finishes what's missing. A Redis lock keeps two
 * instances from revealing the same event at once.
 *
 * Runs in-process on a 60 s timer (startCrushRevealScheduler) rather than
 * BullMQ — the app has no BullMQ worker yet, and the job is a single
 * idempotent sweep.
 */

interface PickerInfo {
  email: string | null;
  optedIn: boolean;
  active: boolean;
  blocked: Set<string>;
}

async function loadPicker(userId: string, cache: Map<string, PickerInfo>): Promise<PickerInfo> {
  const hit = cache.get(userId);
  if (hit) return hit;
  const u = (await User.findById(userId)
    .select("+collegeEmailEnc crushOptIn tier accountStatus blockedUsers ageVerified18")
    .lean()) as {
    collegeEmailEnc?: string;
    crushOptIn?: boolean;
    tier?: string;
    accountStatus?: string;
    ageVerified18?: boolean;
    blockedUsers?: mongoose.Types.ObjectId[];
  } | null;
  let email: string | null = null;
  try {
    email = u?.collegeEmailEnc ? decryptString(u.collegeEmailEnc) : null;
  } catch {
    email = null;
  }
  const info: PickerInfo = {
    email,
    optedIn: u?.crushOptIn === true && u?.tier === "college" && u?.ageVerified18 === true,
    active: !!u && (u.accountStatus ?? "active") === "active",
    blocked: new Set((u?.blockedUsers ?? []).map(String)),
  };
  cache.set(userId, info);
  return info;
}

/** Find or create the pair's chat and mark it a locked-media match chat. */
export async function ensureMatchConversation(
  a: string,
  b: string,
  matchId: mongoose.Types.ObjectId,
  matchedAt: Date,
): Promise<mongoose.Types.ObjectId> {
  const participants = [a, b].sort().map((id) => new mongoose.Types.ObjectId(id));
  let conv: { _id: mongoose.Types.ObjectId } | null = await Conversation.findOne({ participants: { $all: participants, $size: 2 } })
    .select("_id")
    .lean<{ _id: mongoose.Types.ObjectId }>();
  if (!conv) {
    try {
      const created = await Conversation.create({ participants, pairKey: pairKey(a, b) });
      conv = { _id: created._id as mongoose.Types.ObjectId };
    } catch (err) {
      if ((err as { code?: number })?.code !== 11000) throw err;
      conv = await Conversation.findOne({ pairKey: pairKey(a, b) })
        .select("_id")
        .read("primary")
        .lean<{ _id: mongoose.Types.ObjectId }>();
      if (!conv) throw err;
    }
  }
  await Conversation.updateOne(
    { _id: conv!._id },
    {
      $set: {
        kind: "match",
        matchId,
        matchStatus: "active",
        matchedAt,
        mediaState: "locked",
        mediaStateChangedAt: matchedAt,
        mediaAllowedBy: [],
      },
      $pull: { hiddenFor: { $in: participants }, deletedFor: { $in: participants } },
    },
  );
  return conv!._id;
}

export interface RevealResult {
  eventId: string;
  matched: number;
  skipped: boolean;
}

export async function revealCrushEvent(
  eventId: string,
  io?: Server,
  now = new Date(),
): Promise<RevealResult> {
  const lockKey = `lock:crush:reveal:${eventId}`;
  const got = await redis.set(lockKey, "1", "EX", 600, "NX");
  if (got !== "OK") return { eventId, matched: 0, skipped: true };
  try {
    const event = await CrushEvent.findOneAndUpdate(
      { _id: eventId, status: { $in: ["scheduled", "revealing"] }, revealAt: { $lte: now } },
      { $set: { status: "revealing" } },
      { new: true },
    ).lean();
    if (!event) return { eventId, matched: 0, skipped: true };

    const pickers = new Map<string, PickerInfo>();
    const created: Array<{ matchId: mongoose.Types.ObjectId; a: string; b: string; conversationId: mongoose.Types.ObjectId }> = [];

    const cursor = CrushPick.find({ eventId: event._id }).sort({ _id: 1 }).lean().cursor();
    for await (const pick of cursor) {
      const fromId = String(pick.fromUserId);
      const from = await loadPicker(fromId, pickers);
      if (!from.email || !from.optedIn || !from.active) continue;
      let toEmail: string;
      try {
        toEmail = decryptString(pick.targetEnc);
      } catch {
        continue;
      }
      const reverse = await CrushPick.findOne({ eventId: event._id, pairHash: pairHash(toEmail, from.email) })
        .select("fromUserId")
        .lean();
      if (!reverse) continue;
      const otherId = String(reverse.fromUserId);
      // Each mutual pair is seen twice (once from each side); handle it once.
      if (otherId === fromId || fromId > otherId) continue;
      const other = await loadPicker(otherId, pickers);
      if (!other.email || !other.optedIn || !other.active) continue;
      if (from.blocked.has(otherId) || other.blocked.has(fromId)) continue;

      const [a, b] = [fromId, otherId].sort();
      // Unmatching is permanent across events too.
      const unmatched = await CrushMatch.exists({ userA: a, userB: b, status: "unmatched" });
      if (unmatched) continue;
      const already = await CrushMatch.exists({ userA: a, userB: b, status: "active" });
      if (already) continue;

      let match;
      try {
        match = await CrushMatch.create({
          userA: a,
          userB: b,
          collegeId: event.collegeId,
          eventId: event._id,
          matchedAt: now,
          status: "active",
        });
      } catch (err) {
        if ((err as { code?: number })?.code === 11000) continue; // a previous run made it
        throw err;
      }
      const conversationId = await ensureMatchConversation(a, b, match._id, now);
      await CrushMatch.updateOne({ _id: match._id }, { $set: { conversationId } });
      created.push({ matchId: match._id, a, b, conversationId });
    }

    const matchCount = await CrushMatch.countDocuments({ eventId: event._id });
    await CrushEvent.updateOne(
      { _id: event._id },
      { $set: { status: "revealed", revealedAt: now, matchCount } },
    );

    // Everyone hears at once, after the whole sweep.
    for (const m of created) {
      for (const userId of [m.a, m.b]) {
        io?.to(userId).emit(PLATFORM_EVENTS.CRUSH_MATCHED, {
          matchId: String(m.matchId),
          chatId: String(m.conversationId),
        });
        // Generic text only — lock screens and emails never show names or
        // match details (CLAUDE.md §6.7, §12.6).
        notifyInBackground(io, {
          recipient: userId,
          type: "crush_matched",
          title: "New notification",
          message: "You have a new notification. Open TheSocial to see it.",
          actionUrl: "/crush",
        } as Parameters<typeof notifyInBackground>[1]);
      }
    }
    return { eventId, matched: created.length, skipped: false };
  } finally {
    await redis.del(lockKey);
  }
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Sweep due events every minute. */
export function startCrushRevealScheduler(getIo: () => Server | undefined, intervalMs = 60_000): void {
  if (timer) return;
  const tick = async () => {
    try {
      const due = await CrushEvent.find({ status: { $in: ["scheduled", "revealing"] }, revealAt: { $lte: new Date() } })
        .select("_id")
        .lean();
      for (const ev of due) {
        const r = await revealCrushEvent(String(ev._id), getIo());
        if (!r.skipped) console.log(`[crush] revealed event ${r.eventId}: ${r.matched} new matches`);
      }
    } catch (err) {
      console.error("[crush] reveal sweep failed:", (err as Error).message);
    }
  };
  timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
}
