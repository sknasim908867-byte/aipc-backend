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

const PollOptionSchema = new mongoose.Schema(
  {
    text: { type: String, required: true, trim: true, maxlength: 120 },
    voterIds: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      default: [],
    },
  },
  { _id: false }
);

const SystemDataSchema = new mongoose.Schema(
  {
    text: { type: String, required: true, trim: true, maxlength: 1000 },
    event: { type: String, default: "", trim: true, maxlength: 64 },
    actorId: { type: String, default: "", trim: true, maxlength: 64 },
    actorName: { type: String, default: "", trim: true, maxlength: 100 },
    targetId: { type: String, default: "", trim: true, maxlength: 64 },
    targetName: { type: String, default: "", trim: true, maxlength: 100 },
  },
  { _id: false }
);

const PollSchema = new mongoose.Schema(
  {
    question: { type: String, required: true, trim: true, maxlength: 300 },
    options: { type: [PollOptionSchema], default: [] },
    allowMultiple: { type: Boolean, default: false },
    closed: { type: Boolean, default: false },
  },
  { _id: false }
);

const ExamChallengeDataSchema = new mongoose.Schema(
  {
    /** Resolves to Exam or QuestionBank — practice flow uses bank _id. */
    examId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      refPath: "examSourceType",
    },
    examSourceType: {
      type: String,
      enum: ["Exam", "QuestionBank"],
      default: "QuestionBank",
    },
    title: { type: String, required: true, trim: true, maxlength: 250 },
    durationMinutes: { type: Number, required: true, min: 1, max: 720 },
    releaseTime: { type: Date, required: true },
    totalQuestions: { type: Number, required: true, min: 1 },
    questionBankId: { type: mongoose.Schema.Types.ObjectId, default: null },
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
    messageType: {
      type: String,
      enum: ["text", "poll", "system", "group_exam"],
      default: "text",
    },
    systemData: { type: SystemDataSchema, default: null },
    poll: { type: PollSchema, default: null },
    examChallengeData: { type: ExamChallengeDataSchema, default: null },
    text: { type: String, default: "", trim: true, maxlength: 1000 },
    mediaUrl: { type: String, default: "", trim: true, maxlength: 2048 },
    mediaFileName: { type: String, default: "", trim: true, maxlength: 260 },
    mediaMime: { type: String, default: "", trim: true, maxlength: 120 },
    mediaKind: {
      type: String,
      enum: ["", "image", "document", "gif"],
      default: "",
    },
    createdAt: { type: Date, default: Date.now, index: true },
    isDeleted: { type: Boolean, default: false, index: true },
    deletedAt: { type: Date, default: null },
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
