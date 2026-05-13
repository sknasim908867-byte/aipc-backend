import UserProfileMatrix from "../models/UserProfileMatrix.js";
import { feedDB } from "../config/db.js";

const LAMBDA_PER_DAY = Number(process.env.FEED_INTEREST_LAMBDA_PER_DAY) || 0.015;

function streamBucket(tag) {
    const t = String(tag || "").toLowerCase();
    if (
        /neet|aiims|mbbs|medical|fmge|inicet|pgimer|usmle|pre.?clinical|pathology|pharmacology|anatomy|physiology|biochemistry|medicine|surgery|pediatrics|gynecology|dental|bds|nursing|ini.?cet/.test(
            t
        )
    ) {
        return "Medical";
    }
    if (
        /jee|gate|bits|engineering|b\.?\s*tech|m\.?\s*tech|btech|mtech|eee|ece|cse|cs\s|mechanical|civil|chemical|robotics|data\s*structures|physics\s*chem/.test(
            t
        )
    ) {
        return "Engineering";
    }
    return "General";
}

/** Instant penalty for skip / sub-threshold dwell (−20% to category score). */
export const SKIP_AFFINITY_MULTIPLIER = 0.8;

function normalizeCategory(tag) {
    if (tag == null || String(tag).trim() === "") return "General";
    return String(tag).trim();
}

export function decayFactorForElapsedMs(fromMs, toMs = Date.now()) {
    const days = Math.max(0, (toMs - fromMs) / 86400000);
    return Math.exp(-LAMBDA_PER_DAY * days);
}

function touchDecayOnScores(matrixDoc, now = Date.now()) {
    const last =
        matrixDoc.lastDecaySnapshotAt?.getTime?.() ||
        matrixDoc.updatedAt?.getTime?.() ||
        matrixDoc.createdAt?.getTime?.() ||
        now;
    const factor = decayFactorForElapsedMs(last, now);
    if (factor < 1 && matrixDoc.categoryScores && typeof matrixDoc.categoryScores === "object") {
        const next = { ...matrixDoc.categoryScores };
        for (const k of Object.keys(next)) {
            next[k] = (Number(next[k]) || 0) * factor;
        }
        matrixDoc.categoryScores = next;
    }
    matrixDoc.lastDecaySnapshotAt = new Date(now);
}

/**
 * Effective scores as of `now` without persisting (for read-time \(e^{-\lambda t}\)).
 */
export function effectiveCategoryScores(matrixDoc, now = Date.now()) {
    if (!matrixDoc?.categoryScores || typeof matrixDoc.categoryScores !== "object") return {};
    const last =
        matrixDoc.lastDecaySnapshotAt?.getTime?.() ||
        matrixDoc.updatedAt?.getTime?.() ||
        now;
    const factor = decayFactorForElapsedMs(last, now);
    const out = {};
    for (const [k, v] of Object.entries(matrixDoc.categoryScores)) {
        out[k] = (Number(v) || 0) * factor;
    }
    return out;
}

export function affinityFromScores(scores) {
    const entries = Object.entries(scores).filter(([, v]) => (Number(v) || 0) > 0);
    if (entries.length === 0) {
        return { categoryAffinity: {}, topCategories: [], rawCategoryWeights: {} };
    }
    const maxS = Math.max(...entries.map(([, v]) => Number(v) || 0), 1e-9);
    const categoryAffinity = {};
    for (const [c, s] of entries) {
        categoryAffinity[c] = (Number(s) || 0) / maxS;
    }
    const topCategories = [...entries]
        .sort((a, b) => (Number(b[1]) || 0) - (Number(a[1]) || 0))
        .map(([c]) => c)
        .slice(0, 8);
    const rawCategoryWeights = {};
    for (const [c, s] of entries) {
        rawCategoryWeights[c] = { pos: Number(s) || 0, neg: 0 };
    }
    return { categoryAffinity, topCategories, rawCategoryWeights };
}

export function streamAffinityFromCategoryScores(scores) {
    const out = { Medical: 0, Engineering: 0, General: 0 };
    for (const [cat, s] of Object.entries(scores)) {
        const b = streamBucket(cat);
        out[b] += Number(s) || 0;
    }
    return out;
}

/**
 * Persist matrix update after a UserBehavior row is written.
 */
export async function syncMatrixFromInteraction(userId, body) {
    if (feedDB.readyState !== 1) return;

    const action = String(body?.action || body?.actionType || "").trim();
    const cat = normalizeCategory(body?.categoryTag);
    const watchTimeSeconds = Math.max(0, Number(body?.watchTimeSeconds ?? body?.watchTime) || 0);

    let doc = await UserProfileMatrix.findOne({ userId });
    if (!doc) {
        doc = await UserProfileMatrix.create({
            userId,
            categoryScores: {},
            lastDecaySnapshotAt: new Date(),
            interactionCount: 0,
        });
    }

    touchDecayOnScores(doc);
    const scores = { ...(doc.categoryScores || {}) };
    const cur = Number(scores[cat]) || 0;
    let next = cur;

    if (action === "watchTime") {
        if (watchTimeSeconds > 0 && watchTimeSeconds < 3) {
            next = Math.max(0, (cur > 0 ? cur : 0.35) * SKIP_AFFINITY_MULTIPLIER);
        } else if (watchTimeSeconds >= 10) {
            next = cur + Math.min(watchTimeSeconds, 60) * 0.03;
        } else if (watchTimeSeconds >= 3) {
            next = cur + 0.2;
        }
    } else if (action === "like" || action === "comment" || action === "share" || action === "mcq_correct") {
        next = cur + 0.9;
    } else if (action === "deep_learning") {
        next = cur + 1.15;
    } else if (action === "more") {
        next = cur + 0.28;
    } else if (action === "mcq_wrong") {
        next = Math.max(0, cur - 0.35);
    } else if (action === "view") {
        next = cur + 0.08;
    }

    scores[cat] = next;
    doc.categoryScores = scores;
    doc.interactionCount = (doc.interactionCount || 0) + 1;
    await doc.save();
}

export async function loadMatrixForUser(userId) {
    if (feedDB.readyState !== 1) return null;
    return UserProfileMatrix.findOne({ userId }).lean();
}
