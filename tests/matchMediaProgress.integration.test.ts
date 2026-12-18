import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";

const emitted: Array<{ to: string; event: string; payload: any }> = [];
const fakeIo = {
  to: (room: string) => ({
    emit: (event: string, payload: unknown) => {
      emitted.push({ to: room, event, payload });
      return true;
    },
  }),
};
vi.mock("../src/config/socket.ts", () => ({ getIoInstance: () => fakeIo }));
vi.mock("../src/controllers/notificationController.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  notifyInBackground: () => undefined,
}));

import { Hono } from "hono";
import { sign } from "hono/jwt";
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import { dmRouter } from "../src/routes/dmRoutes.ts";
import { messageRouter } from "../src/routes/messageRoutes.ts";
import User from "../src/models/User.ts";
import Conversation from "../src/models/Conversation.ts";
import Message from "../src/models/Message.ts";
import { PLATFORM_EVENTS } from "../src/constants/platformEvents.ts";
import { countsTowardMedia, MEDIA_MIN_MESSAGES } from "../src/lib/crush/matchMedia.ts";
import { connectLiveTestDb, type LiveTestDb } from "./helpers/liveTestDb.ts";

/**
 * The matched-chat banner ("You n/20 · Them n/20") must update live: every
 * qualifying send/edit/delete pushes media:state to both people (clients
 * refetch the progress on it), and locked -> eligible is persisted as soon
 * as the rules pass. Also: forwarding can't bypass the image lock.
 */

const app = new Hono()
  .use("*", async (c, next) => {
    c.set("io" as never, fakeIo as never);
    await next();
  })
  .route("/api/v1/dm", dmRouter)
  .route("/api/v1/message", messageRouter);
const run = randomUUID().slice(0, 6);
const HOUR = 3_600_000;
let db: LiveTestDb;
let seq = 0;

const live = (name: string, fn: () => Promise<void>) =>
  it(name, async (ctx) => {
    if (!db?.connected) return ctx.skip();
    await fn();
  });

interface Person {
  id: string;
  token: string;
}

async function person(): Promise<Person> {
  const n = ++seq;
  const email = `mm${n}-${run}@match.test`;
  const u = await User.create({ name: `Match ${n}`, email, provider: "google" });
  const token = await sign({ id: String(u._id), email, exp: Math.floor(Date.now() / 1000) + 3600 }, process.env.JWT_SECRET!);
  return { id: String(u._id), token };
}

async function matchChat(a: Person, b: Person, opts: { mediaState?: string; matchedAgoMs?: number; friends?: boolean } = {}) {
  if (opts.friends) {
    await User.updateOne({ _id: a.id }, { $addToSet: { friends: b.id } });
    await User.updateOne({ _id: b.id }, { $addToSet: { friends: a.id } });
  }
  const conv = await Conversation.create({
    participants: [a.id, b.id],
    kind: "match",
    matchStatus: "active",
    matchedAt: new Date(Date.now() - (opts.matchedAgoMs ?? 25 * HOUR)),
    mediaState: opts.mediaState ?? "locked",
  });
  return String(conv._id);
}

async function seedMessages(chatId: string, sender: Person, n: number) {
  await Message.insertMany(
    Array.from({ length: n }, (_, i) => ({ conversationId: chatId, sender: sender.id, content: `seeded message number ${i}` })),
  );
}

async function send(from: Person, to: Person, content: string) {
  const res = await app.request("/api/v1/dm/create-dm", {
    method: "POST",
    headers: { Authorization: `Bearer ${from.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ receiverId: to.id, content }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const mediaEvents = (chatId: string) =>
  emitted.filter((e) => e.event === PLATFORM_EVENTS.MEDIA_STATE && e.payload?.chatId === chatId);

async function settle(ms = 400) {
  await new Promise((r) => setTimeout(r, ms));
}

beforeAll(async () => {
  db = await connectLiveTestDb("matchmedia");
  if (!db.connected) return;
  await Promise.all([User.init(), Conversation.init(), Message.init()]);
}, 30_000);

afterAll(async () => {
  await db?.drop();
});

beforeEach(() => {
  emitted.length = 0;
});

describe("countsTowardMedia", () => {
  it("needs 3+ words", () => {
    expect(countsTowardMedia("hy")).toBe(false);
    expect(countsTowardMedia("  hey   there ")).toBe(false);
    expect(countsTowardMedia("Yup waiting for that")).toBe(true);
    expect(countsTowardMedia(undefined)).toBe(false);
  });
});

describe("matched chat progress is pushed live", () => {
  live("a 3+ word message pushes media:state to both people", async () => {
    const [a, b] = [await person(), await person()];
    const chatId = await matchChat(a, b);
    expect((await send(a, b, "Yup waiting for that")).status).toBe(201);
    await vi.waitFor(() => expect(mediaEvents(chatId)).toHaveLength(2), { timeout: 3000 });
    expect(mediaEvents(chatId).map((e) => e.to).sort()).toEqual([a.id, b.id].sort());
    expect(mediaEvents(chatId)[0].payload.mediaState).toBe("locked");
  });

  live("a short message pushes nothing (it can't move the count)", async () => {
    const [a, b] = [await person(), await person()];
    const chatId = await matchChat(a, b);
    expect((await send(a, b, "hy")).status).toBe(201);
    await settle();
    expect(mediaEvents(chatId)).toHaveLength(0);
  });

  live("the message that completes the rules unlocks right away (locked -> eligible)", async () => {
    const [a, b] = [await person(), await person()];
    const chatId = await matchChat(a, b);
    await seedMessages(chatId, a, MEDIA_MIN_MESSAGES);
    await seedMessages(chatId, b, MEDIA_MIN_MESSAGES - 1);
    expect((await send(b, a, "this is number twenty")).status).toBe(201);
    await vi.waitFor(() => expect(mediaEvents(chatId)).toHaveLength(2), { timeout: 3000 });
    expect(mediaEvents(chatId).every((e) => e.payload.mediaState === "eligible")).toBe(true);
    const conv = await Conversation.findById(chatId).lean();
    expect(conv?.mediaState).toBe("eligible");
  });

  live("chats already agreed or revoked are left alone", async () => {
    const [a, b] = [await person(), await person()];
    const agreed = await matchChat(a, b, { mediaState: "both_agreed" });
    expect((await send(a, b, "images are already allowed here")).status).toBe(201);
    await settle();
    expect(mediaEvents(agreed)).toHaveLength(0);
  });

  live("deleting a counted message for everyone pushes the new progress", async () => {
    const [a, b] = [await person(), await person()];
    const chatId = await matchChat(a, b);
    const sent = await send(a, b, "this one will be deleted");
    await vi.waitFor(() => expect(mediaEvents(chatId)).toHaveLength(2), { timeout: 3000 });
    emitted.length = 0;
    const res = await app.request(`/api/v1/dm/delete-message/${chatId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${a.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messageId: sent.body._id, deleteType: "for-everyone" }),
    });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(mediaEvents(chatId)).toHaveLength(2), { timeout: 3000 });
  });
});

describe("forwarding into a matched chat", () => {
  live("can't bypass the image lock", async () => {
    const [a, b] = [await person(), await person()];
    const chatId = await matchChat(a, b, { friends: true });
    const source = await Message.create({
      conversationId: chatId,
      sender: a.id,
      content: "",
      attachmentsV2: [{ url: "https://example.test/x.jpg", type: "image", mimeType: "image/jpeg" }],
    });
    const before = await Message.countDocuments({ conversationId: chatId });
    const res = await app.request(`/api/v1/message/${source._id}/forward`, {
      method: "POST",
      headers: { Authorization: `Bearer ${a.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ targets: [{ type: "conversation", conversationId: chatId }] }),
    });
    const body = (await res.json()) as any;
    expect(JSON.stringify(body)).toContain("locked");
    expect(await Message.countDocuments({ conversationId: chatId })).toBe(before);
  });
});
