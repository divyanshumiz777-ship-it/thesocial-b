/**
 * Assistant controller — pure gateway.
 *
 * Each handler: verify auth → validate input → forward to chat service →
 * return the service response verbatim. Hono never generates response text,
 * never calls Qdrant, never calls Gemini. All AI logic lives in the chat service.
 */

import { Context } from "hono";
import {
  isChatServiceEnabled,
  forwardChat,
  forwardSearch,
  forwardGetConversations,
  forwardGetConversation,
  forwardGetCapabilities,
  probeAssistant,
  ensureChatServiceAwake,
  type AssistantStatus,
} from "../lib/chatServiceClient.ts";
import logger from "../lib/logger.ts";
import AiContentReport, { AI_REPORT_REASONS, AI_REPORT_SURFACES } from "../models/AiContentReport.ts";

interface JwtUser {
  id: string;
  email: string;
}

function getUser(c: Context): JwtUser | null {
  return (c.get("user") as JwtUser) ?? null;
}

const MAX_MESSAGE_CHARS = 2000;
const MAX_HISTORY_TURNS = 6;
const MAX_HISTORY_CHARS = 1000;

/** Prior turns the client shows on screen, so follow-ups ("and yesterday?")
 * have context. Only the caller's own conversation with the assistant —
 * bounded, typed, and never trusted for anything but prompt context. */
function sanitizeHistory(raw: unknown): Array<{ role: "user" | "assistant"; content: string }> {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (t): t is { role: "user" | "assistant"; content: string } =>
        !!t &&
        typeof t === "object" &&
        ((t as any).role === "user" || (t as any).role === "assistant") &&
        typeof (t as any).content === "string" &&
        (t as any).content.trim().length > 0,
    )
    .slice(-MAX_HISTORY_TURNS)
    .map((t) => ({ role: t.role, content: t.content.slice(0, MAX_HISTORY_CHARS) }));
}

// ── GET /api/v1/assistant/status (public) ─────────────────────────────────────
// Which link in app → gateway → chat-service → Groq is broken, as coarse
// states (see probeAssistant). Public so it can be checked without an
// account; cached for a minute and shared across callers so it can't be used
// to hammer the chat-service or Groq.

const STATUS_TTL_MS = 60_000;
let statusCache: { at: number; value: Promise<AssistantStatus> } | null = null;

export async function handleAssistantStatus(c: Context) {
  if (!statusCache || Date.now() - statusCache.at > STATUS_TTL_MS) {
    statusCache = { at: Date.now(), value: probeAssistant() };
  }
  const status = await statusCache.value;
  const healthy = status.chatService === "ok" && (status.llm === "ok" || status.llm === null);
  return c.json(status, healthy ? 200 : 503);
}

// ── POST /api/v1/assistant/warm ───────────────────────────────────────────────
// Sent by the web panel and the app's assistant screen when they OPEN, so a
// chat-service asleep on Render's free tier starts waking while the person is
// still typing (see ensureChatServiceAwake). Returns at once.
export async function handleWarm(c: Context) {
  if (!getUser(c)) return c.json({ error: "Unauthorized" }, 401);
  if (isChatServiceEnabled()) void ensureChatServiceAwake();
  return c.json({ ok: true }, 202);
}

// ── POST /api/v1/assistant/chat ───────────────────────────────────────────────

export async function handleChat(c: Context) {
  const user = getUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);

  if (!isChatServiceEnabled()) {
    return c.json({ error: "AI assistant is not available" }, 503);
  }

  let body: Record<string, unknown>;
  try {
    body = await c.req.json<Record<string, unknown>>();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) {
    return c.json({ error: "message is required" }, 400);
  }
  // Every message is an LLM call against one shared Groq quota; an
  // unbounded message let a single user burn it for everyone.
  if (message.length > MAX_MESSAGE_CHARS) {
    return c.json(
      { error: `Messages to the assistant can be up to ${MAX_MESSAGE_CHARS} characters.` },
      400,
    );
  }

  const conversationId =
    typeof body.conversationId === "string" ? body.conversationId : undefined;

  const result = await forwardChat(user.id, {
    message,
    conversation_id: conversationId,
    history: sanitizeHistory(body.history),
  });

  if (!result) {
    return c.json({ error: "AI assistant is temporarily unavailable" }, 503);
  }

  return c.json(result, 200);
}

// ── POST /api/v1/assistant/search ─────────────────────────────────────────────

export async function handleSearch(c: Context) {
  const user = getUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);

  if (!isChatServiceEnabled()) {
    return c.json({ error: "AI assistant is not available" }, 503);
  }

  let body: Record<string, unknown>;
  try {
    body = await c.req.json<Record<string, unknown>>();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const query = typeof body.query === "string" ? body.query.trim() : "";
  if (!query) {
    return c.json({ error: "query is required" }, 400);
  }

  const types = Array.isArray(body.types)
    ? (body.types as unknown[]).filter((t): t is string => typeof t === "string")
    : undefined;

  // Clamp defensively even though chat-service validates too — a caller
  // sending an out-of-range value should get a working (clamped) request
  // rather than a 422 bubbled up from a service most callers don't know exists.
  const rawLimit = typeof body.limit === "number" ? body.limit : undefined;
  const limit = rawLimit !== undefined ? Math.min(50, Math.max(1, Math.floor(rawLimit))) : undefined;
  const rawOffset = typeof body.offset === "number" ? body.offset : undefined;
  const offset = rawOffset !== undefined ? Math.max(0, Math.floor(rawOffset)) : undefined;

  const result = await forwardSearch(user.id, { query, types, limit, offset });

  if (!result) {
    return c.json({ error: "Search is temporarily unavailable" }, 503);
  }

  return c.json(result, 200);
}

// ── GET /api/v1/assistant/capabilities ────────────────────────────────────────

export async function handleGetCapabilities(c: Context) {
  const user = getUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);

  if (!isChatServiceEnabled()) {
    logger.warn(
      { chatServiceUrl: process.env.CHAT_SERVICE_URL || "(unset)", tokenSet: Boolean(process.env.INTERNAL_SERVICE_TOKEN) },
      "capabilities: chat service not enabled — returning empty registry"
    );
    return c.json({ capabilities: [] }, 200);
  }

  logger.debug(
    { method: "GET", path: "/internal/v1/capabilities", userId: user.id },
    "capabilities: HOP-2 → forwarding to chat service"
  );

  const result = await forwardGetCapabilities(user.id);

  if (!result) {
    logger.error(
      { method: "GET", path: "/internal/v1/capabilities" },
      "capabilities: HOP-2 ← chat service returned null (unreachable, timeout, or non-200)"
    );
    return c.json({ capabilities: [] }, 200);
  }

  logger.debug(
    { count: result.capabilities.length },
    "capabilities: HOP-2 ← 200 OK from chat service"
  );
  return c.json(result, 200);
}

// ── GET /api/v1/assistant/conversations ──────────────────────────────────────

export async function handleGetConversations(c: Context) {
  const user = getUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);

  if (!isChatServiceEnabled()) {
    return c.json({ conversations: [] }, 200);
  }

  const result = await forwardGetConversations(user.id);
  // Stub until the chat service implements conversation storage.
  return c.json(result ?? { conversations: [] }, 200);
}

// ── GET /api/v1/assistant/conversations/:id ───────────────────────────────────

export async function handleGetConversation(c: Context) {
  const user = getUser(c);
  if (!user) return c.json({ error: "Unauthorized" }, 401);

  const conversationId = c.req.param("id");
  if (!conversationId) {
    return c.json({ error: "conversation id is required" }, 400);
  }

  if (!isChatServiceEnabled()) {
    return c.json({ id: conversationId, messages: [] }, 200);
  }

  const result = await forwardGetConversation(user.id, conversationId);
  // Stub until the chat service implements conversation storage.
  return c.json(result ?? { id: conversationId, messages: [] }, 200);
}

// ── Reporting AI output ──────────────────────────────────────────────────────
// Google Play's AI-generated content policy: users must be able to report or
// flag offensive AI output without leaving the app. Stored for review in
// AiContentReport (admins list them via GET /api/v1/admin/ai-reports).
export const handleReportAiContent = async (c: Context) => {
  const user = c.get("user");
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const surface = typeof body.surface === "string" ? body.surface : "";
  const reason = typeof body.reason === "string" ? body.reason : "";
  const content = typeof body.content === "string" ? body.content.trim() : "";
  if (!(AI_REPORT_SURFACES as readonly string[]).includes(surface)) {
    return c.json({ error: "Unknown surface" }, 400);
  }
  if (!(AI_REPORT_REASONS as readonly string[]).includes(reason)) {
    return c.json({ error: `A valid reason is required (${AI_REPORT_REASONS.join(", ")})` }, 400);
  }
  if (!content) return c.json({ error: "Nothing to report" }, 400);
  const clip = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
  try {
    await AiContentReport.create({
      reporter: user.id,
      surface,
      reason,
      details: clip(body.details, 1000),
      content: content.slice(0, 8000),
      prompt: clip(body.prompt, 2000),
      conversationId: clip(body.conversationId, 100),
    });
    return c.json({ message: "Thanks — we'll review this response." }, 201);
  } catch (err) {
    console.error("handleReportAiContent error:", err);
    return c.json({ error: "Couldn't send the report" }, 500);
  }
};
