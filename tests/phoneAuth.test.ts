import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { generateKeyPairSync, createSign } from "node:crypto";

vi.mock("../src/models/User.ts", () => {
  const UserMock: any = vi.fn().mockImplementation((data: any) => ({
    ...data,
    toObject: () => ({ ...data }),
    save: vi.fn().mockResolvedValue(undefined),
  }));
  UserMock.findOne = vi.fn();
  UserMock.findById = vi.fn();
  UserMock.updateOne = vi.fn();
  return { default: UserMock };
});
vi.mock("../src/lib/username.ts", () => ({
  ensureUsername: vi.fn().mockResolvedValue(null),
  saveNewUser: vi.fn(async (doc: any) => doc.save()),
}));
vi.mock("../src/lib/cacheInvalidation.ts", () => ({
  invalidateAfterUserUpdate: vi.fn().mockResolvedValue(undefined),
  invalidateAfterServerUpdate: vi.fn().mockResolvedValue(undefined),
}));

import User from "../src/models/User.ts";
import { verifyFirebasePhoneToken, _resetFirebaseCertCache } from "../src/lib/firebaseIdToken.ts";
import { phoneLogin, linkPhone, unlinkPhone } from "../src/controllers/phoneAuthController.ts";
import { isPlaceholderEmail, placeholderEmailFor } from "../src/lib/phoneAccount.ts";

const PROJECT = "test-project";
const KID = "kid-1";
const PHONE = "+919876543210";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();

function makeToken(overrides: Record<string, unknown> = {}, opts: { kid?: string; key?: typeof privateKey } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", kid: opts.kid ?? KID, typ: "JWT" };
  const payload = {
    aud: PROJECT,
    iss: `https://securetoken.google.com/${PROJECT}`,
    sub: "firebase-uid-1",
    iat: now - 10,
    exp: now + 3600,
    auth_time: now - 10,
    phone_number: PHONE,
    firebase: { sign_in_provider: "phone" },
    ...overrides,
  };
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64(header)}.${b64(payload)}`;
  const sig = createSign("RSA-SHA256").update(unsigned).sign(opts.key ?? privateKey).toString("base64url");
  return `${unsigned}.${sig}`;
}

function ctx(body: unknown, userId = "507f1f77bcf86cd799439011") {
  const calls: { body: any; status: number }[] = [];
  const c: any = {
    get: (k: string) => (k === "user" ? { id: userId } : undefined),
    req: { valid: () => body, json: async () => body },
    json: (b: any, status = 200) => {
      calls.push({ body: b, status });
      return { body: b, status };
    },
  };
  return { c, calls };
}

beforeAll(() => {
  process.env.FIREBASE_PROJECT_ID = PROJECT;
});

beforeEach(() => {
  vi.clearAllMocks();
  _resetFirebaseCertCache();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => "public, max-age=3600" },
      json: async () => ({ [KID]: publicPem }),
    })),
  );
});

describe("verifyFirebasePhoneToken", () => {
  it("accepts a fresh phone sign-in for our project", async () => {
    await expect(verifyFirebasePhoneToken(makeToken())).resolves.toMatchObject({ uid: "firebase-uid-1", phoneNumber: PHONE });
  });

  it.each([
    ["another project", { aud: "other-project" }],
    ["a different issuer", { iss: "https://securetoken.google.com/other-project" }],
    ["an expired token", { exp: Math.floor(Date.now() / 1000) - 3600 }],
    ["an SMS step older than 30 minutes", { auth_time: Math.floor(Date.now() / 1000) - 3600 }],
    ["a non-phone sign-in", { firebase: { sign_in_provider: "password" } }],
    ["a malformed phone number", { phone_number: "12345" }],
  ])("rejects %s", async (_label, overrides) => {
    await expect(verifyFirebasePhoneToken(makeToken(overrides))).rejects.toThrow();
  });

  it("rejects a token signed with someone else's key", async () => {
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    await expect(verifyFirebasePhoneToken(makeToken({}, { key: other }))).rejects.toThrow(/signature/);
  });

  it("rejects an unknown key id", async () => {
    await expect(verifyFirebasePhoneToken(makeToken({}, { kid: "nope" }))).rejects.toThrow(/unknown key/);
  });

  it("rejects junk", async () => {
    await expect(verifyFirebasePhoneToken("a.b")).rejects.toThrow();
    await expect(verifyFirebasePhoneToken(42)).rejects.toThrow();
  });
});

describe("POST /auth/phone", () => {
  it("signs in the account that owns the number", async () => {
    const existing: any = {
      _id: "u1",
      email: placeholderEmailFor("u1"),
      accountStatus: "active",
      toObject: () => ({ _id: "u1", email: placeholderEmailFor("u1"), phoneNumber: PHONE }),
    };
    (User.findOne as any).mockResolvedValue(existing);
    const { c, calls } = ctx({ idToken: makeToken() });
    await phoneLogin(c);
    expect(calls[0].status).toBe(200);
    expect(typeof calls[0].body.token).toBe("string");
    // The placeholder address never reaches the client.
    expect(calls[0].body.user.email).toBe("");
    expect((User.findOne as any).mock.calls[0][0]).toEqual({ phoneNumber: PHONE });
  });

  it("asks for the second factor when the account has 2FA", async () => {
    (User.findOne as any).mockResolvedValue({ _id: "u1", twoFactorEnabled: true, accountStatus: "active" });
    const { c, calls } = ctx({ idToken: makeToken() });
    await phoneLogin(c);
    expect(calls[0].body).toMatchObject({ requiresTwoFactor: true });
    expect(calls[0].body.token).toBeUndefined();
  });

  it("asks a new number for a name and the Terms first", async () => {
    (User.findOne as any).mockResolvedValue(null);
    const { c, calls } = ctx({ idToken: makeToken() });
    await phoneLogin(c);
    expect(calls[0].body.needsProfile).toBe(true);
    expect(calls[0].body.phoneNumber).not.toContain("98765"); // masked
    expect(User).not.toHaveBeenCalled();
  });

  it("creates the account once name + Terms are given", async () => {
    (User.findOne as any).mockResolvedValue(null);
    const { c, calls } = ctx({ idToken: makeToken(), name: "  Asha  ", acceptedTerms: true });
    await phoneLogin(c);
    expect(calls[0].status).toBe(201);
    const created = (User as any).mock.calls[0][0];
    expect(created).toMatchObject({ name: "Asha", provider: "phone", phoneNumber: PHONE });
    expect(isPlaceholderEmail(created.email)).toBe(true);
    expect(created.termsAcceptedAt).toBeInstanceOf(Date);
  });

  it("refuses a deleted account", async () => {
    (User.findOne as any).mockResolvedValue({ _id: "u1", accountStatus: "deleted" });
    const { c, calls } = ctx({ idToken: makeToken() });
    await phoneLogin(c);
    expect(calls[0].status).toBeGreaterThanOrEqual(400);
    expect(calls[0].body.token).toBeUndefined();
  });

  it("explains an expired verification", async () => {
    const { c, calls } = ctx({ idToken: makeToken({ auth_time: Math.floor(Date.now() / 1000) - 7200 }) });
    await phoneLogin(c);
    expect(calls[0]).toMatchObject({ status: 401, body: { code: "PHONE_VERIFICATION_EXPIRED" } });
  });
});

describe("adding / removing a number", () => {
  const lean = (v: unknown) => ({ select: () => ({ lean: () => Promise.resolve(v) }) });

  it("adds a verified number to the signed-in account", async () => {
    (User.findOne as any).mockReturnValue(lean(null));
    (User.updateOne as any).mockResolvedValue({ modifiedCount: 1 });
    const { c, calls } = ctx({ idToken: makeToken() });
    await linkPhone(c);
    expect(calls[0]).toEqual({ status: 200, body: { phoneNumber: PHONE } });
  });

  it("won't take a number another account uses", async () => {
    (User.findOne as any).mockReturnValue(lean({ _id: "someone-else" }));
    const { c, calls } = ctx({ idToken: makeToken() });
    await linkPhone(c);
    expect(calls[0]).toMatchObject({ status: 409, body: { code: "PHONE_TAKEN" } });
    expect(User.updateOne).not.toHaveBeenCalled();
  });

  it("won't remove the number a phone account signs in with", async () => {
    (User.findById as any).mockReturnValue({ select: vi.fn().mockResolvedValue({ provider: "phone", phoneNumber: PHONE }) });
    const { c, calls } = ctx({});
    await unlinkPhone(c);
    expect(calls[0]).toMatchObject({ status: 400, body: { code: "PHONE_IS_SIGN_IN" } });
  });
});
