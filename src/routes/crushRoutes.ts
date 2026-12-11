import { Hono } from "hono";
import { authMiddleware } from "../middleware/authMiddleware.ts";
import { requireAdmin } from "../middleware/adminMiddleware.ts";
import { requireAdult, requireCollege, requireCrushOptIn } from "../middleware/platformGuards.ts";
import {
  addPick,
  adminCreateEvent,
  adminListEvents,
  adminRevealEvent,
  allowMedia,
  getCrushEvent,
  getMediaState,
  listMatches,
  listMyPicks,
  removePick,
  revokeMedia,
  searchCrushCandidates,
  unmatch,
} from "../controllers/crushController.ts";

// Mounted at /api/v1/crush (see controllers/crushController.ts).
const crushRoutes = new Hono();

crushRoutes.use(authMiddleware);

// Admin scheduling — registered before the student guards.
crushRoutes.get("/admin/events", requireAdmin, adminListEvents);
crushRoutes.post("/admin/events", requireAdmin, adminCreateEvent);
crushRoutes.post("/admin/events/:id/reveal", requireAdmin, adminRevealEvent);

const student = [requireAdult, requireCollege] as const;
crushRoutes.get("/event", ...student, getCrushEvent);
crushRoutes.get("/picks", ...student, requireCrushOptIn, listMyPicks);
crushRoutes.post("/picks", ...student, requireCrushOptIn, addPick);
crushRoutes.delete("/picks/:id", ...student, requireCrushOptIn, removePick);
crushRoutes.get("/search", ...student, requireCrushOptIn, searchCrushCandidates);
crushRoutes.get("/matches", ...student, listMatches);
crushRoutes.post("/matches/:id/unmatch", ...student, unmatch);
crushRoutes.get("/chats/:id/media", ...student, getMediaState);
crushRoutes.post("/chats/:id/media/allow", ...student, allowMedia);
crushRoutes.post("/chats/:id/media/revoke", ...student, revokeMedia);

export default crushRoutes;
