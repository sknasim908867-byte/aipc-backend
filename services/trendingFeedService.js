/**
 * Trending feed: rank posts by engagement + recency + activity from
 * followers, following, and followers-of-following (2-hop network).
 */
import mongoose from "mongoose";
import User from "../models/userModel.js";
import Post from "../models/Post.js";
import UserBehavior from "../models/UserBehavior.js";
import { expandPostMcqForClient } from "./feedPostExpansion.js";
import { mergeViewBufferIntoPostDocs, videoLikesSetKey } from "./engagementService.js";
import { resolvePostR2Urls } from "./feedService.js";
import { publicUserPhotoUrl } from "../utils/resolveUserPhotoUrl.js";
import { filterPostsFromDeletedAuthors } from "../utils/activeUser.js";
import { filterActiveExamCountdownRows } from "./examCountdownService.js";
import { getRedisClient } from "../config/redis.js";
import { populateMainUser } from "../utils/crossDbPopulate.js";
import { buildHashtagPostMatcher, normalizeHashtagTag } from "../utils/hashtagFilter.js";

const DEFAULT_LIMIT = 15;
const CANDIDATE_POOL = 100;
const TREND_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const NETWORK_BEHAVIOR_MS = 48 * 60 * 60 * 1000;
const TRENDING_REDIS_KEY = "feed:trending";
const TRENDING_CACHE_TTL_SEC = 900;
const TRENDING_HEAD_CACHE_TTL_SEC = 120;
const TRENDING_HEAD_CACHE_PREFIX = "feed:trending:head:";

const toObjectId = (id) => {
    try {
        return new mongoose.Types.ObjectId(id);
    } catch {
        return null;
    }
};

function recencyNorm(createdAt, now) {
    const age = Math.max(0, now - new Date(createdAt).getTime());
    return Math.max(0, Math.min(1, 1 - age / TREND_WINDOW_MS));
}

async function buildNetworkObjectIds(userId, following, followers) {
    const network = new Set();
    for (const id of [...(following || []), ...(followers || [])]) {
        const s = String(id || "");
        if (s && s !== String(userId)) network.add(s);
    }

    const sampleFollowing = (following || [])
        .slice(0, 35)
        .map(toObjectId)
        .filter(Boolean);

    if (sampleFollowing.length) {
        const hops = await User.find({ _id: { $in: sampleFollowing } })
            .select("following")
            .lean();
        for (const u of hops) {
            for (const fid of (u.following || []).slice(0, 50)) {
                const s = String(fid || "");
                if (s && s !== String(userId)) network.add(s);
                if (network.size > 900) break;
            }
            if (network.size > 900) break;
        }
    }

    return [...network]
        .filter((id) => mongoose.isValidObjectId(id))
        .map((id) => new mongoose.Types.ObjectId(id));
}

async function fetchNetworkBehaviorWeights(postIds, networkObjIds, since) {
    if (!postIds.length || !networkObjIds.length) return new Map();

    const rows = await UserBehavior.aggregate([
        {
            $match: {
                postId: { $in: postIds },
                userId: { $in: networkObjIds },
                createdAt: { $gte: since },
                $or: [
                    { action: { $in: ["like", "comment", "share", "mcq_correct", "watchTime"] } },
                    { actionType: { $in: ["like", "comment", "share", "mcq_correct", "watchTime"] } },
                ],
            },
        },
        {
            $group: {
                _id: "$postId",
                weight: {
                    $sum: {
                        $switch: {
                            branches: [
                                { case: { $eq: ["$action", "like"] }, then: 4 },
                                { case: { $eq: ["$actionType", "like"] }, then: 4 },
                                { case: { $eq: ["$action", "comment"] }, then: 6 },
                                { case: { $eq: ["$actionType", "comment"] }, then: 6 },
                                { case: { $eq: ["$action", "share"] }, then: 5 },
                                { case: { $eq: ["$actionType", "share"] }, then: 5 },
                                { case: { $eq: ["$action", "mcq_correct"] }, then: 3 },
                                { case: { $eq: ["$actionType", "mcq_correct"] }, then: 3 },
                            ],
                            default: 1,
                        },
                    },
                },
            },
        },
    ]);

    const map = new Map();
    for (const r of rows) {
        map.set(String(r._id), Number(r.weight) || 0);
    }
    return map;
}

function trendingScore(post, { networkWeight, followingSet, now }) {
    const eng = Math.log1p(Number(post.engagementScore) || Number(post.likeCount) || 0);
    const recency = recencyNorm(post.createdAt, now);
    let score = eng * 4 + recency * 2.5;
    score += Math.log1p(networkWeight || 0) * 5;

    const authorId = post.author?._id
        ? String(post.author._id)
        : String(post.author || "");
    if (authorId && followingSet.has(authorId)) score += 1.8;

    const type = String(post.type || "").toLowerCase();
    if (type === "youtube") score += 0.6;
    if (type === "note_share") score += 0.5;
    if (type === "mcq" || type === "bank_share") score += 0.4;

    const minEng = (Number(post.likeCount) || 0) + (Number(post.commentCount) || 0);
    if (minEng > 0) score += 0.3;

    return score;
}

function sortTrendingScored(scored) {
    return [...scored].sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        const tb = new Date(b.post.createdAt || 0).getTime();
        const ta = new Date(a.post.createdAt || 0).getTime();
        if (tb !== ta) return tb - ta;
        return String(b.post._id).localeCompare(String(a.post._id));
    });
}

/**
 * Global trending candidate pool (100 posts) — cached in Redis to avoid repeated Mongo scans.
 * Per-user blocked authors are filtered after cache hit.
 */
async function fetchTrendingCandidatePool({ now, tag, populateAuthor }) {
    const retentionMs = Math.max(
        TREND_WINDOW_MS,
        (Number(process.env.FEED_RETENTION_DAYS || 120) || 120) * 24 * 60 * 60 * 1000,
    );
    const globalFilter = {
        isDeleted: false,
        isHidden: false,
        createdAt: { $gte: new Date(now - (tag ? retentionMs : TREND_WINDOW_MS)) },
    };
    if (tag) {
        const hashtagClause = buildHashtagPostMatcher(tag);
        if (hashtagClause) Object.assign(globalFilter, hashtagClause);
    }

    const cacheKey = tag ? `${TRENDING_REDIS_KEY}:tag:${tag}` : TRENDING_REDIS_KEY;

    try {
        const r = getRedisClient("high_frequency");
        const cached = await r.get(cacheKey);
        if (cached) {
            const parsed = JSON.parse(cached);
            if (Array.isArray(parsed) && parsed.length > 0) {
                return parsed.slice(0, CANDIDATE_POOL);
            }
        }
    } catch (cacheErr) {
        console.warn("[trendingFeed] Redis cache read failed:", cacheErr?.message || cacheErr);
    }

    const [byEngagement, byRecent] = await Promise.all([
        Post.find(globalFilter)
            .sort({ engagementScore: -1, createdAt: -1 })
            .limit(Math.ceil(CANDIDATE_POOL * 0.65))
            .populate(populateAuthor)
            .lean(),
        Post.find(globalFilter)
            .sort({ createdAt: -1 })
            .limit(Math.ceil(CANDIDATE_POOL * 0.45))
            .populate(populateAuthor)
            .lean(),
    ]);

    const byId = new Map();
    for (const p of [...byEngagement, ...byRecent]) {
        byId.set(String(p._id), p);
    }
    let rawPosts = [...byId.values()].slice(0, CANDIDATE_POOL);
    rawPosts = filterPostsFromDeletedAuthors(rawPosts);
    rawPosts = filterActiveExamCountdownRows(rawPosts, now);

    try {
        const r = getRedisClient("high_frequency");
        await r.setex(cacheKey, TRENDING_CACHE_TTL_SEC, JSON.stringify(rawPosts));
    } catch (cacheErr) {
        console.warn("[trendingFeed] Redis cache write failed:", cacheErr?.message || cacheErr);
    }

    return rawPosts;
}

/** Drop posts from blocked/self authors after global cache hit. */
function filterPostsForUser(rawPosts, excludeObjIds) {
    if (!excludeObjIds.length) return rawPosts;
    const excluded = new Set(excludeObjIds.map((id) => String(id)));
    return rawPosts.filter((p) => {
        const authorId = p.author?._id
            ? String(p.author._id)
            : String(p.author || "");
        return !authorId || !excluded.has(authorId);
    });
}

/**
 * @param {string|import("mongoose").Types.ObjectId} userId
 * @param {{ cursorId?: string|null, limit?: number, category?: string|null, tag?: string|null }} options
 */
export async function getTrendingFeed(userId, options = {}) {
    const limit = Math.min(50, Math.max(1, Number(options.limit) || DEFAULT_LIMIT));
    const cursorId = options.cursorId ? String(options.cursorId).trim() : null;
    const tag = normalizeHashtagTag(options.tag || options.category || "");
    const userIdStr = String(userId);
    const headCacheKey = `${TRENDING_HEAD_CACHE_PREFIX}${userIdStr}:${tag || "all"}`;

    if (!cursorId) {
        try {
            const r = getRedisClient("high_frequency");
            const cached = await r.get(headCacheKey);
            if (cached) {
                const parsed = JSON.parse(cached);
                if (parsed && Array.isArray(parsed.data)) return parsed;
            }
        } catch {
            /* non-fatal */
        }
    }

    const now = Date.now();
    const sinceBehavior = new Date(now - NETWORK_BEHAVIOR_MS);

    const populateAuthor = populateMainUser(
        "author",
        "name photoUrl userId role bio targetExams accountDeletedAt",
    );

    const [currentUser, rawPostsFromPool] = await Promise.all([
        User.findById(userId)
            .select("following followers blockedUsers")
            .lean(),
        fetchTrendingCandidatePool({ now, tag, populateAuthor }),
    ]);

    const following = currentUser?.following || [];
    const followers = currentUser?.followers || [];
    const blockedUsers = currentUser?.blockedUsers || [];
    const excludeObjIds = [...blockedUsers.map(toObjectId), toObjectId(userId)].filter(Boolean);
    const followingSet = new Set(following.map((id) => String(id)));

    let rawPosts = filterPostsForUser(rawPostsFromPool, excludeObjIds);

    const networkObjIds = await buildNetworkObjectIds(userId, following, followers);
    const postObjIds = rawPosts.map((p) => p._id).filter(Boolean);
    const networkWeights = await fetchNetworkBehaviorWeights(
        postObjIds,
        networkObjIds,
        sinceBehavior,
    );

    const scored = rawPosts.map((post) => ({
        post,
        score: trendingScore(post, {
            networkWeight: networkWeights.get(String(post._id)) || 0,
            followingSet,
            now,
        }),
    }));

    const sorted = sortTrendingScored(scored);
    let startIdx = 0;
    if (cursorId) {
        const idx = sorted.findIndex((s) => String(s.post._id) === cursorId);
        startIdx = idx >= 0 ? idx + 1 : 0;
    }

    const pageSlice = sorted.slice(startIdx, startIdx + limit);
    const hasMore = startIdx + limit < sorted.length;

    let likedFlags;
    try {
        const r = getRedisClient("high_frequency");
        const pipeline = r.pipeline();
        for (const { post } of pageSlice) {
            pipeline.sismember(videoLikesSetKey(String(post._id)), userIdStr);
        }
        const results = await pipeline.exec();
        likedFlags = results.map(([err, val]) => !err && val === 1);
    } catch {
        likedFlags = pageSlice.map(() => false);
    }

    const enriched = await Promise.all(
        pageSlice.map(({ post, score }, i) => {
            const resolved = resolvePostR2Urls(post);
            const auth = resolved.author;
            if (auth && typeof auth === "object" && auth._id) {
                resolved.author = {
                    ...auth,
                    photoUrl: publicUserPhotoUrl(auth.photoUrl),
                };
            }
            const mediaUrl =
                resolved.r2MediaUrl ||
                resolved.videoUrl ||
                resolved.imageUrl ||
                resolved.hlsMasterUrl ||
                "";
            const networkBoost = networkWeights.get(String(post._id)) || 0;
            return expandPostMcqForClient({
                ...resolved,
                socialPostId: String(resolved._id),
                mediaUrl: mediaUrl || undefined,
                isLiked: likedFlags[i],
                isFollowingAuthor: followingSet.has(
                    String(resolved.author?._id || ""),
                ),
                likeCount: resolved.likeCount || 0,
                commentCount: resolved.commentCount || 0,
                viewCount: resolved.viewCount ?? 0,
                _feedSource: "trending",
                _trendingScore: Math.round(score * 100) / 100,
                _networkEngagement: networkBoost,
                trendingHint:
                    networkBoost > 0
                        ? "Trending in your network"
                        : Number(resolved.engagementScore) > 4
                        ? "Trending now"
                        : undefined,
            });
        }),
    );

    await mergeViewBufferIntoPostDocs(enriched);

    const nextCursor =
        hasMore && pageSlice.length > 0
            ? String(pageSlice[pageSlice.length - 1].post._id)
            : null;

    const payload = {
        data: enriched,
        hasMore,
        nextCursor,
    };

    if (!cursorId) {
        try {
            const r = getRedisClient("high_frequency");
            await r.setex(headCacheKey, TRENDING_HEAD_CACHE_TTL_SEC, JSON.stringify(payload));
        } catch {
            /* non-fatal */
        }
    }

    return payload;
}
