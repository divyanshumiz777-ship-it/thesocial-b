/**
 * Username (handle) rules — pure functions, no database access, so the User
 * model's save hook, controllers, migrations and tests can all share them.
 *
 * A username is the unique, public @handle people search for and share:
 *   - 3–30 characters: lowercase letters, digits, underscore and period
 *   - at least one letter (so a handle never looks like an id or a number)
 *   - no period at the start or end, and never two periods in a row
 *   - not on the reserved list (staff/system words, app routes)
 * Stored lowercase, so "@Maya" and "@maya" are the same handle.
 */

export const USERNAME_MIN = 3;
export const USERNAME_MAX = 30;

const USERNAME_RE = /^(?=.*[a-z])(?!\.)(?!.*\.\.)(?!.*\.$)[a-z0-9._]{3,30}$/;

const RESERVED = new Set([
  "about", "account", "admin", "administrator", "api", "app", "assistant",
  "auth", "billing", "bot", "community", "contact", "creator", "deleted",
  "deleteduser", "discover", "everyone", "explore", "help", "here", "home",
  "invite", "login", "logout", "me", "mod", "moderator", "null", "official",
  "owner", "privacy", "profile", "reels", "register", "root", "security",
  "settings", "signin", "signout", "signup", "staff", "support", "system",
  "team", "terms", "the_social", "thesocial", "thesocialapp", "undefined",
  "user", "users", "verified", "www",
]);

// Handles that would pass for staff or the platform itself ("support_help",
// "thesocial.team").
const RESERVED_PREFIXES = ["thesocial", "the_social", "the.social", "admin", "support", "official", "moderator", "staff"];

/** Trim, drop a leading "@" and lowercase — what the user typed, as stored. */
export function normalizeUsername(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/^@+/, "").toLowerCase();
}

/** Why `username` (already normalized) can't be used, or null if it can. */
export function usernameError(username: string): string | null {
  if (username.length < USERNAME_MIN) return `Usernames need at least ${USERNAME_MIN} characters.`;
  if (username.length > USERNAME_MAX) return `Usernames can be at most ${USERNAME_MAX} characters.`;
  if (/[^a-z0-9._]/.test(username)) return "Use only letters, numbers, underscores and periods.";
  if (!/[a-z]/.test(username)) return "Include at least one letter.";
  if (username.startsWith(".") || username.endsWith(".")) return "Usernames can't start or end with a period.";
  if (username.includes("..")) return "Usernames can't have two periods in a row.";
  if (RESERVED.has(username) || RESERVED_PREFIXES.some((p) => username.startsWith(p))) {
    return "That username is reserved.";
  }
  return USERNAME_RE.test(username) ? null : "That username isn't allowed.";
}

export function isValidUsername(username: string): boolean {
  return usernameError(username) === null;
}

const DIACRITICS_RE = /[̀-ͯ]/g;

/**
 * A readable starting point derived from a display name: "Divyanshu Mishra"
 * becomes "divyanshu_mishra"; a short name like "Al" stays "al" and gets a
 * number added by usernameCandidates. Names with no Latin letters, or that
 * would read as a reserved/staff handle, fall back to "user" — the email
 * address is never used, since a handle derived from it would publish part
 * of the address.
 */
export function usernameBaseFromName(name: unknown): string {
  const base = (typeof name === "string" ? name : "")
    .normalize("NFKD")
    .replace(DIACRITICS_RE, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 20)
    .replace(/_+$/g, "");
  if (!/[a-z]/.test(base)) return "user";
  // Too short is fine (a number is appended); anything else invalid isn't.
  const err = usernameError(base);
  return err === null || base.length < USERNAME_MIN ? base : "user";
}

function randomDigits(n: number): string {
  let s = "";
  for (let i = 0; i < n; i++) s += Math.floor(Math.random() * 10);
  return s;
}

/** Joins `base` and `suffix`, trimming the base so the result fits. */
function withSuffix(base: string, sep: string, suffix: string): string {
  const room = USERNAME_MAX - sep.length - suffix.length;
  const trimmed = base.slice(0, room).replace(/[._]+$/g, "");
  return `${trimmed}${sep}${suffix}`;
}

/**
 * Candidate handles for `base`, best first: the base itself (unless it's the
 * generic "user"), then numbered variants. Every candidate is valid; the
 * caller picks the first one nobody holds.
 */
export function usernameCandidates(base: string, count = 8): string[] {
  const out = new Set<string>();
  if (base !== "user" && isValidUsername(base)) out.add(base);
  let guard = 0;
  while (out.size < count && guard++ < count * 6) {
    const digits = randomDigits(2 + Math.min(4, Math.floor(guard / 3)));
    const sep = guard % 3 === 0 ? "." : guard % 3 === 1 ? "" : "_";
    const candidate = withSuffix(base, sep, digits);
    if (isValidUsername(candidate)) out.add(candidate);
  }
  return [...out];
}

/** Last-resort handle that can't collide in practice: user_<id tail>. */
export function fallbackUsername(id: unknown): string {
  return `user_${String(id).slice(-10)}${randomDigits(2)}`;
}
