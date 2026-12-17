import mongoose from "mongoose";

const MESSAGE_STATUSES = ["sent", "delivered", "seen"];

const MessageSchema = new mongoose.Schema(
  {
    sender: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    receiver: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    /** Gzip-compressed body, stored as base64 (fits String; avoids Mixed/binary bloat in logs). */
    content: { type: String, required: true },
    contentEncoding: {
      type: String,
      enum: ["gzip-base64"],
      default: "gzip-base64",
    },
    mediaUrl: { type: String, default: "", trim: true, maxlength: 2048 },
    mediaFileName: { type: String, default: "", trim: true, maxlength: 260 },
    mediaMime: { type: String, default: "", trim: true, maxlength: 120 },
    mediaKind: {
      type: String,
      enum: ["", "image", "document", "gif"],
      default: "",
    },
    status: {
      type: String,
      enum: MESSAGE_STATUSES,
      default: "sent",
      index: true,
    },
    /** Sender revoked for everyone (WhatsApp-style). */
    deletedForAll: { type: Boolean, default: false, index: true },
    /** Per-user hide — delete for me. */
    deletedFor: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      default: [],
    },
    editedAt: { type: Date, default: null },
    timestamp: { type: Date, default: Date.now, index: true },
  },
  {
    collection: "messages",
    timestamps: false,
  }
);

// Conversation inbox / outbox — used by fetch APIs (lean + projection).
MessageSchema.index({ sender: 1, receiver: 1, timestamp: -1 });
MessageSchema.index({ receiver: 1, sender: 1, timestamp: -1 });
/** WhatsApp-style: auto-delete DMs from server after 24 hours (local app cache keeps history). */
MessageSchema.index({ timestamp: 1 }, { expireAfterSeconds: 86400 });

const Message = mongoose.models.Message || mongoose.model("Message", MessageSchema);

export default Message;
export { MESSAGE_STATUSES };
