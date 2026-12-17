import redis, { isRedisReady } from "../../config/redis.js";
import StudyDailyLog from "../../models/StudyDailyLog.js";
import { getStudyJourneyConfig, logStudyJourneyEvent } from "./studyJourneyConfigService.js";
import { ensureStudyProfile } from "./studyJourneyService.js";
import { todayIST, yesterdayIST, randomInt } from "./studyJourneyUtils.js";

function ghostCacheKey(userId, dateKey) {
    return `sj_ghost:${userId}:${dateKey}`;
}

function ghostDisplayName(index, stealth) {
    if (stealth) return `Ghost Rival #${index}`;
    return `Ghost Rival #${index}`;
}

/**
 * Picks an anonymous rival from same exam + band (yesterday's log).
 * Falls back to a synthetic target if cohort is empty.
 */
export async function getGhostRival(userId) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled || !config.features.ghostRival) {
        return { disabled: true };
    }

    const dateKey = todayIST();
    const cacheKey = ghostCacheKey(userId, dateKey);

    if (isRedisReady()) {
        try {
            const cached = await redis.get(cacheKey);
            if (cached) return JSON.parse(cached);
        } catch { /* ignore */ }
    }

    const { profile } = await ensureStudyProfile(userId);
    const exam = profile.primaryExamSlug || "general";
    const band = profile.skillBand || "starter";

    const [myLog, myYesterday] = await Promise.all([
        StudyDailyLog.findOne({ userId, dateKey }).select("mcqDone").lean(),
        StudyDailyLog.findOne({ userId, dateKey: yesterdayIST() }).select("mcqDone").lean(),
    ]);

    const myToday = myLog?.mcqDone || 0;
    const base = Math.max(myYesterday?.mcqDone || 0, myToday, 5);

    const rivals = await StudyDailyLog.find({
        userId: { $ne: userId },
        dateKey: yesterdayIST(),
        examSlug: exam,
        skillBand: band,
        mcqDone: { $gte: base, $lte: base + Math.max(15, Math.ceil(base * 0.35)) },
    })
        .select("userId mcqDone")
        .limit(40)
        .lean();

    let rivalMcq = config.ghostRival?.fallbackMcq ?? 18;
    let rivalUserId = null;
    let ghostIndex = randomInt(10, 99);

    if (rivals.length) {
        const pick = rivals[randomInt(0, rivals.length - 1)];
        rivalMcq = pick.mcqDone || rivalMcq;
        rivalUserId = pick.userId;
        ghostIndex = randomInt(10, 99);
    } else {
        rivalMcq = Math.max(base + randomInt(3, 12), config.ghostRival?.fallbackMcq ?? 18);
    }

    const beaten = myToday >= rivalMcq;
    const payload = {
        disabled: false,
        name: ghostDisplayName(ghostIndex, true),
        rivalMcq,
        myMcqToday: myToday,
        gap: Math.max(0, rivalMcq - myToday),
        beaten,
        examSlug: exam,
        skillBand: band,
        message: beaten
            ? "You beat your ghost rival today! 🔥"
            : `Beat ${rivalMcq} MCQ today to overtake your ghost rival.`,
        isSynthetic: !rivalUserId,
    };

    if (isRedisReady()) {
        try {
            await redis.set(cacheKey, JSON.stringify(payload), "EX", 86400);
        } catch { /* ignore */ }
    }

    return payload;
}

export async function maybeLogGhostBeat(userId, mcqToday) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled || !config.features.ghostRival) return;

    const rival = await getGhostRival(userId);
    if (rival.disabled || rival.beaten) return;
    if (mcqToday < rival.rivalMcq) return;

    await logStudyJourneyEvent(userId, "ghost_rival_beaten", {
        examSlug: rival.examSlug,
        skillBand: rival.skillBand,
        payload: { rivalMcq: rival.rivalMcq, myMcq: mcqToday },
    });

    if (isRedisReady()) {
        try {
            await redis.del(ghostCacheKey(userId, todayIST()));
        } catch { /* ignore */ }
    }
}
