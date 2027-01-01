/**
 * ======================================================================================
 * Gzipped R2 Practice Archive + Daily/Weekly Target Upgrade Engine
 * ======================================================================================
 * Keeps MongoDB near-empty:
 *   • Full 10-question practice payloads (questions, options, selected/correct answers,
 *     explanations, timings) are gzipped (level 6) and uploaded to Cloudflare R2:
 *       practice-logs/{userId}/{YYYY-MM}/{sessionId}.json.gz
 *   • MongoDB stores ONLY a tiny ~400-byte pointer doc (PracticeArchivePointer) with
 *     an explicit 365-day `expiresAt` TTL index.
 *   • Daily cron purges expired `.json.gz` objects from R2 + pointers so server and
 *     bucket storage stay clean after 1 year.
 *   • Summary GETs use L1 process RAM (30s) + L2 Redis (60s) for ~1–3ms responses.
 */

import { randomBytes } from "crypto";
import { gzip, gunzip } from "zlib";
import { promisify } from "util";

import PracticeArchivePointer, {
    PRACTICE_RETENTION_DAYS,
    PRACTICE_RETENTION_MS,
} from "../../models/PracticeArchivePointer.js";
import StudyDailyLog from "../../models/StudyDailyLog.js";
import StudyJourneyProfile from "../../models/StudyJourneyProfile.js";
import { uploadPreGzippedToR2, deleteFromR2, isR2Url } from "../../config/storage.js";
import { listR2ObjectsWithPrefix } from "../r2Storage.js";
import redis, { isRedisReady } from "../../config/redis.js";
import { getStudyJourneyConfig } from "./studyJourneyConfigService.js";
import { ensureStudyProfile, recordMcqActivity } from "./studyJourneyService.js";
import {
    examSlugFromTargetExams,
    todayIST,
    weekNumberKey,
} from "./studyJourneyUtils.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export const PRACTICE_R2_PREFIX = "practice-logs/";
const SUMMARY_TTL_SEC = 60;
const L1_TTL_MS = 30_000;
const MAX_L1_USERS = 200;

/** Lightweight L1 RAM cache for instant repeat summary reads */
const _l1SummaryCache = new Map();

function summaryRedisKey(userId) {
    return `practice_summary_v1:${userId}`;
}

function l1Get(userId) {
    const entry = _l1SummaryCache.get(String(userId));
    if (!entry) return null;
    if (entry.exp <= Date.now()) {
        _l1SummaryCache.delete(String(userId));
        return null;
    }
    return entry.val;
}

function l1Set(userId, val) {
    if (_l1SummaryCache.size >= MAX_L1_USERS) {
        const oldest = _l1SummaryCache.keys().next().value;
        if (oldest != null) _l1SummaryCache.delete(oldest);
    }
    _l1SummaryCache.set(String(userId), { val, exp: Date.now() + L1_TTL_MS });
}

export async function invalidatePracticeSummaryCache(userId) {
    const uid = String(userId);
    _l1SummaryCache.delete(uid);
    if (isRedisReady()) {
        await redis.del(summaryRedisKey(uid)).catch(() => {});
    }
}

function sanitizeAnswerItem(raw, idx) {
    if (!raw || typeof raw !== "object") return null;
    const question = String(raw.question || raw.q || "").trim().slice(0, 600);
    if (!question) return null;
    const options = Array.isArray(raw.options)
        ? raw.options.slice(0, 6).map((o) => String(o ?? "").slice(0, 220))
        : [];
    const selected = raw.selected != null ? String(raw.selected).slice(0, 220) : "";
    const correctAnswer = raw.correctAnswer != null
        ? String(raw.correctAnswer).slice(0, 220)
        : raw.correct != null
            ? String(raw.correct).slice(0, 220)
            : "";
    const skipped = !selected;
    const isCorrect = !skipped && Boolean(
        raw.isCorrect === true ||
        (correctAnswer && selected.trim().toLowerCase() === correctAnswer.trim().toLowerCase())
    );
    return {
        no: idx + 1,
        question,
        options,
        selected,
        correctAnswer,
        isCorrect,
        skipped,
        explanation: String(raw.explanation || "").trim().slice(0, 600),
        subject: String(raw.subject || "").trim().slice(0, 60),
        timeSec: Math.max(0, Math.min(600, Math.round(Number(raw.timeSec || 0)))),
    };
}

/** Pure helper: compute compact session metrics & archive key. */
export function buildPracticeR2Key(userId, dateKey, sessionId) {
    const ym = String(dateKey || todayIST()).slice(0, 7);
    return `${PRACTICE_R2_PREFIX}${String(userId)}/${ym}/${sessionId}.json.gz`;
}

/** Compute weekly IST date keys (last 7 days including today). */
export function recentIstDateKeys(days = 7) {
    const out = [];
    const nowIstMs = Date.now() + 5.5 * 3600000;
    for (let i = 0; i < days; i += 1) {
        out.push(new Date(nowIstMs - i * 86400000).toISOString().slice(0, 10));
    }
    return out;
}

/** Pure helper: determine whether daily / weekly targets should upgrade. */
export function computeTargetUpgrades({
    currentDailyGoal,
    dailyMcqAfter,
    accuracyPct,
    dateKey,
    lastDailyUpgradeKey,
    weeklyMcqTotal,
    currentWeeklyTarget,
    currentWeeklyLevel,
    weekKey,
    lastWeeklyUpgradeKey,
}) {
    const baseDaily = Math.max(10, Number(currentDailyGoal || 50));
    const dailyGoalMet = Number(dailyMcqAfter || 0) >= baseDaily;
    const canDailyUpgrade = dailyGoalMet && Number(accuracyPct || 0) >= 70 && lastDailyUpgradeKey !== dateKey;
    const nextDailyGoal = canDailyUpgrade ? Math.min(300, baseDaily + 10) : baseDaily;

    const baseWeekly = Math.max(30, Number(currentWeeklyTarget || 150));
    const baseWeekLvl = Math.max(1, Number(currentWeeklyLevel || 1));
    const canWeeklyUpgrade = Number(weeklyMcqTotal || 0) >= baseWeekly && lastWeeklyUpgradeKey !== weekKey;
    const nextWeeklyTarget = canWeeklyUpgrade ? Math.min(2000, baseWeekly + 50) : baseWeekly;
    const nextWeeklyLevel = canWeeklyUpgrade ? baseWeekLvl + 1 : baseWeekLvl;

    return {
        dailyGoalMet,
        targetUpgraded: canDailyUpgrade,
        nextDailyGoal,
        weeklyUpgraded: canWeeklyUpgrade,
        nextWeeklyTarget,
        nextWeeklyLevel,
    };
}

/**
 * Save a 10-question (or up to 25-Q) practice session:
 *   1. Gzip full Q&A JSON → Cloudflare R2 (.json.gz)
 *   2. Update StudyDailyLog + Daily/Weekly target upgrades
 *   3. Write ONLY compact pointer doc (~400B) in MongoDB with 1-year TTL
 *   4. Invalidate L1/L2 summary cache
 */
export async function savePracticeSessionArchive(userId, body = {}) {
    const rawAnswers = Array.isArray(body.answers) ? body.answers.slice(0, 25) : [];
    const answers = rawAnswers.map(sanitizeAnswerItem).filter(Boolean);
    if (!answers.length) {
        const err = new Error("No valid answers provided.");
        err.statusCode = 400;
        throw err;
    }

    const total = answers.length;
    let correct = 0;
    let wrong = 0;
    let skipped = 0;
    let sumTimeSec = 0;
    for (const a of answers) {
        if (a.skipped) skipped += 1;
        else if (a.isCorrect) correct += 1;
        else wrong += 1;
        sumTimeSec += a.timeSec;
    }
    const attempted = correct + wrong;
    const accuracyPct = attempted > 0 ? Math.round((correct / attempted) * 100) : 0;
    const timeSec = Math.max(sumTimeSec, Math.round(Number(body.timeSec || 0)));
    const minutes = Math.max(1, Math.min(180, Math.round(timeSec / 60) || 1));

    const dateKey = todayIST();
    const weekKey = weekNumberKey();
    const sessionId = `p10_${Date.now()}_${randomBytes(4).toString("hex")}`;
    const r2Key = buildPracticeR2Key(userId, dateKey, sessionId);

    const { profile, user } = await ensureStudyProfile(userId);
    const config = await getStudyJourneyConfig();
    const examLabel = String(body.examLabel || user?.targetExams?.[0] || "General").trim().slice(0, 80);
    const examSlug = examSlugFromTargetExams([examLabel]);

    const mode = body.mode === "exam" ? "exam" : "practice";
    const timerSecPerQ = Math.max(0, Math.min(300, Math.round(Number(body.timerSecPerQ || 0))));
    const positiveMark = Math.max(0.5, Math.min(10, Number(body.positiveMark ?? 1) || 1));
    const negativeMark = Math.max(0, Math.min(5, Number(body.negativeMark ?? 0) || 0));
    const rawScore = correct * positiveMark - wrong * negativeMark;
    const finalScore = Math.round(rawScore * 100) / 100;
    const maxScore = Math.round(total * positiveMark * 100) / 100;

    // 1. Gzip full Q&A archive straight to Cloudflare R2 (Mongo stays empty of Q&A!)
    const archivePayload = {
        v: 2,
        sessionId,
        userId: String(userId),
        dateKey,
        weekKey,
        examLabel,
        examSlug,
        mode,
        timerSecPerQ,
        positiveMark,
        negativeMark,
        savedAt: new Date().toISOString(),
        retentionDays: PRACTICE_RETENTION_DAYS,
        summary: { total, correct, wrong, skipped, accuracyPct, timeSec, finalScore, maxScore },
        answers,
    };
    const rawBuffer = Buffer.from(JSON.stringify(archivePayload), "utf8");
    const gzipBuffer = await gzipAsync(rawBuffer, { level: 6 });

    const r2Url = await uploadPreGzippedToR2(r2Key, gzipBuffer, "application/json");

    // 2. Update daily MCQ log (reuses existing Study Journey counters)
    const dailyRes = await recordMcqActivity(userId, { correct, wrong, minutes });
    const dailyMcqAfter = Number(dailyRes?.log?.mcqDone ?? (correct + wrong));
    const configuredDailyGoal = Number(
        profile?.dailyTargetOverride > 0
            ? profile.dailyTargetOverride
            : (dailyRes?.log?.dailyGoal || config.dailyGoals?.targetMcq || 50)
    );

    // 3. Compute rolling 7-day weekly total
    const weekDateKeys = recentIstDateKeys(7);
    const weekLogs = await StudyDailyLog.find({
        userId,
        dateKey: { $in: weekDateKeys },
    }).select("mcqDone").lean();
    const weeklyMcqTotal = weekLogs.reduce((acc, l) => acc + Number(l.mcqDone || 0), 0);

    // 4. Daily + Weekly auto-upgrades
    const upgrades = computeTargetUpgrades({
        currentDailyGoal: configuredDailyGoal,
        dailyMcqAfter,
        accuracyPct,
        dateKey,
        lastDailyUpgradeKey: profile?.lastDailyUpgradeKey || "",
        weeklyMcqTotal,
        currentWeeklyTarget: profile?.weeklyTargetMcq || 150,
        currentWeeklyLevel: profile?.weeklyLevel || 1,
        weekKey,
        lastWeeklyUpgradeKey: profile?.lastWeeklyUpgradeKey || "",
    });

    if (upgrades.targetUpgraded || upgrades.weeklyUpgraded) {
        const profPatch = {};
        if (upgrades.targetUpgraded) {
            profPatch.dailyTargetOverride = upgrades.nextDailyGoal;
            profPatch.lastDailyUpgradeKey = dateKey;
        }
        if (upgrades.weeklyUpgraded) {
            profPatch.weeklyTargetMcq = upgrades.nextWeeklyTarget;
            profPatch.weeklyLevel = upgrades.nextWeeklyLevel;
            profPatch.lastWeeklyUpgradeKey = weekKey;
        }
        await StudyJourneyProfile.updateOne({ userId }, { $set: profPatch }, { upsert: true });
        if (upgrades.targetUpgraded) {
            await StudyDailyLog.updateOne(
                { userId, dateKey },
                { $set: { dailyGoal: upgrades.nextDailyGoal } }
            );
        }
    }

    // 5. Write ONLY the tiny pointer document in MongoDB (1-year TTL)
    const expiresAt = new Date(Date.now() + PRACTICE_RETENTION_MS);
    const pointer = await PracticeArchivePointer.create({
        userId,
        sessionId,
        dateKey,
        weekKey,
        examSlug,
        examLabel,
        r2Key,
        r2Url,
        rawBytes: rawBuffer.length,
        gzipBytes: gzipBuffer.length,
        mode,
        timerSecPerQ,
        positiveMark,
        negativeMark,
        finalScore,
        maxScore,
        total,
        correct,
        wrong,
        skipped,
        accuracyPct,
        timeSec,
        dailyMcqAfter,
        dailyGoalAfter: upgrades.nextDailyGoal,
        dailyGoalMet: upgrades.dailyGoalMet,
        targetUpgraded: upgrades.targetUpgraded,
        weeklyMcqTotal,
        weeklyTarget: upgrades.nextWeeklyTarget,
        weeklyLevel: upgrades.nextWeeklyLevel,
        weeklyUpgraded: upgrades.weeklyUpgraded,
        expiresAt,
    });

    await invalidatePracticeSummaryCache(userId);

    const savedPct = rawBuffer.length > 0
        ? Math.max(0, Math.round((1 - gzipBuffer.length / rawBuffer.length) * 100))
        : 0;

    return {
        sessionId: pointer.sessionId,
        dateKey,
        weekKey,
        examLabel,
        r2Key,
        storage: {
            rawBytes: rawBuffer.length,
            gzipBytes: gzipBuffer.length,
            savedPct,
            retentionDays: PRACTICE_RETENTION_DAYS,
            expiresAt: expiresAt.toISOString(),
        },
        score: { total, correct, wrong, skipped, accuracyPct, timeSec, finalScore, maxScore, positiveMark, negativeMark },
        daily: {
            mcqDone: dailyMcqAfter,
            goal: upgrades.nextDailyGoal,
            goalMet: upgrades.dailyGoalMet,
            targetUpgraded: upgrades.targetUpgraded,
            upgradeDelta: upgrades.targetUpgraded ? 10 : 0,
        },
        weekly: {
            mcqTotal: weeklyMcqTotal,
            target: upgrades.nextWeeklyTarget,
            level: upgrades.nextWeeklyLevel,
            weeklyUpgraded: upgrades.weeklyUpgraded,
            upgradeDelta: upgrades.weeklyUpgraded ? 50 : 0,
        },
    };
}

/**
 * Fast L1/L2 cached practice summary (daily + weekly + recent R2 pointer links).
 */
export async function getPracticeSummary(userId) {
    const uid = String(userId);
    const l1 = l1Get(uid);
    if (l1) return l1;

    if (isRedisReady()) {
        try {
            const raw = await redis.get(summaryRedisKey(uid));
            if (raw) {
                const parsed = JSON.parse(raw);
                l1Set(uid, parsed);
                return parsed;
            }
        } catch { /* fall through */ }
    }

    const dateKey = todayIST();
    const weekKey = weekNumberKey();
    const weekDateKeys = recentIstDateKeys(7);

    const [profile, todayLog, weekLogs, recent] = await Promise.all([
        StudyJourneyProfile.findOne({ userId })
            .select("dailyTargetOverride weeklyTargetMcq weeklyLevel lastDailyUpgradeKey lastWeeklyUpgradeKey")
            .lean(),
        StudyDailyLog.findOne({ userId, dateKey })
            .select("mcqDone mcqCorrect mcqWrong dailyGoal goalMet")
            .lean(),
        StudyDailyLog.find({ userId, dateKey: { $in: weekDateKeys } })
            .select("dateKey mcqDone goalMet")
            .lean(),
        PracticeArchivePointer.find({ userId })
            .sort({ createdAt: -1 })
            .limit(10)
            .select("sessionId dateKey examLabel mode timerSecPerQ positiveMark negativeMark finalScore maxScore total correct wrong accuracyPct rawBytes gzipBytes targetUpgraded weeklyUpgraded createdAt expiresAt")
            .lean(),
    ]);

    const weeklyMcqTotal = weekLogs.reduce((acc, l) => acc + Number(l.mcqDone || 0), 0);
    const dailyGoal = Number(profile?.dailyTargetOverride > 0 ? profile.dailyTargetOverride : (todayLog?.dailyGoal || 50));

    const summary = {
        retentionDays: PRACTICE_RETENTION_DAYS,
        today: {
            dateKey,
            mcqDone: Number(todayLog?.mcqDone || 0),
            goal: dailyGoal,
            goalMet: Boolean(todayLog?.goalMet),
            upgradedToday: profile?.lastDailyUpgradeKey === dateKey,
        },
        weekly: {
            weekKey,
            mcqTotal: weeklyMcqTotal,
            target: Number(profile?.weeklyTargetMcq || 150),
            level: Number(profile?.weeklyLevel || 1),
            upgradedThisWeek: profile?.lastWeeklyUpgradeKey === weekKey,
        },
        recentSessions: recent.map((r) => ({
            sessionId: r.sessionId,
            dateKey: r.dateKey,
            examLabel: r.examLabel,
            mode: r.mode || "practice",
            timerSecPerQ: Number(r.timerSecPerQ || 0),
            positiveMark: Number(r.positiveMark ?? 1),
            negativeMark: Number(r.negativeMark ?? 0),
            finalScore: Number(r.finalScore ?? r.correct ?? 0),
            maxScore: Number(r.maxScore ?? r.total ?? 10),
            total: r.total,
            correct: r.correct,
            wrong: r.wrong,
            accuracyPct: r.accuracyPct,
            rawBytes: r.rawBytes,
            gzipBytes: r.gzipBytes,
            targetUpgraded: Boolean(r.targetUpgraded),
            weeklyUpgraded: Boolean(r.weeklyUpgraded),
            createdAt: r.createdAt,
            expiresAt: r.expiresAt,
        })),
    };

    l1Set(uid, summary);
    if (isRedisReady()) {
        redis.set(summaryRedisKey(uid), JSON.stringify(summary), "EX", SUMMARY_TTL_SEC).catch(() => {});
    }
    return summary;
}

/**
 * Ownership-checked read & gunzip of a saved practice session directly from R2.
 */
export async function getPracticeSessionDetail(userId, sessionId) {
    const pointer = await PracticeArchivePointer.findOne({ userId, sessionId: String(sessionId) })
        .select("sessionId r2Url r2Key rawBytes gzipBytes expiresAt")
        .lean();
    if (!pointer) {
        const err = new Error("Saved practice session not found or expired.");
        err.statusCode = 404;
        throw err;
    }

    const res = await fetch(pointer.r2Url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) {
        const err = new Error("Could not load archived session from storage.");
        err.statusCode = 502;
        throw err;
    }

    const buf = Buffer.from(await res.arrayBuffer());
    const isGz = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
    const jsonBuf = isGz ? await gunzipAsync(buf) : buf;
    const parsed = JSON.parse(jsonBuf.toString("utf8"));

    return {
        ...parsed,
        storage: {
            rawBytes: pointer.rawBytes,
            gzipBytes: pointer.gzipBytes,
            expiresAt: pointer.expiresAt,
        },
    };
}

/**
 * Strict 1-year retention purge:
 *   1. Deletes expired PracticeArchivePointer docs AND their `.json.gz` objects from R2.
 *   2. Sweeps any orphaned `practice-logs/` objects in R2 older than 365 days.
 */
export async function cleanupExpiredPracticeArchives() {
    const cutoffDate = new Date(Date.now() - PRACTICE_RETENTION_MS);
    const now = new Date();
    let pointersDeleted = 0;
    let r2Deleted = 0;

    try {
        const expired = await PracticeArchivePointer.find({
            $or: [{ expiresAt: { $lte: now } }, { createdAt: { $lt: cutoffDate } }],
        })
            .select("_id r2Url")
            .limit(250)
            .lean();

        for (const doc of expired) {
            if (doc.r2Url && isR2Url(doc.r2Url)) {
                const ok = await deleteFromR2(doc.r2Url);
                if (ok) r2Deleted += 1;
            }
            await PracticeArchivePointer.deleteOne({ _id: doc._id });
            pointersDeleted += 1;
        }
    } catch (err) {
        console.warn("[practiceArchiveCleanup] pointer sweep error:", err?.message || err);
    }

    // Sweep orphaned R2 files older than 365 days even if Mongo TTL already evicted the pointer
    try {
        const objects = await listR2ObjectsWithPrefix(PRACTICE_R2_PREFIX, 500, { context: "default" });
        const base = (process.env.R2_PUBLIC_URL || "").replace(/\/+$/, "");
        for (const obj of objects) {
            const ts = obj.lastModified ? new Date(obj.lastModified).getTime() : 0;
            if (!ts || ts > cutoffDate.getTime()) continue;
            const url = base && obj.key ? `${base}/${obj.key}` : "";
            if (url && isR2Url(url)) {
                const ok = await deleteFromR2(url);
                if (ok) r2Deleted += 1;
            }
        }
    } catch (err) {
        console.warn("[practiceArchiveCleanup] R2 sweep error:", err?.message || err);
    }

    if (pointersDeleted > 0 || r2Deleted > 0) {
        console.log(`[practiceArchiveCleanup] Purged ${pointersDeleted} pointer(s), ${r2Deleted} R2 .json.gz file(s) (>1 year old)`);
    }
    return { pointersDeleted, r2Deleted };
}
