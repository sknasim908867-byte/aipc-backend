import mongoose from "mongoose";

/**
 * Per-user Study Journey state (persistent — does NOT auto-expire).
 */
const studyJourneyProfileSchema = new mongoose.Schema(
    {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true, index: true },
        skillBand: {
            type: String,
            enum: ["starter", "builder", "rising", "elite"],
            default: "starter",
            index: true,
        },
        studyScore: { type: Number, default: 0 },
        bandUpdatedAt: { type: Date, default: null },
        primaryExamSlug: { type: String, default: "", trim: true, index: true },
        competitionPrefs: {
            showFriends: { type: Boolean, default: true },
            showLeague: { type: Boolean, default: true },
            showEliteBoard: { type: Boolean, default: false },
            stealthMode: { type: Boolean, default: false },
            shareProgressDefault: { type: Boolean, default: false },
        },
        reminderTimes: [{ type: String, trim: true }],
        dailyGoalMode: { type: String, enum: ["min", "target", "topper"], default: "target" },
        dailyTargetOverride: { type: Number, default: 0, min: 0, max: 300 },
        weeklyTargetMcq: { type: Number, default: 150, min: 30, max: 2000 },
        weeklyLevel: { type: Number, default: 1, min: 1 },
        lastDailyUpgradeKey: { type: String, default: "" },
        lastWeeklyUpgradeKey: { type: String, default: "" },
        streakFreezeUsedWeek: { type: String, default: "" },
        journeyXp: { type: Number, default: 0 },
        journeyLevel: { type: Number, default: 1 },
        badges: [{ type: String, trim: true }],
        lastBandNotified: { type: String, default: "starter" },
        timetableEditCount: { type: Number, default: 0 },
        personalStudyGroupId: { type: mongoose.Schema.Types.ObjectId, ref: "StudyGroup", default: null },
        focusGuard: {
            enabled: { type: Boolean, default: false },
            consentAt: { type: Date, default: null },
            consentVersion: { type: String, default: "" },
            platform: { type: String, default: "android" },
            lastSyncAt: { type: Date, default: null },
        },
        weeklyTimetable: {
            completed: { type: Boolean, default: false },
            weeklyStudyMinutes: { type: Number, default: 0 },
            suggestedDailyMcq: { type: Number, default: 0 },
            days: [{
                dayKey: {
                    type: String,
                    enum: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
                },
                active: { type: Boolean, default: true },
                subjects: [{
                    name: { type: String, trim: true, maxlength: 40 },
                    minutes: { type: Number, default: 60, min: 15, max: 360 },
                    startTime: { type: String, trim: true, maxlength: 5 },
                }],
            }],
        },
    },
    { timestamps: true }
);

export default mongoose.models.StudyJourneyProfile
    || mongoose.model("StudyJourneyProfile", studyJourneyProfileSchema);
