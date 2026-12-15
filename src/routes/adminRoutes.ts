import { Hono } from "hono";
import { authMiddleware } from "../middleware/authMiddleware.ts";
import { requireAdmin } from "../middleware/adminMiddleware.ts";
import {
  getAdminStats,
  getAdminAnalytics,
  getAdminUsers,
  getAdminServers,
  getAdminReports,
  getServersForReportedUser,
  resolveReport,
  getAdminAppeals,
  resolveAppeal,
  getSystemHealthSnapshot,
  getSystemHealthSeries,
  getSystemHealthDependencies,
  getAdminAiReports,
  resolveAiReport,
} from "../controllers/adminController.ts";
import {
  adminListTickets,
  adminGetTicket,
  adminUpdateTicket,
  adminReplyToTicket,
} from "../controllers/supportController.ts";

const adminRouter = new Hono();

adminRouter.use(authMiddleware);
adminRouter.use(requireAdmin);

adminRouter.get("/stats", getAdminStats);
adminRouter.get("/analytics", getAdminAnalytics);
adminRouter.get("/users", getAdminUsers);
adminRouter.get("/servers", getAdminServers);
adminRouter.get("/reports", getAdminReports);
adminRouter.get("/reports/:userId/servers", getServersForReportedUser);
adminRouter.patch("/reports/:reportId/resolve", resolveReport);
adminRouter.get("/ai-reports", getAdminAiReports);
adminRouter.patch("/ai-reports/:reportId", resolveAiReport);
adminRouter.get("/appeals", getAdminAppeals);
adminRouter.patch("/appeals/:appealId/resolve", resolveAppeal);
adminRouter.get("/system-health", getSystemHealthSnapshot);
adminRouter.get("/system-health/series", getSystemHealthSeries);
adminRouter.get("/system-health/dependencies", getSystemHealthDependencies);
// Help & feedback tickets (supportController.ts); every write is audit-logged.
adminRouter.get("/support/tickets", adminListTickets);
adminRouter.get("/support/tickets/:id", adminGetTicket);
adminRouter.patch("/support/tickets/:id", adminUpdateTicket);
adminRouter.post("/support/tickets/:id/reply", adminReplyToTicket);

export { adminRouter };
