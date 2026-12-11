import mongoose, { Schema, Types } from "mongoose";

/**
 * A mutual pick, created by the reveal job (lib/crush/crushReveal.ts).
 * userA < userB (string order) so a pair has exactly one row per event.
 * Unmatching is permanent.
 */
export interface ICrushMatch {
  _id: Types.ObjectId;
  userA: Types.ObjectId;
  userB: Types.ObjectId;
  collegeId: Types.ObjectId;
  eventId: Types.ObjectId;
  conversationId?: Types.ObjectId;
  matchedAt: Date;
  status: "active" | "unmatched";
  unmatchedAt?: Date;
  unmatchedBy?: Types.ObjectId;
}

const CrushMatchSchema = new Schema<ICrushMatch>(
  {
    userA: { type: Schema.Types.ObjectId, ref: "User", required: true },
    userB: { type: Schema.Types.ObjectId, ref: "User", required: true },
    collegeId: { type: Schema.Types.ObjectId, ref: "College", required: true },
    eventId: { type: Schema.Types.ObjectId, ref: "CrushEvent", required: true },
    conversationId: { type: Schema.Types.ObjectId, ref: "Conversation" },
    matchedAt: { type: Date, default: Date.now },
    status: { type: String, enum: ["active", "unmatched"], default: "active" },
    unmatchedAt: { type: Date },
    unmatchedBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);

CrushMatchSchema.index({ eventId: 1, userA: 1, userB: 1 }, { unique: true });
CrushMatchSchema.index({ userA: 1, status: 1 });
CrushMatchSchema.index({ userB: 1, status: 1 });

const CrushMatch = mongoose.model<ICrushMatch>("CrushMatch", CrushMatchSchema);
export default CrushMatch;
