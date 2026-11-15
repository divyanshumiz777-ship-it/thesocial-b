import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { authMiddleware } from "../middleware/authMiddleware.ts";
import { deactivateAccount, deleteAccount } from "../controllers/accountController.ts";
import { accountActionSchema } from "../lib/validators.ts";

// Self-service account lifecycle — see controllers/accountController.ts.
const accountRoutes = new Hono();

const onInvalid = (result: any, c: any) => {
  if (!result.success) {
    return c.json({ message: result.error?.issues?.[0]?.message || "Invalid request data" }, 400);
  }
};

accountRoutes.post(
  "/deactivate",
  authMiddleware,
  zValidator("json", accountActionSchema, onInvalid),
  deactivateAccount,
);
accountRoutes.post(
  "/delete",
  authMiddleware,
  zValidator("json", accountActionSchema, onInvalid),
  deleteAccount,
);

export default accountRoutes;
