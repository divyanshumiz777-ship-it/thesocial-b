import type { Model } from "mongoose";
import User from "../models/User.ts";
import {
  usernameBaseFromName,
  usernameCandidates,
  fallbackUsername,
  isValidUsername,
  USERNAME_MAX,
} from "./usernameRules.ts";

/** Users without a handle yet: field missing, null or empty. */
export const NO_USERNAME_FILTER = {
  $or: [{ username: { $exists: false } }, { username: null }, { username: "" }],
};

/** The first of `candidates` nobody holds, or null if all are taken. */
export async function firstFreeUsername(
  model: Model<any>,
  candidates: string[],
): Promise<string | null> {
  if (candidates.length === 0) return null;
  const taken = new Set(
    (await model.find({ username: { $in: candidates } }).distinct("username")) as string[],
  );
  return candidates.find((c) => !taken.has(c)) ?? null;
}

/**
 * A free handle based on `name`. Two rounds of candidates, then the
 * id-derived fallback, which can't realistically collide.
 */
export async function generateUniqueUsername(
  name: unknown,
  id: unknown,
  model: Model<any> = User,
): Promise<string> {
  const base = usernameBaseFromName(name);
  for (let round = 0; round < 2; round++) {
    const free = await firstFreeUsername(model, usernameCandidates(base, 8));
    if (free) return free;
  }
  return fallbackUsername(id);
}

/** Up to `count` free alternatives to a handle someone asked for. */
export async function suggestUsernames(wanted: string, count = 3): Promise<string[]> {
  const base = wanted.slice(0, USERNAME_MAX - 5) || "user";
  const candidates = usernameCandidates(base, count * 4).filter((c) => c !== wanted && isValidUsername(c));
  const taken = new Set(
    (await User.find({ username: { $in: candidates } }).distinct("username")) as string[],
  );
  return candidates.filter((c) => !taken.has(c)).slice(0, count);
}

export function isDuplicateUsernameError(err: unknown): boolean {
  const e = err as { code?: number; keyPattern?: Record<string, unknown>; message?: string };
  return e?.code === 11000 && (!!e.keyPattern?.username || /username/.test(e.message ?? ""));
}

/**
 * Saves a brand-new user document. The User model's save hook gives it a
 * handle; if another sign-up grabbed the same one in the same instant, the
 * unique index rejects it — clear the handle and save once more so the hook
 * picks another, rather than failing the sign-up.
 */
export async function saveNewUser(doc: { username?: string; save: () => Promise<unknown> }): Promise<void> {
  try {
    await doc.save();
  } catch (err) {
    if (!isDuplicateUsernameError(err)) throw err;
    doc.username = undefined;
    await doc.save();
  }
}

/**
 * Gives an existing account a handle if it has none (accounts created
 * before handles were assigned at sign-up). Conditional on the handle still
 * being missing, so it never overwrites one, and safe to call on every
 * sign-in. Never throws — a failure just leaves the account as it was.
 */
export async function ensureUsername(user: {
  _id: unknown;
  name?: string;
  username?: string | null;
  accountStatus?: string;
}): Promise<string | null> {
  if (user.username) return user.username;
  if (user.accountStatus === "deleted") return null;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const username = await generateUniqueUsername(user.name, user._id);
      try {
        const res = await User.updateOne(
          { _id: user._id, ...NO_USERNAME_FILTER },
          { $set: { username } },
        );
        if (res.modifiedCount === 1) {
          user.username = username;
          return username;
        }
        return null; // someone else assigned one meanwhile
      } catch (err) {
        if (!isDuplicateUsernameError(err)) throw err;
      }
    }
  } catch (err) {
    console.error("[username] could not assign a username:", err);
  }
  return null;
}
