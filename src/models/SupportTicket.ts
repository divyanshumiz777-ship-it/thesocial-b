import mongoose, { Schema, Types, Document } from "mongoose";
import {
  SUPPORT_CATEGORIES,
  SUPPORT_LIMITS,
  SUPPORT_PLATFORMS,
  SUPPORT_PRIORITIES,
  SUPPORT_STATUSES,
  type SupportCategory,
  type SupportPlatform,
  type SupportPriority,
  type SupportStatus,
} from "../lib/supportTicket.ts";

/**
 * "Help & feedback" tickets (supportController.ts). A user sees only their
 * own; platform admins see all of them (the content is what the user chose
 * to send us). The `context` block is descriptive only and never used for
 * any access decision.
 */
export interface ISupportReply {
  _id: Types.ObjectId;
  from: "user" | "admin";
  authorId: Types.ObjectId;
  message: string;
  at: Date;
}

export interface ISupportTicket extends Document {
  user: Types.ObjectId;
  category: SupportCategory;
  subject: string;
  message: string;
  status: SupportStatus;
  priority: SupportPriority;
  context: {
    platform?: SupportPlatform;
    appVersion?: string;
    osVersion?: string;
    userAgent?: string;
    route?: string;
  };
  attachments: string[];
  replies: Types.DocumentArray<ISupportReply & Types.Subdocument>;
  lastActivityAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const ReplySchema = new Schema<ISupportReply>({
  from: { type: String, enum: ["user", "admin"], required: true },
  authorId: { type: Schema.Types.ObjectId, ref: "User", required: true },
  message: { type: String, required: true, maxlength: SUPPORT_LIMITS.message },
  at: { type: Date, default: Date.now },
});

const SupportTicketSchema = new Schema<ISupportTicket>(
  {
    user: { type: Schema.Types.ObjectId, ref: "User", required: true },
    category: { type: String, enum: SUPPORT_CATEGORIES, required: true },
    subject: { type: String, required: true, maxlength: SUPPORT_LIMITS.subject },
    message: { type: String, required: true, maxlength: SUPPORT_LIMITS.message },
    status: { type: String, enum: SUPPORT_STATUSES, default: "open" },
    priority: { type: String, enum: SUPPORT_PRIORITIES, default: "low" },
    context: {
      platform: { type: String, enum: SUPPORT_PLATFORMS },
      appVersion: { type: String, maxlength: SUPPORT_LIMITS.appVersion },
      osVersion: { type: String, maxlength: SUPPORT_LIMITS.osVersion },
      userAgent: { type: String, maxlength: SUPPORT_LIMITS.userAgent },
      route: { type: String, maxlength: SUPPORT_LIMITS.route },
    },
    attachments: {
      type: [String],
      default: [],
      validate: (v: string[]) => v.length <= SUPPORT_LIMITS.attachments,
    },
    replies: { type: [ReplySchema], default: [] },
    lastActivityAt: { type: Date, default: Date.now },
  },
  { timestamps: true },
);

// "My tickets", newest first.
SupportTicketSchema.index({ user: 1, createdAt: -1, _id: -1 });
// Admin queue filtered by status and/or priority, newest first.
SupportTicketSchema.index({ status: 1, priority: 1, createdAt: -1, _id: -1 });

export default mongoose.model<ISupportTicket>("SupportTicket", SupportTicketSchema);
