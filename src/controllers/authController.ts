import { Context } from "hono";
import User from "../models/User.ts";
import argon2 from "argon2";
import { Buffer } from "node:buffer";
import { uploadOnCloudinary } from "../lib/cloudinary.ts";
import { verifyTotpCode, verifyAndConsumeBackupCode } from "../lib/twoFactor.ts";
import {
  signAppJwt,
  signTwoFactorChallenge,
  verifyTwoFactorChallenge,
} from "../lib/appJwt.ts";
import {
  verifyGoogleIdToken,
  GoogleIdTokenError,
  type VerifiedGoogleIdentity,
} from "../lib/googleIdToken.ts";
import { accountStatusBlock, reactivateIfDeactivated } from "../lib/accountStatus.ts";
import {
  RegisterSchema,
  LoginSchema,
  ProviderLoginSchema,
  LinkProviderSchema,
  TwoFactorCompleteSchema,
} from "../lib/validators.ts";
import { ensureUsername, saveNewUser } from "../lib/username.ts";
import { isPlaceholderEmail } from "../lib/phoneAccount.ts";
import { isClusterWorker } from "../lib/clusterMode.ts";

export const registerUser = async (
  c: Context<
    any,
    any,
    { in: { form: RegisterSchema }; out: { form: RegisterSchema } }
  >,
) => {
  const body = c.req.valid("form");

  try {
    const existingUser = await User.findOne({ email: body.email });
    if (existingUser) {
      return c.json({ message: "User with this email already exists" }, 409);
    }

    const hashedPassword = await argon2.hash(body.password);

    const newUser = new User({
      name: body.name,
      email: body.email,
      password: hashedPassword,
      provider: "credentials",
      termsAcceptedAt: new Date(),
    });

    const profilePicFile = body.profilePic;
    if (profilePicFile && profilePicFile.size > 0) {
      const arrayBuffer = await profilePicFile.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      const cloudinaryResponse = await uploadOnCloudinary(buffer, {
        folder: "profile_pics",
      });
      if (cloudinaryResponse) {
        newUser.profilePic = cloudinaryResponse.secure_url;
      }
    }

    await saveNewUser(newUser);
    const token = signAppJwt({
      id: String(newUser._id),
      email: newUser.email,
    });
    // toObject() carried the password hash back to the client.
    return c.json({ user: toPublicAuthUser(newUser), token }, 201);
  } catch (error) {
    // Two requests for the same new email racing past the findOne above.
    if ((error as { code?: number })?.code === 11000) {
      return c.json({ message: "User with this email already exists" }, 409);
    }
    if (error instanceof Error && error.name === "ValidationError") {
      const first = Object.values(
        (error as unknown as { errors: Record<string, { message: string }> }).errors,
      )[0];
      return c.json({ message: first?.message ?? "Invalid sign-up details" }, 400);
    }
    console.error("Registration Error:", error);
    return c.json(
      { message: "Internal server error during registration" },
      500,
    );
  }
};

/**
 * Strips every credential field before a user document leaves the server.
 */
export function toPublicAuthUser(user: InstanceType<typeof User>) {
  const userObject = user.toObject();
  delete userObject.password;
  delete userObject.twoFactorSecret;
  delete userObject.twoFactorBackupCodes;
  delete userObject.resetPasswordToken;
  delete userObject.resetPasswordExpires;
  // A phone-only account's internal placeholder is not an email address.
  if (isPlaceholderEmail(userObject.email)) userObject.email = "";
  return userObject;
}

// Per-account lockout for wrong second-factor codes. The IP rate limit alone
// doesn't bound guesses against ONE account (an attacker can spread them over
// many addresses), and a 6-digit code is only a million possibilities.
const TWO_FACTOR_MAX_FAILURES = 5;
const TWO_FACTOR_LOCK_MS = 15 * 60 * 1000;
const twoFactorFailures = new Map<string, { count: number; firstAt: number }>();

function twoFactorLockedLocally(userId: string): boolean {
  const entry = twoFactorFailures.get(userId);
  if (!entry) return false;
  if (Date.now() - entry.firstAt > TWO_FACTOR_LOCK_MS) {
    twoFactorFailures.delete(userId);
    return false;
  }
  return entry.count >= TWO_FACTOR_MAX_FAILURES;
}

function recordTwoFactorResultLocally(userId: string, ok: boolean): void {
  if (ok) {
    twoFactorFailures.delete(userId);
    return;
  }
  const entry = twoFactorFailures.get(userId);
  if (!entry || Date.now() - entry.firstAt > TWO_FACTOR_LOCK_MS) {
    twoFactorFailures.set(userId, { count: 1, firstAt: Date.now() });
  } else {
    entry.count += 1;
  }
}

// With several worker processes (BACKEND_WORKERS > 1) the count lives in
// Redis: kept per process, each worker would allow its own 5 guesses. A
// Redis failure falls back to this process's count.
const twoFactorKey = (userId: string) => `2fa:fail:${userId}`;
const sharedRedis = async () => (await import("../lib/redis.ts")).default;

async function twoFactorLocked(userId: string): Promise<boolean> {
  if (!isClusterWorker) return twoFactorLockedLocally(userId);
  try {
    const redis = await sharedRedis();
    return Number(await redis.get(twoFactorKey(userId))) >= TWO_FACTOR_MAX_FAILURES;
  } catch {
    return twoFactorLockedLocally(userId);
  }
}

async function recordTwoFactorResult(userId: string, ok: boolean): Promise<void> {
  if (!isClusterWorker) return recordTwoFactorResultLocally(userId, ok);
  try {
    const redis = await sharedRedis();
    const key = twoFactorKey(userId);
    if (ok) {
      await redis.del(key);
      return;
    }
    // The window starts at the first failure, as in the local version. A
    // key left without an expiry (crash between the two calls) gets one on
    // the next failure.
    const results = await redis.multi().incr(key).pttl(key).exec();
    if (results?.[1]?.[1] === -1) await redis.pexpire(key, TWO_FACTOR_LOCK_MS);
  } catch {
    recordTwoFactorResultLocally(userId, ok);
  }
}

function twoFactorLockedResponse(c: Context) {
  return c.json(
    { message: "Too many incorrect codes. Please wait 15 minutes and try again.", code: "TWO_FACTOR_LOCKED" },
    429,
  );
}

/**
 * Checks a TOTP code, falling back to a single-use backup code (consumed on
 * success). `user` must have been loaded with +twoFactorSecret
 * +twoFactorBackupCodes. Shared by password login and /auth/2fa/complete so
 * the two paths can't drift apart.
 */
async function checkSecondFactor(
  user: InstanceType<typeof User>,
  code: string,
): Promise<boolean> {
  const userId = String(user._id);
  const totpOk = user.twoFactorSecret
    ? await verifyTotpCode(user.twoFactorSecret, code)
    : false;
  if (totpOk) {
    await recordTwoFactorResult(userId, true);
    return true;
  }

  const remainingBackupCodes = await verifyAndConsumeBackupCode(
    user.twoFactorBackupCodes ?? [],
    code,
  );
  if (remainingBackupCodes === null) {
    await recordTwoFactorResult(userId, false);
    return false;
  }
  user.twoFactorBackupCodes = remainingBackupCodes;
  await user.save();
  await recordTwoFactorResult(userId, true);
  return true;
}

function googleErrorResponse(c: Context, err: unknown) {
  if (err instanceof GoogleIdTokenError) {
    if (err.kind === "config") {
      console.error("Provider Login Error:", err.message);
      return c.json({ message: err.message }, 503);
    }
    return c.json(
      {
        message: "Google sign-in could not be verified. Please try again.",
        code: "INVALID_GOOGLE_TOKEN",
      },
      401,
    );
  }
  throw err;
}

/**
 * Google sign-in / sign-up. The ONLY identity input is a Google-signed ID
 * token (see lib/googleIdToken.ts): email and account id are read from the
 * verified token, never from the request body. The body used to be trusted
 * as-is, which let anyone mint a session for any account or register any
 * email address.
 */
export const providerLogin = async (
  c: Context<
    any,
    any,
    { in: { json: ProviderLoginSchema }; out: { json: ProviderLoginSchema } }
  >,
) => {
  const body = c.req.valid("json");

  if (body.provider !== "google") {
    return c.json({ message: `Unsupported sign-in provider: ${body.provider}` }, 400);
  }

  let identity: VerifiedGoogleIdentity;
  try {
    identity = await verifyGoogleIdToken(body.idToken);
  } catch (err) {
    return googleErrorResponse(c, err);
  }

  try {
    const existingUser = await User.findOne({ email: identity.email });

    if (existingUser) {
      if (
        existingUser.provider === "google" &&
        existingUser.providerAccountId === identity.sub
      ) {
        const blocked = accountStatusBlock(c, existingUser);
        if (blocked) return blocked;

        if (existingUser.twoFactorEnabled) {
          // First factor (Google) passed; a session is only issued once
          // /auth/2fa/complete accepts a code for this challenge.
          return c.json(
            {
              requiresTwoFactor: true,
              challengeToken: signTwoFactorChallenge(String(existingUser._id)),
            },
            200,
          );
        }

        await reactivateIfDeactivated(existingUser);
        await ensureUsername(existingUser);
        const token = signAppJwt({
          id: String(existingUser._id),
          email: existingUser.email,
        });
        return c.json({ user: toPublicAuthUser(existingUser), token }, 200);
      } else if (existingUser.provider === "credentials") {
        return c.json(
          {
            message:
              "This email is already registered with a password. Sign in with your email and password instead.",
            code: "ACCOUNT_EXISTS_WITH_PASSWORD",
          },
          409,
        );
      } else {
        return c.json(
          {
            message: `You have already signed up with ${existingUser.provider}.`,
          },
          409,
        );
      }
    } else {
      const name =
        (identity.name ?? body.name ?? "").trim() || identity.email.split("@")[0];
      const newUser = new User({
        name,
        email: identity.email,
        profilePic: identity.picture ?? body.profilePic ?? undefined,
        provider: "google",
        providerAccountId: identity.sub,
        emailVerified: true,
        termsAcceptedAt: body.acceptedTerms ? new Date() : undefined,
      });
      await saveNewUser(newUser);
      const token = signAppJwt({
        id: String(newUser._id),
        email: newUser.email,
      });
      return c.json({ user: toPublicAuthUser(newUser), token }, 201);
    }
  } catch (error) {
    console.error("Provider Login Error:", error);
    return c.json(
      { message: "Internal server error during provider login" },
      500,
    );
  }
};

/**
 * Finishes a sign-in that stopped at the second factor: trades a challenge
 * token (issued by providerLogin) plus a TOTP or backup code for a session.
 */
export const completeTwoFactorLogin = async (
  c: Context<
    any,
    any,
    { in: { json: TwoFactorCompleteSchema }; out: { json: TwoFactorCompleteSchema } }
  >,
) => {
  const body = c.req.valid("json");
  const expired = () =>
    c.json(
      {
        message: "This sign-in attempt has expired. Please sign in again.",
        code: "CHALLENGE_EXPIRED",
      },
      401,
    );

  const userId = verifyTwoFactorChallenge(body.challengeToken);
  if (!userId) return expired();

  try {
    // "+"-prefixed fields only: see loginUser's comment on select() mixing.
    const user = await User.findById(userId).select(
      "+twoFactorSecret +twoFactorBackupCodes",
    );
    if (!user || !user.twoFactorEnabled) return expired();

    const blocked = accountStatusBlock(c, user);
    if (blocked) return blocked;
    if (await twoFactorLocked(String(user._id))) return twoFactorLockedResponse(c);

    if (!(await checkSecondFactor(user, body.twoFactorCode))) {
      return c.json({ message: "Invalid two-factor code" }, 401);
    }

    await reactivateIfDeactivated(user);
    await ensureUsername(user);
    const token = signAppJwt({ id: String(user._id), email: user.email });
    return c.json({ user: toPublicAuthUser(user), token }, 200);
  } catch (error) {
    console.error("2FA Complete Error:", error);
    return c.json({ message: "Internal server error during sign-in" }, 500);
  }
};

export const linkProvider = async (
  c: Context<
    any,
    any,
    { in: { json: LinkProviderSchema }; out: { json: LinkProviderSchema } }
  >,
) => {
  const loggedInUser = c.get("user");
  if (!loggedInUser) {
    return c.json({ message: "Unauthorized" }, 401);
  }

  const body = c.req.valid("json");

  if (loggedInUser.id !== body.userId) {
    return c.json({ message: "Forbidden" }, 403);
  }
  if (body.provider !== "google") {
    return c.json({ message: `Unsupported sign-in provider: ${body.provider}` }, 400);
  }

  let identity: VerifiedGoogleIdentity;
  try {
    identity = await verifyGoogleIdToken(body.idToken);
  } catch (err) {
    return googleErrorResponse(c, err);
  }

  try {
    const userToUpdate = await User.findById(body.userId);
    if (!userToUpdate) {
      return c.json({ message: "User not found" }, 404);
    }
    // Linking a Google account registered to a different email would let
    // this account claim someone else's Google identity.
    if (userToUpdate.email !== identity.email) {
      return c.json(
        { message: "That Google account uses a different email address than this account." },
        409,
      );
    }

    userToUpdate.provider = "google";
    userToUpdate.providerAccountId = identity.sub;
    await userToUpdate.save();

    const token = signAppJwt({
      id: String(userToUpdate._id),
      email: userToUpdate.email,
    });
    return c.json({ user: toPublicAuthUser(userToUpdate), token }, 200);
  } catch (error) {
    console.error("Link Provider Error:", error);
    return c.json(
      { message: "Internal server error during account linking" },
      500,
    );
  }
};

export const loginUser = async (
  c: Context<
    any,
    any,
    { in: { json: LoginSchema }; out: { json: LoginSchema } }
  >,
) => {
  const body = c.req.valid("json");

  try {
    // Every extra field named here MUST keep its own "+" prefix. Mongoose's
    // select() treats a mix of "+hiddenField" with any plain (unprefixed)
    // field name as a full inclusion-mode projection — i.e. ONLY the named
    // fields (+ _id) come back, silently dropping every other default
    // field (provider, email, ...). That previously made `user.provider`
    // undefined here, so the very next check ("not credentials provider")
    // rejected every single login, 2FA or not, with a generic "Invalid
    // email or password" — caught via live-browser verification, not by
    // the (mocked-User) unit tests, which never exercise real projection
    // behavior. twoFactorEnabled needs no prefix at all: it's a normal
    // (non select:false) field, already present on the default projection.
    const user = await User.findOne({ email: body.email }).select(
      "+password +twoFactorSecret +twoFactorBackupCodes",
    );

    if (!user || user.provider !== "credentials" || !user.password) {
      return c.json({ message: "Invalid email or password" }, 401);
    }

    const isPasswordCorrect = await argon2.verify(user.password, body.password);

    if (!isPasswordCorrect) {
      return c.json({ message: "Invalid email or password" }, 401);
    }

    const blocked = accountStatusBlock(c, user);
    if (blocked) return blocked;

    if (user.twoFactorEnabled) {
      // Password alone is correct but not sufficient — tell the caller a
      // second factor is needed rather than logging in. A 200 here (not an
      // error status) since this isn't a failure, it's the expected next
      // step; NextAuth's authorize() (route.ts) checks this flag itself and
      // throws its own distinct error so the frontend can tell "need a
      // code" apart from "wrong password".
      if (!body.twoFactorCode) {
        return c.json({ requiresTwoFactor: true }, 200);
      }

      if (await twoFactorLocked(String(user._id))) return twoFactorLockedResponse(c);
      if (!(await checkSecondFactor(user, body.twoFactorCode))) {
        return c.json({ message: "Invalid two-factor code" }, 401);
      }
    }

    await reactivateIfDeactivated(user);
    await ensureUsername(user);
    const userObject = toPublicAuthUser(user);

    const token = signAppJwt({
      id: String(user._id),
      email: user.email,
    });
    return c.json({ user: userObject, token });
  } catch (error) {
    console.error("Login Error:", error);
    return c.json({ message: "Internal server error during login" }, 500);
  }
};

/**
 * POST /api/v1/auth/refresh — trades a still-valid session for a fresh 30-day
 * one. Sessions had no renewal at all: every user was hard-signed-out 30 days
 * after signing in, however often they used the app (and 2FA users had to dig
 * out their codes again). The app calls this at launch once its token is a
 * few days old. Re-reads the account so the new token carries the current
 * email, and authMiddleware has already refused inactive accounts.
 */
export const refreshSession = async (c: Context) => {
  const session = c.get("user") as { id?: string } | undefined;
  if (!session?.id) return c.json({ message: "Unauthorized" }, 401);
  try {
    const user = await User.findById(session.id)
      .select("email name username accountStatus")
      .lean<{ _id: unknown; email?: string; name?: string; username?: string; accountStatus?: string } | null>();
    if (!user?.email) return c.json({ message: "Unauthorized" }, 401);
    // Long-lived app sessions never pass through sign-in again — give an
    // account created before handles existed one here too.
    await ensureUsername(user);
    return c.json({ token: signAppJwt({ id: session.id, email: user.email }) }, 200);
  } catch (error) {
    console.error("refreshSession error:", error);
    return c.json({ message: "Couldn't refresh the session" }, 500);
  }
};
