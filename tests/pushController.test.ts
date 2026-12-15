import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/models/PushSubscription.ts", () => ({
  PushSubscription: { findOneAndUpdate: vi.fn(), find: vi.fn(), deleteMany: vi.fn(), countDocuments: vi.fn() },
}));

import { PushSubscription } from "../src/models/PushSubscription.ts";
import { registerDeviceToken, sendTestPush } from "../src/controllers/pushController.ts";
import { isFcmEnabled, sendFcmToUser } from "../src/lib/fcmPush.ts";

const USER_ID = "507f1f77bcf86cd799439001";

function mockContext(opts: { body?: any; header?: string }) {
  const calls: { body: any; status: number }[] = [];
  const c: any = {
    get: () => ({ id: USER_ID }),
    req: {
      json: async () => opts.body ?? {},
      header: () => opts.header ?? "TheSocial-Android/1.0",
    },
    json: (body: any, status = 200) => {
      calls.push({ body, status });
      return { body, status };
    },
  };
  return { c, calls };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("registerDeviceToken", () => {
  it("upserts a device-token subscription keyed on (user, fcmToken)", async () => {
    (PushSubscription.findOneAndUpdate as any).mockResolvedValue({});

    const { c, calls } = mockContext({
      body: { fcmToken: "abc-token", platform: "android" },
    });
    await registerDeviceToken(c);

    expect(calls[0].status).toBe(200);
    // A device token belongs to one account: registering it removes it from
    // whichever account had it before (shared phone, account switch).
    expect(PushSubscription.deleteMany).toHaveBeenCalledWith({
      fcmToken: "abc-token",
      user: { $ne: USER_ID },
    });
    expect(PushSubscription.findOneAndUpdate).toHaveBeenCalledWith(
      { user: USER_ID, fcmToken: "abc-token" },
      expect.objectContaining({
        $set: expect.objectContaining({ platform: "android" }),
        $setOnInsert: { user: USER_ID, fcmToken: "abc-token" },
      }),
      expect.objectContaining({ upsert: true }),
    );
  });

  it("rejects malformed tokens before changing any device registration", async () => {
    for (const fcmToken of [{ $ne: null }, ["bad"], " ", "x".repeat(4097)]) {
      const { c, calls } = mockContext({ body: { fcmToken, platform: "android" } });
      await registerDeviceToken(c);
      expect(calls[0].status).toBe(400);
    }
    expect(PushSubscription.deleteMany).not.toHaveBeenCalled();
  });

  it("400s when fcmToken is missing", async () => {
    const { c, calls } = mockContext({ body: { platform: "android" } });
    await registerDeviceToken(c);

    expect(calls[0].status).toBe(400);
    expect(PushSubscription.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("400s when platform is missing or invalid", async () => {
    const { c, calls } = mockContext({ body: { fcmToken: "abc-token" } });
    await registerDeviceToken(c);

    expect(calls[0].status).toBe(400);
    expect(PushSubscription.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe("registerDeviceToken — a second device on the same account", () => {
  it("never removes the account's OTHER devices (phone + tablet both keep their rows)", async () => {
    (PushSubscription.findOneAndUpdate as any).mockResolvedValue({});
    const { c } = mockContext({ body: { fcmToken: "tablet-token", platform: "android" } });
    await registerDeviceToken(c);
    // Only the same token under a different account is removed — never
    // rows of this user, and nothing keyed on user-agent/device model.
    expect(PushSubscription.deleteMany).toHaveBeenCalledTimes(1);
    expect(PushSubscription.deleteMany).toHaveBeenCalledWith({ fcmToken: "tablet-token", user: { $ne: USER_ID } });
  });
});

describe("sendTestPush", () => {
  it("without a token: the old account-wide shape (no accountDevices, FCM unconfigured here)", async () => {
    const { c, calls } = mockContext({ body: {} });
    await sendTestPush(c);
    expect(calls[0].body).toMatchObject({ configured: "missing", devices: 0 });
    expect(calls[0].body.accountDevices).toBeUndefined();
    expect(PushSubscription.countDocuments).not.toHaveBeenCalled();
  });

  it("with this device's token: reports accountDevices alongside the targeted result", async () => {
    (PushSubscription.countDocuments as any).mockResolvedValue(2);
    const { c, calls } = mockContext({ body: { fcmToken: "tablet-token" } });
    await sendTestPush(c);
    expect(calls[0].body).toMatchObject({ configured: "missing", accountDevices: 2 });
    expect(PushSubscription.countDocuments).toHaveBeenCalledWith({
      user: USER_ID,
      platform: { $ne: "web" },
      fcmToken: { $exists: true },
    });
  });

  it("ignores a non-string or oversized token", async () => {
    const { c, calls } = mockContext({ body: { fcmToken: "x".repeat(5000) } });
    await sendTestPush(c);
    expect(calls[0].body.accountDevices).toBeUndefined();
  });
});

describe("fcmPush — no-op until FIREBASE_SERVICE_ACCOUNT_JSON is configured", () => {
  it("isFcmEnabled() is false with no env var set", () => {
    expect(isFcmEnabled()).toBe(false);
  });

  it("sendFcmToUser never queries subscriptions when disabled", async () => {
    await sendFcmToUser(USER_ID, { title: "t", body: "b" });
    expect(PushSubscription.find).not.toHaveBeenCalled();
  });
});
