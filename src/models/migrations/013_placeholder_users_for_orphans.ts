/**
 * Migration 013: give every orphaned user reference a "Deleted user" account
 *
 * Why: messages, reels, comments, memberships, follows and tips point at
 * users by id, and the API populates those ids into {name, profilePic}. If
 * a referenced user document is missing (a past hard delete, a test-data
 * cleanup), the populate yields `null`, and the Android app crashes on the
 * first `message.sender._id` / `reel.creator_id.name` it renders.
 *
 * Account deletion no longer removes the user document — it anonymizes it
 * to "Deleted user" (controllers/accountController.ts) — so no NEW orphans
 * appear. This backfills the old ones with the same anonymous placeholder,
 * so every populate resolves to a real {name: "Deleted user"} object.
 *
 * Dry run (counts only, writes nothing):
 *   npx tsx src/models/migrations/013_placeholder_users_for_orphans.ts
 * Apply:
 *   npx tsx src/models/migrations/013_placeholder_users_for_orphans.ts --apply
 * Safe to re-run: a second pass finds no orphans.
 *
 * Reads MONGO_URI from the environment / backend/.env — check which
 * database that points at before applying.
 */

import "dotenv/config";
import mongoose from "mongoose";

// collection -> user-id fields (dotted paths into arrays are fine: $unwind
// is not needed because distinct() flattens array values).
const REFERENCES: Record<string, string[]> = {
  messages: ["sender"],
  reels: ["creator_id"],
  reelcomments: ["user_id"],
  servermembers: ["user"],
  discordservers: ["owner", "members.user"],
  groups: ["owner", "participants", "admins"],
  conversations: ["participants"],
  notifications: ["sender", "recipient"],
  follows: ["follower", "followee"],
  tips: ["sender", "recipient"],
};

const CHUNK = 5_000;

async function run(): Promise<void> {
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error("[013] MONGO_URI is not set");
    process.exit(1);
  }
  const apply = process.argv.includes("--apply");
  await mongoose.connect(uri, { autoIndex: false });
  const db = mongoose.connection.db!;
  console.log(`[013] Connected to ${mongoose.connection.name} (${apply ? "APPLY" : "dry run"})`);

  const existingCollections = new Set((await db.listCollections().toArray()).map((c) => c.name));
  const referenced = new Map<string, mongoose.Types.ObjectId>();

  for (const [collection, fields] of Object.entries(REFERENCES)) {
    if (!existingCollections.has(collection)) continue;
    for (const field of fields) {
      const ids = await db.collection(collection).distinct(field);
      let n = 0;
      for (const id of ids) {
        if (id instanceof mongoose.Types.ObjectId) {
          referenced.set(id.toHexString(), id);
          n++;
        }
      }
      console.log(`[013] ${collection}.${field}: ${n} distinct user id(s)`);
    }
  }

  const all = [...referenced.values()];
  const orphans: mongoose.Types.ObjectId[] = [];
  for (let i = 0; i < all.length; i += CHUNK) {
    const chunk = all.slice(i, i + CHUNK);
    const found = await db
      .collection("users")
      .find({ _id: { $in: chunk } }, { projection: { _id: 1 } })
      .toArray();
    const present = new Set(found.map((u) => String(u._id)));
    for (const id of chunk) if (!present.has(id.toHexString())) orphans.push(id);
  }

  console.log(`[013] Referenced user ids: ${all.length}; missing user documents: ${orphans.length}`);
  if (!apply || orphans.length === 0) {
    if (!apply) console.log("[013] Dry run only — re-run with --apply to write.");
    await mongoose.disconnect();
    return;
  }

  const now = new Date();
  const docs = orphans.map((_id) => ({
    _id,
    name: "Deleted user",
    email: `deleted-${_id.toHexString()}@thesocialapp.xyz`,
    profilePic: "",
    bannerUrl: "",
    about: "",
    provider: "deleted",
    accountStatus: "deleted",
    deletedAt: now,
    friends: [],
    blockedUsers: [],
    mutedUsers: [],
    servers: [],
    roles: [],
    dms: [],
    createdAt: now,
    updatedAt: now,
  }));
  let inserted = 0;
  for (let i = 0; i < docs.length; i += 1000) {
    const res = await db.collection("users").insertMany(docs.slice(i, i + 1000), { ordered: false });
    inserted += res.insertedCount;
  }
  console.log(`[013] Inserted ${inserted} "Deleted user" placeholder(s).`);
  await mongoose.disconnect();
}

run().catch((err) => {
  console.error("[013] Migration failed:", err);
  process.exit(1);
});
