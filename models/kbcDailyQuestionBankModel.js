import mongoose from 'mongoose';

/**
 * Shared daily CA/GK question set — one bank per IST date (+ category for CA).
 * All users get the same questions on that day; archived after the day ends.
 */
const kbcDailyQuestionBankSchema = new mongoose.Schema(
    {
        istYmd: { type: String, required: true, maxlength: 10, index: true },
        mode: { type: String, enum: ['ca', 'gk'], required: true, index: true },
        category: { type: String, default: 'gk', maxlength: 64, index: true },
        questions: {
            type: [
                {
                    question: { type: String, required: true },
                    options: [{ type: String }],
                    answer: { type: Number, default: 0 },
                    fingerprint: { type: String, default: '' },
                },
            ],
            default: [],
        },
        bankTitle: { type: String, default: '', maxlength: 128 },
        generatedAt: { type: Date, default: Date.now },
        finalized: { type: Boolean, default: false },
    },
    { timestamps: true }
);

kbcDailyQuestionBankSchema.index({ istYmd: 1, mode: 1, category: 1 }, { unique: true });
kbcDailyQuestionBankSchema.index({ mode: 1, category: 1, istYmd: -1 });

const KbcDailyQuestionBank = mongoose.model('KbcDailyQuestionBank', kbcDailyQuestionBankSchema);
export default KbcDailyQuestionBank;
