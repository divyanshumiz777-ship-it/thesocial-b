/**
 * AI service client (gateway → internal Python microservices).
 *
 * SKELETON ONLY (Batch 2). This module is intentionally NOT imported by any
 * route or by server.ts, so it has zero effect on application behavior. It
 * provides the transport the gateway will use in a LATER batch to call the
 * Recommendation Service (and, later, the Chat Service):
 *   - per-request timeout (AbortController),
 *   - a simple per-target circuit breaker,
 *   - the shared `X-Internal-Token` secret,
 *   - forwarding of the JWT-verified user id as `X-User-Id`.
 *
 * No business logic lives here yet — only transport scaffolding. The feed
 * fallback wiring (and the only callers of this module) arrive in a later batch.
 */

import logger from "./logger.ts";

const REC_SERVICE_URL = process.env.REC_SERVICE_URL || "";
const CHAT_SERVICE_URL = process.env.CHAT_SERVICE_URL || "";
const INTERNAL_SERVICE_TOKEN = process.env.INTERNAL_SERVICE_TOKEN || "";
const REC_SERVICE_ENABLED =
  (process.env.REC_SERVICE_ENABLED || "false").toLowerCase() === "true";

/** Default per-request timeout (ms). Feed calls will use a tighter budget. */
const DEFAULT_TIMEOUT_MS = 2000;

/**
 * Circuit breaker tuning. Threshold raised from 5→8: a single Render
 * free-tier cold start can produce a burst of near-simultaneous 502s across
 * several unrelated user requests (each one still only counts once here,
 * since callInternalService's own internal retries resolve to a single
 * success/failure per logical call) — 8 gives per-call retries more room to
 * actually land a success before the breaker starts skipping calls outright.
 */
const FAILURE_THRESHOLD = 8; // consecutive failures before opening
const OPEN_DURATION_MS = 30_000; // stay open this long before a half-open retry

export interface InternalCallOptions {
  /** HTTP method. Defaults to "POST". */
  method?: "GET" | "POST";
  /** JSON-serializable request body (POST only). */
  body?: unknown;
  /** JWT-verified user id, forwarded to the service as `X-User-Id`. */
  userId?: string;
  /** Per-request timeout in milliseconds. */
  timeoutMs?: number;
  /** Retries for transient upstream failures (Render cold starts, 502/503/504). */
  retries?: number;
  /**
   * Base backoff between retries, in ms — actual delay is retryDelayMs *
   * (attempt + 1). Defaults to 500ms, right for latency-sensitive callers
   * (the feed's 250ms budget) that want to fail fast to their fallback.
   * A Render free-tier cold start surfaces as a FAST 502 (not a hang) for
   * the ~20-40s the instance takes to boot, so surviving one needs backoff
   * long enough to span that window, not a longer per-attempt timeout.
   */
  retryDelayMs?: number;
  /**
   * Total wall-clock budget across all attempts and backoff, in ms. Each
   * attempt's timeout is capped to what's left, and no retry is started once
   * the budget can't cover its backoff — so a long per-attempt timeout (needed
   * to ride out a cold boot) can't stack into a request that hangs for many
   * minutes when the service is genuinely down. Unset = no overall cap.
   */
  deadlineMs?: number;
}

export interface InternalCallResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  /** Set when the call failed, was misconfigured, or the breaker was open. */
  error?: string;
}

/** Per-target circuit breaker state, keyed by base URL. */
interface BreakerState {
  failures: number;
  openUntil: number; // epoch ms; 0 = closed
}

const breakers = new Map<string, BreakerState>();

function getBreaker(target: string): BreakerState {
  let state = breakers.get(target);
  if (!state) {
    state = { failures: 0, openUntil: 0 };
    breakers.set(target, state);
  }
  return state;
}

function recordSuccess(target: string): void {
  const state = getBreaker(target);
  state.failures = 0;
  state.openUntil = 0;
}

function recordFailure(target: string): void {
  const state = getBreaker(target);
  state.failures += 1;
  if (state.failures >= FAILURE_THRESHOLD) {
    state.openUntil = Date.now() + OPEN_DURATION_MS;
  }
}

/** True when the breaker for a target is currently open (skip the call). */
function isBreakerOpen(target: string): boolean {
  return getBreaker(target).openUntil > Date.now();
}

/** Retry-After (seconds or an HTTP date) as milliseconds, capped at 30s; null if absent/invalid. */
export function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.min(ms, 30_000);
}

/**
 * Low-level transport: call an internal AI service with timeout, breaker, and
 * gateway identity headers. Never throws — returns a normalized result so a
 * caller can fall back cleanly (e.g. to the heuristic recommender). Callers
 * and fallback wiring are added in a later batch.
 */
export async function callInternalService<T = unknown>(
  baseUrl: string,
  path: string,
  options: InternalCallOptions = {}
): Promise<InternalCallResult<T>> {
  if (!baseUrl) {
    logger.warn({ path }, "callInternalService: CHAT_SERVICE_URL is not set — call skipped");
    return { ok: false, status: 0, data: null, error: "service url not configured" };
  }
  if (!INTERNAL_SERVICE_TOKEN) {
    logger.warn({ path }, "callInternalService: INTERNAL_SERVICE_TOKEN is not set — call skipped");
    return { ok: false, status: 0, data: null, error: "internal token not configured" };
  }
  if (isBreakerOpen(baseUrl)) {
    logger.warn({ baseUrl, path }, "callInternalService: circuit breaker OPEN — call skipped");
    return { ok: false, status: 0, data: null, error: "circuit open" };
  }

  const {
    method = "POST",
    body,
    userId,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retries = 0,
    retryDelayMs = 500,
    deadlineMs,
  } = options;
  const startedAt = Date.now();
  const remainingMs = () =>
    deadlineMs === undefined ? Number.POSITIVE_INFINITY : deadlineMs - (Date.now() - startedAt);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Internal-Token": INTERNAL_SERVICE_TOKEN,
  };
  if (userId) headers["X-User-Id"] = userId;

  let lastResult: InternalCallResult<T> = {
    ok: false,
    status: 0,
    data: null,
    error: "request not attempted",
  };

  let retryAfterMs: number | null = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const attemptBudget = Math.min(timeoutMs, remainingMs());
    if (attemptBudget <= 0) break;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), attemptBudget);

    try {
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body:
          method === "POST" && body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      let data: T | null = null;
      try {
        data = (await response.json()) as T;
      } catch {
        data = null;
      }

      if (response.ok) {
        recordSuccess(baseUrl);
        logger.debug(
          { method, baseUrl, path, status: response.status, attempt },
          "ai service call OK"
        );
        return { ok: true, status: response.status, data };
      }

      lastResult = {
        ok: false,
        status: response.status,
        data,
        error: `upstream status ${response.status}`,
      };

      logger.warn(
        {
          method,
          baseUrl,
          path,
          status: response.status,
          body: data,
          attempt,
          // Render's edge says why it held/refused the request (e.g. a
          // sleeping free-tier instance) — the body is empty in that case.
          renderRouting: response.headers.get("x-render-routing") ?? undefined,
          retryAfter: response.headers.get("retry-after") ?? undefined,
        },
        "ai service call returned non-2xx"
      );

      // 429 joins the transient set: the chat-service itself never sends it,
      // it's Render's edge turning a request away while the free-tier
      // instance wakes ("couldn't reach the assistant" in production).
      if (![429, 502, 503, 504].includes(response.status) || attempt === retries) {
        break;
      }
      retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "unknown error";
      lastResult = { ok: false, status: 0, data: null, error: message };
      logger.warn({ baseUrl, path, error: message, attempt }, "ai service call failed");
      if (attempt === retries) break;
    } finally {
      clearTimeout(timer);
    }

    // Honour the edge's Retry-After when it sends one (capped), else back off.
    const delay = Math.max(retryDelayMs * (attempt + 1), retryAfterMs ?? 0);
    retryAfterMs = null;
    // Not worth sleeping into a retry that would have (almost) no time left.
    if (remainingMs() <= delay + 1_000) break;
    await new Promise((resolve) => setTimeout(resolve, delay));
  }

  recordFailure(baseUrl);
  return lastResult;
}

/**
 * Whether the Recommendation Service should be consulted for feeds.
 * Returns false unless the flag is on AND the service URL + token are set, so
 * the system stays on the heuristic recommender by default.
 */
export function isRecommendationServiceEnabled(): boolean {
  return (
    REC_SERVICE_ENABLED &&
    Boolean(REC_SERVICE_URL) &&
    Boolean(INTERNAL_SERVICE_TOKEN)
  );
}

/**
 * Fetch a personalized feed (ordered reel IDs) from the Recommendation Service.
 *
 * Returns the reel IDs, or null on any non-success: disabled, timeout,
 * unavailable, empty/invalid response, open circuit, or exhausted retries.
 * Never throws — callers fall back to the heuristic recommender.
 *
 * Defaults: 250ms timeout, 1 retry. The circuit breaker lives in
 * callInternalService; when it is open this returns null immediately (no retry).
 */
export async function fetchRecommendedFeed(
  userId: string,
  options: {
    limit?: number;
    seen?: string[];
    timeoutMs?: number;
    retries?: number;
  } = {}
): Promise<string[] | null> {
  if (!isRecommendationServiceEnabled()) return null;

  const { limit = 20, seen = [], timeoutMs = 250, retries = 1 } = options;
  const body = { user_id: userId, limit, seen };

  let attempt = 0;
  while (attempt <= retries) {
    const result = await callInternalService<{ items?: unknown }>(
      REC_SERVICE_URL,
      "/internal/v1/feed",
      { method: "POST", body, userId, timeoutMs }
    );

    if (result.ok && result.data && Array.isArray(result.data.items)) {
      const items = result.data.items.filter(
        (item: unknown): item is string => typeof item === "string"
      );
      return items.length > 0 ? items : null;
    }

    // Do not retry while the breaker is open — it returns fast and unchanged.
    if (result.error === "circuit open") return null;
    attempt += 1;
  }
  return null;
}

/** Configured base URLs + flag, exposed for the wiring batch. */
export const aiServiceConfig = {
  recommendationUrl: REC_SERVICE_URL,
  chatUrl: CHAT_SERVICE_URL,
  enabled: REC_SERVICE_ENABLED,
} as const;
