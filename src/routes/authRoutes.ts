import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";

import {
  registerUser,
  providerLogin,
  loginUser,
  linkProvider,
  completeTwoFactorLogin,
  refreshSession,
} from "../controllers/authController.ts";
import { requestPasswordReset, resetPassword } from "../controllers/passwordResetController.ts";
import {
  getTwoFactorStatus,
  setupTwoFactor,
  verifyTwoFactorSetup,
  disableTwoFactor,
  regenerateBackupCodes,
} from "../controllers/twoFactorController.ts";

import {
  registerSchema,
  loginSchema,
  providerLoginSchema,
  linkProviderSchema,
  twoFactorCompleteSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  twoFactorVerifySchema,
  twoFactorDisableSchema,
  twoFactorRegenerateBackupCodesSchema,
  phoneLoginSchema,
} from "../lib/validators.ts";

import { authMiddleware } from "../middleware/authMiddleware.ts";
import { phoneLogin } from "../controllers/phoneAuthController.ts";

export const authRouter = new Hono();

const handleValidationError = (result: any, c: any) => {
  if (!result.success) {
    console.error("Validation Error:", result.error);
    // The first specific problem ("Password must be at least 6 characters")
    // is what the app/web show, so lead with it instead of a generic line.
    const first = result.error?.issues?.[0]?.message;
    return c.json(
      { message: first || "Invalid request data", errors: result.error },
      400,
    );
  }
};

authRouter.post(
  "/register",
  zValidator("form", registerSchema, handleValidationError),
  registerUser,
);

authRouter.post(
  "/provider-login",
  zValidator("json", providerLoginSchema, handleValidationError),
  providerLogin,
);

authRouter.post(
  "/login",
  zValidator("json", loginSchema, handleValidationError),
  loginUser,
);

// Forgot password: email a 6-digit code, then trade it for a new password.
authRouter.post(
  "/forgot-password",
  zValidator("json", forgotPasswordSchema, handleValidationError),
  requestPasswordReset,
);
authRouter.post(
  "/reset-password",
  zValidator("json", resetPasswordSchema, handleValidationError),
  resetPassword,
);

// Phone number + SMS code (verified by Firebase on the device).
authRouter.post(
  "/phone",
  zValidator("json", phoneLoginSchema, handleValidationError),
  phoneLogin,
);

// Second half of a 2FA sign-in that started at /provider-login.
authRouter.post(
  "/2fa/complete",
  zValidator("json", twoFactorCompleteSchema, handleValidationError),
  completeTwoFactorLogin,
);

authRouter.post(
  "/link-provider",
  authMiddleware,
  zValidator("json", linkProviderSchema, handleValidationError),
  linkProvider,
);

// Renews a valid session (see authController's refreshSession).
authRouter.post("/refresh", authMiddleware, refreshSession);
authRouter.get("/2fa/status", authMiddleware, getTwoFactorStatus);
authRouter.post("/2fa/setup", authMiddleware, setupTwoFactor);
authRouter.post(
  "/2fa/verify-setup",
  authMiddleware,
  zValidator("json", twoFactorVerifySchema, handleValidationError),
  verifyTwoFactorSetup,
);
authRouter.post(
  "/2fa/disable",
  authMiddleware,
  zValidator("json", twoFactorDisableSchema, handleValidationError),
  disableTwoFactor,
);
authRouter.post(
  "/2fa/backup-codes/regenerate",
  authMiddleware,
  zValidator("json", twoFactorRegenerateBackupCodesSchema, handleValidationError),
  regenerateBackupCodes,
);
