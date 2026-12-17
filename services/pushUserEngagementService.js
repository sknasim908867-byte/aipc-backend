/**
 * Per-user exam push engagement — click streaks, rotation hints (Redis, 120d TTL).
 */
import { getRedisClient, REDIS_CONFIG } from "../config/redis.js";

const TTL = 120 * 86400;
const MAX_IGNORE_STREAK = Math.max(2, Number(process.env.PUSH_MAX_IGNORE_STREAK || 4));

function key(userId) {
    return `${REDIS_CONFIG.KEY_PREFIX}push_eng:${String(userId)}`;
}

function emptyEngagement() {
    return {
        noClickStreak: 0,
        lastSentCampaignId: "",
        lastClickCampaignId: "",
        lastFeatureIdx: -1,
        lastHookIdx: -1,
        totalSent: 0,
        totalClicks: 0,
        lastClickedAt: null,
    };
}

export async function getUserPushEngagement(userId) {
    try {
        const r = getRedisClient("high_frequency");
        if (!r || r.status !== "ready") return emptyEngagement();
        const raw = await r.get(key(userId));
        if (!raw) return emptyEngagement();
        return { ...emptyEngagement(), ...JSON.parse(raw) };
    } catch {
        return emptyEngagement();
    }
}

async function saveEngagement(userId, eng) {
    try {
        const r = getRedisClient("high_frequency");
        if (!r || r.status !== "ready") return;
        await r.setex(key(userId), TTL, JSON.stringify(eng));
    } catch { /* ignore */ }
}

/** Call after a push is successfully delivered. */
export async function onExamPushSent(userId, { campaignId, featureIdx = -1, hookIdx = -1 } = {}) {
    const eng = await getUserPushEngagement(userId);
    if (
        eng.lastSentCampaignId
        && eng.lastSentCampaignId !== eng.lastClickCampaignId
    ) {
        eng.noClickStreak = (eng.noClickStreak || 0) + 1;
    }
    eng.lastSentCampaignId = String(campaignId || "");
    eng.lastFeatureIdx = featureIdx;
    eng.lastHookIdx = hookIdx;
    eng.totalSent = (eng.totalSent || 0) + 1;
    await saveEngagement(userId, eng);
    return eng;
}

/** Call when user taps/opens the push. */
export async function onExamPushClick(userId, campaignId) {
    const eng = await getUserPushEngagement(userId);
    eng.lastClickCampaignId = String(campaignId || "");
    eng.noClickStreak = 0;
    eng.totalClicks = (eng.totalClicks || 0) + 1;
    eng.lastClickedAt = new Date().toISOString();
    await saveEngagement(userId, eng);
    return eng;
}

/** Skip users who ignored too many pushes in a row. */
export async function shouldSkipExamPush(userId) {
    const eng = await getUserPushEngagement(userId);
    return (eng.noClickStreak || 0) >= MAX_IGNORE_STREAK;
}

export { MAX_IGNORE_STREAK };
