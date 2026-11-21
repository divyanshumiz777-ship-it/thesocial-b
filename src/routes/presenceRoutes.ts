import { Hono } from "hono";
import { authMiddleware } from "../middleware/authMiddleware.ts";
import { markSelfOffline, getLastSeen } from "../controllers/presenceController.ts";

const presenceRouter = new Hono();

presenceRouter.post("/offline", authMiddleware, markSelfOffline);
presenceRouter.post("/last-seen", authMiddleware, getLastSeen);

export default presenceRouter;
