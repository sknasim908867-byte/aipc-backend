import User from "../models/userModel.js";
import Result from "../models/resultModel.js";
import { getAiGuideIstYmd } from "./jinnEconomyService.js";

/**
 * Live aggregates for AIPC Guide omniscient prompt (no secrets).
 * @param {string} userId — Mongo User _id
 * @returns {Promise<object | null>}
 */
export async function buildAppGuideUserDossier(userId) {
    const uid = String(userId || "").trim();
    if (!uid) return null;

    const user = await User.findById(uid)
        .select(
            "name assistantName userPsychology walletBalance silverBalance freePersonalQueries subscriptionPlan subscriptionExp isPremium aiGuideDailyYmd aiGuideDailyLlmCalls preferredTitle preferredLanguage agentActionsEnabled assistantVoice"
        )
        .lean();

    if (!user) return null;

    const recent = await Result.find({ studentId: uid })
        .sort({ submittedAt: -1 })
        .limit(3)
        .select("examTitle score.percentage score.total meta.totalMarks meta.examTitle submittedAt")
        .lean();

    const recentMockScores = recent.map((r) => ({
        title: r.examTitle || r.meta?.examTitle || "Practice",
        percentage: r.score?.percentage,
        totalScore: r.score?.total,
        totalMarks: r.meta?.totalMarks,
        submittedAt: r.submittedAt,
    }));

    const activeSubscriptions = [];
    const expOk = user.subscriptionExp && new Date(user.subscriptionExp) > new Date();
    if (user.isPremium || expOk) {
        activeSubscriptions.push({
            plan: user.subscriptionPlan || "free",
            expiresAt: user.subscriptionExp || null,
        });
    }

    const fq =
        typeof user.freePersonalQueries === "number" && !Number.isNaN(user.freePersonalQueries)
            ? user.freePersonalQueries
            : 10;

    const today = getAiGuideIstYmd();
    let llmToday =
        String(user.aiGuideDailyYmd || "") === today && typeof user.aiGuideDailyLlmCalls === "number"
            ? user.aiGuideDailyLlmCalls
            : 0;

    const pt =
        typeof user.preferredTitle === "string" && user.preferredTitle.trim()
            ? user.preferredTitle.trim()
            : "Sir/Ma'am";

    return {
        name: user.name,
        assistantName: typeof user.assistantName === "string" ? user.assistantName.trim() : "",
        userPsychology: user.userPsychology || {},
        silverCoins: user.silverBalance ?? 0,
        silverBalance: user.silverBalance ?? 0,
        freePersonalQueries: fq,
        dailyLlmCallsToday: llmToday,
        walletBalance: user.walletBalance ?? 0,
        recentMockScores,
        activeSubscriptions,
        preferredTitle: pt,
        preferredLanguage:
            user.preferredLanguage === "Bengali" || user.preferredLanguage === "Hindi"
                ? user.preferredLanguage
                : "English",
        agentActionsEnabled: Boolean(user.agentActionsEnabled),
        assistantVoice:
            typeof user.assistantVoice === "string" && user.assistantVoice.trim()
                ? user.assistantVoice.trim()
                : "default",
    };
}
