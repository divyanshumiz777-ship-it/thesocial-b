import mongoose, { Schema, Document, Types } from "mongoose";

/** One person having seen one status. Expires with the status. */
export interface IStatusView extends Document {
  status: Types.ObjectId;
  /** The status owner — lets "who viewed" and cleanup avoid a join. */
  owner: Types.ObjectId;
  viewer: Types.ObjectId;
  viewedAt: Date;
  expiresAt: Date;
}

const StatusViewSchema = new Schema<IStatusView>({
  status: { type: Schema.Types.ObjectId, ref: "Status", required: true },
  owner: { type: Schema.Types.ObjectId, ref: "User", required: true },
  viewer: { type: Schema.Types.ObjectId, ref: "User", required: true },
  viewedAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true },
});

// One view per person per status (re-opening doesn't count again).
StatusViewSchema.index({ status: 1, viewer: 1 }, { unique: true });
// "Which of these have I seen?" for the feed.
StatusViewSchema.index({ viewer: 1, status: 1 });
StatusViewSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const StatusView = mongoose.model<IStatusView>("StatusView", StatusViewSchema);
export default StatusView;
