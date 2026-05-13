/**
 * For-you feed: dual-stage retrieval (≈50 candidates) + dopamine re-rank.
 * Optional Atlas Vector Search: add a $vectorSearch stage on `Post` or `FeedPost`
 * once `vectorEmbedding` is populated and a vector index exists (see `models/FeedPost.js`).
 */
import mongoose from "mongoose";
import User from "../models/userModel.js";
import Post from "../models/Post.js";
import {
    buildUserProfile,
    buildPacedSequence,
    dopamineRankScore,
    postCategoryTag,
    streamBucket,
} from "./RecommendationEngine.js";
import { expandPostMcqForClient } from "./feedPostExpansion.js";
import { mergeViewBufferIntoPostDocs, videoLikesSetKey } from "./engagementService.js";
import { resolveUserPhotoUrl } from "../utils/resolveUserPhotoUrl.js";
import { getRedisClient } from "../config/redis.js";

const PAGE_SIZE = 15;
const CANDIDATE_POOL = 50;

const toObjectId = (id) => {
    try {
        return new mongoose.Types.ObjectId(id);
    } catch {
        return null;
    }
};

function recencyNorm(createdAt, now) {
    const age = Math.max(0, now - new Date(createdAt).getTime());
    const week = 7 * 24 * 60 * 60 * 1000;
    return Math.max(0, Math.min(1, 1 - age / week));
}

/**
 * Ensures reel/video keys use the `stories/` prefix on R2; other media gets a full public URL when needed.
 * @param {object} post
 * @returns {object}
 */
export function resolvePostR2Urls(post) {
    const feedBase = (process.env.FEED_R2_PUBLIC_URL || "").replace(/\/$/, "");
    const mainBase = (process.env.R2_PUBLIC_URL || "").replace(/\/$/, "");
    if (!post) return post;

    const out = { ...post };
    const isReelLike =
        post.type === "reel" ||
        post.type === "video" ||
        Boolean(post.videoUrl || post.r2MediaUrl);

    const toFullStories = (raw) => {
        const k = String(raw || "").trim();
        if (!k) return null;
        if (/^https?:\/\//i.test(k)) return k;
        if (!feedBase) return k;
        const path = k.startsWith("stories/") ? k : `stories/${k.replace(/^\//, "")}`;
        return `${feedBase}/${path}`;
    };

    /** Relative keys for Post media live on FEED_R2 (social bucket). */
    const toFullFeedMedia = (raw) => {
        const k = String(raw || "").trim();
        if (!k) return null;
        if (/^https?:\/\//i.test(k)) return k;
        if (!feedBase) return k;
        return `${feedBase}/${k.replace(/^\//, "")}`;
    };

    /** Bank / exam assets remain on the main R2 public URL. */
    const toFullMainCdn = (raw) => {
        const k = String(raw || "").trim();
        if (!k) return null;
        if (/^https?:\/\//i.test(k)) return k;
        if (!mainBase) return k;
        return `${mainBase}/${k.replace(/^\//, "")}`;
    };

    if (isReelLike) {
        if (out.r2MediaUrl) {
            const u = toFullStories(out.r2MediaUrl);
            if (u) out.r2MediaUrl = u;
        }
        if (out.videoUrl) {
            const u = toFullStories(out.videoUrl);
            if (u) out.videoUrl = u;
        }
    } else {
        if (out.r2MediaUrl) {
            const u = toFullFeedMedia(out.r2MediaUrl);
            if (u) out.r2MediaUrl = u;
        }
        if (out.imageUrl) {
            const u = toFullFeedMedia(out.imageUrl);
            if (u) out.imageUrl = u;
        }
        if (out.bankMeta?.thumbnailUrl) {
            const u = toFullMainCdn(out.bankMeta.thumbnailUrl);
            if (u) out.bankMeta = { ...out.bankMeta, thumbnailUrl: u };
        }
    }

    return out;
}

/**
 * Instagram-style ranked feed: mainDB posts, feedDB behavior scoring + dopamine pacing.
 * Uses cursor-based pagination (safe on 1 GB RAM) — pass `cursorId` = last returned `_id`
 * for subsequent pages; omit / null for the first page.
 *
 * @param {string|import("mongoose").Types.ObjectId} userId
 * @param {number} page  — kept for backward-compat; ignored when cursorId is set
 * @param {string|null} cursorId — ObjectId string of the last post on the previous page
 * @returns {Promise<{ data: object[], hasMore: boolean, page: number, nextCursor: string|null, profileSummary: object }>}
 */
export async function getPersonalizedFeed(userId, page = 1, cursorId = null) {
    const currentUser = await User.findById(userId)
        .select("following blockedUsers targetExams")
        .lean();

    const blockedUsers = currentUser?.blockedUsers || [];
    const following = currentUser?.following || [];

    const excludeObjIds = [...blockedUsers.map(toObjectId), toObjectId(userId)].filter(Boolean);

    const cursorObjId = cursorId ? toObjectId(cursorId) : null;
    const cursorFilter = cursorObjId ? { _id: { $lt: cursorObjId } } : {};

    const baseFilter = {
        isDeleted: false,
        isHidden: false,
        author: { $nin: excludeObjIds },
    };

    const profile = await buildUserProfile(userId);
    const examHint = (currentUser?.targetExams || []).find((e) => streamBucket(e) !== "General");
    if (profile.dominantStream === "General" && examHint) {
        const hinted = streamBucket(examHint);
        if (hinted !== "General") profile.dominantStream = hinted;
    }

    const topTags = profile.topCategories
        .slice(0, 3)
        .map((t) => String(t || "").trim())
        .filter((t) => t && t.toLowerCase() !== "general");

    const populateAuthor = {
        path: "author",
        model: User, // Post lives on feedDB; explicit model routes populate to the main-DB User
        select: "name photoUrl userId role targetExams bio",
    };

    let rawPosts = [];

    if (profile.isColdStart) {
        const trending = await Post.find(baseFilter)
            .sort({ engagementScore: -1, createdAt: -1 })
            .limit(28)
            .populate(populateAuthor)
            .lean();
        const fresh = await Post.find(baseFilter)
            .sort({ createdAt: -1 })
            .limit(28)
            .populate(populateAuthor)
            .lean();
        const byId = new Map();
        for (const p of [...fresh, ...trending]) {
            byId.set(String(p._id), p);
        }
        rawPosts = [...byId.values()].slice(0, CANDIDATE_POOL);
    } else if (topTags.length === 0) {
        // SCALE-FIX: cursor-based pagination replaces skip/limit (OOM-safe on 1 GB)
        rawPosts = await Post.find({ ...baseFilter, ...cursorFilter })
            .sort({ _id: -1 })
            .limit(CANDIDATE_POOL)
            .populate(populateAuthor)
            .lean();
    } else {
        // SCALE-FIX: cursor-based pagination replaces skip/limit (OOM-safe on 1 GB)
        rawPosts = await Post.find({
            ...baseFilter,
            ...cursorFilter,
            $or: [
                { categoryTag: { $in: topTags } },
                { targetExams: { $in: topTags } },
                { "bankMeta.tags": { $in: topTags } },
            ],
        })
            .sort({ _id: -1 })
            .limit(CANDIDATE_POOL)
            .populate(populateAuthor)
            .lean();
    }

    if (rawPosts.length < CANDIDATE_POOL) {
        const have = new Set(rawPosts.map((p) => String(p._id)));
        const need = CANDIDATE_POOL - rawPosts.length;
        const filler = await Post.find(baseFilter)
            .sort({ engagementScore: -1, createdAt: -1 })
            .limit(need + 35)
            .populate(populateAuthor)
            .lean();
        for (const p of filler) {
            if (rawPosts.length >= CANDIDATE_POOL) break;
            const id = String(p._id);
            if (!have.has(id)) {
                have.add(id);
                rawPosts.push(p);
            }
        }
    }

    const now = Date.now();

    const pops = rawPosts.map((p) => Math.log1p(Number(p.engagementScore) || Number(p.likeCount) || 0));
    const pMin = Math.min(...pops, 0);
    const pMax = Math.max(...pops, 1e-6);
    const pSpan = pMax - pMin || 1;

    const viralRaw = rawPosts.map((p) =>
        Math.log1p(
            Number(p.shareCount || 0) +
                (Number(p.engagementScore) || 0) * 0.35 +
                (Number(p.likeCount) || 0) * 0.15
        )
    );
    const vMin = Math.min(...viralRaw, 0);
    const vMax = Math.max(...viralRaw, 1e-6);
    const vSpan = vMax - vMin || 1;

    const scored = rawPosts.map((post, i) => {
        const popRaw = Math.log1p(Number(post.engagementScore) || Number(post.likeCount) || 0);
        const popNorm = (popRaw - pMin) / pSpan;
        const viralNorm = (viralRaw[i] - vMin) / vSpan;
        const recNorm = recencyNorm(post.createdAt, now);
        const s = dopamineRankScore(post, profile, popNorm, recNorm, viralNorm);
        return { post, score: s };
    });

    const paced = buildPacedSequence(scored, profile, PAGE_SIZE);

    // SCALE-FIX 2.1: Redis pipeline SISMEMBER replaces post.likes?.some()
    // post.likes is hidden by select:false — the pipeline reads the live Redis set instead.
    const userIdStr = String(userId);
    let likedFlags;
    try {
        const r = getRedisClient("high_frequency");
        const pipeline = r.pipeline();
        for (const post of paced) {
            pipeline.sismember(videoLikesSetKey(String(post._id)), userIdStr);
        }
        const results = await pipeline.exec();
        likedFlags = results.map(([err, val]) => !err && val === 1);
    } catch {
        likedFlags = paced.map(() => false);
    }

    const enriched = await Promise.all(paced.map((post, i) => {
        const resolved = resolvePostR2Urls(post);
        const auth = resolved.author;
        if (auth && typeof auth === "object" && auth._id) {
            resolved.author = {
                ...auth,
                photoUrl: resolveUserPhotoUrl(auth.photoUrl),
            };
        }
        const interestCategories = [...(currentUser?.targetExams || []), ...profile.topCategories];
        const matchedCategory = interestCategories.find((cat) => {
            const c = cat?.toLowerCase();
            return (
                (resolved.targetExams || []).some((e) => String(e).toLowerCase().includes(c)) ||
                (resolved.keywords || "").toLowerCase().includes(c) ||
                (resolved.categoryTag || "").toLowerCase().includes(c)
            );
        });

        return expandPostMcqForClient({
            ...resolved,
            isLiked: likedFlags[i],
            isFollowingAuthor: following.some((id) => id.toString() === post.author?._id?.toString()),
            likeCount: post.likeCount || post.likes?.length || 0,
            commentCount: post.commentCount || post.comments?.length || 0,
            viewCount: post.viewCount ?? 0,
            likes: undefined,
            comments: undefined,
            _feedSource: "foryou",
            _matchedCategory: matchedCategory || null,
        });
    }));

    await mergeViewBufferIntoPostDocs(enriched);

    const profileSummary = {
        topCategories: profile.topCategories.slice(0, 3),
        optimalDifficulty: profile.optimalDifficulty,
        dominantStream: profile.dominantStream,
        streamAffinity: profile.streamAffinity,
        needsRecoveryWin: profile.needsRecoveryWin,
        isColdStart: profile.isColdStart,
    };

    const hasMore = rawPosts.length >= CANDIDATE_POOL;
    const nextCursor = hasMore && rawPosts.length > 0
        ? String(rawPosts[rawPosts.length - 1]._id)
        : null;

    return {
        data: enriched,
        hasMore,
        page: Math.max(1, page),
        nextCursor,
        profileSummary,
    };
}
