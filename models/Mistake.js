import mongoose from "mongoose";

const mistakeSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    questionId: { type: String, required: true },
    examId: { type: String },
    userAnswer: String,
    correctAnswer: String,
    subject: String,
    createdAt: { type: Date, default: Date.now }
});

const Mistake = mongoose.models.Mistake || mongoose.model("Mistake", mistakeSchema);
export default Mistake;
