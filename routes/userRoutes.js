import express from "express";
import rateLimit from "express-rate-limit";
import {
    registerUser,
    loginUser,
    googleLogin,
    verifyToken,
    getMyProfile,
    updateNotificationSettings,
    updateCompanionSettings,
    updateAiSettings,
} from "../controllers/userController.js";
import { protect } from "../middleware/authMiddleware.js";
import { getClientIp } from "../utils/security.js";

const router = express.Router();

const legacyAuthBurstLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 50,
    keyGenerator: (req) => getClientIp(req),
    validate: { trustProxy: false },
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: "Too many attempts. Please wait a moment." },
});

router.post("/register", legacyAuthBurstLimiter, registerUser);
router.post("/login", legacyAuthBurstLimiter, loginUser);
router.post("/google-login", googleLogin);

// ✅ Missing Route Added
router.get("/verify-token", verifyToken);

/** GET /api/v1/users/profile — full me payload with headline + notificationPrefs */
router.get("/profile", protect, getMyProfile);

/** PUT /api/v1/users/notification-settings — mobile notification toggles */
router.put("/notification-settings", protect, updateNotificationSettings);

/** PUT /api/v1/users/companion — AI assistant name + psychology merge */
router.put("/companion", protect, updateCompanionSettings);

/** PUT /api/v1/users/ai-settings — save user's custom AI name */
router.put("/ai-settings", protect, updateAiSettings);

export default router;
