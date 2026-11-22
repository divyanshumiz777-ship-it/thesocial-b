import type { Context } from "hono";
import User from "../models/User.ts";
import { verifyChatLockToken } from "./appJwt.ts";

/**
 * Chat lock — shared helpers for the list endpoints and notification code.
 *
 * A locked chat is left out of the user's chat lists (DMs and groups) and its
 * push notifications carry no sender, preview or link. Its messages are still
 * served by the usual endpoints: the lock hides chats from someone holding the
 * unlocked phone, it doesn't encrypt them.
 */

export interface ChatLockState {
  /** A secret code is set. */
  enabled: boolean;
  /** codeSetAt as a number — the version chat-lock tokens are bound to. */
  version: number;
  conversations: Set<string>;
  groups: Set<string>;
}

export async function loadChatLock(userId: string): Promise<ChatLockState> {
  const user = await User.findById(userId).select("chatLock.codeSetAt chatLock.conversations chatLock.groups").lean<{
    chatLock?: { codeSetAt?: Date; conversations?: unknown[]; groups?: unknown[] };
  }>();
  const lock = user?.chatLock;
  return {
    enabled: !!lock?.codeSetAt,
    version: lock?.codeSetAt ? new Date(lock.codeSetAt).getTime() : 0,
    conversations: new Set((lock?.conversations ?? []).map(String)),
    groups: new Set((lock?.groups ?? []).map(String)),
  };
}

/**
 * Which slice of a chat list this request may see:
 *  - "unlocked" (default): everything except locked chats
 *  - "locked": ONLY the locked chats — requires `?locked=1` plus a valid
 *    X-Chat-Lock token for this user and the current code version.
 * Returns null when `?locked=1` was asked for without a valid token.
 */
export function listScope(c: Context, userId: string, lock: ChatLockState): "unlocked" | "locked" | null {
  if (c.req.query("locked") !== "1") return "unlocked";
  const token = verifyChatLockToken(c.req.header("X-Chat-Lock"));
  if (!token || token.id !== userId || !lock.enabled || token.v !== lock.version) return null;
  return "locked";
}

/** Notification text for a message in a chat the recipient has locked. */
export const LOCKED_CHAT_NOTIFICATION = { title: "TheSocial", message: "New message" } as const;
