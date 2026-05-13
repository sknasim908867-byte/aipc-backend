import { RateLimiterMemory } from "rate-limiter-flexible";

/**
 * Per-user upload throttle for social endpoints (feed + stories).
 * Tuned for small VPS: limits burst traffic without relying on shared-NAT IP keys.
 *
 * Env:
 *   SOCIAL_UPLOAD_RL_MAX        — max uploads per window (default 30)
 *   SOCIAL_UPLOAD_RL_WINDOW_SEC — window in seconds (default 900 = 15 min)
 */
const maxPoints = Math.max(3, parseInt(process.env.SOCIAL_UPLOAD_RL_MAX || "30", 10));
const durationSec = Math.max(120, parseInt(process.env.SOCIAL_UPLOAD_RL_WINDOW_SEC || "900", 10));

const limiter = new RateLimiterMemory({
    points: maxPoints,
    duration: durationSec,
});

/**
 * Express middleware — run after `protect` so `req.user` is set.
 */
export async function socialUploadRateLimit(req, res, next) {
    try {
        const uid = req.user?._id != null ? String(req.user._id) : req.user?.id != null ? String(req.user.id) : "";
        if (!uid) {
            return res.status(401).json({ success: false, message: "Unauthorized" });
        }
        await limiter.consume(uid);
        next();
    } catch {
        return res.status(429).json({
            success: false,
            message: "Too many uploads in a short time. Please wait and try again.",
        });
    }
}
