import { Hono } from "hono";
import { authMiddleware } from "../middleware/authMiddleware.ts";
import {
  confirmCollegeVerification,
  getPlatformProfile,
  listColleges,
  startCollegeVerification,
  updatePlatformProfile,
} from "../controllers/collegeController.ts";

// Mounted at /api/v1/college (see controllers/collegeController.ts).
const collegeRoutes = new Hono();

collegeRoutes.use(authMiddleware);
collegeRoutes.get("/list", listColleges);
collegeRoutes.get("/me", getPlatformProfile);
collegeRoutes.patch("/me", updatePlatformProfile);
collegeRoutes.post("/verify/start", startCollegeVerification);
collegeRoutes.post("/verify/confirm", confirmCollegeVerification);

export default collegeRoutes;
