/**
 * Singleton admin-controlled toggles + templates for automated push crons.
 */

import mongoose from "mongoose";

const automationItemSchema = {
    enabled: { type: Boolean, default: true },
    title: { type: String, default: "", maxlength: 128 },
    body: { type: String, default: "", maxlength: 500 },
};

const notificationAutomationSchema = new mongoose.Schema(
    {
        singletonKey: { type: String, default: "default", unique: true },

        inactivity: {
            ...automationItemSchema,
            title: { type: String, default: "{name}, we missed you! 🩺", maxlength: 128 },
            body: {
                type: String,
                default: "New exam practice and challenges are waiting — come back!",
                maxlength: 500,
            },
        },
        dailyReward: {
            ...automationItemSchema,
            title: { type: String, default: "🪙 Daily Silver is ready!", maxlength: 128 },
            body: { type: String, default: "Claim your free Silver coins before midnight.", maxlength: 500 },
        },
        goldLoot: {
            ...automationItemSchema,
            title: { type: String, default: "💎 Gold Loot Hour!", maxlength: 128 },
            body: { type: String, default: "Evening bonus — open the app and grab your loot.", maxlength: 500 },
        },
        competitorSuggest: { ...automationItemSchema },
        studyJourneyHourly: { enabled: { type: Boolean, default: true } },
        studyJourneyMorning: { enabled: { type: Boolean, default: true } },
        studyJourneyRescue: { enabled: { type: Boolean, default: true } },
        studyJourneySmartFocus: { enabled: { type: Boolean, default: true } },
        examCountdownReminder: { enabled: { type: Boolean, default: true } },
        dailyExamPersonalized: {
            enabled: { type: Boolean, default: true },
            title: { type: String, default: "", maxlength: 128 },
            body: { type: String, default: "", maxlength: 500 },
        },
        placementNudges: { enabled: { type: Boolean, default: false } },
    },
    { timestamps: true },
);

export default mongoose.models.NotificationAutomation
    || mongoose.model("NotificationAutomation", notificationAutomationSchema);
