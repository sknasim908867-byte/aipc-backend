import User from "../../models/userModel.js";
import StudyDuel from "../../models/StudyDuel.js";
import StudyDailyLog from "../../models/StudyDailyLog.js";
import { getStudyJourneyConfig, logStudyJourneyEvent } from "./studyJourneyConfigService.js";
import { ensureStudyProfile } from "./studyJourneyService.js";
import { examSlugFromTargetExams, todayIST } from "./studyJourneyUtils.js";

export async function createDuel(challengerId, opponentId, { targetMcq, message } = {}) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled || !config.features.friendDuels) {
        return { error: "Friend duels are disabled." };
    }

    const [challenger, opponent] = await Promise.all([
        User.findById(challengerId).select("following blockedUsers targetExams name").lean(),
        User.findById(opponentId).select("blockedUsers targetExams name").lean(),
    ]);

    if (!opponent) return { error: "Opponent not found." };
    if (!(challenger?.following || []).some((id) => String(id) === String(opponentId))) {
        return { error: "You can only duel friends you follow." };
    }
    if ((challenger?.blockedUsers || []).includes(String(opponentId))) {
        return { error: "Cannot duel this user." };
    }

    const chExam = examSlugFromTargetExams(challenger.targetExams);
    const opExam = examSlugFromTargetExams(opponent.targetExams);
    const duelExam =
        chExam !== "general" ? chExam :
        opExam !== "general" ? opExam :
        "general";

    const existing = await StudyDuel.findOne({
        $or: [
            { challengerId, opponentId, status: { $in: ["pending", "active"] } },
            { challengerId: opponentId, opponentId: challengerId, status: { $in: ["pending", "active"] } },
        ],
    }).lean();
    if (existing) return { error: "An active duel already exists.", duel: existing };

    const hours = config.duelDurationHours || 24;
    const expiresAt = new Date(Date.now() + hours * 3600000);
    const duel = await StudyDuel.create({
        challengerId,
        opponentId,
        examSlug: duelExam,
        status: "pending",
        targetMcq: Math.min(200, Math.max(5, Number(targetMcq) || 30)),
        expiresAt,
        message: String(message || "").slice(0, 200),
    });

    await logStudyJourneyEvent(challengerId, "duel_created", {
        examSlug: duelExam,
        payload: { duelId: duel._id, opponentId },
    });

    return { duel: duel.toObject() };
}

export async function respondDuel(userId, duelId, accept) {
    const duel = await StudyDuel.findById(duelId);
    if (!duel) return { error: "Duel not found." };
    if (String(duel.opponentId) !== String(userId)) return { error: "Not your duel." };
    if (duel.status !== "pending") return { error: "Duel already resolved." };
    if (duel.expiresAt < new Date()) {
        duel.status = "expired";
        await duel.save();
        return { error: "Duel expired." };
    }

    duel.status = accept ? "active" : "declined";
    await duel.save();
    await logStudyJourneyEvent(userId, accept ? "duel_accepted" : "duel_declined", {
        payload: { duelId },
    });
    return { duel: duel.toObject() };
}

async function syncDuelScores(duel) {
    const dateKey = todayIST();
    const [cLog, oLog] = await Promise.all([
        StudyDailyLog.findOne({ userId: duel.challengerId, dateKey }).select("mcqDone").lean(),
        StudyDailyLog.findOne({ userId: duel.opponentId, dateKey }).select("mcqDone").lean(),
    ]);
    duel.challengerMcq = cLog?.mcqDone || 0;
    duel.opponentMcq = oLog?.mcqDone || 0;

    if (duel.status === "active") {
        const target = duel.targetMcq || 30;
        if (duel.challengerMcq >= target || duel.opponentMcq >= target) {
            duel.status = "completed";
            if (duel.challengerMcq > duel.opponentMcq) duel.winnerId = duel.challengerId;
            else if (duel.opponentMcq > duel.challengerMcq) duel.winnerId = duel.opponentId;
            else duel.winnerId = null;
        }
    }
    if (duel.expiresAt < new Date() && duel.status === "active") {
        duel.status = "completed";
        if (duel.challengerMcq > duel.opponentMcq) duel.winnerId = duel.challengerId;
        else if (duel.opponentMcq > duel.challengerMcq) duel.winnerId = duel.opponentId;
    }
    await duel.save();
    return duel;
}

export async function getMyDuels(userId) {
    const duels = await StudyDuel.find({
        $or: [{ challengerId: userId }, { opponentId: userId }],
        status: { $in: ["pending", "active", "completed"] },
    })
        .sort({ createdAt: -1 })
        .limit(30)
        .lean();

    const userIds = [...new Set(duels.flatMap((d) => [d.challengerId, d.opponentId]))];
    const users = await User.find({ _id: { $in: userIds } }).select("name photoUrl userId").lean();
    const uMap = new Map(users.map((u) => [String(u._id), u]));

    const enriched = [];
    for (const d of duels) {
        await syncDuelScores(await StudyDuel.findById(d._id));
        const fresh = await StudyDuel.findById(d._id).lean();
        enriched.push({
            ...fresh,
            challenger: uMap.get(String(fresh.challengerId)),
            opponent: uMap.get(String(fresh.opponentId)),
            isChallenger: String(fresh.challengerId) === String(userId),
        });
    }
    return enriched;
}

export async function creditDuelProgress(userId, mcqAdded) {
    if (mcqAdded <= 0) return;
    const active = await StudyDuel.find({
        status: "active",
        $or: [{ challengerId: userId }, { opponentId: userId }],
    });
    for (const duel of active) {
        await syncDuelScores(duel);
    }
}
