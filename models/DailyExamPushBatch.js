import mongoose from "mongoose";

const dailyExamPushBatchSchema = new mongoose.Schema(
    {
        dateKey: { type: String, required: true, index: true },
        examName: { type: String, required: true, trim: true, index: true },
        headline: { type: String, default: "", maxlength: 200 },
        newsHook: { type: String, default: "", maxlength: 500 },
        featurePromo: { type: String, default: "", maxlength: 200 },
        imageUrl: { type: String, default: "", maxlength: 512 },
        aiProvider: { type: String, default: "" },
        sentCount: { type: Number, default: 0, min: 0 },
        clickCount: { type: Number, default: 0, min: 0 },
        sampleTitle: { type: String, default: "", maxlength: 128 },
        sampleBody: { type: String, default: "", maxlength: 300 },
        hookVariants: {
            type: [
                {
                    angle: { type: String, maxlength: 32 },
                    headline: { type: String, maxlength: 120 },
                    hook: { type: String, maxlength: 280 },
                },
            ],
            default: [],
        },
        rotationDay: { type: Number, default: 0 },
        internetProvider: { type: String, default: "", maxlength: 64 },
        internetVerified: { type: Boolean, default: false },
    },
    { timestamps: true },
);

dailyExamPushBatchSchema.index({ dateKey: 1, examName: 1 }, { unique: true });

export default mongoose.models.DailyExamPushBatch
    || mongoose.model("DailyExamPushBatch", dailyExamPushBatchSchema);
