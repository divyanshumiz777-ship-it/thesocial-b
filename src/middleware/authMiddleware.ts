import { Context, Next } from "hono";
import { jwt } from "hono/jwt";
import { isSessionAccountActive } from "../lib/accountStatus.ts";

interface JwtPayload {
  id: string;
  email: string;
  iat: number;
  exp: number;
}

// Import the HMAC key once per secret. Hono still verifies each request,
// including expiry, and the account and purpose gates below still run.
let verifier: { secret: string; ready: Promise<ReturnType<typeof jwt>> } | undefined;
function sessionVerifier(secret: string) {
  if (verifier?.secret !== secret) {
    const ready = crypto.subtle.importKey(
      "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"],
    ).then(key => jwt({ secret: key, alg: "HS256" }));
    verifier = { secret, ready };
  }
  return verifier.ready;
}

export const authMiddleware = async (c: Context, next: Next) => {
  const jwtSecret = process.env.JWT_SECRET as string;

  if (!jwtSecret) {
    console.error("JWT_SECRET is not set in Hono's environment context.");
    return c.json({ message: "Internal server configuration error" }, 500);
  }

  const jwtVerifier = await sessionVerifier(jwtSecret);

  let rejectedPurpose = false;
  let inactiveAccount = false;
  // Set once the token checks pass. Everything thrown after that point comes
  // from the downstream route handler, NOT from token verification — the
  // catch below used to turn those into a 401 "Unauthorized", which the
  // mobile client counts toward its auto-sign-out (two 401s = signed out).
  let enteredHandler = false;
  try {
    await jwtVerifier(c, async () => {
      const payload = c.get("jwtPayload") as JwtPayload & { purpose?: unknown };
      // Single-purpose tokens (the 2FA challenge, the web's native-handoff
      // code) are signed with the same secret and carry an `id`, but they are
      // NOT sessions — accepting one here would let a half-finished 2FA
      // login act as a full sign-in. Only purpose-less tokens are sessions.
      if (payload.purpose !== undefined || typeof payload.id !== "string") {
        rejectedPurpose = true;
        return;
      }
      // A valid signature only proves the token was issued; a deactivated or
      // deleted account's sessions must stop working on every device.
      if (!(await isSessionAccountActive(payload.id))) {
        inactiveAccount = true;
        return;
      }
      c.set("user", payload);
      enteredHandler = true;
      await next();
    });
  } catch (error: any) {
    if (enteredHandler) throw error;
    const errorCode = error?.code;

    let message = "Unauthorized.";

    if (errorCode === "ERR_JWT_EXPIRED") {
      message = "Token has expired. Please sign in again.";
    } else if (error.message.includes("signature")) {
      message = "Invalid token signature.";
    }

    return c.json({ error: "Unauthorized", message: message }, 401);
  }
  if (rejectedPurpose) {
    return c.json({ error: "Unauthorized", message: "Unauthorized." }, 401);
  }
  if (inactiveAccount) {
    return c.json(
      { error: "Unauthorized", code: "ACCOUNT_INACTIVE", message: "This account is no longer active." },
      401,
    );
  }
};
