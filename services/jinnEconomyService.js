import mongoose from "mongoose";
import User from "../models/userModel.js";
import WalletTransaction from "../models/transactionModel.js";
import {
    getJinnCatalogDefinitions,
    getJinnFeatureDefinition,
    getJinnLaunchPlan,
} from "./jinnFeatureRegistry.js";
import { getTutorEconomyConfig } from "./systemTutorConfig.js";
import { AI_MCQ_MIN_QUESTIONS, AI_MCQ_MAX_QUESTIONS, clampAiMcqQuestionCount } from "../constants/aiMcqLimits.js";

const GUIDE_DAILY_FREE_LIMIT = 10;
/** Paid guide LLM calls after the free tier (11th+ in an IST calendar day). */
const GUIDE_POST_FREE_SILVER_COST = 2;
/** Must match billingController / wallet swap rate (1 Gold ↔ N Silver). */
export const SILVER_PER_GOLD = 10;
const PERSONAL_FREE_DEFAULT = 10;

/**
 * IST (Asia/Kolkata) calendar date YYYY-MM-DD for daily AI guide quota resets.
 */
export function getAiGuideIstYmd() {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).formatToParts(new Date());
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    if (!y || !m || !d) {
        return new Date().toISOString().slice(0, 10);
    }
    return `${y}-${m}-${d}`;
}

const JINN_PROFILE_FIELDS = [
    "silverBalance",
    "goldBalance",
    "freePersonalQueries",
    "aiGuideDailyYmd",
    "aiGuideDailyLlmCalls",
    "agentActionsEnabled",
    "isPremium",
    "isVip",
    "customAiName",
    "preferredLanguage",
].join(" ");

export class JinnEconomyError extends Error {
    constructor(message, { code = "JINN_ECONOMY_ERROR", statusCode = 400 } = {}) {
        super(message);
        this.name = "JinnEconomyError";
        this.code = code;
        this.statusCode = statusCode;
    }
}

function toFiniteNumber(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function getPersonalQueries(userLike) {
    if (typeof userLike?.freePersonalQueries === "number") {
        return Math.max(0, userLike.freePersonalQueries);
    }
    return PERSONAL_FREE_DEFAULT;
}

function getSilver(userLike) {
    return Math.max(0, toFiniteNumber(userLike?.silverBalance, 0));
}

function getGold(userLike) {
    return Math.max(0, toFiniteNumber(userLike?.goldBalance, 0));
}

function getDailyGuideCalls(userLike) {
    const today = getAiGuideIstYmd();
    if (String(userLike?.aiGuideDailyYmd || "") !== today) {
        return 0;
    }
    return Math.max(0, toFiniteNumber(userLike?.aiGuideDailyLlmCalls, 0));
}

function isPremiumUser(userLike) {
    return Boolean(userLike?.isPremium || userLike?.isVip);
}

function buildWalletSnapshot(userLike) {
    return {
        silver: getSilver(userLike),
        gold: getGold(userLike),
        freePersonalQueries: getPersonalQueries(userLike),
        dailyFreeAiRemaining: Math.max(0, GUIDE_DAILY_FREE_LIMIT - getDailyGuideCalls(userLike)),
        agentActionsEnabled: Boolean(userLike?.agentActionsEnabled),
    };
}

async function logJinnTransaction(
    userId,
    featureKey,
    amount,
    description,
    meta = null,
    unit = "Silver"
) {
    if (!userId || !amount || !mongoose.isValidObjectId(String(userId))) return;
    const u = unit === "Gold" ? "Gold" : "Silver";
    try {
        await WalletTransaction.create({
            userId: new mongoose.Types.ObjectId(String(userId)),
            type: featureKey,
            amount,
            unit: u,
            description,
            source: "jinn",
            productId: featureKey,
            meta,
        });
    } catch (error) {
        console.warn("[JinnEconomy] WalletTransaction create failed:", error?.message || error);
    }
}

/** Legacy constant — tutor silver cost is dynamic via {@link getTutorEconomyConfig}. */
export const TUTOR_EXPLAIN_SILVER_COST = 2;
/** Paid tutor fallback when silver balance is insufficient (fixed ratio vs legacy UX). */
export const TUTOR_EXPLAIN_GOLD_FALLBACK = 0.2;

/**
 * For tutor/explain cache misses beyond the free daily quota.
 * Tries silver first (amount from SystemConfig), then gold fallback.
 *
 * @param {string} userId
 * @param {string} [featureKey]
 * @param {string} [description]
 * @param {object} [opts]
 * @param {number} [opts.silverCostOverride] - Override the system config silver cost (e.g. for non-English 2× pricing)
 */
export async function reserveTutorExplainPaidCharge(
    userId,
    featureKey = "tutor_explain",
    description = "AI tutor explanation",
    { silverCostOverride } = {}
) {
    const uid = String(userId || "").trim();
    if (!uid) {
        throw new JinnEconomyError("Authentication required.", {
            code: "INSUFFICIENT_SILVER",
            statusCode: 402,
        });
    }

    const { tutorSilverCostPerQuestion } = await getTutorEconomyConfig();
    const baseCost  = Math.max(0, Math.round(Number(tutorSilverCostPerQuestion) || 0));
    // silverCostOverride allows the caller to apply a language multiplier
    const silverCost = (silverCostOverride != null && Number.isFinite(Number(silverCostOverride)))
        ? Math.max(0, Math.round(Number(silverCostOverride)))
        : baseCost;

    if (silverCost <= 0) {
        const user = await getJinnUserSnapshot(uid);
        return {
            chargeType: "none",
            wallet: buildWalletSnapshot(user),
            user,
        };
    }

    const silverCharged = await User.findOneAndUpdate(
        {
            _id: uid,
            $expr: { $gte: [{ $ifNull: ["$silverBalance", 0] }, silverCost] },
        },
        { $inc: { silverBalance: -silverCost } },
        { new: true, select: JINN_PROFILE_FIELDS }
    ).lean();

    if (silverCharged) {
        await logJinnTransaction(uid, featureKey, -silverCost, description, {
            featureKey,
            channel: "tutor_explain_silver",
            silverCost,
        });
        console.log(
            `[GLOBAL-SILVER-AUDIT] Context: JINN_TUTOR (${featureKey}) | User: ${uid} | Deducted: ${silverCost} | Remaining: ${getSilver(silverCharged)}`
        );
        return {
            chargeType: "silver",
            wallet: buildWalletSnapshot(silverCharged),
            user: silverCharged,
        };
    }

    const goldCharged = await User.findOneAndUpdate(
        {
            _id: uid,
            $expr: { $gte: [{ $ifNull: ["$goldBalance", 0] }, TUTOR_EXPLAIN_GOLD_FALLBACK] },
        },
        { $inc: { goldBalance: -TUTOR_EXPLAIN_GOLD_FALLBACK } },
        { new: true, select: JINN_PROFILE_FIELDS }
    ).lean();

    if (goldCharged) {
        await logJinnTransaction(
            uid,
            featureKey,
            -TUTOR_EXPLAIN_GOLD_FALLBACK,
            description,
            {
                featureKey,
                channel: "tutor_explain_gold",
                silverCostAttempted: silverCost,
            },
            "Gold"
        );
        console.log(
            `[GLOBAL-GOLD-AUDIT] Context: JINN_TUTOR (${featureKey}) | User: ${uid} | Deducted: ${TUTOR_EXPLAIN_GOLD_FALLBACK} | Remaining: ${getGold(goldCharged)}`
        );
        return {
            chargeType: "gold",
            wallet: buildWalletSnapshot(goldCharged),
            user: goldCharged,
        };
    }

    throw new JinnEconomyError(
        `You need at least ${silverCost} Silver or ${TUTOR_EXPLAIN_GOLD_FALLBACK} Gold for an AI explanation. Watch a reward ad to earn Silver, or try again tomorrow.`,
        { code: "INSUFFICIENT_SILVER", statusCode: 402 }
    );
}

export async function getJinnUserSnapshot(userId) {
    const user = await User.findById(String(userId)).select(JINN_PROFILE_FIELDS).lean();
    if (!user) {
        throw new JinnEconomyError("User not found.", {
            code: "JINN_USER_NOT_FOUND",
            statusCode: 404,
        });
    }
    return user;
}

export function getDailyLlmFreeRemainingFromUser(userLike) {
    return Math.max(0, GUIDE_DAILY_FREE_LIMIT - getDailyGuideCalls(userLike));
}

export async function getDailyLlmFreeRemaining(userId) {
    const user = await getJinnUserSnapshot(userId);
    return getDailyLlmFreeRemainingFromUser(user);
}

export async function assertGuideLlmBudget(userId) {
    const user = await getJinnUserSnapshot(userId);
    const callsToday = getDailyGuideCalls(user);
    if (callsToday >= GUIDE_DAILY_FREE_LIMIT && getSilver(user) < GUIDE_POST_FREE_SILVER_COST) {
        throw new JinnEconomyError("Insufficient Silver Coins", {
            code: "AI_GUIDE_DAILY_QUOTA",
            statusCode: 400,
        });
    }
}

export async function recordGuideLlmConsumption(userId, featureKey = "app_guide_llm") {
    const uid = String(userId || "").trim();
    if (!uid) return null;

    const today = getAiGuideIstYmd();
    const previous = await User.findOneAndUpdate(
        {
            _id: uid,
            $expr: {
                $or: [
                    { $ne: [{ $ifNull: ["$aiGuideDailyYmd", ""] }, today] },
                    { $lt: [{ $ifNull: ["$aiGuideDailyLlmCalls", 0] }, GUIDE_DAILY_FREE_LIMIT] },
                    { $gte: [{ $ifNull: ["$silverBalance", 0] }, GUIDE_POST_FREE_SILVER_COST] },
                ],
            },
        },
        [
            {
                $set: {
                    _jinnCurrentCalls: {
                        $cond: [
                            { $eq: [{ $ifNull: ["$aiGuideDailyYmd", ""] }, today] },
                            { $ifNull: ["$aiGuideDailyLlmCalls", 0] },
                            0,
                        ],
                    },
                    _jinnCurrentSilver: { $ifNull: ["$silverBalance", 0] },
                },
            },
            {
                $set: {
                    aiGuideDailyYmd: today,
                    aiGuideDailyLlmCalls: { $add: ["$_jinnCurrentCalls", 1] },
                    silverBalance: {
                        $cond: [
                            { $gte: ["$_jinnCurrentCalls", GUIDE_DAILY_FREE_LIMIT] },
                            {
                                $subtract: [
                                    "$_jinnCurrentSilver",
                                    GUIDE_POST_FREE_SILVER_COST,
                                ],
                            },
                            "$_jinnCurrentSilver",
                        ],
                    },
                },
            },
            {
                $unset: ["_jinnCurrentCalls", "_jinnCurrentSilver"],
            },
        ],
        { new: false, select: "aiGuideDailyYmd aiGuideDailyLlmCalls silverBalance" }
    ).lean();

    if (!previous) {
        throw new JinnEconomyError("Insufficient Silver Coins", {
            code: "AI_GUIDE_DAILY_QUOTA",
            statusCode: 400,
        });
    }

    const chargedSilver =
        String(previous.aiGuideDailyYmd || "") === today &&
        toFiniteNumber(previous.aiGuideDailyLlmCalls, 0) >= GUIDE_DAILY_FREE_LIMIT;

    if (chargedSilver) {
        await logJinnTransaction(uid, featureKey, -GUIDE_POST_FREE_SILVER_COST, "Jinn AI guide call", {
            featureKey,
            channel: "guide_daily_meter",
        });
        const remainingEstimate = Math.max(0, toFiniteNumber(previous.silverBalance, 0) - GUIDE_POST_FREE_SILVER_COST);
        console.log(`[GLOBAL-SILVER-AUDIT] Context: AI_GUIDE_LLM | User: ${uid} | Deducted: ${GUIDE_POST_FREE_SILVER_COST} | Remaining: ${remainingEstimate}`);
    }

    const prevYmd = String(previous.aiGuideDailyYmd || "");
    const prevCalls = toFiniteNumber(previous.aiGuideDailyLlmCalls, 0);
    const dailyAiUsesAfter = prevYmd === today ? prevCalls + 1 : 1;

    return {
        chargeType: chargedSilver ? "silver" : "free",
        dailyAiUsesAfter,
        isFree: !chargedSilver,
    };
}

/**
 * Reverts one guide LLM reservation when the paid model call fails after `recordGuideLlmConsumption`.
 * Matches the exact post-increment daily count for safety.
 */
export async function rollbackGuideLlmConsumption(userId, audit) {
    if (!audit || typeof audit.dailyAiUsesAfter !== "number") return null;
    const uid = String(userId || "").trim();
    if (!uid) return null;
    const today = getAiGuideIstYmd();
    const refundSilver = audit.isFree ? 0 : GUIDE_POST_FREE_SILVER_COST;

    const updated = await User.findOneAndUpdate(
        {
            _id: uid,
            aiGuideDailyYmd: today,
            aiGuideDailyLlmCalls: audit.dailyAiUsesAfter,
        },
        {
            $inc: {
                aiGuideDailyLlmCalls: -1,
                ...(refundSilver ? { silverBalance: refundSilver } : {}),
            },
        },
        { new: true, select: "aiGuideDailyLlmCalls silverBalance" }
    ).lean();

    if (updated && refundSilver > 0) {
        await logJinnTransaction(uid, "app_guide_llm", refundSilver, "Jinn AI guide call rollback", {
            featureKey: "app_guide_llm",
            channel: "guide_daily_rollback",
        });
    }

    return updated;
}

export async function reservePersonalStyleCharge(
    userId,
    featureKey,
    {
        silverCost = 1,
        freeField = "freePersonalQueries",
        freeDefault = PERSONAL_FREE_DEFAULT,
        description = "Jinn interaction",
    } = {}
) {
    const uid = String(userId || "").trim();
    if (!uid) {
        throw new JinnEconomyError("Authentication required.", {
            code: "JINN_AUTH_REQUIRED",
            statusCode: 401,
        });
    }

    const previous = await User.findOneAndUpdate(
        {
            _id: uid,
            $expr: {
                $or: [
                    { $gt: [{ $ifNull: [`$${freeField}`, freeDefault] }, 0] },
                    { $gte: [{ $ifNull: ["$silverBalance", 0] }, silverCost] },
                ],
            },
        },
        [
            {
                $set: {
                    [freeField]: {
                        $let: {
                            vars: { currentFree: { $ifNull: [`$${freeField}`, freeDefault] } },
                            in: {
                                $cond: [
                                    { $gt: ["$$currentFree", 0] },
                                    { $subtract: ["$$currentFree", 1] },
                                    "$$currentFree",
                                ],
                            },
                        },
                    },
                    silverBalance: {
                        $let: {
                            vars: {
                                currentFree: { $ifNull: [`$${freeField}`, freeDefault] },
                                currentSilver: { $ifNull: ["$silverBalance", 0] },
                            },
                            in: {
                                $cond: [
                                    { $gt: ["$$currentFree", 0] },
                                    "$$currentSilver",
                                    { $subtract: ["$$currentSilver", silverCost] },
                                ],
                            },
                        },
                    },
                },
            },
        ],
        { new: false, select: `${freeField} silverBalance` }
    ).lean();

    if (!previous) {
        throw new JinnEconomyError("Insufficient Silver Coins for this Jinn action.", {
            code: "JINN_PAYMENT_REQUIRED",
            statusCode: 402,
        });
    }

    const previousFree =
        typeof previous?.[freeField] === "number" ? Math.max(0, previous[freeField]) : freeDefault;
    const chargeType = previousFree > 0 ? "free" : "silver";

    if (chargeType === "silver" && silverCost > 0) {
        await logJinnTransaction(uid, featureKey, -silverCost, description, {
            featureKey,
            channel: "personal_style_charge",
        });
    }

    const user = await getJinnUserSnapshot(uid);
    return {
        chargeType,
        wallet: buildWalletSnapshot(user),
        user,
    };
}

export async function reserveFlatSilverCharge(
    userId,
    featureKey,
    silverCost,
    description = "Jinn paid action"
) {
    const uid = String(userId || "").trim();
    const cost = Math.max(0, Math.trunc(Number(silverCost) || 0));
    if (!uid) {
        throw new JinnEconomyError("Authentication required.", {
            code: "JINN_AUTH_REQUIRED",
            statusCode: 401,
        });
    }

    if (cost === 0) {
        const user = await getJinnUserSnapshot(uid);
        return {
            chargeType: "free",
            wallet: buildWalletSnapshot(user),
            user,
        };
    }

    const charged = await User.findOneAndUpdate(
        {
            _id: uid,
            $expr: { $gte: [{ $ifNull: ["$silverBalance", 0] }, cost] },
        },
        { $inc: { silverBalance: -cost } },
        { new: true, select: JINN_PROFILE_FIELDS }
    ).lean();

    if (!charged) {
        throw new JinnEconomyError("Insufficient Silver.", {
            code: "JINN_PAYMENT_REQUIRED",
            statusCode: 402,
        });
    }

    await logJinnTransaction(uid, featureKey, -cost, description, {
        featureKey,
        channel: "flat_silver_charge",
    });

    console.log(`[GLOBAL-SILVER-AUDIT] Context: JINN_FLAT_CHARGE (${featureKey}) | User: ${uid} | Deducted: ${cost} | Remaining: ${getSilver(charged)}`);

    return {
        chargeType: "silver",
        wallet: buildWalletSnapshot(charged),
        user: charged,
    };
}

export async function refundFlatSilverCharge(
    userId,
    featureKey,
    silverAmount,
    description = "Jinn refund"
) {
    const uid = String(userId || "").trim();
    const amount = Math.max(0, Math.trunc(Number(silverAmount) || 0));
    if (!uid || amount <= 0) return null;

    const refunded = await User.findByIdAndUpdate(
        uid,
        { $inc: { silverBalance: amount } },
        { new: true, select: JINN_PROFILE_FIELDS }
    ).lean();

    if (!refunded) return null;

    await logJinnTransaction(uid, featureKey, amount, description, {
        featureKey,
        channel: "refund",
    });

    return {
        wallet: buildWalletSnapshot(refunded),
        user: refunded,
    };
}

/** When true, skips Silver/Gold charge on generate (default false — generator pays). */
export function isAiMcqFreeForAll() {
    return String(process.env.AI_MCQ_FREE_FOR_ALL ?? "false").toLowerCase() === "true";
}

export const AI_MCQ_DAILY_FREE_LIMIT = Math.max(0, parseInt(process.env.AI_MCQ_DAILY_FREE_LIMIT || "5", 10) || 5);

export function computeAiMcqSilverCostForUsage(requestedQuestions, freeUsedToday) {
    if (isAiMcqFreeForAll()) return 0;
    const questionCount = clampAiMcqQuestionCount(requestedQuestions);
    const alreadyUsed = Math.max(0, Math.min(AI_MCQ_DAILY_FREE_LIMIT, Number(freeUsedToday) || 0));
    const remainingFree = Math.max(0, AI_MCQ_DAILY_FREE_LIMIT - alreadyUsed);
    const freeThisRequest = Math.min(questionCount, remainingFree);
    const chargeable = questionCount - freeThisRequest;
    return Math.max(0, Math.ceil(chargeable * (10 / 15)));
}

/** 1 Gold ≡ SILVER_PER_GOLD Silver for MCQ generation affordability. */
export function computeAiMcqTotalSilverEquivalent(silver, gold) {
    const s = Math.max(0, toFiniteNumber(silver, 0));
    const g = Math.max(0, toFiniteNumber(gold, 0));
    return s + Math.floor(g * SILVER_PER_GOLD);
}

/**
 * Max questions user can afford (10–200) from Silver + Gold + daily free quota.
 */
export function computeMaxAffordableAiMcqQuestions(silver, gold, freeUsedToday) {
    if (isAiMcqFreeForAll()) {
        return {
            maxQuestions: AI_MCQ_MAX_QUESTIONS,
            minQuestions: AI_MCQ_MIN_QUESTIONS,
            totalSilverEquivalent: computeAiMcqTotalSilverEquivalent(silver, gold),
            freeRemainingToday: 200,
            reason: "free_for_all",
        };
    }
    const freeUsed = Math.max(0, Math.min(AI_MCQ_DAILY_FREE_LIMIT, toFiniteNumber(freeUsedToday, 0)));
    const goldBal = Math.max(0, toFiniteNumber(gold, 0));
    const totalSilverEquiv = computeAiMcqTotalSilverEquivalent(silver, goldBal);

    if (goldBal < 1) {
        const freeRemaining = Math.max(0, AI_MCQ_DAILY_FREE_LIMIT - freeUsed);
        let maxFreeOnly = 0;
        for (let q = AI_MCQ_MAX_QUESTIONS; q >= AI_MCQ_MIN_QUESTIONS; q -= 1) {
            if (computeAiMcqSilverCostForUsage(q, freeUsed) === 0) {
                maxFreeOnly = q;
                break;
            }
        }
        if (maxFreeOnly >= AI_MCQ_MIN_QUESTIONS) {
            return {
                maxQuestions: maxFreeOnly,
                minQuestions: AI_MCQ_MIN_QUESTIONS,
                totalSilverEquivalent: totalSilverEquiv,
                freeRemainingToday: freeRemaining,
                reason: "free_quota",
            };
        }
        return {
            maxQuestions: 0,
            minQuestions: AI_MCQ_MIN_QUESTIONS,
            totalSilverEquivalent: totalSilverEquiv,
            freeRemainingToday: freeRemaining,
            reason: "gold_gate",
        };
    }

    let maxQ = 0;
    for (let q = AI_MCQ_MAX_QUESTIONS; q >= AI_MCQ_MIN_QUESTIONS; q -= 1) {
        const cost = computeAiMcqSilverCostForUsage(q, freeUsed);
        if (cost <= totalSilverEquiv) {
            maxQ = q;
            break;
        }
    }

    return {
        maxQuestions: maxQ,
        minQuestions: AI_MCQ_MIN_QUESTIONS,
        totalSilverEquivalent: totalSilverEquiv,
        freeRemainingToday: Math.max(0, AI_MCQ_DAILY_FREE_LIMIT - freeUsed),
        reason: maxQ >= AI_MCQ_MIN_QUESTIONS ? "ok" : "insufficient_coins",
    };
}

export async function reserveAiMcqGeneration(userId, requestedQuestions, ymd) {
    const uid = String(userId || "").trim();
    const reqCount = clampAiMcqQuestionCount(requestedQuestions, 0);
    const day = String(ymd || "").trim();

    if (!uid || !day || !reqCount) {
        throw new JinnEconomyError("Invalid MCQ reservation request.", {
            code: "AI_MCQ_INVALID_REQUEST",
            statusCode: 400,
        });
    }

    if (isAiMcqFreeForAll()) {
        const preview = await User.findById(uid)
            .select("goldBalance silverBalance aiMcqDaily")
            .lean();
        if (!preview) {
            throw new JinnEconomyError("User not found.", {
                code: "AI_MCQ_USER_NOT_FOUND",
                statusCode: 404,
            });
        }
        return {
            serverCost: 0,
            silverDeduct: 0,
            goldDeduct: 0,
            freeThisRequest: reqCount,
            wallet: buildWalletSnapshot(preview),
        };
    }

    const preview = await User.findById(uid)
        .select("goldBalance silverBalance aiMcqDaily")
        .lean();

    if (!preview) {
        throw new JinnEconomyError("User not found.", {
            code: "AI_MCQ_USER_NOT_FOUND",
            statusCode: 404,
        });
    }

    const freeUsedToday =
        preview?.aiMcqDaily?.ymd === day ? toFiniteNumber(preview.aiMcqDaily.freeUsed, 0) : 0;
    const serverCost = computeAiMcqSilverCostForUsage(reqCount, freeUsedToday);
    const freeThisRequest = Math.min(reqCount, Math.max(0, AI_MCQ_DAILY_FREE_LIMIT - freeUsedToday));
    const silverBal = getSilver(preview);
    const goldBal = getGold(preview);
    const totalSilverEquiv = computeAiMcqTotalSilverEquivalent(silverBal, goldBal);

    if (serverCost > 0 && getGold(preview) < 1) {
        throw new JinnEconomyError("You need at least 1 Gold Coin to use AI Magic.", {
            code: "AI_MCQ_GOLD_REQUIRED",
            statusCode: 403,
        });
    }

    if (serverCost > 0 && serverCost > totalSilverEquiv) {
        throw new JinnEconomyError(
            "Insufficient Balance — watch a reward ad to earn Silver, or upload manually via ChatGPT paste (free).",
            {
                code: "AI_MCQ_PAYMENT_REQUIRED",
                statusCode: 400,
            },
        );
    }

    const silverDeduct = Math.min(silverBal, serverCost);
    const goldDeduct = Math.max(0, (serverCost - silverDeduct) / SILVER_PER_GOLD);

    const reserveQuery = {
        _id: uid,
        goldBalance: { $gte: goldDeduct },
        $or: [
            { "aiMcqDaily.ymd": { $ne: day } },
            { "aiMcqDaily.freeUsed": { $lte: AI_MCQ_DAILY_FREE_LIMIT - freeThisRequest } },
        ],
        $expr: {
            $gte: [
                {
                    $add: [
                        { $ifNull: ["$silverBalance", 0] },
                        { $multiply: [{ $ifNull: ["$goldBalance", 0] }, SILVER_PER_GOLD] },
                    ],
                },
                serverCost,
            ],
        },
    };

    const reserveUpdate = [
        {
            $set: {
                "aiMcqDaily.ymd": day,
                "aiMcqDaily.freeUsed": {
                    $cond: {
                        if: { $eq: ["$aiMcqDaily.ymd", day] },
                        then: { $add: [{ $ifNull: ["$aiMcqDaily.freeUsed", 0] }, freeThisRequest] },
                        else: freeThisRequest,
                    },
                },
                ...(serverCost > 0
                    ? {
                          silverBalance: {
                              $subtract: [{ $ifNull: ["$silverBalance", 0] }, silverDeduct],
                          },
                          goldBalance: {
                              $subtract: [{ $ifNull: ["$goldBalance", 0] }, goldDeduct],
                          },
                      }
                    : {}),
            },
        },
    ];

    const reserved = await User.findOneAndUpdate(reserveQuery, reserveUpdate, {
        new: true,
        select: "goldBalance silverBalance aiMcqDaily",
    }).lean();

    if (!reserved) {
        throw new JinnEconomyError("Insufficient Balance", {
            code: "AI_MCQ_PAYMENT_REQUIRED",
            statusCode: 400,
        });
    }

    if (serverCost > 0) {
        await logJinnTransaction(uid, "ai_mcq_generation", -silverDeduct, "AI MCQ generation", {
            requestedQuestions: reqCount,
            freeThisRequest,
            ymd: day,
            goldDeduct,
        });
        if (goldDeduct > 0) {
            console.log(
                `[GLOBAL-GOLD-AUDIT] Context: AI_MCQ_GENERATION | User: ${uid} | Gold Deducted: ${goldDeduct} | Remaining: ${getGold(reserved)}`,
            );
        }
        console.log(`[GLOBAL-SILVER-AUDIT] Context: AI_MCQ_GENERATION | User: ${uid} | Deducted: ${silverDeduct} | Remaining: ${getSilver(reserved)}`);
    }

    return {
        serverCost,
        silverDeduct,
        goldDeduct,
        freeThisRequest,
        wallet: {
            silver: getSilver(reserved),
            gold: getGold(reserved),
        },
    };
}

export async function refundAiMcqGeneration(userId, silverCost, freeThisRequest, goldCost = 0) {
    const uid = String(userId || "").trim();
    const silverRefund = Math.max(0, Math.trunc(Number(silverCost) || 0));
    const goldRefund = Math.max(0, Number(goldCost) || 0);
    const freeRollback = Math.max(0, Math.trunc(Number(freeThisRequest) || 0));
    if (!uid || (silverRefund <= 0 && goldRefund <= 0 && freeRollback <= 0)) return null;

    const inc = {};
    if (silverRefund > 0) inc.silverBalance = silverRefund;
    if (goldRefund > 0) inc.goldBalance = goldRefund;
    if (freeRollback > 0) inc["aiMcqDaily.freeUsed"] = -freeRollback;

    const refunded = await User.findByIdAndUpdate(uid, { $inc: inc }, { new: true }).lean();
    if (!refunded) return null;

    if (silverRefund > 0) {
        await logJinnTransaction(uid, "ai_mcq_generation", silverRefund, "AI MCQ refund", {
            freeRollback,
        });
    }

    return refunded;
}

function buildFeatureAvailability(feature, userLike) {
    const silver = getSilver(userLike);
    const premium = isPremiumUser(userLike);
    const lockedReason = feature.requiresPremium && !premium
        ? "Premium unlock required"
        : feature.silverCost > 0 && silver < feature.silverCost
          ? `Need ${feature.silverCost} Silver`
          : null;

    return {
        ...feature,
        locked: Boolean(lockedReason),
        visible: !feature.requiresPremium || premium || feature.category !== "persona",
        lockedReason,
        affordable: !lockedReason,
    };
}

export async function buildJinnCatalogFromUser(userLike) {
    const wallet = buildWalletSnapshot(userLike);
    const featureCards = getJinnCatalogDefinitions().map((feature) =>
        buildFeatureAvailability(feature, userLike)
    );

    const tutorEco = await getTutorEconomyConfig();
    const tutorSilver = Math.max(0, Math.round(Number(tutorEco.tutorSilverCostPerQuestion) || 0));
    const canPayTutor =
        tutorSilver <= 0 ||
        wallet.silver >= tutorSilver ||
        wallet.gold + Number.EPSILON >= TUTOR_EXPLAIN_GOLD_FALLBACK;

    const agentLockedReason =
        wallet.freePersonalQueries > 0 || wallet.silver > 0
            ? null
            : "Need 1 Silver or a free query";

    return {
        wallet,
        assistantName: String(userLike?.customAiName || "AIPC Jinn").trim() || "AIPC Jinn",
        language: String(userLike?.preferredLanguage || "English").trim() || "English",
        launchPlan: getJinnLaunchPlan(),
        core: {
            agentMode: {
                key: "agent_mode",
                title: "Agent Mode",
                visible: true,
                locked: Boolean(agentLockedReason),
                lockedReason: agentLockedReason,
                affordable: !agentLockedReason,
                priceLabel:
                    wallet.freePersonalQueries > 0
                        ? `${wallet.freePersonalQueries} free left`
                        : "1 Silver",
                permissions: {
                    actionToolsEnabled: Boolean(userLike?.agentActionsEnabled),
                },
            },
            tutorExplain: {
                key: "tutor_explain",
                title: "Tutor Explain",
                visible: true,
                locked: !canPayTutor,
                lockedReason: !canPayTutor
                    ? tutorSilver > 0
                        ? `Need ${tutorSilver} Silver or ${TUTOR_EXPLAIN_GOLD_FALLBACK} Gold`
                        : `Need ${TUTOR_EXPLAIN_GOLD_FALLBACK} Gold`
                    : null,
                affordable: canPayTutor,
                priceLabel:
                    tutorSilver <= 0 ? "Free (paid tier)" : `${tutorSilver} Silver`,
            },
        },
        features: featureCards,
    };
}

export async function getJinnCatalogForUserId(userId) {
    const user = await getJinnUserSnapshot(userId);
    return buildJinnCatalogFromUser(user);
}

export function buildJinnPrompt(featureKey, userText) {
    const feature = getJinnFeatureDefinition(featureKey);
    const cleanText = String(userText || "").trim();
    if (!feature) return cleanText;
    if (!cleanText) return feature.promptStarter || "";
    return `${feature.promptStarter || ""} ${cleanText}`.trim();
}
