import User from "../../models/userModel.js";
import WalletTransaction from "../../models/transactionModel.js";
import StudyDailyLog from "../../models/StudyDailyLog.js";
import StudySquad from "../../models/StudySquad.js";
import redis, { isRedisReady } from "../../config/redis.js";
import { getStudyJourneyConfig, logStudyJourneyEvent } from "./studyJourneyConfigService.js";
import { todayIST, randomInt, currentHourKeyIST } from "./studyJourneyUtils.js";

async function creditSilver(userId, amount, source, description) {
    const silver = Math.max(0, Math.floor(Number(amount) || 0));
    if (silver <= 0) return 0;

    const updated = await User.findByIdAndUpdate(
        userId,
        { $inc: { silverBalance: silver } },
        { new: true, select: "silverBalance" }
    ).lean();

    try {
        await WalletTransaction.create({
            userId,
            type: "credit",
            amount: silver,
            unit: "silver",
            description,
            source,
        });
    } catch { /* non-fatal */ }

    return updated?.silverBalance ?? 0;
}

export async function debitSilver(userId, amount, source, description) {
    const silver = Math.max(0, Math.floor(Number(amount) || 0));
    if (silver <= 0) return { ok: true, silverBalance: 0 };

    const user = await User.findById(userId).select("silverBalance").lean();
    const balance = user?.silverBalance || 0;
    if (balance < silver) {
        return { error: "Not enough Silver.", needsSilver: silver, silverBalance: balance };
    }

    const updated = await User.findByIdAndUpdate(
        userId,
        { $inc: { silverBalance: -silver } },
        { new: true, select: "silverBalance" }
    ).lean();

    try {
        await WalletTransaction.create({
            userId,
            type: "debit",
            amount: silver,
            unit: "silver",
            description,
            source,
        });
    } catch { /* non-fatal */ }

    return { ok: true, silverBalance: updated?.silverBalance ?? 0, debited: silver };
}

export async function claimLootBox(userId) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled || !config.features.lootBox) {
        return { error: "Loot box is disabled." };
    }

    const dateKey = todayIST();
    const log = await StudyDailyLog.findOne({ userId, dateKey }).lean();
    if (!log) return { error: "No activity today yet." };
    if (log.lootClaimed) return { error: "Loot box already claimed today." };

    const required = config.lootBox?.mcqRequired ?? 10;
    if ((log.mcqDone || 0) < required) {
        return { error: `Complete ${required} MCQ first.`, remaining: required - (log.mcqDone || 0) };
    }

    const silver = randomInt(config.lootBox.minSilver, config.lootBox.maxSilver);
    await StudyDailyLog.updateOne({ userId, dateKey }, { $set: { lootClaimed: true } });
    const balance = await creditSilver(userId, silver, "study_journey_loot", "Study Journey daily loot box");

    await logStudyJourneyEvent(userId, "loot_claimed", { payload: { silver } });
    return { silver, silverBalance: balance, claimed: true };
}

export async function claimSpinReward(userId, watchedAd = false) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled || !config.features.spinWheel) {
        return { error: "Spin wheel is disabled." };
    }
    if (config.ads.rewardedSpinEnabled && !watchedAd) {
        return { error: "Watch rewarded ad to spin." };
    }

    const dateKey = todayIST();
    const log = await StudyDailyLog.findOne({ userId, dateKey }).lean();
    if (log?.spinClaimed) return { error: "Spin already used today." };

    const silver = randomInt(config.spinWheel.minSilver, config.spinWheel.maxSilver);
    await StudyDailyLog.findOneAndUpdate(
        { userId, dateKey },
        { $set: { spinClaimed: true } },
        { upsert: true }
    );
    const balance = await creditSilver(userId, silver, "study_journey_spin", "Study Journey spin wheel");

    await logStudyJourneyEvent(userId, "spin_claimed", { payload: { silver, watchedAd } });
    return { silver, silverBalance: balance, claimed: true };
}

export async function claimExamBoostReward(userId, watchedAd = false) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled) {
        return { error: "Study Journey is disabled." };
    }
    if (config.ads?.rewardedExamBoostEnabled && !watchedAd) {
        return { error: "Watch rewarded ad for exam boost." };
    }

    const dateKey = todayIST();
    const log = await StudyDailyLog.findOne({ userId, dateKey }).lean();
    if (log?.examBoostClaimed) {
        return { error: "Exam boost already used today." };
    }

    const mcqBonus = Math.min(20, Math.max(1, config.examBoost?.mcqBonus ?? 5));
    const { recordMcqActivity } = await import("./studyJourneyService.js");
    const result = await recordMcqActivity(userId, {
        correct: mcqBonus,
        wrong: 0,
        minutes: 0,
    });

    await StudyDailyLog.updateOne(
        { userId, dateKey },
        { $set: { examBoostClaimed: true } },
        { upsert: true }
    );

    await logStudyJourneyEvent(userId, "exam_boost_ad", {
        payload: { mcqBonus, watchedAd },
    });

    return {
        mcqAdded: mcqBonus,
        mcqDone: result.log?.mcqDone,
        goalMet: result.goalMet,
        claimed: true,
    };
}

export async function rescueStreak(userId) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled || !config.features.rescuePush) {
        return { error: "Rescue mode disabled." };
    }

    const dateKey = todayIST();
    let log = await StudyDailyLog.findOne({ userId, dateKey }).lean();
    if (log?.rescueUsed) return { error: "Rescue already used today." };

    const result = await import("./studyJourneyService.js").then((m) =>
        m.recordMcqActivity(userId, { correct: 3, wrong: 2, minutes: 5 })
    );

    await StudyDailyLog.updateOne(
        { userId, dateKey },
        { $set: { rescueUsed: true } },
        { upsert: true }
    );

    await logStudyJourneyEvent(userId, "rescue_used", {});
    return { rescued: true, log: result.log };
}

export async function awardHourlySprintBonus(userId) {
    const config = await getStudyJourneyConfig();
    const silver = config.hourlySprint?.topRewardSilver ?? 15;
    const hourKey = currentHourKeyIST();
    const rewardKey = `sj_sprint_reward:${userId}:${hourKey}`;

    if (isRedisReady()) {
        const claimed = await redis.get(rewardKey);
        if (claimed) return { error: "Hourly sprint reward already claimed this hour." };
    }

    const balance = await creditSilver(userId, silver, "study_journey_sprint", "Hourly sprint #1 bonus");
    if (isRedisReady()) {
        await redis.set(rewardKey, "1", "EX", 7200);
    }
    await logStudyJourneyEvent(userId, "sprint_bonus", { payload: { silver, hourKey } });
    return { silver, silverBalance: balance };
}

export async function awardSquadVictory(squadId, battleId) {
    const config = await getStudyJourneyConfig();
    const squad = await StudySquad.findById(squadId).select("memberIds examSlug").lean();
    if (!squad) return;

    const silver = config.squadBattles?.winSilverPerMember ?? 12;
    for (const memberId of squad.memberIds || []) {
        await creditSilver(memberId, silver, "study_journey_squad", "Squad battle victory");
        await logStudyJourneyEvent(memberId, "squad_battle_won", {
            examSlug: squad.examSlug,
            payload: { battleId, squadId, silver },
        });
    }
}
