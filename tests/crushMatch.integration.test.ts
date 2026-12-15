import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";

// Socket and notification side effects are captured, not sent.
const emitted: Array<{ to: string; event: string; payload: any }> = [];
const fakeIo = {
  to: (room: string) => ({ emit: (event: string, payload: unknown) => emitted.push({ to: room, event, payload }) }),
};
vi.mock("../src/config/socket.ts", () => ({ getIoInstance: () => fakeIo }));
const notified: any[] = [];
vi.mock("../src/controllers/notificationController.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  notifyInBackground: (_io: unknown, data: unknown) => notified.push(data),
}));

import { Hono } from "hono";
import { sign } from "hono/jwt";
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import crushRoutes from "../src/routes/crushRoutes.ts";
import User from "../src/models/User.ts";
import College from "../src/models/College.ts";
import CrushEvent from "../src/models/CrushEvent.ts";
import CrushPick from "../src/models/CrushPick.ts";
import CrushMatch from "../src/models/CrushMatch.ts";
import Conversation from "../src/models/Conversation.ts";
import { revealCrushEvent } from "../src/lib/crush/crushReveal.ts";
import { emailHash, encryptString } from "../src/lib/platformCrypto.ts";
import { connectLiveTestDb, type LiveTestDb } from "./helpers/liveTestDb.ts";

/**
 * Crush Match end to end (CLAUDE.md §5, §6.3): the real routes, guards,
 * controllers and reveal job against a throwaway local MongoDB database.
 * Skips when no local mongod is reachable (set TEST_MONGO_URI).
 */

const app = new Hono().route("/api/v1/crush", crushRoutes);
const run = randomUUID().slice(0, 6);
const HOUR = 3_600_000;
let db: LiveTestDb;
let seq = 0;

const live = (name: string, fn: () => Promise<void>) =>
  it(name, async (ctx) => {
    if (!db?.connected) return ctx.skip();
    await fn();
  });

beforeAll(async () => {
  db = await connectLiveTestDb("crush");
  if (!db.connected) return;
  await Promise.all([User.init(), College.init(), CrushEvent.init(), CrushPick.init(), CrushMatch.init(), Conversation.init()]);
}, 30_000);

afterAll(async () => {
  await db?.drop();
  delete process.env.CRUSH_MODE;
  delete process.env.CRUSH_DAILY_WINDOW;
});

beforeEach(() => {
  emitted.length = 0;
  notified.length = 0;
  process.env.CRUSH_MODE = "event";
});

// ── fixtures ────────────────────────────────────────────────────────────

interface College_ {
  id: string;
  domain: string;
  email: (roll?: string) => string;
}

async function makeCollege(): Promise<College_> {
  const n = ++seq;
  const domain = `c${n}-${run}.test.in`;
  const col = await College.create({
    name: `Test College ${n}`,
    slug: `test-${run}-${n}`,
    domains: [domain],
    studentEmailRegex: `^\\d{10}@${domain.replace(/\./g, "\\.")}$`,
    active: true,
  });
  return {
    id: String(col._id),
    domain,
    email: (roll) => `${roll ?? String(1_000_000_000 + ++seq)}@${domain}`,
  };
}

interface Person {
  id: string;
  email: string;
  token: string;
}

async function makeUser(opts: {
  college?: College_;
  email?: string;
  optIn?: boolean;
  dob?: Date | null;
  adultFlag?: boolean;
  name?: string;
}): Promise<Person> {
  const n = ++seq;
  const collegeEmail = opts.email ?? opts.college?.email();
  const u = await User.create({
    name: opts.name ?? `Student ${n}`,
    email: `user${n}-${run}@personal.test`,
    provider: "google",
    dob: opts.dob === undefined ? new Date("2000-01-01") : opts.dob ?? undefined,
    ageVerified18: opts.adultFlag ?? true,
    ...(opts.college
      ? {
          tier: "college",
          collegeId: opts.college.id,
          collegeEmailEnc: encryptString(collegeEmail!),
          collegeEmailHash: emailHash(collegeEmail!),
          crushOptIn: opts.optIn ?? true,
        }
      : { tier: "open" }),
  });
  const id = String(u._id);
  const token = await sign({ id, email: u.email, exp: Math.floor(Date.now() / 1000) + 3600 }, process.env.JWT_SECRET!);
  return { id, email: collegeEmail ?? "", token };
}

async function openEvent(college: College_) {
  const now = Date.now();
  return CrushEvent.create({
    collegeId: college.id,
    name: "Test round",
    opensAt: new Date(now - HOUR),
    locksAt: new Date(now + HOUR),
    revealAt: new Date(now + HOUR),
  });
}

/** Close the list and make the reveal due, as the deadline passing would. */
async function closeEvent(eventId: unknown) {
  const past = new Date(Date.now() - 60_000);
  await CrushEvent.updateOne({ _id: eventId }, { $set: { locksAt: past, revealAt: past } });
}

async function call(p: Person | null, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api/v1/crush${path}`, {
    method,
    headers: {
      ...(p ? { Authorization: `Bearer ${p.token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const pick = (p: Person, target: { userId?: string; email?: string }) => call(p, "POST", "/picks", target);

// ── guards ──────────────────────────────────────────────────────────────

describe("crush guards (REST)", () => {
  live("rejects a request without a valid token", async () => {
    expect((await call(null, "GET", "/event")).status).toBe(401);
  });

  live("needs a date of birth, then 18+ from the DOB (the flag alone isn't trusted)", async () => {
    const col = await makeCollege();
    const noDob = await makeUser({ college: col, dob: null });
    expect((await call(noDob, "GET", "/event")).body.code).toBe("DOB_REQUIRED");

    const minor = await makeUser({ college: col, dob: new Date(Date.now() - 15 * 365 * 24 * HOUR), adultFlag: true });
    const r = await call(minor, "GET", "/event");
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("UNDER_18");
  });

  live("needs a verified college email, and only for the user's own college", async () => {
    const open = await makeUser({});
    expect((await call(open, "GET", "/event")).body.code).toBe("COLLEGE_REQUIRED");

    const col = await makeCollege();
    const other = await makeCollege();
    const s = await makeUser({ college: col });
    expect((await call(s, "GET", `/event?collegeId=${other.id}`)).body.code).toBe("WRONG_COLLEGE");
    expect((await call(s, "GET", `/event?collegeId=${col.id}`)).status).toBe(200);
  });

  live("pick routes need opt-in; the event and matches pages don't", async () => {
    const col = await makeCollege();
    const s = await makeUser({ college: col, optIn: false });
    const ev = await call(s, "GET", "/event");
    expect(ev.status).toBe(200);
    expect(ev.body.optedIn).toBe(false);
    for (const [m, p] of [["GET", "/picks"], ["POST", "/picks"], ["GET", "/search?q=st"]] as const) {
      expect((await call(s, m, p, m === "POST" ? { email: col.email() } : undefined)).body.code).toBe("CRUSH_OPT_IN_REQUIRED");
    }
    expect((await call(s, "GET", "/matches")).status).toBe(200);
  });
});

// ── picks ───────────────────────────────────────────────────────────────

describe("crush picks", () => {
  live("picks by user id; only a hash and ciphertext are stored; only the picker sees it", async () => {
    const col = await makeCollege();
    await openEvent(col);
    const a = await makeUser({ college: col });
    const b = await makeUser({ college: col, name: "Bea" });

    const r = await pick(a, { userId: b.id });
    expect(r.status).toBe(201);
    expect(r.body.slotsLeft).toBe(4);

    const stored = await CrushPick.findById(r.body.id).lean();
    const raw = JSON.stringify(stored);
    expect(raw).not.toContain(b.email);
    expect(stored!.targetHash).toBe(emailHash(b.email));

    const mine = await call(a, "GET", "/picks");
    expect(mine.body.picks).toHaveLength(1);
    expect(mine.body.picks[0].email).toBe(b.email);
    expect(mine.body.picks[0].user.name).toBe("Bea");

    // B sees nothing of A's one-sided pick.
    const theirs = await call(b, "GET", "/picks");
    expect(theirs.body.picks).toHaveLength(0);
  });

  live("rejects duplicates and self-picks (by id or by email, any case)", async () => {
    const col = await makeCollege();
    await openEvent(col);
    const a = await makeUser({ college: col });
    const b = await makeUser({ college: col });
    expect((await pick(a, { userId: b.id })).status).toBe(201);
    expect((await pick(a, { userId: b.id })).body.code).toBe("DUPLICATE");
    expect((await pick(a, { email: b.email.toUpperCase() })).body.code).toBe("DUPLICATE");
    expect((await pick(a, { userId: a.id })).body.code).toBe("SELF_PICK");
    expect((await pick(a, { email: a.email.toUpperCase() })).body.code).toBe("SELF_PICK");
  });

  live("by id: own college, opted-in, college-tier people only", async () => {
    const col = await makeCollege();
    const other = await makeCollege();
    await openEvent(col);
    const a = await makeUser({ college: col });
    const elsewhere = await makeUser({ college: other });
    const notOptedIn = await makeUser({ college: col, optIn: false });
    const openTier = await makeUser({});
    for (const t of [elsewhere, notOptedIn, openTier]) {
      expect((await pick(a, { userId: t.id })).body.code).toBe("INVALID_TARGET");
    }
    expect((await pick(a, { userId: "not-an-id" })).status).toBe(400);
  });

  live("by email: any college's exact student address; staff and unknown domains rejected", async () => {
    const col = await makeCollege();
    const other = await makeCollege();
    await openEvent(col);
    const a = await makeUser({ college: col });
    expect((await pick(a, { email: other.email() })).status).toBe(201);
    expect((await pick(a, { email: `professor@${col.domain}` })).body.code).toBe("INVALID_TARGET");
    expect((await pick(a, { email: "1234567890@unknown-college.test" })).body.code).toBe("INVALID_TARGET");
    expect((await pick(a, {})).status).toBe(400);
  });

  live("blocked people can't be picked, either direction", async () => {
    const col = await makeCollege();
    await openEvent(col);
    const a = await makeUser({ college: col });
    const blockedByA = await makeUser({ college: col });
    const blocksA = await makeUser({ college: col });
    await User.updateOne({ _id: a.id }, { $addToSet: { blockedUsers: new mongoose.Types.ObjectId(blockedByA.id) } });
    await User.updateOne({ _id: blocksA.id }, { $addToSet: { blockedUsers: new mongoose.Types.ObjectId(a.id) } });
    expect((await pick(a, { userId: blockedByA.id })).body.code).toBe("INVALID_TARGET");
    expect((await pick(a, { email: blocksA.email })).body.code).toBe("INVALID_TARGET");
  });

  live("allows 5 picks, then refuses; removing one frees a slot", async () => {
    const col = await makeCollege();
    await openEvent(col);
    const a = await makeUser({ college: col });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await pick(a, { email: col.email() });
      expect(r.status).toBe(201);
      expect(r.body.slotsLeft).toBe(4 - i);
      ids.push(r.body.id);
    }
    expect((await pick(a, { email: col.email() })).body.code).toBe("NO_SLOTS");
    expect((await call(a, "DELETE", `/picks/${ids[0]}`)).status).toBe(200);
    expect((await pick(a, { email: col.email() })).status).toBe(201);
  });

  live("nobody can delete someone else's pick", async () => {
    const col = await makeCollege();
    await openEvent(col);
    const a = await makeUser({ college: col });
    const b = await makeUser({ college: col });
    const r = await pick(a, { userId: b.id });
    expect((await call(b, "DELETE", `/picks/${r.body.id}`)).status).toBe(404);
    expect(await CrushPick.exists({ _id: r.body.id })).toBeTruthy();
  });

  live("the list locks at the deadline: no adding or removing", async () => {
    const col = await makeCollege();
    const ev = await openEvent(col);
    const a = await makeUser({ college: col });
    const b = await makeUser({ college: col });
    const r = await pick(a, { userId: b.id });
    await CrushEvent.updateOne({ _id: ev._id }, { $set: { locksAt: new Date(Date.now() - 1000) } });
    expect((await pick(a, { email: col.email() })).body.code).toBe("EVENT_CLOSED");
    expect((await call(a, "DELETE", `/picks/${r.body.id}`)).body.code).toBe("EVENT_CLOSED");
  });

  live("picks are refused before the round opens and when there is no round", async () => {
    const col = await makeCollege();
    const a = await makeUser({ college: col });
    expect((await pick(a, { email: col.email() })).body.code).toBe("EVENT_CLOSED");
    await CrushEvent.create({
      collegeId: col.id,
      name: "Later",
      opensAt: new Date(Date.now() + HOUR),
      locksAt: new Date(Date.now() + 2 * HOUR),
      revealAt: new Date(Date.now() + 2 * HOUR),
    });
    expect((await pick(a, { email: col.email() })).body.code).toBe("EVENT_CLOSED");
  });

  live("search shows only own-college, opted-in, unblocked people, and marks picks", async () => {
    const col = await makeCollege();
    const other = await makeCollege();
    await openEvent(col);
    const tag = `Zq${run}`;
    const a = await makeUser({ college: col, name: `${tag} Me` });
    const visible = await makeUser({ college: col, name: `${tag} Visible` });
    const picked = await makeUser({ college: col, name: `${tag} Picked` });
    await makeUser({ college: col, name: `${tag} OptedOut`, optIn: false });
    await makeUser({ college: other, name: `${tag} OtherCollege` });
    const blocker = await makeUser({ college: col, name: `${tag} Blocker` });
    await User.updateOne({ _id: blocker.id }, { $addToSet: { blockedUsers: new mongoose.Types.ObjectId(a.id) } });
    await pick(a, { userId: picked.id });

    const r = await call(a, "GET", `/search?q=${encodeURIComponent(tag)}`);
    const byName = Object.fromEntries(r.body.users.map((u: any) => [u.name, u]));
    expect(Object.keys(byName).sort()).toEqual([`${tag} Picked`, `${tag} Visible`]);
    expect(byName[`${tag} Picked`].picked).toBe(true);
    expect(byName[`${tag} Visible`].picked).toBe(false);
    expect(byName[`${tag} Visible`].id).toBe(visible.id);
    // No emails in search results.
    expect(JSON.stringify(r.body)).not.toContain("@");
  });
});

// ── reveal ──────────────────────────────────────────────────────────────

describe("crush reveal", () => {
  live("matches only mutual picks, creates a locked chat and tells both at once (generic text)", async () => {
    const col = await makeCollege();
    const ev = await openEvent(col);
    const a = await makeUser({ college: col });
    const b = await makeUser({ college: col });
    const c = await makeUser({ college: col });
    await pick(a, { userId: b.id });
    await pick(b, { userId: a.id });
    await pick(a, { userId: c.id }); // one-sided
    await closeEvent(ev._id);

    const r = await revealCrushEvent(String(ev._id), fakeIo as any);
    expect(r).toMatchObject({ skipped: false, matched: 1 });

    const matches = await CrushMatch.find({ eventId: ev._id }).lean();
    expect(matches).toHaveLength(1);
    expect([String(matches[0].userA), String(matches[0].userB)].sort()).toEqual([a.id, b.id].sort());

    const conv = await Conversation.findById(matches[0].conversationId).lean<any>();
    expect(conv.kind).toBe("match");
    expect(conv.mediaState).toBe("locked");

    const crushEmits = emitted.filter((e) => e.event === "crush:matched");
    expect(crushEmits.map((e) => e.to).sort()).toEqual([a.id, b.id].sort());
    expect(crushEmits[0].payload).toEqual({ matchId: String(matches[0]._id), chatId: String(conv._id) });
    expect(emitted.some((e) => e.to === c.id)).toBe(false);

    expect(notified).toHaveLength(2);
    for (const n of notified) expect(`${n.title} ${n.message}`).not.toMatch(/Student|match|crush/i);

    const ended = await CrushEvent.findById(ev._id).lean();
    expect(ended!.status).toBe("revealed");
    expect(ended!.matchCount).toBe(1);

    // C sees no trace of A's one-sided pick.
    expect((await call(c, "GET", "/matches")).body.matches).toHaveLength(0);
    const aMatches = (await call(a, "GET", "/matches")).body.matches;
    expect(aMatches).toHaveLength(1);
    expect(aMatches[0].user.id).toBe(b.id);
  });

  live("doesn't run early, and a second run changes nothing", async () => {
    const col = await makeCollege();
    const ev = await openEvent(col);
    const a = await makeUser({ college: col });
    const b = await makeUser({ college: col });
    await pick(a, { userId: b.id });
    await pick(b, { userId: a.id });

    expect((await revealCrushEvent(String(ev._id), fakeIo as any)).skipped).toBe(true);
    expect(await CrushMatch.countDocuments({ eventId: ev._id })).toBe(0);

    await closeEvent(ev._id);
    expect((await revealCrushEvent(String(ev._id), fakeIo as any)).matched).toBe(1);
    expect((await revealCrushEvent(String(ev._id), fakeIo as any)).skipped).toBe(true);
    expect(await CrushMatch.countDocuments({ eventId: ev._id })).toBe(1);
  });

  live("matches someone who joined after being picked by email", async () => {
    const col = await makeCollege();
    const ev = await openEvent(col);
    const a = await makeUser({ college: col });
    const laterEmail = col.email();
    expect((await pick(a, { email: laterEmail })).status).toBe(201);
    const later = await makeUser({ college: col, email: laterEmail });
    expect((await pick(later, { userId: a.id })).status).toBe(201);
    await closeEvent(ev._id);
    expect((await revealCrushEvent(String(ev._id), fakeIo as any)).matched).toBe(1);
  });

  live("never matches a pair when one blocked the other, or one opted out before the reveal", async () => {
    const col = await makeCollege();
    const ev = await openEvent(col);
    const [a, b, c, d] = await Promise.all([1, 2, 3, 4].map(() => makeUser({ college: col })));
    for (const [x, y] of [[a, b], [b, a], [c, d], [d, c]]) await pick(x, { userId: y.id });
    await User.updateOne({ _id: b.id }, { $addToSet: { blockedUsers: new mongoose.Types.ObjectId(a.id) } });
    await User.updateOne({ _id: d.id }, { $set: { crushOptIn: false } });
    await closeEvent(ev._id);
    expect((await revealCrushEvent(String(ev._id), fakeIo as any)).matched).toBe(0);
    expect(emitted.filter((e) => e.event === "crush:matched")).toHaveLength(0);
  });

  live("unmatch is permanent: the chat's media is revoked and a later mutual pick doesn't rematch", async () => {
    const col = await makeCollege();
    const ev1 = await openEvent(col);
    const a = await makeUser({ college: col });
    const b = await makeUser({ college: col });
    await pick(a, { userId: b.id });
    await pick(b, { userId: a.id });
    await closeEvent(ev1._id);
    await revealCrushEvent(String(ev1._id), fakeIo as any);
    const match = await CrushMatch.findOne({ eventId: ev1._id }).lean();

    const stranger = await makeUser({ college: col });
    expect((await call(stranger, "POST", `/matches/${match!._id}/unmatch`)).status).toBe(404);

    emitted.length = 0;
    expect((await call(a, "POST", `/matches/${match!._id}/unmatch`)).status).toBe(200);
    const conv = await Conversation.findById(match!.conversationId).lean<any>();
    expect(conv.matchStatus).toBe("unmatched");
    expect(conv.mediaState).toBe("revoked");
    expect(emitted.filter((e) => e.event === "media:state").map((e) => e.to).sort()).toEqual([a.id, b.id].sort());
    expect((await call(b, "GET", "/matches")).body.matches).toHaveLength(0);

    const ev2 = await openEvent(col);
    await pick(a, { userId: b.id });
    await pick(b, { userId: a.id });
    await closeEvent(ev2._id);
    expect((await revealCrushEvent(String(ev2._id), fakeIo as any)).matched).toBe(0);
  });

  live("images stay locked in a fresh match chat; outsiders can't see its media state", async () => {
    const col = await makeCollege();
    const ev = await openEvent(col);
    const a = await makeUser({ college: col });
    const b = await makeUser({ college: col });
    await pick(a, { userId: b.id });
    await pick(b, { userId: a.id });
    await closeEvent(ev._id);
    await revealCrushEvent(String(ev._id), fakeIo as any);
    const chatId = String((await CrushMatch.findOne({ eventId: ev._id }).lean())!.conversationId);

    const allow = await call(a, "POST", `/chats/${chatId}/media/allow`);
    expect(allow.status).toBe(409);
    expect(allow.body.code).toBe("NOT_ELIGIBLE");
    expect(allow.body.mediaState).toBe("locked");
    expect(allow.body.requirements).toMatchObject({ minMessages: 20, minWords: 3, minHours: 24 });

    const outsider = await makeUser({ college: col });
    expect((await call(outsider, "GET", `/chats/${chatId}/media`)).status).toBe(404);
  });
});

// ── daily mode ──────────────────────────────────────────────────────────

describe("crush daily mode", () => {
  live("creates one round per college per day, open all day with the testing window", async () => {
    process.env.CRUSH_MODE = "daily";
    process.env.CRUSH_DAILY_WINDOW = "00:00-24:00";
    const col = await makeCollege();
    const a = await makeUser({ college: col });
    const b = await makeUser({ college: col });

    const [r1, r2] = await Promise.all([call(a, "GET", "/event"), call(b, "GET", "/event")]);
    expect(r1.body.event).toMatchObject({ daily: true, phase: "open" });
    expect(r2.body.event.id).toBe(r1.body.event.id);
    expect(await CrushEvent.countDocuments({ collegeId: col.id })).toBe(1);

    expect((await pick(a, { userId: b.id })).status).toBe(201);
    delete process.env.CRUSH_DAILY_WINDOW;
  });
});
