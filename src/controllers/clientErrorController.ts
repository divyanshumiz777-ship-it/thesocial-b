import type { Context } from "hono";
import { verify } from "hono/jwt";
import mongoose from "mongoose";
import { ClientError } from "../models/ClientError.ts";

const MAX_REPORTS_PER_HOUR = 300;

const clip = (v: unknown, max: number): string | undefined =>
  typeof v === "string" && v.length > 0 ? v.slice(0, max) : undefined;

/**
 * POST /api/v1/client-errors — fire-and-forget crash reports from the apps.
 * Public (a crash can happen before or during sign-in); the reporter is
 * attached only when a valid session token comes with it. Always answers
 * 204 so a reporting failure can never cascade into another error.
 */
export const reportClientError = async (c: Context) => {
  try {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const message = clip(body.message, 1000);
    if (!message) return c.body(null, 204);

    let userId: string | undefined;
    const auth = c.req.header("Authorization");
    if (auth?.startsWith("Bearer ")) {
      try {
        const payload = (await verify(auth.slice(7), process.env.JWT_SECRET as string, "HS256")) as {
          id?: string;
          purpose?: unknown;
        };
        if (payload.purpose === undefined && payload.id && mongoose.Types.ObjectId.isValid(payload.id)) {
          userId = payload.id;
        }
      } catch {
        // anonymous report
      }
    }

    // The route is public, so its storage is bounded: identical messages are
    // stored once per 10 minutes (a crash loop on many devices is one row,
    // not thousands — the index on {message, createdAt} serves this), and at
    // most MAX_REPORTS_PER_HOUR rows are written in total.
    const since = new Date(Date.now() - 10 * 60 * 1000);
    const [duplicate, recentCount] = await Promise.all([
      ClientError.exists({ message, createdAt: { $gte: since } }),
      ClientError.countDocuments({ createdAt: { $gte: new Date(Date.now() - 60 * 60 * 1000) } }),
    ]);
    if (duplicate || recentCount >= MAX_REPORTS_PER_HOUR) return c.body(null, 204);

    await ClientError.create({
      user: userId,
      platform: clip(body.platform, 20) ?? "unknown",
      appVersion: clip(body.appVersion, 40),
      osVersion: clip(body.osVersion, 40),
      message,
      stack: clip(body.stack, 4000),
      componentStack: clip(body.componentStack, 2000),
      route: clip(body.route, 300),
      fatal: body.fatal === true,
    });
    console.error(`[client-error] ${body.fatal === true ? "FATAL " : ""}${clip(body.platform, 20)} ${clip(body.appVersion, 40) ?? ""}: ${message}`);
  } catch (err) {
    console.error("[client-error] could not store report:", err);
  }
  return c.body(null, 204);
};
