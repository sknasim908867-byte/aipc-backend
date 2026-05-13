import UserBehavior from "../models/UserBehavior.js";
import { feedDB } from "../config/db.js";
import {
    affinityFromScores,
    decayFactorForElapsedMs,
    effectiveCategoryScores,
    loadMatrixForUser,
    streamAffinityFromCategoryScores,
} from "./userProfileMatrixService.js";

const RECENT_ACTION_LIMIT = 50;

export function eventAction(doc) {
    return doc?.action || doc?.actionType || "";
}

export function eventDifficulty(doc) {
    const d = Number(doc?.difficulty ?? doc?.difficultyLevel);
    if (Number.isFinite(d) && d >= 1 && d <= 5) return d;
    return 3;
}

function normalizeCategory(tag) {
    if (tag == null || String(tag).trim() === "") return "General";
    return String(tag).trim();
}

/**
 * Map free-text tags to Medical vs Engineering vs General for stream-aware ranking.
 */
export function streamBucket(tag) {
    const t = String(tag || "").toLowerCase();
    if (
        /neet|aiims|mbbs|medical|fmge|inicet|pgimer|usmle|pre.?clinical|pathology|pharmacology|anatomy|physiology|biochemistry|medicine|surgery|pediatrics|gynecology|dental|bds|nursing|aiims|ini.?cet/.test(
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

/**
 * @param {string|import("mongoose").Types.ObjectId} userId
 */
export async function buildUserProfile(userId) {
    const baselineDifficulty = 3;

    if (feedDB.readyState !== 1) {
        return emptyProfile(baselineDifficulty);
    }

    const now = Date.now();
    const actions = await UserBehavior.find({ userId })
        .sort({ createdAt: -1 })
        .limit(RECENT_ACTION_LIMIT)
        .lean();

    const matrix = await loadMatrixForUser(userId);
    const matrixWarm = matrix && (matrix.interactionCount || 0) > 0;

    let categoryAffinity = {};
    let topCategories = [];
    let rawCategoryWeights = {};
    let streamAffinity = { Medical: 0, Engineering: 0, General: 0 };

    if (matrixWarm) {
        const effective = effectiveCategoryScores(matrix, now);
        const aff = affinityFromScores(effective);
        categoryAffinity = aff.categoryAffinity;
        topCategories = aff.topCategories;
        rawCategoryWeights = aff.rawCategoryWeights;
        streamAffinity = streamAffinityFromCategoryScores(effective);
    } else {
        const raw = {};
        streamAffinity = { Medical: 0, Engineering: 0, General: 0 };

        const addRaw = (cat, pos = 0, neg = 0, timeWeight = 1) => {
            const c = normalizeCategory(cat);
            if (!raw[c]) raw[c] = { pos: 0, neg: 0 };
            const tw = timeWeight;
            raw[c].pos += pos * tw;
            raw[c].neg += neg * tw;
        };

        for (const a of actions) {
            const tw = decayFactorForElapsedMs(new Date(a.createdAt).getTime(), now);
            const act = eventAction(a);
            const cat = a.categoryTag;
            const stream = streamBucket(cat);

            switch (act) {
                case "view":
                case "watchTime": {
                    const w = Number(a.watchTimeSeconds) || 0;
                    if (w >= 10) {
                        addRaw(cat, Math.min(w, 60), 0, tw);
                        streamAffinity[stream] += Math.min(w, 60) * 0.08 * tw;
                    } else if (w >= 3) {
                        addRaw(cat, 4, 0, tw);
                        streamAffinity[stream] += 3 * tw;
                    } else if (w > 0 && w < 3) {
                        addRaw(cat, 0, 3, tw);
                        streamAffinity[stream] -= 0.5 * tw;
                    }
                    break;
                }
                case "like":
                case "comment":
                case "share":
                case "mcq_correct":
                    addRaw(cat, 5, 0, tw);
                    streamAffinity[stream] += 6 * tw;
                    break;
                case "more":
                    addRaw(cat, 2, 0, tw);
                    streamAffinity[stream] += 2 * tw;
                    break;
                case "mcq_wrong":
                    addRaw(cat, 0, 4, tw);
                    streamAffinity[stream] -= 1 * tw;
                    break;
                default:
                    break;
            }
        }

        const affinityEntries = Object.entries(raw).map(([category, { pos, neg }]) => {
            const score = pos / (pos + neg + 1);
            return [category, score];
        });

        let maxS = 0;
        for (const [, s] of affinityEntries) maxS = Math.max(maxS, s);

        for (const [category, s] of affinityEntries) {
            categoryAffinity[category] = maxS > 0 ? s / maxS : 0;
        }

        topCategories = affinityEntries
            .sort((a, b) => b[1] - a[1])
            .map(([c]) => c)
            .slice(0, 8);

        for (const [c, v] of Object.entries(raw)) {
            rawCategoryWeights[c] = { pos: v.pos, neg: v.neg };
        }
    }

    let dominantStream = "General";
    let bestStream = -Infinity;
    for (const [k, v] of Object.entries(streamAffinity)) {
        if (v > bestStream) {
            bestStream = v;
            dominantStream = k;
        }
    }
    if (bestStream <= 0) dominantStream = "General";

    const mcqSeq = actions.filter((a) => {
        const act = eventAction(a);
        return act === "mcq_correct" || act === "mcq_wrong";
    });

    const last3Mcq = mcqSeq.slice(0, 3);
    const needsRecoveryWin =
        last3Mcq.length === 3 && last3Mcq.every((a) => eventAction(a) === "mcq_wrong");

    let optimalDifficulty = baselineDifficulty;
    if (needsRecoveryWin) {
        optimalDifficulty = 1;
    } else {
        const last5 = mcqSeq.slice(0, 5);
        if (last5.length >= 5 && last5.every((a) => eventAction(a) === "mcq_wrong")) {
            optimalDifficulty = Math.max(1, baselineDifficulty - 1);
        }
    }

    const isColdStart = topCategories.length === 0;

    return {
        categoryAffinity,
        optimalDifficulty,
        topCategories,
        rawCategoryWeights,
        dominantStream,
        streamAffinity,
        needsRecoveryWin,
        recoveryTargetCategory: topCategories[0] || "General",
        isColdStart,
        matrixWarm,
    };
}

function emptyProfile(optimalDifficulty) {
    return {
        categoryAffinity: {},
        optimalDifficulty,
        topCategories: [],
        rawCategoryWeights: {},
        dominantStream: "General",
        streamAffinity: { Medical: 0, Engineering: 0, General: 0 },
        needsRecoveryWin: false,
        recoveryTargetCategory: "General",
        isColdStart: true,
        matrixWarm: false,
    };
}

export function postCategoryTag(post) {
    if (post.categoryTag) return normalizeCategory(post.categoryTag);
    if (post.targetExams?.length) return normalizeCategory(post.targetExams[0]);
    if (post.bankMeta?.tags?.length) return normalizeCategory(post.bankMeta.tags[0]);
    return "General";
}

export function defaultAffinityForCategory(category, profile) {
    const c = normalizeCategory(category);
    if (profile.categoryAffinity[c] != null) return profile.categoryAffinity[c];
    return 0.06;
}

function hasReelLikeMedia(post) {
    const t = post.type;
    if (t === "reel" || t === "video") return true;
    return Boolean(post.videoUrl || post.r2MediaUrl);
}

function hasMcq(post) {
    return post.type === "mcq" || Boolean(post.mcq?.question);
}

function difficultyOf(post) {
    const d = Number(post.difficultyLevel);
    if (Number.isFinite(d) && d >= 1 && d <= 5) return d;
    return 3;
}

function categoryLooselyMatches(post, targetCat) {
    const t = normalizeCategory(targetCat).toLowerCase();
    if (!t || t === "general") return true;
    const pc = postCategoryTag(post).toLowerCase();
    if (pc.includes(t) || t.includes(pc)) return true;
    const exams = (post.targetExams || []).map((e) => String(e).toLowerCase());
    return exams.some((e) => e.includes(t) || t.includes(e));
}

/**
 * After 3 wrong MCQs in a row: inject an easy "win" MCQ from the learner's top category / stream.
 */
function pullRecoveryWin(sorted, profile) {
    if (!profile.needsRecoveryWin) return null;

    const dom = profile.dominantStream;
    const topCat = profile.recoveryTargetCategory;

    const tryPick = (pred) => {
        for (const item of sorted) {
            if (!hasMcq(item.post)) continue;
            if (difficultyOf(item.post) !== 1) continue;
            if (pred(item.post)) return item;
        }
        return null;
    };

    let pick =
        tryPick(
            (p) =>
                categoryLooselyMatches(p, topCat) &&
                (dom === "General" || streamBucket(postCategoryTag(p)) === dom)
        ) ||
        tryPick((p) => categoryLooselyMatches(p, topCat)) ||
        tryPick((p) => dom === "General" || streamBucket(postCategoryTag(p)) === dom) ||
        tryPick(() => true);

    return pick;
}

/**
 * @param {object} post
 * @param {{
 *   categoryAffinity: Record<string, number>,
 *   optimalDifficulty: number,
 *   dominantStream?: string
 * }} profile
 * @param {number} popNorm 0..1 batch-normalized popularity
 * @param {number} recNorm 0..1 recency
 */
export function scorePost(post, profile, popNorm, recNorm) {
    const cat = postCategoryTag(post);
    const aff = defaultAffinityForCategory(cat, profile);
    const stream = streamBucket(cat);
    const streamBonus =
        profile.dominantStream && profile.dominantStream !== "General" && stream === profile.dominantStream
            ? 0.12
            : 0;
    return aff * 0.58 + popNorm * 0.2 + recNorm * 0.2 + streamBonus;
}

/**
 * Stage-2 "dopamine" re-rank: affinity + viral engagement + freshness + MCQ level matching.
 * @param {number} viralNorm batch-normalized share+engagement signal (0..1)
 */
export function dopamineRankScore(post, profile, popNorm, recNorm, viralNorm) {
    const cat = postCategoryTag(post);
    const aff = defaultAffinityForCategory(cat, profile);
    const stream = streamBucket(cat);
    const streamBonus =
        profile.dominantStream && profile.dominantStream !== "General" && stream === profile.dominantStream
            ? 0.1
            : 0;

    let mcqBoost = 0;
    if (hasMcq(post)) {
        const diff = difficultyOf(post);
        if (profile.needsRecoveryWin && diff === 1) {
            mcqBoost += 0.28;
        } else if (diff <= profile.optimalDifficulty) {
            mcqBoost += 0.14;
        } else if (diff >= Math.min(5, profile.optimalDifficulty + 2)) {
            mcqBoost -= 0.06;
        }
    }

    return aff * 0.4 + popNorm * 0.17 + recNorm * 0.22 + viralNorm * 0.18 + streamBonus + mcqBoost;
}

function pullFirstMatch(arr, pred) {
    const idx = arr.findIndex(pred);
    if (idx === -1) return null;
    const [item] = arr.splice(idx, 1);
    return item;
}

/**
 * @param {Array<{ post: object, score: number }>} scored
 * @param {{
 *   optimalDifficulty: number,
 *   topCategories: string[],
 *   categoryAffinity: Record<string, number>,
 *   needsRecoveryWin?: boolean,
 * }} profile
 * @param {number} limit
 */
export function buildPacedSequence(scored, profile, limit = 15) {
    const topSet = new Set(profile.topCategories.slice(0, 3).map(normalizeCategory));
    const highAffThreshold = 0.35;

    const isHighAffCat = (post) => {
        const c = postCategoryTag(post);
        const a = profile.categoryAffinity[c];
        return topSet.has(c) || (a != null && a >= highAffThreshold);
    };

    const highReel = [];
    const concept = [];
    const easyMcq = [];
    const hardMcq = [];
    const pool = [];

    const sorted = [...scored].sort((a, b) => b.score - a.score);

    for (const item of sorted) {
        const p = item.post;
        const reel = hasReelLikeMedia(p);
        const mcq = hasMcq(p);
        const diff = difficultyOf(p);

        if (reel && isHighAffCat(p)) highReel.push(item);
        else if (mcq && diff <= profile.optimalDifficulty) easyMcq.push(item);
        else if (mcq && diff >= Math.min(5, profile.optimalDifficulty + 1)) hardMcq.push(item);
        else if (!mcq && !reel) concept.push(item);
        else if (mcq) easyMcq.push(item);
        else pool.push(item);
    }

    const pattern = ["highReel", "concept", "easyMcq", "highReel", "hardMcq"];
    const out = [];
    const used = new Set();

    const recovery = pullRecoveryWin(sorted, profile);
    if (recovery) {
        out.push(recovery.post);
        used.add(String(recovery.post._id));
    }

    let pi = 0;

    const nextUnused = (pred) => {
        for (const item of sorted) {
            const id = String(item.post._id);
            if (used.has(id)) continue;
            if (pred && !pred(item.post)) continue;
            return item;
        }
        return null;
    };

    while (out.length < limit) {
        const kind = pattern[pi % pattern.length];
        pi += 1;

        let pick = null;
        if (kind === "highReel") {
            pick = highReel.shift() || pullFirstMatch(pool, (x) => hasReelLikeMedia(x.post));
            if (!pick) pick = nextUnused((p) => hasReelLikeMedia(p));
        } else if (kind === "concept") {
            pick = concept.shift() || pullFirstMatch(pool, (x) => !hasMcq(x.post));
            if (!pick) pick = nextUnused((p) => !hasMcq(p));
        } else if (kind === "easyMcq") {
            pick =
                easyMcq.shift() ||
                nextUnused((p) => hasMcq(p) && difficultyOf(p) <= profile.optimalDifficulty);
            if (!pick) pick = nextUnused((p) => hasMcq(p));
        } else if (kind === "hardMcq") {
            pick = hardMcq.shift() || nextUnused((p) => hasMcq(p) && difficultyOf(p) >= 4);
            if (!pick) pick = nextUnused((p) => hasMcq(p));
        }

        if (!pick) pick = nextUnused(null);
        if (!pick) break;

        const id = String(pick.post._id);
        if (used.has(id)) continue;
        used.add(id);
        out.push(pick.post);
    }

    return out;
}
