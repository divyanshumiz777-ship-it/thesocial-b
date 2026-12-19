import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import mongoose from "mongoose";

// Redis as a JSON string store, like the real one (ids and dates come back as strings).
const { store } = vi.hoisted(() => ({ store: new Map<string, string>() }));
vi.mock("../src/lib/redis.ts", () => ({
  default: {},
  cache: {
    get: async (key: string) => (store.has(key) ? JSON.parse(store.get(key)!) : null),
    setIfReady: async (key: string, value: unknown) => (store.set(key, JSON.stringify(value)), true),
    del: async (key: string) => store.delete(key),
  },
}));
vi.mock("../src/lib/roomAccess.ts", () => ({ canReadChannel: async () => true }));

import Message from "../src/models/Message.ts";
import User from "../src/models/User.ts";
import { getMessagesByChannelId } from "../src/controllers/messageController.ts";
import { channelOpeningPageKey } from "../src/lib/cacheKeys.ts";
import { connectLiveTestDb, type LiveTestDb } from "./helpers/liveTestDb.ts";

let db: LiveTestDb;
beforeAll(async () => {
  db = await connectLiveTestDb("channel-page-cache");
  if (db.connected) await Promise.all([Message.init(), User.init()]);
});
afterAll(async () => {
  await db?.drop();
});

const oid = () => new mongoose.Types.ObjectId();
const channel = oid();
const server = oid();
const viewerA = oid();
const viewerB = oid();
const author = oid();
let t = Date.UTC(2026, 11, 19, 12, 0, 0);

async function post(content: string) {
  t += 10_000; // 10 s apart, so the 3 s window around the newest holds only one
  const msg = new Message({ channel, server, sender: author, content });
  msg.createdAt = new Date(t);
  return msg.save({ timestamps: false });
}

async function read(viewer: mongoose.Types.ObjectId) {
  const out: { body: any; status: number }[] = [];
  const c: any = {
    get: (key: string) => (key === "user" ? { id: String(viewer) } : undefined),
    req: { param: () => ({ channelId: String(channel) }), query: () => "" },
    json: (body: any, status = 200) => (out.push({ body, status }), { body, status }),
  };
  await getMessagesByChannelId(c);
  expect(out[0].status).toBe(200);
  return out[0].body.messages.map((m: any) => m.content) as string[];
}
const settle = () => new Promise((r) => setTimeout(r, 100));

describe("channel opening page via the Redis copy (live Mongo)", () => {
  beforeEach((ctx) => {
    if (!db.connected) ctx.skip();
  });

  it("serves new messages, edits and per-viewer deletes without waiting for expiry", async () => {
    // Only name and profilePic are read here; skip the model's signup rules.
    await User.collection.insertMany([
      { _id: author, name: "Author", email: `a-${author}@test.local` },
      { _id: viewerA, name: "A", email: `a-${viewerA}@test.local` },
      { _id: viewerB, name: "B", email: `b-${viewerB}@test.local` },
    ]);
    const [, second] = [await post("one"), await post("two"), await post("three")];

    expect(await read(viewerA)).toEqual(["three", "two", "one"]);
    expect(store.has(channelOpeningPageKey(String(channel), 30))).toBe(true);

    // A new message doesn't evict the copy; the next reader still gets it.
    await post("four");
    await settle();
    expect(store.has(channelOpeningPageKey(String(channel), 30))).toBe(true);
    expect(await read(viewerB)).toEqual(["four", "three", "two", "one"]);

    // An edit evicts it.
    await Message.findByIdAndUpdate(second._id, { content: "two (edited)" });
    await settle();
    expect(store.has(channelOpeningPageKey(String(channel), 30))).toBe(false);
    expect(await read(viewerB)).toEqual(["four", "three", "two (edited)", "one"]);

    // A delete-for-me hides it from that viewer only.
    const msg = await Message.findById(second._id);
    msg!.deletedFor = [viewerA] as any;
    await msg!.save();
    await settle();
    expect(await read(viewerA)).toEqual(["four", "three", "one"]);
    expect(await read(viewerB)).toEqual(["four", "three", "two (edited)", "one"]);
  });
});
