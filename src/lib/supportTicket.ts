import { isOwnCloudinaryUrl } from "./cloudinary.ts";

/**
 * Input rules for support tickets ("Help & feedback"). Pure functions only, so
 * the controller and the tests share one definition of what a valid ticket is.
 *
 * Everything here is user-supplied and only ever DISPLAYED as plain text, so
 * it is reduced to plain text on the way in: no HTML, no control characters.
 * The context block (platform, versions, route) is descriptive only and is
 * never used for any access decision.
 */

export const SUPPORT_CATEGORIES = ["bug", "feedback", "feature_request", "account", "safety", "other"] as const;
export const SUPPORT_STATUSES = ["open", "in_progress", "resolved", "closed"] as const;
export const SUPPORT_PRIORITIES = ["low", "normal", "high"] as const;
export const SUPPORT_PLATFORMS = ["web", "android", "ios"] as const;

export type SupportCategory = (typeof SUPPORT_CATEGORIES)[number];
export type SupportStatus = (typeof SUPPORT_STATUSES)[number];
export type SupportPriority = (typeof SUPPORT_PRIORITIES)[number];
export type SupportPlatform = (typeof SUPPORT_PLATFORMS)[number];

export const SUPPORT_LIMITS = {
  subject: 120,
  message: 4000,
  subjectMin: 3,
  messageMin: 10,
  attachments: 3,
  replies: 200,
  appVersion: 32,
  osVersion: 64,
  userAgent: 256,
  route: 200,
} as const;

/** 5 new tickets per user per hour; 30 replies per user per hour. */
export const SUPPORT_CREATE_LIMIT = { windowMs: 60 * 60 * 1000, max: 5 } as const;
export const SUPPORT_REPLY_LIMIT = { windowMs: 60 * 60 * 1000, max: 30 } as const;

export function derivePriority(category: SupportCategory): SupportPriority {
  if (category === "safety") return "high";
  if (category === "bug" || category === "account") return "normal";
  return "low";
}

export function isSupportCategory(v: unknown): v is SupportCategory {
  return typeof v === "string" && (SUPPORT_CATEGORIES as readonly string[]).includes(v);
}
export function isSupportStatus(v: unknown): v is SupportStatus {
  return typeof v === "string" && (SUPPORT_STATUSES as readonly string[]).includes(v);
}
export function isSupportPriority(v: unknown): v is SupportPriority {
  return typeof v === "string" && (SUPPORT_PRIORITIES as readonly string[]).includes(v);
}

// C0 controls except \t and \n, DEL, C1 controls, and bidi overrides (which
// can make a ticket read differently from what was typed).
const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F‪-‮⁦-⁩]/g;
const HTML_TAG = /<\/?[a-zA-Z!][^<>]*>/g;

/**
 * Plain text, at most `max` characters: CRLF → LF, control characters and
 * HTML tags removed, runs of 3+ blank lines collapsed, trimmed. Non-strings
 * become "".
 */
export function toPlainText(raw: unknown, max: number, opts: { multiline?: boolean } = {}): string {
  if (typeof raw !== "string") return "";
  let s = raw.replace(/\r\n?/g, "\n");
  if (!opts.multiline) s = s.replace(/[\n\t]+/g, " ");
  s = s.replace(CONTROL_CHARS, "");
  // Twice: removing one tag can join the halves of another ("<<b>script>").
  s = s.replace(HTML_TAG, "").replace(HTML_TAG, "");
  s = s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
  s = s.trim();
  return s.length > max ? s.slice(0, max).trimEnd() : s;
}

export interface SupportContext {
  platform?: SupportPlatform;
  appVersion?: string;
  osVersion?: string;
  userAgent?: string;
  route?: string;
}

/**
 * Keep only the known, length-capped context fields. `route` keeps the path
 * only: query strings and fragments can carry tokens or ids the user never
 * meant to send.
 */
export function sanitizeContext(raw: unknown): SupportContext {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const r = raw as Record<string, unknown>;
  const out: SupportContext = {};
  if (typeof r.platform === "string" && (SUPPORT_PLATFORMS as readonly string[]).includes(r.platform)) {
    out.platform = r.platform as SupportPlatform;
  }
  const appVersion = toPlainText(r.appVersion, SUPPORT_LIMITS.appVersion);
  if (appVersion) out.appVersion = appVersion;
  const osVersion = toPlainText(r.osVersion, SUPPORT_LIMITS.osVersion);
  if (osVersion) out.osVersion = osVersion;
  const userAgent = toPlainText(r.userAgent, SUPPORT_LIMITS.userAgent);
  if (userAgent) out.userAgent = userAgent;
  if (typeof r.route === "string") {
    const path = r.route.split(/[?#]/, 1)[0] ?? "";
    const route = toPlainText(path, SUPPORT_LIMITS.route);
    if (route.startsWith("/") && !route.startsWith("//")) out.route = route;
  }
  return out;
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** Screenshot URLs: our own Cloudinary image uploads only, deduplicated. */
export function parseAttachments(raw: unknown): ParseResult<string[]> {
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  if (!Array.isArray(raw)) return { ok: false, error: "attachments must be a list of image URLs" };
  if (raw.length > SUPPORT_LIMITS.attachments) {
    return { ok: false, error: `At most ${SUPPORT_LIMITS.attachments} screenshots` };
  }
  const urls: string[] = [];
  for (const item of raw) {
    if (!isOwnCloudinaryUrl(item, ["image"])) {
      return { ok: false, error: "Screenshots must be images uploaded through the app" };
    }
    if (!urls.includes(item as string)) urls.push(item as string);
  }
  return { ok: true, value: urls };
}

export interface NewTicketInput {
  category: SupportCategory;
  subject: string;
  message: string;
  context: SupportContext;
  attachments: string[];
}

export function parseNewTicket(body: unknown): ParseResult<NewTicketInput> {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (!isSupportCategory(b.category)) {
    return { ok: false, error: `category must be one of: ${SUPPORT_CATEGORIES.join(", ")}` };
  }
  if (typeof b.subject !== "string" || b.subject.length > SUPPORT_LIMITS.subject * 2) {
    return { ok: false, error: `Subject must be at most ${SUPPORT_LIMITS.subject} characters` };
  }
  const subject = toPlainText(b.subject, Number.MAX_SAFE_INTEGER);
  if (subject.length < SUPPORT_LIMITS.subjectMin) return { ok: false, error: "Add a short subject" };
  if (subject.length > SUPPORT_LIMITS.subject) {
    return { ok: false, error: `Subject must be at most ${SUPPORT_LIMITS.subject} characters` };
  }
  const message = parseMessage(b.message);
  if (!message.ok) return message;
  const attachments = parseAttachments(b.attachments);
  if (!attachments.ok) return attachments;
  return {
    ok: true,
    value: {
      category: b.category,
      subject,
      message: message.value,
      context: sanitizeContext(b.context),
      attachments: attachments.value,
    },
  };
}

/** A ticket body or a reply: plain text, 1..4000 characters after cleaning. */
export function parseMessage(raw: unknown, minLength: number = SUPPORT_LIMITS.messageMin): ParseResult<string> {
  // Raw-length guard first, so a 2 MB string isn't regex-scanned.
  if (typeof raw !== "string" || raw.length > SUPPORT_LIMITS.message * 2) {
    return { ok: false, error: `Message must be at most ${SUPPORT_LIMITS.message} characters` };
  }
  const message = toPlainText(raw, Number.MAX_SAFE_INTEGER, { multiline: true });
  if (message.length < minLength) {
    return {
      ok: false,
      error: minLength > 1 ? `Tell us a bit more (at least ${minLength} characters)` : "Write a message",
    };
  }
  if (message.length > SUPPORT_LIMITS.message) {
    return { ok: false, error: `Message must be at most ${SUPPORT_LIMITS.message} characters` };
  }
  return { ok: true, value: message };
}

/** Opaque list cursor: "<createdAt ms>_<id>" of the last item on the page. */
export function encodeCursor(createdAt: Date, id: string): string {
  return `${createdAt.getTime()}_${id}`;
}

export function decodeCursor(raw: unknown): { createdAt: Date; id: string } | null {
  if (typeof raw !== "string") return null;
  const m = /^(\d{1,15})_([a-f0-9]{24})$/.exec(raw);
  if (!m) return null;
  return { createdAt: new Date(Number(m[1])), id: m[2] };
}
