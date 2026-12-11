/**
 * Migration 016: re-key college emails and crush picks written with other keys
 *
 * Why: college emails (users.collegeEmailHash / collegeEmailEnc) and crush
 * picks (crushpicks.targetHash / pairHash / targetEnc) are hashed and
 * encrypted with PLATFORM_HMAC_SECRET / PLATFORM_ENC_KEY. A local backend
 * without those set derives development keys from JWT_SECRET instead — and
 * when it shares the production database, everything it writes is
 * unreadable by the live backend (picking such a user answers
 * TARGET_REVERIFY, their matches never compute).
 *
 * This re-encrypts that data with the live keys, so nobody has to verify
 * again. Records already readable with the live keys are left alone, so
 * it's safe to re-run.
 *
 * Keys:
 *   NEW (target)  PLATFORM_HMAC_SECRET + PLATFORM_ENC_KEY — the values set on
 *                 the live backend (Render). Required.
 *   OLD (source)  OLD_PLATFORM_HMAC_SECRET + OLD_PLATFORM_ENC_KEY if set;
 *                 otherwise the development keys derived from JWT_SECRET
 *                 (what a local backend without PLATFORM_* used).
 * JWT_SECRET / MONGO_URI come from backend/.env unless set in the shell.
 *
 * Dry run (counts only, writes nothing):
 *   npx tsx src/models/migrations/016_rekey_platform_crypto.ts
 * Apply:
 *   npx tsx src/models/migrations/016_rekey_platform_crypto.ts --apply
 *
 * Duplicates: because the two key sets hash the same email differently, the
 * one-email-one-account check couldn't see that an email verified locally
 * was also verified on the live backend. Such duplicates are reported; add
 * --unverify-duplicates (with --apply) to reset them to tier "open" (the
 * account stays, only its college verification and crush opt-in go). The
 * account verified with the live keys keeps the email.
 *
 * Prints counts only — never emails, hashes or keys (CLAUDE.md §12.3).
 */

import "dotenv/config";
import mongoose from "mongoose";
import {
  decryptWith,
  devPlatformKeys,
  emailHashWith,
  encryptWith,
  normalizeEmail,
  pairHashWith,
  platformKeysFrom,
  sameHex,
  type PlatformKeys,
} from "../../lib/platformCrypto.ts";

type UserDoc = { _id: mongoose.Types.ObjectId; collegeEmailEnc?: string; collegeEmailHash?: string };
type PickDoc = {
  _id: mongoose.Types.ObjectId;
  fromUserId: mongoose.Types.ObjectId;
  targetEnc?: string;
  targetHash?: string;
  pairHash?: string;
};

function tryDecrypt(keys: PlatformKeys, token: string | undefined): string | null {
  if (!token) return null;
  try {
    return normalizeEmail(decryptWith(keys, token));
  } catch {
    return null;
  }
}

function resolveKeys(): { next: PlatformKeys; old: PlatformKeys; oldSource: string } {
  const next = platformKeysFrom(process.env.PLATFORM_HMAC_SECRET, process.env.PLATFORM_ENC_KEY);
  if (!next) {
    console.error(
      "[016] PLATFORM_HMAC_SECRET (16+ chars) and PLATFORM_ENC_KEY (32 bytes, base64) must be set to the LIVE backend's values.",
    );
    process.exit(1);
  }
  let old: PlatformKeys | null = null;
  let oldSource = "";
  if (process.env.OLD_PLATFORM_HMAC_SECRET || process.env.OLD_PLATFORM_ENC_KEY) {
    old = platformKeysFrom(process.env.OLD_PLATFORM_HMAC_SECRET, process.env.OLD_PLATFORM_ENC_KEY);
    oldSource = "OLD_PLATFORM_* env";
    if (!old) {
      console.error("[016] OLD_PLATFORM_HMAC_SECRET / OLD_PLATFORM_ENC_KEY are set but invalid.");
      process.exit(1);
    }
  } else if (process.env.JWT_SECRET) {
    old = devPlatformKeys(process.env.JWT_SECRET);
    oldSource = "development keys derived from JWT_SECRET";
  } else {
    console.error("[016] No old keys: set JWT_SECRET (as the local backend had it) or OLD_PLATFORM_* .");
    process.exit(1);
  }
  if (old.hmac.equals(next.hmac) && old.enc.equals(next.enc)) {
    console.error("[016] Old and new keys are identical — nothing to re-key.");
    process.exit(1);
  }
  return { next, old, oldSource };
}

async function run(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const unverifyDuplicates = process.argv.includes("--unverify-duplicates");
  const { next, old, oldSource } = resolveKeys();
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error("[016] MONGO_URI is not set");
    process.exit(1);
  }
  await mongoose.connect(uri);
  const db = mongoose.connection.db!;
  console.log(`[016] Connected (db: ${db.databaseName}) — ${apply ? "APPLYING" : "dry run"}; old keys: ${oldSource}`);

  const users = db.collection<UserDoc>("users");
  const picks = db.collection<PickDoc>("crushpicks");

  // ── 1. Users' verified college emails ────────────────────────────────
  // Every readable college email, by user id — needed to rebuild pairHash.
  const emailOf = new Map<string, string>();
  const u = { healthy: 0, rekeyed: 0, unreadable: 0, conflict: 0, unverified: 0, changedMeanwhile: 0 };
  const userCursor = users.find(
    { collegeEmailEnc: { $type: "string" } },
    { projection: { collegeEmailEnc: 1, collegeEmailHash: 1 } },
  );
  for await (const doc of userCursor) {
    const id = String(doc._id);
    const current = tryDecrypt(next, doc.collegeEmailEnc);
    if (current && doc.collegeEmailHash && sameHex(emailHashWith(next, current), doc.collegeEmailHash)) {
      u.healthy++;
      emailOf.set(id, current);
      continue;
    }
    const email = current ?? tryDecrypt(old, doc.collegeEmailEnc);
    if (!email) {
      u.unreadable++; // neither key opens it: this user has to verify again
      continue;
    }
    emailOf.set(id, email);
    const newHash = emailHashWith(next, email);
    const holder = await users.findOne({ collegeEmailHash: newHash, _id: { $ne: doc._id } }, { projection: { _id: 1 } });
    if (holder) {
      // The same email is already verified (with the live keys) on another
      // account. One college email = one account, and the other account is
      // the valid one, so this duplicate can only be un-verified.
      u.conflict++;
      emailOf.delete(id);
      if (apply && unverifyDuplicates) {
        const res = await users.updateOne(
          { _id: doc._id, collegeEmailEnc: doc.collegeEmailEnc },
          {
            $set: { tier: "open", crushOptIn: false },
            $unset: { collegeId: "", collegeEmailHash: "", collegeEmailEnc: "", collegeVerifiedAt: "" },
          },
        );
        u.unverified += res.modifiedCount;
      }
      continue;
    }
    if (apply) {
      const res = await users.updateOne(
        { _id: doc._id, collegeEmailEnc: doc.collegeEmailEnc },
        { $set: { collegeEmailHash: newHash, collegeEmailEnc: encryptWith(next, email) } },
      );
      if (res.modifiedCount === 0) {
        u.changedMeanwhile++;
        continue;
      }
    }
    u.rekeyed++;
  }
  console.log(
    `[016] users: ${u.healthy} already fine, ${u.rekeyed} ${apply ? "re-keyed" : "to re-key"}, ` +
      `${u.unreadable} unreadable (must verify again), ${u.conflict} duplicate (email already verified on another account` +
      (unverifyDuplicates ? (apply ? `; ${u.unverified} un-verified)` : "; would be un-verified)") : "; add --unverify-duplicates to un-verify)") +
      (u.changedMeanwhile ? `, ${u.changedMeanwhile} changed during the run (skipped)` : ""),
  );

  // ── 2. Crush picks ───────────────────────────────────────────────────
  const p = { healthy: 0, rekeyed: 0, unreadable: 0, noPicker: 0, duplicate: 0, changedMeanwhile: 0 };
  const pickCursor = picks.find({}, { projection: { fromUserId: 1, targetEnc: 1, targetHash: 1, pairHash: 1, eventId: 1 } });
  for await (const pick of pickCursor) {
    const toEmail = tryDecrypt(next, pick.targetEnc) ?? tryDecrypt(old, pick.targetEnc);
    if (!toEmail) {
      p.unreadable++;
      continue;
    }
    const fromEmail = emailOf.get(String(pick.fromUserId));
    if (!fromEmail) {
      p.noPicker++; // picker deleted, or their own email unreadable — can't rebuild pairHash
      continue;
    }
    const targetHash = emailHashWith(next, toEmail);
    const pair = pairHashWith(next, fromEmail, toEmail);
    const encOk = tryDecrypt(next, pick.targetEnc) !== null;
    if (encOk && pick.targetHash === targetHash && pick.pairHash === pair) {
      p.healthy++;
      continue;
    }
    if (apply) {
      try {
        const res = await picks.updateOne(
          { _id: pick._id, targetEnc: pick.targetEnc },
          { $set: { targetHash, pairHash: pair, targetEnc: encOk ? pick.targetEnc : encryptWith(next, toEmail) } },
        );
        if (res.modifiedCount === 0) {
          p.changedMeanwhile++;
          continue;
        }
      } catch (err) {
        if ((err as { code?: number })?.code === 11000) {
          p.duplicate++; // the same pick already exists with the live keys
          continue;
        }
        throw err;
      }
    }
    p.rekeyed++;
  }
  console.log(
    `[016] crush picks: ${p.healthy} already fine, ${p.rekeyed} ${apply ? "re-keyed" : "to re-key"}, ` +
      `${p.unreadable} unreadable, ${p.noPicker} skipped (picker deleted or unreadable)` +
      (p.duplicate ? `, ${p.duplicate} duplicates of an existing pick (left as is)` : "") +
      (p.changedMeanwhile ? `, ${p.changedMeanwhile} changed during the run (skipped)` : ""),
  );

  await mongoose.disconnect();
  console.log(apply ? "[016] done" : "[016] dry run — nothing written. Re-run with --apply to write.");
}

run().catch(async (err) => {
  console.error("[016] failed:", (err as Error).message);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
