import { createSign } from "node:crypto";
import { PushSubscription } from "../models/PushSubscription.ts";
import type { PushPayload } from "./webPush.ts";

// Mirrors webPush.ts's isPushEnabled()/sendPushToUser() shape exactly, for
// the native (FCM) half of push delivery.
//
// Calls FCM's HTTP v1 API directly rather than depending on firebase-admin.
// That package transitively pulls in @google-cloud/firestore and
// @google-cloud/storage (~150 extra packages) purely to support Admin SDK
// features this app never uses — and installing it forced npm to
// re-resolve a wide swath of unrelated shared dependencies (down to
// mongodb's own @mongodb-js/saslprep) to older versions, breaking server
// startup entirely. This gets the same send capability with zero new
// dependencies: Node's built-in crypto module signs the standard Google
// service-account JWT bearer assertion (the same mechanism firebase-admin
// itself uses under the hood), exchanged for a short-lived OAuth2 access
// token, then POSTed straight to the FCM v1 REST endpoint.
const FIREBASE_SERVICE_ACCOUNT_JSON = process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "";

interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

export type FcmConfigStatus = "ok" | "missing" | "invalid";

let accountState: { account: ServiceAccount | null; status: FcmConfigStatus } | null = null;

/**
 * The service-account JSON, read tolerantly. It was a bare JSON.parse: a key
 * pasted into a dashboard with real line breaks (instead of the JSON's own
 * "\n" escapes), or base64-encoded, threw inside every send — and because
 * sends are fire-and-forget, that failure was silent: no notification ever
 * reached a phone and nothing said why.
 */
export function parseServiceAccount(raw: string): ServiceAccount | null {
  const text = raw.trim();
  if (!text) return null;
  const candidates = [text];
  if (!text.startsWith("{")) {
    try {
      candidates.push(Buffer.from(text, "base64").toString("utf8").trim());
    } catch {
      /* not base64 */
    }
  }
  // Real line breaks inside the private key's string -> escaped. Only inside
  // that string: a pretty-printed JSON's own line breaks are valid as-is.
  candidates.push(
    ...candidates.map((c) =>
      c.replace(/("private_key"\s*:\s*")([\s\S]*?)(")/, (_m, open: string, key: string, close: string) =>
        `${open}${key.replace(/\r?\n/g, "\\n")}${close}`,
      ),
    ),
  );
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Partial<ServiceAccount>;
      if (parsed?.project_id && parsed.client_email && parsed.private_key) {
        // A key whose newlines arrived double-escaped ("\\n") won't sign.
        const private_key = parsed.private_key.includes("\\n")
          ? parsed.private_key.replace(/\\n/g, "\n")
          : parsed.private_key;
        return { project_id: parsed.project_id, client_email: parsed.client_email, private_key };
      }
    } catch {
      /* try the next shape */
    }
  }
  return null;
}

function getServiceAccount(): ServiceAccount | null {
  if (!accountState) {
    const account = parseServiceAccount(FIREBASE_SERVICE_ACCOUNT_JSON);
    const status: FcmConfigStatus = account ? "ok" : FIREBASE_SERVICE_ACCOUNT_JSON.trim() ? "invalid" : "missing";
    accountState = { account, status };
    if (status !== "ok" && process.env.NODE_ENV !== "test") {
      console.error(
        status === "missing"
          ? "[push] FIREBASE_SERVICE_ACCOUNT_JSON is not set — Android push notifications are OFF"
          : "[push] FIREBASE_SERVICE_ACCOUNT_JSON could not be read (expected the Firebase service-account JSON) — Android push notifications are OFF",
      );
    }
  }
  return accountState.account;
}

export function fcmConfigStatus(): FcmConfigStatus {
  getServiceAccount();
  return accountState!.status;
}

export function isFcmEnabled(): boolean {
  return getServiceAccount() !== null;
}

// Say so at startup, not only on the first send nobody is watching.
getServiceAccount();

function base64url(input: Buffer | string): string {
  return (Buffer.isBuffer(input) ? input : Buffer.from(input))
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

// Standard Google service-account "self-signed JWT" bearer assertion —
// https://developers.google.com/identity/protocols/oauth2/service-account#authorizingrequests.
// Cached and reused until shortly before its 1-hour expiry.
let cachedAccessToken: { token: string; expiresAt: number } | null = null;

async function getAccessToken(account: ServiceAccount): Promise<string> {
  if (cachedAccessToken && cachedAccessToken.expiresAt > Date.now() + 60_000) {
    return cachedAccessToken.token;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = base64url(
    JSON.stringify({
      iss: account.client_email,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: "https://oauth2.googleapis.com/token",
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  );
  const signature = base64url(createSign("RSA-SHA256").update(`${header}.${body}`).sign(account.private_key));
  const assertion = `${header}.${body}.${signature}`;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  if (!res.ok) {
    throw new Error(`Failed to obtain FCM access token: ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as { access_token: string; expires_in: number };
  cachedAccessToken = { token: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return data.access_token;
}

/** What happened to ONE device's registration during a targeted send. */
export interface FcmDeviceOutcome {
  /**
   * sent: FCM accepted it. not_registered: this token isn't on the account
   * (never registered, or removed). pruned: FCM said the token is dead and
   * the row was removed. failed: FCM refused it for another reason.
   */
  status: "sent" | "not_registered" | "pruned" | "failed";
  /** FCM's error code (e.g. SENDER_ID_MISMATCH, UNREGISTERED) — never a token. */
  error?: string;
}

export interface FcmSendResult {
  configured: FcmConfigStatus;
  devices: number;
  sent: number;
  /** Dead tokens (app uninstalled / token replaced) removed during this send. */
  pruned: number;
  failed: number;
  /** Only for a send targeted at one device (`onlyToken`). */
  thisDevice?: FcmDeviceOutcome;
}

/**
 * FCM v1's most specific error code: `details[].errorCode` (UNREGISTERED,
 * SENDER_ID_MISMATCH, QUOTA_EXCEEDED, ...) when present, else the generic
 * `error.status` (NOT_FOUND, PERMISSION_DENIED, INVALID_ARGUMENT, ...).
 */
export function fcmErrorCode(errBody: any): string | undefined {
  const details: unknown = errBody?.error?.details;
  if (Array.isArray(details)) {
    for (const d of details) {
      if (d && typeof d.errorCode === "string") return d.errorCode;
    }
  }
  return typeof errBody?.error?.status === "string" ? errBody.error.status : undefined;
}

// Fire-and-forget from notificationController.createNotification, same as
// sendPushToUser — a dispatch failure (or the feature being unconfigured)
// never blocks or fails notification creation. Never throws; the result is
// for the "send a test notification" check.
//
// `onlyToken` targets one device (the Settings test from that device). The
// test used to go to every device on the account and report "sent" if ANY
// of them accepted it — so on a tablet that was never registered, the
// phone's delivery made the tablet's test say "Sent" while nothing arrived.
export async function sendFcmToUser(
  userId: string,
  payload: PushPayload,
  opts?: { onlyToken?: string; deliveryOnly?: boolean },
): Promise<FcmSendResult> {
  const result: FcmSendResult = { configured: fcmConfigStatus(), devices: 0, sent: 0, pruned: 0, failed: 0 };
  const onlyToken = opts?.onlyToken;
  const silent = opts?.deliveryOnly === true;
  if (silent && !payload.deliveryAck) return result;
  const account = getServiceAccount();
  if (!account) return result;

  try {
    const subscriptions = await PushSubscription.find({
      user: userId,
      ...(silent ? { platform: "android", backgroundDelivery: true } : { platform: { $ne: "web" } }),
      fcmToken: onlyToken ? onlyToken : { $exists: true },
    }).lean();
    result.devices = subscriptions.length;
    if (onlyToken && subscriptions.length === 0) result.thisDevice = { status: "not_registered" };
    if (subscriptions.length === 0) return result;

    const accessToken = await getAccessToken(account);

    // Calls are only worth ringing for a minute; everything else waits for
    // the phone to come back online (FCM's default is four weeks).
    const ttl = payload.ttlSeconds ? `${payload.ttlSeconds}s` : undefined;

    await Promise.all(
    subscriptions.map(async (sub) => {
      // Android auto-rendered pushes cannot attach RemoteInput. Only updated
      // clients that explicitly registered support receive a data-only message.
      const inline = sub.platform === "android" && sub.quickReply && payload.quickReply && payload.notificationId;
      const background = sub.platform === "android" && sub.backgroundDelivery && payload.deliveryAck && payload.notificationId;
      const dataOnly = silent || inline || background;
      try {
        const res = await fetch(
          `https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              message: {
                token: sub.fcmToken,
                notification: dataOnly ? undefined : { title: payload.title, body: payload.body },
                data: {
                  ...(background ? { messageAlert: "1" } : {}),
                  ...(inline ? { quickReply: "1" } : {}),
                  ...(payload.actionUrl ? { actionUrl: payload.actionUrl } : {}),
                  ...(payload.notificationId ? { notificationId: payload.notificationId } : {}),
                  ...(payload.deliveryAck?.conversationId
                    ? { ackConversationId: payload.deliveryAck.conversationId }
                    : {}),
                  ...(payload.deliveryAck?.groupId ? { ackGroupId: payload.deliveryAck.groupId } : {}),
                },
                android: {
                  priority: silent ? "normal" : "high",
                  ...(ttl ? { ttl } : {}),
                  // Sound + vibration, shown even when the app is closed.
                  notification: dataOnly ? undefined : {
                    sound: "default",
                    default_vibrate_timings: true,
                    notification_priority: "PRIORITY_HIGH",
                  },
                },
              },
            }),
          },
        );

        if (res.ok) {
          result.sent += 1;
          if (onlyToken) result.thisDevice = { status: "sent" };
          return;
        }
        const errBody: any = await res.json().catch(() => ({}));
        const code = fcmErrorCode(errBody);
        // FCM v1's documented signal that a token is dead (app
        // uninstalled, token rotated) — same pruning webPush.ts does for a
        // 404/410 Web Push response.
        if (errBody?.error?.status === "UNREGISTERED" || errBody?.error?.status === "NOT_FOUND" || code === "UNREGISTERED") {
          await PushSubscription.deleteOne({ _id: sub._id }).catch(() => {});
          result.pruned += 1;
          if (onlyToken) result.thisDevice = { status: "pruned", error: code };
        } else {
          result.failed += 1;
          if (onlyToken) result.thisDevice = { status: "failed", error: code ?? `HTTP_${res.status}` };
          console.error("FCM send failed for subscription", sub._id, res.status, code);
        }
      } catch (err) {
        result.failed += 1;
        if (onlyToken) result.thisDevice = { status: "failed", error: "NETWORK" };
        console.error("FCM send failed for subscription", sub._id, err);
      }
    }),
    );
  } catch (err) {
    // Credentials rejected, Mongo down, ... — reported, never thrown.
    result.failed = Math.max(result.failed, result.devices || 1);
    if (onlyToken && !result.thisDevice) result.thisDevice = { status: "failed", error: "SERVER_CREDENTIAL" };
    console.error("FCM send failed:", err);
  }
  return result;
}

// A muted conversation can still be delivered. No alert, preview or read
// receipt is generated, and older installations never receive this payload.
export function requestSilentDelivery(userId: string, target: { conversationId: string } | { groupId: string }) {
  return sendFcmToUser(userId, { title: "", body: "", deliveryAck: target }, { deliveryOnly: true });
}
