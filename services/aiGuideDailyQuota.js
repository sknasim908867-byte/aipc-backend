/**
 * Daily App Guide LLM quota: 10 free waterfall calls per IST calendar day, then 2 Silver per call.
 */
import {
    JinnEconomyError,
    assertGuideLlmBudget,
    getAiGuideIstYmd,
    getDailyLlmFreeRemaining as getJinnDailyLlmFreeRemaining,
    recordGuideLlmConsumption,
    rollbackGuideLlmConsumption,
} from "./jinnEconomyService.js";

export function resetAiGuideDailyIfNeeded(u) {
    const ymd = getAiGuideIstYmd();
    const cur = String(u.aiGuideDailyYmd || "").trim();
    if (cur !== ymd) {
        u.aiGuideDailyYmd = ymd;
        u.aiGuideDailyLlmCalls = 0;
    }
}

/**
 * Security audit line before returning AI guide responses (paid tier deducts 2 Silver server-side).
 * @param {import('express').Request} req
 * @param {{ dailyAiUsesAfter?: number, isFree?: boolean } | null | undefined} audit
 */
export function logAiWalletAuditBeforeRes(req, audit) {
    if (!audit || typeof audit.dailyAiUsesAfter !== "number") return;
    const uid = req.user?._id ?? req.user?.id;
    const isFree = Boolean(audit.isFree);
    console.log(
        `[AI-WALLET-AUDIT] User: ${uid} | Daily AI Uses: ${audit.dailyAiUsesAfter} | Action: ${isFree ? "FREE" : "PAID (Deducted 2 Silver)"}`
    );
}

export class AppGuideQuotaError extends Error {
    constructor(message = "Insufficient Silver Coins", code = "AI_GUIDE_DAILY_QUOTA") {
        super(message);
        this.name = "AppGuideQuotaError";
        this.statusCode = 400;
        this.code = code;
    }
}

export async function assertAppGuideLlmBudget(userId) {
    try {
        await assertGuideLlmBudget(userId);
    } catch (error) {
        if (error instanceof JinnEconomyError) {
            const q = new AppGuideQuotaError(error.message, error.code || "AI_GUIDE_DAILY_QUOTA");
            q.statusCode = error.statusCode ?? 400;
            throw q;
        }
        throw error;
    }
}

export async function recordAppGuideLlmConsumption(userId) {
    try {
        return await recordGuideLlmConsumption(userId, "app_guide_llm");
    } catch (error) {
        if (error instanceof JinnEconomyError) {
            const q = new AppGuideQuotaError(error.message, error.code || "AI_GUIDE_DAILY_QUOTA");
            q.statusCode = error.statusCode ?? 400;
            throw q;
        }
        throw error;
    }
}

/** Undo reservation when the LLM pipeline throws after `recordAppGuideLlmConsumption` ran in `beforePaidLlmCall`. */
export async function rollbackAppGuideLlmConsumption(userId, audit) {
    return rollbackGuideLlmConsumption(userId, audit);
}

export async function getDailyLlmFreeRemaining(userId) {
    return getJinnDailyLlmFreeRemaining(userId);
}
