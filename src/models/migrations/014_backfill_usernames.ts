/**
 * Migration 014: give every account without a handle a unique @username
 *
 * Why: handles are how people search for and link to each other, and new
 * accounts get one at sign-up (User model save hook). Accounts created
 * before that hook existed have none. Sign-in fills them in one by one
 * (lib/username.ts::ensureUsername); this does the rest in one go, so
 * everyone is findable by handle even if they haven't signed in since.
 *
 * Handles come from the display name ("Divyanshu Mishra" -> divyanshu_mishra,
 * with a number added if taken), never from the email address. Deleted
 * accounts are skipped. Each write is conditional on the handle still being
 * missing, so it never replaces one set in the meantime.
 *
 * Dry run (prints counts and sample shapes, writes nothing):
 *   npx tsx src/models/migrations/014_backfill_usernames.ts
 * Apply:
 *   npx tsx src/models/migrations/014_backfill_usernames.ts --apply
 * Safe to re-run: a second pass finds nobody missing a handle.
 *
 * Reads MONGO_URI from the environment / backend/.env — check which
 * database that points at before applying.
 */

import "dotenv/config";
import mongoose from "mongoose";
import User from "../User.ts";
import { NO_USERNAME_FILTER, isDuplicateUsernameError } from "../../lib/username.ts";
import { usernameBaseFromName, usernameCandidates, fallbackUsername } from "../../lib/usernameRules.ts";

async function run(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error("[014] MONGO_URI is not set");
    process.exit(1);
  }
  await mongoose.connect(uri);
  console.log(`[014] Connected (db: ${mongoose.connection.db?.databaseName}) — ${apply ? "APPLYING" : "dry run"}`);

  const filter = { ...NO_USERNAME_FILTER, accountStatus: { $ne: "deleted" }, provider: { $ne: "deleted" } };
  const missing = await User.find(filter).select("_id name").lean<{ _id: mongoose.Types.ObjectId; name?: string }[]>();
  console.log(`[014] ${missing.length} account(s) without a username`);

  // Handles already in use, plus the ones handed out in this run, so two
  // people with the same name in this batch never get the same candidate.
  const used = new Set((await User.distinct("username", { username: { $nin: [null, ""] } })) as string[]);

  let assigned = 0;
  let skipped = 0;
  const samples: string[] = [];
  for (const u of missing) {
    const base = usernameBaseFromName(u.name);
    let username = "";
    for (let round = 0; round < 3 && !username; round++) {
      username = usernameCandidates(base, 8).find((c) => !used.has(c)) ?? "";
    }
    if (!username) username = fallbackUsername(u._id);
    used.add(username);
    if (samples.length < 8) samples.push(username.replace(/[a-z]/g, "a").replace(/[0-9]/g, "9"));

    if (!apply) {
      assigned++;
      continue;
    }
    try {
      const res = await User.updateOne({ _id: u._id, ...NO_USERNAME_FILTER }, { $set: { username } });
      if (res.modifiedCount === 1) assigned++;
      else skipped++; // got one some other way in the meantime
    } catch (err) {
      if (isDuplicateUsernameError(err)) {
        skipped++;
        console.warn(`[014] ${u._id}: handle collided with a concurrent change — left for sign-in to fill`);
      } else {
        throw err;
      }
    }
  }

  console.log(`[014] sample handle shapes: ${samples.join(", ") || "(none)"}`);
  console.log(
    apply
      ? `[014] Done. Assigned ${assigned}, skipped ${skipped}.`
      : `[014] Dry run: would assign ${assigned}. Re-run with --apply to write.`,
  );
  await mongoose.disconnect();
}

run().catch((err) => {
  console.error("[014] Migration failed:", err);
  process.exit(1);
});
