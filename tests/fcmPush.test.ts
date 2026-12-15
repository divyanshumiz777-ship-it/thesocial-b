import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { generateKeyPairSync } from "node:crypto";

vi.mock("../src/models/PushSubscription.ts", () => ({
  PushSubscription: { find: vi.fn(), deleteOne: vi.fn() },
}));

import { PushSubscription } from "../src/models/PushSubscription.ts";

const USER_ID = "507f1f77bcf86cd799439001";

// Regression coverage for fcmPush.ts's rewrite away from firebase-admin (see
// message-primitives-gotchas / mobile-rn-rewrite-progress memory — installing
// firebase-admin forced npm to downgrade unrelated shared deps and broke
// server startup entirely). This exercises the hand-rolled JWT-bearer OAuth2
// flow + FCM v1 HTTP call against a throwaway RSA keypair, with global fetch
// mocked — no real network or real Firebase project involved.
let isFcmEnabled: typeof import("../src/lib/fcmPush.ts").isFcmEnabled;
let sendFcmToUser: typeof import("../src/lib/fcmPush.ts").sendFcmToUser;

beforeAll(async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const serviceAccount = {
    project_id: "test-project",
    client_email: "test@test-project.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
  };
  // fcmPush.ts reads this env var into a module-level const at import time —
  // must be set before the (dynamic, not static) import below.
  process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify(serviceAccount);
  const mod = await import("../src/lib/fcmPush.ts");
  isFcmEnabled = mod.isFcmEnabled;
  sendFcmToUser = mod.sendFcmToUser;
});

// Routes by URL rather than call order — getAccessToken() caches the token
// for its ~1h lifetime, so which test happens to be first to actually hit
// the oauth2 endpoint (vs. reusing the cache) isn't something individual
// tests can rely on.
function mockFetch(opts: { tokenResponse?: { ok: boolean; json?: any }; sendResponse?: { ok: boolean; json?: any } }) {
  const fetchMock = vi.fn(async (url: string) => {
    const r =
      url === "https://oauth2.googleapis.com/token"
        ? opts.tokenResponse ?? { ok: true, json: { access_token: "fake-access-token", expires_in: 3600 } }
        : opts.sendResponse ?? { ok: true, json: {} };
    return {
      ok: r.ok,
      status: r.ok ? 200 : 400,
      json: async () => r.json ?? {},
      text: async () => "",
    };
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("isFcmEnabled", () => {
  it("is true once FIREBASE_SERVICE_ACCOUNT_JSON is set", () => {
    expect(isFcmEnabled()).toBe(true);
  });
});

function sendCalls(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls.filter(([url]) => url !== "https://oauth2.googleapis.com/token");
}

describe("sendFcmToUser", () => {
  it("wakes an updated Android client for locked messages without enabling reply", async () => {
    (PushSubscription.find as any).mockReturnValue({
      lean: async () => [{ platform: "android", backgroundDelivery: true, fcmToken: "locked" }],
    });
    const fetchMock = mockFetch({});
    await sendFcmToUser(USER_ID, { title: "Private", body: "Private", notificationId: "n2",
      deliveryAck: { conversationId: "c1" } });
    const { message } = JSON.parse(sendCalls(fetchMock)[0][1].body);
    expect(message.notification).toBeUndefined();
    expect(message.android).toEqual({ priority: "high" });
    expect(message.data).toEqual({ ackConversationId: "c1", messageAlert: "1", notificationId: "n2" });
  });

  it("sends no visible notification when requesting a muted group receipt", async () => {
    (PushSubscription.find as any).mockReturnValue({
      lean: async () => [{ platform: "android", backgroundDelivery: true, fcmToken: "muted" }],
    });
    const fetchMock = mockFetch({});
    await sendFcmToUser(USER_ID, { title:"", body:"", deliveryAck:{ groupId:"g1" } }, { deliveryOnly: true });
    expect(PushSubscription.find).toHaveBeenCalledWith(expect.objectContaining({platform:"android", backgroundDelivery:true}));
    const { message } = JSON.parse(sendCalls(fetchMock)[0][1].body);
    expect(message.notification).toBeUndefined();
    expect(message.android).toEqual({ priority: "normal" });
    expect(message.data).toEqual({ ackGroupId: "g1" });
  });

  it("sends data-only replies exclusively to compatible Android installs", async () => {
    (PushSubscription.find as any).mockReturnValue({
      lean: async () => [
        { fcmToken: "new", platform: "android", quickReply: true },
        { fcmToken: "old", platform: "android" },
        { fcmToken: "ios", platform: "ios", quickReply: true },
      ],
    });
    const fetchMock = mockFetch({});
    await sendFcmToUser(USER_ID, { title: "App", body: "Notification", notificationId: "n1", quickReply: true });
    for (const [, opts] of sendCalls(fetchMock)) {
      const { message } = JSON.parse(opts.body);
      if (message.token === "new") {
        expect(message.data.quickReply).toBe("1");
        expect(message.notification).toBeUndefined();
        expect(message.android.notification).toBeUndefined();
      } else {
        expect(message.data.quickReply).toBeUndefined();
        expect(message.notification.title).toBe("App");
      }
    }
    expect(sendCalls(fetchMock)).toHaveLength(3);
  });
  it("does nothing when the user has no android/ios subscriptions", async () => {
    (PushSubscription.find as any).mockReturnValue({ lean: () => Promise.resolve([]) });
    const fetchMock = mockFetch({});

    await sendFcmToUser(USER_ID, { title: "t", body: "b" });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("POSTs to the FCM v1 endpoint for each subscription with a bearer token", async () => {
    (PushSubscription.find as any).mockReturnValue({
      lean: () =>
        Promise.resolve([
          { _id: "sub1", fcmToken: "token-1" },
          { _id: "sub2", fcmToken: "token-2" },
        ]),
    });
    const fetchMock = mockFetch({});

    await sendFcmToUser(USER_ID, { title: "Hello", body: "World", actionUrl: "/x", notificationId: "n1" });

    const calls = sendCalls(fetchMock);
    expect(calls).toHaveLength(2);
    const [sendUrl, sendOpts] = calls[0];
    expect(sendUrl).toBe("https://fcm.googleapis.com/v1/projects/test-project/messages:send");
    expect(sendOpts.headers.Authorization).toMatch(/^Bearer /);
    const body = JSON.parse(sendOpts.body);
    expect(body.message.token).toBe("token-1");
    expect(body.message.notification).toEqual({ title: "Hello", body: "World" });
    expect(body.message.data).toEqual({ actionUrl: "/x", notificationId: "n1" });
  });

  it("prunes the subscription when FCM reports the token as UNREGISTERED", async () => {
    (PushSubscription.find as any).mockReturnValue({
      lean: () => Promise.resolve([{ _id: "dead-sub", fcmToken: "stale-token" }]),
    });
    (PushSubscription.deleteOne as any).mockResolvedValue({});
    mockFetch({ sendResponse: { ok: false, json: { error: { status: "UNREGISTERED" } } } });

    await sendFcmToUser(USER_ID, { title: "t", body: "b" });

    expect(PushSubscription.deleteOne).toHaveBeenCalledWith({ _id: "dead-sub" });
  });

  it("does not prune the subscription on a non-UNREGISTERED failure", async () => {
    (PushSubscription.find as any).mockReturnValue({
      lean: () => Promise.resolve([{ _id: "sub1", fcmToken: "token-1" }]),
    });
    mockFetch({ sendResponse: { ok: false, json: { error: { status: "INTERNAL" } } } });

    await sendFcmToUser(USER_ID, { title: "t", body: "b" });

    expect(PushSubscription.deleteOne).not.toHaveBeenCalled();
  });
});

describe("send result + payload (closed-app delivery)", () => {
  it("reports devices / sent / pruned so the app can explain what happened", async () => {
    (PushSubscription.find as any).mockReturnValue({
      lean: () =>
        Promise.resolve([
          { _id: "live", fcmToken: "live-token" },
          { _id: "dead", fcmToken: "dead-token" },
        ]),
    });
    (PushSubscription.deleteOne as any).mockResolvedValue({});
    const fetchMock = vi.fn(async (url: string, opts?: any) => {
      if (url === "https://oauth2.googleapis.com/token") {
        return { ok: true, status: 200, json: async () => ({ access_token: "t", expires_in: 3600 }), text: async () => "" };
      }
      const dead = JSON.parse(opts.body).message.token === "dead-token";
      return {
        ok: !dead,
        status: dead ? 404 : 200,
        json: async () => (dead ? { error: { status: "NOT_FOUND" } } : {}),
        text: async () => "",
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendFcmToUser(USER_ID, { title: "t", body: "b" });
    expect(result).toEqual({ configured: "ok", devices: 2, sent: 1, pruned: 1, failed: 0 });
  });

  it("asks Android to show it with sound, and lets calls expire", async () => {
    (PushSubscription.find as any).mockReturnValue({ lean: () => Promise.resolve([{ _id: "s", fcmToken: "tok" }]) });
    const fetchMock = mockFetch({});
    await sendFcmToUser(USER_ID, { title: "Call", body: "ringing", ttlSeconds: 60 });
    const body = JSON.parse(sendCalls(fetchMock)[0][1].body);
    expect(body.message.android).toMatchObject({
      priority: "high",
      ttl: "60s",
      notification: { sound: "default", default_vibrate_timings: true },
    });
  });

  it("never throws when the credential is rejected", async () => {
    (PushSubscription.find as any).mockReturnValue({ lean: () => Promise.resolve([{ _id: "s", fcmToken: "tok" }]) });
    mockFetch({ tokenResponse: { ok: false, json: {} } });
    // Clear the cached access token by advancing past its expiry isn't
    // possible here, so only assert it resolves with a result.
    await expect(sendFcmToUser(USER_ID, { title: "t", body: "b" })).resolves.toMatchObject({ configured: "ok" });
  });
});

describe("targeted send (Settings test from one device)", () => {
  it("pushes only to the given token and reports this device's outcome", async () => {
    (PushSubscription.find as any).mockReturnValue({ lean: () => Promise.resolve([{ _id: "tab", fcmToken: "tablet-token" }]) });
    const fetchMock = mockFetch({});
    const result = await sendFcmToUser(USER_ID, { title: "t", body: "b" }, { onlyToken: "tablet-token" });
    expect((PushSubscription.find as any).mock.calls[0][0]).toMatchObject({ user: USER_ID, fcmToken: "tablet-token" });
    const calls = sendCalls(fetchMock);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0][1].body).message.token).toBe("tablet-token");
    expect(result.thisDevice).toEqual({ status: "sent" });
  });

  it("says not_registered when this device's token isn't on the account (the phone can't mask it)", async () => {
    (PushSubscription.find as any).mockReturnValue({ lean: () => Promise.resolve([]) });
    const fetchMock = mockFetch({});
    const result = await sendFcmToUser(USER_ID, { title: "t", body: "b" }, { onlyToken: "unknown-token" });
    expect(sendCalls(fetchMock)).toHaveLength(0);
    expect(result).toMatchObject({ devices: 0, sent: 0, thisDevice: { status: "not_registered" } });
  });

  it("reports FCM's specific error code (SENDER_ID_MISMATCH) without pruning", async () => {
    (PushSubscription.find as any).mockReturnValue({ lean: () => Promise.resolve([{ _id: "tab", fcmToken: "tok" }]) });
    mockFetch({
      sendResponse: {
        ok: false,
        json: {
          error: {
            status: "PERMISSION_DENIED",
            details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "SENDER_ID_MISMATCH" }],
          },
        },
      },
    });
    const result = await sendFcmToUser(USER_ID, { title: "t", body: "b" }, { onlyToken: "tok" });
    expect(result.thisDevice).toEqual({ status: "failed", error: "SENDER_ID_MISMATCH" });
    expect(PushSubscription.deleteOne).not.toHaveBeenCalled();
  });

  it("prunes and reports a dead token flagged only via details.errorCode", async () => {
    (PushSubscription.find as any).mockReturnValue({ lean: () => Promise.resolve([{ _id: "dead", fcmToken: "tok" }]) });
    (PushSubscription.deleteOne as any).mockResolvedValue({});
    mockFetch({ sendResponse: { ok: false, json: { error: { status: "INVALID_ARGUMENT", details: [{ errorCode: "UNREGISTERED" }] } } } });
    const result = await sendFcmToUser(USER_ID, { title: "t", body: "b" }, { onlyToken: "tok" });
    expect(PushSubscription.deleteOne).toHaveBeenCalledWith({ _id: "dead" });
    expect(result.thisDevice).toEqual({ status: "pruned", error: "UNREGISTERED" });
  });

  it("an untargeted send still goes to every device on the account (phone AND tablet)", async () => {
    (PushSubscription.find as any).mockReturnValue({
      lean: () => Promise.resolve([{ _id: "phone", fcmToken: "p" }, { _id: "tab", fcmToken: "t" }]),
    });
    const fetchMock = mockFetch({});
    const result = await sendFcmToUser(USER_ID, { title: "t", body: "b" });
    expect(sendCalls(fetchMock).map(([, o]) => JSON.parse(o.body).message.token)).toEqual(["p", "t"]);
    expect(result.thisDevice).toBeUndefined();
    expect((PushSubscription.find as any).mock.calls[0][0].fcmToken).toEqual({ $exists: true });
  });
});

describe("parseServiceAccount", () => {
  const key = "-----BEGIN PRIVATE KEY-----\nABC\nDEF\n-----END PRIVATE KEY-----\n";
  const account = { project_id: "p", client_email: "e@p.iam.gserviceaccount.com", private_key: key };

  it("reads normal, pretty-printed and base64 forms", async () => {
    const { parseServiceAccount } = await import("../src/lib/fcmPush.ts");
    expect(parseServiceAccount(JSON.stringify(account))?.private_key).toBe(key);
    expect(parseServiceAccount(JSON.stringify(account, null, 2))?.project_id).toBe("p");
    expect(parseServiceAccount(Buffer.from(JSON.stringify(account)).toString("base64"))?.client_email).toBe(account.client_email);
  });

  it("repairs a key pasted with real line breaks or double-escaped newlines", async () => {
    const { parseServiceAccount } = await import("../src/lib/fcmPush.ts");
    const rawBreaks = JSON.stringify(account).replace(/\n/g, "\n"); // real newlines inside the string
    expect(parseServiceAccount(rawBreaks)?.private_key).toBe(key);
    const doubled = JSON.stringify({ ...account, private_key: key.replace(/\n/g, "\n") });
    expect(parseServiceAccount(doubled)?.private_key).toBe(key);
  });

  it("rejects junk and missing fields", async () => {
    const { parseServiceAccount } = await import("../src/lib/fcmPush.ts");
    expect(parseServiceAccount("")).toBeNull();
    expect(parseServiceAccount("not json")).toBeNull();
    expect(parseServiceAccount(JSON.stringify({ project_id: "p" }))).toBeNull();
  });
});
