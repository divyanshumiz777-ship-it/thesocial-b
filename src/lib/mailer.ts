import { isPlaceholderEmail } from "./phoneAccount.ts";
/**
 * Transactional email (password-reset codes) through Resend's HTTP API —
 * one fetch, no SDK or SMTP dependency (the same zero-dependency approach the
 * FCM sender uses, see fcmPush.ts).
 *
 * Configure with:
 *   RESEND_API_KEY  an API key from resend.com
 *   MAIL_FROM       a sender on a domain verified in Resend,
 *                   e.g. "TheSocial <no-reply@thesocialapp.xyz>"
 */
const RESEND_URL = "https://api.resend.com/emails";
const SEND_TIMEOUT_MS = 10_000;

export function isMailerConfigured(): boolean {
  return !!process.env.RESEND_API_KEY && !!process.env.MAIL_FROM;
}

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export async function sendMail(message: MailMessage): Promise<void> {
  // Phone-only accounts carry an undeliverable placeholder address.
  if (isPlaceholderEmail(message.to)) return;
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.MAIL_FROM;
  if (!apiKey || !from) {
    throw new Error("Email is not configured (RESEND_API_KEY / MAIL_FROM)");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const res = await fetch(RESEND_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [message.to],
        subject: message.subject,
        text: message.text,
        ...(message.html ? { html: message.html } : {}),
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Resend responded ${res.status}: ${detail.slice(0, 300)}`);
    }
  } finally {
    clearTimeout(timer);
  }
}
