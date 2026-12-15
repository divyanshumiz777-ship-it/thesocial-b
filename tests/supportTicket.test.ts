import { describe, it, expect } from "vitest";
import {
  decodeCursor,
  derivePriority,
  encodeCursor,
  parseAttachments,
  parseMessage,
  parseNewTicket,
  sanitizeContext,
  toPlainText,
  SUPPORT_LIMITS,
} from "../src/lib/supportTicket.ts";
import { isCacheSkippedPath } from "../src/lib/cachePolicy.ts";
import { SUPPORT_NOTIFICATION_MESSAGE, SUPPORT_NOTIFICATION_TITLE } from "../src/controllers/supportController.ts";

/** Pure rules for "Help & feedback" tickets (lib/supportTicket.ts). */

const cloud = process.env.CLOUDINARY_CLOUD_NAME?.trim() || "demo";
const img = (n = 1) => `https://res.cloudinary.com/${cloud}/image/upload/v1/support/shot${n}.png`;
const valid = { category: "bug", subject: "App crashes", message: "It crashes when I open a DM." };

describe("parseNewTicket", () => {
  it("accepts a valid ticket and derives nothing from the client for auth", () => {
    const r = parseNewTicket({ ...valid, context: { platform: "web", route: "/community/me?token=abc#x" } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.category).toBe("bug");
    expect(r.value.context).toEqual({ platform: "web", route: "/community/me" });
    expect(r.value.attachments).toEqual([]);
  });

  it("rejects bad categories, short or long subjects and messages", () => {
    expect(parseNewTicket({ ...valid, category: "admin" }).ok).toBe(false);
    expect(parseNewTicket({ ...valid, category: undefined }).ok).toBe(false);
    expect(parseNewTicket({ ...valid, subject: "a" }).ok).toBe(false);
    expect(parseNewTicket({ ...valid, subject: "x".repeat(SUPPORT_LIMITS.subject + 1) }).ok).toBe(false);
    expect(parseNewTicket({ ...valid, subject: "x".repeat(SUPPORT_LIMITS.subject) }).ok).toBe(true);
    expect(parseNewTicket({ ...valid, message: "short" }).ok).toBe(false);
    expect(parseNewTicket({ ...valid, message: "y".repeat(SUPPORT_LIMITS.message + 1) }).ok).toBe(false);
    expect(parseNewTicket({ ...valid, message: "y".repeat(SUPPORT_LIMITS.message) }).ok).toBe(true);
    expect(parseNewTicket({ ...valid, message: 42 }).ok).toBe(false);
    expect(parseNewTicket(null).ok).toBe(false);
  });

  it("strips HTML and control characters", () => {
    const r = parseNewTicket({
      ...valid,
      subject: "<b>Bold</b> subject\u0007",
      message: "Hello <script>alert(1)</script> there\r\n\r\n\r\n\r\nbye‮",
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.subject).toBe("Bold subject");
    expect(r.value.message).toBe("Hello alert(1) there\n\nbye");
  });

  it("only takes screenshots from our own Cloudinary image uploads", () => {
    expect(parseNewTicket({ ...valid, attachments: [img(1), img(1), img(2)] })).toMatchObject({
      ok: true,
      value: { attachments: [img(1), img(2)] },
    });
    expect(parseAttachments(["https://evil.example/x.png"]).ok).toBe(false);
    expect(parseAttachments([`https://res.cloudinary.com/${cloud}/video/upload/v1/a.mp4`]).ok).toBe(false);
    expect(parseAttachments(["http://res.cloudinary.com/x/image/upload/a.png"]).ok).toBe(false);
    expect(parseAttachments([img(1), img(2), img(3), img(4)]).ok).toBe(false);
    expect(parseAttachments("nope").ok).toBe(false);
  });
});

describe("derivePriority", () => {
  it("safety is high, bug/account normal, everything else low", () => {
    expect(derivePriority("safety")).toBe("high");
    expect(derivePriority("bug")).toBe("normal");
    expect(derivePriority("account")).toBe("normal");
    expect(derivePriority("feedback")).toBe("low");
    expect(derivePriority("feature_request")).toBe("low");
    expect(derivePriority("other")).toBe("low");
  });
});

describe("sanitizeContext", () => {
  it("keeps known fields, caps lengths, drops the rest", () => {
    const ctx = sanitizeContext({
      platform: "android",
      appVersion: "1.0.2",
      osVersion: "Android 14".padEnd(200, "x"),
      userAgent: "<i>UA</i>",
      route: "/support",
      email: "me@example.com",
      isAdmin: true,
    });
    expect(ctx).toEqual({
      platform: "android",
      appVersion: "1.0.2",
      osVersion: "Android 14".padEnd(SUPPORT_LIMITS.osVersion, "x"),
      userAgent: "UA",
      route: "/support",
    });
  });

  it("rejects unknown platforms and non-path routes", () => {
    expect(sanitizeContext({ platform: "windows", route: "https://evil.example/" })).toEqual({});
    expect(sanitizeContext({ route: "//evil.example" })).toEqual({});
    expect(sanitizeContext("nope")).toEqual({});
    expect(sanitizeContext([1])).toEqual({});
  });
});

describe("helpers", () => {
  it("parseMessage allows short replies when asked", () => {
    expect(parseMessage("ok", 1)).toEqual({ ok: true, value: "ok" });
    expect(parseMessage("   ", 1).ok).toBe(false);
  });

  it("toPlainText flattens single-line fields", () => {
    expect(toPlainText("a\nb\tc", 50)).toBe("a b c");
  });

  it("cursor round-trips and rejects junk", () => {
    const d = new Date(1_700_000_000_000);
    const id = "65a1b2c3d4e5f60718293a4b";
    expect(decodeCursor(encodeCursor(d, id))).toEqual({ createdAt: d, id });
    expect(decodeCursor("x_y")).toBeNull();
    expect(decodeCursor({ $gt: 1 })).toBeNull();
  });

  it("support GETs are never served from the response cache", () => {
    expect(isCacheSkippedPath("/api/v1/support/tickets")).toBe(true);
    expect(isCacheSkippedPath("/api/v1/support/tickets/65a1b2c3d4e5f60718293a4b")).toBe(true);
    expect(isCacheSkippedPath("/api/v1/admin/support/tickets")).toBe(true);
    expect(isCacheSkippedPath("/api/v1/admin/support/tickets/65a1b2c3d4e5f60718293a4b")).toBe(true);
  });

  it("notification text is generic (CLAUDE.md §6.7)", () => {
    expect(SUPPORT_NOTIFICATION_TITLE).toBe("New notification");
    expect(SUPPORT_NOTIFICATION_MESSAGE).toMatch(/^You have a new notification/);
  });
});
