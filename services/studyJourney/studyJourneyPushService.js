/**
 * Study Journey push notifications — morning goal, rescue, friend beat.
 * Respects admin StudyJourneyConfig feature toggles.
 */
import User from "../../models/userModel.js";
import StudyDailyLog from "../../models/StudyDailyLog.js";
import Mistake from "../../models/Mistake.js";
import redis, { isRedisReady } from "../../config/redis.js";
import { sendAIPCNotification } from "../retentionEngine.js";
import { getStudyJourneyConfig } from "./studyJourneyConfigService.js";
import { getFriendsActivity, getOrCreateDailyLog, ensureStudyProfile } from "./studyJourneyService.js";
import { todayIST, todayDayKeyIST, TIMETABLE_DAY_LABELS, currentHourKeyIST, currentMinutesIST, isActiveStudySlot } from "./studyJourneyUtils.js";
import StudyJourneyProfile from "../../models/StudyJourneyProfile.js";
import AppUsageDailyLog from "../../models/AppUsageDailyLog.js";
import { getFocusGuardConfig } from "../focusGuard/focusGuardService.js";
import {
    getPrimaryEngagementPromo,
    sendEngagementPushToUser,
} from "./studyJourneyEngagementService.js";
import { isAutomationEnabled } from "../notificationAutomationService.js";

const STUDY_JOURNEY_ROUTE = "/study-journey";

async function pushOncePerKey(userId, key, ttlSec, fn) {
    if (!isRedisReady()) {
        await fn();
        return;
    }
    const ok = await redis.set(key, "1", "EX", ttlSec, "NX");
    if (ok === "OK") await fn();
}

export async function maybeNotifyFriendBeat(userId) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled || !config.features?.friendBeatAlerts) return;

    const friends = await getFriendsActivity(userId);
    if (!friends.length) return;

    const myLog = await StudyDailyLog.findOne({ userId, dateKey: todayIST() }).select("mcqDone").lean();
    const myMcq = myLog?.mcqDone || 0;
    const ahead = friends.find((f) => (f.mcqToday || 0) >= myMcq + 5);
    if (!ahead) return;

    await pushOncePerKey(userId, `sj_push:friend_beat:${userId}:${todayIST()}`, 86400, async () => {
        await sendAIPCNotification(
            userId,
            `${ahead.name?.split(" ")[0] || "Friend"} is ahead today 📚`,
            `${ahead.mcqToday} MCQ done — you're at ${myMcq}. Open Study Journey & catch up!`,
            { link: STUDY_JOURNEY_ROUTE, route: STUDY_JOURNEY_ROUTE, type: "study_journey_friend_beat" }
        );
    });
}

/** 6:30 AM IST — users who haven't started daily goal */
export async function runMorningGoalPush() {
    if (!(await isAutomationEnabled("studyJourneyMorning"))) return;
    const config = await getStudyJourneyConfig();
    if (!config.enabled || !config.features?.dailyGoals) return;

    const dateKey = todayIST();
    const target = config.dailyGoals?.targetMcq ?? 50;

    const logs = await StudyDailyLog.find({
        dateKey,
        goalMet: false,
        mcqDone: { $lt: Math.min(5, target) },
    })
        .select("userId mcqDone")
        .limit(400)
        .lean();

    if (!logs.length) return;

    const userIds = logs.map((l) => l.userId);
    const users = await User.find({
        _id: { $in: userIds },
        $or: [{ fcmToken: { $exists: true, $nin: [null, ""] } }, { "fcmTokens.0": { $exists: true } }],
    })
        .select("_id name fcmToken fcmTokens notificationPrefs")
        .limit(400)
        .lean();

    let sent = 0;
    for (const u of users) {
        await pushOncePerKey(String(u._id), `sj_push:morning_goal:${u._id}:${dateKey}`, 86400, async () => {
            let body = `Today's target: ${target} MCQ. Open Study Journey and start a mock!`;
            if (config.features?.timetableWizard) {
                const prof = await StudyJourneyProfile.findOne({ userId: u._id })
                    .select("weeklyTimetable")
                    .lean();
                const todayKey = todayDayKeyIST();
                const row = prof?.weeklyTimetable?.days?.find((d) => d.dayKey === todayKey);
                const first = row?.active && row.subjects?.[0];
                if (first?.name) {
                    body = `${TIMETABLE_DAY_LABELS[todayKey] || "Today"}: ${first.name} (${first.minutes}m) · Target ${target} MCQ`;
                }
            }
            const ok = await sendAIPCNotification(
                u._id,
                `Good morning ${u.name?.split(" ")[0] || "student"} ☀️`,
                body,
                {
                    link: STUDY_JOURNEY_ROUTE,
                    route: STUDY_JOURNEY_ROUTE,
                    type: "study_journey_morning",
                    imageUrl: "https://images.unsplash.com/photo-1503676260728-1c00da094a0b?auto=format&fit=crop&w=900&q=80&fm=webp",
                    actionLabel: "Join Now",
                    bigText: body,
                }
            );
            if (ok) sent += 1;
        });
    }
    if (sent > 0) console.log(`[StudyJourney] Morning goal push sent: ${sent}`);
}

/** 11:00 PM IST — rescue reminder */
export async function runRescuePush() {
    if (!(await isAutomationEnabled("studyJourneyRescue"))) return;
    const config = await getStudyJourneyConfig();
    if (!config.enabled || !config.features?.rescuePush) return;

    const dateKey = todayIST();
    const logs = await StudyDailyLog.find({
        dateKey,
        goalMet: false,
        rescueUsed: false,
        mcqDone: { $gt: 0 },
    })
        .select("userId dailyGoal mcqDone")
        .limit(400)
        .lean();

    for (const log of logs) {
        const remaining = Math.max(0, (log.dailyGoal || 50) - (log.mcqDone || 0));
        if (remaining > 20) continue;

        await pushOncePerKey(String(log.userId), `sj_push:rescue:${log.userId}:${dateKey}`, 86400, async () => {
            await sendAIPCNotification(
                log.userId,
                "Streak rescue — last hours 🌙",
                remaining <= 5
                    ? "Only 5 MCQ left to save today! Tap Join in Study Journey."
                    : `${remaining} MCQ left before midnight — join now!`,
                {
                    link: STUDY_JOURNEY_ROUTE,
                    route: STUDY_JOURNEY_ROUTE,
                    type: "study_journey_rescue",
                    imageUrl: "https://images.unsplash.com/photo-1434030216561-b49684df39?auto=format&fit=crop&w=900&q=80&fm=webp",
                    actionLabel: "Join Now",
                }
            );
        });
    }
}

/** Ensure daily log exists for active users (morning prep) */
export async function runDailyLogPrep() {
    const config = await getStudyJourneyConfig();
    if (!config.enabled) return;

    const since = new Date(Date.now() - 7 * 86400000);
    const activeUsers = await User.find({
        lastActive: { $gte: since },
        accountDeletedAt: null,
    })
        .select("_id targetExams")
        .limit(500)
        .lean();

    for (const u of activeUsers) {
        try {
            const { profile } = await ensureStudyProfile(u._id);
            await getOrCreateDailyLog(u._id, profile, config);
        } catch { /* skip */ }
    }
}

/** Every hour IST — Flipkart-style rich push (webp image + timer + Join), max 1/user/hour */
export async function runHourlyEngagementPush() {
    if (!(await isAutomationEnabled("studyJourneyHourly"))) return;
    const config = await getStudyJourneyConfig();
    if (!config.enabled || config.features?.engagementPromos === false) return;

    const promo = await getPrimaryEngagementPromo();
    if (!promo) return;

    const since = new Date(Date.now() - 7 * 86400000);
    const users = await User.find({
        lastActive: { $gte: since },
        accountDeletedAt: null,
        $or: [
            { fcmToken: { $exists: true, $nin: [null, ""] } },
            { "fcmTokens.0": { $exists: true } },
        ],
    })
        .select("_id")
        .limit(600)
        .lean();

    const hourKey = currentHourKeyIST();
    let sent = 0;
    for (const u of users) {
        await pushOncePerKey(
            String(u._id),
            `sj_eng_push:${promo.id}:${hourKey}:${u._id}`,
            3600,
            async () => {
                const ok = await sendEngagementPushToUser(u._id, promo);
                if (ok) sent += 1;
            }
        );
    }
    if (sent > 0) console.log(`[StudyJourney] Hourly engagement push sent: ${sent}`);
}

function currentHourHHmmIST() {
    const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    return `${String(ist.getUTCHours()).padStart(2, "0")}:00`;
}

/** Top of each hour IST — WhatsApp-style slot reminder from weekly timetable */
export async function runTimetableSlotPush() {
    const config = await getStudyJourneyConfig();
    if (!config.enabled || !config.features?.timetableWizard) return;

    const todayKey = todayDayKeyIST();
    const slotTime = currentHourHHmmIST();
    const dateKey = todayIST();

    const profiles = await StudyJourneyProfile.find({
        "weeklyTimetable.completed": true,
        "weeklyTimetable.days": {
            $elemMatch: {
                dayKey: todayKey,
                active: true,
                "subjects.startTime": slotTime,
            },
        },
    })
        .select("userId weeklyTimetable")
        .limit(400)
        .lean();

    if (!profiles.length) return;

    let sent = 0;
    for (const prof of profiles) {
        const row = prof.weeklyTimetable?.days?.find((d) => d.dayKey === todayKey);
        const slot = row?.subjects?.find((s) => s.startTime === slotTime);
        if (!slot?.name) continue;

        await pushOncePerKey(
            String(prof.userId),
            `sj_push:timetable_slot:${prof.userId}:${dateKey}:${slotTime}`,
            3600,
            async () => {
                const friends = await getFriendsActivity(prof.userId);
                const done = friends.filter((f) => f.goalMet || f.mcqToday >= 10).length;

                let wasteMin = 0;
                const fgConfig = await getFocusGuardConfig().catch(() => null);
                if (fgConfig?.enabled) {
                    const usageLog = await AppUsageDailyLog.findOne({ userId: prof.userId, dateKey })
                        .select("totalDistractionSeconds")
                        .lean();
                    wasteMin = Math.round((usageLog?.totalDistractionSeconds || 0) / 60);
                }

                let body =
                    done > 0
                        ? `${done} friend${done > 1 ? "s" : ""} already finished today. Close Reels/WhatsApp — ${slot.minutes} min ${slot.name} now.`
                        : `It's your ${slot.name} block (${slot.minutes} min). Mute distractions and start a mock.`;

                if (wasteMin >= 10) {
                    body = `🛑 You already wasted ${wasteMin} min today! ${slot.name} slot started — close YouTube/WhatsApp NOW.`;
                }

                const ok = await sendAIPCNotification(
                    prof.userId,
                    wasteMin >= 10 ? `🛑 Stop wasting — ${slot.name} time!` : `📚 ${slot.name} time — study now!`,
                    body,
                    {
                        link: `${STUDY_JOURNEY_ROUTE}/focus-guard`,
                        route: `${STUDY_JOURNEY_ROUTE}/focus-guard`,
                        type: wasteMin >= 10 ? "focus_guard_slot_block" : "study_journey_timetable_slot",
                        imageUrl: "https://images.unsplash.com/photo-1434030216561-bf8bd7354ef4?auto=format&fit=crop&w=900&q=80&fm=webp",
                        actionLabel: "Obey study time",
                        bigText: body,
                    }
                );
                if (ok) sent += 1;
            }
        );
    }
    if (sent > 0) console.log(`[StudyJourney] Timetable slot push sent: ${sent} @ ${slotTime}`);
}

/** Every 30 min IST — warn students mid-slot if wasting time on social apps */
export async function runFocusGuardMidSlotCheck() {
    const fgConfig = await getFocusGuardConfig();
    if (!fgConfig.enabled || !fgConfig.pushAlertsEnabled) return;

    const dateKey = todayIST();
    const todayKey = todayDayKeyIST();
    const slotBucket = `${Math.floor(currentMinutesIST() / 30)}`;

    const profiles = await StudyJourneyProfile.find({
        "focusGuard.enabled": true,
        "weeklyTimetable.completed": true,
    })
        .select("userId weeklyTimetable")
        .limit(400)
        .lean();

    let sent = 0;
    for (const prof of profiles) {
        const row = prof.weeklyTimetable?.days?.find((d) => d.dayKey === todayKey);
        if (!row?.active) continue;
        const active = (row.subjects || []).find((s) => isActiveStudySlot(s));
        if (!active?.name) continue;

        const log = await AppUsageDailyLog.findOne({ userId: prof.userId, dateKey })
            .select("totalDistractionSeconds")
            .lean();
        const wasteMin = Math.round((log?.totalDistractionSeconds || 0) / 60);
        if (wasteMin < 5) continue;

        await pushOncePerKey(
            String(prof.userId),
            `fg_slot_block:${prof.userId}:${dateKey}:${slotBucket}:${active.name}`,
            1800,
            async () => {
                const body = `🛑 ${active.name} study block is ON but you wasted ${wasteMin} min on YouTube/WhatsApp. Close social apps — obey your timetable!`;
                const ok = await sendAIPCNotification(
                    prof.userId,
                    `Stop scrolling — ${active.name} time!`,
                    body,
                    {
                        link: `${STUDY_JOURNEY_ROUTE}/focus-guard`,
                        route: `${STUDY_JOURNEY_ROUTE}/focus-guard`,
                        type: "focus_guard_slot_block",
                        actionLabel: "Open Focus Guard",
                        bigText: body,
                    }
                );
                if (ok) sent += 1;
            }
        );
    }
    if (sent > 0) console.log(`[FocusGuard] Mid-slot block push sent: ${sent}`);
}

/**
 * 5:30 PM IST — Smart Study Focus push (max 1/day via Redis NX).
 * Picks the highest-value actionable deep link for students who haven't warmed up today:
 *   1. Unmastered Revision Vault mistakes -> /study-journey/mistakes
 *   2. Active friend circle peer ahead -> /study-journey
 *   3. Otherwise 25-min Focus Timer -> /study-journey/pomodoro
 */
export async function runSmartStudyFocusPush() {
    if (!(await isAutomationEnabled("studyJourneySmartFocus"))) return;
    const config = await getStudyJourneyConfig();
    if (!config.enabled) return;

    const dateKey = todayIST();
    const since = new Date(Date.now() - 14 * 86400000);

    const users = await User.find({
        isBanned: { $ne: true },
        lastActive: { $gte: since },
        $or: [{ fcmToken: { $exists: true, $nin: [null, ""] } }, { "fcmTokens.0": { $exists: true } }],
    })
        .select("_id name feedStreak following")
        .sort({ lastActive: -1 })
        .limit(300)
        .lean();

    if (!users.length) return;

    const userIds = users.map((u) => u._id);
    const logs = await StudyDailyLog.find({ userId: { $in: userIds }, dateKey })
        .select("userId mcqDone studyMinutes goalMet")
        .lean();
    const logMap = new Map(logs.map((l) => [String(l.userId), l]));

    let sent = 0;
    for (const u of users) {
        const log = logMap.get(String(u._id));
        if (log?.goalMet || (log?.mcqDone || 0) >= 5 || (log?.studyMinutes || 0) >= 20) continue;

        await pushOncePerKey(String(u._id), `sj_push:smart_focus:${u._id}:${dateKey}`, 86400, async () => {
            const firstName = u.name?.split(" ")[0] || "Student";
            const mistakeCount = await Mistake.countDocuments({
                userId: u._id,
                mastered: { $ne: true },
            }).catch(() => 0);

            let title = `25-min focus sprint, ${firstName}? ⏱️`;
            let body = (u.feedStreak || 0) > 0
                ? `Start a quick Pomodoro session to keep your ${u.feedStreak}-day streak strong.`
                : "One distraction-free 25-minute timer block is all it takes to build momentum today.";
            let route = `${STUDY_JOURNEY_ROUTE}/pomodoro`;
            let actionLabel = "Start Sprint";
            let imageUrl = "https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?auto=format&fit=crop&w=1080&q=80&fm=webp";
            let badge = "3D QUEST";

            if (mistakeCount >= 3) {
                title = `${mistakeCount} mistakes ready to master 📚`;
                body = "Flip through your Revision Vault flashcards for 5 minutes and lock in easy exam marks.";
                route = `${STUDY_JOURNEY_ROUTE}/mistakes`;
                actionLabel = "Revise Now";
                imageUrl = "https://images.unsplash.com/photo-1634017839464-5c339ebe3cb4?auto=format&fit=crop&w=1080&q=80&fm=webp";
                badge = "VAULT DROP";
            } else if (Array.isArray(u.following) && u.following.length > 0) {
                const friends = await getFriendsActivity(u._id).catch(() => []);
                const ahead = friends.find((f) => (f.mcqToday || 0) >= 5);
                if (ahead) {
                    const peer = ahead.name?.split(" ")[0] || "Your friend";
                    title = `${peer} solved ${ahead.mcqToday} MCQs today 🔥`;
                    body = "Your study circle is active right now — open Study Journey and solve 10 quick MCQs!";
                    route = STUDY_JOURNEY_ROUTE;
                    actionLabel = "Study Together";
                    imageUrl = "https://images.unsplash.com/photo-1614850523296-d8c1af93d400?auto=format&fit=crop&w=1080&q=80&fm=webp";
                    badge = "SQUAD LIVE";
                }
            }

            const timerEndsAt = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
            const ok = await sendAIPCNotification(u._id, title, body, {
                link: route,
                route,
                type: "study_journey_smart_focus",
                actionLabel,
                bigText: body,
                imageUrl,
                badge,
                timerEndsAt,
                channelId: "aipc-adventure-3d-v1",
                categoryId: "aipc_study_adventure",
            });
            if (ok) sent += 1;
        });
    }
    if (sent > 0) console.log(`[StudyJourney] Smart focus push sent: ${sent}`);
}
