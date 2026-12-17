import mongoose from "mongoose";

export const DEFAULT_TRACKED_APPS = [
    { packageName: "com.google.android.youtube", label: "YouTube", category: "video" },
    { packageName: "com.facebook.katana", label: "Facebook", category: "social" },
    { packageName: "com.whatsapp", label: "WhatsApp", category: "messaging" },
    { packageName: "com.instagram.android", label: "Instagram", category: "social" },
    { packageName: "com.facebook.orca", label: "Messenger", category: "messaging" },
    { packageName: "com.zhiliaoapp.musically", label: "TikTok", category: "video" },
    { packageName: "com.snapchat.android", label: "Snapchat", category: "social" },
];

const trackedAppSchema = new mongoose.Schema(
    {
        packageName: { type: String, required: true, trim: true },
        label: { type: String, required: true, trim: true },
        category: { type: String, default: "social", trim: true },
    },
    { _id: false }
);

const focusGuardConfigSchema = new mongoose.Schema(
    {
        singletonKey: { type: String, default: "default", unique: true },
        enabled: { type: Boolean, default: true },
        consentVersion: { type: String, default: "1.0" },
        privacyNotice: {
            type: String,
            default:
                "AIPC reads how long you use selected apps (YouTube, Facebook, WhatsApp, etc.) via Android Usage Access — only to help you study. Data is sent securely to your account. You can revoke access anytime in phone Settings.",
        },
        trackedApps: { type: [trackedAppSchema], default: DEFAULT_TRACKED_APPS },
        dailyWasteThresholdMinutes: { type: Number, default: 60 },
        alertThresholdMinutes: { type: Number, default: 30 },
        syncIntervalMinutes: { type: Number, default: 15 },
        pushAlertsEnabled: { type: Boolean, default: true },
        dataRetentionDays: { type: Number, default: 90 },
    },
    { timestamps: true }
);

export default mongoose.models.FocusGuardConfig
    || mongoose.model("FocusGuardConfig", focusGuardConfigSchema);
