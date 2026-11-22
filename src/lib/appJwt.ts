import jwt from "jsonwebtoken";

// Historically, only the Next.js frontend minted this token (see
// frontend/lib/authOptions.ts's jwt callback: jwt.sign({id, email, role},
// JWT_SECRET, {expiresIn: "30d"})) — the backend only ever VERIFIED it via
// authMiddleware.ts. A standalone native client has no Next.js layer to do
// that minting for it, so the backend now issues the exact same token
// shape/secret/expiry itself. Both issuers producing an identical shape
// means authMiddleware doesn't care which one signed a given token.
// `role` is intentionally not part of this payload: the User model has no
// plain string role field (only `roles: ObjectId[]`, references into a
// separate per-server Role model) — frontend/lib/authOptions.ts's identical
// `token.role = user.role` has always silently evaluated to undefined for
// this same reason. Not fixing that pre-existing web-layer no-op here;
// admin/permission checks in this backend are done by email (see
// backend/src/lib/admin.ts's isAdminEmail) or by per-server Role documents,
// never by a JWT-embedded role string.
export interface AppJwtPayload {
  id: string;
  email: string;
}

export function signAppJwt(payload: AppJwtPayload): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("JWT_SECRET is not set");
  }
  return jwt.sign(payload, secret, { expiresIn: "30d" });
}

// ── Second-factor challenge ─────────────────────────────────────────────────
// A Google sign-in proves the first factor with a Google ID token, but a user
// with 2FA enabled must still enter their code. Rather than making the client
// re-run the whole Google flow (or keep the ID token around), the backend
// hands back this short-lived, single-purpose token; /auth/2fa/complete
// trades it plus a valid code for a real session. The `purpose` tag means it
// can never be accepted where a session token is expected — authMiddleware
// rejects any token carrying a purpose (see authMiddleware.ts).
const TWO_FACTOR_CHALLENGE_PURPOSE = "2fa-challenge";
const TWO_FACTOR_CHALLENGE_TTL = "10m";

export function signTwoFactorChallenge(userId: string): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is not set");
  return jwt.sign({ purpose: TWO_FACTOR_CHALLENGE_PURPOSE, id: userId }, secret, {
    expiresIn: TWO_FACTOR_CHALLENGE_TTL,
  });
}

/** Returns the user id the challenge was issued for, or null if invalid/expired. */
export function verifyTwoFactorChallenge(token: string): string | null {
  const secret = process.env.JWT_SECRET;
  if (!secret) return null;
  try {
    const payload = jwt.verify(token, secret, { algorithms: ["HS256"] });
    if (typeof payload === "string") return null;
    if (payload.purpose !== TWO_FACTOR_CHALLENGE_PURPOSE || typeof payload.id !== "string") return null;
    return payload.id;
  } catch {
    return null;
  }
}

// ── Chat-lock access ────────────────────────────────────────────────────────
// Issued by POST /chat-lock/open when the secret code is typed into the Chats
// search bar; lists and unlocks the hidden chats for a few minutes without
// re-sending the code. `v` is the code's version (codeSetAt), so changing or
// resetting the code invalidates every token issued for the old one. Like the
// 2FA challenge, the purpose tag keeps it from ever working as a session.
const CHAT_LOCK_PURPOSE = "chat-lock";
const CHAT_LOCK_TTL = "10m";

export function signChatLockToken(userId: string, version: number): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is not set");
  return jwt.sign({ purpose: CHAT_LOCK_PURPOSE, id: userId, v: version }, secret, {
    expiresIn: CHAT_LOCK_TTL,
  });
}

/** The user id and code version the token was issued for, or null if invalid/expired. */
export function verifyChatLockToken(token: string | undefined | null): { id: string; v: number } | null {
  const secret = process.env.JWT_SECRET;
  if (!secret || !token) return null;
  try {
    const payload = jwt.verify(token, secret, { algorithms: ["HS256"] });
    if (typeof payload === "string") return null;
    if (payload.purpose !== CHAT_LOCK_PURPOSE || typeof payload.id !== "string" || typeof payload.v !== "number") {
      return null;
    }
    return { id: payload.id, v: payload.v };
  } catch {
    return null;
  }
}
