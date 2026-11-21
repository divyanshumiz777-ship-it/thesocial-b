import { z } from "zod";

export const registerSchema = z.object({
  name: z.string().min(3, "Name must be at least 3 characters"),
  email: z.string().trim().email("Invalid email address"),
  password: z.string().min(6, "Password must be at least 6 characters"),
  profilePic: z.instanceof(File).optional(),
  // Multipart form field: the sign-up form's "I agree to the Terms and
  // Privacy Policy" checkbox. Required: Google Play's user-generated-content
  // policy expects users to accept the terms before they can post anything.
  acceptedTerms: z
    .any()
    .refine((v) => v === "true", "You must accept the Terms of Service and Privacy Policy"),
});

export const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string(),
  // Present only on the second call of a 2FA login (see authController.ts's
  // loginUser) — absent/empty on a normal login or the first attempt for a
  // 2FA-enabled account.
  twoFactorCode: z.string().optional(),
});

export const twoFactorVerifySchema = z.object({
  code: z.string().min(6, "Enter the 6-digit code from your authenticator app"),
});

export const twoFactorDisableSchema = z.object({
  password: z.string(),
  code: z.string().min(6, "Enter a code to confirm"),
});

export const twoFactorRegenerateBackupCodesSchema = z.object({
  password: z.string(),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string(),
  newPassword: z.string().min(6, "Password must be at least 6 characters"),
});

// Identity (email, account id) comes ONLY from the verified idToken — see
// lib/googleIdToken.ts. name/profilePic are display hints for a brand-new
// account and are ignored when the token carries its own.
export const providerLoginSchema = z.object({
  provider: z.string(),
  idToken: z.string().min(1, "idToken is required"),
  name: z.string().optional(),
  profilePic: z.string().url().optional().nullable(),
  // The sign-in screen shows "By continuing you agree to the Terms…" next
  // to the Google button; clients send true once that was shown.
  acceptedTerms: z.boolean().optional(),
});

export const linkProviderSchema = z.object({
  userId: z.string(),
  provider: z.string(),
  idToken: z.string().min(1, "idToken is required"),
});

export const forgotPasswordSchema = z.object({
  email: z.string().trim().email("Enter a valid email address"),
});

export const resetPasswordSchema = z.object({
  email: z.string().trim().email("Enter a valid email address"),
  code: z.string().regex(/^\s*\d{6}\s*$/, "Enter the 6-digit code from the email"),
  newPassword: z.string().min(6, "Password must be at least 6 characters"),
});

// Settings → Account: deactivate / delete. Password for password accounts,
// the account's email typed out for Google accounts, plus a 2FA code when
// enabled; delete additionally needs confirmText "DELETE".
export const accountActionSchema = z.object({
  password: z.string().optional(),
  confirmEmail: z.string().optional(),
  confirmPhone: z.string().max(32).optional(),
  twoFactorCode: z.string().optional(),
  confirmText: z.string().optional(),
});

// Phone + SMS code sign-in (controllers/phoneAuthController.ts).
export const phoneLoginSchema = z.object({
  idToken: z.string().min(1, "idToken is required").max(4096),
  name: z.string().trim().min(1).max(50).optional(),
  // Optional chosen handle at sign-up; a free one is assigned if absent.
  username: z.string().trim().max(31).optional(),
  acceptedTerms: z.boolean().optional(),
});

export const twoFactorCompleteSchema = z.object({
  challengeToken: z.string().min(1),
  twoFactorCode: z.string().min(6, "Enter the 6-digit code from your authenticator app"),
});

export type RegisterSchema = z.infer<typeof registerSchema>;
export type LoginSchema = z.infer<typeof loginSchema>;
export type ProviderLoginSchema = z.infer<typeof providerLoginSchema>;
export type LinkProviderSchema = z.infer<typeof linkProviderSchema>;
export type TwoFactorCompleteSchema = z.infer<typeof twoFactorCompleteSchema>;
export type PhoneLoginSchema = z.infer<typeof phoneLoginSchema>;
export type AccountActionSchema = z.infer<typeof accountActionSchema>;
export type ForgotPasswordSchema = z.infer<typeof forgotPasswordSchema>;
export type ResetPasswordSchema = z.infer<typeof resetPasswordSchema>;
export type TwoFactorVerifySchema = z.infer<typeof twoFactorVerifySchema>;
export type TwoFactorDisableSchema = z.infer<typeof twoFactorDisableSchema>;
export type TwoFactorRegenerateBackupCodesSchema = z.infer<
  typeof twoFactorRegenerateBackupCodesSchema
>;
export type ChangePasswordSchema = z.infer<typeof changePasswordSchema>;
