import mongoose, { Schema, Document, Types } from "mongoose";

/**
 * A 24-hour status update (WhatsApp-style): a text card, photo or video that
 * the owner's chosen audience can view until it expires. Mongo deletes it at
 * `expiresAt` (TTL index); views live in StatusView.
 */
export type StatusKind = "text" | "image" | "video";
export type StatusAudienceMode = "friends" | "except" | "only";

export interface IStatus extends Document {
  owner: Types.ObjectId;
  kind: StatusKind;
  /** Text card body (kind "text"). */
  text?: string;
  /** Text card background, "#RRGGBB". */
  background?: string;
  /** Text card font style, 0–4 (client-side presets). */
  font?: number;
  mediaUrl?: string;
  thumbnailUrl?: string;
  /** Seconds (video). */
  duration?: number;
  caption?: string;
  /**
   * Who may see it, fixed when posted (changing the privacy setting later
   * doesn't re-share old updates — same as WhatsApp):
   *   friends — all friends; except — all friends but `users`; only — just `users`.
   */
  audience: { mode: StatusAudienceMode; users: Types.ObjectId[] };
  viewCount: number;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const StatusSchema = new Schema<IStatus>(
  {
    owner: { type: Schema.Types.ObjectId, ref: "User", required: true },
    kind: { type: String, enum: ["text", "image", "video"], required: true },
    text: { type: String, trim: true, maxlength: 700 },
    background: { type: String, match: /^#[0-9a-fA-F]{6}$/ },
    font: { type: Number, min: 0, max: 4, default: 0 },
    mediaUrl: { type: String },
    thumbnailUrl: { type: String },
    duration: { type: Number, min: 0, max: 60 },
    caption: { type: String, trim: true, maxlength: 700 },
    audience: {
      mode: { type: String, enum: ["friends", "except", "only"], default: "friends" },
      users: [{ type: Schema.Types.ObjectId, ref: "User" }],
    },
    viewCount: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

// Removed by Mongo once expired (the TTL monitor runs about once a minute,
// so reads still filter on expiresAt > now).
StatusSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
// Feed / "my updates" / the 20-active limit.
StatusSchema.index({ owner: 1, expiresAt: -1 });

export const Status = mongoose.model<IStatus>("Status", StatusSchema);
export default Status;
