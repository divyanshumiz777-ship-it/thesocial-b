import type { Context, Next } from "hono";
import mongoose from "mongoose";
import User from "../models/User.ts";
import { isAdult } from "../lib/age.ts";

/**
 * Access guards for the college platform (CLAUDE.md §5). Mount after
 * authMiddleware. The JWT carries only the user id; tier, age, college and
 * opt-in are read fresh from the database on every request, so a change
 * (e.g. a verified college email) applies immediately and the client can
 * never assert any of them (§12.1).
 */
export interface PlatformUser {
  _id: mongoose.Types.ObjectId;
  name: string;
  dob?: Date;
  ageVerified18?: boolean;
  tier?: "open" | "college";
  collegeId?: mongoose.Types.ObjectId;
  crushOptIn?: boolean;
  nickname?: string;
  interests?: string[];
  blockedUsers?: mongoose.Types.ObjectId[];
  friends?: mongoose.Types.ObjectId[];
  accountStatus?: string;
}

export const PLATFORM_USER_FIELDS =
  "name dob ageVerified18 tier collegeId crushOptIn nickname interests blockedUsers friends accountStatus";

export async function loadPlatformUser(userId: string): Promise<PlatformUser | null> {
  if (!mongoose.Types.ObjectId.isValid(userId)) return null;
  return (await User.findById(userId).select(PLATFORM_USER_FIELDS).lean()) as PlatformUser | null;
}

/** True only when the stored DOB says 18+ (the flag alone is not trusted). */
export function userIsAdult(u: Pick<PlatformUser, "dob" | "ageVerified18"> | null | undefined): boolean {
  return !!u && u.ageVerified18 === true && isAdult(u.dob ? new Date(u.dob) : null);
}

export function userIsCollege(u: Pick<PlatformUser, "tier" | "collegeId"> | null | undefined): boolean {
  return !!u && u.tier === "college" && !!u.collegeId;
}

async function ensureLoaded(c: Context): Promise<PlatformUser | null> {
  const cached = c.get("platformUser") as PlatformUser | undefined;
  if (cached) return cached;
  const id = (c.get("user") as { id?: string } | undefined)?.id;
  if (!id) return null;
  const u = await loadPlatformUser(id);
  if (u) c.set("platformUser", u);
  return u;
}

export const requireAdult = async (c: Context, next: Next) => {
  const u = await ensureLoaded(c);
  if (!u) return c.json({ error: "Unauthorized" }, 401);
  if (!u.dob) {
    return c.json({ error: "Add your date of birth to use this.", code: "DOB_REQUIRED" }, 403);
  }
  if (!userIsAdult(u)) {
    return c.json({ error: "This is only for people 18 and over.", code: "UNDER_18" }, 403);
  }
  await next();
};

export const requireCollege = async (c: Context, next: Next) => {
  const u = await ensureLoaded(c);
  if (!u) return c.json({ error: "Unauthorized" }, 401);
  if (!userIsCollege(u)) {
    return c.json({ error: "Verify your college email to use this.", code: "COLLEGE_REQUIRED" }, 403);
  }
  // A route that names a college must name the user's own.
  const requested = c.req.param("collegeId") ?? c.req.query("collegeId");
  if (requested && requested !== String(u.collegeId)) {
    return c.json({ error: "That's not your college.", code: "WRONG_COLLEGE" }, 403);
  }
  await next();
};

export const requireCrushOptIn = async (c: Context, next: Next) => {
  const u = await ensureLoaded(c);
  if (!u) return c.json({ error: "Unauthorized" }, 401);
  if (u.crushOptIn !== true) {
    return c.json({ error: "Turn on Crush Match first.", code: "CRUSH_OPT_IN_REQUIRED" }, 403);
  }
  await next();
};
