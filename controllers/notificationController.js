/**
 * ======================================================================================
 * 🔔 AIPC NOTIFICATION CONTROLLER — User Retention Engine
 * ======================================================================================
 * Endpoints:
 *   POST /api/v1/notifications/save-token   → save FCM device token for the auth'd user
 *   POST /api/v1/notifications/send         → admin: send to a specific userId
 *   POST /api/v1/notifications/broadcast    → admin: broadcast to ALL users (max 500/call)
 *   GET  /api/v1/notifications/stats        → admin: FCM token coverage stats
 * ======================================================================================
 */

import User from "../models/userModel.js";
import { sendAIPCNotification, broadcastAIPCNotification } from "../services/retentionEngine.js";

// ── Helper ───────────────────────────────────────────────────────────────────
const ok = (res, data, status = 200) => res.status(status).json({ success: true, ...data });
const fail = (res, message, status = 400) => res.status(status).json({ success: false, message });

// =============================================================================
// POST /api/v1/notifications/save-token
// =============================================================================
/**
 * Saves (or updates) the FCM push token for the currently authenticated user.
 * Google Play Compliance: tokens are stored per-device to support multi-device
 * users and prevent FCM token spoofing.
 *
 * Body: { token: string, deviceId: string }
 *
 * Stores as:  User.fcmTokens.<deviceId> = token  (Map field)
 * Backward-compat: also writes User.fcmToken = token (for retentionEngine.js)
 */
export const saveFcmToken = async (req, res) => {
    try {
        const { token, deviceId } = req.body;

        // ── Token validation ──────────────────────────────────────────────────
        if (!token || typeof token !== "string") {
            return fail(res, "FCM token is required.");
        }
        const trimmed = token.trim();
        if (trimmed.length < 20 || trimmed.length > 4096) {
            return fail(res, "Invalid FCM token length (must be 20–4096 characters).");
        }

        // ── Device ID validation ──────────────────────────────────────────────
        // Required for multi-device support and Play Store compliance.
        if (!deviceId || typeof deviceId !== "string" || !deviceId.trim()) {
            return fail(res, "deviceId is required for device-bound token storage.");
        }
        const safeDeviceId = deviceId.trim().replace(/[^a-zA-Z0-9_\-]/g, "").substring(0, 128);
        if (!safeDeviceId) {
            return fail(res, "Invalid deviceId format.");
        }

        // ── Auth guard ────────────────────────────────────────────────────────
        const userId = req.user?._id || req.user?.id;
        if (!userId) return fail(res, "Not authenticated.", 401);

        // ── Persist: device-bound Map + backward-compat single token ─────────
        await User.findByIdAndUpdate(
            userId,
            {
                $set: {
                    [`fcmTokens.${safeDeviceId}`]: trimmed,
                    fcmToken: trimmed, // Backward compatibility with retentionEngine.js
                }
            },
            { new: false }
        );

        return ok(res, { message: "FCM token saved successfully." });
    } catch (err) {
        console.error("[NotifCtrl] saveFcmToken error:", err.message);
        return fail(res, "Failed to save FCM token.", 500);
    }
};

// =============================================================================
// POST /api/v1/notifications/send    [admin only]
// =============================================================================
/**
 * Sends a push notification to a specific user by userId.
 * Body: { userId, title, body, link?, type?, data? }
 */
export const sendToUser = async (req, res) => {
    try {
        const { userId, title, body, link, type, data } = req.body;

        if (!userId || !title || !body) {
            return fail(res, "userId, title, and body are required.");
        }

        const sent = await sendAIPCNotification(userId, title, body, { link, type, ...(data || {}) });

        if (!sent) return fail(res, "User not found or has no FCM token.");
        return ok(res, { message: "Notification sent." });
    } catch (err) {
        console.error("[NotifCtrl] sendToUser error:", err.message);
        return fail(res, "Send failed.", 500);
    }
};

// =============================================================================
// POST /api/v1/notifications/broadcast   [admin only]
// =============================================================================
/**
 * Broadcasts a push notification to all users who have an FCM token.
 * Body: { title, body, link?, type?, excludeUserId? }
 *
 * Firebase multicast limit = 500 tokens per call.
 * This endpoint fans out in batches of 500 automatically.
 */
export const broadcastToAll = async (req, res) => {
    try {
        const { title, body, link, type, excludeUserId } = req.body;

        if (!title || !body) {
            return fail(res, "title and body are required.");
        }

        const count = await broadcastAIPCNotification(
            { title, body, link: link || "/notifications", type: type || "system" },
            excludeUserId || null
        );

        return ok(res, { message: `Broadcast sent to ~${count} devices.`, count });
    } catch (err) {
        console.error("[NotifCtrl] broadcastToAll error:", err.message);
        return fail(res, "Broadcast failed.", 500);
    }
};

// =============================================================================
// GET /api/v1/notifications/stats    [admin only]
// =============================================================================
/**
 * Returns FCM token coverage statistics.
 */
export const getNotificationStats = async (req, res) => {
    try {
        const [totalUsers, usersWithToken] = await Promise.all([
            User.countDocuments({}),
            User.countDocuments({ fcmToken: { $exists: true, $nin: [null, ""] } }),
        ]);

        return ok(res, {
            stats: {
                totalUsers,
                usersWithToken,
                coveragePercent: totalUsers > 0
                    ? Math.round((usersWithToken / totalUsers) * 100)
                    : 0,
            },
        });
    } catch (err) {
        console.error("[NotifCtrl] getNotificationStats error:", err.message);
        return fail(res, "Stats fetch failed.", 500);
    }
};
