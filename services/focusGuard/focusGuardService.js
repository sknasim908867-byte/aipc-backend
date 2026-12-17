import AppUsageDailyLog from "../../models/AppUsageDailyLog.js";
import FocusGuardConfig, { DEFAULT_TRACKED_APPS } from "../../models/FocusGuardConfig.js";
import StudyDailyLog from "../../models/StudyDailyLog.js";
import StudyJourneyProfile from "../../models/StudyJourneyProfile.js";
import User from "../../models/userModel.js";
import { sendAIPCNotification } from "../retentionEngine.js";
import { getTimetable } from "../studyJourney/studyJourneyTimetableService.js";
import { ensureStudyProfile } from "../studyJourney/studyJourneyService.js";
import {
    bandLabel,
    currentMinutesIST,
    currentTimeHHmmIST,
    isActiveStudySlot,
    minutesUntilSlotEnd,
    todayIST,
} from "../studyJourney/studyJourneyUtils.js";

const DEFAULT_CONFIG = {
    enabled: true,
    consentVersion: "1.0",
    privacyNotice:
        "AIPC reads how long you use selected apps (YouTube, Facebook, WhatsApp, etc.) via Android Usage Access — only to help you study. Data is sent securely to your account. You can revoke access anytime in phone Settings.",
    trackedApps: DEFAULT_TRACKED_APPS,
    dailyWasteThresholdMinutes: 60,
    alertThresholdMinutes: 30,
    syncIntervalMinutes: 15,
    pushAlertsEnabled: true,
    dataRetentionDays: 90,
};

export async function getFocusGuardConfig(includeAdmin = false) {
    let doc = await FocusGuardConfig.findOne({ singletonKey: "default" }).lean();
    if (!doc) {
        doc = (await FocusGuardConfig.create({ singletonKey: "default", ...DEFAULT_CONFIG })).toObject();
    }
    if (!includeAdmin) {
        return {
            enabled: doc.enabled,
            consentVersion: doc.consentVersion || DEFAULT_CONFIG.consentVersion,
            privacyNotice: doc.privacyNotice || DEFAULT_CONFIG.privacyNotice,
            trackedApps: doc.trackedApps?.length ? doc.trackedApps : DEFAULT_TRACKED_APPS,
            dailyWasteThresholdMinutes: doc.dailyWasteThresholdMinutes ?? 60,
            alertThresholdMinutes: doc.alertThresholdMinutes ?? 30,
            syncIntervalMinutes: doc.syncIntervalMinutes ?? 15,
        };
    }
    return doc;
}

export async function updateFocusGuardConfig(updates = {}) {
    const allowed = {};
    if (typeof updates.enabled === "boolean") allowed.enabled = updates.enabled;
    if (typeof updates.consentVersion === "string") allowed.consentVersion = updates.consentVersion.slice(0, 10);
    if (typeof updates.privacyNotice === "string") allowed.privacyNotice = updates.privacyNotice.slice(0, 2000);
    if (Array.isArray(updates.trackedApps)) {
        allowed.trackedApps = updates.trackedApps
            .slice(0, 20)
            .map((a) => ({
                packageName: String(a.packageName || "").trim().slice(0, 120),
                label: String(a.label || "").trim().slice(0, 40),
                category: String(a.category || "social").trim().slice(0, 20),
            }))
            .filter((a) => a.packageName && a.label);
    }
    if (updates.dailyWasteThresholdMinutes != null) {
        allowed.dailyWasteThresholdMinutes = Math.min(480, Math.max(5, Number(updates.dailyWasteThresholdMinutes) || 60));
    }
    if (updates.alertThresholdMinutes != null) {
        allowed.alertThresholdMinutes = Math.min(240, Math.max(5, Number(updates.alertThresholdMinutes) || 30));
    }
    if (updates.syncIntervalMinutes != null) {
        allowed.syncIntervalMinutes = Math.min(120, Math.max(5, Number(updates.syncIntervalMinutes) || 15));
    }
    if (typeof updates.pushAlertsEnabled === "boolean") allowed.pushAlertsEnabled = updates.pushAlertsEnabled;

    const doc = await FocusGuardConfig.findOneAndUpdate(
        { singletonKey: "default" },
        { $set: allowed, $setOnInsert: { singletonKey: "default" } },
        { upsert: true, new: true }
    ).lean();
    return doc;
}

function labelForPackage(config, packageName) {
    const hit = (config.trackedApps || []).find((a) => a.packageName === packageName);
    return hit?.label || packageName.split(".").pop() || "App";
}

function buildWasteMessage(totalMinutes, threshold) {
    if (totalMinutes >= threshold) {
        return `You used social/video apps for ${totalMinutes} min today — that's study time wasted. Open a mock now!`;
    }
    if (totalMinutes >= Math.floor(threshold / 2)) {
        return `${totalMinutes} min on distractions today. Pause Reels/WhatsApp — your timetable slot is waiting.`;
    }
    return null;
}

async function buildTimetableSlotWarning(userId, wasteMinutes) {
    const timetable = await getTimetable(userId).catch(() => null);
    if (!timetable?.today?.active) return null;

    const subjects = timetable.today.subjects || [];
    const activeSlot = subjects.find((s) => isActiveStudySlot(s));
    if (!activeSlot) {
        const next = subjects.find((s) => s.startTime && /^\d{2}:\d{2}$/.test(s.startTime));
        if (!next) return null;
        return {
            active: false,
            subject: next.name,
            startTime: next.startTime,
            minutes: next.minutes,
            message: `Next slot: ${next.name} at ${next.startTime}. Keep waste under control before it starts.`,
            blockMode: false,
        };
    }

    const minsLeft = minutesUntilSlotEnd(activeSlot);
    if (wasteMinutes >= 10) {
        return {
            active: true,
            subject: activeSlot.name,
            startTime: activeSlot.startTime,
            minutes: activeSlot.minutes,
            minsLeft,
            blockMode: true,
            message: `🛑 STUDY SLOT NOW — ${activeSlot.name}! You already wasted ${wasteMinutes} min on YouTube/WhatsApp. Close social apps — ${minsLeft} min left in this block.`,
            blockAdvice: "Open AIPC mock test now. Friends who obey study time rank higher.",
        };
    }

    return {
        active: true,
        subject: activeSlot.name,
        startTime: activeSlot.startTime,
        minutes: activeSlot.minutes,
        minsLeft,
        blockMode: false,
        message: `${activeSlot.name} slot is active (${minsLeft} min left). Stay off Reels/WhatsApp until block ends.`,
    };
}

async function getFriendsWasteCompare(userId, myMinutes) {
    const user = await User.findById(userId).select("following").lean();
    const following = user?.following || [];
    if (!following.length) return { friends: [], summary: null };

    const dateKey = todayIST();
    const [friendLogs, friends] = await Promise.all([
        AppUsageDailyLog.find({ userId: { $in: following }, dateKey })
            .select("userId totalDistractionSeconds studyMinutes")
            .lean(),
        User.find({ _id: { $in: following } }).select("name photoUrl userId").lean(),
    ]);

    const logMap = new Map(friendLogs.map((l) => [String(l.userId), l]));
    const rows = friends
        .map((f) => {
            const log = logMap.get(String(f._id));
            const wasteMinutes = Math.round((log?.totalDistractionSeconds || 0) / 60);
            return {
                _id: f._id,
                name: f.name || "Friend",
                photoUrl: f.photoUrl || "",
                userId: f.userId || "",
                wasteMinutes,
                studyMinutes: log?.studyMinutes || 0,
                hasFocusData: !!log,
                youBeatThem: myMinutes < wasteMinutes,
                theyBeatYou: wasteMinutes < myMinutes && log,
            };
        })
        .sort((a, b) => a.wasteMinutes - b.wasteMinutes);

    const withData = rows.filter((r) => r.hasFocusData);
    const betterThanYou = withData.filter((r) => r.theyBeatYou).length;
    const youBeat = withData.filter((r) => r.youBeatThem).length;

    let summary = null;
    if (withData.length) {
        summary =
            youBeat > 0
                ? `You beat ${youBeat} friend${youBeat > 1 ? "s" : ""} on less waste today.`
                : betterThanYou > 0
                  ? `${betterThanYou} friend${betterThanYou > 1 ? "s" : ""} wasted less than you — match them!`
                  : "Friends synced — compare waste minutes below.";
    }

    return { friends: rows.slice(0, 12), summary };
}

async function getDailyFocusWinnerBoard(userId) {
    const { profile } = await ensureStudyProfile(userId);
    const examSlug = profile?.primaryExamSlug || "general";
    const band = profile?.skillBand || "starter";
    const dateKey = todayIST();

    const cohortProfiles = await StudyJourneyProfile.find({
        primaryExamSlug: examSlug,
        skillBand: band,
        "focusGuard.enabled": true,
    })
        .select("userId")
        .limit(300)
        .lean();

    const ids = cohortProfiles.map((p) => p.userId);
    if (!ids.length) return { board: [], dailyFocusWinner: null, examSlug, bandLabel: bandLabel(band) };

    const logs = await AppUsageDailyLog.find({ userId: { $in: ids }, dateKey })
        .sort({ totalDistractionSeconds: 1, studyMinutes: -1 })
        .limit(15)
        .lean();

    const userIds = logs.map((l) => l.userId);
    const users = await User.find({ _id: { $in: userIds } }).select("name photoUrl userId").lean();
    const uMap = new Map(users.map((u) => [String(u._id), u]));

    const board = logs.map((log, i) => {
        const u = uMap.get(String(log.userId));
        const isMe = String(log.userId) === String(userId);
        const wasteMin = Math.round((log.totalDistractionSeconds || 0) / 60);
        return {
            rank: i + 1,
            _id: log.userId,
            name: isMe ? "You" : (u?.name || "Student"),
            photoUrl: u?.photoUrl || "",
            wasteMinutes: wasteMin,
            studyMinutes: log.studyMinutes || 0,
            isMe,
            isWinner: i === 0,
        };
    });

    const myRankIdx = board.findIndex((r) => r.isMe);
    const dailyFocusWinner = board[0]
        ? {
            ...board[0],
            message: `${board[0].name} wins today — least distraction (${board[0].wasteMinutes} min waste) in ${bandLabel(band)}`,
        }
        : null;

    return {
        board,
        dailyFocusWinner,
        myFocusRank: myRankIdx >= 0 ? myRankIdx + 1 : null,
        examSlug,
        bandLabel: bandLabel(band),
    };
}

export async function grantFocusGuardConsent(userId, { consentVersion, platform = "android" } = {}) {
    const config = await getFocusGuardConfig();
    if (!config.enabled) return { error: "Focus Guard is disabled." };

    await StudyJourneyProfile.updateOne(
        { userId },
        {
            $set: {
                focusGuard: {
                    enabled: true,
                    consentAt: new Date(),
                    consentVersion: consentVersion || config.consentVersion,
                    platform,
                    lastSyncAt: null,
                },
            },
        },
        { upsert: true }
    );

    return { ok: true, consentVersion: consentVersion || config.consentVersion };
}

export async function revokeFocusGuardConsent(userId) {
    await StudyJourneyProfile.updateOne(
        { userId },
        { $set: { "focusGuard.enabled": false } }
    );
    return { ok: true };
}

export async function syncAppUsage(userId, payload = {}) {
    const config = await getFocusGuardConfig();
    if (!config.enabled) return { error: "Focus Guard is disabled." };

    const profile = await StudyJourneyProfile.findOne({ userId }).select("focusGuard").lean();
    if (!profile?.focusGuard?.enabled) {
        return { error: "Grant consent and enable Focus Guard first." };
    }

    const dateKey = payload.dateKey || todayIST();
    const rawApps = Array.isArray(payload.apps) ? payload.apps : [];
    const apps = rawApps
        .map((a) => ({
            packageName: String(a.packageName || a.trackId || "").trim(),
            label: String(a.label || labelForPackage(config, a.packageName || a.trackId)).trim(),
            category: String(a.category || "social").trim(),
            foregroundSeconds: Math.max(0, Math.floor(Number(a.foregroundSeconds ?? a.usage) || 0)),
        }))
        .filter((a) => a.packageName && a.foregroundSeconds > 0);

    const totalDistractionSeconds = apps.reduce((s, a) => s + a.foregroundSeconds, 0);
    const studyLog = await StudyDailyLog.findOne({ userId, dateKey }).select("studyMinutes").lean();
    const studyMinutes = studyLog?.studyMinutes || 0;
    const wasteMinutes = Math.round(totalDistractionSeconds / 60);
    const threshold = config.dailyWasteThresholdMinutes ?? 60;
    const wasteScore = Math.min(100, Math.round((wasteMinutes / threshold) * 100));

    await AppUsageDailyLog.findOneAndUpdate(
        { userId, dateKey },
        {
            $set: {
                apps,
                totalDistractionSeconds,
                studyMinutes,
                wasteScore,
                platform: payload.platform || "android",
                consentVersion: profile.focusGuard.consentVersion || config.consentVersion,
                syncedAt: new Date(),
            },
        },
        { upsert: true, new: true }
    );

    await StudyJourneyProfile.updateOne(
        { userId },
        { $set: { "focusGuard.lastSyncAt": new Date() } }
    );

    const wasteMessage = buildWasteMessage(wasteMinutes, threshold);
    const slotWarning = await buildTimetableSlotWarning(userId, wasteMinutes);

    if (wasteMessage && config.pushAlertsEnabled && wasteMinutes >= (config.alertThresholdMinutes ?? 30)) {
        await sendAIPCNotification(
            userId,
            "⏰ Focus Guard — time wasted",
            wasteMessage,
            {
                link: "/study-journey/focus-guard",
                route: "/study-journey/focus-guard",
                type: "focus_guard_waste",
            }
        ).catch(() => {});
    }

    if (
        slotWarning?.blockMode &&
        config.pushAlertsEnabled
    ) {
        await sendAIPCNotification(
            userId,
            `🛑 ${slotWarning.subject} slot — stop wasting time!`,
            slotWarning.message,
            {
                link: "/study-journey/focus-guard",
                route: "/study-journey/focus-guard",
                type: "focus_guard_slot_block",
                actionLabel: "Obey study time",
                bigText: slotWarning.blockAdvice || slotWarning.message,
            }
        ).catch(() => {});
    }

    return {
        dateKey,
        totalDistractionSeconds,
        totalDistractionMinutes: wasteMinutes,
        studyMinutes,
        wasteScore,
        wasteMessage,
        slotWarning,
        thresholdMinutes: threshold,
        apps,
    };
}

export async function getFocusGuardDashboard(userId) {
    const config = await getFocusGuardConfig();
    const profile = await StudyJourneyProfile.findOne({ userId }).select("focusGuard").lean();
    const dateKey = todayIST();

    const todayLog = await AppUsageDailyLog.findOne({ userId, dateKey }).lean();
    const weekKeys = [];
    for (let i = 0; i < 7; i++) {
        const d = new Date(Date.now() + 5.5 * 3600000 - i * 86400000);
        weekKeys.push(d.toISOString().slice(0, 10));
    }
    const weekLogs = await AppUsageDailyLog.find({ userId, dateKey: { $in: weekKeys } })
        .select("dateKey totalDistractionSeconds wasteScore apps")
        .lean();

    const totalMinutes = Math.round((todayLog?.totalDistractionSeconds || 0) / 60);
    const threshold = config.dailyWasteThresholdMinutes ?? 60;

    const [slotWarning, friendsCompare, focusBoard] = await Promise.all([
        buildTimetableSlotWarning(userId, totalMinutes),
        getFriendsWasteCompare(userId, totalMinutes),
        getDailyFocusWinnerBoard(userId),
    ]);

    return {
        enabled: config.enabled,
        consent: profile?.focusGuard || { enabled: false },
        config: {
            privacyNotice: config.privacyNotice,
            consentVersion: config.consentVersion,
            trackedApps: config.trackedApps,
            dailyWasteThresholdMinutes: threshold,
            alertThresholdMinutes: config.alertThresholdMinutes ?? 30,
            syncIntervalMinutes: config.syncIntervalMinutes ?? 15,
        },
        today: {
            dateKey,
            totalMinutes,
            studyMinutes: todayLog?.studyMinutes || 0,
            wasteScore: todayLog?.wasteScore || 0,
            apps: todayLog?.apps || [],
            message: buildWasteMessage(totalMinutes, threshold),
            obeyStudyTime: totalMinutes < threshold,
        },
        slotWarning,
        friendsCompare,
        focusBoard,
        week: weekLogs.map((l) => ({
            dateKey: l.dateKey,
            totalMinutes: Math.round((l.totalDistractionSeconds || 0) / 60),
            wasteScore: l.wasteScore || 0,
        })),
        playStoreNote:
            "Android only: enable Usage Access in Settings. iOS does not allow other-app time tracking (Apple policy).",
    };
}

export async function adminGetFocusGuardStats() {
    const config = await getFocusGuardConfig(true);
    const dateKey = todayIST();
    const since7 = new Date(Date.now() - 7 * 86400000);

    const [
        consentedUsers,
        syncedToday,
        avgWaste,
        topWasters,
        focusWinners,
        appTotals,
    ] = await Promise.all([
        StudyJourneyProfile.countDocuments({ "focusGuard.enabled": true }),
        AppUsageDailyLog.countDocuments({ dateKey }),
        AppUsageDailyLog.aggregate([
            { $match: { dateKey } },
            { $group: { _id: null, avg: { $avg: "$totalDistractionSeconds" } } },
        ]),
        AppUsageDailyLog.find({ dateKey })
            .sort({ totalDistractionSeconds: -1 })
            .limit(15)
            .lean(),
        AppUsageDailyLog.find({ dateKey })
            .sort({ totalDistractionSeconds: 1, studyMinutes: -1 })
            .limit(15)
            .lean(),
        AppUsageDailyLog.aggregate([
            { $match: { createdAt: { $gte: since7 } } },
            { $unwind: "$apps" },
            {
                $group: {
                    _id: "$apps.packageName",
                    label: { $first: "$apps.label" },
                    totalSeconds: { $sum: "$apps.foregroundSeconds" },
                    users: { $addToSet: "$userId" },
                },
            },
            { $sort: { totalSeconds: -1 } },
            { $limit: 10 },
        ]),
    ]);

    const userIds = [...new Set([...topWasters.map((l) => l.userId), ...focusWinners.map((l) => l.userId)])];
    const users = userIds.length
        ? await User.find({ _id: { $in: userIds } }).select("name userId photoUrl").lean()
        : [];
    const uMap = new Map(users.map((u) => [String(u._id), u]));

    const mapRow = (l) => {
        const u = uMap.get(String(l.userId));
        return {
            userId: l.userId,
            name: u?.name || "Student",
            userIdPublic: u?.userId || "",
            totalMinutes: Math.round((l.totalDistractionSeconds || 0) / 60),
            studyMinutes: l.studyMinutes || 0,
            wasteScore: l.wasteScore || 0,
            apps: l.apps || [],
        };
    };

    return {
        config,
        consentedUsers,
        syncedToday,
        avgDistractionMinutesToday: Math.round(((avgWaste[0]?.avg || 0) / 60) * 10) / 10,
        topWastersToday: topWasters.map(mapRow),
        focusWinnersToday: focusWinners.map(mapRow),
        topAppsWeek: appTotals.map((a) => ({
            packageName: a._id,
            label: a.label || a._id,
            totalMinutes: Math.round((a.totalSeconds || 0) / 60),
            userCount: a.users?.length || 0,
        })),
    };
}

export async function adminGetFocusGuardUsers(reqQuery = {}) {
    const page = Math.max(1, parseInt(reqQuery.page, 10) || 1);
    const limit = Math.min(50, parseInt(reqQuery.limit, 10) || 20);
    const skip = (page - 1) * limit;
    const dateKey = reqQuery.dateKey || todayIST();

    const [rows, total] = await Promise.all([
        AppUsageDailyLog.find({ dateKey })
            .sort({ totalDistractionSeconds: -1 })
            .skip(skip)
            .limit(limit)
            .lean(),
        AppUsageDailyLog.countDocuments({ dateKey }),
    ]);

    const userIds = rows.map((r) => r.userId);
    const users = userIds.length
        ? await User.find({ _id: { $in: userIds } }).select("name userId photoUrl").lean()
        : [];
    const uMap = new Map(users.map((u) => [String(u._id), u]));

    return {
        dateKey,
        page,
        limit,
        total,
        rows: rows.map((l) => {
            const u = uMap.get(String(l.userId));
            return {
                userId: l.userId,
                name: u?.name || "Student",
                userIdPublic: u?.userId || "",
                totalMinutes: Math.round((l.totalDistractionSeconds || 0) / 60),
                studyMinutes: l.studyMinutes || 0,
                wasteScore: l.wasteScore || 0,
                apps: l.apps || [],
                syncedAt: l.syncedAt,
            };
        }),
    };
}
