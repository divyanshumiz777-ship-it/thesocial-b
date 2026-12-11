import type { Context } from "hono";
import { randomInt } from "node:crypto";
import mongoose from "mongoose";
import User from "../models/User.ts";
import College from "../models/College.ts";
import redis from "../lib/redis.ts";
import { isMailerConfigured, sendMail } from "../lib/mailer.ts";
import { isAdult, parseDob } from "../lib/age.ts";
import {
  decryptString,
  emailHash,
  encryptString,
  hmacHex,
  isPlatformCryptoConfigured,
  normalizeEmail,
  sameHex,
} from "../lib/platformCrypto.ts";
import { loadPlatformUser, userIsAdult, userIsCollege } from "../middleware/platformGuards.ts";

/**
 * College verification and platform profile (CLAUDE.md §5, §6.1).
 *
 *   GET   /api/v1/college/list             active colleges (name + domains)
 *   GET   /api/v1/college/me               tier, college, age, opt-in, nickname, interests
 *   PATCH /api/v1/college/me               { dob?, nickname?, interests?, crushOptIn? }
 *   POST  /api/v1/college/verify/start     { email } → 6-digit code to that inbox
 *   POST  /api/v1/college/verify/confirm   { code }  → tier = college
 *
 * The code is stored only as an HMAC in Redis (otp:college:{userId}) for 10
 * minutes and burns after 5 wrong tries. Only student addresses matching the
 * college's roll-number pattern are accepted, so faculty/staff and personal
 * mailboxes can never become tier "college".
 */

const OTP_TTL_S = 10 * 60;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const otpKey = (userId: string) => `otp:college:${userId}`;

const NICKNAME_RE = /^[A-Za-z0-9 _.-]{2,24}$/;
const TAG_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
const MAX_INTERESTS = 8;

export function normalizeInterests(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") return null;
    const tag = raw.trim().toLowerCase().replace(/^#/, "").replace(/\s+/g, "-");
    if (!TAG_RE.test(tag)) return null;
    if (!out.includes(tag)) out.push(tag);
  }
  return out.length > MAX_INTERESTS ? null : out;
}

/** The active college whose domain and student pattern this email matches. */
export async function findCollegeForStudentEmail(email: string) {
  const normalized = normalizeEmail(email);
  const at = normalized.lastIndexOf("@");
  if (at < 1) return { college: null, reason: "invalid" as const };
  const domain = normalized.slice(at + 1);
  const college = await College.findOne({ domains: domain, active: true }).lean();
  if (!college) return { college: null, reason: "unknown_college" as const };
  let re: RegExp;
  try {
    re = new RegExp(college.studentEmailRegex, "i");
  } catch {
    return { college: null, reason: "unknown_college" as const };
  }
  if (!re.test(normalized)) return { college: null, reason: "not_student" as const };
  return { college, reason: null };
}

function cryptoUnavailable(c: Context) {
  console.error("[college] PLATFORM_HMAC_SECRET / PLATFORM_ENC_KEY not configured");
  return c.json({ error: "College verification isn't available right now." }, 503);
}

export const listColleges = async (c: Context) => {
  const colleges = await College.find({ active: true }).select("name slug domains").sort({ name: 1 }).lean();
  return c.json({
    colleges: colleges.map((col) => ({ id: String(col._id), name: col.name, slug: col.slug, domains: col.domains })),
  });
};

/**
 * True when the user is tier "college" but their stored verification can't
 * be read with this server's PLATFORM_* keys — e.g. it was written by a
 * backend running with different keys against the same database. Such a
 * verification is unusable (their picks can't be matched), so the user is
 * asked to verify again, and verify/start lets them.
 */
export async function collegeVerificationStale(userId: string): Promise<boolean> {
  if (!isPlatformCryptoConfigured()) return false;
  const u = (await User.findById(userId).select("+collegeEmailEnc +collegeEmailHash tier collegeId").lean()) as {
    tier?: string;
    collegeId?: unknown;
    collegeEmailEnc?: string;
    collegeEmailHash?: string;
  } | null;
  if (!u || u.tier !== "college" || !u.collegeId) return false;
  if (!u.collegeEmailEnc || !u.collegeEmailHash) return true;
  try {
    return !sameHex(emailHash(decryptString(u.collegeEmailEnc)), u.collegeEmailHash);
  } catch {
    return true;
  }
}

async function profilePayload(userId: string) {
  const u = await loadPlatformUser(userId);
  if (!u) return null;
  const college = u.collegeId ? await College.findById(u.collegeId).select("name slug").lean() : null;
  const extra = (await User.findById(userId).select("collegeVerifiedAt").lean()) as { collegeVerifiedAt?: Date } | null;
  return {
    tier: u.tier ?? "open",
    college: college && userIsCollege(u) ? { id: String(college._id), name: college.name, slug: college.slug } : null,
    collegeVerifiedAt: extra?.collegeVerifiedAt ?? null,
    dobSet: !!u.dob,
    ageVerified18: userIsAdult(u),
    crushOptIn: u.crushOptIn === true,
    nickname: u.nickname ?? "",
    interests: u.interests ?? [],
    /** Verified, but the stored verification is unreadable — must verify again. */
    needsReverify: userIsCollege(u) ? await collegeVerificationStale(userId) : false,
  };
}

export const getPlatformProfile = async (c: Context) => {
  const userId = c.get("user").id as string;
  const payload = await profilePayload(userId);
  if (!payload) return c.json({ error: "User not found" }, 404);
  return c.json(payload);
};

export const updatePlatformProfile = async (c: Context) => {
  const userId = c.get("user").id as string;
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON" }, 400);
  }
  const u = await loadPlatformUser(userId);
  if (!u) return c.json({ error: "User not found" }, 404);

  const $set: Record<string, unknown> = {};

  if (body.dob !== undefined) {
    // Set once. Changing it later would let anyone retry the 18+ gate.
    if (u.dob) return c.json({ error: "Your date of birth is already set.", code: "DOB_LOCKED" }, 400);
    const dob = parseDob(body.dob);
    if (!dob) return c.json({ error: "Enter your date of birth as YYYY-MM-DD." }, 400);
    $set.dob = dob;
    $set.ageVerified18 = isAdult(dob);
  }

  if (body.nickname !== undefined) {
    if (typeof body.nickname !== "string" || !NICKNAME_RE.test(body.nickname.trim())) {
      return c.json({ error: "Nicknames are 2–24 letters, numbers, spaces, . _ or -." }, 400);
    }
    $set.nickname = body.nickname.trim();
  }

  if (body.interests !== undefined) {
    const interests = normalizeInterests(body.interests);
    if (!interests) {
      return c.json({ error: `Pick up to ${MAX_INTERESTS} interests (letters, numbers and -).` }, 400);
    }
    $set.interests = interests;
  }

  if (body.crushOptIn !== undefined) {
    if (typeof body.crushOptIn !== "boolean") return c.json({ error: "crushOptIn must be true or false" }, 400);
    if (body.crushOptIn) {
      const adult = $set.ageVerified18 !== undefined ? $set.ageVerified18 === true : userIsAdult(u);
      if (!adult) return c.json({ error: "Crush Match is only for people 18 and over.", code: "UNDER_18" }, 403);
      if (!userIsCollege(u)) {
        return c.json({ error: "Verify your college email first.", code: "COLLEGE_REQUIRED" }, 403);
      }
    }
    $set.crushOptIn = body.crushOptIn;
  }

  if (Object.keys($set).length === 0) return c.json({ error: "Nothing to update" }, 400);
  await User.updateOne({ _id: userId }, { $set });
  return c.json(await profilePayload(userId));
};

export const startCollegeVerification = async (c: Context) => {
  const userId = c.get("user").id as string;
  if (!isPlatformCryptoConfigured()) return cryptoUnavailable(c);
  let email: unknown;
  try {
    ({ email } = await c.req.json());
  } catch {
    return c.json({ error: "Invalid JSON" }, 400);
  }
  if (typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    return c.json({ error: "Enter a valid email address." }, 400);
  }
  const normalized = normalizeEmail(email);

  const u = await loadPlatformUser(userId);
  if (!u) return c.json({ error: "User not found" }, 404);
  if (userIsCollege(u) && !(await collegeVerificationStale(userId))) {
    return c.json({ error: "You're already verified.", code: "ALREADY_VERIFIED" }, 400);
  }

  const { college, reason } = await findCollegeForStudentEmail(normalized);
  if (!college) {
    if (reason === "not_student") {
      return c.json(
        { error: "Use your student email (the one with your roll number). Staff emails can't be used.", code: "NOT_STUDENT_EMAIL" },
        400,
      );
    }
    return c.json({ error: "That email isn't from a college on TheSocial yet.", code: "UNKNOWN_COLLEGE" }, 400);
  }

  const hash = emailHash(normalized);
  const holder = await User.findOne({ collegeEmailHash: hash }).select("_id").lean();
  if (holder && String(holder._id) !== userId) {
    return c.json({ error: "That college email is already linked to another account.", code: "EMAIL_TAKEN" }, 409);
  }

  const key = otpKey(userId);
  const issuedAt = Number(await redis.hget(key, "issuedAt"));
  if (issuedAt && Date.now() - issuedAt < OTP_RESEND_COOLDOWN_MS) {
    return c.json({ error: "Wait a minute before asking for another code.", code: "COOLDOWN" }, 429);
  }

  const devEcho = process.env.NODE_ENV !== "production" && process.env.COLLEGE_OTP_DEV_ECHO === "1";
  if (!isMailerConfigured() && !devEcho) {
    console.error("[college] RESEND_API_KEY / MAIL_FROM not set — cannot send verification codes");
    return c.json({ error: "Email verification isn't available right now. Please try again later." }, 503);
  }

  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  await redis
    .multi()
    .del(key)
    .hmset(key, {
      codeHash: hmacHex(`otp:${userId}:${code}`),
      emailHash: hash,
      emailEnc: encryptString(normalized),
      collegeId: String(college._id),
      attempts: "0",
      issuedAt: String(Date.now()),
    })
    .expire(key, OTP_TTL_S)
    .exec();

  if (isMailerConfigured()) {
    try {
      await sendMail({
        to: normalized,
        subject: "Your TheSocial verification code",
        text: `Your verification code is ${code}\n\nIt expires in 10 minutes. If you didn't ask for this, you can ignore this email.`,
        html:
          `<p>Your verification code is</p>` +
          `<p style="font-size:28px;font-weight:700;letter-spacing:6px">${code}</p>` +
          `<p>It expires in 10 minutes. If you didn't ask for this, you can ignore this email.</p>`,
      });
    } catch (err) {
      console.error("[college] sending the verification code failed:", (err as Error).message);
      await redis.del(key);
      return c.json({ error: "We couldn't send the email. Please try again in a minute." }, 502);
    }
  }

  return c.json({
    message: `We sent a 6-digit code to ${normalized}.`,
    college: { id: String(college._id), name: college.name },
    expiresInSeconds: OTP_TTL_S,
    ...(devEcho && !isMailerConfigured() ? { devCode: code } : {}),
  });
};

export const confirmCollegeVerification = async (c: Context) => {
  const userId = c.get("user").id as string;
  if (!isPlatformCryptoConfigured()) return cryptoUnavailable(c);
  let code: unknown;
  try {
    ({ code } = await c.req.json());
  } catch {
    return c.json({ error: "Invalid JSON" }, 400);
  }
  const invalid = () =>
    c.json({ error: "That code is invalid or has expired. Request a new one.", code: "INVALID_CODE" }, 400);
  if (typeof code !== "string" || !/^\d{6}$/.test(code.trim())) return invalid();

  const key = otpKey(userId);
  const entry = await redis.hgetall(key);
  if (!entry?.codeHash) return invalid();
  if (Number(entry.attempts ?? 0) >= OTP_MAX_ATTEMPTS) {
    await redis.del(key);
    return invalid();
  }
  if (!sameHex(entry.codeHash, hmacHex(`otp:${userId}:${code.trim()}`))) {
    const attempts = await redis.hincrby(key, "attempts", 1);
    if (attempts >= OTP_MAX_ATTEMPTS) await redis.del(key);
    return invalid();
  }
  await redis.del(key);

  if (!mongoose.Types.ObjectId.isValid(entry.collegeId)) return invalid();
  try {
    await User.updateOne(
      { _id: userId },
      {
        $set: {
          tier: "college",
          collegeId: new mongoose.Types.ObjectId(entry.collegeId),
          collegeEmailHash: entry.emailHash,
          collegeEmailEnc: entry.emailEnc,
          collegeVerifiedAt: new Date(),
        },
      },
    );
  } catch (err) {
    if ((err as { code?: number })?.code === 11000) {
      return c.json({ error: "That college email is already linked to another account.", code: "EMAIL_TAKEN" }, 409);
    }
    throw err;
  }
  return c.json(await profilePayload(userId));
};
