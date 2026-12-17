/**
 * ======================================================================================
 * 🔔 AIPC NOTIFICATION ROUTES  →  /api/v1/notifications
 * ======================================================================================
 *   POST /save-token      → save device FCM token (authenticated users)
 *   POST /send            → send to a specific userId (admin only)
 *   POST /broadcast       → broadcast to all users (admin only)
 *   GET  /stats           → FCM token coverage stats (admin only)
 * ======================================================================================
 */

import express from "express";
import { protect, adminPanel, requireAdminPermission } from "../middleware/authMiddleware.js";
import {
    saveFcmToken,
    sendToUser,
    broadcastToAll,
    sendToFollowersOfHost,
    getNotificationStats,
    schedulePushItems,
    getScheduledPushes,
    cancelScheduledPushById,
    removeScheduledPushById,
    getNotificationAutomations,
    putNotificationAutomations,
    postPushEngagementEvent,
    postPushTopicAction,
} from "../controllers/notificationController.js";

const router = express.Router();

// ── Authenticated user routes ────────────────────────────────────────────────

// POST /api/v1/notifications/save-token
// Called by the frontend after FCM permission is granted.
router.post("/save-token", protect, saveFcmToken);

router.post("/engagement-event", protect, postPushEngagementEvent);
router.post("/push-topic-action", protect, postPushTopicAction);

// ── Admin-only routes ────────────────────────────────────────────────────────

// POST /api/v1/notifications/send
router.post("/send", protect, adminPanel, requireAdminPermission("notifications"), sendToUser);

// POST /api/v1/notifications/broadcast
router.post("/broadcast", protect, adminPanel, requireAdminPermission("notifications"), broadcastToAll);

// POST /api/v1/notifications/send-to-followers
router.post("/send-to-followers", protect, adminPanel, requireAdminPermission("notifications"), sendToFollowersOfHost);

// GET /api/v1/notifications/stats
router.get("/stats", protect, adminPanel, requireAdminPermission("notifications"), getNotificationStats);

// GET/PUT /api/v1/notifications/automations
router.get("/automations", protect, adminPanel, requireAdminPermission("notifications"), getNotificationAutomations);
router.put("/automations", protect, adminPanel, requireAdminPermission("notifications"), putNotificationAutomations);

// GET /api/v1/notifications/schedule
router.get("/schedule", protect, adminPanel, requireAdminPermission("notifications"), getScheduledPushes);

// POST /api/v1/notifications/schedule
router.post("/schedule", protect, adminPanel, requireAdminPermission("notifications"), schedulePushItems);

// POST /api/v1/notifications/schedule/:id/cancel
router.post("/schedule/:id/cancel", protect, adminPanel, requireAdminPermission("notifications"), cancelScheduledPushById);

// DELETE /api/v1/notifications/schedule/:id
router.delete("/schedule/:id", protect, adminPanel, requireAdminPermission("notifications"), removeScheduledPushById);

export default router;
