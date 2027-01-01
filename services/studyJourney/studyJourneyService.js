import User from "../../models/userModel.js";
import Result from "../../models/resultModel.js";
import StudyDailyLog from "../../models/StudyDailyLog.js";
import AppUsageDailyLog from "../../models/AppUsageDailyLog.js";
import StudyJourneyProfile from "../../models/StudyJourneyProfile.js";
import redis, { isRedisReady } from "../../config/redis.js";
import {
    bandFromScore,
    bandLabel,
    examSlugFromTargetExams,
    todayIST,
    weekNumberKey,
} from "./studyJourneyUtils.js";

const BAND_ORDER = { starter: 0, builder: 1, rising: 2, elite: 3 };

function asNumber(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}
import { getStudyJourneyConfig, logStudyJourneyEvent } from "./studyJourneyConfigService.js";
import { getTodaySharePreview } from "./studyJourneyShareService.js";
import { getGhostRival } from "./studyJourneyGhostService.js";
import { getHourlySprint } from "./studyJourneySprintService.js";
import { getMySquad } from "./studyJourneySquadService.js";
import { getTimetable } from "./studyJourneyTimetableService.js";
import { getActiveEngagementPromos } from "./studyJourneyEngagementService.js";

async function getUserBasics(userId) {
    return User.findById(userId)
        .select("name photoUrl userId targetExams following feedStreak silverBalance goldBalance")
        .lean();
}

export async function ensureStudyProfile(userId) {
    let profile = await StudyJourneyProfile.findOne({ userId }).lean();
    const user = await getUserBasics(userId);
    const examSlug = examSlugFromTargetExams(user?.targetExams);

    if (!profile) {
        profile = (await StudyJourneyProfile.create({
            userId,
            primaryExamSlug: examSlug,
        })).toObject();
    } else if (examSlug && profile.primaryExamSlug !== examSlug) {
        await StudyJourneyProfile.updateOne({ userId }, { $set: { primaryExamSlug: examSlug } });
        profile.primaryExamSlug = examSlug;
    }
    return { profile, user };
}

export async function computeStudyScore(userId, config) {
    const since = new Date(Date.now() - 14 * 86400000);
    const results = await Result.find({ studentId: String(userId), submittedAt: { $gte: since } })
        .select("score stats.percentage submittedAt")
        .sort({ submittedAt: -1 })
        .limit(10)
        .lean();

    const avgMock = results.length
        ? results.reduce((s, r) => s + asNumber(r.stats?.percentage ?? r.score), 0) / results.length
        : 0;

    const last14Keys = [];
    for (let i = 0; i < 14; i++) {
        const d = new Date(Date.now() - i * 86400000 + 5.5 * 3600000);
        last14Keys.push(d.toISOString().slice(0, 10));
    }

    const logs = await StudyDailyLog.find({
        userId,
        dateKey: { $in: last14Keys },
    })
        .select("mcqDone goalMet dateKey")
        .lean();

    const logMap = new Map(logs.map((l) => [l.dateKey, l]));
    let mcqSum = 0;
    let consistency = 0;
    for (const k of last14Keys) {
        const row = logMap.get(k);
        if (row?.mcqDone > 0) {
            mcqSum += row.mcqDone;
            if (row.goalMet) consistency += 1;
        }
    }
    const dailyMcqAvg = mcqSum / 14;
    const consistencyPct = (consistency / 14) * 100;

    const score = asNumber(Math.round(
        asNumber(avgMock) * 0.4 +
        Math.min(100, (asNumber(dailyMcqAvg) / 50) * 100) * 0.35 +
        asNumber(consistencyPct) * 0.25
    ));

    const band = bandFromScore(score, config.bandThresholds);
    return { score, band, avgMock, dailyMcqAvg, consistencyDays: consistency };
}

export async function refreshSkillBand(userId) {
    const config = await getStudyJourneyConfig();
    const { score, band } = await computeStudyScore(userId, config);
    const prev = await StudyJourneyProfile.findOne({ userId }).select("skillBand lastBandNotified").lean();
    const prevBand = prev?.skillBand || "starter";

    const upgraded = (BAND_ORDER[band] ?? 0) > (BAND_ORDER[prevBand] ?? 0);

    await StudyJourneyProfile.updateOne(
        { userId },
        {
            $set: {
                studyScore: score,
                skillBand: band,
                bandUpdatedAt: new Date(),
                ...(upgraded ? { lastBandNotified: band } : {}),
            },
        },
        { upsert: true }
    );

    if (band !== prevBand) {
        await logStudyJourneyEvent(userId, upgraded ? "band_upgrade" : "band_change", {
            examSlug: "",
            skillBand: band,
            payload: { from: prevBand, to: band, score },
        });
    }

    return { score, band, upgraded };
}

function resolveDailyGoal(profile, config) {
    const override = Number(profile?.dailyTargetOverride || 0);
    if (Number.isFinite(override) && override >= 10) return Math.min(300, override);
    const goalMap = config.dailyGoals || {};
    const mode = profile?.dailyGoalMode || "target";
    const raw =
        mode === "min" ? goalMap.minMcq :
        mode === "topper" ? goalMap.topperMcq :
        goalMap.targetMcq;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 50;
}

export async function getOrCreateDailyLog(userId, profile, config) {
    const dateKey = todayIST();
    const dailyGoal = resolveDailyGoal(profile, config);
    const examSlug = profile?.primaryExamSlug || "";
    const skillBand = profile?.skillBand || "starter";

    let log = await StudyDailyLog.findOne({ userId, dateKey }).lean();
    if (!log) {
        log = (await StudyDailyLog.create({
            userId,
            dateKey,
            examSlug,
            skillBand,
            dailyGoal,
        })).toObject();
        return log;
    }

    const patch = {};
    if (!log.dailyGoal || log.dailyGoal <= 0) patch.dailyGoal = dailyGoal;
    if (!log.examSlug && examSlug) patch.examSlug = examSlug;
    if (!log.skillBand && skillBand) patch.skillBand = skillBand;
    if (Object.keys(patch).length) {
        await StudyDailyLog.updateOne({ userId, dateKey }, { $set: patch });
        log = { ...log, ...patch };
    }
    return log;
}

export async function recordMcqActivity(userId, { correct = 0, wrong = 0, minutes = 0 } = {}) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled) return { disabled: true };

    const { profile } = await ensureStudyProfile(userId);
    const log = await getOrCreateDailyLog(userId, profile, config);

    const addCorrect = Math.max(0, Number(correct) || 0);
    const addWrong = Math.max(0, Number(wrong) || 0);
    const addTotal = addCorrect + addWrong;
    const addMinutes = Math.min(360, Math.max(0, Number(minutes) || 0));

    const marksLost = addWrong * 0.5;
    const marksRecovered = addCorrect * 0.5;
    const xpGain = addCorrect * 5 + addWrong * 2;

    const newMcq = (log.mcqDone || 0) + addTotal;
    const goalMet = newMcq >= (log.dailyGoal || config.dailyGoals.targetMcq);

    const updated = await StudyDailyLog.findOneAndUpdate(
        { userId, dateKey: log.dateKey },
        {
            $inc: {
                mcqDone: addTotal,
                mcqCorrect: addCorrect,
                mcqWrong: addWrong,
                studyMinutes: addMinutes,
                marksLostEquiv: marksLost,
                marksRecoveredEquiv: marksRecovered,
                xpEarned: xpGain,
            },
            $set: { goalMet },
        },
        { new: true }
    ).lean();

    await StudyJourneyProfile.updateOne(
        { userId },
        { $inc: { journeyXp: xpGain } },
        { upsert: true }
    );

    await incrementLeagueScore(userId, profile, addTotal);

    const { incrementHourlySprint } = await import("./studyJourneySprintService.js");
    const { syncSquadBattleProgress } = await import("./studyJourneySquadService.js");
    const { maybeLogGhostBeat } = await import("./studyJourneyGhostService.js");
    await incrementHourlySprint(userId, profile, addTotal);
    await syncSquadBattleProgress(userId, addTotal);
    await maybeLogGhostBeat(userId, newMcq);

    await logStudyJourneyEvent(userId, "mcq_logged", {
        examSlug: profile.primaryExamSlug,
        skillBand: profile.skillBand,
        payload: { addTotal, addCorrect, addWrong, goalMet },
    });

    if (goalMet && !log.goalMet) {
        await logStudyJourneyEvent(userId, "daily_goal_met", {
            examSlug: profile.primaryExamSlug,
            skillBand: profile.skillBand,
        });
    }

    try {
        const { invalidateTopperOfDayCache } = await import("../feedEngagementService.js");
        invalidateTopperOfDayCache();
    } catch {
        /* non-blocking */
    }

    const { invalidateStudyJourneyDashboard } = await import("../dashboardResponseCache.js");
    invalidateStudyJourneyDashboard(userId).catch(() => {});

    return { log: updated, goalMet, xpGain };
}

async function incrementLeagueScore(userId, profile, mcqDelta) {
    if (!isRedisReady() || mcqDelta <= 0) return;
    try {
        const exam = profile.primaryExamSlug || "general";
        const band = profile.skillBand || "starter";
        const key = `sj_lb:${exam}:${band}:${weekNumberKey()}`;
        await redis.zincrby(key, mcqDelta, String(userId));
        await redis.expire(key, 90 * 86400);
    } catch (e) {
        console.warn("[StudyJourney] league increment failed:", e?.message);
    }
}

export async function getLeagueBoard(userId, limit = 20) {
    const config = await getStudyJourneyConfig();
    const { profile } = await ensureStudyProfile(userId);
    if (!config.features.leagueBoard) return { disabled: true, rows: [] };

    const exam = profile.primaryExamSlug || "general";
    const band = profile.skillBand || "starter";
    const key = `sj_lb:${exam}:${band}:${weekNumberKey()}`;

    const emptyBoard = {
        band,
        examSlug: exam,
        bandLabel: bandLabel(band),
        rows: [],
        myRank: null,
        myMcqScore: 0,
        totalInBand: 0,
    };

    if (!isRedisReady()) return emptyBoard;

    try {
        const ids = await redis.zrevrange(key, 0, limit - 1, "WITHSCORES");
        const userIds = [];
        for (let i = 0; i < ids.length; i += 2) userIds.push(ids[i]);

        const users = userIds.length
            ? await User.find({ _id: { $in: userIds } })
                .select("name photoUrl userId")
                .lean()
            : [];
        const userMap = new Map(users.map((u) => [String(u._id), u]));

        const rows = [];
        for (let i = 0; i < ids.length; i += 2) {
            const uid = ids[i];
            const score = Number(ids[i + 1]) || 0;
            const u = userMap.get(String(uid));
            rows.push({
                rank: rows.length + 1,
                userId: u?.userId || "—",
                name: profile.competitionPrefs?.stealthMode && String(uid) !== String(userId)
                    ? `Student ${rows.length + 1}`
                    : (u?.name || "Student"),
                photoUrl: u?.photoUrl || "",
                mcqScore: score,
                isMe: String(uid) === String(userId),
            });
        }

        const myRankIdx = await redis.zrevrank(key, String(userId));
        const myScore = await redis.zscore(key, String(userId));

        return {
            band,
            examSlug: exam,
            bandLabel: bandLabel(band),
            rows,
            myRank: myRankIdx != null ? myRankIdx + 1 : null,
            myMcqScore: Number(myScore) || 0,
            totalInBand: await redis.zcard(key),
        };
    } catch (e) {
        console.warn("[StudyJourney] league board failed:", e?.message);
        return emptyBoard;
    }
}

export async function getMonthlyHeatmap(userId) {
    const since = new Date(Date.now() - 90 * 86400000);
    const logs = await StudyDailyLog.find({ userId, createdAt: { $gte: since } })
        .select("dateKey mcqDone dailyGoal goalMet")
        .sort({ dateKey: 1 })
        .lean();

    return logs.map((l) => ({
        date: l.dateKey,
        mcq: l.mcqDone || 0,
        goal: l.dailyGoal || 0,
        status: l.goalMet ? "complete" : (l.mcqDone > 0 ? "partial" : "miss"),
    }));
}

const ONLINE_WINDOW_MS = 5 * 60 * 1000;

function friendPresence(lastActive) {
    if (!lastActive) {
        return { isOnline: false, lastSeenAgo: "Offline · unknown" };
    }
    const ts = new Date(lastActive).getTime();
    if (!Number.isFinite(ts)) {
        return { isOnline: false, lastSeenAgo: "Offline · unknown" };
    }
    const diffSec = Math.floor((Date.now() - ts) / 1000);
    const isOnline = diffSec * 1000 < ONLINE_WINDOW_MS;
    if (isOnline) {
        return { isOnline: true, lastSeenAgo: "Online now" };
    }
    if (diffSec < 3600) {
        return { isOnline: false, lastSeenAgo: `Offline · ${Math.floor(diffSec / 60)}m ago` };
    }
    if (diffSec < 86400) {
        return { isOnline: false, lastSeenAgo: `Offline · ${Math.floor(diffSec / 3600)}h ago` };
    }
    if (diffSec < 604800) {
        return { isOnline: false, lastSeenAgo: `Offline · ${Math.floor(diffSec / 86400)}d ago` };
    }
    return {
        isOnline: false,
        lastSeenAgo: `Offline · ${new Date(lastActive).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}`,
    };
}

export async function getFriendsActivity(userId) {
    const user = await getUserBasics(userId);
    const following = user?.following || [];
    if (!following.length) return [];

    const dateKey = todayIST();
    const friendLogs = await StudyDailyLog.find({
        userId: { $in: following },
        dateKey,
    })
        .select("userId mcqDone goalMet studyMinutes mcqCorrect mcqWrong")
        .lean();

    const friends = await User.find({ _id: { $in: following } })
        .select("name photoUrl userId lastActive targetExams feedStreak")
        .lean();
    const friendMap = new Map(friends.map((f) => [String(f._id), f]));
    const logMap = new Map(friendLogs.map((l) => [String(l.userId), l]));
    const myExam = examSlugFromTargetExams(user?.targetExams);

    return following.map((fid) => {
        const f = friendMap.get(String(fid));
        const log = logMap.get(String(fid));
        const friendExam = examSlugFromTargetExams(f?.targetExams);
        const presence = friendPresence(f?.lastActive);
        const mcqCorrect = Number(log?.mcqCorrect || 0);
        const mcqWrong = Number(log?.mcqWrong || 0);
        const attempted = mcqCorrect + mcqWrong;
        const accuracyPct = attempted > 0 ? Math.round((mcqCorrect / attempted) * 100) : null;
        const sameExamCohort =
            myExam === friendExam ||
            myExam === "general" ||
            friendExam === "general";
        return {
            _id: fid,
            name: f?.name || "Friend",
            photoUrl: f?.photoUrl || "",
            userId: f?.userId || "",
            mcqToday: log?.mcqDone || 0,
            studyMinutes: Math.round(Number(log?.studyMinutes || 0)),
            mcqCorrect,
            mcqWrong,
            accuracyPct,
            streak: Number(f?.feedStreak || 0),
            goalMet: !!log?.goalMet,
            lastActive: f?.lastActive || null,
            isOnline: presence.isOnline,
            lastSeenAgo: presence.lastSeenAgo,
            sameExamCohort,
        };
    }).sort((a, b) => {
        if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
        if (b.mcqToday !== a.mcqToday) return b.mcqToday - a.mcqToday;
        return b.studyMinutes - a.studyMinutes;
    });
}

/**
 * Smart study-circle suggestions: active aspirants preparing for the same exam
 * who the student does not follow yet.
 */
export async function getStudyCircleSuggestions(userId, limit = 5) {
    const safeLimit = Math.max(1, Math.min(12, Number(limit) || 5));
    const user = await User.findById(userId)
        .select("following blockedUsers targetExams")
        .lean();
    if (!user) return [];

    const excludeIds = new Set([
        String(userId),
        ...(user.following || []).map(String),
        ...(user.blockedUsers || []).map(String),
    ]);

    const myExamSlug = examSlugFromTargetExams(user.targetExams);
    const primaryExamLabel = Array.isArray(user.targetExams) && user.targetExams[0]
        ? String(user.targetExams[0]).trim()
        : "";
    const since = new Date(Date.now() - 30 * 86400000);

    const baseFilter = {
        _id: { $nin: Array.from(excludeIds) },
        isBanned: { $ne: true },
        lastActive: { $gte: since },
    };

    // Prefer same target-exam peers first, then fall back to active general learners.
    let candidates = [];
    if (primaryExamLabel && myExamSlug !== "general") {
        const safeRegex = primaryExamLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        candidates = await User.find({
            ...baseFilter,
            targetExams: { $regex: safeRegex, $options: "i" },
        })
            .select("name photoUrl userId lastActive targetExams feedStreak")
            .sort({ lastActive: -1 })
            .limit(safeLimit * 3)
            .lean();
    }

    if (candidates.length < safeLimit) {
        const seen = new Set(candidates.map((c) => String(c._id)));
        const fallbackExclude = Array.from(new Set([...excludeIds, ...seen]));
        const more = await User.find({
            _id: { $nin: fallbackExclude },
            isBanned: { $ne: true },
            lastActive: { $gte: since },
        })
            .select("name photoUrl userId lastActive targetExams feedStreak")
            .sort({ feedStreak: -1, lastActive: -1 })
            .limit(safeLimit * 2)
            .lean();
        candidates = candidates.concat(more);
    }

    if (!candidates.length) return [];

    const dateKey = todayIST();
    const logs = await StudyDailyLog.find({
        userId: { $in: candidates.map((c) => c._id) },
        dateKey,
    })
        .select("userId mcqDone studyMinutes goalMet")
        .lean();
    const logMap = new Map(logs.map((l) => [String(l.userId), l]));

    return candidates
        .map((c) => {
            const log = logMap.get(String(c._id));
            const examSlug = examSlugFromTargetExams(c.targetExams);
            const presence = friendPresence(c.lastActive);
            const sameExam = myExamSlug !== "general" && examSlug === myExamSlug;
            return {
                _id: c._id,
                name: c.name || "Aspirant",
                photoUrl: c.photoUrl || "",
                userId: c.userId || "",
                targetExam: Array.isArray(c.targetExams) && c.targetExams[0] ? String(c.targetExams[0]) : "General",
                streak: Number(c.feedStreak || 0),
                mcqToday: Number(log?.mcqDone || 0),
                studyMinutes: Math.round(Number(log?.studyMinutes || 0)),
                goalMet: !!log?.goalMet,
                isOnline: presence.isOnline,
                sameExam,
            };
        })
        .sort((a, b) => {
            if (a.sameExam !== b.sameExam) return a.sameExam ? -1 : 1;
            if (b.mcqToday !== a.mcqToday) return b.mcqToday - a.mcqToday;
            if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
            return b.streak - a.streak;
        })
        .slice(0, safeLimit);
}

export async function getLiveCohortCount(examSlug) {
    if (!isRedisReady()) return 0;
    try {
        const slug = examSlug || "general";
        const countKey = `sj_live_count:${slug}:${todayIST()}`;
        const cached = await redis.get(countKey);
        if (cached != null) return Number(cached) || 0;
        const setKey = `sj_live:${slug}:${todayIST()}`;
        return Number(await redis.scard(setKey)) || 0;
    } catch {
        return 0;
    }
}

export async function pingLiveCohort(userId, examSlug) {
    if (!isRedisReady()) return;
    try {
        const slug = examSlug || "general";
        const key = `sj_live:${slug}:${todayIST()}`;
        await redis.sadd(key, String(userId));
        await redis.expire(key, 86400);
        await redis.set(`sj_live_count:${slug}:${todayIST()}`, await redis.scard(key), "EX", 86400);
    } catch { /* ignore */ }
}

/** Same exam + skill band — topics today + peer photos for mutual support */
export async function getStudyCohort(userId) {
    const { profile, user } = await ensureStudyProfile(userId);
    const examSlug = profile?.primaryExamSlug || examSlugFromTargetExams(user?.targetExams) || "general";
    const band = profile?.skillBand || "starter";
    const dateKey = todayIST();
    const examLabel = (user?.targetExams || []).find(Boolean)
        || examSlug.replace(/_/g, " ").toUpperCase();

    const timetable = await getTimetable(userId).catch(() => null);
    const todayTopics = (timetable?.today?.subjects || [])
        .map((s) => s?.name)
        .filter(Boolean)
        .slice(0, 6);

    const peerLogs = await StudyDailyLog.find({
        dateKey,
        examSlug,
        skillBand: band,
        userId: { $ne: userId },
        mcqDone: { $gt: 0 },
    })
        .select("userId mcqDone goalMet")
        .sort({ mcqDone: -1 })
        .limit(12)
        .lean();

    const peerIds = peerLogs.map((l) => l.userId);
    const peerUsers = peerIds.length
        ? await User.find({ _id: { $in: peerIds } })
            .select("name photoUrl userId")
            .lean()
        : [];
    const userMap = new Map(peerUsers.map((u) => [String(u._id), u]));

    const peersToday = peerLogs.map((log) => {
        const u = userMap.get(String(log.userId));
        return {
            _id: log.userId,
            name: u?.name || "Student",
            photoUrl: u?.photoUrl || "",
            userId: u?.userId || "",
            mcqToday: log.mcqDone || 0,
            goalMet: !!log.goalMet,
        };
    });

    const cohortActiveToday = await StudyDailyLog.countDocuments({
        dateKey,
        examSlug,
        skillBand: band,
        mcqDone: { $gt: 0 },
    });

    return {
        groupTag: `${examLabel} · ${bandLabel(band)}`,
        examSlug,
        examLabel,
        skillBand: band,
        bandLabel: bandLabel(band),
        todayTopics,
        peersToday,
        cohortActiveToday,
        liveInCohort: await getLiveCohortCount(examSlug),
        reminderTimes: profile?.reminderTimes || [],
        supportHint: peersToday.length
            ? "Same target exam & level — cheer each other or start a duel!"
            : "Be first in your group today — friends who follow you will see your progress.",
    };
}

function buildStudyJourneyTransparency({ log, profile, user, config, league, timetable, liveCount }) {
    const mode = profile?.dailyGoalMode || "target";
    const goalMap = config.dailyGoals || {};
    const modeGoal =
        mode === "min" ? goalMap.minMcq :
        mode === "topper" ? goalMap.topperMcq :
        goalMap.targetMcq;
    const dailyGoal = log?.dailyGoal > 0 ? log.dailyGoal : (modeGoal || 50);

    let goalSource = `App default target (${modeGoal || 50} MCQ/day, ${mode} mode)`;
    if (timetable?.suggestedDailyMcq > 0 && timetable?.completed) {
        goalSource = `Weekly timetable suggests ~${timetable.suggestedDailyMcq} MCQ/day (today's stored goal: ${dailyGoal})`;
    }

    const mcqDone = log?.mcqDone || 0;
    const remaining = Math.max(0, dailyGoal - mcqDone);
    let statusNote;
    if (mcqDone === 0) {
        statusNote = "Ready to climb! Give one mock or practice — your MCQ count updates here.";
    } else if (remaining > 0) {
        statusNote = `${mcqDone} MCQ done · ${remaining} more to reach today's ${dailyGoal} target.`;
    } else {
        statusNote = `Target complete (${mcqDone}/${dailyGoal} MCQ). Open Rewards to claim bonuses.`;
    }

    const examLabel = (user?.targetExams || []).find(Boolean) || profile?.primaryExamSlug || "general";

    return {
        statusNote,
        goalSource,
        goalMode: mode,
        dailyGoal,
        examLabel,
        skillBand: profile?.skillBand || "starter",
        leagueBandLabel: league?.bandLabel || bandLabel(profile?.skillBand || "starter"),
        mcqBreakdown: {
            total: mcqDone,
            correct: log?.mcqCorrect || 0,
            wrong: log?.mcqWrong || 0,
            studyMinutes: log?.studyMinutes || 0,
        },
        autoCountSources: [
            "Mock test submit",
            "Exam / practice submit",
            "Question bank practice",
            "Feed MCQ cards",
            "Manual +5 log (backup only)",
        ],
        notCounted: [
            "Opening the app alone",
            "Watching videos without MCQ",
            "Browsing feed without answering",
        ],
        onlineMeaning: "Online = last active within 5 minutes. Offline shows how long ago they used the app.",
        liveCohortNote: liveCount > 0
            ? `${liveCount} students opened Study Journey today for target exam: ${examLabel}.`
            : "Live count shows students preparing for your target exam who opened Study Journey today.",
        fairPlayNote: "League ranks students with the same target exam and skill band. Duels compare today's total MCQ in 24 hours.",
        dataRetentionDays: config.dataRetentionDays || 90,
        lastSyncedAt: log?.updatedAt || log?.createdAt || null,
        dateKey: log?.dateKey || todayIST(),
    };
}

export async function getDashboard(userId) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled) {
        return { enabled: false, message: config.maintenanceMessage || "Study Journey is temporarily unavailable." };
    }

    const { profile, user } = await ensureStudyProfile(userId);
    await refreshSkillBand(userId);
    const freshProfile = await StudyJourneyProfile.findOne({ userId }).lean();
    const log = await getOrCreateDailyLog(userId, freshProfile, config);
    const heatmap = await getMonthlyHeatmap(userId);
    const friends = config.features.friendBeatAlerts ? await getFriendsActivity(userId) : [];
    const league = await getLeagueBoard(userId, 10);
    const liveCount = config.features.liveCohortCount
        ? await getLiveCohortCount(freshProfile.primaryExamSlug)
        : 0;

    await pingLiveCohort(userId, freshProfile.primaryExamSlug);

    const sharePreview = config.features?.progressShare
        ? await getTodaySharePreview(userId).catch(() => null)
        : null;

    const [ghostRival, hourlySprint, squad, timetable, engagementPromos, cohort, friendSuggestions] = await Promise.all([
        config.features?.ghostRival ? getGhostRival(userId).catch(() => null) : null,
        config.features?.hourlySprint ? getHourlySprint(userId, 5).catch(() => null) : null,
        config.features?.squadBattles ? getMySquad(userId).catch(() => null) : null,
        config.features?.timetableWizard ? getTimetable(userId).catch(() => null) : null,
        config.features?.engagementPromos !== false
            ? getActiveEngagementPromos(2).catch(() => [])
            : [],
        getStudyCohort(userId).catch(() => null),
        getStudyCircleSuggestions(userId, 5).catch(() => []),
    ]);

    const progress = log.dailyGoal > 0 ? Math.min(1, (log.mcqDone || 0) / log.dailyGoal) : 0;
    const transparency = buildStudyJourneyTransparency({
        log,
        profile: freshProfile,
        user,
        config,
        league,
        timetable,
        liveCount,
    });

    let focusGuard = null;
    if (freshProfile?.focusGuard?.enabled) {
        const usageLog = await AppUsageDailyLog.findOne({ userId, dateKey: log.dateKey })
            .select("totalDistractionSeconds wasteScore")
            .lean();
        focusGuard = {
            enabled: true,
            todayMinutes: Math.round((usageLog?.totalDistractionSeconds || 0) / 60),
            wasteScore: usageLog?.wasteScore || 0,
        };
    }

    return {
        enabled: true,
        config: {
            features: config.features,
            ads: config.ads,
            dailyGoals: config.dailyGoals,
            lootBox: config.lootBox,
            spinWheel: config.spinWheel,
            examBoost: config.examBoost,
        },
        profile: freshProfile,
        user: {
            name: user?.name,
            targetExams: user?.targetExams || [],
            feedStreak: user?.feedStreak || 0,
        },
        today: {
            ...log,
            progress,
            remaining: Math.max(0, (log.dailyGoal || 0) - (log.mcqDone || 0)),
        },
        marks: {
            lost: log.marksLostEquiv || 0,
            recovered: log.marksRecoveredEquiv || 0,
            net: (log.marksRecoveredEquiv || 0) - (log.marksLostEquiv || 0),
        },
        heatmap,
        friends,
        friendSuggestions,
        league,
        liveCount,
        dataRetentionDays: config.dataRetentionDays || 90,
        share: sharePreview,
        ghostRival,
        hourlySprint,
        squad,
        timetable,
        transparency,
        engagementPromos,
        cohort,
        focusGuard,
    };
}

export async function updatePrefs(userId, prefs = {}) {
    const allowed = {};
    if (prefs.dailyGoalMode && ["min", "target", "topper"].includes(prefs.dailyGoalMode)) {
        allowed.dailyGoalMode = prefs.dailyGoalMode;
    }
    if (prefs.competitionPrefs && typeof prefs.competitionPrefs === "object") {
        allowed.competitionPrefs = prefs.competitionPrefs;
    }
    if (Array.isArray(prefs.reminderTimes)) {
        allowed.reminderTimes = prefs.reminderTimes.slice(0, 8).map(String);
    }
    await StudyJourneyProfile.updateOne({ userId }, { $set: allowed }, { upsert: true });
    await logStudyJourneyEvent(userId, "prefs_updated", { payload: allowed });
    return StudyJourneyProfile.findOne({ userId }).lean();
}
