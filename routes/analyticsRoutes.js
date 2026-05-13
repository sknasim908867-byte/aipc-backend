/**
 * PERFORMANCE-01: Analytics route now uses the write-buffered controller.
 * Events are acknowledged immediately (0 DB latency) and flushed to MongoDB
 * in bulk every 15 s, cutting write load by ~95% at 15K+ concurrent users.
 */
import express from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { protect } from "../middleware/authMiddleware.js";
import { trackAnalyticsEvent } from "../controllers/analytics/analytics.controller.js";

const router = express.Router();

/** Per-user rate limiter — prevents write-bomb abuse.
 *  60/min allows an active student answering ~1 question every 5s without hitting limits
 *  (each question generates ~2 events: question_view + question_answer = 24/min at that pace).
 *  The previous limit of 30/min was blocking legitimate heavy users.
 */
const analyticsLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false },
    keyGenerator: (req, res) =>
        req.user?._id?.toString()
        || ipKeyGenerator(String(req.ip || req.socket?.remoteAddress || '0.0.0.0')),
    message: { success: false, message: "Too many events. Please slow down." },
});

router.post("/track", protect, analyticsLimiter, trackAnalyticsEvent);

export default router;
