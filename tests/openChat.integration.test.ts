import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";

// TURN credentials come from a stub, never from Cloudflare.
const ICE = [{ urls: "stun:stun.test:3478" }];
vi.mock("../src/controllers/webrtcController.ts", () => ({ fetchIceServers: async () => ICE }));

import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import redis from "../src/lib/redis.ts";
import User from "../src/models/User.ts";
import UserReport from "../src/models/UserReport.ts";
import OpenSession from "../src/models/OpenSession.ts";
import { registerOpenChatHandlers } from "../src/lib/openChat/openChatSocket.ts";
import { ANY_TAG, openKeys, MAX_SESSIONS_PER_HOUR, REPORT_COOLDOWN_THRESHOLD } from "../src/lib/openChat/openKeys.ts";
import { PLATFORM_EVENTS as E } from "../src/constants/platformEvents.ts";
import { connectLiveTestDb, type LiveTestDb } from "./helpers/liveTestDb.ts";

/**
 * Open Chat socket handlers (CLAUDE.md §6.5, §8, §12.7) against the local
 * Redis and a throwaway local MongoDB database. A fake socket/io pair
 * records who receives which event, so the tests check routing (partner
 * only, never an outsider) without a network. Every Redis key written is
 * deleted by exact name afterwards; tags are unique per run, so these users
 * never meet anyone in a real local queue.
 */

const run = randomUUID().slice(0, 6);
let db: LiveTestDb;
let redisUp = true;
let seq = 0;
const userIds: string[] = [];
const sessionIds = new Set<string>();
const tags: string[] = [];

// ── fake transport ──────────────────────────────────────────────────────

interface Sent {
  to: string;
  event: string;
  payload: any;
}
const sent: Sent[] = [];
const fakeIo = {
  to: (target: string) => ({
    emit: (event: string, payload: any) => {
      if (event === E.OPEN_MATCHED) sessionIds.add(payload.sessionId);
      sent.push({ to: target, event, payload });
    },
  }),
  in: () => ({ socketsJoin: () => undefined, socketsLeave: () => undefined }),
};

class FakeSocket {
  handlers = new Map<string, (...args: any[]) => any>();
  constructor(public id: string) {}
  on(event: string, fn: (...args: any[]) => any) {
    this.handlers.set(event, fn);
  }
  emit(event: string, payload: any) {
    sent.push({ to: this.id, event, payload });
  }
  /** Fire a client event and wait for the handler (and its ack). */
  async fire(event: string, data?: unknown): Promise<any> {
    let ackValue: unknown;
    await this.handlers.get(event)!(data, (v: unknown) => (ackValue = v));
    return ackValue;
  }
}

const sockets: Array<FakeSocket & { userId?: string }> = [];

interface Client {
  userId: string;
  socket: FakeSocket;
  join: (tagList?: string[], mode?: "text" | "video") => Promise<any>;
  received: (event: string) => Sent[];
}

async function makeClient(opts: { dob?: Date | null; nickname?: string; status?: string } = {}): Promise<Client> {
  const n = ++seq;
  const u = await User.create({
    name: `Real Name ${n}`,
    email: `open${n}-${run}@personal.test`,
    provider: "google",
    dob: opts.dob === undefined ? new Date("1999-05-05") : opts.dob ?? undefined,
    ageVerified18: true,
    nickname: opts.nickname ?? `nick${n}`,
    ...(opts.status ? { accountStatus: opts.status } : {}),
  });
  const userId = String(u._id);
  userIds.push(userId);
  const socket = Object.assign(new FakeSocket(`sock-${run}-${n}`), { userId });
  sockets.push(socket);
  registerOpenChatHandlers(fakeIo as any, socket as any, userId);
  return {
    userId,
    socket,
    join: (tagList = [tags[0]], mode = "text") => socket.fire(E.OPEN_JOIN, { mode, tags: tagList }),
    received: (event) => sent.filter((s) => s.to === socket.id && s.event === event),
  };
}

/** Two adults on a fresh tag, matched. */
async function matchedPair(mode: "text" | "video" = "text") {
  const tag = `t${run}-${tags.length}`;
  tags.push(tag);
  const a = await makeClient();
  const b = await makeClient();
  expect(await a.join([tag], mode)).toEqual({ ok: true });
  expect(await b.join([tag], mode)).toEqual({ ok: true });
  const [mb] = b.received(E.OPEN_MATCHED);
  const [ma] = a.received(E.OPEN_MATCHED);
  expect(mb).toBeDefined();
  return { a, b, sessionId: mb.payload.sessionId as string, ma, mb };
}

const live = (name: string, fn: () => Promise<void>) =>
  it(name, async (ctx) => {
    if (!db?.connected || !redisUp) return ctx.skip();
    await fn();
  });

beforeAll(async () => {
  tags.push(`t${run}-base`);
  try {
    await redis.ping();
  } catch {
    redisUp = false;
  }
  db = await connectLiveTestDb("open");
  if (db.connected) await Promise.all([User.init(), UserReport.init(), OpenSession.init()]);
}, 30_000);

afterEach(async () => {
  // Disconnect every socket: clears its timers, queue entries and session.
  // The handler cleans up in the background, so wait until it has.
  const gone = sockets.splice(0);
  for (const s of gone) s.handlers.get("disconnect")?.();
  const keys = gone.flatMap((s) => (s.userId ? [openKeys.waiting(s.userId), openKeys.userSession(s.userId)] : []));
  if (keys.length && redisUp) await vi.waitFor(async () => expect(await redis.exists(...keys)).toBe(0));
  sent.length = 0;
  delete process.env.FEATURE_OPEN_VIDEO;
  delete process.env.OPEN_RECENT_TTL_S;
});

afterAll(async () => {
  if (redisUp) {
    const keys: string[] = [];
    for (const u of userIds) {
      keys.push(openKeys.waiting(u), openKeys.userSession(u), openKeys.recent(u), openKeys.sessionCount(u), openKeys.reportedCount(u));
      for (const v of userIds) keys.push(`open:reportedby:${u}:${v}`);
    }
    for (const id of sessionIds) keys.push(openKeys.session(id));
    for (const t of tags) keys.push(openKeys.queue("text", t), openKeys.queue("video", t));
    for (let i = 0; i < keys.length; i += 500) await redis.del(...keys.slice(i, i + 500));
    for (const u of userIds) {
      await redis.lrem(openKeys.queue("text", ANY_TAG), 0, u);
      await redis.lrem(openKeys.queue("video", ANY_TAG), 0, u);
    }
  }
  await db?.drop();
});

// ── join guards ─────────────────────────────────────────────────────────

describe("open:join guards (socket side of 18+)", () => {
  live("refuses a user with no date of birth, and anyone under 18 even with the flag set", async () => {
    const noDob = await makeClient({ dob: null });
    expect((await noDob.join()).code).toBe("DOB_REQUIRED");
    const minor = await makeClient({ dob: new Date(Date.now() - 16 * 365.25 * 24 * 3_600_000) });
    expect((await minor.join()).code).toBe("UNDER_18");
    expect(minor.received(E.OPEN_ERROR)[0].payload.code).toBe("UNDER_18");
    // Neither was queued.
    expect(await redis.exists(openKeys.waiting(noDob.userId), openKeys.waiting(minor.userId))).toBe(0);
  });

  live("refuses a deactivated account and a bad mode", async () => {
    const gone = await makeClient({ status: "deactivated" });
    expect((await gone.join()).code).toBe("UNAUTHORIZED");
    const c = await makeClient();
    expect((await c.socket.fire(E.OPEN_JOIN, { mode: "audio", tags: [] })).code).toBe("BAD_REQUEST");
  });

  live("video can be switched off with FEATURE_OPEN_VIDEO=false; text still works", async () => {
    process.env.FEATURE_OPEN_VIDEO = "false";
    const c = await makeClient();
    expect((await c.join([tags[0]], "video")).code).toBe("VIDEO_DISABLED");
    expect(await c.join([tags[0]], "text")).toEqual({ ok: true });
  });

  live("rate-limits at 60 sessions an hour and pauses users after repeated reports", async () => {
    const busy = await makeClient();
    await redis.set(openKeys.sessionCount(busy.userId), String(MAX_SESSIONS_PER_HOUR), "EX", 60);
    expect((await busy.join()).code).toBe("RATE_LIMITED");
    const reported = await makeClient();
    await redis.set(openKeys.reportedCount(reported.userId), String(REPORT_COOLDOWN_THRESHOLD), "EX", 60);
    expect((await reported.join()).code).toBe("COOLDOWN");
  });
});

// ── matching and privacy ────────────────────────────────────────────────

describe("open chat sessions", () => {
  live("matches two adults on a shared tag; partners see nickname + tags only", async () => {
    const { a, b, ma, mb, sessionId } = await matchedPair();
    expect(ma.payload).toMatchObject({ sessionId, role: "callee", mode: "text", partner: { nickname: `nick${seq}`, tags: [expect.any(String)] } });
    expect(mb.payload).toMatchObject({ sessionId, role: "caller", partner: { nickname: `nick${seq - 1}` } });
    // No real name, id or college in what the partner gets.
    for (const m of [ma, mb]) {
      const raw = JSON.stringify(m.payload);
      expect(raw).not.toContain("Real Name");
      expect(raw).not.toContain(a.userId);
      expect(raw).not.toContain(b.userId);
    }
    // Waiting entries are gone; the session hash exists in Redis.
    expect(await redis.exists(openKeys.waiting(a.userId), openKeys.waiting(b.userId))).toBe(0);
    expect(await redis.hget(openKeys.session(sessionId), "userA")).toBe(b.userId);
    // A metadata-only session record (no message content field at all).
    await new Promise((r) => setTimeout(r, 50));
    const rec = await OpenSession.findById(sessionId).lean<any>();
    expect(rec.mode).toBe("text");
    expect(Object.keys(rec)).not.toContain("messages");
  });

  live("doesn't match users who chose different modes or different tags", async () => {
    const t1 = `t${run}-m1`;
    const t2 = `t${run}-m2`;
    tags.push(t1, t2);
    const a = await makeClient();
    const b = await makeClient();
    const c = await makeClient();
    await a.join([t1], "text");
    await b.join([t1], "video");
    await c.join([t2], "text");
    expect(sent.filter((s) => s.event === E.OPEN_MATCHED)).toHaveLength(0);
  });

  live("video matches carry ICE servers; text matches don't", async () => {
    const v = await matchedPair("video");
    expect(v.ma.payload.iceServers).toEqual(ICE);
    expect(v.mb.payload.iceServers).toEqual(ICE);
    const t = await matchedPair("text");
    expect(t.ma.payload.iceServers).toEqual([]);
  });

  live("relays messages to the partner only, trims and caps them, and ignores outsiders", async () => {
    const { a, b, sessionId } = await matchedPair();
    const outsider = await makeClient();
    await a.socket.fire(E.OPEN_MESSAGE, { sessionId, text: "  hello there  " });
    await a.socket.fire(E.OPEN_MESSAGE, { sessionId, text: "x".repeat(5000) });
    await a.socket.fire(E.OPEN_MESSAGE, { sessionId, text: "   " });
    await outsider.socket.fire(E.OPEN_MESSAGE, { sessionId, text: "spoofed" });
    await outsider.socket.fire(E.OPEN_MESSAGE, { sessionId: "not-a-session", text: "bad id" });

    const got = b.received(E.OPEN_MESSAGE).map((m) => m.payload.text);
    expect(got).toEqual(["hello there", "x".repeat(1000)]);
    expect(a.received(E.OPEN_MESSAGE)).toHaveLength(0);
    expect(outsider.received(E.OPEN_MESSAGE)).toHaveLength(0);
  });

  live("the same user on another socket can't act in the session (exact socket only)", async () => {
    const { a, b, sessionId } = await matchedPair();
    const sameUserOtherTab = new FakeSocket(`sock-${run}-tab2`);
    sockets.push(sameUserOtherTab);
    registerOpenChatHandlers(fakeIo as any, sameUserOtherTab as any, a.userId);
    await sameUserOtherTab.fire(E.OPEN_MESSAGE, { sessionId, text: "from other tab" });
    await sameUserOtherTab.fire(E.OPEN_SHOW, { sessionId });
    expect(b.received(E.OPEN_MESSAGE)).toHaveLength(0);
    expect(b.received(E.OPEN_SHOWN)).toHaveLength(0);
  });

  live("video unblurs only after both tap Show", async () => {
    const { a, b, sessionId } = await matchedPair("video");
    await a.socket.fire(E.OPEN_SHOW, { sessionId });
    expect(b.received(E.OPEN_SHOWN)).toHaveLength(1);
    expect(sent.filter((s) => s.event === E.OPEN_UNBLUR)).toHaveLength(0);
    await a.socket.fire(E.OPEN_SHOW, { sessionId }); // tapping twice alone isn't consent
    expect(sent.filter((s) => s.event === E.OPEN_UNBLUR)).toHaveLength(0);
    await b.socket.fire(E.OPEN_SHOW, { sessionId });
    const unblur = sent.filter((s) => s.event === E.OPEN_UNBLUR);
    expect(unblur).toEqual([{ to: openKeys.room(sessionId), event: E.OPEN_UNBLUR, payload: { sessionId } }]);
  });

  live("WebRTC signaling is relayed to the partner in video sessions only", async () => {
    const v = await matchedPair("video");
    await v.b.socket.fire(E.RTC_OFFER, { sessionId: v.sessionId, sdp: "offer-sdp" });
    await v.a.socket.fire(E.RTC_ANSWER, { sessionId: v.sessionId, sdp: "answer-sdp" });
    await v.a.socket.fire(E.RTC_ICE, { sessionId: v.sessionId, candidate: { c: 1 } });
    expect(v.a.received(E.RTC_OFFER)[0].payload).toEqual({ sessionId: v.sessionId, sdp: "offer-sdp" });
    expect(v.b.received(E.RTC_ANSWER)[0].payload).toEqual({ sessionId: v.sessionId, sdp: "answer-sdp" });
    expect(v.b.received(E.RTC_ICE)[0].payload).toEqual({ sessionId: v.sessionId, candidate: { c: 1 } });

    const outsider = await makeClient();
    await outsider.socket.fire(E.RTC_OFFER, { sessionId: v.sessionId, sdp: "evil" });
    expect(v.a.received(E.RTC_OFFER)).toHaveLength(1);
    expect(v.b.received(E.RTC_OFFER)).toHaveLength(0);

    const t = await matchedPair("text");
    await t.a.socket.fire(E.RTC_OFFER, { sessionId: t.sessionId, sdp: "x" });
    expect(t.b.received(E.RTC_OFFER)).toHaveLength(0);
  });

  live("Add friend needs both taps, then makes a normal two-way friendship", async () => {
    const { a, b, sessionId } = await matchedPair();
    await a.socket.fire(E.OPEN_FRIEND, { sessionId });
    expect(b.received(E.OPEN_FRIEND_PENDING)).toHaveLength(1);
    let ua = await User.findById(a.userId).select("friends").lean<any>();
    expect(ua.friends ?? []).toHaveLength(0);

    await b.socket.fire(E.OPEN_FRIEND, { sessionId });
    ua = await User.findById(a.userId).select("friends").lean<any>();
    const ub = await User.findById(b.userId).select("friends").lean<any>();
    expect(ua.friends.map(String)).toEqual([b.userId]);
    expect(ub.friends.map(String)).toEqual([a.userId]);
    expect(a.received(E.OPEN_FRIENDED)[0].payload.friend.id).toBe(b.userId);
    expect(b.received(E.OPEN_FRIENDED)[0].payload.friend.id).toBe(a.userId);

    // A repeat tap doesn't process the friendship twice.
    await a.socket.fire(E.OPEN_FRIEND, { sessionId });
    expect(a.received(E.OPEN_FRIENDED)).toHaveLength(1);
  });

  live("resume keeps queue position, restores lost waits and replays a missed match only to its owner", async () => {
    const a = await makeClient(), b = await makeClient();
    const resume = () => a.socket.fire(E.OPEN_JOIN, { mode: "text", tags: [tags[0]], resume: true });
    await a.join();
    expect(await resume()).toEqual({ ok: true });
    expect(a.received(E.OPEN_WAITING)).toHaveLength(1);
    await redis.del(openKeys.waiting(a.userId));
    expect(await resume()).toEqual({ ok: true });
    expect(a.received(E.OPEN_WAITING)).toHaveLength(2);
    await b.join();
    const original = a.received(E.OPEN_MATCHED)[0];
    expect(original).toBeDefined();
    expect(await resume()).toEqual({ ok: true });
    expect(a.received(E.OPEN_MATCHED)).toEqual([original, original]);
    expect(b.received(E.OPEN_MATCHED)).toHaveLength(1);
    expect(await redis.get(openKeys.sessionCount(a.userId))).toBe("1");
    const other = new FakeSocket("other-device");
    registerOpenChatHandlers(fakeIo as any, other as any, a.userId);
    expect((await other.fire(E.OPEN_JOIN, { mode: "text", resume: true })).code).toBe("MOVED");
    expect(await redis.get(openKeys.userSession(a.userId))).toBe(original.payload.sessionId);
  });

  live("a leave during async join guards cannot resurrect the search", async () => {
    const a = await makeClient();
    const pending = a.join();
    await a.socket.fire(E.OPEN_LEAVE, {});
    await pending;
    expect(await redis.exists(openKeys.waiting(a.userId))).toBe(0);
    expect(a.received(E.OPEN_WAITING)).toHaveLength(0);
  });

  live("closing an older pairing preserves a newer partner session", async () => {
    const { a, b, sessionId } = await matchedPair();
    const key = openKeys.userSession(a.userId);
    await redis.set(key, "new-session", "EX", 60);
    try {
      await b.socket.fire(E.OPEN_LEAVE, {});
      expect(await redis.get(key)).toBe("new-session");
      expect(await redis.exists(openKeys.userSession(b.userId))).toBe(0);
      expect(await redis.exists(openKeys.session(sessionId))).toBe(0);
    } finally {
      // The synthetic newer session has no socket to run its own disconnect.
      await redis.del(key);
    }
  });

  live("pair creation increments both quotas without extending an existing window", async () => {
    const a = await makeClient(), b = await makeClient();
    const existing = openKeys.sessionCount(a.userId);
    const fresh = openKeys.sessionCount(b.userId);
    await redis.set(existing, "2", "EX", 90);
    await a.join();
    await b.join();
    expect(await redis.mget(existing, fresh)).toEqual(["3", "1"]);
    expect(await redis.ttl(existing)).toBeGreaterThan(0);
    expect(await redis.ttl(existing)).toBeLessThanOrEqual(90);
    expect(await redis.ttl(fresh)).toBeGreaterThan(3500);
  });

  live("Next ends the session for the partner and requeues the user", async () => {
    const { a, b, sessionId } = await matchedPair();
    expect(await b.socket.fire(E.OPEN_NEXT, { sessionId })).toEqual({ ok: true });
    expect(a.received(E.OPEN_ENDED)[0].payload).toEqual({ sessionId, reason: "partner_left" });
    expect(b.received(E.OPEN_ENDED)).toHaveLength(0);
    expect(await redis.exists(openKeys.session(sessionId))).toBe(0);
    expect(await redis.exists(openKeys.waiting(b.userId))).toBe(1);
    // The ended session is dead: messages to it go nowhere.
    await a.socket.fire(E.OPEN_MESSAGE, { sessionId, text: "still there?" });
    expect(b.received(E.OPEN_MESSAGE)).toHaveLength(0);
  });

  live("the same pair isn't rematched during the cooldown, but is when it's off", async () => {
    const { a, b, sessionId } = await matchedPair();
    const tag = tags[tags.length - 1];
    await b.socket.fire(E.OPEN_NEXT, { sessionId });
    await a.join([tag]);
    expect(sent.filter((s) => s.event === E.OPEN_MATCHED)).toHaveLength(2); // only the first match

    process.env.OPEN_RECENT_TTL_S = "0";
    await a.socket.fire(E.OPEN_LEAVE, {});
    await a.join([tag]);
    expect(sent.filter((s) => s.event === E.OPEN_MATCHED)).toHaveLength(4);
  });

  live("disconnecting ends the session for the partner", async () => {
    const { a, b, sessionId } = await matchedPair();
    a.socket.handlers.get("disconnect")!(); // the real handler doesn't wait for its cleanup
    await vi.waitFor(() => expect(b.received(E.OPEN_ENDED)).toHaveLength(1));
    expect(b.received(E.OPEN_ENDED)[0].payload).toEqual({ sessionId, reason: "partner_left" });
    expect(await redis.exists(openKeys.session(sessionId))).toBe(0);
  });

  live("Report = instant skip + block + ticket; the partner only sees a neutral end", async () => {
    const { a, b, sessionId } = await matchedPair();
    const ack = await a.socket.fire(E.OPEN_REPORT, { sessionId, reason: "harassment", details: " rude " });
    expect(ack.ok).toBe(true);

    expect(b.received(E.OPEN_ENDED)[0].payload).toEqual({ sessionId, reason: "partner_left" });
    expect(a.received(E.REPORT_ACK)[0].payload).toEqual({ reportId: ack.reportId });

    const report = await UserReport.findById(ack.reportId).lean<any>();
    expect(String(report.reporter)).toBe(a.userId);
    expect(String(report.reportedUser)).toBe(b.userId);
    expect(report).toMatchObject({ reason: "harassment", details: "rude", contentType: "open_session" });
    expect(String(report.contentId)).toBe(sessionId);

    const ua = await User.findById(a.userId).select("blockedUsers").lean<any>();
    expect(ua.blockedUsers.map(String)).toContain(b.userId);
    expect(await redis.get(openKeys.reportedCount(b.userId))).toBe("1");

    await new Promise((r) => setTimeout(r, 50));
    const rec = await OpenSession.findById(sessionId).lean<any>();
    expect(rec.reported).toBe(true);
  });

  live("blocked users are never matched", async () => {
    const tag = `t${run}-blk`;
    tags.push(tag);
    const a = await makeClient();
    const b = await makeClient();
    await User.updateOne({ _id: b.userId }, { $addToSet: { blockedUsers: new mongoose.Types.ObjectId(a.userId) } });
    await a.join([tag]);
    await b.join([tag]);
    expect(sent.filter((s) => s.event === E.OPEN_MATCHED)).toHaveLength(0);
  });

  live("a waiting user who blocked the newcomer is skipped", async () => {
    const tag = `t${run}-reverse`;
    tags.push(tag);
    const a = await makeClient();
    const b = await makeClient();
    await User.updateOne({ _id: a.userId }, { $addToSet: { blockedUsers: new mongoose.Types.ObjectId(b.userId) } });
    await a.join([tag]);
    await b.join([tag]);
    expect(sent.filter(s => s.event === E.OPEN_MATCHED)).toHaveLength(0);
  });

  live("three reports from different people put the reported user on cooldown", async () => {
    const target = await makeClient();
    const reporters = [await makeClient(), await makeClient(), await makeClient()];
    for (const r of reporters) {
      const tag = `t${run}-rep-${r.userId.slice(-4)}`;
      tags.push(tag);
      await target.join([tag]);
      await r.join([tag]);
      const [m] = r.received(E.OPEN_MATCHED);
      expect((await r.socket.fire(E.OPEN_REPORT, { sessionId: m.payload.sessionId })).ok).toBe(true);
    }
    expect((await target.join([tags[0]])).code).toBe("COOLDOWN");
  });
});
