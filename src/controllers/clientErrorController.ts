import type { Context } from "hono";
import { verify } from "hono/jwt";
import mongoose from "mongoose";
import { ClientError } from "../models/ClientError.ts";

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

    await ClientError.create({
      user: userId,
      platform: clip(body.platform, 20) ?? "unknown",
      appVersion: clip(body.appVersion, 40),
      osVersion: clip(body.osVersion, 40),
      message,
      stack: clip(body.stack, 8000),
      componentStack: clip(body.componentStack, 8000),
      route: clip(body.route, 300),
      fatal: body.fatal === true,
    });
    console.error(`[client-error] ${body.fatal === true ? "FATAL " : ""}${clip(body.platform, 20)} ${clip(body.appVersion, 40) ?? ""}: ${message}`);
  } catch (err) {
    console.error("[client-error] could not store report:", err);
  }
  return c.body(null, 204);
};
