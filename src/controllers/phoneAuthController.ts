import type { Context } from "hono";
import mongoose from "mongoose";
import User from "../models/User.ts";
import { signAppJwt, signTwoFactorChallenge } from "../lib/appJwt.ts";
import { accountStatusBlock, reactivateIfDeactivated } from "../lib/accountStatus.ts";
import { ensureUsername, saveNewUser } from "../lib/username.ts";
import { FirebaseTokenError, verifyFirebasePhoneToken } from "../lib/firebaseIdToken.ts";
import { placeholderEmailFor, maskPhone } from "../lib/phoneAccount.ts";
import { toPublicAuthUser } from "./authController.ts";
import { invalidateAfterUserUpdate } from "../lib/cacheInvalidation.ts";
import type { PhoneLoginSchema } from "../lib/validators.ts";
import { normalizeUsername, usernameError } from "../lib/usernameRules.ts";
import { suggestUsernames } from "../lib/username.ts";

/**
 * Phone number + SMS code sign-in, for any country.
 *
 * The SMS itself is sent and checked by Firebase Authentication on the
 * device (app or website). What reaches us is Firebase's ID token proving
 * the person just verified that number; we check it (lib/firebaseIdToken.ts)
 * and sign them in to the account holding that number — or create one.
 *
 * Flow:
 *   1. POST /auth/phone { idToken }
 *        existing number  -> { user, token }   (or 2FA challenge, like Google)
 *        new number       -> { needsProfile: true }
 *   2. POST /auth/phone { idToken, name, acceptedTerms: true } -> 201 { user, token }
 * The same idToken works for both calls (it stays valid ~1 hour; the server
 * requires the SMS step to be under 30 minutes old).
 */

function tokenErrorResponse(c: Context, err: unknown) {
  if (err instanceof FirebaseTokenError) {
    if (err.code === "NOT_CONFIGURED") {
      return c.json({ message: "Phone sign-in isn't available right now.", code: "PHONE_AUTH_UNAVAILABLE" }, 503);
    }
    return c.json(
      {
        message:
          err.code === "EXPIRED"
            ? "That code has expired. Request a new one and try again."
            : "We couldn't verify that phone number. Request a new code and try again.",
        code: err.code === "EXPIRED" ? "PHONE_VERIFICATION_EXPIRED" : "PHONE_VERIFICATION_INVALID",
      },
      401,
    );
  }
  console.error("Phone verification failed:", err);
  return c.json({ message: "We couldn't verify that phone number right now. Please try again." }, 503);
}

export const phoneLogin = async (
  c: Context<any, any, { in: { json: PhoneLoginSchema }; out: { json: PhoneLoginSchema } }>,
) => {
  const body = c.req.valid("json");
  let identity;
  try {
    identity = await verifyFirebasePhoneToken(body.idToken);
  } catch (err) {
    return tokenErrorResponse(c, err);
  }

  try {
    const existing = await User.findOne({ phoneNumber: identity.phoneNumber });
    if (existing) {
      const blocked = accountStatusBlock(c, existing);
      if (blocked) return blocked;
      if (existing.twoFactorEnabled) {
        // The phone proves the first factor; a session is only issued once
        // /auth/2fa/complete accepts an authenticator or backup code.
        return c.json(
          { requiresTwoFactor: true, challengeToken: signTwoFactorChallenge(String(existing._id)) },
          200,
        );
      }
      await reactivateIfDeactivated(existing);
      await ensureUsername(existing);
      const token = signAppJwt({ id: String(existing._id), email: existing.email });
      return c.json({ user: toPublicAuthUser(existing), token }, 200);
    }

    // New number: the client collects a display name and the Terms consent,
    // then calls again with the same token.
    const name = body.name?.trim();
    if (!name || body.acceptedTerms !== true) {
      return c.json({ needsProfile: true, phoneNumber: maskPhone(identity.phoneNumber) }, 200);
    }

    // A handle they picked on the sign-up form, if it's valid and still free;
    // otherwise the model assigns one from their name.
    let username: string | undefined;
    if (body.username?.trim()) {
      const wanted = normalizeUsername(body.username);
      const reason = usernameError(wanted);
      if (reason) return c.json({ message: reason, code: "USERNAME_INVALID" }, 400);
      if (await User.exists({ username: wanted })) {
        return c.json(
          { message: "That username is taken.", code: "USERNAME_TAKEN", suggestions: await suggestUsernames(wanted) },
          409,
        );
      }
      username = wanted;
    }

    const _id = new mongoose.Types.ObjectId();
    const user = new User({
      _id,
      name: name.slice(0, 50),
      email: placeholderEmailFor(String(_id)),
      provider: "phone",
      providerAccountId: identity.uid,
      phoneNumber: identity.phoneNumber,
      phoneVerifiedAt: new Date(identity.authTime * 1000),
      termsAcceptedAt: new Date(),
      ...(username ? { username } : {}),
    });
    try {
      await saveNewUser(user);
    } catch (err) {
      // Two sign-ups for the same number racing past the findOne above.
      if ((err as { code?: number })?.code === 11000) {
        return c.json({ message: "This number was just registered. Sign in again.", code: "PHONE_TAKEN" }, 409);
      }
      throw err;
    }
    const token = signAppJwt({ id: String(user._id), email: user.email });
    return c.json({ user: toPublicAuthUser(user), token }, 201);
  } catch (error) {
    console.error("Phone login error:", error);
    return c.json({ message: "Couldn't sign you in right now. Please try again." }, 500);
  }
};

/**
 * POST /user/phone { idToken } — add (or change) the phone number on the
 * signed-in account, so it can also be used to sign in. The number must have
 * just been verified by SMS, and can belong to only one account.
 */
export const linkPhone = async (c: Context) => {
  const { id } = c.get("user");
  let body: { idToken?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Send { idToken }" }, 400);
  }
  let identity;
  try {
    identity = await verifyFirebasePhoneToken(body?.idToken);
  } catch (err) {
    return tokenErrorResponse(c, err);
  }
  try {
    const holder = await User.findOne({ phoneNumber: identity.phoneNumber }).select("_id").lean<{ _id: unknown } | null>();
    if (holder && String(holder._id) !== id) {
      return c.json(
        { error: "That number is already used by another TheSocial account.", code: "PHONE_TAKEN" },
        409,
      );
    }
    await User.updateOne(
      { _id: id },
      { $set: { phoneNumber: identity.phoneNumber, phoneVerifiedAt: new Date(identity.authTime * 1000) } },
    );
    await invalidateAfterUserUpdate(id);
    return c.json({ phoneNumber: identity.phoneNumber }, 200);
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) {
      return c.json({ error: "That number is already used by another TheSocial account.", code: "PHONE_TAKEN" }, 409);
    }
    console.error("Link phone error:", error);
    return c.json({ error: "Couldn't add that number right now." }, 500);
  }
};

/**
 * DELETE /user/phone — remove the number. Not allowed when it's the only way
 * to sign in (an account created by phone).
 */
export const unlinkPhone = async (c: Context) => {
  const { id } = c.get("user");
  try {
    const user = await User.findById(id).select("provider phoneNumber");
    if (!user) return c.json({ error: "User not found" }, 404);
    if (user.provider === "phone") {
      return c.json(
        { error: "Your phone number is how you sign in, so it can't be removed.", code: "PHONE_IS_SIGN_IN" },
        400,
      );
    }
    await User.updateOne({ _id: id }, { $unset: { phoneNumber: 1, phoneVerifiedAt: 1 } });
    await invalidateAfterUserUpdate(id);
    return c.json({ phoneNumber: null }, 200);
  } catch (error) {
    console.error("Unlink phone error:", error);
    return c.json({ error: "Couldn't remove the number right now." }, 500);
  }
};
