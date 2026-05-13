import mongoose from "mongoose";

const UserSnapshotSchema = new mongoose.Schema(
  {
    _id: { type: mongoose.Schema.Types.ObjectId, required: true },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    photoUrl: { type: String, default: "" },
    userId: { type: String, default: "" },
  },
  { _id: false }
);

const GroupMessageSchema = new mongoose.Schema(
  {
    groupId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "StudyGroup",
      required: true,
      index: true,
    },
    sender: { type: UserSnapshotSchema, required: true },
    text: { type: String, required: true, trim: true, maxlength: 1000 },
    createdAt: { type: Date, default: Date.now, index: true },
    isPinned: { type: Boolean, default: false },
    clientTempId: { type: String, trim: true, maxlength: 80, default: "" },
    connectedRecipientIds: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      default: [],
    },
    deliveredTo: {
      type: Map,
      of: Date,
      default: () => new Map(),
    },
    readBy: {
      type: Map,
      of: Date,
      default: () => new Map(),
    },
    deleteEligibleAt: { type: Date, default: null, index: true },
    archiveStatus: {
      type: String,
      enum: ["active", "archiving", "archived"],
      default: "active",
      index: true,
    },
    archiveBatchId: { type: String, trim: true, default: "" },
    archiveKey: { type: String, trim: true, default: "" },
    archivedAt: { type: Date, default: null },
  },
  {
    collection: "groupmessages",
    timestamps: { createdAt: false, updatedAt: true },
  }
);

GroupMessageSchema.index({ groupId: 1, createdAt: -1, _id: -1 });
GroupMessageSchema.index({ archiveStatus: 1, createdAt: 1, _id: 1 });

const GroupMessage =
  mongoose.models.GroupMessage || mongoose.model("GroupMessage", GroupMessageSchema);

export default GroupMessage;
