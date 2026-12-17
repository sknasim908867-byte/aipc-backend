/**
 * ======================================================================================
 * 🔔 AIPC NOTIFICATION CONTROLLER — User Retention Engine
 * ======================================================================================
 * Endpoints:
 *   POST /api/v1/notifications/save-token        → save FCM device token for the auth'd user
 *   POST /api/v1/notifications/send              → admin: send to a specific userId
 *   POST /api/v1/notifications/broadcast         → admin: broadcast to ALL users (max 500/call)
 *   POST /api/v1/notifications/send-to-followers → admin: push all followers of a host user
 *   GET  /api/v1/notifications/stats             → admin: FCM token coverage stats
 * ======================================================================================
 */

import User from "../models/userModel.js";
import {
    sendAIPCNotification,
    broadcastAIPCNotification,
} from "../services/retentionEngine.js";
import {
    collectFollowerUserIdsForHosts,
    loadFollowerUsersWithPushTokens,
} from "../services/followerReachService.js";
import {
    sendMulticastPush,
    collectFcmTokensFromLeanUser,
    userAllowsNotificationPush,
    isValidFcmDeviceToken,
} from "../services/pushNotification.js";
import { buildAdminPushPayloadFromBody } from "../utils/adminPushPayload.js";
import {
    buildPushTopicKey,
    isBroadcastNotificationType,
    markPushTopicToday,
} from "../services/pushDailyDedupeService.js";
import {
    createScheduledPushItems,
    listScheduledPushes,
    cancelScheduledPush,
    deleteScheduledPush,
} from "../services/scheduledPushService.js";
import {
    getNotificationAutomationConfig,
    updateNotificationAutomationConfig,
} from "../services/notificationAutomationService.js";
import {
    recordPushEngagement,
    getDailyExamPushAdminStats,
} from "../services/dailyExamPushService.js";
import { getPushAiUsageStats } from "../services/pushAiUsageTracker.js";
import PushEngagementEvent from "../models/PushEngagementEvent.js";
import {
    isFcmTokenSyncCached,
    markFcmTokenSyncCached,
} from "../services/fcmTokenSyncDedupe.js";

// ── Helper ───────────────────────────────────────────────────────────────────
const ok = (res, data, status = 200) => res.status(status).json({ success: true, ...data });
const fail = (res, message, status = 400) => res.status(status).json({ success: false, message });

// =============================================================================
// POST /api/v1/notifications/save-token
// =============================================================================
export const saveFcmToken = async (req, res) => {
    try {
        const { token, deviceId } = req.body;

        if (!token || typeof token !== "string") {
            return fail(res, "FCM token is required.");
        }
        const trimmed = token.trim();
        if (trimmed.length < 20 || trimmed.length > 4096) {
            return fail(res, "Invalid FCM token length (must be 20–4096 characters).");
        }
        if (!isValidFcmDeviceToken(trimmed)) {
            return fail(res, "Invalid token — install the AIPC app from Play Store (Expo Go tokens are not supported).");
        }

        if (!deviceId || typeof deviceId !== "string" || !deviceId.trim()) {
            return fail(res, "deviceId is required for device-bound token storage.");
        }
        const safeDeviceId = deviceId.trim().replace(/[^a-zA-Z0-9_\-]/g, "").substring(0, 128);
        if (!safeDeviceId) {
            return fail(res, "Invalid deviceId format.");
        }

        const userId = req.user?._id || req.user?.id;
        if (!userId) return fail(res, "Not authenticated.", 401);

        try {
            if (await isFcmTokenSyncCached(userId, trimmed)) {
                return ok(res, { message: "Token up to date" });
            }
        } catch {
            /* Redis down — fall through to MongoDB */
        }

        await User.findByIdAndUpdate(
            userId,
            {
                $set: {
                    [`fcmTokens.${safeDeviceId}`]: trimmed,
                    fcmToken: trimmed,
                },
            },
            { new: false },
        );

        try {
            await markFcmTokenSyncCached(userId, trimmed);
        } catch {
            /* best-effort cache warm */
        }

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
 * Body: { userId, title, body, type?, route?, link?, imageUrl?, actionLabel?,
 *         senderId?, postId?, senderAvatar?, bigText?, badge?, promoId?, videoUrl? }
 */
export const sendToUser = async (req, res) => {
    try {
        const { userId } = req.body;
        if (!userId) return fail(res, "userId is required.");

        const built = buildAdminPushPayloadFromBody(req.body);
        if (!built.ok) return fail(res, built.message);

        const { title, body, ...data } = built.payload;
        const sent = await sendAIPCNotification(userId, title, body, {
            ...data,
            senderId: req.user?._id || req.user?.id,
        });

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
 * Body: { title, body, type?, route?, link?, imageUrl?, actionLabel?, excludeUserId?, ... }
 */
export const broadcastToAll = async (req, res) => {
    try {
        const built = buildAdminPushPayloadFromBody(req.body);
        if (!built.ok) return fail(res, built.message);

        const excludeUserId = req.body.excludeUserId || null;
        const count = await broadcastAIPCNotification(built.payload, excludeUserId || null);

        return ok(res, { message: `Broadcast sent to ~${count} devices.`, count });
    } catch (err) {
        console.error("[NotifCtrl] broadcastToAll error:", err.message);
        return fail(res, "Broadcast failed.", 500);
    }
};

// =============================================================================
// POST /api/v1/notifications/send-to-followers   [admin only]
// =============================================================================
/**
 * Push to everyone who follows a host user (social graph + YoloFollow).
 * Body: { hostUserId, title, body, type?, route?, imageUrl?, actionLabel?, ... }
 */
export const sendToFollowersOfHost = async (req, res) => {
    try {
        const hostUserId = String(req.body.hostUserId || "").trim();
        if (!hostUserId) return fail(res, "hostUserId is required.");

        const built = buildAdminPushPayloadFromBody(req.body);
        if (!built.ok) return fail(res, built.message);

        const followerIds = await collectFollowerUserIdsForHosts([hostUserId]);
        if (!followerIds.length) {
            return ok(res, {
                message: "No followers found for this user.",
                count: 0,
                followerCount: 0,
            });
        }

        const users = await loadFollowerUsersWithPushTokens(followerIds);
        const tokens = [];
        for (const u of users) {
            if (!userAllowsNotificationPush(u.notificationPrefs, built.payload.type || "system")) {
                continue;
            }
            tokens.push(...collectFcmTokensFromLeanUser(u));
        }

        const unique = [...new Set(tokens.filter(Boolean))];
        if (!unique.length) {
            return ok(res, {
                message: "Followers found but none have FCM tokens registered.",
                count: 0,
                followerCount: followerIds.length,
            });
        }

        const CHUNK = 500;
        for (let i = 0; i < unique.length; i += CHUNK) {
            await sendMulticastPush(unique.slice(i, i + CHUNK), built.payload);
        }

        return ok(res, {
            message: `Push sent to ${unique.length} device(s) across ${followerIds.length} follower(s).`,
            count: unique.length,
            followerCount: followerIds.length,
        });
    } catch (err) {
        console.error("[NotifCtrl] sendToFollowersOfHost error:", err.message);
        return fail(res, "Follower push failed.", 500);
    }
};

// =============================================================================
// GET /api/v1/notifications/stats    [admin only]
// =============================================================================
export const getNotificationStats = async (req, res) => {
    try {
        const since7d = new Date(Date.now() - 7 * 86400000);
        const [totalUsers, usersWithToken, engagementRows, dailyExam, pushAiUsage] = await Promise.all([
            User.countDocuments({}),
            User.countDocuments({
                $or: [
                    { fcmToken: { $exists: true, $nin: [null, ""] } },
                    {
                        $expr: {
                            $gt: [
                                { $size: { $ifNull: [{ $objectToArray: "$fcmTokens" }, []] } },
                                0,
                            ],
                        },
                    },
                ],
            }),
            PushEngagementEvent.aggregate([
                { $match: { createdAt: { $gte: since7d } } },
                { $group: { _id: { pushType: "$pushType", event: "$event" }, count: { $sum: 1 } } },
            ]),
            getDailyExamPushAdminStats(7).catch(() => null),
            getPushAiUsageStats(7).catch(() => null),
        ]);

        const engagement = {};
        for (const row of engagementRows) {
            const type = row._id?.pushType || "unknown";
            if (!engagement[type]) engagement[type] = { sent: 0, click: 0, open: 0 };
            const ev = row._id?.event;
            if (ev && engagement[type][ev] != null) engagement[type][ev] += row.count;
        }

        return ok(res, {
            stats: {
                totalUsers,
                usersWithToken,
                coveragePercent: totalUsers > 0
                    ? Math.round((usersWithToken / totalUsers) * 100)
                    : 0,
                engagement7d: engagement,
                dailyExamPush7d: dailyExam?.totals || null,
                dailyExamBatches: dailyExam?.batches?.slice(0, 8) || [],
                pushAiUsage7d: pushAiUsage?.totals || null,
                pushAiDaily: pushAiUsage?.daily?.slice(0, 7) || [],
            },
        });
    } catch (err) {
        console.error("[NotifCtrl] getNotificationStats error:", err.message);
        return fail(res, "Stats fetch failed.", 500);
    }
};

export const postPushEngagementEvent = async (req, res) => {
    try {
        const userId = req.user?._id || req.user?.id;
        if (!userId) return fail(res, "Not authenticated.", 401);

        const { campaignId, event, pushType, examName } = req.body || {};
        if (!campaignId) return fail(res, "campaignId is required.");

        await recordPushEngagement(userId, { campaignId, event, pushType, examName });
        return ok(res, { message: "Recorded." });
    } catch (err) {
        console.error("[NotifCtrl] postPushEngagementEvent:", err.message);
        return fail(res, "Failed to record.", 500);
    }
};

/** User opened a broadcast push — block same topic until midnight IST. Personal/live pushes are not deduped. */
export const postPushTopicAction = async (req, res) => {
    try {
        const userId = req.user?._id || req.user?.id;
        if (!userId) return fail(res, "Not authenticated.", 401);

        const body = req.body && typeof req.body === "object" ? req.body : {};
        const pushType = String(body.pushType || body.type || "").toLowerCase();
        if (!isBroadcastNotificationType(pushType)) {
            return ok(res, { message: "Personal notification — no dedupe applied." });
        }

        const topicKey = buildPushTopicKey({
            type: pushType,
            senderId: body.senderId || body.hostUserId || body.userId,
            roomId: body.roomId,
            promoId: body.promoId,
        });
        await markPushTopicToday(String(userId), topicKey, "acted");
        return ok(res, { message: "Recorded.", topicKey });
    } catch (err) {
        console.error("[NotifCtrl] postPushTopicAction:", err.message);
        return fail(res, "Failed to record.", 500);
    }
};

// =============================================================================
// GET/PUT /api/v1/notifications/automations   [admin only]
// =============================================================================
export const getNotificationAutomations = async (req, res) => {
    try {
        const config = await getNotificationAutomationConfig();
        return ok(res, { config });
    } catch (err) {
        console.error("[NotifCtrl] getNotificationAutomations error:", err.message);
        return fail(res, "Failed to load automations.", 500);
    }
};

export const putNotificationAutomations = async (req, res) => {
    try {
        const config = await updateNotificationAutomationConfig(req.body || {});
        return ok(res, { message: "Automation settings saved.", config });
    } catch (err) {
        console.error("[NotifCtrl] putNotificationAutomations error:", err.message);
        return fail(res, "Failed to save automations.", 500);
    }
};

// =============================================================================
// Body: { items: [{ audience, scheduledAt, title, body, ... }] }
// =============================================================================
export const schedulePushItems = async (req, res) => {
    try {
        const result = await createScheduledPushItems(req.body.items, req.user || {});
        if (!result.ok) return fail(res, result.message);
        return ok(res, {
            message: `${result.count} push(es) scheduled.`,
            count: result.count,
            items: result.items,
        }, 201);
    } catch (err) {
        console.error("[NotifCtrl] schedulePushItems error:", err.message);
        return fail(res, "Schedule failed.", 500);
    }
};

// =============================================================================
// GET /api/v1/notifications/schedule   [admin only]
// =============================================================================
export const getScheduledPushes = async (req, res) => {
    try {
        const rows = await listScheduledPushes({
            status: req.query.status || undefined,
            limit: req.query.limit,
        });
        return ok(res, { items: rows, count: rows.length });
    } catch (err) {
        console.error("[NotifCtrl] getScheduledPushes error:", err.message);
        return fail(res, "List failed.", 500);
    }
};

// =============================================================================
// POST /api/v1/notifications/schedule/:id/cancel   [admin only]
// =============================================================================
export const cancelScheduledPushById = async (req, res) => {
    try {
        const row = await cancelScheduledPush(req.params.id);
        if (!row) return fail(res, "Pending schedule not found.", 404);
        return ok(res, { message: "Scheduled push cancelled.", item: row });
    } catch (err) {
        console.error("[NotifCtrl] cancelScheduledPushById error:", err.message);
        return fail(res, "Cancel failed.", 500);
    }
};

// =============================================================================
// DELETE /api/v1/notifications/schedule/:id   [admin only]
// =============================================================================
export const removeScheduledPushById = async (req, res) => {
    try {
        const row = await deleteScheduledPush(req.params.id);
        if (!row) return fail(res, "Schedule not found.", 404);
        return ok(res, { message: "Scheduled push deleted." });
    } catch (err) {
        console.error("[NotifCtrl] removeScheduledPushById error:", err.message);
        return fail(res, "Delete failed.", 500);
    }
};
