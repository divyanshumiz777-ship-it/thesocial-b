import mongoose, { Schema, Document, Types } from "mongoose";

/**
 * A user's report of AI-generated output (assistant answers, Catch-me-up
 * digests). Google Play's AI-generated content policy requires apps that
 * generate content with AI to let users report or flag offensive output
 * in-app. Kept separate from UserReport, which is always filed against a
 * user — AI output has no author account.
 */
export const AI_REPORT_SURFACES = ["assistant", "digest"] as const;
export type AiReportSurface = (typeof AI_REPORT_SURFACES)[number];

export const AI_REPORT_REASONS = [
  "offensive",
  "harmful",
  "inaccurate",
  "privacy",
  "other",
] as const;
export type AiReportReason = (typeof AI_REPORT_REASONS)[number];

interface IAiContentReport extends Document {
  reporter: Types.ObjectId;
  surface: AiReportSurface;
  reason: AiReportReason;
  details?: string;
  // The reported output and the prompt that produced it, as the reporter's
  // app showed them — the evidence a reviewer needs.
  content: string;
  prompt?: string;
  conversationId?: string;
  status: "pending" | "reviewed" | "dismissed";
  createdAt: Date;
  updatedAt: Date;
}

const AiContentReportSchema = new Schema<IAiContentReport>(
  {
    reporter: { type: Schema.Types.ObjectId, ref: "User", required: true },
    surface: { type: String, enum: AI_REPORT_SURFACES, required: true },
    reason: { type: String, enum: AI_REPORT_REASONS, required: true },
    details: { type: String, maxlength: 1000 },
    content: { type: String, required: true, maxlength: 8000 },
    prompt: { type: String, maxlength: 2000 },
    conversationId: { type: String, maxlength: 100 },
    status: { type: String, enum: ["pending", "reviewed", "dismissed"], default: "pending" },
  },
  { timestamps: true },
);

AiContentReportSchema.index({ status: 1, createdAt: -1 });
AiContentReportSchema.index({ reporter: 1, createdAt: -1 });

const AiContentReport = mongoose.model<IAiContentReport>("AiContentReport", AiContentReportSchema);
export default AiContentReport;
