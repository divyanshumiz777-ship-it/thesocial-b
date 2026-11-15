import { Schema, model, Types } from "mongoose";

const ReelCommentSchema = new Schema(
  {
    reel_id: {
      type: Schema.Types.ObjectId,
      ref: "Reel",
      required: true,
      index: true,
    },
    user_id: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    content: { type: String, required: true, maxlength: 500, trim: true },
    likeCount: { type: Number, default: 0, min: 0 },
    likedBy: [{ type: Schema.Types.ObjectId, ref: "User" }],
    parentCommentId: {
      type: Schema.Types.ObjectId,
      ref: "ReelComment",
      default: null,
    },
    isDeleted: { type: Boolean, default: false, index: true },
    // Idempotency key for one "Post" tap, generated client-side and reused
    // by every retry of that same send (see addComment). Optional: comments
    // from before this existed, or from a client that doesn't send one,
    // simply have none.
    clientCommentId: { type: String },
  },
  {
    timestamps: { createdAt: "created_at", updatedAt: "updated_at" },
  }
);

ReelCommentSchema.index({ reel_id: 1, isDeleted: 1, created_at: -1 });
// The comments list pages newest-first by _id (cursor = oldest id loaded).
ReelCommentSchema.index({ reel_id: 1, isDeleted: 1, _id: -1 });
// Partial, so the (many) legacy comments without a key never collide — and
// no existing data can block the index build. A retried POST that lands
// after the first one already saved hits this index and returns the stored
// comment instead of posting a duplicate.
ReelCommentSchema.index(
  { user_id: 1, clientCommentId: 1 },
  { unique: true, partialFilterExpression: { clientCommentId: { $type: "string" } } },
);

export const ReelComment = model("ReelComment", ReelCommentSchema);
