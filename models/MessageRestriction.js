import mongoose from "mongoose";

const DURATION_KEYS = ["24h", "1w", "1m", "3m"];

const MessageRestrictionSchema = new mongoose.Schema(
  {
    /** User who applied the restriction (blocks incoming from `restricted`). */
    restrictor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    /** User who cannot send messages to `restrictor` until expiry. */
    restricted: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    expiresAt: { type: Date, required: true, index: true },
    durationKey: {
      type: String,
      enum: DURATION_KEYS,
      default: "24h",
    },
  },
  { timestamps: true }
);

MessageRestrictionSchema.index({ restrictor: 1, restricted: 1 }, { unique: true });
MessageRestrictionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const MessageRestriction =
  mongoose.models.MessageRestriction
  || mongoose.model("MessageRestriction", MessageRestrictionSchema);

export default MessageRestriction;
export { DURATION_KEYS };
