import { Hono } from "hono";
import { authMiddleware } from "../middleware/authMiddleware.ts";
import {
  getStatusFeed,
  createStatus,
  deleteStatus,
  markStatusViewed,
  getStatusViewers,
  getStatusPrivacy,
  updateStatusPrivacy,
  muteStatusUser,
  unmuteStatusUser,
} from "../controllers/statusController.ts";

// Status updates (24h) — see controllers/statusController.ts.
const statusRoutes = new Hono();
statusRoutes.use("*", authMiddleware);

statusRoutes.get("/feed", getStatusFeed);
statusRoutes.get("/privacy", getStatusPrivacy);
statusRoutes.put("/privacy", updateStatusPrivacy);
statusRoutes.post("/mute/:userId", muteStatusUser);
statusRoutes.delete("/mute/:userId", unmuteStatusUser);
statusRoutes.post("/", createStatus);
statusRoutes.delete("/:id", deleteStatus);
statusRoutes.post("/:id/view", markStatusViewed);
statusRoutes.get("/:id/viewers", getStatusViewers);

export default statusRoutes;
