import type { Context } from "hono";
import mongoose from "mongoose";
import type { Server } from "socket.io";
import User from "../models/User.ts";
import College from "../models/College.ts";
import CrushEvent from "../models/CrushEvent.ts";
import CrushPick from "../models/CrushPick.ts";
import CrushMatch from "../models/CrushMatch.ts";
import Conversation from "../models/Conversation.ts";
import { getIoInstance } from "../config/socket.ts";
import {
  decryptString,
  emailHash,
  encryptString,
  isPlatformCryptoConfigured,
  normalizeEmail,
  pairHash,
} from "../lib/platformCrypto.ts";
import { currentEventFor, eventPhase, validateEventWindow } from "../lib/crush/crushEvents.ts";
import { revealCrushEvent } from "../lib/crush/crushReveal.ts";
import { crushMode } from "../lib/crush/crushSchedule.ts";
import {
  MEDIA_MIN_AGE_MS,
  MEDIA_MIN_MESSAGES,
  MEDIA_MIN_WORDS,
  nextStateOnAllow,
  refreshMediaState,
  type MatchConversation,
} from "../lib/crush/matchMedia.ts";
import { findCollegeForStudentEmail } from "./collegeController.ts";
import type { PlatformUser } from "../middleware/platformGuards.ts";
import { PLATFORM_EVENTS } from "../constants/platformEvents.ts";
import { ACTIVE_ACCOUNT_FILTER } from "../lib/accountStatus.ts";

/**
 * Crush Match (CLAUDE.md §6.3). Mounted at /api/v1/crush behind
 * authMiddleware + requireAdult + requireCollege; pick routes add
 * requireCrushOptIn. Nobody can read a one-sided pick: only the picker sees
 * their own list (decrypted here, for them alone).
 */
export const MAX_PICKS = 5;

const meOf = (c: Context) => c.get("platformUser") as PlatformUser;
const safeIo = (): Server | undefined => {
  try {
    return getIoInstance();
  } catch {
    return undefined;
  }
};
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function cryptoUnavailable(c: Context) {
  return c.json({ error: "Crush Match isn't available right now." }, 503);
}

async function myCollegeEmail(userId: mongoose.Types.ObjectId | string): Promise<string | null> {
  const u = (await User.findById(userId).select("+collegeEmailEnc").lean()) as { collegeEmailEnc?: string } | null;
  try {
    return u?.collegeEmailEnc ? decryptString(u.collegeEmailEnc) : null;
  } catch {
    return null;
  }
}

function eventView(ev: Awaited<ReturnType<typeof currentEventFor>>) {
  if (!ev) return null;
  return {
    id: String(ev._id),
    name: ev.name,
    opensAt: ev.opensAt,
    locksAt: ev.locksAt,
    revealAt: ev.revealAt,
    phase: eventPhase(ev),
    /** Automatic daily round (CRUSH_MODE=daily) rather than an admin event. */
    daily: !!ev.dayKey,
    matchCount: ev.status === "revealed" ? ev.matchCount ?? 0 : undefined,
  };
}

export const getCrushEvent = async (c: Context) => {
  const me = meOf(c);
  const ev = await currentEventFor(me.collegeId!);
  return c.json({ event: eventView(ev), serverNow: new Date(), optedIn: me.crushOptIn === true, maxPicks: MAX_PICKS });
};

export const listMyPicks = async (c: Context) => {
  if (!isPlatformCryptoConfigured()) return cryptoUnavailable(c);
  const me = meOf(c);
  const ev = await currentEventFor(me.collegeId!);
  if (!ev) return c.json({ picks: [], slotsLeft: MAX_PICKS, event: null });
  const picks = await CrushPick.find({ fromUserId: me._id, eventId: ev._id }).sort({ createdAt: 1 }).lean();
  const targets = picks.length
    ? ((await User.find({
        collegeEmailHash: { $in: picks.map((p) => p.targetHash) },
        ...ACTIVE_ACCOUNT_FILTER, // a missing accountStatus (older accounts) means active
        // Only people search would show anyway (own college, opted in):
        // otherwise picking an email would reveal whose account it is.
        collegeId: me.collegeId,
        crushOptIn: true,
      })
        .select("+collegeEmailHash name username profilePic")
        .lean()) as Array<{ _id: mongoose.Types.ObjectId; collegeEmailHash?: string; name: string; username?: string; profilePic?: string }>)
    : [];
  const byHash = new Map(targets.map((t) => [t.collegeEmailHash, t]));
  return c.json({
    event: eventView(ev),
    slotsLeft: Math.max(0, MAX_PICKS - picks.length),
    picks: picks.map((p) => {
      let email: string | null = null;
      try {
        email = decryptString(p.targetEnc);
      } catch {
        email = null;
      }
      const t = byHash.get(p.targetHash);
      return {
        id: String(p._id),
        email,
        createdAt: p.createdAt,
        user: t ? { id: String(t._id), name: t.name, username: t.username ?? null, profilePic: t.profilePic ?? null } : null,
      };
    }),
  });
};

export const addPick = async (c: Context) => {
  if (!isPlatformCryptoConfigured()) return cryptoUnavailable(c);
  const me = meOf(c);
  let body: { userId?: unknown; email?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON" }, 400);
  }

  const ev = await currentEventFor(me.collegeId!);
  if (!ev || eventPhase(ev) !== "open") {
    return c.json({ error: "Picks aren't open right now.", code: "EVENT_CLOSED" }, 409);
  }

  const fromEmail = await myCollegeEmail(me._id);
  if (!fromEmail) return c.json({ error: "Verify your college email again.", code: "COLLEGE_REQUIRED" }, 403);

  // Resolve the target's college email. By user id: own college only, and
  // only people who opted in (the same set search shows). By email: any
  // college, but only an exact student address — never by browsing.
  let toEmail: string | null = null;
  let targetUserId: string | null = null;
  if (typeof body.userId === "string" && body.userId) {
    if (!mongoose.Types.ObjectId.isValid(body.userId)) return c.json({ error: "Invalid user" }, 400);
    const t = (await User.findById(body.userId)
      .select("+collegeEmailEnc tier collegeId crushOptIn accountStatus")
      .lean()) as { _id: mongoose.Types.ObjectId; collegeEmailEnc?: string; tier?: string; collegeId?: mongoose.Types.ObjectId; crushOptIn?: boolean; accountStatus?: string } | null;
    if (
      !t ||
      t.tier !== "college" ||
      String(t.collegeId) !== String(me.collegeId) ||
      t.crushOptIn !== true ||
      (t.accountStatus ?? "active") !== "active" ||
      !t.collegeEmailEnc
    ) {
      return c.json({ error: "You can't pick this person.", code: "INVALID_TARGET" }, 400);
    }
    try {
      toEmail = decryptString(t.collegeEmailEnc);
    } catch {
      // Their verification was written with different PLATFORM_* keys
      // (collegeVerificationStale) — unusable until they verify again.
      return c.json(
        { error: "This person needs to verify their college email again before they can be picked.", code: "TARGET_REVERIFY" },
        409,
      );
    }
    targetUserId = String(t._id);
  } else if (typeof body.email === "string" && body.email.trim()) {
    const { college } = await findCollegeForStudentEmail(body.email);
    if (!college) {
      return c.json({ error: "Enter a student college email (with the roll number).", code: "INVALID_TARGET" }, 400);
    }
    toEmail = normalizeEmail(body.email);
    const holder = await User.findOne({ collegeEmailHash: emailHash(toEmail) }).select("_id").lean();
    targetUserId = holder ? String(holder._id) : null;
  } else {
    return c.json({ error: "Pick someone by userId or email." }, 400);
  }

  if (normalizeEmail(toEmail) === normalizeEmail(fromEmail) || targetUserId === String(me._id)) {
    return c.json({ error: "You can't pick yourself.", code: "SELF_PICK" }, 400);
  }
  if (targetUserId) {
    const blockedByMe = (me.blockedUsers ?? []).some((id) => String(id) === targetUserId);
    const blockedMe = await User.exists({ _id: targetUserId, blockedUsers: me._id });
    if (blockedByMe || blockedMe) return c.json({ error: "You can't pick this person.", code: "INVALID_TARGET" }, 400);
  }

  const count = await CrushPick.countDocuments({ fromUserId: me._id, eventId: ev._id });
  if (count >= MAX_PICKS) return c.json({ error: `You can pick up to ${MAX_PICKS} people.`, code: "NO_SLOTS" }, 409);

  try {
    const pick = await CrushPick.create({
      fromUserId: me._id,
      eventId: ev._id,
      collegeId: me.collegeId,
      targetHash: emailHash(toEmail),
      pairHash: pairHash(fromEmail, toEmail),
      targetEnc: encryptString(normalizeEmail(toEmail)),
    });
    return c.json({ id: String(pick._id), slotsLeft: MAX_PICKS - count - 1 }, 201);
  } catch (err) {
    if ((err as { code?: number })?.code === 11000) {
      return c.json({ error: "You already picked this person.", code: "DUPLICATE" }, 409);
    }
    throw err;
  }
};

export const removePick = async (c: Context) => {
  const me = meOf(c);
  const id = c.req.param("id") ?? "";
  if (!mongoose.Types.ObjectId.isValid(id)) return c.json({ error: "Not found" }, 404);
  const pick = await CrushPick.findOne({ _id: id, fromUserId: me._id }).lean();
  if (!pick) return c.json({ error: "Not found" }, 404);
  const ev = await CrushEvent.findById(pick.eventId).lean();
  // The list locks at the deadline so nobody can add/remove picks to probe
  // who picked them.
  if (!ev || eventPhase(ev) !== "open") {
    return c.json({ error: "Picks are locked.", code: "EVENT_CLOSED" }, 409);
  }
  await CrushPick.deleteOne({ _id: pick._id, fromUserId: me._id });
  return c.json({ ok: true });
};

export const searchCrushCandidates = async (c: Context) => {
  const me = meOf(c);
  const q = (c.req.query("q") ?? "").trim();
  if (q.length < 2) return c.json({ users: [] });
  const re = new RegExp(escapeRegex(q.slice(0, 50)), "i");
  const excluded = [me._id, ...(me.blockedUsers ?? [])];
  const users = (await User.find({
    _id: { $nin: excluded },
    collegeId: me.collegeId,
    tier: "college",
    crushOptIn: true,
    ageVerified18: true,
    ...ACTIVE_ACCOUNT_FILTER, // a missing accountStatus (older accounts) means active
    blockedUsers: { $ne: me._id },
    $or: [{ name: re }, { username: re }],
  })
    .select("+collegeEmailHash name username profilePic")
    .limit(20)
    .lean()) as Array<{ _id: mongoose.Types.ObjectId; collegeEmailHash?: string; name: string; username?: string; profilePic?: string }>;

  const ev = await currentEventFor(me.collegeId!);
  const picked = ev
    ? new Set(
        (await CrushPick.find({ fromUserId: me._id, eventId: ev._id }).select("targetHash").lean()).map((p) => p.targetHash),
      )
    : new Set<string>();
  return c.json({
    users: users.map((u) => ({
      id: String(u._id),
      name: u.name,
      username: u.username ?? null,
      profilePic: u.profilePic ?? null,
      picked: !!u.collegeEmailHash && picked.has(u.collegeEmailHash),
    })),
  });
};

export const listMatches = async (c: Context) => {
  const me = meOf(c);
  const matches = await CrushMatch.find({ status: "active", $or: [{ userA: me._id }, { userB: me._id }] })
    .sort({ matchedAt: -1 })
    .lean();
  const otherIds = matches.map((m) => (String(m.userA) === String(me._id) ? m.userB : m.userA));
  const others = await User.find({ _id: { $in: otherIds } }).select("name username profilePic").lean();
  const byId = new Map(others.map((o) => [String(o._id), o]));
  return c.json({
    matches: matches.map((m) => {
      const otherId = String(String(m.userA) === String(me._id) ? m.userB : m.userA);
      const o = byId.get(otherId);
      return {
        id: String(m._id),
        matchedAt: m.matchedAt,
        chatId: m.conversationId ? String(m.conversationId) : null,
        user: o
          ? { id: otherId, name: o.name, username: (o as { username?: string }).username ?? null, profilePic: (o as { profilePic?: string }).profilePic ?? null }
          : { id: otherId, name: "Deleted user", username: null, profilePic: null },
      };
    }),
  });
};

export const unmatch = async (c: Context) => {
  const me = meOf(c);
  const id = c.req.param("id") ?? "";
  if (!mongoose.Types.ObjectId.isValid(id)) return c.json({ error: "Not found" }, 404);
  const match = await CrushMatch.findOneAndUpdate(
    { _id: id, status: "active", $or: [{ userA: me._id }, { userB: me._id }] },
    { $set: { status: "unmatched", unmatchedAt: new Date(), unmatchedBy: me._id } },
    { new: true },
  ).lean();
  if (!match) return c.json({ error: "Not found" }, 404);
  if (match.conversationId) {
    await Conversation.updateOne(
      { _id: match.conversationId },
      { $set: { matchStatus: "unmatched", mediaState: "revoked", mediaStateChangedAt: new Date(), mediaAllowedBy: [] } },
    );
    const io = safeIo();
    for (const uid of [match.userA, match.userB]) {
      io?.to(String(uid)).emit(PLATFORM_EVENTS.MEDIA_STATE, { chatId: String(match.conversationId), mediaState: "revoked" });
    }
  }
  return c.json({ ok: true });
};

// ── Media consent in matched chats (CLAUDE.md §6.4) ─────────────────────

async function loadMatchChat(c: Context): Promise<MatchConversation | Response> {
  const me = meOf(c);
  const id = c.req.param("id") ?? "";
  if (!mongoose.Types.ObjectId.isValid(id)) return c.json({ error: "Not found" }, 404);
  const conv = (await Conversation.findOne({ _id: id, participants: me._id })
    .select("participants kind matchStatus matchedAt mediaState mediaAllowedBy")
    .lean()) as MatchConversation | null;
  if (!conv || conv.kind !== "match") return c.json({ error: "Not found" }, 404);
  return conv;
}

function mediaView(conv: MatchConversation, state: string, eligibility: Awaited<ReturnType<typeof refreshMediaState>>["eligibility"], meId: string, allowedBy: string[]) {
  const otherId = conv.participants.map(String).find((p) => p !== meId) ?? "";
  return {
    chatId: String(conv._id),
    mediaState: state,
    matchActive: conv.matchStatus === "active",
    allowedByMe: allowedBy.includes(meId),
    allowedByThem: allowedBy.includes(otherId),
    requirements: {
      minMessages: MEDIA_MIN_MESSAGES,
      minWords: MEDIA_MIN_WORDS,
      minHours: MEDIA_MIN_AGE_MS / 3_600_000,
      myMessages: eligibility.messageCounts[meId] ?? 0,
      theirMessages: eligibility.messageCounts[otherId] ?? 0,
      msUntilTimeOk: eligibility.msUntilAgeOk,
      openReport: eligibility.openReport,
    },
  };
}

function broadcastMediaState(conv: MatchConversation, state: string) {
  const io = safeIo();
  for (const uid of conv.participants) {
    io?.to(String(uid)).emit(PLATFORM_EVENTS.MEDIA_STATE, { chatId: String(conv._id), mediaState: state });
  }
}

export const getMediaState = async (c: Context) => {
  const conv = await loadMatchChat(c);
  if (conv instanceof Response) return conv;
  const meId = String(meOf(c)._id);
  const { state, eligibility } = await refreshMediaState(conv);
  return c.json(mediaView(conv, state, eligibility, meId, state === "locked" ? [] : (conv.mediaAllowedBy ?? []).map(String)));
};

export const allowMedia = async (c: Context) => {
  const conv = await loadMatchChat(c);
  if (conv instanceof Response) return conv;
  if (conv.matchStatus !== "active") return c.json({ error: "This match has ended." }, 409);
  const meId = String(meOf(c)._id);
  const { state, eligibility } = await refreshMediaState(conv);
  const allowedBy = state === "locked" ? [] : (conv.mediaAllowedBy ?? []).map(String);
  const next = nextStateOnAllow(state, allowedBy, meId, eligibility.eligible);
  if (!next) {
    return c.json(
      { error: "Images unlock after you've both chatted a bit more.", code: "NOT_ELIGIBLE", ...mediaView(conv, state, eligibility, meId, allowedBy) },
      409,
    );
  }
  // Race-safe against both users tapping at once: add my consent, re-read
  // the set, and never let a "requested" write overwrite "both_agreed".
  const meOid = new mongoose.Types.ObjectId(meId);
  if (state === "eligible" || state === "revoked") {
    await Conversation.updateOne({ _id: conv._id }, { $set: { mediaAllowedBy: [meOid] } });
  } else {
    await Conversation.updateOne({ _id: conv._id }, { $addToSet: { mediaAllowedBy: meOid } });
  }
  const fresh = (await Conversation.findById(conv._id).select("mediaAllowedBy").lean()) as MatchConversation;
  const finalAllowed = [...new Set((fresh?.mediaAllowedBy ?? []).map(String))];
  const finalState = finalAllowed.length >= 2 ? "both_agreed" : "requested";
  if (finalState === "both_agreed") {
    await Conversation.updateOne({ _id: conv._id }, { $set: { mediaState: "both_agreed", mediaStateChangedAt: new Date() } });
  } else {
    await Conversation.updateOne(
      { _id: conv._id, mediaState: { $ne: "both_agreed" } },
      { $set: { mediaState: "requested", mediaStateChangedAt: new Date() } },
    );
  }
  broadcastMediaState(conv, finalState);
  return c.json(mediaView(conv, finalState, eligibility, meId, finalAllowed));
};

export const revokeMedia = async (c: Context) => {
  const conv = await loadMatchChat(c);
  if (conv instanceof Response) return conv;
  const meId = String(meOf(c)._id);
  await Conversation.updateOne(
    { _id: conv._id },
    { $set: { mediaState: "revoked", mediaStateChangedAt: new Date(), mediaAllowedBy: [] } },
  );
  broadcastMediaState(conv, "revoked");
  const { eligibility } = await refreshMediaState({ ...conv, mediaState: "revoked" });
  return c.json(mediaView(conv, "revoked", eligibility, meId, []));
};

// ── Admin: schedule events (no access to picks or matches) ─────────────

export const adminListEvents = async (c: Context) => {
  const events = await CrushEvent.find().sort({ opensAt: -1 }).limit(100).lean();
  const colleges = await College.find({ _id: { $in: events.map((e) => e.collegeId) } }).select("name").lean();
  const names = new Map(colleges.map((col) => [String(col._id), col.name]));
  return c.json({
    events: events.map((e) => ({ ...eventView(e)!, collegeId: String(e.collegeId), college: names.get(String(e.collegeId)) ?? null, status: e.status })),
  });
};

export const adminCreateEvent = async (c: Context) => {
  if (crushMode() === "daily") {
    return c.json(
      { error: "Crush runs in daily mode (CRUSH_MODE=daily), so admin events wouldn't be shown. Set CRUSH_MODE=event to schedule one." },
      409,
    );
  }
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON" }, 400);
  }
  const { collegeId, name } = body as { collegeId?: string; name?: string };
  if (!collegeId || !mongoose.Types.ObjectId.isValid(collegeId)) return c.json({ error: "collegeId required" }, 400);
  if (!(await College.exists({ _id: collegeId }))) return c.json({ error: "Unknown college" }, 404);
  const opensAt = new Date(String(body.opensAt));
  const locksAt = new Date(String(body.locksAt));
  const revealAt = new Date(String(body.revealAt ?? body.locksAt));
  const problem = validateEventWindow(opensAt, locksAt, revealAt);
  if (problem) return c.json({ error: problem }, 400);
  const overlapping = await CrushEvent.exists({ collegeId, status: { $ne: "revealed" }, dayKey: { $exists: false } });
  if (overlapping) return c.json({ error: "This college already has an event that hasn't been revealed." }, 409);
  const ev = await CrushEvent.create({
    collegeId,
    name: typeof name === "string" && name.trim() ? name.trim().slice(0, 80) : "Crush Match",
    opensAt,
    locksAt,
    revealAt,
  });
  return c.json({ event: eventView(ev.toObject()) }, 201);
};

/** Admin: reveal now if revealAt has passed (the scheduler would anyway). */
export const adminRevealEvent = async (c: Context) => {
  const id = c.req.param("id") ?? "";
  if (!mongoose.Types.ObjectId.isValid(id)) return c.json({ error: "Not found" }, 404);
  const result = await revealCrushEvent(id, safeIo());
  return c.json(result);
};
