/**
 * Migration 012: backfill sort-only schema defaults on legacy Reel documents
 *
 * Why: reels created before fields like `isPinned` / `captionsStatus` existed
 * are missing them in storage. Mongoose applies the defaults when it hydrates
 * a doc, so reads look fine — but sorts run on what's STORED. The
 * creator-profile tabs sort on `isPinned` (then the counters), where a
 * missing value sorts below every `false`/0, so such a reel stays under
 * brand-new 0-view reels.
 *
 * These used to heal one by one as a side effect: view/like/share counting
 * did findById + save(), and save() wrote the init-applied defaults back.
 * Counting is now a single atomic $inc (no read-modify-write, no lost
 * updates), which no longer does that — so this backfills them once.
 *
 * DELIBERATELY LIMITED to fields whose absence only affects ORDER (or
 * nothing observable): backfilling a field that queries FILTER on would
 * change which reels those queries return. In particular, most feed/profile
 * queries filter `isDeleted: false`, which a reel missing `isDeleted` does
 * not match — backfilling it would resurface reels that are invisible
 * everywhere today (and never received events, so the old save() never
 * healed them either). Those fields are only COUNTED below, never written;
 * resurfacing them is a product decision.
 *
 * Dry run (counts only, writes nothing):
 *   npx tsx src/models/migrations/012_backfill_reel_defaults.ts
 * Apply:
 *   npx tsx src/models/migrations/012_backfill_reel_defaults.ts --apply
 * Safe to re-run: a second pass matches nothing.
 */

import "dotenv/config";
import mongoose from "mongoose";
import { Reel } from "../Reel.ts";

// Sort keys (reelController getUserReels / explore / trending) or never
// queried (captionsStatus is only read per-document).
const BACKFILL = ["isPinned", "captionsStatus", "viewCount", "likeCount", "shareCount", "commentCount"];
// Filtered on by queries — reported only (see header).
const REPORT_ONLY = ["isDeleted", "isPublic", "language", "tags"];

function staticDefault(path: string): unknown {
  const def = (Reel.schema.path(path) as any)?.options?.default;
  if (def === undefined || typeof def === "function") {
    throw new Error(`[012] ${path} has no static schema default — refusing to guess one`);
  }
  return def;
}

async function run(): Promise<void> {
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error("[012] MONGO_URI is not set");
    process.exit(1);
  }
  const apply = process.argv.includes("--apply");
  const plan = BACKFILL.map((path) => [path, staticDefault(path)] as const);

  // autoIndex off: this script should do exactly what it says and nothing
  // else (no automatic index builds for the imported model).
  await mongoose.connect(uri, { autoIndex: false });
  console.log(`[012] Connected to MongoDB (${apply ? "APPLY" : "dry run"})`);
  console.log(`[012] Reels total: ${await Reel.collection.countDocuments({})}`);

  for (const [path, value] of plan) {
    const filter = { [path]: { $exists: false } };
    const missing = await Reel.collection.countDocuments(filter);
    if (!apply || missing === 0) {
      console.log(`[012] ${path}: ${missing} reel(s) missing it → default ${JSON.stringify(value)}`);
      continue;
    }
    const res = await Reel.collection.updateMany(filter, { $set: { [path]: value } });
    console.log(`[012] ${path}: set on ${res.modifiedCount} reel(s) (${JSON.stringify(value)})`);
  }

  for (const path of REPORT_ONLY) {
    const missing = await Reel.collection.countDocuments({ [path]: { $exists: false } });
    console.log(`[012] (report only, not written) ${path}: ${missing} reel(s) missing it`);
  }

  if (!apply) console.log("[012] Dry run only — re-run with --apply to write.");
  await mongoose.disconnect();
}

run().catch((err) => {
  console.error("[012] Migration failed:", err);
  process.exit(1);
});
