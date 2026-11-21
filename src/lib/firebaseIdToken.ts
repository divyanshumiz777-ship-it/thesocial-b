import { createPublicKey, createVerify, X509Certificate } from "node:crypto";
import { parseServiceAccount } from "./fcmPush.ts";

/**
 * Verifies a Firebase Authentication ID token — the proof, issued by Firebase
 * after the user typed the SMS code, that they control a phone number. Same
 * checks firebase-admin's verifyIdToken performs, done with Node's crypto so
 * no new dependency (see fcmPush.ts for why firebase-admin is avoided):
 * RS256 signature by one of Google's current securetoken keys, audience and
 * issuer bound to OUR Firebase project, not expired, issued in the past.
 *
 * Phone sign-in only: the token must come from the "phone" provider and
 * carry an E.164 phone_number, and the sign-in must be recent — a stolen,
 * hours-old token can't be replayed to take over the account.
 */

const CERTS_URL =
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";
const MAX_AUTH_AGE_S = 30 * 60; // the SMS step happened within the last 30 minutes
const CLOCK_SKEW_S = 60;

export class FirebaseTokenError extends Error {
  constructor(
    message: string,
    readonly code: "NOT_CONFIGURED" | "INVALID" | "EXPIRED" | "WRONG_PROVIDER" = "INVALID",
  ) {
    super(message);
    this.name = "FirebaseTokenError";
  }
}

export function firebaseProjectId(): string | null {
  const explicit = process.env.FIREBASE_PROJECT_ID?.trim();
  if (explicit) return explicit;
  return parseServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT_JSON ?? "")?.project_id ?? null;
}

let certCache: { certs: Record<string, string>; expiresAt: number } | null = null;

async function googleCerts(forceRefresh = false): Promise<Record<string, string>> {
  if (!forceRefresh && certCache && certCache.expiresAt > Date.now()) return certCache.certs;
  const res = await fetch(CERTS_URL, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new FirebaseTokenError(`Couldn't fetch Google signing keys (${res.status})`);
  const certs = (await res.json()) as Record<string, string>;
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get("cache-control") ?? "")?.[1] ?? 3600);
  certCache = { certs, expiresAt: Date.now() + Math.min(maxAge, 6 * 3600) * 1000 };
  return certs;
}

function decodePart<T>(part: string): T {
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as T;
  } catch {
    throw new FirebaseTokenError("Malformed sign-in token");
  }
}

export interface VerifiedPhoneIdentity {
  uid: string;
  phoneNumber: string;
  authTime: number;
}

export async function verifyFirebasePhoneToken(idToken: unknown): Promise<VerifiedPhoneIdentity> {
  const projectId = firebaseProjectId();
  if (!projectId) throw new FirebaseTokenError("Phone sign-in isn't configured on the server", "NOT_CONFIGURED");
  if (typeof idToken !== "string" || idToken.length > 4096) throw new FirebaseTokenError("Missing sign-in token");

  const parts = idToken.split(".");
  if (parts.length !== 3) throw new FirebaseTokenError("Malformed sign-in token");
  const [headerB64, payloadB64, signatureB64] = parts;
  const header = decodePart<{ alg?: string; kid?: string }>(headerB64);
  const payload = decodePart<{
    aud?: string;
    iss?: string;
    sub?: string;
    exp?: number;
    iat?: number;
    auth_time?: number;
    phone_number?: string;
    firebase?: { sign_in_provider?: string };
  }>(payloadB64);

  if (header.alg !== "RS256" || !header.kid) throw new FirebaseTokenError("Unexpected token signature type");

  let certs = await googleCerts();
  if (!certs[header.kid]) certs = await googleCerts(true); // keys rotate
  const pem = certs[header.kid];
  if (!pem) throw new FirebaseTokenError("Token signed with an unknown key");

  // Google serves X.509 certificates; a bare public key is accepted too.
  const publicKey = pem.includes("BEGIN CERTIFICATE") ? new X509Certificate(pem).publicKey : createPublicKey(pem);
  const valid = createVerify("RSA-SHA256")
    .update(`${headerB64}.${payloadB64}`)
    .verify(publicKey, Buffer.from(signatureB64, "base64url"));
  if (!valid) throw new FirebaseTokenError("Token signature is invalid");

  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== projectId) throw new FirebaseTokenError("Token is for a different Firebase project");
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw new FirebaseTokenError("Token issuer mismatch");
  if (!payload.sub || typeof payload.sub !== "string") throw new FirebaseTokenError("Token has no subject");
  if (typeof payload.exp !== "number" || payload.exp + CLOCK_SKEW_S < now) throw new FirebaseTokenError("Sign-in token expired", "EXPIRED");
  if (typeof payload.iat !== "number" || payload.iat - CLOCK_SKEW_S > now) throw new FirebaseTokenError("Token issued in the future");
  if (typeof payload.auth_time !== "number" || now - payload.auth_time > MAX_AUTH_AGE_S) {
    throw new FirebaseTokenError("Phone verification is too old — request a new code", "EXPIRED");
  }
  if (payload.firebase?.sign_in_provider !== "phone") {
    throw new FirebaseTokenError("Not a phone sign-in", "WRONG_PROVIDER");
  }
  const phone = payload.phone_number;
  if (typeof phone !== "string" || !/^\+[1-9]\d{6,14}$/.test(phone)) {
    throw new FirebaseTokenError("Token has no valid phone number", "WRONG_PROVIDER");
  }
  return { uid: payload.sub, phoneNumber: phone, authTime: payload.auth_time };
}

/** For tests: forget cached signing keys. */
export function _resetFirebaseCertCache(): void {
  certCache = null;
}
