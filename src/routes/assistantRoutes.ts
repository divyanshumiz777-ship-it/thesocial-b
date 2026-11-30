import { Hono } from "hono";
import { authMiddleware } from "../middleware/authMiddleware.ts";
import {
  handleChat,
  handleSearch,
  handleGetCapabilities,
  handleGetConversations,
  handleGetConversation,
  handleReportAiContent,
  handleAssistantStatus,
  handleWarm,
} from "../controllers/assistantController.ts";

export const assistantRouter = new Hono();

// Public diagnostics, registered BEFORE the auth middleware (Hono runs
// handlers in registration order, and this one responds without next()).
assistantRouter.get("/status", handleAssistantStatus);

assistantRouter.use(authMiddleware);

assistantRouter.post("/warm", handleWarm);
assistantRouter.post("/chat", handleChat);
assistantRouter.post("/search", handleSearch);
assistantRouter.get("/capabilities", handleGetCapabilities);
assistantRouter.get("/conversations", handleGetConversations);
assistantRouter.get("/conversations/:id", handleGetConversation);
// Report an AI answer or digest (Google Play AI-generated content policy).
assistantRouter.post("/report", handleReportAiContent);
