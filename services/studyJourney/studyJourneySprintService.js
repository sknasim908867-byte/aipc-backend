import redis, { isRedisReady } from "../../config/redis.js";
import User from "../../models/userModel.js";
import { getStudyJourneyConfig, logStudyJourneyEvent } from "./studyJourneyConfigService.js";
import { ensureStudyProfile } from "./studyJourneyService.js";
import { bandLabel, currentHourKeyIST, minutesLeftInHourIST } from "./studyJourneyUtils.js";
import { awardHourlySprintBonus } from "./studyJourneyRewardService.js";

function sprintKey(exam, band, hourKey) {
    return `sj_sprint:${exam}:${band}:${hourKey}`;
}

export async function incrementHourlySprint(userId, profile, mcqDelta) {
    if (!isRedisReady() || mcqDelta <= 0) return;
    const config = await getStudyJourneyConfig();
    if (!config.enabled || !config.features.hourlySprint) return;

    try {
        const exam = profile.primaryExamSlug || "general";
        const band = profile.skillBand || "starter";
        const hourKey = currentHourKeyIST();
        const key = sprintKey(exam, band, hourKey);
        await redis.zincrby(key, mcqDelta, String(userId));
        await redis.expire(key, 90 * 86400);
    } catch (e) {
        console.warn("[StudyJourney] sprint increment failed:", e?.message);
    }
}

export async function getHourlySprint(userId, limit = 10) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled || !config.features.hourlySprint) {
        return { disabled: true, rows: [] };
    }

    const { profile } = await ensureStudyProfile(userId);
    const exam = profile.primaryExamSlug || "general";
    const band = profile.skillBand || "starter";
    const hourKey = currentHourKeyIST();
    const target = config.hourlySprint?.targetMcq ?? 12;
    const minutesLeft = minutesLeftInHourIST();

    const emptyBoard = {
        hourKey,
        target,
        minutesLeft,
        band,
        bandLabel: bandLabel(band),
        examSlug: exam,
        rows: [],
        myRank: null,
        myMcq: 0,
        goalMet: false,
        topRewardSilver: config.hourlySprint?.topRewardSilver ?? 15,
    };

    if (!isRedisReady()) return emptyBoard;

    try {
        const key = sprintKey(exam, band, hourKey);
        const ids = await redis.zrevrange(key, 0, limit - 1, "WITHSCORES");
        const userIds = [];
        for (let i = 0; i < ids.length; i += 2) userIds.push(ids[i]);

        const users = userIds.length
            ? await User.find({ _id: { $in: userIds } }).select("name photoUrl userId").lean()
            : [];
        const userMap = new Map(users.map((u) => [String(u._id), u]));

        const rows = [];
        for (let i = 0; i < ids.length; i += 2) {
            const uid = ids[i];
            const score = Number(ids[i + 1]) || 0;
            const u = userMap.get(String(uid));
            const stealth = profile.competitionPrefs?.stealthMode && String(uid) !== String(userId);
            rows.push({
                rank: rows.length + 1,
                name: stealth ? `Sprinter ${rows.length + 1}` : (u?.name || "Student"),
                photoUrl: stealth ? "" : (u?.photoUrl || ""),
                mcq: score,
                isMe: String(uid) === String(userId),
            });
        }

        const myRankIdx = await redis.zrevrank(key, String(userId));
        const myScore = Number(await redis.zscore(key, String(userId))) || 0;
        const goalMet = myScore >= target;

        return {
            ...emptyBoard,
            rows,
            myRank: myRankIdx != null ? myRankIdx + 1 : null,
            myMcq: myScore,
            goalMet,
        };
    } catch (e) {
        console.warn("[StudyJourney] hourly sprint failed:", e?.message);
        return emptyBoard;
    }
}

/** Call when hour ends — optional cron; also check on rank #1 when goal met */
export async function tryAwardHourlySprintLeader(userId) {
    const board = await getHourlySprint(userId, 1);
    if (board.disabled || !board.goalMet || board.myRank !== 1) return null;
    return awardHourlySprintBonus(userId);
}
