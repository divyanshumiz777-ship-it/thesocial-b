import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import jwt from "jsonwebtoken";
import {
  verifyGoogleIdToken,
  GoogleIdTokenError,
  __resetGoogleKeyCacheForTests,
} from "../src/lib/googleIdToken.ts";

const AUD = "web-client.apps.googleusercontent.com";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = publicKey.export({ format: "jwk" }) as { n: string; e: string };

function sign(claims: Record<string, unknown>, opts: { kid?: string; key?: any } = {}) {
  return jwt.sign(
    {
      iss: "https://accounts.google.com",
      aud: AUD,
      sub: "1234567890",
      email: "Person@Example.com",
      email_verified: true,
      name: "Person",
      ...claims,
    },
    opts.key ?? privateKey,
    {
      algorithm: "RS256",
      keyid: opts.kid ?? "kid-1",
      ...("exp" in claims ? {} : { expiresIn: "1h" as const }),
    },
  );
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  __resetGoogleKeyCacheForTests();
  process.env.GOOGLE_CLIENT_IDS = `other-client,${AUD}`;
  fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ "cache-control": "public, max-age=3600" }),
    json: async () => ({ keys: [{ kid: "kid-1", kty: "RSA", alg: "RS256", n: jwk.n, e: jwk.e }] }),
  }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.GOOGLE_CLIENT_IDS;
  delete process.env.GOOGLE_CLIENT_ID;
});

async function expectInvalid(token: string, kind: "invalid" | "config" = "invalid") {
  const err = await verifyGoogleIdToken(token).catch((e) => e);
  expect(err).toBeInstanceOf(GoogleIdTokenError);
  expect(err.kind).toBe(kind);
}

describe("verifyGoogleIdToken", () => {
  it("accepts a correctly signed token for an allowed audience", async () => {
    const id = await verifyGoogleIdToken(sign({}));
    expect(id).toEqual({ sub: "1234567890", email: "person@example.com", name: "Person", picture: undefined });
  });

  it("caches Google's keys instead of fetching per sign-in", async () => {
    await verifyGoogleIdToken(sign({}));
    await verifyGoogleIdToken(sign({}));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects a token signed by a different key", async () => {
    await expectInvalid(sign({}, { key: other.privateKey }));
  });

  it("rejects a token minted for someone else's app (audience)", async () => {
    await expectInvalid(sign({ aud: "attacker-app.apps.googleusercontent.com" }));
  });

  it("rejects a non-Google issuer", async () => {
    await expectInvalid(sign({ iss: "https://evil.example.com" }));
  });

  it("rejects an expired token", async () => {
    await expectInvalid(sign({ exp: Math.floor(Date.now() / 1000) - 60, iat: Math.floor(Date.now() / 1000) - 3600 }));
  });

  it("rejects an unverified email", async () => {
    await expectInvalid(sign({ email_verified: false }));
  });

  it("rejects an unknown key id", async () => {
    await expectInvalid(sign({}, { kid: "not-a-google-key" }));
  });

  it("rejects an HS256 token (algorithm confusion)", async () => {
    const forged = jwt.sign(
      { iss: "accounts.google.com", aud: AUD, sub: "1", email: "a@b.co", email_verified: true },
      "secret",
      { algorithm: "HS256", keyid: "kid-1" },
    );
    await expectInvalid(forged);
  });

  it("fails closed when no audience is configured", async () => {
    delete process.env.GOOGLE_CLIENT_IDS;
    await expectInvalid(sign({}), "config");
  });

  it("also accepts the single-value GOOGLE_CLIENT_ID name", async () => {
    delete process.env.GOOGLE_CLIENT_IDS;
    process.env.GOOGLE_CLIENT_ID = AUD;
    const id = await verifyGoogleIdToken(sign({}));
    expect(id.sub).toBe("1234567890");
  });
});
