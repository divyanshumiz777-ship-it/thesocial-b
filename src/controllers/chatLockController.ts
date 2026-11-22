import type { Context } from "hono";
import mongoose from "mongoose";
import argon2 from "argon2";
import type { Server } from "socket.io";
import User from "../models/User.ts";
import Conversation from "../models/Conversation.ts";
import Group from "../models/Group.ts";
import redis from "../lib/redis.ts";
import { signChatLockToken, verifyChatLockToken } from "../lib/appJwt.ts";
import { loadChatLock } from "../lib/chatLock.ts";
import { accountActionSchema } from "../lib/validators.ts";
import { confirmIdentity, loadForConfirmation } from "./accountController.ts";

/**
 * Chat lock (WhatsApp-style "Locked chats").
 *
 * - The user sets a secret code (4–32 characters), stored as an argon2 hash.
 * - Locking a chat removes it from their DM/group lists and strips sender and
 *   preview from its push notifications (lib/chatLock.ts).
 * - Typing the code into the Chats search bar and pressing search calls
 *   POST /open, which returns a 10-minute token for listing and unlocking the
 *   hidden chats. Wrong guesses are capped per user (Redis); over the cap the
 *   answer is the same "no" without checking, so normal searches can't reveal
 *   whether a lock exists.
 */

const CODE_MIN = 4;
const CODE_MAX = 32;
const MAX_FAILED_ATTEMPTS = 8;
const ATTEMPT_WINDOW_S = 15 * 60;

const attemptsKey = (userId: string) => `chatlock:fail:${userId}`;

function readCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = value.trim();
  return code.length >= CODE_MIN && code.length <= CODE_MAX ? code : null;
}

async function failedAttempts(userId: string): Promise<number> {
  try {
    return Number((await redis.get(attemptsKey(userId))) ?? 0);
  } catch {
    return 0; // Redis down: argon2's cost still slows guessing.
  }
}

async function recordFailure(userId: string): Promise<void> {
  try {
    const key = attemptsKey(userId);
    const n = await redis.incr(key);
    if (n === 1) await redis.expire(key, ATTEMPT_WINDOW_S);
  } catch {
    /* best effort */
  }
}

async function clearFailures(userId: string): Promise<void> {
  await redis.del(attemptsKey(userId)).catch(() => {});
}

/** Verifies `code` against the stored hash, honouring the attempt cap. */
async function checkCode(userId: string, code: string | null): Promise<"ok" | "wrong" | "no_code"> {
  const user = await User.findById(userId).select("+chatLock.codeHash").lean<{ chatLock?: { codeHash?: string } }>();
  const hash = user?.chatLock?.codeHash;
  if (!hash) return "no_code";
  if (!code || (await failedAttempts(userId)) >= MAX_FAILED_ATTEMPTS) return "wrong";
  const ok = await argon2.verify(hash, code).catch(() => false);
  if (!ok) {
    await recordFailure(userId);
    return "wrong";
  }
  await clearFailures(userId);
  return "ok";
}

function emitChanged(c: Context, userId: string) {
  const io = c.get("io") as Server | undefined;
  io?.to(userId).emit("chat-lock:changed", {});
}

async function bodyOf(c: Context): Promise<Record<string, unknown>> {
  try {
    return (await c.req.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

// GET /api/v1/chat-lock — whether a code is set, and which chats are locked
// (the app needs the ids to keep live updates for them out of the list).
export const getChatLock = async (c: Context) => {
  const userId = c.get("user").id as string;
  const lock = await loadChatLock(userId);
  return c.json({
    enabled: lock.enabled,
    conversations: [...lock.conversations],
    groups: [...lock.groups],
  });
};

// PUT /api/v1/chat-lock/code {code, currentCode?} — set, or change (needs the current code).
export const setChatLockCode = async (c: Context) => {
  const userId = c.get("user").id as string;
  const body = await bodyOf(c);
  const code = readCode(body.code);
  if (!code) {
    return c.json({ error: `Your secret code must be ${CODE_MIN}–${CODE_MAX} characters.`, code: "INVALID_CODE" }, 400);
  }
  const existing = await User.findById(userId).select("+chatLock.codeHash").lean<{ chatLock?: { codeHash?: string } }>();
  if (existing?.chatLock?.codeHash) {
    const check = await checkCode(userId, readCode(body.currentCode));
    if (check !== "ok") {
      return c.json({ error: "Your current secret code isn't right.", code: "WRONG_CODE" }, 403);
    }
  }
  const codeHash = await argon2.hash(code);
  await User.updateOne({ _id: userId }, { $set: { "chatLock.codeHash": codeHash, "chatLock.codeSetAt": new Date() } });
  emitChanged(c, userId);
  return c.json({ enabled: true });
};

// DELETE /api/v1/chat-lock/code {code} — turn chat lock off; locked chats return to the list.
export const removeChatLock = async (c: Context) => {
  const userId = c.get("user").id as string;
  const body = await bodyOf(c);
  const check = await checkCode(userId, readCode(body.code));
  if (check === "no_code") return c.json({ enabled: false });
  if (check !== "ok") return c.json({ error: "That secret code isn't right.", code: "WRONG_CODE" }, 403);
  await User.updateOne({ _id: userId }, { $unset: { chatLock: "" } });
  emitChanged(c, userId);
  return c.json({ enabled: false });
};

// POST /api/v1/chat-lock/reset — forgot the code. Confirms the account (password,
// or email/phone for accounts without one, plus 2FA when on), then turns chat
// lock off and returns the locked chats to the list.
export const resetChatLock = async (c: Context) => {
  const userId = c.get("user").id as string;
  const parsed = accountActionSchema.safeParse(await bodyOf(c));
  if (!parsed.success) return c.json({ error: "Invalid request" }, 400);
  const user = await loadForConfirmation(userId);
  if (!user) return c.json({ error: "User not found" }, 404);
  const failure = await confirmIdentity(user, parsed.data);
  if (failure) return c.json({ error: failure.message, code: failure.code }, failure.status);
  if (user.isModified("twoFactorBackupCodes")) await user.save(); // a backup code was used up
  await User.updateOne({ _id: userId }, { $unset: { chatLock: "" } });
  await clearFailures(userId);
  emitChanged(c, userId);
  return c.json({ enabled: false });
};

// POST /api/v1/chat-lock/open {code} — the code typed into the Chats search bar.
// 200 {token} when right; otherwise 200 {token: null} (never an error, so a
// normal search that happens to be sent here reveals nothing).
export const openLockedChats = async (c: Context) => {
  const userId = c.get("user").id as string;
  const body = await bodyOf(c);
  const check = await checkCode(userId, readCode(body.code));
  if (check !== "ok") return c.json({ token: null });
  const lock = await loadChatLock(userId);
  return c.json({ token: signChatLockToken(userId, lock.version), expiresInSeconds: 600 });
};

// PUT /api/v1/chat-lock/chats/:id {kind: "dm"|"group", locked: boolean}
// Locking needs a code to be set up. Unlocking needs the X-Chat-Lock token from
// /open (it's only reachable from the locked-chats screen anyway).
export const setChatLocked = async (c: Context) => {
  const userId = c.get("user").id as string;
  const { id } = c.req.param();
  const body = await bodyOf(c);
  const kind = body.kind === "group" ? "group" : body.kind === "dm" ? "dm" : null;
  const locked = body.locked === true ? true : body.locked === false ? false : null;
  if (!kind || locked === null || !mongoose.Types.ObjectId.isValid(id)) {
    return c.json({ error: "Invalid request" }, 400);
  }

  const lock = await loadChatLock(userId);
  if (locked && !lock.enabled) {
    return c.json({ error: "Set up a secret code first.", code: "NO_CODE" }, 409);
  }
  if (!locked) {
    const token = verifyChatLockToken(c.req.header("X-Chat-Lock"));
    if (!token || token.id !== userId || token.v !== lock.version) {
      return c.json({ error: "Enter your secret code again.", code: "LOCK_TOKEN_REQUIRED" }, 403);
    }
  }

  const member =
    kind === "dm"
      ? await Conversation.exists({ _id: id, participants: userId })
      : await Group.exists({ _id: id, $or: [{ participants: userId }, { owner: userId }] });
  if (!member) return c.json({ error: "Chat not found" }, 404);

  const path = kind === "dm" ? "chatLock.conversations" : "chatLock.groups";
  const oid = new mongoose.Types.ObjectId(id);
  await User.updateOne({ _id: userId }, locked ? { $addToSet: { [path]: oid } } : { $pull: { [path]: oid } });
  emitChanged(c, userId);
  return c.json({ id, kind, locked });
};
