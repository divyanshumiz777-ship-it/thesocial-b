import { Hono } from "hono";
import { authMiddleware } from "../middleware/authMiddleware.ts";
import {
  createTicket,
  listMyTickets,
  getMyTicket,
  replyToMyTicket,
  closeMyTicket,
} from "../controllers/supportController.ts";

// "Help & feedback" tickets — see controllers/supportController.ts. Admin
// routes live under /api/v1/admin/support (adminRoutes.ts).
const supportRoutes = new Hono();

supportRoutes.use("*", authMiddleware);
supportRoutes.post("/tickets", createTicket);
supportRoutes.get("/tickets", listMyTickets);
supportRoutes.get("/tickets/:id", getMyTicket);
supportRoutes.post("/tickets/:id/reply", replyToMyTicket);
supportRoutes.post("/tickets/:id/close", closeMyTicket);

export default supportRoutes;
