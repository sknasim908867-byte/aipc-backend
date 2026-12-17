import User from "../../models/userModel.js";
import StudySquad from "../../models/StudySquad.js";
import StudySquadBattle from "../../models/StudySquadBattle.js";
import StudyDailyLog from "../../models/StudyDailyLog.js";
import { getStudyJourneyConfig, logStudyJourneyEvent } from "./studyJourneyConfigService.js";
import { ensureStudyProfile } from "./studyJourneyService.js";
import { examSlugFromTargetExams, todayIST } from "./studyJourneyUtils.js";
import { awardSquadVictory } from "./studyJourneyRewardService.js";

async function enrichSquad(squad) {
    if (!squad) return null;
    const ids = squad.memberIds || [];
    const users = await User.find({ _id: { $in: ids } })
        .select("name photoUrl userId")
        .lean();
    const uMap = new Map(users.map((u) => [String(u._id), u]));
    return {
        ...squad,
        members: ids.map((id) => uMap.get(String(id))).filter(Boolean),
        isLeader: false,
    };
}

export async function getMySquad(userId) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled || !config.features.squadBattles) {
        return { disabled: true };
    }

    const squad = await StudySquad.findOne({ memberIds: userId }).lean();
    if (!squad) return { squad: null };

    const enriched = await enrichSquad(squad);
    enriched.isLeader = String(squad.leaderId) === String(userId);

    let battle = null;
    if (squad.activeBattleId) {
        battle = await StudySquadBattle.findById(squad.activeBattleId).lean();
        if (battle) {
            const opponentId = String(battle.squadAId) === String(squad._id)
                ? battle.squadBId
                : battle.squadAId;
            const opponent = await StudySquad.findById(opponentId).select("name memberIds").lean();
            const isA = String(battle.squadAId) === String(squad._id);
            battle = {
                ...battle,
                myMcq: isA ? battle.squadAMcq : battle.squadBMcq,
                theirMcq: isA ? battle.squadBMcq : battle.squadAMcq,
                opponentName: opponent?.name || "Rival Squad",
                endsAt: battle.endsAt,
            };
        }
    }

    return { squad: enriched, battle };
}

export async function createSquad(userId, { name, memberIds = [] } = {}) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled || !config.features.squadBattles) {
        return { error: "Squad battles are disabled." };
    }

    const existing = await StudySquad.findOne({ memberIds: userId }).lean();
    if (existing) return { error: "You are already in a squad." };

    const { profile, user } = await ensureStudyProfile(userId);
    const exam = profile.primaryExamSlug || "general";
    const maxMembers = config.squadBattles?.maxMembers ?? 4;

    const leader = await User.findById(userId).select("following targetExams").lean();
    const following = new Set((leader?.following || []).map(String));
    const uniqueMembers = [userId, ...memberIds]
        .map(String)
        .filter((id, i, arr) => arr.indexOf(id) === i)
        .slice(0, maxMembers);

    for (const mid of uniqueMembers) {
        if (mid === String(userId)) continue;
        if (!following.has(mid)) return { error: "Squad members must be friends you follow." };
        const m = await User.findById(mid).select("targetExams").lean();
        const mExam = examSlugFromTargetExams(m?.targetExams);
        if (mExam !== exam && mExam !== "general" && exam !== "general") {
            return { error: "All squad members must share the same exam cohort." };
        }
    }

    const squad = await StudySquad.create({
        name: String(name || `${user?.name || "Study"} Squad`).slice(0, 40),
        leaderId: userId,
        memberIds: uniqueMembers,
        examSlug: exam,
        skillBand: profile.skillBand || "starter",
        status: "idle",
    });

    await logStudyJourneyEvent(userId, "squad_created", {
        examSlug: exam,
        skillBand: profile.skillBand,
        payload: { squadId: squad._id, size: uniqueMembers.length },
    });

    return { squad: await enrichSquad(squad.toObject()) };
}

export async function startSquadMatchmaking(userId) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled || !config.features.squadBattles) {
        return { error: "Squad battles are disabled." };
    }

    const squad = await StudySquad.findOne({ leaderId: userId });
    if (!squad) return { error: "Create a squad first (you must be leader)." };
    if (squad.status === "in_battle") return { error: "Squad is already in battle." };
    if ((squad.memberIds || []).length < 2) {
        return { error: "Need at least 2 members to battle." };
    }

    squad.status = "searching";
    await squad.save();

    const opponent = await StudySquad.findOne({
        _id: { $ne: squad._id },
        examSlug: squad.examSlug,
        skillBand: squad.skillBand,
        status: "searching",
        memberIds: { $ne: userId },
    }).sort({ updatedAt: 1 });

    if (!opponent) {
        return { searching: true, squad: await enrichSquad(squad.toObject()) };
    }

    const hours = config.squadBattles?.battleHours ?? 24;
    const battle = await StudySquadBattle.create({
        squadAId: squad._id,
        squadBId: opponent._id,
        examSlug: squad.examSlug,
        skillBand: squad.skillBand,
        targetMcqPerMember: config.squadBattles?.targetMcqPerMember ?? 25,
        endsAt: new Date(Date.now() + hours * 3600000),
    });

    for (const s of [squad, opponent]) {
        s.status = "in_battle";
        s.activeBattleId = battle._id;
        await s.save();
    }

    await logStudyJourneyEvent(userId, "squad_battle_started", {
        examSlug: squad.examSlug,
        payload: { battleId: battle._id, opponentSquadId: opponent._id },
    });

    return { battle: battle.toObject(), squad: await enrichSquad(squad.toObject()) };
}

async function finalizeBattleIfNeeded(battle) {
    if (!battle || battle.status !== "active") return battle;
    if (battle.endsAt > new Date()) return battle;

    battle.status = "completed";
    if (battle.squadAMcq > battle.squadBMcq) battle.winnerSquadId = battle.squadAId;
    else if (battle.squadBMcq > battle.squadAMcq) battle.winnerSquadId = battle.squadBId;
    else battle.winnerSquadId = null;

    await battle.save();

    await StudySquad.updateMany(
        { _id: { $in: [battle.squadAId, battle.squadBId] } },
        { $set: { status: "idle", activeBattleId: null } }
    );

    if (battle.winnerSquadId && !battle.rewardsPaid) {
        await awardSquadVictory(battle.winnerSquadId, battle._id);
        battle.rewardsPaid = true;
        await battle.save();
    }

    return battle;
}

export async function syncSquadBattleProgress(userId, mcqAdded) {
    if (mcqAdded <= 0) return;
    const config = await getStudyJourneyConfig();
    if (!config.enabled || !config.features.squadBattles) return;

    const squad = await StudySquad.findOne({ memberIds: userId, status: "in_battle" }).lean();
    if (!squad?.activeBattleId) return;

    let battle = await StudySquadBattle.findById(squad.activeBattleId);
    if (!battle || battle.status !== "active") return;

    const dateKey = todayIST();
    const log = await StudyDailyLog.findOne({ userId, dateKey }).select("mcqDone").lean();
    const memberToday = log?.mcqDone || 0;

    const squadDoc = await StudySquad.findById(squad._id);
    const memberIds = (squadDoc.memberIds || []).map(String);
    const logs = await StudyDailyLog.find({
        userId: { $in: memberIds },
        dateKey,
    }).select("userId mcqDone").lean();

    const totalA = await sumSquadMcq(battle.squadAId, logs);
    const totalB = await sumSquadMcq(battle.squadBId, logs);

    battle.squadAMcq = totalA;
    battle.squadBMcq = totalB;
    await battle.save();

    await finalizeBattleIfNeeded(battle);
}

async function sumSquadMcq(squadId, logs) {
    const squad = await StudySquad.findById(squadId).select("memberIds").lean();
    if (!squad) return 0;
    const ids = new Set((squad.memberIds || []).map(String));
    return logs.reduce((sum, l) => (ids.has(String(l.userId)) ? sum + (l.mcqDone || 0) : sum), 0);
}

export async function leaveSquad(userId) {
    const squad = await StudySquad.findOne({ memberIds: userId });
    if (!squad) return { error: "Not in a squad." };
    if (squad.status === "in_battle") return { error: "Cannot leave during an active battle." };

    squad.memberIds = squad.memberIds.filter((id) => String(id) !== String(userId));
    if (!squad.memberIds.length) {
        await squad.deleteOne();
        return { left: true, dissolved: true };
    }
    if (String(squad.leaderId) === String(userId)) {
        squad.leaderId = squad.memberIds[0];
    }
    squad.status = "idle";
    await squad.save();
    return { left: true };
}
