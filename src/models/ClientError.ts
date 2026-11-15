import mongoose, { Schema, type Document } from "mongoose";

// Crash reports from the apps (controllers/clientErrorController.ts). The
// Android app has no crash-reporting SDK; this captures JS errors (render
// crashes caught by the error screen, and fatal global errors) with their
// stack so a release-build crash is debuggable. Kept for 30 days.
export interface IClientError extends Document {
  user?: mongoose.Types.ObjectId;
  platform: string;
  appVersion?: string;
  osVersion?: string;
  message: string;
  stack?: string;
  componentStack?: string;
  route?: string;
  fatal: boolean;
  createdAt: Date;
}

const ClientErrorSchema = new Schema<IClientError>(
  {
    user: { type: Schema.Types.ObjectId, ref: "User" },
    platform: { type: String, required: true, maxlength: 20 },
    appVersion: { type: String, maxlength: 40 },
    osVersion: { type: String, maxlength: 40 },
    message: { type: String, required: true, maxlength: 1000 },
    stack: { type: String, maxlength: 8000 },
    componentStack: { type: String, maxlength: 8000 },
    route: { type: String, maxlength: 300 },
    fatal: { type: Boolean, default: false },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

ClientErrorSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });
ClientErrorSchema.index({ message: 1, createdAt: -1 });

export const ClientError = mongoose.model<IClientError>("ClientError", ClientErrorSchema);
