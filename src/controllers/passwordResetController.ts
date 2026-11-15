import type { Context } from "hono";
import { randomInt } from "node:crypto";
import argon2 from "argon2";
import User from "../models/User.ts";
import { isMailerConfigured, sendMail } from "../lib/mailer.ts";
import type { ForgotPasswordSchema, ResetPasswordSchema } from "../lib/validators.ts";

/**
 * Forgot password: email a 6-digit code, then trade code + new password.
 *
 * A code (not a link) because the mobile app has no deep-link route back
 * into a reset screen; a code works the same on web and Android.
 *
 *  - The response to /forgot-password never reveals whether an account
 *    exists (same 200 either way).
 *  - Only an argon2 hash of the code is stored; it expires after 15 minutes
 *    and is burned after 5 wrong guesses.
 *  - Google-only accounts have no password to reset; they get no code.
 */
const CODE_TTL_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;
// A new code can't be requested again within this window — stops a script
// from mail-bombing someone's inbox through this endpoint.
const RESEND_COOLDOWN_MS = 60 * 1000;

const GENERIC_SENT = {
  message: "If an account with that email exists, we've sent it a 6-digit reset code.",
};

export const requestPasswordReset = async (
  c: Context<any, any, { in: { json: ForgotPasswordSchema }; out: { json: ForgotPasswordSchema } }>,
) => {
  const { email } = c.req.valid("json");

  if (!isMailerConfigured()) {
    console.error("[passwordReset] RESEND_API_KEY / MAIL_FROM not set — cannot send reset codes");
    return c.json(
      { message: "Password reset by email isn't available right now. Please try again later." },
      503,
    );
  }

  try {
    const user = await User.findOne({ email: email.trim().toLowerCase() }).select(
      "+resetPasswordExpires",
    );
    if (
      !user ||
      user.provider !== "credentials" ||
      (user.accountStatus && user.accountStatus === "deleted")
    ) {
      return c.json(GENERIC_SENT, 200);
    }

    const lastIssuedAt = user.resetPasswordExpires
      ? user.resetPasswordExpires.getTime() - CODE_TTL_MS
      : 0;
    if (Date.now() - lastIssuedAt < RESEND_COOLDOWN_MS) {
      return c.json(GENERIC_SENT, 200);
    }

    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          resetPasswordToken: await argon2.hash(code),
          resetPasswordExpires: new Date(Date.now() + CODE_TTL_MS),
          resetPasswordAttempts: 0,
        },
      },
    );

    try {
      await sendMail({
        to: user.email,
        subject: "Your TheSocial password reset code",
        text:
          `Your password reset code is ${code}\n\n` +
          `It expires in 15 minutes. If you didn't ask to reset your password, you can ignore this email — your password won't change.`,
        html:
          `<p>Your password reset code is</p>` +
          `<p style="font-size:28px;font-weight:700;letter-spacing:6px">${code}</p>` +
          `<p>It expires in 15 minutes. If you didn't ask to reset your password, you can ignore this email — your password won't change.</p>`,
      });
    } catch (err) {
      console.error("[passwordReset] sending the code failed:", err);
      // Don't leave a live code nobody received.
      await User.updateOne(
        { _id: user._id },
        { $unset: { resetPasswordToken: 1, resetPasswordExpires: 1, resetPasswordAttempts: 1 } },
      );
      return c.json({ message: "We couldn't send the email. Please try again in a minute." }, 502);
    }

    return c.json(GENERIC_SENT, 200);
  } catch (error) {
    console.error("[passwordReset] request failed:", error);
    return c.json({ message: "Something went wrong. Please try again." }, 500);
  }
};

export const resetPassword = async (
  c: Context<any, any, { in: { json: ResetPasswordSchema }; out: { json: ResetPasswordSchema } }>,
) => {
  const { email, code, newPassword } = c.req.valid("json");
  const invalid = () =>
    c.json({ message: "That code is invalid or has expired. Request a new one.", code: "INVALID_RESET_CODE" }, 400);

  try {
    const user = await User.findOne({ email: email.trim().toLowerCase() }).select(
      "+resetPasswordToken +resetPasswordExpires +resetPasswordAttempts",
    );
    if (
      !user ||
      user.provider !== "credentials" ||
      !user.resetPasswordToken ||
      !user.resetPasswordExpires ||
      user.resetPasswordExpires.getTime() < Date.now() ||
      (user.resetPasswordAttempts ?? 0) >= MAX_ATTEMPTS
    ) {
      return invalid();
    }

    const matches = await argon2.verify(user.resetPasswordToken, code.trim()).catch(() => false);
    if (!matches) {
      // Atomic increment so parallel guesses can't each see the old count.
      await User.updateOne({ _id: user._id }, { $inc: { resetPasswordAttempts: 1 } });
      return invalid();
    }

    await User.updateOne(
      { _id: user._id },
      {
        $set: { password: await argon2.hash(newPassword) },
        $unset: { resetPasswordToken: 1, resetPasswordExpires: 1, resetPasswordAttempts: 1 },
      },
    );
    return c.json({ message: "Your password has been reset. You can sign in now." }, 200);
  } catch (error) {
    console.error("[passwordReset] reset failed:", error);
    return c.json({ message: "Something went wrong. Please try again." }, 500);
  }
};
