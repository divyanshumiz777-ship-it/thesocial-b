import type { Context } from "hono";
import mongoose from "mongoose";
import User from "../models/User.ts";
import { Reel } from "../models/Reel.ts";
import { forwardIngestDocument, isChatServiceEnabled } from "./chatServiceClient.ts";

/**
 * Account lifecycle:
 *   active       normal account
 *   deactivated  user chose "Deactivate": profile + reels hidden, every
 *                session signed out; signing in again reactivates
 *   deleted      user chose "Delete": personal data erased and the account
 *                anonymized to "Deleted user" (see controllers/accountController.ts);
 *                messages/reels/comments stay, attributed to "Deleted user"
 */
export type AccountStatus = "active" | "deactivated" | "deleted";

export const DELETED_USER_NAME = "Deleted user";

/**
 * Query fragment for "accounts other people may find or interact with".
 * Documents created before accountStatus existed have no field, which $nin
 * treats as active.
 */
export const ACTIVE_ACCOUNT_FILTER = {
  accountStatus: { $nin: ["deactivated", "deleted"] },
} as const;

export function isInactiveAccount(user: { accountStatus?: string | null } | null | undefined): boolean {
  return user?.accountStatus === "deactivated" || user?.accountStatus === "deleted";
}

/** What another user sees when opening a deactivated or deleted profile. */
export function inactiveAccountResponse(c: Context, user: { accountStatus?: string | null }) {
  return user.accountStatus === "deleted"
    ? c.json({ error: "This account no longer exists.", code: "ACCOUNT_DELETED" }, 404)
    : c.json({ error: "This account isn't available right now.", code: "ACCOUNT_UNAVAILABLE" }, 404);
}

// ── Session gate ────────────────────────────────────────────────────────────
// A JWT is valid for 30 days and says nothing about the account behind it,
// so without this a deactivated account's other devices (or a deleted
// account's leftover sessions) would keep working — posting as "Deleted
// user". authMiddleware asks isSessionAccountActive() on every request; the
// answer is cached per user so this costs one indexed read per user per TTL,
// not one per request. Status changes made by THIS process update the cache
// immediately (markAccountStatus), so on a single instance a deactivate or
// delete takes effect on the very next request.
const STATUS_TTL_MS = 5 * 60 * 1000;
const MAX_CACHED = 50_000;
const statusCache = new Map<string, { status: AccountStatus; at: number }>();

export function markAccountStatus(userId: string, status: AccountStatus): void {
  statusCache.delete(userId);
  statusCache.set(userId, { status, at: Date.now() });
  if (statusCache.size > MAX_CACHED) {
    // Map iteration is insertion-ordered: drop the oldest entry.
    const oldest = statusCache.keys().next().value;
    if (oldest !== undefined) statusCache.delete(oldest);
  }
}

/** Set only with several worker processes (server.ts): tells the other
 * workers' caches about a status change made on this one. */
let broadcastStatus: ((userId: string, status: AccountStatus) => void) | null = null;
export function setAccountStatusBroadcast(fn: ((userId: string, status: AccountStatus) => void) | null): void {
  broadcastStatus = fn;
}

/** An account's status just changed: update this cache (and every other
 * worker's, when there are several). Cache fills use markAccountStatus. */
export function changeAccountStatus(userId: string, status: AccountStatus): void {
  markAccountStatus(userId, status);
  broadcastStatus?.(userId, status);
}

const pendingStatus = new Map<string, Promise<boolean>>();
export async function isSessionAccountActive(userId: string): Promise<boolean> {
  const hit = statusCache.get(userId);
  if (hit && Date.now() - hit.at < STATUS_TTL_MS) return hit.status === "active";
  if (!mongoose.Types.ObjectId.isValid(userId)) return false;
  // A dashboard opens many endpoints together on a cold session.
  let pending = pendingStatus.get(userId);
  if (!pending) {
    pending = readSessionStatus(userId).finally(() => pendingStatus.delete(userId));
    pendingStatus.set(userId, pending);
  }
  return pending;
}

async function readSessionStatus(userId: string): Promise<boolean> {
  const prior = statusCache.get(userId);
  try {
    const doc = await User.findById(userId)
      .select("accountStatus")
      .lean<{ accountStatus?: AccountStatus } | null>();
    // No document at all = the account no longer exists.
    const newer = statusCache.get(userId);
    if (newer && newer !== prior) return newer.status === "active";
    const status: AccountStatus = doc ? doc.accountStatus ?? "active" : "deleted";
    markAccountStatus(userId, status);
    return status === "active";
  } catch (err) {
    const newer = statusCache.get(userId);
    if (newer && newer !== prior) return newer.status === "active";
    // Fail open: a database hiccup must not sign every user out.
    console.error("[accountStatus] status lookup failed:", err);
    return true;
  }
}

// ── Sign-in helpers ─────────────────────────────────────────────────────────

/** Response to send when `user` may not sign in at all, else null. */
export function accountStatusBlock(
  c: Context,
  user: { accountStatus?: AccountStatus | string | null },
): Response | null {
  if (user.accountStatus === "deleted") {
    return c.json(
      { message: "This account has been deleted.", code: "ACCOUNT_DELETED" },
      401,
    );
  }
  return null;
}

/**
 * Signing in to a deactivated account reactivates it (the documented way
 * back), restoring the reels that deactivation hid.
 */
export async function reactivateIfDeactivated(user: {
  _id: unknown;
  accountStatus?: AccountStatus | string | null;
  deactivatedAt?: Date | null;
  save: () => Promise<unknown>;
  set?: (path: string, value: unknown) => unknown;
}): Promise<void> {
  if (user.accountStatus !== "deactivated") return;
  const id = String(user._id);
  user.accountStatus = "active";
  user.deactivatedAt = null;
  await user.save();
  await restoreReelsHiddenByDeactivation(id);
  changeAccountStatus(id, "active");
  // Deactivation removed the profile from the assistant's index.
  if (isChatServiceEnabled()) void forwardIngestDocument("user", id);
}

// Deactivation hides a creator's reels by marking them deleted AND tagging
// them hiddenByDeactivation — every feed, grid, comment and like path already
// filters on isDeleted, so nothing else needs to know about deactivation.
// Reactivation restores exactly the reels deactivation hid (a reel the user
// deleted themselves stays deleted).
export async function hideReelsForDeactivation(userId: string): Promise<void> {
  await Reel.updateMany(
    { creator_id: userId, isDeleted: false },
    { $set: { isDeleted: true, hiddenByDeactivation: true } },
  );
}

export async function restoreReelsHiddenByDeactivation(userId: string): Promise<void> {
  await Reel.updateMany(
    { creator_id: userId, hiddenByDeactivation: true },
    { $set: { isDeleted: false, hiddenByDeactivation: false } },
  );
}
