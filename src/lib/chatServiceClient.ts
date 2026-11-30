/**
 * Chat service client (Hono gateway → AI Chat Service).
 *
 * Thin typed wrapper over the shared callInternalService transport (timeout,
 * circuit breaker, X-Internal-Token + X-User-Id headers, never throws).
 *
 * Hono is a PURE GATEWAY here: it never calls Qdrant, never calls Gemini, and
 * never generates response text itself. Every function simply forwards the
 * request and returns the chat service's response verbatim, or null on failure.
 */

import { callInternalService, aiServiceConfig } from "./aiServiceClient.ts";

const CHAT_URL = aiServiceConfig.chatUrl;

/**
 * The chat service runs on Render's free tier, which spins the instance down
 * after ~15 minutes idle. A cold start has been observed in production in TWO
 * distinct shapes, and a robust config has to survive both:
 *
 *   1. FAST-502: Render's edge instantly rejects with a ~200ms 502 while the
 *      instance is spun down. Each attempt fails near-instantly, so the
 *      per-attempt timeout is irrelevant here — what rides this out is
 *      RETRIES with backoff spaced far enough apart that a later attempt
 *      lands after the boot completes.
 *
 *   2. HANG: Render's edge instead HOLDS the request open during boot and
 *      only responds once the service is ready. Here the binding constraint
 *      is the per-attempt TIMEOUT — a short timeout aborts the held request
 *      mid-boot (well before the ~32s+ boot finishes) and no amount of
 *      retrying helps, because every attempt gets killed before the service
 *      can answer. Confirmed from a production log where 10-15s timeouts
 *      aborted every attempt across ~100s while a direct /health check on
 *      the same instance answered in ~1s once warm, and the internal
 *      endpoints returned full data once warm — i.e. not a service bug, just
 *      a boot slower than the timeout.
 *
 * So: a GENEROUS per-attempt timeout (rides out a held request through cold
 * boot in a single attempt — mode 2) PLUS retries with backoff (spans the
 * boot when attempts fast-fail — mode 1). Cold-boot duration is a property
 * of the SERVICE, not the endpoint, so the timeout is uniform across all
 * endpoints rather than differentiated — a warm capabilities/search/conv
 * call still returns in a few seconds; the long timeout is only the ceiling
 * for the cold-boot-held case.
 *
 * Budget (2026-11-16 — cold boots now take 60s or more):
 *   - per attempt: 120s, longer than a cold boot, so in the HANG mode a single
 *     attempt is held until the instance is up and then answered;
 *   - retries: backoff 8s, 16s, 24s, 32s, 40s… (linear), so in the FAST-502
 *     mode attempts land at ~0, 8, 24, 48, 80 and 120s — spanning a boot of up
 *     to ~2 minutes;
 *   - a TOTAL deadline caps the whole thing: 150s for anything a person is
 *     waiting on (the apps wait 165s, so the gateway always answers first),
 *     5 minutes for background work nobody waits on (indexing, captions,
 *     summaries). Without it, 120s attempts plus retries could hold a request
 *     for 10+ minutes when the service is actually down.
 * The circuit breaker in aiServiceClient.ts still caps the aggregate cost if
 * the service is genuinely down (opens after 8 failures).
 */
const REQUEST_TIMEOUT_MS = 120_000;
const RETRIES = 6;
const RETRY_DELAY_MS = 8_000;
const USER_FACING_DEADLINE_MS = 150_000;
const BACKGROUND_DEADLINE_MS = 300_000;

/** For calls a person is waiting on (chat, search, digest, palette). */
const USER_FACING_BUDGET = {
  timeoutMs: REQUEST_TIMEOUT_MS,
  retries: RETRIES,
  retryDelayMs: RETRY_DELAY_MS,
  deadlineMs: USER_FACING_DEADLINE_MS,
} as const;

// ── Waking a sleeping chat-service ────────────────────────────────────────────
// Render's free tier stops the chat-service after ~15 idle minutes, and while
// it boots (30-60s+) Render has answered in three different ways: a fast 502,
// holding the request, or dropping the connection after ~31s — and the odd
// other status. The retry budget above copes with some of those, but a status
// it doesn't retry (or the breaker) still failed the first question after a
// quiet spell: "works, then later the same error again".
//
// So before any call a person is waiting on, if the service hasn't been seen
// healthy recently, poll its public /health until it answers 200, THEN make
// the real call — every boot behaviour becomes the same short wait. Single-
// flight: concurrent requests share one wake-up. Clients also call
// POST /assistant/warm when the assistant opens, so the wait usually happens
// while the person is still typing.
const HEALTHY_FRESH_MS = 4 * 60_000;
const WAKE_POLL_MS = 3_000;
const WAKE_ATTEMPT_TIMEOUT_MS = 40_000;
const WAKE_MAX_MS = 110_000;
let lastHealthyAt = 0;
let waking: Promise<boolean> | null = null;

export function markChatServiceHealthy(): void {
  lastHealthyAt = Date.now();
}

/** Resolves once the chat-service answers /health (or after maxWaitMs); returns ms waited. */
export async function ensureChatServiceAwake(maxWaitMs = WAKE_MAX_MS): Promise<number> {
  if (!CHAT_URL || Date.now() - lastHealthyAt < HEALTHY_FRESH_MS) return 0;
  const startedAt = Date.now();
  if (!waking) {
    waking = (async () => {
      const deadline = Date.now() + maxWaitMs;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`${CHAT_URL}/health`, {
            signal: AbortSignal.timeout(Math.max(1_000, Math.min(WAKE_ATTEMPT_TIMEOUT_MS, deadline - Date.now()))),
          });
          if (res.ok) {
            markChatServiceHealthy();
            return true;
          }
        } catch {
          /* asleep, booting, or the connection was dropped — try again */
        }
        await new Promise((resolve) => setTimeout(resolve, WAKE_POLL_MS));
      }
      return false;
    })().finally(() => {
      waking = null;
    });
  }
  await waking;
  return Date.now() - startedAt;
}

/**
 * callInternalService for a call someone is waiting on: wakes the service
 * first, and shrinks the call's deadline by however long that took, so the
 * whole thing stays inside the clients' 165s.
 */
async function callUserFacing<T>(
  baseUrl: string,
  path: string,
  options: Parameters<typeof callInternalService>[2] = {},
): Promise<Awaited<ReturnType<typeof callInternalService<T>>>> {
  const waited = await ensureChatServiceAwake();
  const result = await callInternalService<T>(baseUrl, path, {
    ...options,
    deadlineMs: Math.max(30_000, (options.deadlineMs ?? USER_FACING_DEADLINE_MS) - waited),
  });
  if (result.ok) markChatServiceHealthy();
  return result;
}

/** For fire-and-forget calls nobody waits on. */
const BACKGROUND_BUDGET = {
  timeoutMs: REQUEST_TIMEOUT_MS,
  retries: RETRIES,
  retryDelayMs: RETRY_DELAY_MS,
  deadlineMs: BACKGROUND_DEADLINE_MS,
} as const;

// ── Response type definitions ─────────────────────────────────────────────────

export interface ChatCitation {
  id: string;
  source_type: string;
  source_id: string;
  title: string;
  score: number;
  metadata: Record<string, unknown>;
}

export interface ChatResponse {
  answer: string;
  citations: ChatCitation[];
  intent?: string;
}

export interface SearchResponse {
  results: ChatCitation[];
  has_more?: boolean;
}

export interface ConversationSummary {
  id: string;
  title?: string;
  created_at: string;
  updated_at: string;
}

export interface ConversationsResponse {
  conversations: ConversationSummary[];
}

export interface ConversationMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  citations?: ChatCitation[];
  created_at: string;
}

export interface ConversationResponse {
  id: string;
  messages: ConversationMessage[];
}

export interface CapabilityDef {
  name: string;
  label: string;
  icon: string;
  category: string;
  command: string;
  description: string;
  aliases: string[];
  slash: string[];
  examples: string[];
}

export interface CapabilitiesResponse {
  capabilities: CapabilityDef[];
}

export interface VoiceSessionSummaryResponse {
  summary: string;
  keyPoints: string[];
  actionItems: string[];
}

export interface TranscribeAudioResponse {
  text: string;
}

// ── Feature flag ──────────────────────────────────────────────────────────────

export function isChatServiceEnabled(): boolean {
  return Boolean(CHAT_URL) && Boolean(process.env.INTERNAL_SERVICE_TOKEN);
}

// ── Diagnostics ───────────────────────────────────────────────────────────────

export type AssistantLinkState =
  | "ok"
  | "not_configured" // CHAT_SERVICE_URL or INTERNAL_SERVICE_TOKEN missing here
  | "circuit_open" // recent calls kept failing; the gateway is pausing them
  | "token_rejected" // chat-service refused our INTERNAL_SERVICE_TOKEN
  | "timeout" // no answer in time (asleep and not waking, or hung)
  | "unreachable" // DNS/connection failure — wrong URL or service down
  | "error"; // chat-service answered with some other failure

export interface AssistantStatus {
  chatService: AssistantLinkState;
  /** Groq, as seen by the chat-service: ok | not_configured | auth_failed | unreachable | error. */
  llm: string | null;
  /** First configured model Groq still offers (null: relying on the live fallback). */
  model: string | null;
  /** HTTP status the chat-service answered with when it wasn't ok (0 = no answer). */
  upstreamStatus?: number;
  /** It was asleep: how long waking it took before this answer. */
  wokeAfterMs?: number;
  checkedAt: string;
}

/**
 * Which link in gateway → chat-service → Groq is broken, in coarse states
 * only (no URLs, tokens or error text), for GET /api/v1/assistant/status.
 * The app shows one generic "couldn't reach the assistant" for all of these.
 */
export async function probeAssistant(): Promise<AssistantStatus> {
  const checkedAt = new Date().toISOString();
  if (!isChatServiceEnabled()) {
    return { chatService: "not_configured", llm: null, model: null, checkedAt };
  }
  const ping = () =>
    callInternalService<{ llm?: { state?: string; model?: string | null } }>(
      CHAT_URL,
      "/internal/v1/ping?deep=1",
      // Long enough for a sleeping free-tier instance to boot once.
      { method: "GET", timeoutMs: 90_000, retries: 0 },
    );
  let result = await ping();
  // Asleep (any failure other than a rejected token): wake it the same way
  // user-facing calls do, then ask once more — so this reports the real state
  // of an awake service, plus how long waking took.
  let wokeAfterMs: number | undefined;
  if (!result.ok && result.status !== 401 && result.status !== 403 && result.error !== "circuit open") {
    const waited = await ensureChatServiceAwake(80_000);
    if (waited > 0) {
      wokeAfterMs = waited;
      result = await ping();
    }
  }
  if (result.ok) {
    markChatServiceHealthy();
    return {
      chatService: "ok",
      llm: result.data?.llm?.state ?? null,
      model: result.data?.llm?.model ?? null,
      ...(wokeAfterMs !== undefined ? { wokeAfterMs } : {}),
      checkedAt,
    };
  }
  const err = (result.error ?? "").toLowerCase();
  const chatService: AssistantLinkState =
    err === "circuit open"
      ? "circuit_open"
      : result.status === 401 || result.status === 403
        ? "token_rejected"
        : result.status === 0 && /abort|timeout/.test(err)
          ? "timeout"
          : result.status === 0
            ? "unreachable"
            : "error";
  return { chatService, llm: null, model: null, upstreamStatus: result.status, checkedAt };
}

// ── Typed forwarding helpers ──────────────────────────────────────────────────

export async function forwardChat(
  userId: string,
  body: {
    message: string;
    conversation_id?: string;
    history?: Array<{ role: "user" | "assistant"; content: string }>;
  }
): Promise<ChatResponse | null> {
  const result = await callUserFacing<ChatResponse>(
    CHAT_URL,
    "/internal/v1/chat",
    {
      method: "POST",
      body: { user_id: userId, ...body },
      userId,
      ...USER_FACING_BUDGET,
    }
  );
  return result.ok && result.data ? result.data : null;
}

export async function forwardSearch(
  userId: string,
  body: { query: string; types?: string[]; limit?: number; offset?: number }
): Promise<SearchResponse | null> {
  const result = await callUserFacing<SearchResponse>(
    CHAT_URL,
    "/internal/v1/search",
    {
      method: "POST",
      body: { user_id: userId, ...body },
      userId,
      ...USER_FACING_BUDGET,
    }
  );
  return result.ok && result.data ? result.data : null;
}

export async function forwardGetConversations(
  userId: string
): Promise<ConversationsResponse | null> {
  const result = await callUserFacing<ConversationsResponse>(
    CHAT_URL,
    "/internal/v1/conversations",
    { method: "GET", userId, ...USER_FACING_BUDGET }
  );
  return result.ok && result.data ? result.data : null;
}

export async function forwardGetConversation(
  userId: string,
  conversationId: string
): Promise<ConversationResponse | null> {
  const result = await callUserFacing<ConversationResponse>(
    CHAT_URL,
    `/internal/v1/conversations/${encodeURIComponent(conversationId)}`,
    { method: "GET", userId, ...USER_FACING_BUDGET }
  );
  return result.ok && result.data ? result.data : null;
}

export async function forwardGetCapabilities(
  userId: string
): Promise<CapabilitiesResponse | null> {
  const result = await callUserFacing<CapabilitiesResponse>(
    CHAT_URL,
    "/internal/v1/capabilities",
    { method: "GET", userId, ...USER_FACING_BUDGET }
  );
  return result.ok && result.data ? result.data : null;
}

// No `userId` forwarded (no X-User-Id) — this summarizes a session on behalf
// of all its participants, not a single querying user; the chat-service
// endpoint doesn't read that header. ACL for later retrieval comes from
// `allowedUserIds`, enforced the same way as every other RAG content type.
// Best-effort, fire-and-forget from every call site — the Mongo delete has
// already committed by the time this is called; a failure here only means
// the deleted content keeps surfacing through search/the assistant a while
// longer; it never blocks or reverts the actual delete operation.
export async function forwardDeleteContent(
  // "user": the account's profile vectors + their notifications (account
  // deactivate/delete — see accountController.ts).
  scope: "server" | "channel" | "source" | "conversation" | "group" | "user",
  id: string,
  sourceType?: string,
): Promise<boolean> {
  const result = await callInternalService<{ status: string }>(
    CHAT_URL,
    "/internal/v1/delete",
    {
      method: "POST",
      body: { scope, id, source_type: sourceType },
      ...BACKGROUND_BUDGET,
    }
  );
  return result.ok;
}

/**
 * Index one just-written document into the semantic store — the mirror image
 * of forwardDeleteContent above.
 *
 * Why this exists: the chat-service's full-ingest endpoint had no caller and
 * nothing scheduled it, so newly created communities, channels, threads,
 * reels and profiles were never searchable. The assistant's RAG path returned
 * nothing and answered real questions with "I couldn't find any matching data
 * on TheSocial."
 *
 * Call it fire-and-forget AFTER the Mongo write commits — exactly how
 * forwardDeleteContent is already called. Indexing must never fail a user's
 * write; the cost of a failure here is staleness in search, nothing more.
 *
 * `message` is deliberately not a supported source type: chat is high-volume
 * and embedding on the send path would be a hot-path cost. Messages remain on
 * the batch pass until that is designed with debouncing.
 */
export async function forwardIngestDocument(
  sourceType: "server" | "channel" | "thread" | "reel" | "user",
  id: string,
): Promise<boolean> {
  const result = await callInternalService<{ status: string }>(
    CHAT_URL,
    "/internal/v1/ingest/document",
    {
      method: "POST",
      body: { source_type: sourceType, id },
      ...BACKGROUND_BUDGET,
    }
  );
  return result.ok;
}

/**
 * Re-index a user's profile after it changes (name, bio, custom status,
 * privacy). The chat-service's single-document ingest first deletes the
 * profile's existing vectors, so switching a profile to private — or an
 * account becoming inactive — removes it from assistant search instead of
 * leaving the old public copy behind. Fire-and-forget.
 */
export function syncUserToAssistantIndex(userId: string): void {
  if (isChatServiceEnabled()) void forwardIngestDocument("user", userId);
}

// Live captions get a chunk roughly every few seconds for the length of a
// call — this is a continuous, LOSSY stream (missing one chunk just means
// one ~4s window of speech never got captioned, not a broken call), so it
// deliberately does NOT use the cold-start-survival timeout/retry budget
// every other forwarder in this file uses. A single slow/failed chunk
// should drop and let the next one (already on its way regardless) carry
// on, rather than piling up multiple in-flight long-timeout retries against
// a possibly-cold instance while new chunks keep arriving every few seconds.
const TRANSCRIBE_TIMEOUT_MS = 12_000;
const TRANSCRIBE_RETRIES = 0;

export async function forwardTranscribeAudio(
  userId: string,
  body: { audio_base64: string; mime_type: string }
): Promise<TranscribeAudioResponse | null> {
  const result = await callInternalService<TranscribeAudioResponse>(
    CHAT_URL,
    "/internal/v1/voice/transcribe-chunk",
    {
      method: "POST",
      body,
      userId,
      timeoutMs: TRANSCRIBE_TIMEOUT_MS,
      retries: TRANSCRIBE_RETRIES,
    }
  );
  return result.ok && result.data ? result.data : null;
}

// Fires the instant someone joins a Voice/Video channel that has
// transcription enabled (see server.ts's webrtc:join handler) — well before
// the consent banner is even shown, let alone before any real audio chunk
// exists to send. Deliberately uses the FULL cold-start-survival budget
// (unlike forwardTranscribeAudio above): this call's entire purpose is to
// absorb a Render free-tier cold boot (~20-100s, see this file's top
// comment) in the background while the user is still clicking through the
// join/consent UI, so that by the time the first real caption chunk goes
// out, the instance is already warm and lands well inside
// TRANSCRIBE_TIMEOUT_MS's tight budget instead of racing a cold start with
// zero retries. Fire-and-forget from the caller — a failed warm-up isn't
// itself an error, it just means the first real chunk has to ride out the
// cold start on its own, exactly as it would have without this.
export async function warmChatService(): Promise<void> {
  await ensureChatServiceAwake(BACKGROUND_DEADLINE_MS);
}

export async function forwardSummarizeVoiceSession(body: {
  session_id: string;
  channel_id: string;
  server_id: string;
  channel_name: string;
  server_name: string;
  visibility: "public" | "private";
  allowed_user_ids: string[];
  participants: string[];
  segments: Array<{ sender: string; text: string }>;
}): Promise<VoiceSessionSummaryResponse | null> {
  const result = await callInternalService<VoiceSessionSummaryResponse>(
    CHAT_URL,
    "/internal/v1/voice/summarize",
    {
      method: "POST",
      body,
      ...BACKGROUND_BUDGET,
    }
  );
  return result.ok && result.data ? result.data : null;
}

export interface ModerationTriageResponse {
  severity: "low" | "medium" | "high";
  suggestedAction: "none" | "warn" | "mute" | "ban" | "escalate";
  rationale: string;
}

// Fire-and-forget from reportController.ts right after a report is created —
// this only ever prioritizes the admin queue (severity/suggested action),
// never gates or auto-actions the report itself. A null return (chat-service
// down, cold start, etc.) just means the report stays untriaged.
export async function forwardModerationTriage(body: {
  reason: string;
  details?: string;
  content_type?: string;
  snippet?: string;
}): Promise<ModerationTriageResponse | null> {
  const result = await callInternalService<ModerationTriageResponse>(
    CHAT_URL,
    "/internal/v1/moderation/triage",
    {
      method: "POST",
      body,
      ...BACKGROUND_BUDGET,
    }
  );
  return result.ok && result.data ? result.data : null;
}

export interface CatchMeUpResponse {
  digest: string;
  since: string;
  totalMessageCount: number;
  totalMentionCount: number;
  servers: Array<{
    serverId: string;
    serverName: string;
    messageCount: number;
    mentionCount: number;
    topChannel: string | null;
  }>;
  dmHighlights?: Array<{
    text: string;
    sender: string;
    conversationId: string;
    ts: string;
  }>;
  reelHighlights?: Array<{
    reelId: string;
    creatorName: string;
    caption: string;
    ts: string;
  }>;
}

export async function forwardCatchMeUpDigest(
  userId: string,
  since: string
): Promise<CatchMeUpResponse | null> {
  const result = await callUserFacing<CatchMeUpResponse>(
    CHAT_URL,
    "/internal/v1/digest/catch-me-up",
    {
      method: "POST",
      body: { since },
      userId,
      ...USER_FACING_BUDGET,
    }
  );
  return result.ok && result.data ? result.data : null;
}

export interface ReelCaptionsResponse {
  vtt: string;
}

// Fire-and-forget from reelController.ts right after a reel is created — a
// null return just means the reel stays without captions; it never blocks
// or retries reel creation. Downloading + transcribing a full video takes
// longer than a warm chat/search call, so this reuses the same cold-start-
// survival budget as every other non-latency-sensitive forwarder in this file.
export async function forwardGenerateReelCaptions(
  videoUrl: string
): Promise<ReelCaptionsResponse | null> {
  const result = await callInternalService<ReelCaptionsResponse>(
    CHAT_URL,
    "/internal/v1/reels/generate-captions",
    {
      method: "POST",
      body: { video_url: videoUrl },
      ...BACKGROUND_BUDGET,
    }
  );
  return result.ok && result.data ? result.data : null;
}
