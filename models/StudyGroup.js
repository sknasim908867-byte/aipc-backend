import mongoose from "mongoose";

const UserSnapshotSchema = new mongoose.Schema(
  {
    _id: { type: mongoose.Schema.Types.ObjectId, required: true },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    photoUrl: { type: String, default: "" },
    userId: { type: String, default: "" },
    mutedUntil: { type: Date, default: null },
  },
  { _id: false }
);

const GroupSettingsSchema = new mongoose.Schema(
  {
    adminOnly: { type: Boolean, default: false },
    slowModeMs: { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

const GroupMessageSchema = new mongoose.Schema(
  {
    sender: { type: UserSnapshotSchema, required: true },
    text: { type: String, required: true, trim: true, maxlength: 1000 },
    createdAt: { type: Date, default: Date.now },
    isPinned: { type: Boolean, default: false },
  },
  { _id: true }
);

const StudyGroupSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 3,
      maxlength: 60,
    },
    description: {
      type: String,
      default: "",
      trim: true,
      maxlength: 500,
    },
    photoUrl: {
      type: String,
      default: "",
      trim: true,
      maxlength: 2048,
    },
    createdBy: { type: UserSnapshotSchema, required: true },
    adminIds: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      default: [],
    },
    subAdminIds: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      default: [],
    },
    memberIds: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      default: [],
      index: true,
    },
    memberSnapshots: {
      type: [UserSnapshotSchema],
      default: [],
    },
    /** Exposed as `members` in API — memberSnapshots with roles + mutedUntil */
    settings: {
      type: GroupSettingsSchema,
      default: () => ({ adminOnly: false, slowModeMs: 0 }),
    },
    lastMessage: { type: GroupMessageSchema, default: null },
    pinnedMessage: { type: GroupMessageSchema, default: null },
    messages: {
      type: [GroupMessageSchema],
      default: [],
    },
  },
  {
    timestamps: true,
    collection: "studygroups",
  }
);

StudyGroupSchema.index({ updatedAt: -1 });
StudyGroupSchema.index({ name: "text" });

const StudyGroup =
  mongoose.models.StudyGroup || mongoose.model("StudyGroup", StudyGroupSchema);

export default StudyGroup;
