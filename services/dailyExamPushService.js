/**
 * Daily personalized exam push — user-backed exams only, low-token copy, internet brief.
 * Internet/API calls run ONLY for exams with ≥1 active push-eligible user.
 */
import mongoose from "mongoose";
import User from "../models/userModel.js";
import DailyExamPushBatch from "../models/DailyExamPushBatch.js";
import PushEngagementEvent from "../models/PushEngagementEvent.js";
import { sendAIPCNotification } from "./retentionEngine.js";
import { canSendAutomatedPush, markAutomatedPushSent } from "./notificationCoordinator.js";
import { generateDailyPushBanner } from "./pushBannerImageService.js";
import {
    buildPushCopyFromTemplate,
    pickUserRotationWithBehavior,
} from "./dailyExamPushCopy.js";
import { fetchExamInternetBrief, isBriefPayloadLowQuality } from "./examInternetBriefService.js";
import { normalizeExamName, primaryTargetExam } from "../utils/examNameNormalize.js";
import { ALL_EXAMS } from "../data/indianExams.js";
import { todayIST } from "./studyJourney/studyJourneyUtils.js";
import { getRedisClient, REDIS_CONFIG } from "../config/redis.js";
import {
    getUserPushEngagement,
    onExamPushSent,
    onExamPushClick,
    shouldSkipExamPush,
} from "./pushUserEngagementService.js";

const log = (...a) => console.log("[DailyExamPush]", ...a);

const ACTIVE_DAYS = 14;
const MAX_USERS_PER_RUN = 5000;

export function pushEligibleUserFilter(since) {
    return {
        accountDeletedAt: null,
        lastActive: { $gte: since },
        $and: [
            {
                $or: [
                    { targetExams: { $exists: true, $ne: [] } },
                    { "profile.targetExam": { $exists: true, $nin: [null, ""] } },
                ],
            },
            {
                $or: [
                    { fcmToken: { $exists: true, $nin: [null, ""] } },
                    { fcmTokens: { $exists: true, $ne: {} } },
                ],
            },
        ],
    };
}

/**
 * Distinct exams that have ≥1 push-eligible user (normalized names).
 * Exams with zero users are NOT included — no internet brief call for those.
 */
export async function collectExamsWithPushUsers({ activeDays = ACTIVE_DAYS } = {}) {
    const since = new Date(Date.now() - activeDays * 86400000);
    const users = await User.find(pushEligibleUserFilter(since))
        .select("targetExams profile.targetExam")
        .lean();

    const counts = new Map();
    for (const user of users) {
        const exam = primaryTargetExam(user);
        if (!exam) continue;
        counts.set(exam, (counts.get(exam) || 0) + 1);
    }
    return counts;
}

async function getLastRotation(userId) {
    try {
        const r = getRedisClient("high_frequency");
        if (!r || r.status !== "ready") return { feat: -1, hook: -1 };
        const raw = await r.get(`${REDIS_CONFIG.KEY_PREFIX}dep_rot:${userId}`);
        if (!raw) return { feat: -1, hook: -1 };
        const [feat, hook] = raw.split(":").map((n) => Number(n));
        return { feat: Number.isFinite(feat) ? feat : -1, hook: Number.isFinite(hook) ? hook : -1 };
    } catch {
        return { feat: -1, hook: -1 };
    }
}

async function saveRotation(userId, featureIdx, hookIdx) {
    try {
        const r = getRedisClient("high_frequency");
        if (!r || r.status !== "ready") return;
        await r.setex(`${REDIS_CONFIG.KEY_PREFIX}dep_rot:${userId}`, 86400 * 14, `${featureIdx}:${hookIdx}`);
    } catch { /* ignore */ }
}

async function userSentToday(userId, dateKey) {
    try {
        const r = getRedisClient("high_frequency");
        if (!r || r.status !== "ready") return false;
        return (await r.get(`${REDIS_CONFIG.KEY_PREFIX}daily_exam_push:${dateKey}:${userId}`)) === "1";
    } catch {
        return false;
    }
}

async function markUserSentToday(userId, dateKey) {
    try {
        const r = getRedisClient("high_frequency");
        if (!r || r.status !== "ready") return;
        await r.setex(`${REDIS_CONFIG.KEY_PREFIX}daily_exam_push:${dateKey}:${userId}`, 86400, "1");
    } catch { /* ignore */ }
}

function yesterdayDateKey(dateKey) {
    const d = new Date(`${dateKey}T12:00:00+05:30`);
    d.setDate(d.getDate() - 1);
    return d.toISOString().slice(0, 10);
}

/** If yesterday's batch had low CTR, use a fresh visual style today. */
async function resolveImageStyleVariant(examName, dateKey) {
    try {
        const yKey = yesterdayDateKey(dateKey);
        const yBatch = await DailyExamPushBatch.findOne({ dateKey: yKey, examName })
            .select("sentCount clickCount")
            .lean();
        if (yBatch && yBatch.sentCount >= 3) {
            const ctr = (yBatch.clickCount || 0) / yBatch.sentCount;
            if (ctr < 0.08) {
                let h = 0;
                for (const c of `${examName}:${dateKey}`) h = (h * 31 + c.charCodeAt(0)) >>> 0;
                return (h % 3) + 1;
            }
        }
    } catch { /* ignore */ }
    let h = 0;
    for (const c of dateKey) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return h % 4;
}

export async function getOrCreateBatch(examName, dateKey) {
    let batch = await DailyExamPushBatch.findOne({ dateKey, examName }).lean();
    const batchStale =
        batch &&
        (
            !batch.hookVariants?.length ||
            batch.internetProvider === "static" ||
            isBriefPayloadLowQuality(batch) ||
            batch.aiProvider === "fallback"
        );
    if (batch?.hookVariants?.length && batch?.internetProvider && !batchStale) return batch;

    const internet = await fetchExamInternetBrief(examName, dateKey);
    const hookVariants = internet.hookVariants || [];
    const headline = hookVariants[0]?.headline || `${examName} daily update`;
    const newsHook = hookVariants[0]?.hook || "";
    const needsFreshImage =
        !batch?.imageUrl ||
        batch.aiProvider === "fallback" ||
        String(batch.imageUrl).includes("unsplash.com");
    const styleVariant = await resolveImageStyleVariant(examName, dateKey);
    const { imageUrl, source: imageSource, cached: imageCached } = needsFreshImage
        ? await generateDailyPushBanner(examName, headline, { styleVariant })
        : { imageUrl: batch.imageUrl, source: batch.aiProvider || "cached", cached: true };

    const patch = {
        hookVariants,
        headline,
        newsHook,
        imageUrl,
        internetProvider: internet.provider || "",
        internetVerified: internet.verified === true,
        aiProvider: imageSource,
        rotationDay: new Date().getDay(),
        sampleTitle: headline,
        sampleBody: newsHook,
    };

    if (batch) {
        await DailyExamPushBatch.updateOne({ _id: batch._id }, { $set: patch });
        return DailyExamPushBatch.findById(batch._id).lean();
    }

    batch = await DailyExamPushBatch.create({
        dateKey,
        examName,
        featurePromo: "",
        ...patch,
    });
    return batch.toObject();
}

/** Pre-warm internet brief + banner ONLY for exams that have users. */
export async function prewarmUserBackedExamBatches(examNames, dateKey) {
    const batchCache = new Map();
    const unique = [...new Set(examNames.filter(Boolean))];
    log(`Pre-warming ${unique.length} user-backed exam(s) — skipping ${ALL_EXAMS.length - unique.length} app exams with no users`);

    for (const examName of unique) {
        try {
            batchCache.set(examName, await getOrCreateBatch(examName, dateKey));
            await new Promise((r) => setTimeout(r, 120));
        } catch (err) {
            log(`Batch prewarm failed for ${examName}: ${err.message}`);
        }
    }
    return batchCache;
}

function buildPushPayload(user, batch, copy, campaignId) {
    const route = copy.route;
    return {
        title: copy.title,
        body: copy.body,
        type: "exam_daily_update",
        link: route,
        route,
        url: route,
        campaignId,
        examName: batch.examName,
        imageUrl: batch.imageUrl,
        bigText: copy.bigText,
        actionLabel: "Open Now",
        data: {
            type: "exam_daily_update",
            link: route,
            route,
            url: route,
            campaignId,
            examName: batch.examName,
            featureKey: copy.featureKey,
            hookAngle: copy.hookAngle,
            behaviorMode: copy.behaviorMode || "normal",
        },
    };
}

export async function runDailyExamPersonalizedPush({ limit = MAX_USERS_PER_RUN, skipPrewarm = false } = {}) {
    const dateKey = todayIST();
    log(`Starting daily exam push for ${dateKey}`);

    const since = new Date(Date.now() - ACTIVE_DAYS * 86400000);
    const examCounts = await collectExamsWithPushUsers();
    const userBackedExams = [...examCounts.keys()];

    if (!userBackedExams.length) {
        log("No push-eligible users with target exams — nothing to do");
        return { sent: 0, skipped: 0, exams: 0, dateKey, userBackedExams: [] };
    }

    log(`User-backed exams: ${userBackedExams.length} — ${userBackedExams.map((e) => `${e}(${examCounts.get(e)})`).join(", ")}`);

    const batchCache = skipPrewarm
        ? new Map()
        : await prewarmUserBackedExamBatches(userBackedExams, dateKey);

    const users = await User.find(pushEligibleUserFilter(since))
        .select("name targetExams profile.targetExam preferredLanguage appLanguage userPsychology intelligence fcmToken fcmTokens notificationPrefs")
        .limit(Math.min(limit, MAX_USERS_PER_RUN))
        .lean();

    const sentPerExam = new Map();
    let sent = 0;
    let skipped = 0;
    let skippedNoEngagement = 0;

    for (const user of users) {
        const examName = primaryTargetExam(user);
        if (!examName || !examCounts.has(examName)) {
            skipped += 1;
            continue;
        }

        const uid = String(user._id);
        if (await userSentToday(uid, dateKey) || !(await canSendAutomatedPush(uid))) {
            skipped += 1;
            continue;
        }

        if (await shouldSkipExamPush(uid)) {
            skipped += 1;
            skippedNoEngagement += 1;
            continue;
        }

        try {
            if (!batchCache.has(examName)) {
                batchCache.set(examName, await getOrCreateBatch(examName, dateKey));
            }
            const batch = batchCache.get(examName);
            const engagement = await getUserPushEngagement(uid);
            const last = await getLastRotation(uid);
            const rotation = pickUserRotationWithBehavior(
                uid,
                dateKey,
                last.feat,
                last.hook,
                batch.hookVariants || [],
                engagement,
            );
            const copy = buildPushCopyFromTemplate(user, batch, rotation, engagement);
            copy.behaviorMode = rotation.behaviorMode;
            const campaignId = `${dateKey}:${batch._id}:${rotation.featureIdx}:${rotation.hookIdx}`;

            const payload = buildPushPayload(user, batch, copy, campaignId);
            const ok = await sendAIPCNotification(user._id, payload.title, payload.body, payload);

            if (ok) {
                sent += 1;
                sentPerExam.set(examName, (sentPerExam.get(examName) || 0) + 1);
                await markUserSentToday(uid, dateKey);
                await markAutomatedPushSent(uid);
                await saveRotation(uid, rotation.featureIdx, rotation.hookIdx);
                await onExamPushSent(uid, {
                    campaignId,
                    featureIdx: rotation.featureIdx,
                    hookIdx: rotation.hookIdx,
                });
                void PushEngagementEvent.create({
                    userId: user._id,
                    campaignId,
                    pushType: "exam_daily_update",
                    event: "sent",
                    examName,
                    meta: {
                        feature: copy.featureKey,
                        angle: copy.hookAngle,
                        behaviorMode: rotation.behaviorMode,
                    },
                }).catch(() => {});
            } else {
                skipped += 1;
            }

            await new Promise((r) => setTimeout(r, 40));
        } catch (err) {
            log(`User ${user._id}: ${err.message}`);
            skipped += 1;
        }
    }

    for (const [exam, count] of sentPerExam.entries()) {
        const batch = batchCache.get(exam);
        if (batch?._id && count > 0) {
            await DailyExamPushBatch.updateOne({ _id: batch._id }, { $inc: { sentCount: count } }).catch(() => {});
        }
    }

    const uncovered = userBackedExams.filter((e) => !batchCache.has(e));
    if (uncovered.length) {
        log(`WARN: batches missing for user-backed exams: ${uncovered.join(", ")}`);
    }

    log(`Done — sent: ${sent}, skipped: ${skipped} (ignored: ${skippedNoEngagement}), exams: ${batchCache.size}/${userBackedExams.length}`);
    return {
        sent,
        skipped,
        skippedNoEngagement,
        exams: batchCache.size,
        examsExpected: userBackedExams.length,
        dateKey,
        userBackedExams: userBackedExams.map((e) => ({ exam: e, users: examCounts.get(e) })),
        uncovered,
    };
}

export async function recordPushEngagement(userId, { campaignId, event = "click", pushType, examName } = {}) {
    if (!userId || !campaignId) return false;
    const ev = ["click", "open"].includes(event) ? event : "click";

    await PushEngagementEvent.create({
        userId: mongoose.isValidObjectId(String(userId))
            ? new mongoose.Types.ObjectId(String(userId))
            : userId,
        campaignId: String(campaignId),
        pushType: pushType || "exam_daily_update",
        event: ev,
        examName: String(examName || ""),
    });

    if (ev === "click" || ev === "open") {
        if ((pushType || "exam_daily_update") === "exam_daily_update") {
            await onExamPushClick(userId, campaignId).catch(() => {});
        }
    }

    const batchId = String(campaignId).split(":")[1];
    if (ev === "click" && mongoose.isValidObjectId(batchId)) {
        await DailyExamPushBatch.updateOne({ _id: batchId }, { $inc: { clickCount: 1 } }).catch(() => {});
    }
    return true;
}

export async function getDailyExamPushAdminStats(days = 7) {
    const since = new Date(Date.now() - days * 86400000);
    const [batches, events] = await Promise.all([
        DailyExamPushBatch.find({ createdAt: { $gte: since } }).sort({ createdAt: -1 }).limit(50).lean(),
        PushEngagementEvent.aggregate([
            { $match: { createdAt: { $gte: since }, pushType: "exam_daily_update" } },
            { $group: { _id: "$event", count: { $sum: 1 } } },
        ]),
    ]);

    const byEvent = Object.fromEntries(events.map((e) => [e._id, e.count]));
    const sent = byEvent.sent || 0;
    const clicks = (byEvent.click || 0) + (byEvent.open || 0);

    return {
        days,
        totals: { sent, clicks, ctrPercent: sent > 0 ? Math.round((clicks / sent) * 1000) / 10 : 0 },
        batches,
        byEvent,
    };
}

export { normalizeExamName, ALL_EXAMS };
