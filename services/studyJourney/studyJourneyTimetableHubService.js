import User from "../../models/userModel.js";
import StudyDailyLog from "../../models/StudyDailyLog.js";
import StudyGroup from "../../models/StudyGroup.js";
import StudyJourneyProfile from "../../models/StudyJourneyProfile.js";
import { getStudyJourneyConfig } from "./studyJourneyConfigService.js";
import { ensureStudyProfile, getFriendsActivity } from "./studyJourneyService.js";
import { getTimetable, saveTimetable } from "./studyJourneyTimetableService.js";
import { debitSilver } from "./studyJourneyRewardService.js";
import { bandLabel, examSlugFromTargetExams, todayDayKeyIST, todayIST } from "./studyJourneyUtils.js";

function guideMessage(subject, friendsDone) {
    const name = subject?.name || "Study";
    const min = subject?.minutes || 60;
    const time = subject?.startTime ? ` at ${subject.startTime}` : "";
    const social =
        friendsDone > 0
            ? `${friendsDone} friend${friendsDone > 1 ? "s" : ""} already finished today — don't scroll Reels, it's ${name} time!`
            : "Your study slot is now — put WhatsApp on mute and start.";
    return {
        title: `📚 ${name} time${time}`,
        body: `${min} min planned · ${social}`,
        channel: "whatsapp_style",
    };
}

function scoreDay(log) {
    const mcq = log?.mcqDone || 0;
    const mins = log?.studyMinutes || 0;
    const goalBonus = log?.goalMet ? 20 : 0;
    return mcq * 2 + mins + goalBonus;
}

function isOnlineLastActive(lastActive) {
    if (!lastActive) return false;
    return Date.now() - new Date(lastActive).getTime() < 5 * 60 * 1000;
}

/** Live timetables from same exam + skill band (All-India cohort studying today). */
async function buildLiveCohortTimetables(userId, examSlug, band) {
    const todayKey = todayDayKeyIST();
    const dateKey = todayIST();

    const profiles = await StudyJourneyProfile.find({
        userId: { $ne: userId },
        primaryExamSlug: examSlug,
        skillBand: band,
        "weeklyTimetable.completed": true,
    })
        .select("userId weeklyTimetable")
        .limit(80)
        .lean();

    const totalWithPlan = profiles.length;
    if (!totalWithPlan) {
        return {
            examSlug,
            bandLabel: bandLabel(band),
            todayKey,
            totalWithPlan: 0,
            studyingLive: 0,
            popularSubjects: [],
            students: [],
        };
    }

    const ids = profiles.map((p) => p.userId);
    const [users, logs] = await Promise.all([
        User.find({ _id: { $in: ids } }).select("name photoUrl userId lastActive").lean(),
        StudyDailyLog.find({ userId: { $in: ids }, dateKey })
            .select("userId mcqDone goalMet studyMinutes")
            .lean(),
    ]);

    const uMap = new Map(users.map((u) => [String(u._id), u]));
    const logMap = new Map(logs.map((l) => [String(l.userId), l]));
    const subjectPop = new Map();

    const students = [];
    for (const prof of profiles) {
        const row = prof.weeklyTimetable?.days?.find((d) => d.dayKey === todayKey);
        if (!row?.active || !row.subjects?.length) continue;

        const u = uMap.get(String(prof.userId));
        const log = logMap.get(String(prof.userId));
        const subjects = row.subjects.slice(0, 5).map((s) => {
            const name = s.name || "Study";
            subjectPop.set(name, (subjectPop.get(name) || 0) + 1);
            return {
                name,
                minutes: s.minutes || 60,
                startTime: s.startTime || "",
            };
        });
        const totalMinutes = subjects.reduce((sum, s) => sum + (s.minutes || 0), 0);

        students.push({
            _id: prof.userId,
            name: u?.name || "Student",
            photoUrl: u?.photoUrl || "",
            isOnline: isOnlineLastActive(u?.lastActive),
            subjects,
            totalMinutes,
            mcqToday: log?.mcqDone || 0,
            studyMinutes: log?.studyMinutes || 0,
            goalMet: !!log?.goalMet,
        });
    }

    students.sort((a, b) => (b.mcqToday || 0) - (a.mcqToday || 0) || b.totalMinutes - a.totalMinutes);

    const popularSubjects = [...subjectPop.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([name, count]) => ({ name, count }));

    return {
        examSlug,
        bandLabel: bandLabel(band),
        todayKey,
        dayLabel: todayKey.charAt(0).toUpperCase() + todayKey.slice(1),
        totalWithPlan,
        studyingLive: students.filter((s) => s.isOnline || s.mcqToday > 0).length,
        popularSubjects,
        students: students.slice(0, 15),
    };
}

export async function getTimetableHub(userId) {
    const config = await getStudyJourneyConfig();
    const { profile, user } = await ensureStudyProfile(userId);
    const examSlug = profile?.primaryExamSlug || examSlugFromTargetExams(user?.targetExams) || "general";
    const band = profile?.skillBand || "starter";

    const liveTimetables = await buildLiveCohortTimetables(userId, examSlug, band);

    const timetable = await getTimetable(userId);
    if (timetable.disabled) return { disabled: true, liveTimetables };
    const dateKey = todayIST();

    const myLog = await StudyDailyLog.findOne({ userId, dateKey })
        .select("mcqDone mcqCorrect mcqWrong studyMinutes dailyGoal goalMet marksLostEquiv marksRecoveredEquiv")
        .lean();

    const friends = await getFriendsActivity(userId);
    const friendsDone = friends.filter((f) => f.goalMet || f.mcqToday >= 10);
    const friendsPending = friends.filter((f) => !f.goalMet && f.mcqToday < 10);

    const cohortLogs = await StudyDailyLog.find({
        dateKey,
        examSlug,
        skillBand: band,
        mcqDone: { $gt: 0 },
    })
        .select("userId mcqDone studyMinutes goalMet marksRecoveredEquiv marksLostEquiv")
        .sort({ mcqDone: -1 })
        .limit(50)
        .lean();

    const cohortUserIds = cohortLogs.map((l) => l.userId);
    const cohortUsers = cohortUserIds.length
        ? await User.find({ _id: { $in: cohortUserIds } }).select("name photoUrl userId").lean()
        : [];
    const uMap = new Map(cohortUsers.map((u) => [String(u._id), u]));

    const indiaBoard = cohortLogs.slice(0, 10).map((log, i) => {
        const u = uMap.get(String(log.userId));
        const isMe = String(log.userId) === String(userId);
        return {
            rank: i + 1,
            _id: log.userId,
            name: isMe ? "You" : (u?.name || "Student"),
            photoUrl: u?.photoUrl || "",
            mcqToday: log.mcqDone || 0,
            studyMinutes: log.studyMinutes || 0,
            goalMet: !!log.goalMet,
            isMe,
            score: scoreDay(log),
        };
    });

    const myRankIdx = indiaBoard.findIndex((r) => r.isMe);
    const myRank = myRankIdx >= 0 ? myRankIdx + 1 : null;
    const dailyWinner = indiaBoard[0] || null;

    const losers = indiaBoard.filter((r) => !r.goalMet && r.mcqToday > 0).slice(-3);

    const editCount = profile?.timetableEditCount || 0;
    const freeEdits = config.timetableWizard?.freeEdits ?? 1;
    const editSilverCost = config.timetableWizard?.editSilverCost ?? 5;
    const editsRemainingFree = Math.max(0, freeEdits - editCount);

    let personalGroup = null;
    if (profile?.personalStudyGroupId) {
        const g = await StudyGroup.findById(profile.personalStudyGroupId)
            .select("name memberIds memberSnapshots createdBy")
            .lean();
        if (g) {
            personalGroup = {
                _id: g._id,
                name: g.name,
                memberCount: g.memberIds?.length || 0,
                members: (g.memberSnapshots || []).slice(0, 8),
            };
        }
    }

    const todaySubjects = timetable.today?.subjects || [];
    const guideSlots = todaySubjects.map((s) => ({
        subject: s.name,
        minutes: s.minutes,
        startTime: s.startTime || "",
        ...guideMessage(s, friendsDone.length),
    }));

    if (!guideSlots.length && timetable.today?.active) {
        guideSlots.push({
            subject: "Daily goal",
            minutes: timetable.today?.totalMinutes || 0,
            startTime: "",
            title: "📖 Study time now",
            body: friendsDone.length
                ? `${friendsDone.length} friends already studied — open a mock before Instagram!`
                : "Start today's MCQ goal — every mock counts automatically.",
            channel: "whatsapp_style",
        });
    }

    return {
        disabled: false,
        timetable,
        guide: {
            headline: "Remember like WhatsApp — this is YOUR study time",
            slots: guideSlots,
            tips: [
                "Mute Reels 25 min → one subject block = real progress.",
                "Friends who finished today show below — match them, don't scroll.",
                "All-India board = same exam + your level only (fair data).",
            ],
        },
        friendsDone,
        friendsPending,
        tracking: {
            myMcq: myLog?.mcqDone || 0,
            myGoal: myLog?.dailyGoal || timetable.suggestedDailyMcq || 50,
            myMinutes: myLog?.studyMinutes || 0,
            goalMet: !!myLog?.goalMet,
            marksRecovered: myLog?.marksRecoveredEquiv || 0,
            marksLost: myLog?.marksLostEquiv || 0,
            profileImpactNote: myLog?.goalMet
                ? "Winner path: marks recovered on profile today."
                : "Miss daily goal → marks lost shows beside profile stats until you catch up.",
        },
        dailyWinner: dailyWinner
            ? {
                ...dailyWinner,
                message: `${dailyWinner.name} leads today in ${bandLabel(band)} (${examSlug.replace(/_/g, " ")})`,
            }
            : null,
        myDailyRank: myRank,
        dailyLosers: losers.map((l) => ({
            ...l,
            marksLost: cohortLogs.find((c) => String(c.userId) === String(l._id))?.marksLostEquiv || 0,
            note: "Did not hit daily goal — marks lost on profile",
        })),
        indiaStats: {
            examSlug,
            bandLabel: bandLabel(band),
            activeToday: cohortLogs.length,
            studyingNow: cohortLogs.filter((l) => (l.mcqDone || 0) > 0).length,
            board: indiaBoard,
        },
        editPricing: {
            editCount,
            freeEdits,
            editsRemainingFree,
            silverCost: editSilverCost,
            nextEditFree: editsRemainingFree > 0,
            message:
                editsRemainingFree > 0
                    ? "First timetable setup is free. You have free edit(s) left."
                    : `Timetable changes cost ${editSilverCost} Silver (keeps spam edits away).`,
        },
        personalGroup,
        liveTimetables,
    };
}

export async function saveTimetableWithPricing(userId, payload = {}) {
    const config = await getStudyJourneyConfig();
    const profile = await StudyJourneyProfile.findOne({ userId })
        .select("weeklyTimetable timetableEditCount")
        .lean();

    const editCount = profile?.timetableEditCount || 0;
    const freeEdits = config.timetableWizard?.freeEdits ?? 1;
    const editSilverCost = config.timetableWizard?.editSilverCost ?? 5;
    const hadPlan = !!profile?.weeklyTimetable?.completed;

    if (hadPlan && editCount >= freeEdits) {
        const debit = await debitSilver(
            userId,
            editSilverCost,
            "study_journey_timetable_edit",
            "Study Journey timetable update"
        );
        if (debit.error) {
            return {
                error: debit.error,
                needsSilver: debit.needsSilver,
                silverBalance: debit.silverBalance,
            };
        }
    }

    const result = await saveTimetable(userId, payload);
    if (result.error) return result;

    await StudyJourneyProfile.updateOne(
        { userId },
        { $inc: { timetableEditCount: 1 } }
    );

    return {
        ...result,
        chargedSilver: hadPlan && editCount >= freeEdits ? editSilverCost : 0,
    };
}

export async function createPersonalStudyGroup(userId, { name, memberIds = [] } = {}) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled) return { error: "Study Journey disabled." };

    const user = await User.findById(userId).select("name photoUrl userId").lean();
    if (!user) return { error: "User not found." };

    const groupName = String(name || "").trim().slice(0, 60);
    if (groupName.length < 3) return { error: "Group name at least 3 characters." };

    const ids = [...new Set([String(userId), ...(memberIds || []).map(String)])].slice(0, 20);
    const members = await User.find({ _id: { $in: ids } }).select("name photoUrl userId").lean();
    const snapshots = members.map((m) => ({
        _id: m._id,
        name: m.name || "Student",
        photoUrl: m.photoUrl || "",
        userId: m.userId || "",
    }));

    const group = await StudyGroup.create({
        name: groupName,
        createdBy: {
            _id: user._id,
            name: user.name || "Student",
            photoUrl: user.photoUrl || "",
            userId: user.userId || "",
        },
        memberIds: ids,
        memberSnapshots: snapshots,
    });

    await StudyJourneyProfile.updateOne(
        { userId },
        { $set: { personalStudyGroupId: group._id } },
        { upsert: true }
    );

    return {
        group: {
            _id: group._id,
            name: group.name,
            memberCount: group.memberIds.length,
            members: snapshots,
        },
    };
}
