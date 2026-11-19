import https from "node:https";
import dns from "node:dns";
import net from "node:net";

/**
 * Outgoing webhook delivery, shared by the manual "Test payload"/replay
 * endpoints (botController) and the automatic event firing (webhookEvents).
 *
 * Any user can create a server (making them its admin) and register a
 * webhook URL, and the backend then POSTs to it on demand. Delivery used to be
 * a plain fetch() of whatever URL was stored, with no timeout, following
 * redirects, and echoing 300 characters of any error response back to the
 * caller — so the backend could be pointed at localhost, the cloud metadata
 * endpoint or other private-network hosts and used to probe them (SSRF).
 *
 * Now: https only, standard port, no embedded credentials; the destination's
 * DNS answers are checked INSIDE the socket connect (custom lookup), so the
 * address actually dialled is the one that was vetted — a hostname can't pass
 * a check and then re-resolve to 127.0.0.1 (DNS rebinding). No redirects are
 * followed, a 5s timeout applies, and the response body is never read back.
 */

export const MAX_WEBHOOKS_PER_SERVER = 10;
const DELIVERY_TIMEOUT_MS = 5_000;

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;
}

function inV4Range(ip: string, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

const BLOCKED_V4: Array<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

export function isBlockedAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    return BLOCKED_V4.some(([base, bits]) => inV4Range(address, base, bits));
  }
  if (net.isIPv6(address)) {
    const lower = address.toLowerCase();
    // IPv4-mapped (::ffff:a.b.c.d) — judge the embedded IPv4 address.
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isBlockedAddress(mapped[1]);
    if (lower === "::" || lower === "::1") return true;
    const first = Number.parseInt(lower.split(":")[0] || "0", 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (lower.startsWith("64:ff9b:")) return true; // NAT64 — can reach private v4
    return false;
  }
  return true; // not an IP at all — refuse
}

/** Validates a URL when a webhook is created. Returns an error message or null. */
export function webhookUrlError(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2048) return "Enter a valid https:// URL";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "Enter a valid https:// URL";
  }
  if (url.protocol !== "https:") return "Webhook URLs must use https://";
  if (url.username || url.password) return "Webhook URLs can't contain credentials";
  if (url.port && url.port !== "443") return "Webhook URLs must use the standard https port";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return "That destination isn't allowed";
  }
  if (net.isIP(host) && isBlockedAddress(host)) return "That destination isn't allowed";
  return null;
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | dns.LookupAddress[],
  family?: number,
) => void;

function vettedLookup(hostname: string, options: dns.LookupOptions, callback: LookupCallback): void {
  dns.lookup(hostname, { all: true, family: options?.family ?? 0 }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const list = addresses as dns.LookupAddress[];
    if (list.length === 0 || list.some((a) => isBlockedAddress(a.address))) {
      const blocked = Object.assign(new Error("Destination address is not allowed"), {
        code: "EWEBHOOKBLOCKED",
      });
      return callback(blocked, "", 0);
    }
    if (options?.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

export async function postToWebhook(
  rawUrl: string,
  payload: unknown,
): Promise<{ status: "success" | "error"; error: string }> {
  const urlError = webhookUrlError(rawUrl);
  if (urlError) return { status: "error", error: urlError };
  const url = new URL(rawUrl);
  const body = JSON.stringify(payload ?? {});

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { status: "success" | "error"; error: string }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = https.request(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          "User-Agent": "TheSocial-Webhooks/1.0",
        },
        lookup: vettedLookup as unknown as net.LookupFunction,
        timeout: DELIVERY_TIMEOUT_MS,
      },
      (res) => {
        // The body is never read back to the caller — just drained.
        res.resume();
        const code = res.statusCode ?? 0;
        if (code >= 200 && code < 300) finish({ status: "success", error: "" });
        else if (code >= 300 && code < 400) finish({ status: "error", error: `Destination redirected (${code}); redirects aren't followed` });
        else finish({ status: "error", error: `Destination responded ${code}` });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      finish({ status: "error", error: "Destination timed out" });
    });
    req.on("error", (err: NodeJS.ErrnoException) => {
      finish({
        status: "error",
        error: err.code === "EWEBHOOKBLOCKED" ? "That destination isn't allowed" : "Failed to reach destination",
      });
    });
    req.end(body);
  });
}
