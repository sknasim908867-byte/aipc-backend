import mongoose from "mongoose";

const appUsageEntrySchema = new mongoose.Schema(
    {
        packageName: { type: String, required: true, trim: true },
        label: { type: String, default: "", trim: true },
        category: { type: String, default: "social", trim: true },
        foregroundSeconds: { type: Number, default: 0, min: 0 },
    },
    { _id: false }
);

const appUsageDailyLogSchema = new mongoose.Schema(
    {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
        dateKey: { type: String, required: true, index: true },
        apps: { type: [appUsageEntrySchema], default: [] },
        totalDistractionSeconds: { type: Number, default: 0, min: 0 },
        studyMinutes: { type: Number, default: 0, min: 0 },
        wasteScore: { type: Number, default: 0, min: 0 },
        platform: { type: String, default: "android", trim: true },
        consentVersion: { type: String, default: "1.0", trim: true },
        syncedAt: { type: Date, default: Date.now },
    },
    { timestamps: true }
);

appUsageDailyLogSchema.index({ userId: 1, dateKey: 1 }, { unique: true });
appUsageDailyLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 86400 });

export default mongoose.models.AppUsageDailyLog
    || mongoose.model("AppUsageDailyLog", appUsageDailyLogSchema);
