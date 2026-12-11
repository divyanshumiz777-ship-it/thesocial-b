/**
 * Migration 015: seed the launch college (MMMUT) and build the new indexes
 *
 * Why: college verification (controllers/collegeController.ts) only accepts
 * student emails on a domain listed in the `colleges` collection whose local
 * part matches its studentEmailRegex. Launch plan: MMMUT first
 * (CLAUDE.md §1); more colleges are added as rows here later.
 *
 * MMMUT student addresses are the 10-digit roll number at mmmut.ac.in
 * (e.g. 2021071042@mmmut.ac.in). Faculty/staff addresses (names) don't match
 * and are rejected. Adjust STUDENT_REGEX if the college confirms a
 * different pattern.
 *
 * Also syncs indexes for the models added on this branch (College,
 * CrushEvent, CrushPick, CrushMatch, OpenSession) and the new unique sparse
 * User.collegeEmailHash index. Building indexes writes nothing to documents.
 *
 * Dry run (prints what it would do, writes nothing):
 *   npx tsx src/models/migrations/015_seed_colleges.ts
 * Apply:
 *   npx tsx src/models/migrations/015_seed_colleges.ts --apply
 * Safe to re-run: the college is upserted by slug.
 *
 * Reads MONGO_URI from the environment / backend/.env — check which
 * database that points at before applying.
 */

import "dotenv/config";
import mongoose from "mongoose";
import College from "../College.ts";
import CrushEvent from "../CrushEvent.ts";
import CrushPick from "../CrushPick.ts";
import CrushMatch from "../CrushMatch.ts";
import OpenSession from "../OpenSession.ts";
import User from "../User.ts";

const COLLEGES = [
  {
    slug: "mmmut",
    name: "Madan Mohan Malaviya University of Technology",
    domains: ["mmmut.ac.in"],
    studentEmailRegex: "^\\d{10}@mmmut\\.ac\\.in$",
  },
];

async function run(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error("[015] MONGO_URI is not set");
    process.exit(1);
  }
  await mongoose.connect(uri);
  console.log(`[015] Connected (db: ${mongoose.connection.db?.databaseName}) — ${apply ? "APPLYING" : "dry run"}`);

  for (const col of COLLEGES) {
    const existing = await College.findOne({ slug: col.slug }).lean();
    console.log(`[015] college ${col.slug}: ${existing ? "exists — will update domains/regex" : "missing — will create"}`);
    if (apply) {
      await College.updateOne(
        { slug: col.slug },
        { $set: { name: col.name, domains: col.domains, studentEmailRegex: col.studentEmailRegex }, $setOnInsert: { active: true } },
        { upsert: true },
      );
    }
  }

  const models = [College, CrushEvent, CrushPick, CrushMatch, OpenSession, User] as const;
  for (const m of models) {
    if (apply) {
      await m.createIndexes();
      console.log(`[015] indexes ensured: ${m.modelName}`);
    } else {
      console.log(`[015] would ensure indexes: ${m.modelName}`);
    }
  }

  await mongoose.disconnect();
  console.log("[015] done");
}

run().catch(async (err) => {
  console.error("[015] failed:", err);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
