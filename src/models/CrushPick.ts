import mongoose, { Schema, Types } from "mongoose";

/**
 * One secret pick (CLAUDE.md §6.3). Nobody — admins included — can read who
 * a one-sided pick targets:
 *   targetHash = HMAC(secret, lower(toEmail))
 *   pairHash   = HMAC(secret, lower(fromEmail) + "→" + lower(toEmail))  (unique)
 *   targetEnc  = AES-GCM(toEmail) — decrypted only to show the picker their own list
 * The secret and key live in the environment, never in the DB.
 */
export interface ICrushPick {
  _id: Types.ObjectId;
  fromUserId: Types.ObjectId;
  eventId: Types.ObjectId;
  collegeId: Types.ObjectId;
  targetHash: string;
  pairHash: string;
  targetEnc: string;
  createdAt: Date;
}

const CrushPickSchema = new Schema<ICrushPick>(
  {
    fromUserId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    eventId: { type: Schema.Types.ObjectId, ref: "CrushEvent", required: true },
    collegeId: { type: Schema.Types.ObjectId, ref: "College", required: true },
    targetHash: { type: String, required: true },
    pairHash: { type: String, required: true },
    targetEnc: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

// pairHash is unique per event: the same person can pick the same target
// again in a later round.
CrushPickSchema.index({ eventId: 1, pairHash: 1 }, { unique: true });
CrushPickSchema.index({ fromUserId: 1, eventId: 1 });
CrushPickSchema.index({ eventId: 1, _id: 1 });

const CrushPick = mongoose.model<ICrushPick>("CrushPick", CrushPickSchema);
export default CrushPick;
