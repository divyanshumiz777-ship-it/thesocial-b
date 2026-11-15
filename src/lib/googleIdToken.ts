import { createPublicKey, type KeyObject } from "node:crypto";
import jwt from "jsonwebtoken";

/**
 * Verifies a Google-issued OpenID Connect ID token and returns the identity it
 * vouches for.
 *
 * /auth/provider-login used to accept {email, providerAccountId} straight from
 * the request body and mint a 30-day session for whatever it was told — so
 * anyone could open an account under an email they don't own, or sign in as
 * any Google user whose account id they learned. The ID token is the only
 * part of a Google sign-in a client can't forge: it is signed by Google, and
 * its audience pins it to OUR OAuth client ids. Every identity field the
 * backend acts on (email, sub) now comes from the verified token only.
 *
 * Zero new dependencies: Google publishes its signing keys as a JWKS, which
 * node:crypto turns into KeyObjects that jsonwebtoken already verifies.
 */

const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS: [string, ...string[]] = ["accounts.google.com", "https://accounts.google.com"];
const JWKS_FETCH_TIMEOUT_MS = 5_000;
// Used when Google's response carries no usable Cache-Control max-age.
const DEFAULT_JWKS_TTL_MS = 60 * 60 * 1000;
// An unknown `kid` forces a refetch (Google rotates keys), but never more
// often than this — otherwise a stream of junk tokens with random kids would
// turn every request into an outbound fetch.
const MIN_REFETCH_INTERVAL_MS = 60 * 1000;

export class GoogleIdTokenError extends Error {
  constructor(
    message: string,
    /** "config" = server misconfiguration (500); "invalid" = bad token (401). */
    readonly kind: "config" | "invalid",
  ) {
    super(message);
    this.name = "GoogleIdTokenError";
  }
}

export interface VerifiedGoogleIdentity {
  /** Google's stable account id — what the User model stores as providerAccountId. */
  sub: string;
  email: string;
  name?: string;
  picture?: string;
}

interface Jwk {
  kid: string;
  kty: string;
  alg?: string;
  n: string;
  e: string;
}

let cachedKeys = new Map<string, KeyObject>();
let cacheExpiresAt = 0;
let lastFetchAt = 0;
let inflight: Promise<void> | null = null;

/**
 * Every OAuth client id whose tokens this backend accepts. The web app and
 * the Android app sign in through DIFFERENT Google OAuth clients (the native
 * SDK mints the ID token for the "web client id" it was configured with), so
 * this is a list. GOOGLE_CLIENT_IDS (comma-separated) is the canonical
 * variable; GOOGLE_CLIENT_ID is also read so a deployment that only set the
 * single-value name the frontend already uses keeps working.
 */
export function allowedGoogleAudiences(): string[] {
  const raw = [process.env.GOOGLE_CLIENT_IDS, process.env.GOOGLE_CLIENT_ID]
    .filter(Boolean)
    .join(",");
  return [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];
}

function parseMaxAge(cacheControl: string | null): number {
  const match = cacheControl?.match(/max-age=(\d+)/i);
  const seconds = match ? Number(match[1]) : NaN;
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : DEFAULT_JWKS_TTL_MS;
}

async function refreshKeys(): Promise<void> {
  if (inflight) return inflight;
  inflight = (async () => {
    lastFetchAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), JWKS_FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(GOOGLE_JWKS_URL, { signal: controller.signal });
      if (!res.ok) throw new Error(`Google JWKS fetch failed: HTTP ${res.status}`);
      const body = (await res.json()) as { keys?: Jwk[] };
      const next = new Map<string, KeyObject>();
      for (const key of body.keys ?? []) {
        if (key.kty !== "RSA" || !key.kid) continue;
        next.set(key.kid, createPublicKey({ key: { kty: key.kty, n: key.n, e: key.e }, format: "jwk" }));
      }
      if (next.size === 0) throw new Error("Google JWKS contained no RSA keys");
      cachedKeys = next;
      cacheExpiresAt = Date.now() + parseMaxAge(res.headers.get("cache-control"));
    } finally {
      clearTimeout(timer);
      inflight = null;
    }
  })();
  return inflight;
}

async function getSigningKey(kid: string): Promise<KeyObject | undefined> {
  const expired = Date.now() >= cacheExpiresAt;
  const unknownKid = !cachedKeys.has(kid);
  if (expired || (unknownKid && Date.now() - lastFetchAt >= MIN_REFETCH_INTERVAL_MS)) {
    try {
      await refreshKeys();
    } catch (err) {
      // A stale-but-present key set is still correct for any token signed by
      // a key in it; only fail when there is nothing to verify against.
      if (cachedKeys.size === 0) throw err;
      console.error("[googleIdToken] JWKS refresh failed, using cached keys:", err);
    }
  }
  return cachedKeys.get(kid);
}

export async function verifyGoogleIdToken(idToken: string): Promise<VerifiedGoogleIdentity> {
  const audiences = allowedGoogleAudiences();
  if (audiences.length === 0) {
    // Fail CLOSED: with no audience to check against, any Google ID token
    // minted for any app on the internet would be accepted.
    throw new GoogleIdTokenError("Google sign-in is not configured on the server", "config");
  }

  const decoded = jwt.decode(idToken, { complete: true });
  const kid = decoded && typeof decoded === "object" ? decoded.header?.kid : undefined;
  if (!kid) throw new GoogleIdTokenError("Malformed Google ID token", "invalid");

  let key: KeyObject | undefined;
  try {
    key = await getSigningKey(kid);
  } catch (err) {
    console.error("[googleIdToken] could not load Google signing keys:", err);
    throw new GoogleIdTokenError("Could not reach Google to verify sign-in. Please try again.", "config");
  }
  if (!key) throw new GoogleIdTokenError("Google ID token signed by an unknown key", "invalid");

  let payload: jwt.JwtPayload;
  try {
    const verified = jwt.verify(idToken, key, {
      algorithms: ["RS256"],
      audience: audiences as [string, ...string[]],
      issuer: GOOGLE_ISSUERS,
    });
    if (typeof verified === "string") throw new Error("unexpected string payload");
    payload = verified;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new GoogleIdTokenError(`Invalid Google ID token: ${reason}`, "invalid");
  }

  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  // Google sets email_verified as a boolean; tolerate the legacy string form.
  const emailVerified = payload.email_verified === true || payload.email_verified === "true";
  if (!payload.sub || !email) {
    throw new GoogleIdTokenError("Google ID token is missing the account id or email", "invalid");
  }
  if (!emailVerified) {
    throw new GoogleIdTokenError("This Google account's email address is not verified", "invalid");
  }

  return {
    sub: payload.sub,
    email,
    name: typeof payload.name === "string" ? payload.name : undefined,
    picture: typeof payload.picture === "string" ? payload.picture : undefined,
  };
}

/** Test-only: drop the cached key set. */
export function __resetGoogleKeyCacheForTests(): void {
  cachedKeys = new Map();
  cacheExpiresAt = 0;
  lastFetchAt = 0;
  inflight = null;
}
