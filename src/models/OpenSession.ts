import mongoose, { Schema, Types } from "mongoose";

/**
 * Open Chat session metadata (CLAUDE.md §7). No content: text messages are
 * relayed and never stored, and video never touches our servers.
 */
export interface IOpenSession {
  _id: Types.ObjectId;
  userA: Types.ObjectId;
  userB: Types.ObjectId;
  mode: "text" | "video";
  startedAt: Date;
  endedAt?: Date;
  endedBy?: Types.ObjectId;
  endReason?: string;
  reported?: boolean;
  friended?: boolean;
}

const OpenSessionSchema = new Schema<IOpenSession>({
  userA: { type: Schema.Types.ObjectId, ref: "User", required: true },
  userB: { type: Schema.Types.ObjectId, ref: "User", required: true },
  mode: { type: String, enum: ["text", "video"], required: true },
  startedAt: { type: Date, default: Date.now },
  endedAt: { type: Date },
  endedBy: { type: Schema.Types.ObjectId, ref: "User" },
  endReason: { type: String },
  reported: { type: Boolean, default: false },
  friended: { type: Boolean, default: false },
});

OpenSessionSchema.index({ userA: 1, startedAt: -1 });
OpenSessionSchema.index({ userB: 1, startedAt: -1 });
// Metadata is kept 90 days for moderation, then dropped.
OpenSessionSchema.index({ startedAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

const OpenSession = mongoose.model<IOpenSession>("OpenSession", OpenSessionSchema);
export default OpenSession;
