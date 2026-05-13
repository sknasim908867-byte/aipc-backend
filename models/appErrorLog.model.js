import mongoose from "mongoose";

/**
 * Client-reported app errors (e.g. mobile login failures) for admin review.
 * Written only by POST /api/v1/logs/app-error — isolated from core auth flows.
 */
const appErrorLogSchema = new mongoose.Schema(
  {
    context: { type: String, maxlength: 120, default: "unknown" },
    code: { type: String, maxlength: 200 },
    message: { type: String, maxlength: 4000 },
    stack: { type: String, maxlength: 12000 },
    /** Native/Android exception text when client sends nativeStack */
    nativeStack: { type: String, maxlength: 12000 },
    /** Logged-in user (when client sends it). */
    userId: { type: String, maxlength: 64 },
    userName: { type: String, maxlength: 200 },
    deviceModel: { type: String, maxlength: 200 },
    osName: { type: String, maxlength: 64 },
    osVersion: { type: String, maxlength: 64 },
    appVersion: { type: String, maxlength: 64 },
    /** Client-reported ISO time (optional; server still sets createdAt). */
    clientTs: { type: Date },
    device: { type: mongoose.Schema.Types.Mixed },
    details: { type: mongoose.Schema.Types.Mixed },
    ip: { type: String, maxlength: 128 },
    userAgent: { type: String, maxlength: 512 },
  },
  { timestamps: true }
);

appErrorLogSchema.index({ createdAt: -1 });
appErrorLogSchema.index({ userId: 1, createdAt: -1 });

const AppErrorLog =
  mongoose.models.AppErrorLog ||
  mongoose.model("AppErrorLog", appErrorLogSchema);

export default AppErrorLog;
