/**
 * Migration 011: indexes for hot read paths found in the read/write request
 * latency audit.
 *
 * - users        { blockedUsers: 1 }
 *     `User.find({ blockedUsers: viewerId })` ("who has blocked the viewer")
 *     runs on getServerById and getMessagesByChannelId — the two busiest
 *     reads — and on getSuggestedCreators. No index covered it: a full scan
 *     of the users collection each time.
 * - notifications { recipient: 1, createdAt: -1 }
 *     The default notifications list is { recipient } sorted by createdAt.
 *     The existing { recipient, read, createdAt } index can't produce that
 *     order without a bound on `read`, so every page fetched and sorted all
 *     of the recipient's notifications in memory.
 * - follows      { followee: 1, status: 1, _id: -1 }
 *                { follower: 1, status: 1, _id: -1 }
 *     Followers/following lists paginate by _id desc; without _id in the
 *     index every page read all of the profile's accepted edges.
 *
 * Deliberately createIndex, NOT syncIndexes(): syncIndexes also DROPS any
 * index not declared on the schema, and this migration should be purely
 * additive. createIndex is a no-op for an index that already exists with the
 * same key and options (e.g. if autoIndex already built it at boot), so this
 * is safe to re-run. Builds are online (non-blocking) on MongoDB 4.2+.
 *
 * Not dropped here (now redundant prefixes of the new indexes, but check
 * $indexStats on the live cluster before removing): notifications
 * { recipient: 1 }, follows { followee: 1, status: 1 } and
 * { follower: 1, status: 1 }.
 *
 * Run once: npx tsx src/models/migrations/011_add_hot_read_indexes.ts
 */

import "dotenv/config";
import mongoose from "mongoose";
import User from "../User.ts";
import Notification from "../Notification.ts";
import Follow from "../Follow.ts";

const INDEXES: { model: mongoose.Model<any>; key: Record<string, 1 | -1> }[] = [
  { model: User, key: { blockedUsers: 1 } },
  { model: Notification, key: { recipient: 1, createdAt: -1 } },
  { model: Follow, key: { followee: 1, status: 1, _id: -1 } },
  { model: Follow, key: { follower: 1, status: 1, _id: -1 } },
];

async function run(): Promise<void> {
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error("[011] MONGO_URI is not set");
    process.exit(1);
  }

  // autoIndex off: only the explicit createIndex calls below run — no
  // automatic index builds for the imported models alongside them.
  await mongoose.connect(uri, { autoIndex: false });
  console.log("[011] Connected to MongoDB");

  for (const model of new Set(INDEXES.map((i) => i.model))) {
    const before = await model.collection.indexes();
    console.log(
      `[011] ${model.collection.collectionName} indexes BEFORE:`,
      JSON.stringify(before.map((i) => i.key))
    );
  }

  for (const { model, key } of INDEXES) {
    const name = await model.collection.createIndex(key);
    console.log(`[011] ${model.collection.collectionName}: ensured ${name}`);
  }

  for (const model of new Set(INDEXES.map((i) => i.model))) {
    const after = await model.collection.indexes();
    console.log(
      `[011] ${model.collection.collectionName} indexes AFTER:`,
      JSON.stringify(after.map((i) => i.key))
    );
  }

  await mongoose.disconnect();
}

run().catch((err) => {
  console.error("[011] Migration failed:", err);
  process.exit(1);
});
