import mongoose from "mongoose";
import type { Server, Socket } from "socket.io";
import redis from "../redis.ts";
import User from "../../models/User.ts";
import UserReport, { REPORT_REASONS, type ReportReason } from "../../models/UserReport.ts";
import OpenSession from "../../models/OpenSession.ts";
import { fetchIceServers } from "../../controllers/webrtcController.ts";
import { PLATFORM_EVENTS as E } from "../../constants/platformEvents.ts";
import { loadPlatformUser, userIsAdult } from "../../middleware/platformGuards.ts";
import { normalizeInterests } from "../../controllers/collegeController.ts";
import { addToGeneral, dequeue, enqueue, findAndClaimPartner, refreshWaiting, type WaitingEntry } from "./matchmaking.ts";
import {
  GENERAL_FALLBACK_MS,
  MAX_MESSAGE_LENGTH,
  MAX_SESSIONS_PER_HOUR,
  MAX_TAGS,
  openKeys,
  recentTtlSeconds,
  REPORT_COOLDOWN_THRESHOLD,
  SESSION_TTL_S,
  type OpenMode,
} from "./openKeys.ts";

/**
 * Open Chat over Socket.IO (CLAUDE.md §6.5, §8).
 *
 * Guards: every open:join re-checks 18+ from the database — the socket-side
 * twin of the REST requireAdult guard (§12.7). Every other open:* and rtc:*
 * event is accepted only from the exact socket that holds the session
 * (socketA/socketB in the session hash), never from a payload claim.
 *
 * Privacy: partners see a nickname + tags only. Text is relayed and never
 * stored or logged; SDP/ICE are relayed and never logged (§12.3).
 */

interface SessionHash {
  userA: string;
  userB: string;
  socketA: string;
  socketB: string;
  mode: OpenMode;
  tagsA: string;
  tagsB: string;
  startedAt: string;
  showA?: string;
  showB?: string;
  friendA?: string;
  friendB?: string;
}

type Side = "A" | "B";
const other = (s: Side): Side => (s === "A" ? "B" : "A");

export function openVideoEnabled(): boolean {
  return process.env.FEATURE_OPEN_VIDEO !== "false";
}

/** Fixed-window counter: the window starts at the first hit. */
async function bumpCounter(key: string, ttlSeconds: number): Promise<number> {
  const n = await redis.incr(key);
  if (n === 1) await redis.expire(key, ttlSeconds);
  return n;
}

const SESSION_ID_RE = /^[a-f0-9]{24}$/;

async function getSession(sessionId: unknown): Promise<SessionHash | null> {
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) return null;
  const h = (await redis.hgetall(openKeys.session(sessionId))) as unknown as SessionHash;
  return h && h.userA ? h : null;
}

/** Which side of the session this socket is, or null if it isn't in it. */
export function sideOf(s: Pick<SessionHash, "userA" | "userB" | "socketA" | "socketB">, userId: string, socketId: string): Side | null {
  if (s.userA === userId && s.socketA === socketId) return "A";
  if (s.userB === userId && s.socketB === socketId) return "B";
  return null;
}

async function isBlockedEitherWay(a: string, b: string): Promise<boolean> {
  if (!mongoose.Types.ObjectId.isValid(a) || !mongoose.Types.ObjectId.isValid(b)) return true;
  const hit = await User.exists({
    $or: [
      { _id: a, blockedUsers: new mongoose.Types.ObjectId(b) },
      { _id: b, blockedUsers: new mongoose.Types.ObjectId(a) },
    ],
  });
  return !!hit;
}

async function compatible(me: WaitingEntry, otherId: string): Promise<boolean> {
  if (recentTtlSeconds() > 0 && (await redis.sismember(openKeys.recent(me.userId), otherId))) return false;
  return !(await isBlockedEitherWay(me.userId, otherId));
}

/** Per-socket waiting state; timers live on the instance holding the socket. */
interface LocalWait {
  entry: WaitingEntry;
  fallbackTimer?: ReturnType<typeof setTimeout>;
  retryTimer?: ReturnType<typeof setInterval>;
  inGeneral: boolean;
  busy: boolean;
}
const localWaits = new Map<string, LocalWait>(); // socketId → wait

function clearLocalWait(socketId: string) {
  const w = localWaits.get(socketId);
  if (!w) return;
  if (w.fallbackTimer) clearTimeout(w.fallbackTimer);
  if (w.retryTimer) clearInterval(w.retryTimer);
  localWaits.delete(socketId);
}

async function nicknameOf(userId: string): Promise<string> {
  const u = (await User.findById(userId).select("nickname").lean()) as { nickname?: string } | null;
  return u?.nickname?.trim() || "Stranger";
}

function parseTags(json: string | undefined): string[] {
  try {
    const v = JSON.parse(json ?? "[]");
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

async function startSession(io: Server, a: WaitingEntry, b: WaitingEntry): Promise<void> {
  const sessionId = new mongoose.Types.ObjectId().toHexString();
  const room = openKeys.room(sessionId);
  const now = Date.now();
  const recentTtl = recentTtlSeconds();
  const tx = redis
    .multi()
    .hmset(openKeys.session(sessionId), {
      userA: a.userId,
      userB: b.userId,
      socketA: a.socketId,
      socketB: b.socketId,
      mode: a.mode,
      tagsA: JSON.stringify(a.tags),
      tagsB: JSON.stringify(b.tags),
      startedAt: String(now),
    })
    .expire(openKeys.session(sessionId), SESSION_TTL_S)
    .set(openKeys.userSession(a.userId), sessionId, "EX", SESSION_TTL_S)
    .set(openKeys.userSession(b.userId), sessionId, "EX", SESSION_TTL_S);
  if (recentTtl > 0) {
    tx.sadd(openKeys.recent(a.userId), b.userId)
      .expire(openKeys.recent(a.userId), recentTtl)
      .sadd(openKeys.recent(b.userId), a.userId)
      .expire(openKeys.recent(b.userId), recentTtl);
  }
  await tx.exec();
  await Promise.all([bumpCounter(openKeys.sessionCount(a.userId), 3600), bumpCounter(openKeys.sessionCount(b.userId), 3600)]);

  clearLocalWait(a.socketId);
  clearLocalWait(b.socketId);
  io.in(a.socketId).socketsJoin(room);
  io.in(b.socketId).socketsJoin(room);

  void OpenSession.create({
    _id: new mongoose.Types.ObjectId(sessionId),
    userA: a.userId,
    userB: b.userId,
    mode: a.mode,
    startedAt: new Date(now),
  }).catch((err) => console.error("[open] session record failed:", (err as Error).message));

  const [nickA, nickB, iceServers] = await Promise.all([
    nicknameOf(a.userId),
    nicknameOf(b.userId),
    a.mode === "video" ? fetchIceServers() : Promise.resolve([]),
  ]);
  // The user whose join found the match places the call.
  io.to(a.socketId).emit(E.OPEN_MATCHED, {
    sessionId,
    mode: a.mode,
    role: "caller",
    partner: { nickname: nickB, tags: b.tags },
    iceServers,
  });
  io.to(b.socketId).emit(E.OPEN_MATCHED, {
    sessionId,
    mode: b.mode,
    role: "callee",
    partner: { nickname: nickA, tags: a.tags },
    iceServers,
  });
}

/**
 * End a session. `actorSide` (if any) is told nothing — they asked for it;
 * the partner gets open:ended with a neutral reason (never "reported").
 */
async function endSession(
  io: Server,
  sessionId: string,
  s: SessionHash,
  actorSide: Side | null,
  reason: string,
  extra: { reported?: boolean } = {},
): Promise<void> {
  const deleted = await redis.del(openKeys.session(sessionId));
  if (!deleted) return; // already ended elsewhere
  for (const uid of [s.userA, s.userB]) {
    const key = openKeys.userSession(uid);
    if ((await redis.get(key)) === sessionId) await redis.del(key);
  }
  const room = openKeys.room(sessionId);
  for (const side of ["A", "B"] as Side[]) {
    const socketId = side === "A" ? s.socketA : s.socketB;
    if (side !== actorSide) io.to(socketId).emit(E.OPEN_ENDED, { sessionId, reason });
  }
  io.in(room).socketsLeave(room);
  const actorId = actorSide === "A" ? s.userA : actorSide === "B" ? s.userB : undefined;
  void OpenSession.updateOne(
    { _id: sessionId },
    {
      $set: {
        endedAt: new Date(),
        endReason: reason,
        ...(actorId ? { endedBy: actorId } : {}),
        ...(extra.reported ? { reported: true } : {}),
      },
    },
  ).catch(() => undefined);
}

async function tryMatch(io: Server, socketId: string): Promise<void> {
  const w = localWaits.get(socketId);
  if (!w || w.busy) return;
  w.busy = true;
  try {
    if (!(await refreshWaiting(redis, w.entry.userId))) {
      clearLocalWait(socketId);
      return;
    }
    const pair = await findAndClaimPartner(redis, w.entry, w.inGeneral, { compatible });
    if (pair) await startSession(io, pair[0], pair[1]);
  } catch (err) {
    console.error("[open] matching failed:", (err as Error).message);
  } finally {
    const still = localWaits.get(socketId);
    if (still) still.busy = false;
  }
}

/** Register Open Chat handlers on a connected socket. */
export function registerOpenChatHandlers(io: Server, socket: Socket, userId: string): void {
  const ack = (fn: unknown, payload: Record<string, unknown>) => {
    if (typeof fn === "function") (fn as (p: unknown) => void)(payload);
  };
  const fail = (fn: unknown, code: string, message: string) => {
    socket.emit(E.OPEN_ERROR, { code, message });
    ack(fn, { ok: false, code, message });
  };

  /** This socket's live session, verified against the session hash. */
  async function mySession(sessionId: unknown): Promise<{ id: string; s: SessionHash; side: Side } | null> {
    const s = await getSession(sessionId);
    if (!s) return null;
    const side = sideOf(s, userId, socket.id);
    return side ? { id: sessionId as string, s, side } : null;
  }

  async function leaveEverything(reason: string): Promise<void> {
    const w = localWaits.get(socket.id);
    if (w) {
      clearLocalWait(socket.id);
      await dequeue(redis, userId, w.entry.mode, w.entry.tags, socket.id).catch(() => undefined);
    }
    const current = await redis.get(openKeys.userSession(userId));
    if (current) {
      const mine = await mySession(current);
      if (mine) await endSession(io, mine.id, mine.s, mine.side, reason);
    }
  }

  async function join(mode: OpenMode, tags: string[]): Promise<void> {
    const entry: WaitingEntry = { userId, mode, tags, socketId: socket.id, joinedAt: Date.now() };
    await enqueue(redis, entry, tags.length === 0);
    for (const [oldId, oldWait] of localWaits) {
      if (oldId === socket.id || oldWait.entry.userId !== userId) continue;
      clearLocalWait(oldId);
      io.to(oldId).emit(E.OPEN_ERROR, { code: "MOVED", message: "Open Chat is searching on your other device." });
    }
    const wait: LocalWait = { entry, inGeneral: tags.length === 0, busy: false };
    localWaits.set(socket.id, wait);
    if (!wait.inGeneral) {
      wait.fallbackTimer = setTimeout(() => {
        const w = localWaits.get(socket.id);
        if (!w) return;
        w.inGeneral = true;
        void addToGeneral(redis, userId, mode).then(() => tryMatch(io, socket.id));
      }, GENERAL_FALLBACK_MS);
    }
    // Retry while waiting: someone compatible may have joined a queue this
    // user scanned before they arrived. Also keeps the waiting TTL fresh.
    wait.retryTimer = setInterval(() => void tryMatch(io, socket.id), 3_000);
    socket.emit(E.OPEN_WAITING, { mode, tags });
    await tryMatch(io, socket.id);
  }

  socket.on(E.OPEN_JOIN, async (data: { mode?: unknown; tags?: unknown } | undefined, cb?: unknown) => {
    try {
      const mode = data?.mode === "video" ? "video" : data?.mode === "text" ? "text" : null;
      if (!mode) return fail(cb, "BAD_REQUEST", "Choose text or video.");
      if (mode === "video" && !openVideoEnabled()) return fail(cb, "VIDEO_DISABLED", "Video chat is turned off right now.");
      const tags = (normalizeInterests(Array.isArray(data?.tags) ? data!.tags : []) ?? []).slice(0, MAX_TAGS);

      const u = await loadPlatformUser(userId);
      if (!u || (u.accountStatus ?? "active") !== "active") return fail(cb, "UNAUTHORIZED", "Sign in again.");
      if (!u.dob) return fail(cb, "DOB_REQUIRED", "Add your date of birth to use Open Chat.");
      if (!userIsAdult(u)) return fail(cb, "UNDER_18", "Open Chat is only for people 18 and over.");

      const [sessions, reported] = await Promise.all([
        redis.get(openKeys.sessionCount(userId)),
        redis.get(openKeys.reportedCount(userId)),
      ]);
      if (Number(sessions ?? 0) >= MAX_SESSIONS_PER_HOUR) {
        return fail(cb, "RATE_LIMITED", "You've started a lot of chats. Take a short break and try again.");
      }
      if (Number(reported ?? 0) >= REPORT_COOLDOWN_THRESHOLD) {
        return fail(cb, "COOLDOWN", "Open Chat is paused on your account for a while after recent reports.");
      }

      await leaveEverything("partner_left");
      await join(mode, tags);
      ack(cb, { ok: true });
    } catch (err) {
      console.error("[open] join failed:", (err as Error).message);
      fail(cb, "ERROR", "Couldn't join. Try again.");
    }
  });

  socket.on(E.OPEN_LEAVE, async (_data: unknown, cb?: unknown) => {
    await leaveEverything("partner_left").catch(() => undefined);
    ack(cb, { ok: true });
  });

  socket.on(E.OPEN_NEXT, async (data: { sessionId?: unknown } | undefined, cb?: unknown) => {
    try {
      const mine = await mySession(data?.sessionId);
      if (!mine) return ack(cb, { ok: false, code: "NO_SESSION" });
      await endSession(io, mine.id, mine.s, mine.side, "partner_left");
      // "Next" requeues with the same mode and interests.
      const tags = parseTags(mine.side === "A" ? mine.s.tagsA : mine.s.tagsB);
      const sessions = Number((await redis.get(openKeys.sessionCount(userId))) ?? 0);
      if (sessions >= MAX_SESSIONS_PER_HOUR) {
        return fail(cb, "RATE_LIMITED", "You've started a lot of chats. Take a short break and try again.");
      }
      await join(mine.s.mode, tags);
      ack(cb, { ok: true });
    } catch (err) {
      console.error("[open] next failed:", (err as Error).message);
      ack(cb, { ok: false, code: "ERROR" });
    }
  });

  socket.on(E.OPEN_SHOW, async (data: { sessionId?: unknown } | undefined) => {
    const mine = await mySession(data?.sessionId);
    if (!mine) return;
    await redis.hset(openKeys.session(mine.id), `show${mine.side}`, "1");
    const s = await getSession(mine.id);
    if (!s) return;
    const partnerSocket = mine.side === "A" ? s.socketB : s.socketA;
    io.to(partnerSocket).emit(E.OPEN_SHOWN, { sessionId: mine.id });
    if (s.showA === "1" && s.showB === "1") {
      io.to(openKeys.room(mine.id)).emit(E.OPEN_UNBLUR, { sessionId: mine.id });
    }
  });

  socket.on(E.OPEN_FRIEND, async (data: { sessionId?: unknown } | undefined) => {
    const mine = await mySession(data?.sessionId);
    if (!mine) return;
    await redis.hset(openKeys.session(mine.id), `friend${mine.side}`, "1");
    const s = await getSession(mine.id);
    if (!s) return;
    const partnerSocket = mine.side === "A" ? s.socketB : s.socketA;
    if (!(s.friendA === "1" && s.friendB === "1")) {
      io.to(partnerSocket).emit(E.OPEN_FRIEND_PENDING, { sessionId: mine.id });
      return;
    }
    // Both tapped: a normal friendship. Guard against double-processing.
    const first = await redis.hsetnx(openKeys.session(mine.id), "friended", "1");
    if (!first) return;
    if (await isBlockedEitherWay(s.userA, s.userB)) return;
    await Promise.all([
      User.updateOne({ _id: s.userA }, { $addToSet: { friends: new mongoose.Types.ObjectId(s.userB) } }),
      User.updateOne({ _id: s.userB }, { $addToSet: { friends: new mongoose.Types.ObjectId(s.userA) } }),
    ]);
    void OpenSession.updateOne({ _id: mine.id }, { $set: { friended: true } }).catch(() => undefined);
    const profiles = await User.find({ _id: { $in: [s.userA, s.userB] } }).select("name username profilePic").lean();
    const byId = new Map(profiles.map((p) => [String(p._id), p]));
    const view = (id: string) => {
      const p = byId.get(id) as { name?: string; username?: string; profilePic?: string } | undefined;
      return { id, name: p?.name ?? "", username: p?.username ?? null, profilePic: p?.profilePic ?? null };
    };
    io.to(s.socketA).emit(E.OPEN_FRIENDED, { sessionId: mine.id, friend: view(s.userB) });
    io.to(s.socketB).emit(E.OPEN_FRIENDED, { sessionId: mine.id, friend: view(s.userA) });
    // Existing friends-list listeners refresh on this event.
    io.to(s.userA).emit("friend_request_accepted", { newFriend: view(s.userB), source: "open" });
    io.to(s.userB).emit("friend_request_accepted", { newFriend: view(s.userA), source: "open" });
  });

  socket.on(E.OPEN_MESSAGE, async (data: { sessionId?: unknown; text?: unknown } | undefined) => {
    if (typeof data?.text !== "string") return;
    const text = data.text.trim().slice(0, MAX_MESSAGE_LENGTH);
    if (!text) return;
    const mine = await mySession(data.sessionId);
    if (!mine) return;
    const partnerSocket = mine.side === "A" ? mine.s.socketB : mine.s.socketA;
    // Relayed only — never stored, never logged.
    io.to(partnerSocket).emit(E.OPEN_MESSAGE, { sessionId: mine.id, text, at: Date.now() });
  });

  socket.on(E.OPEN_TYPING, async (data: { sessionId?: unknown } | undefined) => {
    const mine = await mySession(data?.sessionId);
    if (!mine) return;
    io.to(mine.side === "A" ? mine.s.socketB : mine.s.socketA).emit(E.OPEN_TYPING, { sessionId: mine.id });
  });

  // Report = instant skip + block + moderation ticket (CLAUDE.md §6.5).
  socket.on(
    E.OPEN_REPORT,
    async (data: { sessionId?: unknown; reason?: unknown; details?: unknown } | undefined, cb?: unknown) => {
      try {
        const mine = await mySession(data?.sessionId);
        if (!mine) return ack(cb, { ok: false, code: "NO_SESSION" });
        const partnerId = mine.side === "A" ? mine.s.userB : mine.s.userA;
        const reason: ReportReason = REPORT_REASONS.includes(data?.reason as ReportReason)
          ? (data!.reason as ReportReason)
          : "inappropriate_content";
        await endSession(io, mine.id, mine.s, mine.side, "partner_left", { reported: true });
        const report = await UserReport.create({
          reporter: userId,
          reportedUser: partnerId,
          reason,
          details: typeof data?.details === "string" ? data.details.trim().slice(0, 500) || undefined : undefined,
          contentType: "open_session",
          contentId: new mongoose.Types.ObjectId(mine.id),
        });
        await User.updateOne({ _id: userId }, { $addToSet: { blockedUsers: new mongoose.Types.ObjectId(partnerId) } });
        // Distinct reporters only count once each toward the cooldown.
        const fresh = await redis.set(`open:reportedby:${partnerId}:${userId}`, "1", "EX", 24 * 3600, "NX");
        if (fresh === "OK") {
          await bumpCounter(openKeys.reportedCount(partnerId), 24 * 3600);
        }
        socket.emit(E.REPORT_ACK, { reportId: String(report._id) });
        ack(cb, { ok: true, reportId: String(report._id) });
      } catch (err) {
        console.error("[open] report failed:", (err as Error).message);
        ack(cb, { ok: false, code: "ERROR" });
      }
    },
  );

  // WebRTC signaling: relayed to the partner's socket only. Never logged.
  for (const ev of [E.RTC_OFFER, E.RTC_ANSWER, E.RTC_ICE] as const) {
    socket.on(ev, async (data: { sessionId?: unknown; sdp?: unknown; candidate?: unknown } | undefined) => {
      const mine = await mySession(data?.sessionId);
      if (!mine || mine.s.mode !== "video") return;
      const payload =
        ev === E.RTC_ICE
          ? { sessionId: mine.id, candidate: data?.candidate ?? null }
          : { sessionId: mine.id, sdp: data?.sdp ?? null };
      io.to(mine.side === "A" ? mine.s.socketB : mine.s.socketA).emit(ev, payload);
    });
  }

  socket.on("disconnect", () => {
    void leaveEverything("partner_left").catch(() => undefined);
  });
}

/** Test hooks. */
export const __test = { localWaits, getSession, endSession, startSession, other };
