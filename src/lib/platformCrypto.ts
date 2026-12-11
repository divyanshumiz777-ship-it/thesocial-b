import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Keyed hashing and encryption for college emails and crush picks
 * (CLAUDE.md §6.3, §12.2). Secrets come from the environment only:
 *
 *   PLATFORM_HMAC_SECRET  any long random string
 *   PLATFORM_ENC_KEY      32 bytes, base64 (openssl rand -base64 32)
 *
 * Outside production a missing secret is derived from JWT_SECRET so local
 * runs and tests work; in production the features refuse to run instead
 * (isPlatformCryptoConfigured() === false → routes answer 503).
 * Never log these values or anything they protect.
 */

function deriveFromJwtSecret(label: string, jwtSecret: string): Buffer {
  return createHash("sha256").update(`thesocial-dev:${label}:${jwtSecret}`).digest();
}

function devDerived(label: string): Buffer | null {
  if (process.env.NODE_ENV === "production") return null;
  const base = process.env.JWT_SECRET;
  if (!base) return null;
  return deriveFromJwtSecret(label, base);
}

function parseHmacSecret(s: string | undefined): Buffer | null {
  return s && s.length >= 16 ? Buffer.from(s, "utf8") : null;
}

function parseEncKey(s: string | undefined): Buffer | null {
  if (!s) return null;
  const key = Buffer.from(s, "base64");
  return key.length === 32 ? key : null;
}

function hmacKey(): Buffer | null {
  const s = process.env.PLATFORM_HMAC_SECRET;
  if (s) return parseHmacSecret(s) ?? devDerived("hmac");
  return devDerived("hmac");
}

function encKey(): Buffer | null {
  const s = process.env.PLATFORM_ENC_KEY;
  if (s) return parseEncKey(s);
  return devDerived("enc");
}

/**
 * A complete key set, for code that has to work with keys other than this
 * process's env — i.e. migration 016 re-keying data written by a backend
 * that ran with different keys. Everything else uses the env keys.
 */
export interface PlatformKeys {
  hmac: Buffer;
  enc: Buffer;
}

/** Keys from explicit secret values (same formats as the env vars), or null if invalid. */
export function platformKeysFrom(hmacSecret: string | undefined, encKeyB64: string | undefined): PlatformKeys | null {
  const hmac = parseHmacSecret(hmacSecret);
  const enc = parseEncKey(encKeyB64);
  return hmac && enc ? { hmac, enc } : null;
}

/** The keys a non-production backend derives from JWT_SECRET when no PLATFORM_* secrets are set. */
export function devPlatformKeys(jwtSecret: string): PlatformKeys {
  return { hmac: deriveFromJwtSecret("hmac", jwtSecret), enc: deriveFromJwtSecret("enc", jwtSecret) };
}

function hmacWith(key: Buffer, value: string): string {
  return createHmac("sha256", key).update(value, "utf8").digest("hex");
}

export function emailHashWith(keys: PlatformKeys, email: string): string {
  return hmacWith(keys.hmac, `email:${normalizeEmail(email)}`);
}

export function pairHashWith(keys: PlatformKeys, fromEmail: string, toEmail: string): string {
  return hmacWith(keys.hmac, `pair:${normalizeEmail(fromEmail)}→${normalizeEmail(toEmail)}`);
}

export function encryptWith(keys: PlatformKeys, plain: string): string {
  return encryptWithKey(keys.enc, plain);
}

export function decryptWith(keys: PlatformKeys, token: string): string {
  return decryptWithKey(keys.enc, token);
}

function encryptWithKey(key: Buffer, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ["v1", iv.toString("base64url"), tag.toString("base64url"), ct.toString("base64url")].join(".");
}

function decryptWithKey(key: Buffer, token: string): string {
  const [v, ivB, tagB, ctB] = token.split(".");
  if (v !== "v1" || !ivB || !tagB || ctB === undefined) throw new Error("Malformed ciphertext");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB, "base64url"));
  decipher.setAuthTag(Buffer.from(tagB, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ctB, "base64url")), decipher.final()]).toString("utf8");
}

export function isPlatformCryptoConfigured(): boolean {
  return hmacKey() !== null && encKey() !== null;
}

export class PlatformCryptoUnavailable extends Error {
  constructor() {
    super("PLATFORM_HMAC_SECRET / PLATFORM_ENC_KEY are not configured");
  }
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function hmacHex(value: string): string {
  const key = hmacKey();
  if (!key) throw new PlatformCryptoUnavailable();
  return hmacWith(key, value);
}

/** HMAC(lower(email)) — college-email identity and crush targetHash. */
export function emailHash(email: string): string {
  return hmacHex(`email:${normalizeEmail(email)}`);
}

/** HMAC(lower(from) + "→" + lower(to)) — unique per directed pick. */
export function pairHash(fromEmail: string, toEmail: string): string {
  return hmacHex(`pair:${normalizeEmail(fromEmail)}→${normalizeEmail(toEmail)}`);
}

/** AES-256-GCM, output "v1.<iv>.<tag>.<ciphertext>" (base64url parts). */
export function encryptString(plain: string): string {
  const key = encKey();
  if (!key) throw new PlatformCryptoUnavailable();
  return encryptWithKey(key, plain);
}

export function decryptString(token: string): string {
  const key = encKey();
  if (!key) throw new PlatformCryptoUnavailable();
  return decryptWithKey(key, token);
}

/** Constant-time compare of two hex digests. */
export function sameHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  return ab.length === bb.length && ab.length > 0 && timingSafeEqual(ab, bb);
}
