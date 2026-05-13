/**
 * middleware/resumeQuota.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Enforces resume-upload quota before the file is written to R2.
 *
 * Rules
 * ─────
 *  • Must run AFTER multer (so req.body.type is already parsed).
 *  • Skips non-resume uploads transparently (req.body.type !== "resume").
 *  • Resets monthlyUpdateCount when the calendar month rolls over.
 *  • 1st upload of the month is free for all users.
 *  • Subsequent uploads require isPremium OR an active PRO / ELITE subscription.
 *  • PRO / ELITE are further capped at DAILY_PRO_LIMIT per 24-hour rolling window.
 *
 * Attaches to req:
 *   req._resumeQuota = { stats: <mutable copy>, isPro: boolean }
 */

import User from '../models/User.js';

const MONTHLY_FREE_LIMIT = 1;   // 1 free upload per calendar month
const DAILY_PRO_LIMIT    = 10;  // max uploads per 24 h for PRO / ELITE

/**
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export async function checkResumeQuota(req, res, next) {
    // Only gate resume uploads; ID proofs / photos are unrestricted.
    if (req.body?.type !== 'resume') return next();

    try {
        const user = await User.findById(req.user.id)
            .select('resumeStats isPremium subscriptionPlan subscriptionExp')
            .lean();

        if (!user) {
            return res.status(401).json({ success: false, message: 'User not found' });
        }

        const now   = new Date();
        const stats = { ...(user.resumeStats || {}) };

        // PRO = isPremium flag OR a paid plan with a non-expired subscription
        const isPro =
            user.isPremium ||
            (
                ['pro', 'elite'].includes(user.subscriptionPlan) &&
                user.subscriptionExp &&
                new Date(user.subscriptionExp) > now
            );

        // ── Monthly reset (new calendar month) ───────────────────────────────
        const lastUpd   = stats.lastUpdateDate ? new Date(stats.lastUpdateDate) : null;
        const sameMonth =
            lastUpd &&
            lastUpd.getMonth()    === now.getMonth() &&
            lastUpd.getFullYear() === now.getFullYear();

        if (!sameMonth) {
            stats.monthlyUpdateCount = 0;
        }

        // ── Daily reset (24-hour rolling window) ─────────────────────────────
        const dailyReset         = stats.dailyResetDate ? new Date(stats.dailyResetDate) : null;
        const msSinceDailyReset  = dailyReset ? now - dailyReset : Infinity;
        if (msSinceDailyReset >= 24 * 60 * 60 * 1000) {
            stats.dailyUpdateCount = 0;
        }

        const quotaPayload = {
            monthlyUsed:  stats.monthlyUpdateCount,
            monthlyLimit: MONTHLY_FREE_LIMIT,
            dailyUsed:    stats.dailyUpdateCount,
            dailyLimit:   DAILY_PRO_LIMIT,
            isPro,
        };

        // ── 1st upload of the month: always free ─────────────────────────────
        if (stats.monthlyUpdateCount < MONTHLY_FREE_LIMIT) {
            req._resumeQuota = { stats, isPro };
            return next();
        }

        // ── Beyond free limit: must be PRO ───────────────────────────────────
        if (!isPro) {
            return res.status(403).json({
                success: false,
                code:    'UPGRADE_REQUIRED',
                message: 'Monthly free resume update used. Upgrade to PRO for daily updates (up to 10/day).',
                quota:   quotaPayload,
            });
        }

        // ── PRO: enforce daily cap ────────────────────────────────────────────
        if (stats.dailyUpdateCount >= DAILY_PRO_LIMIT) {
            return res.status(429).json({
                success: false,
                code:    'DAILY_LIMIT_REACHED',
                message: `Daily resume update limit reached (${DAILY_PRO_LIMIT}/day). Try again tomorrow.`,
                quota:   quotaPayload,
            });
        }

        req._resumeQuota = { stats, isPro };
        next();
    } catch (err) {
        console.error('❌ [RESUME QUOTA]', err.message);
        res.status(500).json({ success: false, message: 'Quota check failed' });
    }
}
