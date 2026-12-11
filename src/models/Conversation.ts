import mongoose, { Schema } from "mongoose";

export interface IConversation {
  participants: Schema.Types.ObjectId[];
  // "<lowerId>:<higherId>" — see pairKey() and the unique index below.
  pairKey?: string;
  messages: Schema.Types.ObjectId[];
  hiddenFor?: Schema.Types.ObjectId[];
  deletedFor?: Schema.Types.ObjectId[];
  deletedAt?: Map<string, Date>;
  // Crush Match (CLAUDE.md §6.3/§6.4): a pair's chat becomes a "match" chat
  // when the reveal finds a mutual pick. Image sharing in it starts locked.
  kind?: "dm" | "match";
  matchId?: Schema.Types.ObjectId;
  matchStatus?: "active" | "unmatched";
  matchedAt?: Date;
  mediaState?: MediaState;
  mediaStateChangedAt?: Date;
  mediaAllowedBy?: Schema.Types.ObjectId[];
}

export type MediaState = "locked" | "eligible" | "requested" | "both_agreed" | "revoked";
export const MEDIA_STATES: MediaState[] = ["locked", "eligible", "requested", "both_agreed", "revoked"];

const ConversationSchema = new Schema(
  {
    participants: [{ type: Schema.Types.ObjectId, ref: "User" }],
    pairKey: { type: String },
    messages: [{ type: Schema.Types.ObjectId, ref: "Message" }],
    hiddenFor: [{ type: Schema.Types.ObjectId, ref: "User" }],
    deletedFor: [{ type: Schema.Types.ObjectId, ref: "User" }],
    deletedAt: {
      type: Map,
      of: Date,
      default: new Map(),
    },
    kind: { type: String, enum: ["dm", "match"] },
    matchId: { type: Schema.Types.ObjectId, ref: "CrushMatch" },
    matchStatus: { type: String, enum: ["active", "unmatched"] },
    matchedAt: { type: Date },
    mediaState: { type: String, enum: MEDIA_STATES },
    mediaStateChangedAt: { type: Date },
    mediaAllowedBy: { type: [{ type: Schema.Types.ObjectId, ref: "User" }], default: undefined },
  },
  {
    timestamps: true,
  }
);

ConversationSchema.index({ participants: 1 });
ConversationSchema.index({ participants: 1, updatedAt: -1 });

// One conversation per pair of users. createDm finds-then-creates, so two
// first messages between the same two people landing together — both users
// writing at once, or one double-tapped Send firing two requests — could each
// miss the other's insert and create a SECOND conversation, splitting the
// thread in two. A unique index can't be put on `participants` itself (a
// multikey unique index would allow each user exactly one conversation in
// total), so the pair is also stored as a single deterministic string.
// Partial: rows created before this field existed have no pairKey and are
// unaffected; they are still found by the participants query first.
ConversationSchema.index(
  { pairKey: 1 },
  { unique: true, partialFilterExpression: { pairKey: { $exists: true } } }
);

export function pairKey(a: string, b: string): string {
  return [a, b].sort().join(":");
}

const Conversation = mongoose.model("Conversation", ConversationSchema);

export default Conversation;
