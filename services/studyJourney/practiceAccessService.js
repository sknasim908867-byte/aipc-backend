/**
 * =============================================================================
 * Daily Practice Quota, Ad Unlock, Silver Gate & 80%-Profit Pro Pass Service
 * =============================================================================
 * Unit economics (after AI API + ~2% Razorpay fee):
 *   • Heavy AI day: ~20 interview turns + ~25 Q/tutor calls (<= 45 calls/day)
 *   • Using Groq/Gemini Flash + on-device TTS (₹0): ~₹0.40–₹0.85/day max
 *   • 7-Day Pro Pass = ₹49 / 49 Gold → worst-case cost ~₹7 → **~85%+ profit**
 *   • 30-Day Pro Pass = ₹149 / 149 Gold → worst-case cost ~₹25 → **~83%+ profit**
 *   • 90-Day Season Pass = ₹349 / 349 Gold → worst-case cost ~₹62 → **~82%+ profit**
 *
 * Free funnel:
 *   • 1 free Daily Question set per IST day (tight cap → drives Ad / Pro)
 *   • Up to 2 Rewarded Ad unlocks per IST day (+1 set per ad)
 *   • OR 15 Silver per extra set
 *   • Local-language questions & Spoken English AI Coach: strictly PRO-only
 */

import User from "../../models/userModel.js";
import PracticeArchivePointer from "../../models/PracticeArchivePointer.js";
import WalletTransaction from "../../models/transactionModel.js";
import redis, { isRedisReady } from "../../config/redis.js";
import { cacheWallet, logActivity, ACT } from "../activityTracker.js";
import { todayIST } from "./studyJourneyUtils.js";

export const LOCAL_QUESTION_LANGUAGES = Object.freeze([
    "English",
    "Bengali",
    "Hindi",
    "Tamil",
    "Telugu",
    "Marathi",
    "Gujarati",
    "Kannada",
    "Malayalam",
    "Odia",
    "Assamese",
    "Urdu",
    "Punjabi",
]);

export const PRACTICE_POLICY = Object.freeze({
    dailyFreeLimit: 1,
    dailyAdUnlockMax: 2,
    silverCostPerExtra: 15,
    timerOptions: [0, 15, 30, 45, 60],
    proDailyAiCallCap: 45,
    proDailyInterviewTurnCap: 20,
    languages: LOCAL_QUESTION_LANGUAGES,
    markingSchemes: [
        { id: "practice", label: "+1 / 0", positive: 1, negative: 0, hint: "No negative" },
        { id: "ssc", label: "+1 / -0.25", positive: 1, negative: 0.25, hint: "SSC · Railway" },
        { id: "wbcs", label: "+2 / -0.5", positive: 2, negative: 0.5, hint: "WBCS · PSC" },
        { id: "neet", label: "+4 / -1", positive: 4, negative: 1, hint: "NEET · JEE" },
    ],
});

export const PRO_PASS_PLANS = Object.freeze([
    {
        id: "weekly_7d",
        title: "7-Day Pro Pass",
        days: 7,
        goldCost: 49,
        inrValue: 49,
        perDayLabel: "₹7/day",
        plan: "pro",
        badge: "STARTER",
        perks: ["Local Language Qs", "Spoken English AI Coach", "Unlimited Daily Qs · No Ads"],
    },
    {
        id: "monthly_30d",
        title: "30-Day Pro Pass",
        days: 30,
        goldCost: 149,
        inrValue: 149,
        perDayLabel: "₹5/day",
        plan: "pro",
        badge: "BEST VALUE",
        perks: ["Save 29% vs Weekly", "Interview History Memory", "All Local Languages · No Ads"],
    },
    {
        id: "season_90d",
        title: "90-Day Season Pass",
        days: 90,
        goldCost: 349,
        inrValue: 349,
        perDayLabel: "₹3.88/day",
        plan: "elite",
        badge: "MEGA SAVER",
        perks: ["Save 45% vs Weekly", "Priority AI Coach + Crown", "All Exam Modes Unlocked"],
    },
]);

function startedRedisKey(userId, dateKey) {
    return `pq_started_v2:${String(userId)}:${dateKey}`;
}

function adCreditRedisKey(userId, dateKey) {
    return `pq_adcredit_v1:${String(userId)}:${dateKey}`;
}

function adUsedRedisKey(userId, dateKey) {
    return `pq_adused_v1:${String(userId)}:${dateKey}`;
}

export function isUserProActive(user) {
    if (!user) return false;
    const now = Date.now();
    const premiumActive = Boolean(
        user.isPremium && (!user.subscriptionExp || new Date(user.subscriptionExp).getTime() > now)
    );
    const vipActive = Boolean(
        user.isVip && (!user.vipExpiry || new Date(user.vipExpiry).getTime() > now)
    );
    return premiumActive || vipActive;
}

export function isLocalLanguage(language) {
    const clean = String(language || "English").trim().toLowerCase();
    return Boolean(clean && clean !== "english" && clean !== "en");
}

export function normalizeLanguage(language) {
    const raw = String(language || "English").trim().toLowerCase();
    const found = LOCAL_QUESTION_LANGUAGES.find((l) => l.toLowerCase() === raw);
    return found || "English";
}

export function normalizeSessionConfig(raw = {}) {
    const mode = raw.mode === "exam" ? "exam" : "practice";
    const allowedTimers = PRACTICE_POLICY.timerOptions;
    const reqTimer = Number(raw.timerSecPerQ ?? (mode === "exam" ? 30 : 0));
    const timerSecPerQ = allowedTimers.includes(reqTimer) ? reqTimer : (mode === "exam" ? 30 : 0);

    const scheme = PRACTICE_POLICY.markingSchemes.find((s) => s.id === raw.markingId)
        || PRACTICE_POLICY.markingSchemes.find(
            (s) => s.positive === Number(raw.positiveMark) && s.negative === Number(raw.negativeMark)
        )
        || (mode === "exam" ? PRACTICE_POLICY.markingSchemes[1] : PRACTICE_POLICY.markingSchemes[0]);

    const language = normalizeLanguage(raw.language);

    return {
        mode,
        language,
        timerSecPerQ,
        markingId: scheme.id,
        positiveMark: scheme.positive,
        negativeMark: scheme.negative,
        markingLabel: scheme.label,
    };
}

export async function getPracticeAccess(userId) {
    const dateKey = todayIST();
    const [user, savedCount, startedRaw, adCreditRaw, adUsedRaw] = await Promise.all([
        User.findById(userId)
            .select("isPremium subscriptionPlan subscriptionExp isVip vipExpiry silverBalance goldBalance")
            .lean(),
        PracticeArchivePointer.countDocuments({ userId, dateKey }),
        isRedisReady() ? redis.get(startedRedisKey(userId, dateKey)).catch(() => null) : Promise.resolve(null),
        isRedisReady() ? redis.get(adCreditRedisKey(userId, dateKey)).catch(() => null) : Promise.resolve(null),
        isRedisReady() ? redis.get(adUsedRedisKey(userId, dateKey)).catch(() => null) : Promise.resolve(null),
    ]);

    const startedCount = Number(startedRaw || 0);
    const todayUsed = Math.max(savedCount || 0, startedCount || 0);
    const adCredits = Math.max(0, Number(adCreditRaw || 0));
    const adUnlocksUsed = Math.max(0, Number(adUsedRaw || 0));
    const adUnlocksRemaining = Math.max(0, PRACTICE_POLICY.dailyAdUnlockMax - adUnlocksUsed);
    const isPremium = isUserProActive(user);
    const freeLimit = PRACTICE_POLICY.dailyFreeLimit;
    const freeRemaining = isPremium ? 999 : Math.max(0, freeLimit - todayUsed);
    const silverBalance = Number(user?.silverBalance || 0);
    const goldBalance = Number(user?.goldBalance || 0);
    const requiresUnlock = !isPremium && freeRemaining <= 0 && adCredits <= 0;

    return {
        dateKey,
        isPremium,
        plan: isPremium ? (user?.subscriptionPlan || "pro") : "free",
        expiresAt: user?.subscriptionExp || user?.vipExpiry || null,
        todayUsed,
        freeLimit,
        freeRemaining,
        adCredits,
        adUnlocksUsed,
        adUnlocksRemaining,
        adUnlockMax: PRACTICE_POLICY.dailyAdUnlockMax,
        silverCostPerExtra: PRACTICE_POLICY.silverCostPerExtra,
        silverBalance,
        goldBalance,
        requiresSilver: requiresUnlock,
        requiresUnlock,
        canStart: isPremium || freeRemaining > 0 || adCredits > 0 || silverBalance >= PRACTICE_POLICY.silverCostPerExtra,
        policy: PRACTICE_POLICY,
        passPlans: PRO_PASS_PLANS,
        proValueTag: "₹7/day · Cheaper than coaching · Full AI + Local Language",
    };
}

/**
 * Grants 1 extra Daily Question credit after completing a Rewarded Ad (max 2/day).
 */
export async function grantPracticeAdUnlock(userId) {
    const dateKey = todayIST();
    if (!isRedisReady()) {
        const err = new Error("Ad unlock service temporarily busy. Please try again.");
        err.statusCode = 503;
        throw err;
    }
    const usedKey = adUsedRedisKey(userId, dateKey);
    const creditKey = adCreditRedisKey(userId, dateKey);
    const used = Number((await redis.get(usedKey)) || 0);
    if (used >= PRACTICE_POLICY.dailyAdUnlockMax) {
        const err = new Error(`Daily ad unlock limit (${PRACTICE_POLICY.dailyAdUnlockMax}/${PRACTICE_POLICY.dailyAdUnlockMax}) reached. Upgrade to Pro Pass for unlimited sets!`);
        err.statusCode = 429;
        err.code = "AD_LIMIT_REACHED";
        throw err;
    }
    await Promise.all([
        redis.incr(usedKey),
        redis.expire(usedKey, 48 * 3600),
        redis.incr(creditKey),
        redis.expire(creditKey, 48 * 3600),
    ]);
    return {
        granted: true,
        adUnlocksUsed: used + 1,
        adUnlocksRemaining: Math.max(0, PRACTICE_POLICY.dailyAdUnlockMax - (used + 1)),
    };
}

/**
 * Server-authoritative gate called before starting a Daily 10-Q session.
 * Order:
 *   1. Must choose an exam mode
 *   2. Local language (non-English) → strictly PRO Pass (402 PRO_REQUIRED_LANGUAGE)
 *   3. Free daily quota (1/day) → Ad Unlock credit → Atomic 15 Silver deduction
 */
export async function startPracticeSessionGate(userId, body = {}) {
    const examLabel = String(body.examLabel || "").replace(/^others:\s*/i, "").trim().slice(0, 80);
    if (!examLabel) {
        const err = new Error("Please select an exam mode first.");
        err.statusCode = 400;
        err.code = "EXAM_REQUIRED";
        throw err;
    }

    const sessionConfig = normalizeSessionConfig(body);
    const access = await getPracticeAccess(userId);
    const dateKey = access.dateKey;

    if (isLocalLanguage(sessionConfig.language) && !access.isPremium) {
        const err = new Error(`${sessionConfig.language} questions require AIPC Pro Pass (starts at 49 Gold / 7 days).`);
        err.statusCode = 402;
        err.code = "PRO_REQUIRED_LANGUAGE";
        err.details = {
            language: sessionConfig.language,
            passPlans: PRO_PASS_PLANS,
        };
        throw err;
    }

    let chargedSilver = 0;
    let usedAdCredit = false;
    let newSilverBalance = access.silverBalance;

    if (!access.isPremium && access.freeRemaining <= 0) {
        if (access.adCredits > 0 && isRedisReady()) {
            await redis.decr(adCreditRedisKey(userId, dateKey)).catch(() => {});
            usedAdCredit = true;
        } else {
            const cost = PRACTICE_POLICY.silverCostPerExtra;
            const debited = await User.findOneAndUpdate(
                { _id: userId, silverBalance: { $gte: cost } },
                { $inc: { silverBalance: -cost } },
                { new: true, select: "goldBalance silverBalance adsWatchedToday lastDailyCheckin" }
            );
            if (!debited) {
                const err = new Error(`Today's free set (${access.freeLimit}/${access.freeLimit}) is used. Watch a short ad, use ${cost} Silver, or activate Pro Pass.`);
                err.statusCode = 402;
                err.code = "INSUFFICIENT_SILVER";
                err.details = {
                    requiredSilver: cost,
                    currentSilver: access.silverBalance,
                    freeLimit: access.freeLimit,
                    todayUsed: access.todayUsed,
                    adUnlocksRemaining: access.adUnlocksRemaining,
                    passPlans: PRO_PASS_PLANS,
                };
                throw err;
            }
            chargedSilver = cost;
            newSilverBalance = Number(debited.silverBalance || 0);
            Promise.allSettled([
                cacheWallet(userId, debited),
                WalletTransaction.create({
                    userId,
                    type: "DAILY_PRACTICE_UNLOCK",
                    amount: -cost,
                    unit: "Silver",
                    description: `Daily ${sessionConfig.mode === "exam" ? "Exam Mode" : "Practice"} (${examLabel})`,
                    source: "daily_practice",
                }),
                logActivity(userId, ACT.FEATURE_UNLOCK || "FEATURE_UNLOCK", {
                    feature: "daily_practice",
                    silverSpent: cost,
                    examLabel,
                    mode: sessionConfig.mode,
                }),
            ]).catch(() => {});
        }
    }

    const nextUsed = access.todayUsed + 1;
    if (isRedisReady()) {
        const k = startedRedisKey(userId, dateKey);
        await redis.set(k, String(nextUsed), "EX", 48 * 3600).catch(() => {});
    }

    return {
        started: true,
        examLabel,
        ...sessionConfig,
        isPremium: access.isPremium,
        usedAdCredit,
        chargedSilver,
        newSilverBalance,
        todayUsed: nextUsed,
        freeLimit: access.freeLimit,
        freeRemaining: access.isPremium ? 999 : Math.max(0, access.freeLimit - nextUsed),
        adCreditsRemaining: Math.max(0, access.adCredits - (usedAdCredit ? 1 : 0)),
    };
}

/** Pure helper: compute stacked expiry date for Pro Pass activation */
export function computeExtendedExpiry(currentExpiry, daysToAdd, nowMs = Date.now()) {
    const curMs = currentExpiry ? new Date(currentExpiry).getTime() : 0;
    const baseMs = curMs > nowMs ? curMs : nowMs;
    return new Date(baseMs + Math.max(1, Number(daysToAdd || 7)) * 24 * 3600 * 1000);
}

/**
 * Atomic Gold → AIPC Pro Pass activation (stacks expiry if already active).
 */
export async function activateProPassWithGold(userId, planId) {
    const plan = PRO_PASS_PLANS.find((p) => p.id === String(planId || "").trim());
    if (!plan) {
        const err = new Error("Invalid Pro Pass plan selected.");
        err.statusCode = 400;
        throw err;
    }

    const existing = await User.findById(userId)
        .select("goldBalance silverBalance isPremium subscriptionPlan subscriptionExp")
        .lean();
    if (!existing) {
        const err = new Error("User not found.");
        err.statusCode = 404;
        throw err;
    }

    const nextExp = computeExtendedExpiry(existing.subscriptionExp, plan.days);
    const updated = await User.findOneAndUpdate(
        { _id: userId, goldBalance: { $gte: plan.goldCost } },
        {
            $inc: { goldBalance: -plan.goldCost },
            $set: {
                isPremium: true,
                subscriptionPlan: plan.plan,
                subscriptionExp: nextExp,
            },
        },
        {
            new: true,
            select: "goldBalance silverBalance isPremium subscriptionPlan subscriptionExp adsWatchedToday lastDailyCheckin",
        }
    );

    if (!updated) {
        const err = new Error(`Need ${plan.goldCost} Gold to activate ${plan.title}. Recharge Gold to unlock!`);
        err.statusCode = 402;
        err.code = "INSUFFICIENT_GOLD";
        err.details = {
            requiredGold: plan.goldCost,
            currentGold: Number(existing.goldBalance || 0),
        };
        throw err;
    }

    Promise.allSettled([
        cacheWallet(userId, updated),
        WalletTransaction.create({
            userId,
            type: "PRO_PASS_ACTIVATE",
            amount: -plan.goldCost,
            unit: "Gold",
            description: `Activated ${plan.title} (${plan.days} days)`,
            source: "pro_pass",
            meta: { planId: plan.id, days: plan.days, expiresAt: nextExp.toISOString() },
        }),
        logActivity(userId, ACT.FEATURE_UNLOCK || "FEATURE_UNLOCK", {
            feature: "pro_pass",
            planId: plan.id,
            goldSpent: plan.goldCost,
            days: plan.days,
        }),
    ]).catch(() => {});

    return {
        activated: true,
        planId: plan.id,
        title: plan.title,
        plan: updated.subscriptionPlan,
        isPremium: true,
        expiresAt: updated.subscriptionExp,
        goldSpent: plan.goldCost,
        gold: Number(updated.goldBalance || 0),
        silver: Number(updated.silverBalance || 0),
    };
}
