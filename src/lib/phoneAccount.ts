/**
 * Accounts created by phone sign-in have no email address, but every User
 * needs a unique email (schema + unique index). They get a private
 * placeholder on the reserved ".invalid" TLD — it can never receive mail
 * (mailer.ts skips it outright) and is never shown: API responses blank it.
 */
export const PHONE_EMAIL_DOMAIN = "phone.thesocialapp.invalid";

export function placeholderEmailFor(userId: string): string {
  return `phone-${userId}@${PHONE_EMAIL_DOMAIN}`;
}

export function isPlaceholderEmail(email: unknown): boolean {
  return typeof email === "string" && email.toLowerCase().endsWith(`@${PHONE_EMAIL_DOMAIN}`);
}

/** Digits only — "+91 98765-43210" and "919876543210" compare equal. */
export function phoneDigits(value: unknown): string {
  return typeof value === "string" ? value.replace(/\D/g, "") : "";
}

/** "+91 •••• ••3210" — enough to recognise, not to read off a screen. */
export function maskPhone(e164: string): string {
  const digits = phoneDigits(e164);
  return digits.length <= 4 ? e164 : `+${"•".repeat(Math.max(0, digits.length - 4))}${digits.slice(-4)}`;
}
