import mongoose from "mongoose";

/**
 * Singleton-style app copy / rules surfaced to the autonomous guide (no secrets).
 * Admins can maintain one document with user-facing instructions.
 */
const appSettingsSchema = new mongoose.Schema(
    {
        uploadInstructions: {
            type: String,
            default:
                "Use the app Upload section: paste or import your questions, review, then save. Follow any format hints shown on the upload screen.",
            trim: true,
        },
        /** Home dashboard YouTube carousel: seconds between auto-advance (0 = manual swipe only). */
        tutorialAutoSwipeIntervalSec: {
            type: Number,
            default: 8,
        },
        /** Fed into AI support assistant system prompt (admin-tuned cheat sheet). */
        supportCheatSheet: {
            type: String,
            default: "",
            trim: true,
            maxlength: 24_000,
        },
        /** Extra policies / boundaries for AI support (admin rule book). */
        supportRuleBook: {
            type: String,
            default: "",
            trim: true,
            maxlength: 24_000,
        },
        /** Optional full HTML privacy policy served to apps via GET /system/legal/privacy-policy */
        privacyPolicyHtml: {
            type: String,
            default: "",
            trim: true,
            maxlength: 900_000,
        },
        /** Optional full HTML terms served to apps via GET /system/legal/terms */
        termsAndConditionsHtml: {
            type: String,
            default: "",
            trim: true,
            maxlength: 900_000,
        },
    },
    { timestamps: true }
);

export default mongoose.models.AppSettings || mongoose.model("AppSettings", appSettingsSchema);
