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
    getNotificationStats,
} from "../controllers/notificationController.js";

const router = express.Router();

// ── Authenticated user routes ────────────────────────────────────────────────

// POST /api/v1/notifications/save-token
// Called by the frontend after FCM permission is granted.
router.post("/save-token", protect, saveFcmToken);

// ── Admin-only routes ────────────────────────────────────────────────────────

// POST /api/v1/notifications/send
router.post("/send", protect, adminPanel, requireAdminPermission("notifications"), sendToUser);

// POST /api/v1/notifications/broadcast
router.post("/broadcast", protect, adminPanel, requireAdminPermission("notifications"), broadcastToAll);

// GET /api/v1/notifications/stats
router.get("/stats", protect, adminPanel, requireAdminPermission("notifications"), getNotificationStats);

export default router;
