import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import mongoose from "mongoose";

// The hooks load this module on first use; record what they evict.
const { dropOpeningPages } = vi.hoisted(() => ({ dropOpeningPages: vi.fn(async () => undefined) }));
vi.mock("../src/lib/channelPageCache.ts", () => ({ dropOpeningPages }));

import Message from "../src/models/Message.ts";
import { connectLiveTestDb, type LiveTestDb } from "./helpers/liveTestDb.ts";

let db: LiveTestDb;
beforeAll(async () => {
  db = await connectLiveTestDb("msg-page-hooks");
  if (db.connected) await Message.init();
});
afterAll(async () => {
  await db?.drop();
});

const id = () => new mongoose.Types.ObjectId();
const channel = id();
const server = id();
const sender = id();

async function channelMessage() {
  return Message.create({ channel, server, sender, content: "hello" });
}

// The hook's eviction is fire-and-forget; give it a moment to run.
const settle = () => new Promise((r) => setTimeout(r, 50));
const evicted = () => dropOpeningPages.mock.calls.map(([c]) => String(c));

describe("Message hooks evict a channel's cached newest page", () => {
  beforeEach((ctx) => {
    if (!db.connected) ctx.skip();
    dropOpeningPages.mockClear();
  });

  it("not for a new message or a read receipt", async () => {
    const msg = await channelMessage();
    msg.readBy = [{ user: id(), readAt: new Date() }] as any;
    await msg.save();
    await Message.updateMany({ _id: { $in: [msg._id] } }, { $push: { readBy: { user: id(), readAt: new Date() } } });
    await settle();
    expect(dropOpeningPages).not.toHaveBeenCalled();
  });

  it("for an edit, reaction, pin or delete-for-me saved on the document", async () => {
    const msg = await channelMessage();
    msg.content = "edited";
    await msg.save();
    msg.deletedFor = [id()] as any;
    await msg.save();
    await settle();
    expect(evicted()).toEqual([String(channel), String(channel)]);
  });

  it("for findByIdAndUpdate / findByIdAndDelete, and for writes filtered by channel", async () => {
    const msg = await channelMessage();
    await Message.findByIdAndUpdate(msg._id, { pinned: true });
    await Message.updateMany({ channel }, { $set: { pinned: false } });
    await Message.findByIdAndDelete(msg._id);
    await Message.deleteMany({ channel });
    await settle();
    expect(evicted()).toEqual(Array(4).fill(String(channel)));
  });

  it("not for direct messages", async () => {
    const dm = await Message.create({ conversationId: id(), sender, content: "dm" });
    dm.content = "edited";
    await dm.save();
    await Message.findByIdAndUpdate(dm._id, { pinned: true });
    await settle();
    expect(dropOpeningPages).not.toHaveBeenCalled();
  });
});
