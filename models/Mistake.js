import mongoose from "mongoose";

const mistakeSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    questionId: { type: String, required: true },
    examId: { type: String },
    questionText: { type: String, default: "" },
    options: { type: [String], default: [] },
    userAnswer: { type: String, default: "" },
    correctAnswer: { type: String, default: "" },
    explanation: { type: String, default: "" },
    subject: { type: String, default: "General", index: true },
    reviewCount: { type: Number, default: 1 },
    mastered: { type: Boolean, default: false, index: true },
    masteredAt: { type: Date, default: null },
    savedAt: { type: Date, default: Date.now, index: true },
    createdAt: { type: Date, default: Date.now },
});

mistakeSchema.index({ userId: 1, questionId: 1 }, { unique: true });
mistakeSchema.index({ userId: 1, mastered: 1, savedAt: -1 });

const Mistake = mongoose.models.Mistake || mongoose.model("Mistake", mistakeSchema);
export default Mistake;
