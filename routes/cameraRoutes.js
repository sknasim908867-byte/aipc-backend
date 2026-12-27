import express from "express";
import rateLimit from "express-rate-limit";
import { protect, optionalAuth } from "../middleware/authMiddleware.js";
import {
    getCameraManifestProxy,
    getPublicCameraConfig,
    postLeaseCameraModel,
} from "../controllers/cameraAiController.js";

const router = express.Router();

const cameraConfigLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false },
    message: { success: false, message: "Too many camera config requests." },
});

const cameraLeaseLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 40,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false },
    message: { success: false, message: "Too many camera AI model requests. Try later." },
});

// Public feature flags & model versions (no URLs, no keys, no R2 paths)
router.get("/config", cameraConfigLimiter, optionalAuth, getPublicCameraConfig);

// Filter & music catalog proxied cleanly via API
router.get("/manifest", cameraConfigLimiter, optionalAuth, getCameraManifestProxy);

// Authenticated lease endpoint: issues 120s presigned R2 URL + AES-256-GCM DEK over TLS
router.post("/models/:modelId/lease", cameraLeaseLimiter, protect, postLeaseCameraModel);

export default router;
