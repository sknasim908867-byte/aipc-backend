import express from "express";
import {
    getAdConfig,
    getAdSettings,
    updateAdConfig,
    adMobCallback,
    getInHousePromotion,
} from "../controllers/adController.js";
import { protect, adminPanel, requireAdminPermission, optionalAuth } from "../middleware/authMiddleware.js";

const router = express.Router();

// 🟢 PUBLIC: App Fetches Config (Cached)
router.get("/config", getAdConfig);

// 🟢 PUBLIC: Remote ad toggles / limits (Redis + super-cache)
router.get("/settings", getAdSettings);

// 🟢 PUBLIC (+ optional JWT): One resolved in-house image/video promo for a screen (psych/plan aware)
router.get("/promotion", optionalAuth, getInHousePromotion);

// 🔒 ADMIN: Update Settings (Protected)
router.post("/config", protect, adminPanel, requireAdminPermission("settings"), updateAdConfig);

// ⛔ DEPRECATED: This unauthenticated public GET endpoint has been disabled.
// It was vulnerable to dual-cap exploitation (300 coins/day bug) and bypassed
// the primary SSV flow in wallet.controller.js. All ad reward callbacks are
// now handled exclusively by GET /api/v1/wallet/admob/ssv (ECDSA-verified).
// router.get("/callback/rewarded", adMobCallback);

export default router;
