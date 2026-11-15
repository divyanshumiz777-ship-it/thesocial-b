import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/models/User.ts", () => {
  const UserMock: any = vi.fn().mockImplementation((data: any) => ({
    ...data,
    _id: "newuser1",
    save: vi.fn().mockResolvedValue(undefined),
    toObject() {
      return { ...this };
    },
  }));
  UserMock.findOne = vi.fn();
  return { default: UserMock };
});

const { verifyGoogleIdToken } = vi.hoisted(() => ({ verifyGoogleIdToken: vi.fn() }));
vi.mock("../src/lib/googleIdToken.ts", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, verifyGoogleIdToken };
});
vi.mock("../src/lib/twoFactor.ts", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    verifyTotpCode: vi.fn(async (_secret: string, code: string) => code === "123456"),
    verifyAndConsumeBackupCode: vi.fn(async () => null),
  };
});

import jwt from "jsonwebtoken";
import argon2 from "argon2";
import User from "../src/models/User.ts";
import {
  loginUser,
  registerUser,
  providerLogin,
  linkProvider,
  completeTwoFactorLogin,
} from "../src/controllers/authController.ts";
import { GoogleIdTokenError } from "../src/lib/googleIdToken.ts";
import { signTwoFactorChallenge } from "../src/lib/appJwt.ts";

const ME = "507f1f77bcf86cd799439011";

function fakeSelectableDoc(doc: any) {
  return { select: vi.fn().mockResolvedValue(doc) };
}

function mockContext(opts: { body?: any; userId?: string } = {}) {
  const calls: { body: any; status: number }[] = [];
  const c: any = {
    get: () => (opts.userId ? { id: opts.userId } : undefined),
    req: { valid: () => opts.body ?? {} },
    json: (b: any, status = 200) => {
      calls.push({ body: b, status });
      return { body: b, status };
    },
  };
  return { c, calls };
}

function decode(token: string) {
  return jwt.verify(token, process.env.JWT_SECRET as string) as { id: string; email: string };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("issued JWTs — a native client has no Next.js layer to mint one for it", () => {
  it("loginUser returns a token alongside user, decodable with the shared JWT_SECRET", async () => {
    const passwordHash = await argon2.hash("pw123456");
    const user = {
      _id: ME,
      email: "a@example.com",
      provider: "credentials",
      password: passwordHash,
      twoFactorEnabled: false,
      toObject() {
        return { ...this };
      },
    };
    (User.findOne as any).mockReturnValue(fakeSelectableDoc(user));

    const { c, calls } = mockContext({ body: { email: "a@example.com", password: "pw123456" } });
    await loginUser(c);

    expect(calls[0].body.user).toBeTruthy();
    expect(calls[0].body.user.password).toBeUndefined();
    expect(typeof calls[0].body.token).toBe("string");
    expect(decode(calls[0].body.token)).toEqual(
      expect.objectContaining({ id: ME, email: "a@example.com" }),
    );
  });

  it("loginUser does NOT return a token on the requiresTwoFactor challenge (login isn't complete yet)", async () => {
    const passwordHash = await argon2.hash("pw123456");
    const user = {
      _id: ME,
      email: "a@example.com",
      provider: "credentials",
      password: passwordHash,
      twoFactorEnabled: true,
      toObject() {
        return { ...this };
      },
    };
    (User.findOne as any).mockReturnValue(fakeSelectableDoc(user));

    const { c, calls } = mockContext({ body: { email: "a@example.com", password: "pw123456" } });
    await loginUser(c);

    expect(calls[0].body.requiresTwoFactor).toBe(true);
    expect(calls[0].body.token).toBeUndefined();
  });

  it("loginUser refuses a deleted account even with the right password", async () => {
    const passwordHash = await argon2.hash("pw123456");
    const user = {
      _id: ME,
      email: "gone@example.com",
      provider: "credentials",
      password: passwordHash,
      accountStatus: "deleted",
      toObject() {
        return { ...this };
      },
    };
    (User.findOne as any).mockReturnValue(fakeSelectableDoc(user));

    const { c, calls } = mockContext({ body: { email: "gone@example.com", password: "pw123456" } });
    await loginUser(c);

    expect(calls[0].status).toBe(401);
    expect(calls[0].body.code).toBe("ACCOUNT_DELETED");
    expect(calls[0].body.token).toBeUndefined();
  });

  it("registerUser returns a token for the newly created user", async () => {
    (User.findOne as any).mockResolvedValue(null);

    const { c, calls } = mockContext({
      body: { name: "New User", email: "new@example.com", password: "pw123456", acceptedTerms: "true" },
    });
    await registerUser(c);

    expect(calls[0].status).toBe(201);
    expect(typeof calls[0].body.token).toBe("string");
    expect(decode(calls[0].body.token)).toEqual(
      expect.objectContaining({ email: "new@example.com" }),
    );
    expect(calls[0].body.user.termsAcceptedAt).toBeInstanceOf(Date);
  });
});

describe("Google sign-in trusts only a verified Google ID token", () => {
  it("signs in the identity from the verified token", async () => {
    const existingUser = {
      _id: ME,
      email: "google@example.com",
      provider: "google",
      providerAccountId: "g-123",
      toObject() {
        return { ...this };
      },
    };
    (User.findOne as any).mockResolvedValue(existingUser);
    verifyGoogleIdToken.mockResolvedValue({ sub: "g-123", email: "google@example.com" });

    const { c, calls } = mockContext({ body: { provider: "google", idToken: "tok" } });
    await providerLogin(c);

    expect(verifyGoogleIdToken).toHaveBeenCalledWith("tok");
    expect(User.findOne).toHaveBeenCalledWith({ email: "google@example.com" });
    expect(calls[0].status).toBe(200);
    expect(decode(calls[0].body.token)).toEqual(
      expect.objectContaining({ id: ME, email: "google@example.com" }),
    );
  });

  it("ignores identity fields in the body (a forged email/account id changes nothing)", async () => {
    (User.findOne as any).mockResolvedValue(null);
    verifyGoogleIdToken.mockResolvedValue({ sub: "g-real", email: "real@example.com", name: "Real" });

    const { c, calls } = mockContext({
      body: {
        provider: "google",
        idToken: "tok",
        email: "victim@example.com",
        providerAccountId: "g-victim",
      },
    });
    await providerLogin(c);

    expect(User.findOne).toHaveBeenCalledWith({ email: "real@example.com" });
    expect(calls[0].status).toBe(201);
    expect(decode(calls[0].body.token).email).toBe("real@example.com");
    expect(calls[0].body.user.providerAccountId).toBe("g-real");
  });

  it("rejects an unverifiable token without touching the database", async () => {
    verifyGoogleIdToken.mockRejectedValue(new GoogleIdTokenError("bad sig", "invalid"));

    const { c, calls } = mockContext({ body: { provider: "google", idToken: "forged" } });
    await providerLogin(c);

    expect(calls[0].status).toBe(401);
    expect(calls[0].body.token).toBeUndefined();
    expect(User.findOne).not.toHaveBeenCalled();
  });

  it("fails closed (503) when Google sign-in isn't configured on the server", async () => {
    verifyGoogleIdToken.mockRejectedValue(new GoogleIdTokenError("not configured", "config"));

    const { c, calls } = mockContext({ body: { provider: "google", idToken: "tok" } });
    await providerLogin(c);

    expect(calls[0].status).toBe(503);
    expect(calls[0].body.token).toBeUndefined();
  });

  it("does NOT return a token on the account-exists-with-password conflict", async () => {
    const existingUser = {
      _id: ME,
      email: "taken@example.com",
      provider: "credentials",
      toObject() {
        return { ...this };
      },
    };
    (User.findOne as any).mockResolvedValue(existingUser);
    verifyGoogleIdToken.mockResolvedValue({ sub: "g-1", email: "taken@example.com" });

    const { c, calls } = mockContext({ body: { provider: "google", idToken: "tok" } });
    await providerLogin(c);

    expect(calls[0].status).toBe(409);
    expect(calls[0].body.token).toBeUndefined();
  });

  it("stops at the second factor for a 2FA-enabled Google account", async () => {
    const existingUser = {
      _id: ME,
      email: "g2fa@example.com",
      provider: "google",
      providerAccountId: "g-2fa",
      twoFactorEnabled: true,
      toObject() {
        return { ...this };
      },
    };
    (User.findOne as any).mockResolvedValue(existingUser);
    verifyGoogleIdToken.mockResolvedValue({ sub: "g-2fa", email: "g2fa@example.com" });

    const { c, calls } = mockContext({ body: { provider: "google", idToken: "tok" } });
    await providerLogin(c);

    expect(calls[0].status).toBe(200);
    expect(calls[0].body.requiresTwoFactor).toBe(true);
    expect(calls[0].body.token).toBeUndefined();
    const payload = decode(calls[0].body.challengeToken) as any;
    expect(payload.purpose).toBe("2fa-challenge");
  });

  it("completeTwoFactorLogin trades challenge + valid code for a session", async () => {
    const user = {
      _id: ME,
      email: "g2fa@example.com",
      provider: "google",
      twoFactorEnabled: true,
      twoFactorSecret: "SECRET",
      twoFactorBackupCodes: [],
      save: vi.fn().mockResolvedValue(undefined),
      toObject() {
        return { ...this };
      },
    };
    (User as any).findById = vi.fn().mockReturnValue(fakeSelectableDoc(user));
    const challengeToken = signTwoFactorChallenge(ME);

    const ok = mockContext({ body: { challengeToken, twoFactorCode: "123456" } });
    await completeTwoFactorLogin(ok.c);
    expect(ok.calls[0].status).toBe(200);
    expect(decode(ok.calls[0].body.token).id).toBe(ME);
    expect(ok.calls[0].body.user.twoFactorSecret).toBeUndefined();

    const bad = mockContext({ body: { challengeToken, twoFactorCode: "000000" } });
    await completeTwoFactorLogin(bad.c);
    expect(bad.calls[0].status).toBe(401);
    expect(bad.calls[0].body.token).toBeUndefined();
  });

  it("completeTwoFactorLogin rejects garbage or a session token as the challenge", async () => {
    const sessionToken = jwt.sign({ id: ME, email: "x@example.com" }, process.env.JWT_SECRET as string);
    for (const challengeToken of ["garbage", sessionToken]) {
      const { c, calls } = mockContext({ body: { challengeToken, twoFactorCode: "123456" } });
      await completeTwoFactorLogin(c);
      expect(calls[0].status).toBe(401);
      expect(calls[0].body.code).toBe("CHALLENGE_EXPIRED");
    }
  });

  it("linkProvider links the verified Google identity to the signed-in account", async () => {
    const userToUpdate = {
      _id: ME,
      email: "link@example.com",
      provider: "credentials",
      providerAccountId: undefined as string | undefined,
      save: vi.fn().mockResolvedValue(undefined),
      toObject() {
        return { ...this };
      },
    };
    (User as any).findById = vi.fn().mockResolvedValue(userToUpdate);
    verifyGoogleIdToken.mockResolvedValue({ sub: "g-42", email: "link@example.com" });

    const { c, calls } = mockContext({
      userId: ME,
      body: { userId: ME, provider: "google", idToken: "tok" },
    });
    await linkProvider(c);

    expect(calls[0].status).toBe(200);
    expect(userToUpdate.providerAccountId).toBe("g-42");
    expect(typeof calls[0].body.token).toBe("string");
  });

  it("linkProvider refuses a Google account registered to a different email", async () => {
    const userToUpdate = {
      _id: ME,
      email: "me@example.com",
      provider: "credentials",
      save: vi.fn(),
      toObject() {
        return { ...this };
      },
    };
    (User as any).findById = vi.fn().mockResolvedValue(userToUpdate);
    verifyGoogleIdToken.mockResolvedValue({ sub: "g-other", email: "someone-else@example.com" });

    const { c, calls } = mockContext({
      userId: ME,
      body: { userId: ME, provider: "google", idToken: "tok" },
    });
    await linkProvider(c);

    expect(calls[0].status).toBe(409);
    expect(userToUpdate.save).not.toHaveBeenCalled();
  });
});
