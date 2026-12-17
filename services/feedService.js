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
import { publicUserPhotoUrl } from "../utils/resolveUserPhotoUrl.js";
import { filterPostsFromDeletedAuthors } from "../utils/activeUser.js";
import { getRedisClient } from "../config/redis.js";
import { filterActiveExamCountdownRows } from "./examCountdownService.js";

const PAGE_SIZE = 15;
const CANDIDATE_POOL = 35;
const FORYOU_HEAD_CACHE_TTL_SEC = 90;
const FORYOU_HEAD_CACHE_PREFIX = "feed:foryou:head:";

async function readForYouHeadCache(userId) {
    if (!userId) return null;
    try {
        const r = getRedisClient("high_frequency");
        const raw = await r.get(`${FORYOU_HEAD_CACHE_PREFIX}${userId}`);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return parsed && Array.isArray(parsed.data) ? parsed : null;
    } catch {
        return null;
    }
}

async function writeForYouHeadCache(userId, payload) {
    if (!userId || !payload) return;
    try {
        const r = getRedisClient("high_frequency");
        await r.setex(
            `${FORYOU_HEAD_CACHE_PREFIX}${userId}`,
            FORYOU_HEAD_CACHE_TTL_SEC,
            JSON.stringify(payload),
        );
    } catch {
        /* non-fatal */
    }
}

/** For You: following → admin → user's target exam / matched category → rest. */
function prioritizeForYouFeedOrder(posts, following, userTargetExams) {
    if (!Array.isArray(posts) || posts.length === 0) return posts;
    const followingSet = new Set((following || []).map((id) => String(id)));
    const examsLower = (userTargetExams || []).map((e) => String(e).toLowerCase().trim()).filter(Boolean);

    const tier = (p) => {
        const aid = p.author?._id ? String(p.author._id) : "";
        if (aid && followingSet.has(aid)) return 4;
        if (String(p.author?.role || "").toLowerCase() === "admin") return 3;
        if (p._matchedCategory) return 2;
        if (examsLower.length) {
            const tags = [...(p.targetExams || []), p.categoryTag].filter(Boolean);
            if (
                tags.some((te) => {
                    const t = String(te).toLowerCase();
                    return examsLower.some((ue) => t.includes(ue) || ue.includes(t));
                })
            ) {
                return 2;
            }
        }
        if (p.isFollowingAuthor) return 4;
        return 0;
    };

    return [...posts].sort((a, b) => {
        const diff = tier(b) - tier(a);
        if (diff !== 0) return diff;
        return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
    });
}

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
        if (out.mediaUrl) {
            const u = toFullFeedMedia(out.mediaUrl);
            if (u) out.mediaUrl = u;
        }
        if (out.imageUrl) {
            const u = toFullFeedMedia(out.imageUrl);
            if (u) out.imageUrl = u;
        }
        if (out.noteMeta?.documentUrl) {
            const u = toFullFeedMedia(out.noteMeta.documentUrl);
            if (u) out.noteMeta = { ...out.noteMeta, documentUrl: u };
        }
        if (out.examCountdownMeta?.documentUrl) {
            const u = toFullFeedMedia(out.examCountdownMeta.documentUrl);
            if (u) out.examCountdownMeta = { ...out.examCountdownMeta, documentUrl: u };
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
 * @param {string|null} cursorId — ObjectId string of the last post on the previous page
 * @returns {Promise<{ data: object[], hasMore: boolean, nextCursor: string|null, profileSummary: object }>}
 */
export async function getPersonalizedFeed(userId, cursorId = null) {
    const userIdStr = String(userId);
    if (!cursorId) {
        const cachedHead = await readForYouHeadCache(userIdStr);
        if (cachedHead) return cachedHead;
    }

    const [currentUser, profile] = await Promise.all([
        User.findById(userId)
            .select("following blockedUsers targetExams")
            .lean(),
        buildUserProfile(userId),
    ]);

    const blockedUsers = currentUser?.blockedUsers || [];
    const following = currentUser?.following || [];

    const excludeObjIds = [...blockedUsers.map(toObjectId), toObjectId(userId)].filter(Boolean);

    const cursorObjId = cursorId ? toObjectId(cursorId) : null;
    const cursorFilter = cursorObjId ? { _id: { $lt: cursorObjId } } : {};

    const baseFilter = {
        isDeleted: false,
        isHidden: false,
        author: { $nin: excludeObjIds },
        // Hard-exclude any post whose author has a deleted-at timestamp
        // (the field is on the User doc, but Posts mirror the ref; filter is applied
        //  after populate via filterPostsFromDeletedAuthors — this DB-level gate only
        //  works if you backfill isDeleted=true on posts for deleted users via the cron).
    };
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
        select: "name photoUrl userId role targetExams bio accountDeletedAt",
    };

    let rawPosts = [];

    if (profile.isColdStart) {
        const [trending, fresh] = await Promise.all([
            Post.find({ ...baseFilter, ...cursorFilter })
                .sort({ engagementScore: -1, createdAt: -1 })
                .limit(22)
                .populate(populateAuthor)
                .lean(),
            Post.find({ ...baseFilter, ...cursorFilter })
                .sort({ createdAt: -1 })
                .limit(22)
                .populate(populateAuthor)
                .lean(),
        ]);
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
        const [tagFiltered, recentGlobal] = await Promise.all([
            Post.find({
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
                .lean(),
            Post.find({ ...baseFilter, ...cursorFilter })
                .sort({ _id: -1 })
                .limit(Math.min(20, CANDIDATE_POOL))
                .populate(populateAuthor)
                .lean(),
        ]);

        const byId = new Map();
        for (const p of [...recentGlobal, ...tagFiltered]) {
            byId.set(String(p._id), p);
        }
        rawPosts = [...byId.values()].slice(0, CANDIDATE_POOL);
    }

    if (rawPosts.length < CANDIDATE_POOL) {
        const have = new Set(rawPosts.map((p) => String(p._id)));
        const need = CANDIDATE_POOL - rawPosts.length;
        const filler = await Post.find({ ...baseFilter, ...cursorFilter })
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

    // Deduplicate candidate pool by _id before ranking (prevents same post appearing twice)
    const seenPostIds = new Set();
    rawPosts = rawPosts.filter((p) => {
        const id = p?._id ? String(p._id) : null;
        if (!id || seenPostIds.has(id)) return false;
        seenPostIds.add(id);
        return true;
    });

    rawPosts = filterPostsFromDeletedAuthors(rawPosts);
    rawPosts = filterActiveExamCountdownRows(rawPosts, Date.now());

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

    const followingSet = new Set(following.map((id) => String(id)));
    const userExamsLower = (currentUser?.targetExams || []).map((e) => String(e).toLowerCase().trim()).filter(Boolean);

    const scored = rawPosts.map((post, i) => {
        const popRaw = Math.log1p(Number(post.engagementScore) || Number(post.likeCount) || 0);
        const popNorm = (popRaw - pMin) / pSpan;
        const viralNorm = (viralRaw[i] - vMin) / vSpan;
        const recNorm = recencyNorm(post.createdAt, now);
        let s = dopamineRankScore(post, profile, popNorm, recNorm, viralNorm);
        const authorId = post.author?._id ? String(post.author._id) : "";
        if (authorId && followingSet.has(authorId)) s += 0.45;
        if (String(post.type || "").toLowerCase() === "youtube" && authorId && followingSet.has(authorId)) {
            s += 0.15;
        }
        if (String(post.author?.role || "").toLowerCase() === "admin") s += 0.38;
        if (userExamsLower.length) {
            const tags = [...(post.targetExams || []), post.categoryTag].filter(Boolean);
            if (
                tags.some((te) => {
                    const t = String(te).toLowerCase();
                    return userExamsLower.some((ue) => t.includes(ue) || ue.includes(t));
                })
            ) {
                s += 0.3;
            }
        }
        return { post, score: s };
    });

    const paced = buildPacedSequence(scored, profile, PAGE_SIZE);

    // SCALE-FIX 2.1: Redis pipeline SISMEMBER replaces post.likes?.some()
    // post.likes is hidden by select:false — the pipeline reads the live Redis set instead.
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
                photoUrl: publicUserPhotoUrl(auth.photoUrl),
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

    const ordered = prioritizeForYouFeedOrder(
        enriched,
        following,
        currentUser?.targetExams || []
    );

    const profileSummary = {
        topCategories: profile.topCategories.slice(0, 3),
        optimalDifficulty: profile.optimalDifficulty,
        dominantStream: profile.dominantStream,
        streamAffinity: profile.streamAffinity,
        needsRecoveryWin: profile.needsRecoveryWin,
        isColdStart: profile.isColdStart,
    };

    const hasMore = ordered.length >= PAGE_SIZE && rawPosts.length >= CANDIDATE_POOL;
    const nextCursor =
        hasMore && ordered.length > 0 ? String(ordered[ordered.length - 1]._id) : null;

    const payload = {
        data: ordered,
        hasMore,
        nextCursor,
        profileSummary,
    };

    if (!cursorId) {
        await writeForYouHeadCache(userIdStr, payload);
    }

    return payload;
}
