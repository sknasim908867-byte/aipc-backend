import {
    runDailyExamPersonalizedPush,
    getDailyExamPushAdminStats,
} from "../services/dailyExamPushService.js";
import { getPushAiUsageStats } from "../services/pushAiUsageTracker.js";

export const adminDailyExamPushStats = async (req, res) => {
    try {
        const days = Math.min(Number(req.query.days) || 7, 30);
        const [stats, aiUsage] = await Promise.all([
            getDailyExamPushAdminStats(days),
            getPushAiUsageStats(days),
        ]);
        return res.json({ success: true, ...stats, aiUsage });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
};
export const adminTriggerDailyExamPush = async (req, res) => {
    const limit = Math.min(Number(req.body?.limit) || 200, 500);
    runDailyExamPersonalizedPush({ limit })
        .then((r) => console.log("[DailyExamPushAdmin] manual run:", r))
        .catch((e) => console.error("[DailyExamPushAdmin]", e.message));
    return res.status(202).json({
        success: true,
        message: `Daily exam push started (up to ${limit} users).`,
    });
};
