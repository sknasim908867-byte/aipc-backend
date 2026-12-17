import StudyJourneyProfile from "../../models/StudyJourneyProfile.js";
import { getStudyJourneyConfig, logStudyJourneyEvent } from "./studyJourneyConfigService.js";
import { ensureStudyProfile } from "./studyJourneyService.js";
import {
    TIMETABLE_DAYS,
    TIMETABLE_DAY_LABELS,
    todayDayKeyIST,
} from "./studyJourneyUtils.js";

export const DEFAULT_SUBJECTS = [
    "Physics",
    "Chemistry",
    "Biology",
    "Mathematics",
    "English",
    "Current Affairs",
];

function emptyWeekTemplate() {
    return TIMETABLE_DAYS.map((dayKey) => ({
        dayKey,
        active: dayKey !== "sun",
        subjects: [],
    }));
}

function normalizeSubject(raw) {
    const name = String(raw?.name || "").trim().slice(0, 40);
    if (!name) return null;
    const minutes = Math.min(360, Math.max(15, Number(raw?.minutes) || 60));
    const startTime = String(raw?.startTime || "").trim().slice(0, 5);
    return { name, minutes, startTime };
}

function normalizeDays(days, maxSubjects) {
    const byKey = new Map((Array.isArray(days) ? days : []).map((d) => [d.dayKey, d]));
    return TIMETABLE_DAYS.map((dayKey) => {
        const row = byKey.get(dayKey) || {};
        const subjects = (Array.isArray(row.subjects) ? row.subjects : [])
            .map(normalizeSubject)
            .filter(Boolean)
            .slice(0, maxSubjects);
        return {
            dayKey,
            active: row.active !== false,
            subjects,
        };
    });
}

function computeStats(days, config) {
    const minutesPerMcq = config.timetableWizard?.minutesPerMcq ?? 2;
    const goalMap = config.dailyGoals || {};

    let weeklyStudyMinutes = 0;
    let activeDays = 0;
    for (const d of days) {
        if (!d.active) continue;
        activeDays += 1;
        for (const s of d.subjects) {
            weeklyStudyMinutes += s.minutes || 0;
        }
    }

    const avgDayMinutes = activeDays > 0 ? weeklyStudyMinutes / activeDays : 0;
    let suggestedDailyMcq = Math.ceil(avgDayMinutes / minutesPerMcq);
    suggestedDailyMcq = Math.min(
        goalMap.topperMcq ?? 80,
        Math.max(goalMap.minMcq ?? 20, suggestedDailyMcq || goalMap.targetMcq || 50)
    );

    return {
        weeklyStudyMinutes: Math.round(weeklyStudyMinutes),
        weeklyStudyHours: Math.round((weeklyStudyMinutes / 60) * 10) / 10,
        activeDays,
        suggestedDailyMcq,
    };
}

export async function getTimetable(userId) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled || !config.features?.timetableWizard) {
        return { disabled: true };
    }

    await ensureStudyProfile(userId);
    const profile = await StudyJourneyProfile.findOne({ userId })
        .select("weeklyTimetable dailyGoalMode")
        .lean();

    const tt = profile?.weeklyTimetable || {};
    const days = tt.days?.length ? tt.days : emptyWeekTemplate();
    const stats = computeStats(days, config);
    const todayKey = todayDayKeyIST();
    const todayRow = days.find((d) => d.dayKey === todayKey) || { active: false, subjects: [] };

    return {
        disabled: false,
        completed: !!tt.completed,
        days,
        dayLabels: TIMETABLE_DAY_LABELS,
        defaultSubjects: DEFAULT_SUBJECTS,
        maxSubjectsPerDay: config.timetableWizard?.maxSubjectsPerDay ?? 5,
        minutesPerMcq: config.timetableWizard?.minutesPerMcq ?? 2,
        ...stats,
        weeklyStudyMinutes: tt.weeklyStudyMinutes ?? stats.weeklyStudyMinutes,
        suggestedDailyMcq: tt.suggestedDailyMcq ?? stats.suggestedDailyMcq,
        today: {
            dayKey: todayKey,
            label: TIMETABLE_DAY_LABELS[todayKey] || todayKey,
            active: todayRow.active,
            subjects: todayRow.subjects || [],
            totalMinutes: (todayRow.subjects || []).reduce((s, x) => s + (x.minutes || 0), 0),
        },
        dailyGoalMode: profile?.dailyGoalMode || "target",
    };
}

export async function saveTimetable(userId, payload = {}) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled || !config.features?.timetableWizard) {
        return { error: "Timetable wizard is disabled." };
    }

    const maxSubjects = config.timetableWizard?.maxSubjectsPerDay ?? 5;
    const days = normalizeDays(payload.days, maxSubjects);
    const stats = computeStats(days, config);

    const activeWithSubjects = days.filter((d) => d.active && d.subjects.length > 0);
    if (!activeWithSubjects.length) {
        return { error: "Add at least one subject on an active study day." };
    }

    const weeklyTimetable = {
        completed: true,
        weeklyStudyMinutes: stats.weeklyStudyMinutes,
        suggestedDailyMcq: stats.suggestedDailyMcq,
        days,
    };

    await StudyJourneyProfile.updateOne(
        { userId },
        {
            $set: {
                weeklyTimetable,
                reminderTimes: buildReminderTimes(days),
            },
        },
        { upsert: true }
    );

    await logStudyJourneyEvent(userId, "timetable_saved", {
        payload: {
            activeDays: stats.activeDays,
            weeklyStudyMinutes: stats.weeklyStudyMinutes,
            suggestedDailyMcq: stats.suggestedDailyMcq,
        },
    });

    return { timetable: await getTimetable(userId) };
}

function buildReminderTimes(days) {
    const times = new Set();
    for (const d of days) {
        if (!d.active) continue;
        for (const s of d.subjects) {
            if (s.startTime && /^\d{2}:\d{2}$/.test(s.startTime)) {
                times.add(s.startTime);
            }
        }
    }
    return [...times].slice(0, 8);
}

/** Apply wizard suggestion to daily goal on daily log (optional call after save) */
export async function applyTimetableToDailyGoal(userId) {
    const config = await getStudyJourneyConfig();
    const profile = await StudyJourneyProfile.findOne({ userId })
        .select("weeklyTimetable")
        .lean();
    const suggested = profile?.weeklyTimetable?.suggestedDailyMcq;
    if (!suggested) return null;

    const { getOrCreateDailyLog, ensureStudyProfile } = await import("./studyJourneyService.js");
    const { profile: p } = await ensureStudyProfile(userId);
    const log = await getOrCreateDailyLog(userId, p, config);

    const StudyDailyLog = (await import("../../models/StudyDailyLog.js")).default;
    await StudyDailyLog.updateOne(
        { userId, dateKey: log.dateKey },
        { $set: { dailyGoal: suggested } }
    );

    return { dailyGoal: suggested };
}

export async function getTodayTimetablePlan(userId) {
    const data = await getTimetable(userId);
    if (data.disabled) return null;
    return data.today;
}
