import mongoose, { Schema, Types, Document } from "mongoose";

export interface IAuditLog extends Document {
  /**
   * "server": a server moderation action (the default, and every entry
   * written before this field existed). "platform": a platform admin action
   * with no server, e.g. handling a support ticket — `server` is unset and
   * the target is named by targetType/targetId instead. Server audit-log
   * reads filter by `server`, so platform entries never show up there.
   */
  scope?: "server" | "platform";
  server?: Types.ObjectId;
  action: string;
  performedBy: Types.ObjectId;
  targetUser?: Types.ObjectId;
  targetType?: string;
  targetId?: Types.ObjectId;
  details?: string;
  createdAt: Date;
}

const AuditLogSchema = new Schema<IAuditLog>({
  scope: { type: String, enum: ["server", "platform"], default: "server" },
  server: {
    type: Schema.Types.ObjectId,
    ref: "DiscordServer",
    required: function (this: IAuditLog) {
      return this.scope !== "platform";
    },
  },
  action: { type: String, required: true },
  performedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  targetUser: { type: Schema.Types.ObjectId, ref: "User" },
  targetType: { type: String },
  targetId: { type: Schema.Types.ObjectId },
  details: { type: String },
  createdAt: { type: Date, default: Date.now },
});

AuditLogSchema.index({ server: 1, createdAt: -1 });
// Platform entries only (e.g. a support ticket's history); server entries
// are already covered by the index above.
AuditLogSchema.index(
  { targetType: 1, targetId: 1, createdAt: -1 },
  { partialFilterExpression: { scope: "platform" } },
);

export default mongoose.model<IAuditLog>("AuditLog", AuditLogSchema);
