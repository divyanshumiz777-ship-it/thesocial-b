import { Context } from "hono";
import { PushSubscription } from "../models/PushSubscription.ts";
import { getVapidPublicKey, isPushEnabled } from "../lib/webPush.ts";
import { isFcmEnabled, sendFcmToUser } from "../lib/fcmPush.ts";

// Public — the frontend needs this before the user is necessarily even
// signed in to decide whether to show a "enable notifications" prompt, and
// a VAPID public key is not sensitive (it's sent to every browser's push
// service on every subscribe call regardless).
export const getPushConfig = async (c: Context) => {
  // `fcm`: whether Android push can be sent at all (server credential) —
  // a yes/no only, so a missing or unreadable key is visible from outside.
  return c.json({ enabled: isPushEnabled(), publicKey: getVapidPublicKey(), fcm: isFcmEnabled() });
};

/**
 * POST /api/v1/push/test — sends the caller a test notification on every
 * phone registered to their account and says what happened, so "I'm not
 * getting notifications" can be answered from the app itself: server not
 * set up, no phone registered, sent, or the phone's registration was dead.
 */
//
// With `{ fcmToken }` in the body (the app sends its own token) only THAT
// device is pushed to and `thisDevice` says what happened to it; the
// account-wide answer let a phone's delivery stand in for an unregistered
// tablet. `accountDevices` is how many devices the account has in total.
export const sendTestPush = async (c: Context) => {
  const user = c.get("user");
  const body = await c.req.json().catch(() => ({}));
  const rawToken = (body as { fcmToken?: unknown })?.fcmToken;
  const onlyToken =
    typeof rawToken === "string" && rawToken.length > 0 && rawToken.length <= 4096 ? rawToken : undefined;
  const payload = {
    title: "TheSocial",
    body: "Test notification — notifications are working on this device.",
    actionUrl: "/",
    ttlSeconds: 300,
  };
  if (!onlyToken) {
    return c.json(await sendFcmToUser(user.id, payload));
  }
  const result = await sendFcmToUser(user.id, payload, { onlyToken });
  // After the send, so a row it just pruned isn't counted.
  const accountDevices = await PushSubscription.countDocuments({
    user: user.id,
    platform: { $ne: "web" },
    fcmToken: { $exists: true },
  }).catch(() => null);
  return c.json({ ...result, accountDevices });
};

export const subscribePush = async (c: Context) => {
  try {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const { endpoint, keys } = body as {
      endpoint?: string;
      keys?: { p256dh?: string; auth?: string };
    };

    if (!endpoint || !keys?.p256dh || !keys?.auth) {
      return c.json({ error: "Invalid push subscription payload" }, 400);
    }

    await PushSubscription.findOneAndUpdate(
      { user: user.id, endpoint },
      {
        $set: {
          keys: { p256dh: keys.p256dh, auth: keys.auth },
          userAgent: c.req.header("user-agent"),
        },
        $setOnInsert: { user: user.id, endpoint },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );

    return c.json({ message: "Subscribed" }, 200);
  } catch (error) {
    console.error("Error subscribing to push:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

export const unsubscribePush = async (c: Context) => {
  try {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const { endpoint } = body as { endpoint?: string };
    if (!endpoint) return c.json({ error: "endpoint is required" }, 400);

    await PushSubscription.deleteOne({ user: user.id, endpoint });
    return c.json({ message: "Unsubscribed" }, 200);
  } catch (error) {
    console.error("Error unsubscribing from push:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

// Native counterpart to subscribePush — a Capacitor app has no browser Push
// API, so it registers an FCM device token instead of a web {endpoint, keys}
// subscription. Safe to call today even with no Firebase project configured
// yet (see fcmPush.ts's isFcmEnabled()): the token is stored either way, and
// dispatch simply no-ops until FIREBASE_SERVICE_ACCOUNT_JSON is set.
export const registerDeviceToken = async (c: Context) => {
  try {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const { fcmToken, platform } = body as {
      fcmToken?: string;
      platform?: "android" | "ios";
    };

    if (typeof fcmToken !== "string" || !fcmToken.trim() || fcmToken.length > 4096 || (platform !== "android" && platform !== "ios")) {
      return c.json({ error: "fcmToken and a valid platform are required" }, 400);
    }

    // An FCM token identifies a DEVICE, not a person. Rows were keyed by
    // {user, fcmToken}, so when a second account signed in on the same phone
    // the first account's row survived and its notifications (message
    // previews included) kept arriving on the phone of whoever was signed in
    // now. A token belongs to exactly one account: the latest to register it.
    await PushSubscription.deleteMany({ fcmToken, user: { $ne: user.id } });
    await PushSubscription.findOneAndUpdate(
      { user: user.id, fcmToken },
      {
        $set: {
          platform,
          backgroundDelivery: platform === "android" && (body as { backgroundDelivery?: unknown }).backgroundDelivery === true,
          quickReply: platform === "android" && (body as { quickReply?: unknown }).quickReply === true, userAgent: c.req.header("user-agent") },
        $setOnInsert: { user: user.id, fcmToken },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );

    return c.json({ message: "Device registered" }, 200);
  } catch (error) {
    console.error("Error registering device token:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};

// Sign-out: stop delivering this account's notifications to this device.
export const unregisterDeviceToken = async (c: Context) => {
  try {
    const user = c.get("user");
    const body = await c.req.json().catch(() => ({}));
    const { fcmToken } = body as { fcmToken?: string };
    if (typeof fcmToken !== "string" || !fcmToken.trim() || fcmToken.length > 4096) {
      return c.json({ error: "fcmToken is required" }, 400);
    }
    await PushSubscription.deleteMany({ user: user.id, fcmToken });
    return c.json({ message: "Device unregistered" }, 200);
  } catch (error) {
    console.error("Error unregistering device token:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
};
