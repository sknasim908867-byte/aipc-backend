/**
 * ======================================================================================
 * 🛡️ TITAN SYSTEM ROUTES (v5.0 - Protected)
 * ======================================================================================
 * Features:
 * 1. Rate Limiting: Prevents DoS/DDoS attacks on public endpoints.
 * 2. Role Based Access: Only Admins can write config.
 * 3. Separation of Concerns: Clean routing logic.
 * ======================================================================================
 */

import express from "express";
import rateLimit from "express-rate-limit"; // 📦 Third-party middleware
import {
    getPublicConfig,
    getAdminSystemConfig,
    updateSystemConfig,
} from "../controllers/configController.js";
import { getPublicPrivacyLegal, getPublicTermsLegal } from "../controllers/legalPublicController.js";
import { protect, adminPanel, requireAdminPermission } from "../middleware/authMiddleware.js";

const router = express.Router();

// 🔥 SECURITY: Public Rate Limiter
// Strategy: Allow 100 requests per 15 minutes per IP.
// This is generous enough for a classroom (NAT IP) but stops botnets.
const bootstrapLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 Minutes
    max: 100, // Limit each IP to 100 requests per windowMs
    message: {
        success: false,
        message: "Too many requests from this IP, please try again after 15 minutes."
    },
    standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
    legacyHeaders: false, // Disable the `X-RateLimit-*` headers
    validate: { trustProxy: false },
    // ⚠️ IMPORTANT: If behind Cloudflare/Nginx, ensure app.set('trust proxy', 1) is in server.js
});

// ======================================================================================
// 🟢 PUBLIC ROUTES (App Launch)
// ======================================================================================

// 🛡️ Protected by Rate Limiter
router.get("/bootstrap", bootstrapLimiter, getPublicConfig);

// Legal CMS (mobile apps fetch HTML here; fallback URL in JSON if empty)
router.get("/legal/privacy-policy", bootstrapLimiter, getPublicPrivacyLegal);
router.get("/legal/terms", bootstrapLimiter, getPublicTermsLegal);

// ======================================================================================
// 🔴 ADMIN ROUTES (Protected)
// ======================================================================================

// 🛡️ Protected by JWT + Admin Role
router.get(
    "/admin-detail",
    protect,
    adminPanel,
    requireAdminPermission("settings"),
    getAdminSystemConfig
);
router.put("/update", protect, adminPanel, requireAdminPermission("settings"), updateSystemConfig);

export default router;
