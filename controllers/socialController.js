/**
 * ======================================================================================
 * 🌐 TITAN SOCIAL CONTROLLER (v1.0 - Full Social Engine)
 * ======================================================================================
 * Handles: Follow/Unfollow, Block/Unblock, Feed Algorithm,
 *          Friend Suggestions, Posts, Likes, Comments, Notifications
 * Optimized for 50k+ users on 1GB VPS + Free MongoDB Atlas.
 * ======================================================================================
 */

import mongoose from "mongoose";
import User from "../models/userModel.js";
import Post from "../models/Post.js";
import SocialNotification from "../models/SocialNotification.js";
import QuestionBank from "../models/QuestionBank.js";
import {
    notifyFollow,
    notifyLike,
    notifyComment,
    notifyBankFlagged,
    sendPushNotification,
    isValidFcmDeviceToken,
} from "../services/pushNotification.js";
import {
    pushEngagementToUserIds,
    postCreatedPayload,
    newFriendFollowPayload,
} from "../services/engagementPushService.js";
import { notifyNetworkEngagementOnPost } from "../services/trendingNetworkPushService.js";
import { logPostEngagementBehavior } from "../services/feedBehaviorLog.js";
import { hardDeletePostById } from "../services/postHardDeleteService.js";
import { syncYoloFollowEdge } from "../services/followerReachService.js";
import { extractYoutubeMeta, isValidYoutubeMeta } from "../utils/extractYoutubeMeta.js";
import BankImport from "../models/BankImport.js";
import { trackEvent, getFeedProfile } from "../services/PsychProfilerService.js";
import redis from "../config/redis.js";
import { enrichFeedPostForClient, expandPostMcqForClient } from "../services/feedPostExpansion.js";
import { mergeViewBufferIntoPostDocs } from "../services/engagementService.js";
import {
    backfillProfileMirrorsForUser,
    createMirrorPostFromFeedPost,
    enrichProfilePostDoc,
    syncFeedPostCaptionForPost,
} from "../services/profilePostMirror.js";
import FeedPost from "../models/FeedPost.js";
import { resolvePostR2Urls } from "../services/feedService.js";
import { populateMainUser, mainUserModel } from "../utils/crossDbPopulate.js";
import { resolveUserPhotoUrl, publicUserPhotoUrl } from "../utils/resolveUserPhotoUrl.js";
import { filterPostsFromDeletedAuthors, isDeletedAccount } from "../utils/activeUser.js";
import { clearSmartFeedLruCache } from "../services/cacheService.js";
import { assertPostAllowed } from "../utils/postSpamFilter.js";
import {
    isFcmTokenSyncCached,
    markFcmTokenSyncCached,
} from "../services/fcmTokenSyncDedupe.js";
import { getTrendingHashtags } from "../services/feedEngagementService.js";
import {
    buildHashtagPostMatcher,
    extractHashtagsFromText,
    normalizeHashtagTag,
} from "../utils/hashtagFilter.js";

// ── WhatsApp Architecture: Redis-buffered notification writes ──────────────
import { bufferNotification } from "../services/notificationBuffer.js";
// ── WhatsApp Architecture: O(1) Redis Set block checks ────────────────────
import { addToBlockSet, removeFromBlockSet, invalidateBlockCache } from "../services/blockCacheService.js";
import {
    normalizeBlockTargetId,
    pullBlockedUser,
    resolveBlockRelation,
    userBlockedYouPayload,
    youBlockedUserPayload,
} from "../utils/blockHelpers.js";

// ======================================================
// 🛠️ HELPERS
// ======================================================

const toObjectId = (id) => {
    try { return new mongoose.Types.ObjectId(id); } 
    catch { return null; }
};

/** Resolve user by Mongo _id or public handle (`userId` field). */
async function resolveTargetUser(targetId, select = "name followers blockedUsers fcmToken") {
    const raw = String(targetId || "").trim();
    if (!raw) return null;
    const oid = toObjectId(raw);
    const query = oid
        ? { $or: [{ _id: oid }, { userId: raw }] }
        : { userId: raw };
    return User.findOne(query).select(select).lean();
}

// ======================================================
// 👥 FOLLOW SYSTEM
// ======================================================

/**
 * POST /social/follow/:targetId
 * Follow a user. Sends push notification.
 * Authenticated via Bearer JWT only (same as the rest of the API) — usable from the mobile app
 * when the user triggers "Follow back" from a push action without a separate browser session.
 */
export const followUser = async (req, res) => {
    try {
        const currentUserId = req.user._id || req.user.id;
        const { targetId } = req.params;

        const targetUser = await resolveTargetUser(targetId, "name followers blockedUsers accountDeletedAt +fcmToken +fcmTokens");
        if (!targetUser || isDeletedAccount(targetUser)) {
            return res.status(404).json({ success: false, message: "User not found." });
        }

        const targetObjId = targetUser._id.toString();

        if (currentUserId.toString() === targetObjId) {
            return res.status(400).json({ success: false, message: "You cannot follow yourself." });
        }

        const currentUser = await User.findById(currentUserId).select("name photoUrl following blockedUsers fcmToken").lean();
        if (!currentUser) {
            return res.status(401).json({ success: false, message: "Session invalid. Please log in again." });
        }

        // Block check
        if (targetUser.blockedUsers?.some(id => id.toString() === currentUserId.toString())) {
            return res.status(403).json({ success: false, message: "Action not allowed." });
        }

        const alreadyFollowing = (currentUser.following || []).some(
            id => id.toString() === targetObjId
        );
        if (alreadyFollowing) {
            return res.json({ success: true, message: "Already following.", isFollowing: true });
        }

        // Atomic update — no race conditions
        await Promise.all([
            User.findByIdAndUpdate(currentUserId, { $addToSet: { following: targetUser._id } }),
            User.findByIdAndUpdate(targetUser._id, { $addToSet: { followers: currentUserId } })
        ]);

        void syncYoloFollowEdge(currentUserId, targetObjId);

        // Buffer notification (WhatsApp architecture: insertMany every 30s, not per-event)
        await bufferNotification({
            recipient: targetUser._id,
            sender: currentUserId,
            type: 'follow',
            message: `${currentUser.name} started following you`,
            link: `/profile/${currentUserId}`
        });

        // Firebase push (non-blocking) — all devices, prefs-aware
        void pushEngagementToUserIds(
            [targetUser._id],
            newFriendFollowPayload({
                _id: currentUserId,
                name: currentUser.name,
                photoUrl: resolveUserPhotoUrl(currentUser.photoUrl),
            }),
            { actorId: String(currentUserId) },
        ).catch(() => {});

        res.json({ success: true, message: "Followed successfully.", isFollowing: true });

    } catch (err) {
        console.error("Follow Error:", err);
        res.status(500).json({ success: false, message: "Could not follow user." });
    }
};

/**
 * DELETE /social/follow/:targetId
 * Unfollow a user.
 */
export const unfollowUser = async (req, res) => {
    try {
        const currentUserId = req.user._id || req.user.id;
        const { targetId } = req.params;

        const targetUser = await resolveTargetUser(targetId, "_id");
        if (!targetUser) return res.status(404).json({ success: false, message: "User not found." });

        await Promise.all([
            User.findByIdAndUpdate(currentUserId, { $pull: { following: targetUser._id } }),
            User.findByIdAndUpdate(targetUser._id, { $pull: { followers: currentUserId } })
        ]);

        res.json({ success: true, message: "Unfollowed successfully.", isFollowing: false });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not unfollow." });
    }
};

// ======================================================
// 🚫 BLOCK SYSTEM
// ======================================================

/**
 * POST /social/block/:targetId
 * Block a user (also unfollows both ways).
 * WhatsApp Architecture: writes block to Redis Set for O(1) socket checks.
 */
export const blockUser = async (req, res) => {
    try {
        const currentUserId = req.user._id || req.user.id;
        const targetOid = normalizeBlockTargetId(req.params.targetId);

        if (!targetOid) {
            return res.status(400).json({ success: false, message: "Invalid user ID." });
        }
        if (currentUserId.toString() === targetOid.toString()) {
            return res.status(400).json({ success: false, message: "Cannot block yourself." });
        }

        await Promise.all([
            User.findByIdAndUpdate(currentUserId, { 
                $addToSet: { blockedUsers: targetOid },
                $pull: { following: targetOid, followers: targetOid }
            }),
            User.findByIdAndUpdate(targetOid, {
                $pull: { following: currentUserId, followers: currentUserId }
            })
        ]);

        await Promise.all([
            addToBlockSet(currentUserId.toString(), targetOid.toString()),
            invalidateBlockCache(currentUserId.toString()),
        ]);

        res.json({ success: true, message: "User blocked successfully." });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not block user." });
    }
};

/**
 * DELETE /social/block/:targetId
 * Unblock a user.
 * WhatsApp Architecture: removes block from Redis Set + invalidates cache.
 */
export const unblockUser = async (req, res) => {
    try {
        const currentUserId = req.user._id || req.user.id;
        const targetOid = normalizeBlockTargetId(req.params.targetId);

        if (!targetOid) {
            return res.status(400).json({ success: false, message: "Invalid user ID." });
        }

        const removed = await pullBlockedUser(currentUserId, targetOid);

        await Promise.all([
            removeFromBlockSet(currentUserId.toString(), targetOid.toString()),
            invalidateBlockCache(currentUserId.toString()),
        ]);

        res.json({
            success: true,
            message: removed ? "User unblocked." : "User was not blocked.",
        });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not unblock." });
    }
};

/**
 * GET /social/blocked
 * Get list of blocked users.
 */
export const getBlockedUsers = async (req, res) => {
    try {
        const user = await User.findById(req.user._id || req.user.id)
            .populate("blockedUsers", "name photoUrl userId")
            .select("blockedUsers")
            .lean();

        res.json({ success: true, data: user?.blockedUsers || [] });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not fetch blocked users." });
    }
};

// ======================================================
// 📰 FEED ALGORITHM (The Core)
// ======================================================

/**
 * GET /social/feed?page=1&limit=10&category=SSC
 *
 * 🧠 PSYCHOLOGY-DRIVEN 4-TIER FEED ALGORITHM
 * ─────────────────────────────────────────────────────────────────
 * Tier 1 (50%): Following + Matches user's top interest categories/keywords
 *               → Highest relevance, always latest-first
 * Tier 2 (25%): Trending in user's interest categories (from anyone)
 *               → Exam-matched content from the broader community
 * Tier 3 (15%): Following feed (any topic, regardless of category match)
 *               → Social graph content — friends' activity
 * Tier 4 (10%): Latest public discovery (fallback for new users)
 *               → Ensures feed never feels empty
 *
 * Rules:
 * - Always sort by createdAt DESC within every tier (newest first)
 * - Never surface posts older than 30 days in Tier 1-3
 * - Blocked users always filtered out
 * - Profile-less (new user): Skip to Tier 3 → 4
 * ─────────────────────────────────────────────────────────────────
 */
export const getFeed = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const page  = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(20, parseInt(req.query.limit) || 10);
        const categoryFilter = req.query.category; // explicit category filter from frontend

        // ── 1. User context ──────────────────────────────────────────────
        const currentUser = await User.findById(userId)
            .select("following blockedUsers targetExams")
            .lean();

        const following    = currentUser?.following || [];
        const blockedUsers = currentUser?.blockedUsers || [];
        const targetExams  = currentUser?.targetExams || [];

        const excludeObjIds = [
            ...blockedUsers.map(id => toObjectId(id)),
            toObjectId(userId)
        ].filter(Boolean);

        const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        const sevenDaysAgo  = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

        const baseFilter = {
            isDeleted: false,
            isHidden:  false,
            author: { $nin: excludeObjIds }
        };

        // ── 2. Psychology profile ────────────────────────────────────────
        const profile = await getFeedProfile(userId);
        const profileCategories = (profile?.topCategories || []).map(c => c.category);
        const profileKeywords   = profile?.topKeywords || [];
        const engagementLevel   = profile?.engagementLevel || 'new';

        // Effective interest list: profile + user's declared exams + optional frontend filter
        let interestCategories = [...new Set([
            ...(categoryFilter ? [categoryFilter] : []),
            ...profileCategories,
            ...targetExams
        ])].slice(0, 8);

        const followingObjIds = following.map(id => toObjectId(id)).filter(Boolean);
        const hasFollowing    = followingObjIds.length > 0;
        const hasInterests    = interestCategories.length > 0;

        // ── 3. Tier allocation ─────────────────────────────────────────────
        //  Adjusted based on engagement level:
        //  high:   50% T1 | 25% T2 | 15% T3 | 10% T4
        //  medium: 40% T1 | 25% T2 | 20% T3 | 15% T4
        //  low/new:20% T1 | 15% T2 | 30% T3 | 35% T4
        const alloc = engagementLevel === 'high'   ? [0.50, 0.25, 0.15, 0.10]
                    : engagementLevel === 'medium' ? [0.40, 0.25, 0.20, 0.15]
                    : /* low/new */                  [0.20, 0.15, 0.30, 0.35];

        const [t1Max, t2Max, t3Max] = alloc.map(a => Math.max(1, Math.ceil(limit * a)));

        const collected = []; // final merged posts
        const seenIds   = new Set();

        const addPosts = (posts, tier) => {
            for (const p of posts) {
                const id = p._id.toString();
                if (!seenIds.has(id)) {
                    seenIds.add(id);
                    collected.push({ ...p, _feedTier: tier });
                }
            }
        };

        // ── Reusable post query helper ────────────────────────────────────
        const fetchPosts = (filter, count, sortObj = { createdAt: -1 }) =>
            Post.find(filter)
                .sort(sortObj)
                .limit(count)
                .populate(populateMainUser("author", "name photoUrl userId role targetExams bio accountDeletedAt"))
                .lean();

        // Category interest matcher ($or combining targetExams + keywords)
        const interestMatcher = hasInterests ? {
            $or: [
                { targetExams: { $in: interestCategories } },
                ...(profileKeywords.length > 0
                    ? [{ keywords: { $regex: profileKeywords.slice(0, 6).join('|'), $options: 'i' } }]
                    : [])
            ]
        } : {};

        // ── TIER 1: Following + Interest match ────────────────────────────
        if (hasFollowing && hasInterests && collected.length < t1Max) {
            const t1 = await fetchPosts({
                ...baseFilter,
                author: { $in: followingObjIds, $nin: excludeObjIds },
                createdAt: { $gte: thirtyDaysAgo },
                ...interestMatcher
            }, t1Max);
            addPosts(t1, 1);
        }

        // ── TIER 2: Community trending in user interests ──────────────────
        if (hasInterests && collected.length < t1Max + t2Max) {
            const needed = (t1Max + t2Max) - collected.length;
            const excludeT2 = [
                ...[...seenIds].map(toObjectId).filter(Boolean),
                ...excludeObjIds
            ];
            const t2 = await fetchPosts({
                ...baseFilter,
                _id:    { $nin: excludeT2 },
                author: { $nin: excludeObjIds },
                createdAt: { $gte: sevenDaysAgo },
                ...interestMatcher
            }, needed, { engagementScore: -1, createdAt: -1 });
            addPosts(t2, 2);
        }

        // ── TIER 3: Following (any topic, not interest-restricted) ─────────
        if (hasFollowing && collected.length < t1Max + t2Max + t3Max) {
            const needed = (t1Max + t2Max + t3Max) - collected.length;
            const t3 = await fetchPosts({
                ...baseFilter,
                _id:    { $nin: [...seenIds].map(toObjectId).filter(Boolean) },
                author: { $in: followingObjIds, $nin: excludeObjIds },
                createdAt: { $gte: thirtyDaysAgo }
            }, needed);
            addPosts(t3, 3);
        }

        // ── TIER 4: Latest discovery (new user fallback + remainder fill) ──
        if (collected.length < limit) {
            const needed = limit - collected.length;
            const t4 = await fetchPosts({
                ...baseFilter,
                _id: { $nin: [...seenIds].map(toObjectId).filter(Boolean) }
            }, needed);
            addPosts(t4, 4);
        }

        // ── 4. Paginate collected posts (page-based slicing) ──────────────
        //   Since we collected up to `limit` fresh posts, pagination is
        //   offset-based: page 1 = first `limit`, page 2 = skip previous IDs from Redis
        //   For simplicity: use skip on the combined result (good enough for page 1-5)
        const skip = (page - 1) * limit;
        let pagePosts = filterPostsFromDeletedAuthors(collected.slice(skip, skip + limit));

        // If we ran out of collected (page > 1), re-query with explicit skip
        if (pagePosts.length === 0 && page > 1) {
            const fallback = await fetchPosts({
                ...baseFilter,
                author: { $nin: excludeObjIds }
            }, limit, { createdAt: -1 });
            filterPostsFromDeletedAuthors(fallback).forEach((p) => {
                pagePosts.push({ ...p, _feedTier: 4 });
            });
        }

        pagePosts = filterPostsFromDeletedAuthors(pagePosts);

        // ── 5. Enrich with interaction flags ─────────────────────────────
        const enriched = await Promise.all(pagePosts.map(post => {
            const matchedCategory = interestCategories.find(cat =>
                (post.targetExams || []).some(e => e.toLowerCase().includes(cat.toLowerCase())) ||
                (post.keywords || '').toLowerCase().includes(cat.toLowerCase())
            );

            const auth = post.author;
            const resolvedAuthor =
                auth && typeof auth === "object" && auth._id
                    ? { ...auth, photoUrl: publicUserPhotoUrl(auth.photoUrl) }
                    : auth;

            return expandPostMcqForClient({
                ...post,
                author:            resolvedAuthor,
                isLiked:           post.likes?.some(id => id.toString() === userId.toString()) || false,
                isFollowingAuthor: following.some(id => id.toString() === post.author?._id?.toString()) || false,
                likeCount:         post.likeCount  || post.likes?.length  || 0,
                commentCount:      post.commentCount || post.comments?.length || 0,
                viewCount:         post.viewCount ?? 0,
                likes:             undefined,
                comments:          undefined,
                _feedTier:        post._feedTier,
                _matchedCategory: matchedCategory || null
            });
        }));

        await mergeViewBufferIntoPostDocs(enriched);

        // ── 6. Profile summary for frontend ──────────────────────────────
        const profileSummary = profile ? {
            topCategories: profileCategories.slice(0, 3),
            engagementLevel
        } : null;

        res.json({
            success: true,
            data: enriched,
            hasMore: enriched.length >= limit,
            page,
            profileSummary   // → frontend uses to show "Personalized for #SSC"
        });

    } catch (err) {
        console.error("Feed Error:", err);
        res.status(500).json({ success: false, message: "Could not load feed." });
    }
};

// ======================================================
// 🤝 FRIEND SUGGESTIONS ALGORITHM
// ======================================================

/** Deterministic shuffle so pull-to-refresh returns a different order. */
function seededShuffle(items, seed) {
    const arr = [...items];
    let s = Math.abs(Number(seed) || Date.now()) % 2147483647;
    if (s === 0) s = 1;
    for (let i = arr.length - 1; i > 0; i -= 1) {
        s = (s * 1103515245 + 12345) % 2147483647;
        const j = s % (i + 1);
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

function buildSuggestionReason({
    isFriend,
    followedByConnectionName,
    followsYou,
    sharedExam,
}) {
    if (isFriend) return "Friends";
    if (followedByConnectionName) {
        return `${followedByConnectionName} is also following`;
    }
    if (followsYou) return "Follows you";
    if (sharedExam) return `Studies ${sharedExam}`;
    return "People you may know";
}

function escapeRegex(s) {
    return String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Absolute avatar URL for mobile clients; blank when default placeholder. */
function suggestionPhotoUrl(raw) {
    return publicUserPhotoUrl(raw);
}

function competitorSearchScore(u, q) {
    const needle = String(q || "").trim().toLowerCase();
    if (!needle) return 0;

    let score = 0;
    const name = String(u?.name || "").toLowerCase();
    const state = String(u?.state || "").toLowerCase();
    const location = String(u?.location || "").toLowerCase();
    const bio = String(u?.bio || "").toLowerCase();
    const userId = String(u?.userId || "").toLowerCase();
    const exams = (u?.targetExams || []).map((e) => String(e).toLowerCase());

    if (name === needle) score += 120;
    else if (name.startsWith(needle)) score += 90;
    else if (name.includes(needle)) score += 70;

    for (const exam of exams) {
        if (exam === needle) score += 85;
        else if (exam.startsWith(needle)) score += 65;
        else if (exam.includes(needle)) score += 55;
    }

    if (state.includes(needle) || location.includes(needle)) score += 50;
    if (userId.includes(needle)) score += 45;
    if (bio.includes(needle)) score += 25;

    if (!score) {
        const haystack = [name, state, location, bio, userId, ...exams].join(" ");
        if (haystack.includes(needle)) score += 15;
    }

    return score;
}

/**
 * GET /social/suggestions?limit=8&seed=123&exclude=id1,id2&q=ssc
 *
 * Rotating random suggestions (feed strip = 8 fresh faces each refresh):
 * - MongoDB $sample pulls a new random slice of eligible users every request
 * - `exclude` skips recently shown ids (client sends last batch)
 * - Friends (both follow) / follows-you / via-your-following get priority slots; rest random
 */
export const getFriendSuggestions = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 8));
        const seed = parseInt(req.query.seed, 10) || Date.now();
        const searchQ = String(req.query.q || "").trim();
        const excludeParam = String(req.query.exclude || "")
            .split(",")
            .map((s) => s.trim())
            .filter((id) => mongoose.Types.ObjectId.isValid(id));

        const currentUser = await User.findById(userId)
            .select("following followers blockedUsers targetExams")
            .lean();

        const following = (currentUser?.following || []).map((id) => id.toString());
        const followingSet = new Set(following);
        const blockedUsers = (currentUser?.blockedUsers || []).map((id) => id.toString());
        const targetExams = currentUser?.targetExams || [];
        const selfId = userId.toString();

        const excludeIds = new Set([selfId, ...following, ...blockedUsers, ...excludeParam]);
        const excludeOids = [...excludeIds]
            .map((id) => toObjectId(id))
            .filter(Boolean);

        const followers = (currentUser?.followers || [])
            .map((id) => id.toString())
            .filter((id) => !excludeIds.has(id));

        const baseMatch = {
            _id: { $nin: excludeOids },
            isBanned: { $ne: true },
            accountDeletedAt: null,
            name: { $exists: true, $nin: [null, ""] },
        };
        const matchStage = {
            ...baseMatch,
            $or: [
                { isProfileComplete: true },
                { isProfileComplete: { $exists: false } },
            ],
        };

        const countEligible = await User.countDocuments(matchStage);
        if (countEligible === 0) {
            return res.json({ success: true, data: [] });
        }

        const sampleSize = Math.min(countEligible, Math.min(200, Math.max(limit * 20, 80)));
        let randomPool = await User.aggregate([
            { $match: matchStage },
            { $sample: { size: sampleSize } },
            {
                $project: {
                    name: 1,
                    photoUrl: 1,
                    userId: 1,
                    targetExams: 1,
                    bio: 1,
                    state: 1,
                    location: 1,
                    role: 1,
                    followers: 1,
                    followersCount: 1,
                    following: 1,
                },
            },
        ]);

        if (randomPool.length < limit && excludeParam.length > 0) {
            const retryExclude = [selfId, ...following, ...blockedUsers];
            const retryOids = retryExclude.map((id) => toObjectId(id)).filter(Boolean);
            const retryCount = await User.countDocuments({ ...matchStage, _id: { $nin: retryOids } });
            const retrySample = Math.min(retryCount || 0, sampleSize);
            if (retrySample > 0) {
            randomPool = await User.aggregate([
                { $match: { ...matchStage, _id: { $nin: retryOids } } },
                { $sample: { size: retrySample } },
                {
                    $project: {
                        name: 1,
                        photoUrl: 1,
                        userId: 1,
                        targetExams: 1,
                        bio: 1,
                        role: 1,
                        followers: 1,
                        followersCount: 1,
                        following: 1,
                    },
                },
            ]);
            }
        }

        const poolById = new Map(randomPool.map((u) => [u._id.toString(), u]));

        const followerPick = seededShuffle(followers, seed + 7).slice(0, 12);
        if (followerPick.length) {
            const followerRows = await User.find({
                _id: { $in: followerPick.map((id) => toObjectId(id)).filter(Boolean) },
                isBanned: false,
                accountDeletedAt: null,
            })
                .select("name photoUrl userId targetExams bio state location followers followersCount role following")
                .lean();
            for (const u of followerRows) poolById.set(u._id.toString(), u);
        }

        if (searchQ.length >= 1) {
            const rx = new RegExp(escapeRegex(searchQ), "i");
            const textMatches = await User.find({
                ...matchStage,
                $or: [
                    { name: rx },
                    { targetExams: rx },
                    { state: rx },
                    { location: rx },
                    { bio: rx },
                    { userId: rx },
                ],
            })
                .select("name photoUrl userId targetExams bio state location followers followersCount role following")
                .sort({ lastActive: -1 })
                .limit(Math.min(80, Math.max(limit * 4, 40)))
                .lean();
            for (const u of textMatches) poolById.set(u._id.toString(), u);
        }

        if (poolById.size === 0) {
            return res.json({ success: true, data: [] });
        }

        const followingNameById = new Map();
        if (following.length) {
            const followingRows = await User.find({
                _id: { $in: following.map((id) => toObjectId(id)).filter(Boolean) },
                accountDeletedAt: null,
            })
                .select("name")
                .lean();
            for (const row of followingRows) {
                followingNameById.set(row._id.toString(), row.name || "");
            }
        }

        const scored = [...poolById.values()].map((u) => {
            const id = u._id.toString();
            const theirFollowers = new Set((u.followers || []).map((x) => x.toString()));
            const iFollowThem = followingSet.has(id);
            const followsYou = followers.includes(id);
            // Friend = both follow each other (mutual follow)
            const isFriend = iFollowThem && followsYou;

            let followedByConnectionId = null;
            if (!isFriend) {
                for (const fid of following) {
                    if (theirFollowers.has(fid)) {
                        followedByConnectionId = fid;
                        break;
                    }
                }
            }
            const followedByConnectionName = followedByConnectionId
                ? (followingNameById.get(followedByConnectionId) || null)
                : null;

            const sharedExam = targetExams.find((e) => (u.targetExams || []).includes(e)) || null;
            return {
                u,
                id,
                isFriend,
                followedByConnectionId,
                followedByConnectionName,
                followsYou,
                sharedExam,
            };
        });

        const priorityCap = Math.min(2, Math.max(1, Math.floor(limit / 4)));
        const sameExamCap = Math.min(3, Math.max(1, Math.floor(limit / 3)));
        const friendPick = seededShuffle(
            scored.filter((r) => r.isFriend),
            seed,
        ).slice(0, priorityCap);
        const sameExamPick = seededShuffle(
            scored.filter((r) => r.sharedExam && !r.isFriend),
            seed + 17,
        ).slice(0, sameExamCap);
        const followsPick = seededShuffle(
            scored.filter((r) => !r.isFriend && !r.sharedExam && r.followsYou),
            seed + 11,
        ).slice(0, Math.max(0, priorityCap - friendPick.length));
        const viaFollowingPick = seededShuffle(
            scored.filter((r) =>
                !r.isFriend
                && !r.sharedExam
                && !r.followsYou
                && r.followedByConnectionId,
            ),
            seed + 19,
        ).slice(0, Math.min(2, Math.max(1, Math.floor(limit / 4))));

        const used = new Set([...friendPick, ...sameExamPick, ...followsPick, ...viaFollowingPick].map((r) => r.id));
        const randomRest = seededShuffle(
            scored.filter((r) => !used.has(r.id)),
            seed + 23,
        );

        let ordered;
        if (searchQ.length >= 1) {
            ordered = [...scored]
                .sort((a, b) => {
                    const scoreDiff = competitorSearchScore(b.u, searchQ) - competitorSearchScore(a.u, searchQ);
                    if (scoreDiff !== 0) return scoreDiff;
                    if (Boolean(b.isFriend) !== Boolean(a.isFriend)) {
                        return (b.isFriend ? 1 : 0) - (a.isFriend ? 1 : 0);
                    }
                    if (Boolean(b.followedByConnectionId) !== Boolean(a.followedByConnectionId)) {
                        return (b.followedByConnectionId ? 1 : 0) - (a.followedByConnectionId ? 1 : 0);
                    }
                    if (Boolean(b.sharedExam) !== Boolean(a.sharedExam)) {
                        return (b.sharedExam ? 1 : 0) - (a.sharedExam ? 1 : 0);
                    }
                    if (Boolean(b.followsYou) !== Boolean(a.followsYou)) {
                        return (b.followsYou ? 1 : 0) - (a.followsYou ? 1 : 0);
                    }
                    return 0;
                })
                .slice(0, limit);
        } else {
            ordered = [...friendPick, ...sameExamPick, ...followsPick, ...viaFollowingPick, ...randomRest].slice(0, limit);
        }

        const enriched = ordered.map((row) => {
            const {
                u,
                isFriend,
                followedByConnectionId,
                followedByConnectionName,
                followsYou,
                sharedExam,
            } = row;
            return {
                _id: u._id,
                name: u.name,
                photoUrl: suggestionPhotoUrl(u.photoUrl),
                userId: u.userId,
                targetExams: u.targetExams,
                primaryExam: (u.targetExams || [])[0] || null,
                sharedExam: sharedExam || null,
                state: u.state || "",
                location: u.location || "",
                bio: u.bio,
                role: u.role,
                followersCount: u.followers?.length || u.followersCount || 0,
                followsYou,
                isFollowing: false,
                isFriend,
                isMutualFollow: isFriend,
                followedByConnection: followedByConnectionId
                    ? { _id: followedByConnectionId, name: followedByConnectionName }
                    : null,
                mutualReason: buildSuggestionReason({
                    isFriend,
                    followedByConnectionName,
                    followsYou,
                    sharedExam,
                }),
                searchScore: searchQ ? competitorSearchScore(u, searchQ) : 0,
            };
        });

        res.json({ success: true, data: enriched });
    } catch (err) {
        console.error("Suggestions Error:", err);
        res.status(500).json({ success: false, message: "Could not fetch suggestions." });
    }
};

// ======================================================
// 📝 POSTS CRUD
// ======================================================

/**
 * POST /social/posts
 * Create a new post.
 */
export const createPost = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const { text, imageUrl, visibility, targetExams, type, mcq, youtubeUrl } = req.body;

        const spam = await assertPostAllowed(userId, { type, text, mcq, youtubeUrl });
        if (!spam.ok) {
            return res.status(spam.status).json({
                success: false,
                code: spam.code,
                message: spam.message,
            });
        }

        const user = await User.findById(userId).select("targetExams name followers photoUrl").lean();

        if (type === "youtube") {
            const urlRaw = String(youtubeUrl || text || "").trim();
            const meta = extractYoutubeMeta(urlRaw);
            if (!isValidYoutubeMeta(meta)) {
                return res.status(400).json({
                    success: false,
                    message: "Paste a valid YouTube video or playlist link (youtube.com or youtu.be).",
                });
            }
            const caption = String(text || "").trim().substring(0, 1000)
                || (meta.playlistId ? "📺 Class playlist" : "📺 Class video");
            const { resolveYoutubeThumbForMeta } = await import("../utils/youtubePushThumb.js");
            const { thumbUrl, videoId: resolvedVideoId } = await resolveYoutubeThumbForMeta(meta);

            const post = await Post.create({
                author: userId,
                type: "youtube",
                text: caption,
                imageUrl: thumbUrl,
                youtubeMeta: {
                    youtubeUrl: meta.youtubeUrl,
                    videoId: meta.videoId || resolvedVideoId || null,
                    playlistId: meta.playlistId,
                },
                visibility: visibility || "public",
                targetExams: targetExams || user?.targetExams || [],
            });

            await User.findByIdAndUpdate(userId, { $inc: { postCount: 1 } });

            const followerIds = (user?.followers || [])
                .map((id) => String(id))
                .filter((id) => id && id !== String(userId));
            if (followerIds.length) {
                const authorForPush = {
                    _id: userId,
                    name: user?.name,
                    photoUrl: user?.photoUrl,
                };
                void pushEngagementToUserIds(
                    followerIds,
                    postCreatedPayload(authorForPush, post),
                    { actorId: String(userId) },
                ).catch((notifyErr) => {
                    console.error("[social/createPost/youtube] follower push:", notifyErr?.message || notifyErr);
                });
            }

            const populated = await Post.findById(post._id)
                .populate(populateMainUser("author", "name photoUrl userId role bio"))
                .lean();

            clearSmartFeedLruCache();
            const enrichedYoutube = enrichFeedPostForClient({ ...populated, isLiked: false });
            return res.status(201).json({ success: true, data: enrichedYoutube });
        }

        if (type === "mcq") {
            const question = String(mcq?.question || "").trim();
            const rawOptions = Array.isArray(mcq?.options) ? mcq.options : [];
            const options = rawOptions.map((o) => String(o || "").trim()).filter(Boolean);
            if (!question) {
                return res.status(400).json({ success: false, message: "MCQ question is required." });
            }
            if (options.length < 2) {
                return res.status(400).json({ success: false, message: "MCQ needs at least 2 options." });
            }
            while (options.length < 4) {
                options.push(`Option ${String.fromCharCode(65 + options.length)}`);
            }
            const correctIndex = Math.min(
                3,
                Math.max(0, Number.isFinite(Number(mcq?.correctIndex)) ? Number(mcq.correctIndex) : 0),
            );
            const caption = String(text || question).trim().substring(0, 1000);

            const post = await Post.create({
                author: userId,
                type: "mcq",
                text: caption,
                mcq: {
                    question,
                    options: options.slice(0, 4),
                    correctIndex,
                    votes: [0, 0, 0, 0],
                },
                visibility: visibility || "public",
                targetExams: targetExams || user?.targetExams || [],
            });

            await User.findByIdAndUpdate(userId, { $inc: { postCount: 1 } });

            const followerIds = (user?.followers || [])
                .map((id) => String(id))
                .filter((id) => id && id !== String(userId));
            if (followerIds.length) {
                const authorForPush = {
                    _id: userId,
                    name: user?.name,
                    photoUrl: user?.photoUrl,
                };
                void pushEngagementToUserIds(
                    followerIds,
                    postCreatedPayload(authorForPush, post),
                    { actorId: String(userId) },
                ).catch((notifyErr) => {
                    console.error("[social/createPost/mcq] follower push:", notifyErr?.message || notifyErr);
                });
            }

            const populated = await Post.findById(post._id)
                .populate(populateMainUser("author", "name photoUrl userId role bio"))
                .lean();

            clearSmartFeedLruCache();
            return res.status(201).json({ success: true, data: { ...populated, isLiked: false } });
        }

        if (!text?.trim()) {
            return res.status(400).json({ success: false, message: "Post text is required." });
        }

        const post = await Post.create({
            author: userId,
            text: text.trim().substring(0, 1000),
            imageUrl: imageUrl || null,
            visibility: visibility || 'public',
            targetExams: targetExams || user?.targetExams || []
        });

        // Increment user post count
        await User.findByIdAndUpdate(userId, { $inc: { postCount: 1 } });

        // Notify followers (non-blocking) — catchy FCM + prefs + activityScope
        const followerIds = (user?.followers || [])
            .map((id) => String(id))
            .filter((id) => id && id !== String(userId));
        if (followerIds.length) {
            const authorForPush = {
                _id: userId,
                name: user?.name,
                photoUrl: user?.photoUrl,
            };
            void pushEngagementToUserIds(
                followerIds,
                postCreatedPayload(authorForPush, post),
                { actorId: String(userId) },
            ).catch((notifyErr) => {
                console.error("[social/createPost] follower push:", notifyErr?.message || notifyErr);
            });
        }

        const populated = await Post.findById(post._id)
            .populate(populateMainUser("author", "name photoUrl userId role bio"))
            .lean();

        clearSmartFeedLruCache();
        res.status(201).json({ success: true, data: { ...populated, isLiked: false } });

    } catch (err) {
        console.error("Create Post Error:", err);
        res.status(500).json({ success: false, message: "Could not create post." });
    }
};

function normalizeAuthorUserId(userId) {
    try {
        return new mongoose.Types.ObjectId(String(userId));
    } catch {
        return null;
    }
}

/**
 * Resolve main-DB Post for author actions when client sends FeedPost `_id`,
 * Post `_id`, or a legacy row missing `postId` (auto-mirror on demand).
 * @returns {Promise<{ post: object, feedPostId: import("mongoose").Types.ObjectId | null } | null>}
 */
function feedPostOwnerId(feedRow) {
    const u = feedRow?.userId;
    if (u == null) return null;
    if (typeof u === "object" && u._id != null) return String(u._id);
    return String(u);
}

async function resolveAuthorOwnedPost(userId, postIdParam) {
    const raw = String(postIdParam || "").trim();
    if (!mongoose.isValidObjectId(raw)) return null;
    const uid = normalizeAuthorUserId(userId);
    if (!uid) return null;
    const uidStr = String(uid);

    let post = await Post.findOne({ _id: raw, author: uid, isDeleted: false }).lean();
    if (post) {
        const linked = await FeedPost.findOne({ postId: post._id, userId: uid }).select("_id").lean();
        return { post, feedPostId: linked?._id ?? null, feedOnly: false };
    }

    let feedRow = await FeedPost.findById(raw).lean();
    if (feedRow) {
        if (feedPostOwnerId(feedRow) !== uidStr) return null;
        if (feedRow.postId) {
            post = await Post.findOne({ _id: feedRow.postId, author: uid, isDeleted: false }).lean();
            if (post) return { post, feedPostId: feedRow._id, feedOnly: false };
        }
        try {
            const mirrored = await createMirrorPostFromFeedPost(feedRow, { incrementCount: false });
            post = await Post.findOne({ _id: mirrored._id, author: uid, isDeleted: false }).lean();
            if (post) return { post, feedPostId: feedRow._id, feedOnly: false };
        } catch (mirrorErr) {
            console.warn("[resolveAuthorOwnedPost] mirror failed:", mirrorErr?.message || mirrorErr);
        }
        return { post: null, feedPostId: feedRow._id, feedOnly: true };
    }

    feedRow = await FeedPost.findOne({ postId: raw, userId: uid }).select("_id postId").lean();
    if (feedRow) {
        post = await Post.findOne({ _id: raw, author: uid, isDeleted: false }).lean();
        if (post) return { post, feedPostId: feedRow._id, feedOnly: false };
    }

    return null;
}

/** Resolve Post for read/report when client may send FeedPost `_id`. */
async function resolveSocialPostById(postIdParam, select = "reports reportCount isHidden bankId type author examCountdownMeta") {
    const raw = String(postIdParam || "").trim();
    if (!mongoose.isValidObjectId(raw)) return null;

    let post = await Post.findOne({ _id: raw, isDeleted: false }).select(select).lean();
    if (post) return post;

    const feedRow = await FeedPost.findById(raw).select("postId").lean();
    if (feedRow?.postId) {
        post = await Post.findOne({ _id: feedRow.postId, isDeleted: false }).select(select).lean();
    }
    return post || null;
}

/**
 * DELETE /social/posts/:postId
 * Delete own post.
 */
export const deletePost = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const { postId: postIdParam } = req.params;

        const resolved = await resolveAuthorOwnedPost(userId, postIdParam);
        if (!resolved) {
            return res.status(404).json({ success: false, message: "Post not found." });
        }

        const deleteTarget = resolved.post?._id || resolved.feedPostId || postIdParam;
        const result = await hardDeletePostById(deleteTarget, { decrementAuthor: true });
        if (!result.deleted) {
            return res.status(404).json({ success: false, message: "Post not found." });
        }

        res.json({ success: true, message: "Post deleted.", hardDelete: true });
    } catch (err) {
        console.error("[social/deletePost]", err?.message || err);
        res.status(500).json({ success: false, message: "Could not delete post." });
    }
};

/**
 * PATCH /social/posts/:postId
 * Edit own post caption / MCQ / note text (author only).
 */
export const updatePost = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const { postId: postIdParam } = req.params;
        const { text, mcq, prizeText, examName, noteText } = req.body || {};

        const resolved = await resolveAuthorOwnedPost(userId, postIdParam);
        if (!resolved?.post) {
            return res.status(404).json({ success: false, message: "Post not found." });
        }

        const post = await Post.findOne({ _id: resolved.post._id, author: userId, isDeleted: false });
        if (!post) {
            return res.status(404).json({ success: false, message: "Post not found." });
        }

        const $set = {};

        if (text !== undefined) {
            $set.text = String(text || "").trim().substring(0, 1000);
        }

        if (post.type === "mcq" && mcq && typeof mcq === "object") {
            const question = String(mcq.question ?? post.mcq?.question ?? "").trim();
            const rawOptions = Array.isArray(mcq.options) ? mcq.options : post.mcq?.options || [];
            const options = rawOptions.map((o) => String(o || "").trim()).filter(Boolean);
            if (question) $set["mcq.question"] = question.substring(0, 2000);
            if (options.length >= 2) {
                while (options.length < 4) {
                    options.push(`Option ${String.fromCharCode(65 + options.length)}`);
                }
                $set["mcq.options"] = options.slice(0, 4);
                const correctIndex = Math.min(
                    3,
                    Math.max(
                        0,
                        Number.isFinite(Number(mcq.correctIndex))
                            ? Number(mcq.correctIndex)
                            : post.mcq?.correctIndex ?? 0,
                    ),
                );
                $set["mcq.correctIndex"] = correctIndex;
            }
        }

        if (post.type === "exam_countdown") {
            if (prizeText !== undefined) {
                $set["examCountdownMeta.prizeText"] = String(prizeText || "").trim().substring(0, 300);
            }
            if (examName !== undefined) {
                const name = String(examName || "").trim().substring(0, 200);
                if (name) {
                    $set["examCountdownMeta.examName"] = name;
                    $set.targetExams = [name];
                }
            }
        }

        if (post.type === "note_share") {
            const noteBody = noteText !== undefined ? noteText : text;
            if (noteBody !== undefined) {
                const trimmed = String(noteBody || "").trim().substring(0, 8000);
                $set["noteMeta.previewText"] = trimmed.substring(0, 500);
                if (post.noteMeta?.attachmentKind === "text" && trimmed) {
                    $set.text = trimmed.substring(0, 1000);
                }
            }
        }

        if (!Object.keys($set).length) {
            return res.status(400).json({ success: false, message: "Nothing to update." });
        }

        await Post.findByIdAndUpdate(post._id, { $set });
        if ($set.text !== undefined) {
            await syncFeedPostCaptionForPost(post._id, $set.text);
        }
        clearSmartFeedLruCache();

        const populated = await Post.findById(post._id)
            .populate(populateMainUser("author", "name photoUrl userId role"))
            .lean();

        res.json({
            success: true,
            message: "Post updated.",
            data: {
                ...populated,
                socialPostId: String(populated._id),
                postId: populated._id,
                feedPostId: resolved.feedPostId ? String(resolved.feedPostId) : undefined,
                isLiked: Array.isArray(populated.likes) && populated.likes.some((id) => String(id) === String(userId)),
            },
        });
    } catch (err) {
        console.error("[social/updatePost]", err?.message || err);
        res.status(500).json({ success: false, message: "Could not update post." });
    }
};

// ======================================================
// ❤️ LIKE SYSTEM
// ======================================================

/**
 * POST /social/posts/:postId/like
 * Toggle like on a post.
 */
export const toggleLike = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const { postId } = req.params;

        const post = await Post.findById(postId)
            .select("author likes likeCount targetExams type text imageUrl youtubeMeta noteMeta engagementScore")
            .lean();
        if (!post || post.isDeleted) {
            return res.status(404).json({ success: false, message: "Post not found." });
        }

        const hasLiked = post.likes.some(id => id.toString() === userId.toString());

        if (hasLiked) {
            // Unlike
            await Post.findByIdAndUpdate(postId, {
                $pull: { likes: userId },
                $inc: { likeCount: -1 }
            });
            return res.json({ success: true, liked: false });
        }

        // Like
        await Post.findByIdAndUpdate(postId, {
            $addToSet: { likes: userId },
            $inc: { likeCount: 1, engagementScore: 2 }
        });

        // Track like event for psychology profiling
        trackEvent(userId, 'LIKE_POST', {
            tags: post.targetExams || [],
            contentType: ['bank_share', 'bank_repost'].includes(post.type) ? 'bank' : 'post'
        });

        // Notify post author (not self-like)
        if (post.author.toString() !== userId.toString()) {
            const [sender, recipient] = await Promise.all([
                User.findById(userId).select("name photoUrl").lean(),
                User.findById(post.author).select("+fcmToken +fcmTokens").lean(),
            ]);

            // [FLAW-01] Deduplication guard — only create the notification if this
            // exact sender/post/type combination has never been recorded before.
            // Prevents like-cycle spam when a user rapidly likes and unlikes a post.
            const existingNotif = await SocialNotification.findOne({
                recipient: post.author,
                sender: userId,
                type: 'like',
                post: postId
            }).select('_id').lean();

            if (!existingNotif) {
                await bufferNotification({
                    recipient: post.author,
                    sender: userId,
                    type: 'like',
                    post: postId,
                    message: `${sender?.name} liked your post`,
                    link: `/feed`
                });

                // FCM push only fires on the very first like — no re-push on repeat likes
                if (recipient && sender) {
                    notifyLike(recipient, {
                        senderName: sender.name,
                        senderId: String(userId),
                        postId: String(postId),
                        senderAvatar: resolveUserPhotoUrl(sender.photoUrl) || "",
                    }).catch(() => {});
                }
            }

            logPostEngagementBehavior(userId, postId, "like").catch(() => {});
            notifyNetworkEngagementOnPost({
                actorId: String(userId),
                actor: sender,
                post,
                action: "like",
            }).catch(() => {});
        }

        res.json({ success: true, liked: true });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not update like." });
    }
};

// ======================================================
// 💬 COMMENTS
// ======================================================

/**
 * POST /social/posts/:postId/comments
 *
 * Same JWT-only auth as other social routes — works from in-app UI or push action replies.
 */
export const addComment = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const { postId: postIdParam } = req.params;
        const { text } = req.body;

        if (!text?.trim()) {
            return res.status(400).json({ success: false, message: "Comment text required." });
        }

        const resolved = await resolveSocialPostById(
            postIdParam,
            "author type targetExams isDeleted",
        );
        if (!resolved) {
            return res.status(404).json({ success: false, message: "Post not found." });
        }

        const post = await Post.findByIdAndUpdate(
            resolved._id,
            {
                $push: { comments: { author: userId, text: text.trim().substring(0, 500) } },
                $inc: { commentCount: 1, engagementScore: 3 }
            },
            { new: true }
        ).select("author comments commentCount type targetExams text imageUrl youtubeMeta noteMeta engagementScore");

        if (!post) return res.status(404).json({ success: false, message: "Post not found." });

        trackEvent(userId, 'COMMENT', {
            tags: post.targetExams || [],
            contentType: ['bank_share', 'bank_repost'].includes(post.type) ? 'bank' : 'post'
        });

        const canonicalPostId = String(resolved._id);

        // Notify post author
        if (post.author.toString() !== userId.toString()) {
            const [sender, recipient] = await Promise.all([
                User.findById(userId).select("name photoUrl").lean(),
                User.findById(post.author).select("+fcmToken +fcmTokens").lean()
            ]);

            await bufferNotification({
                recipient: post.author,
                sender: userId,
                type: 'comment',
                post: canonicalPostId,
                message: `${sender?.name} commented on your post`,
                link: `/feed`
            });

            if (recipient && sender) {
                notifyComment(recipient, {
                    senderName: sender.name,
                    senderId: String(userId),
                    postId: canonicalPostId,
                    senderAvatar: resolveUserPhotoUrl(sender.photoUrl) || "",
                }).catch(() => {});
            }

            logPostEngagementBehavior(userId, canonicalPostId, "comment").catch(() => {});
            notifyNetworkEngagementOnPost({
                actorId: String(userId),
                actor: sender,
                post,
                action: "comment",
            }).catch(() => {});
        }

        const newComment = post.comments[post.comments.length - 1];
        const populated = await Post.populate(newComment, {
            path: "author",
            model: mainUserModel(),
            select: "name photoUrl userId",
        });

        const a = populated.author;
        if (a && typeof a === "object" && a._id) {
            populated.author = { ...a, photoUrl: resolveUserPhotoUrl(a.photoUrl) };
        }

        res.status(201).json({ success: true, data: populated, commentCount: post.commentCount });
    } catch (err) {
        console.error("[social/addComment]", err?.message || err);
        res.status(500).json({ success: false, message: "Could not add comment." });
    }
};

/**
 * GET /social/posts/:postId/comments?page=1
 */
export const getComments = async (req, res) => {
    try {
        const { postId: postIdParam } = req.params;
        const page = parseInt(req.query.page) || 1;
        const limit = 20;
        const skip = (page - 1) * limit;

        const resolved = await resolveSocialPostById(postIdParam, "comments");
        if (!resolved) {
            return res.status(404).json({ success: false, message: "Post not found." });
        }

        const post = await Post.findById(resolved._id)
            .select("comments")
            .populate(populateMainUser("comments.author", "name photoUrl userId role"))
            .lean();

        if (!post) return res.status(404).json({ success: false, message: "Post not found." });

        const comments = (post.comments || [])
            .filter(c => !c.isDeleted)
            .reverse()
            .slice(skip, skip + limit)
            .map(c => {
                const a = c.author;
                if (a && typeof a === "object" && a._id) {
                    return { ...c, author: { ...a, photoUrl: resolveUserPhotoUrl(a.photoUrl) } };
                }
                return c;
            });

        res.json({ success: true, data: comments, hasMore: (post.comments || []).length > skip + limit });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not load comments." });
    }
};

// ======================================================
// 🚩 REPORT
// ======================================================

/**
 * POST /social/posts/:postId/report
 * Enhanced: tracks unique reporters, flags bank for admin review at 10 unique reports
 */
export const reportPost = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const { postId: postIdParam } = req.params;
        const { reason } = req.body;

        const reporter = await User.findById(userId).select("reportBanUntil").lean();
        if (reporter?.reportBanUntil && new Date(reporter.reportBanUntil) > new Date()) {
            const until = new Date(reporter.reportBanUntil);
            const untilLabel = until.toLocaleDateString("en-IN", {
                day: "numeric",
                month: "short",
                year: "numeric",
            });
            return res.status(403).json({
                success: false,
                code: "REPORT_BAN_ACTIVE",
                message: `You cannot report posts until ${untilLabel}. Admin flagged a false report.`,
                reportBanUntil: until.toISOString(),
            });
        }

        const post = await resolveSocialPostById(postIdParam);
        if (!post) return res.status(404).json({ success: false, message: "Post not found." });

        const postId = post._id;

        const alreadyReported = (post.reports || []).some(r => r.user.toString() === userId.toString());
        if (alreadyReported) {
            return res.json({ success: true, message: "Already reported." });
        }

        const updatedPost = await Post.findByIdAndUpdate(postId, {
            $push: { reports: { user: userId, reason: reason || "inappropriate" } },
            $inc: { reportCount: 1 },
            ...(post.type !== "exam_countdown" && post.reportCount >= 4 && { isHidden: true }),
        }, { new: true }).select("reportCount bankId type author examCountdownMeta");

        if (updatedPost.type === "exam_countdown" && updatedPost.reportCount >= 3) {
            const { applyExamCountdownReportAction, EXAM_COUNTDOWN_REPORT_HIDE_AT } = await import(
                "../services/examCountdownService.js"
            );
            if (updatedPost.reportCount >= EXAM_COUNTDOWN_REPORT_HIDE_AT) {
                await applyExamCountdownReportAction(postId, updatedPost.author);
            }
        }

        // Fraud detection: if it's a bank post AND 10+ unique reporters → flag bank for admin review
        if (updatedPost.reportCount >= 10 && updatedPost.bankId && ['bank_share', 'bank_repost'].includes(updatedPost.type)) {
            const bank = await QuestionBank.findById(updatedPost.bankId).select('adminStatus createdBy title');
            if (bank && !bank.adminStatus?.reportedForReview) {
                bank.adminStatus = { ...bank.adminStatus, reportedForReview: true };
                await bank.save();

                // Hide all feed posts for this bank immediately
                await Post.updateMany({ bankId: updatedPost.bankId }, { isHidden: true });

                // Notify creator: suspicious activity
                const creator = await User.findById(bank.createdBy).select('fcmToken').lean();
                await bufferNotification({
                    recipient: bank.createdBy,
                    sender: userId,
                    type: 'system',
                    bankId: updatedPost.bankId,
                    bankTitle: bank.title,
                    message: `⚠️ Your bank "${bank.title}" has been flagged for suspicious activity and is under admin review. It has been temporarily removed from feed.`,
                    link: '/spg/bank'
                });
                if (creator?.fcmToken) {
                    notifyBankFlagged(creator.fcmToken, { bankTitle: bank.title, isBanned: false }).catch(() => {});
                }
            }
        }

        res.json({ success: true, message: "Reported. Our team will review it. Thank you for keeping the community safe!" });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not report post." });
    }
};

/**
 * GET /social/friends?q=query
 * Search through following list for @mention autocomplete
 */
export const getFriendSearch = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const { q = '' } = req.query;
        const limit = 10;

        const currentUser = await User.findById(userId).select('following').lean();
        const following = (currentUser?.following || []).slice(0, 500); // max 500

        const searchFilter = {
            _id: { $in: following },
            isBanned: false,
            ...(q.trim() && { name: { $regex: q.trim(), $options: 'i' } })
        };

        const friends = await User.find(searchFilter)
            .select('name photoUrl userId _id')
            .limit(limit)
            .lean();

        res.json({ success: true, data: friends });
    } catch (err) {
        res.status(500).json({ success: false, data: [] });
    }
};

// ======================================================
// 🔔 NOTIFICATIONS
// ======================================================

/**
 * GET /social/notifications?page=1
 */
export const getNotifications = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = 20;
        const skip = (page - 1) * limit;

        const [notifications, unreadCount] = await Promise.all([
            SocialNotification.find({ recipient: userId })
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .populate("sender", "name photoUrl userId")
                .lean(),
            SocialNotification.countDocuments({ recipient: userId, isRead: false })
        ]);

        res.json({
            success: true,
            data: notifications,
            unreadCount,
            hasMore: notifications.length >= limit
        });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not load notifications." });
    }
};

/**
 * PUT /social/notifications/read-all
 */
export const markAllNotificationsRead = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        await SocialNotification.markAllRead(userId);
        if (redis?.status === "ready") {
            redis.del(`social:unread:${userId}`).catch(() => {});
        }
        res.json({ success: true, message: "All notifications marked as read." });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not mark notifications." });
    }
};

/**
 * PUT /social/notifications/:notifId/read
 */
export const markNotificationRead = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        await SocialNotification.findOneAndUpdate(
            { _id: req.params.notifId, recipient: userId },
            { $set: { isRead: true } }
        );
        if (redis?.status === "ready") {
            redis.del(`social:unread:${userId}`).catch(() => {});
        }
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not update notification." });
    }
};

/**
 * GET /social/notifications/count
 */
export const getUnreadCount = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const cacheKey = `social:unread:${userId}`;
        if (redis?.status === "ready") {
            const cached = await redis.get(cacheKey).catch(() => null);
            if (cached !== null && cached !== undefined) {
                res.set("Cache-Control", "private, max-age=10");
                res.set("X-Count-Cache", "HIT");
                return res.json({ success: true, count: Number(cached) || 0 });
            }
        }
        const count = await SocialNotification.getUnreadCount(userId);
        if (redis?.status === "ready") {
            redis.setex(cacheKey, 15, String(count)).catch(() => {});
        }
        res.set("Cache-Control", "private, max-age=10");
        res.set("X-Count-Cache", "MISS");
        res.json({ success: true, count });
    } catch (err) {
        res.status(500).json({ success: false, count: 0 });
    }
};

/**
 * DELETE /social/notifications/:notifId
 * Permanently delete a single notification from server (hard delete).
 */
export const deleteNotification = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const { notifId } = req.params;

        const result = await SocialNotification.findOneAndDelete({
            _id: notifId,
            recipient: userId
        });

        if (!result) {
            return res.status(404).json({ success: false, message: "Notification not found." });
        }

        if (redis?.status === "ready") {
            redis.del(`social:unread:${userId}`).catch(() => {});
        }
        res.json({ success: true, message: "Notification deleted." });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not delete notification." });
    }
};

/**
 * DELETE /social/notifications
 * Permanently delete ALL notifications for current user from server.
 */
export const deleteAllNotifications = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const result = await SocialNotification.deleteMany({ recipient: userId });
        if (redis?.status === "ready") {
            redis.del(`social:unread:${userId}`).catch(() => {});
        }
        res.json({ success: true, message: "All notifications deleted.", deleted: result.deletedCount });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not delete notifications." });
    }
};

/**
 * GET /social/posts/:postId
 * Get a single post by ID with full data for post detail view.
 */
export const getPostById = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const { postId } = req.params;

        let post = await Post.findOne({ _id: postId, isDeleted: false, isHidden: false })
            .populate(populateMainUser("author", "name photoUrl userId role bio targetExams"))
            .lean();

        if (!post) {
            const feedOnly = await FeedPost.findById(postId).lean();
            if (feedOnly) {
                try {
                    const mirrored = await createMirrorPostFromFeedPost(feedOnly, { incrementCount: false });
                    post = await Post.findOne({ _id: mirrored._id, isDeleted: false, isHidden: false })
                        .populate(populateMainUser("author", "name photoUrl userId role bio targetExams"))
                        .lean();
                } catch (mirrorErr) {
                    console.warn("[getPostById] FeedPost mirror failed:", mirrorErr?.message || mirrorErr);
                }
            }
        }

        if (!post) {
            return res.status(404).json({ success: false, message: "Post not found." });
        }

        // CRIT-02 FIX: Bi-directional block check.
        // Reject if the viewer blocked the author OR the author blocked the viewer.
        const authorId = post.author?._id;
        const [currentUser, postAuthor] = await Promise.all([
            User.findById(userId).select("blockedUsers").lean(),
            User.findById(authorId).select("blockedUsers").lean()
        ]);
        const { iBlockedThem, theyBlockedMe } = resolveBlockRelation(
            currentUser?.blockedUsers,
            postAuthor?.blockedUsers,
            userId,
            authorId,
        );
        if (theyBlockedMe) {
            return res.status(403).json(userBlockedYouPayload());
        }
        if (iBlockedThem) {
            return res.status(403).json(youBlockedUserPayload());
        }

        // Populate comments authors (latest 20)
        const commentsPopulated = (await Post.populate(post.comments?.slice(-20).reverse() || [], {
            path: "author",
            model: mainUserModel(),
            select: "name photoUrl userId",
        })).map(c => {
            const a = c.author;
            if (a && typeof a === "object" && a._id) {
                return { ...c, author: { ...a, photoUrl: resolveUserPhotoUrl(a.photoUrl) } };
            }
            return c;
        });

        const enriched = enrichProfilePostDoc(await expandPostMcqForClient({
            ...resolvePostR2Urls(post),
            isLiked: post.likes?.some(id => id.toString() === userId.toString()) || false,
            likeCount: post.likeCount || post.likes?.length || 0,
            commentCount: post.commentCount || post.comments?.length || 0,
            likes: undefined,
            comments: commentsPopulated,
            isOwnPost: post.author?._id?.toString() === userId.toString()
        }));

        res.json({ success: true, data: enriched });
    } catch (err) {
        console.error("getPostById Error:", err);
        res.status(500).json({ success: false, message: "Could not load post." });
    }
};

// ======================================================
// 📱 FCM TOKEN MANAGEMENT
// ======================================================

/**
 * POST /social/fcm-token
 * Google Play Compliance: device-bound FCM token storage.
 * Requires deviceId to support multi-device users & prevent token spoofing.
 * Stores tokens as fcmTokens.<deviceId> map inside the User document.
 */
export const saveFcmToken = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const { token, deviceId } = req.body;

        // Validate token presence and format
        if (!token || typeof token !== 'string') {
            return res.status(400).json({ success: false, message: "FCM token is required." });
        }
        const trimmed = token.trim();
        if (trimmed.length < 20 || trimmed.length > 4096) {
            return res.status(400).json({ success: false, message: "Invalid FCM token length." });
        }
        if (!isValidFcmDeviceToken(trimmed)) {
            return res.status(400).json({
                success: false,
                message: "Invalid token — use Play Store AIPC app, not Expo Go.",
            });
        }

        // deviceId is required for multi-device support and spoofing prevention
        if (!deviceId || typeof deviceId !== 'string' || !deviceId.trim()) {
            return res.status(400).json({ success: false, message: "deviceId is required." });
        }
        const safeDeviceId = deviceId.trim().replace(/[^a-zA-Z0-9_\-]/g, '').substring(0, 128);
        if (!safeDeviceId) {
            return res.status(400).json({ success: false, message: "Invalid deviceId format." });
        }

        try {
            if (await isFcmTokenSyncCached(userId, trimmed)) {
                return res.json({ success: true, message: "Token up to date" });
            }
        } catch {
            /* Redis down — fall through to MongoDB */
        }

        await User.findByIdAndUpdate(userId, {
            $set: {
                [`fcmTokens.${safeDeviceId}`]: trimmed,
                fcmToken: trimmed, // Backward compatibility with retentionEngine.js
            }
        });

        try {
            await markFcmTokenSyncCached(userId, trimmed);
        } catch {
            /* best-effort cache warm */
        }

        res.json({ success: true, message: "FCM token saved." });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not save token." });
    }
};

// ======================================================
// 👤 USER PROFILE (Social)
// ======================================================

/**
 * GET /social/profile/:userId
 * Get public social profile.
 */
export const getPublicProfile = async (req, res) => {
    try {
        const currentUserId = (req.user._id || req.user.id).toString();
        const { userId } = req.params;

        const [targetUser, currentUser] = await Promise.all([
            User.findOne({ $or: [{ _id: toObjectId(userId) }, { userId }] })
                .select(
                    "name photoUrl userId bio role headline targetExams postCount following followers createdAt " +
                    "goldBalance silverBalance xp wealthLevel isPremium isVip location state " +
                    "feedStreak feedXp feedLevel feedMilestones blockedUsers " +
                    "profile.qualification profile.institute profile.passingYear profile.city profile.targetExam"
                )
                .lean(),
            User.findById(currentUserId)
                .select("following blockedUsers")
                .lean()
        ]);

        if (!targetUser) return res.status(404).json({ success: false, message: "User not found." });

        const isBlocked = (currentUser?.blockedUsers || []).some(id => id.toString() === targetUser._id.toString());
        const hasBlockedYou = (targetUser.blockedUsers || []).some(id => id.toString() === currentUserId);
        const isFollowing = (currentUser?.following || []).some(id => id.toString() === targetUser._id.toString());
        const isFollowingMe = (targetUser.followers || []).some(id => id.toString() === currentUserId);

        const prof = targetUser.profile || {};
        const title =
            (typeof prof.qualification === "string" && prof.qualification.trim()) ||
            (targetUser.role === "admin" ? "Official" : "");

        res.json({
            success: true,
            data: {
                ...targetUser,
                photoUrl: resolveUserPhotoUrl(targetUser.photoUrl),
                title,
                wallet: {
                    gold: Number(targetUser.goldBalance) || 0,
                    silver: Number(targetUser.silverBalance) || 0,
                },
                stats: {
                    xp: Number(targetUser.xp) || 0,
                    wealthLevel: Number(targetUser.wealthLevel) || 1,
                    feedStreak: Number(targetUser.feedStreak) || 0,
                    feedXp: Number(targetUser.feedXp) || 0,
                    feedLevel: Number(targetUser.feedLevel) || 1,
                    feedMilestones: Array.isArray(targetUser.feedMilestones)
                        ? targetUser.feedMilestones.slice(0, 12)
                        : [],
                    isPremium: Boolean(targetUser.isPremium),
                    isVip: Boolean(targetUser.isVip),
                },
                memberSince: targetUser.createdAt || null,
                headline: typeof targetUser.headline === "string" ? targetUser.headline.trim() : "",
                followersCount: targetUser.followers?.length || 0,
                followingCount: targetUser.following?.length || 0,
                followers: undefined,
                following: undefined,
                isFollowing,
                isFollowingMe,
                isBlocked,
                hasBlockedYou,
                canMessage: !isBlocked && !hasBlockedYou && (isFollowing || isFollowingMe),
                isOwnProfile: targetUser._id.toString() === currentUserId
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not load profile." });
    }
};

// ======================================================
// 🔄 BANK REPOST
// ======================================================

/**
 * POST /social/posts/:postId/repost
 * Repost a bank_share or bank_repost into own feed.
 */
export const repostBankPost = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const { postId } = req.params;
        const { caption = '' } = req.body;

        const originalPost = await Post.findById(postId)
            .select('type bankId bankMeta author visibility')
            .lean();

        if (!originalPost) return res.status(404).json({ success: false, message: 'Post not found.' });
        if (!['bank_share', 'bank_repost'].includes(originalPost.type)) {
            return res.status(400).json({ success: false, message: 'Only bank posts can be reposted.' });
        }
        if (originalPost.author.toString() === userId.toString()) {
            return res.status(400).json({ success: false, message: 'You cannot repost your own share.' });
        }

        const repost = await Post.create({
            author: userId,
            type: 'bank_repost',
            text: caption.trim().substring(0, 500),
            bankId: originalPost.bankId,
            bankMeta: originalPost.bankMeta,
            originalPostId: postId,
            visibility: 'public',
            targetExams: originalPost.bankMeta?.tags || []
        });

        // Increment shareCount on original post
        Post.findByIdAndUpdate(postId, { $inc: { shareCount: 1, engagementScore: 1 } }).exec().catch(() => {});

        // Notify original author
        if (originalPost.author.toString() !== userId.toString()) {
            const sender = await User.findById(userId).select('name').lean();
            await bufferNotification({
                recipient: originalPost.author,
                sender: userId,
                type: 'bank_repost',
                post: repost._id,
                bankId: originalPost.bankId,
                bankTitle: originalPost.bankMeta?.title,
                message: `${sender?.name} reposted your bank "${originalPost.bankMeta?.title}"`,
                link: '/feed'
            });
        }

        User.findByIdAndUpdate(userId, { $inc: { postCount: 1 } }).exec().catch(() => {});

        const populated = await Post.findById(repost._id)
            .populate(populateMainUser("author", "name photoUrl userId role"))
            .lean();

        res.status(201).json({ success: true, data: { ...populated, isLiked: false } });
    } catch (err) {
        console.error('Repost Error:', err);
        res.status(500).json({ success: false, message: 'Could not repost.' });
    }
};

/**
 * GET /social/posts/:postId/import-status
 * Check if current user has already imported the bank from this post.
 */
export const getImportStatus = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const { postId } = req.params;

        const post = await Post.findById(postId).select('bankId').lean();
        if (!post?.bankId) return res.json({ success: true, imported: false });

        const imp = await BankImport.findOne({ bankId: post.bankId, importedBy: userId }).lean();
        res.json({ success: true, imported: !!imp });
    } catch (err) {
        res.json({ success: true, imported: false });
    }
};

/**
 * GET /social/profile/:userId/posts
 * Lean + newest-first + strip embedded comment/report blobs to keep RAM low on small VPS.
 */
export const getUserPosts = async (req, res) => {
    try {
        const currentUserId = (req.user._id || req.user.id).toString();
        const { userId } = req.params;
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = 10;
        const skip = (page - 1) * limit;

        const targetUser = await User.findOne({ $or: [{ _id: toObjectId(userId) }, { userId }] })
            .select("_id blockedUsers")
            .lean();

        if (!targetUser) return res.status(404).json({ success: false, message: "User not found." });

        const currentUser = await User.findById(currentUserId).select("blockedUsers").lean();
        const { iBlockedThem, theyBlockedMe } = resolveBlockRelation(
            currentUser?.blockedUsers,
            targetUser.blockedUsers,
            currentUserId,
            targetUser._id,
        );
        if (theyBlockedMe) return res.status(403).json(userBlockedYouPayload());
        if (iBlockedThem) return res.json({ success: true, data: [], hasMore: false });

        // Legacy feed/reel uploads may exist only on FeedPost — mirror into Post (page 1 only).
        if (page === 1) {
            try {
                await backfillProfileMirrorsForUser(targetUser._id);
            } catch (err) {
                console.warn("[getUserPosts] mirror backfill:", err?.message || err);
            }
        }

        const posts = await Post.find({ author: targetUser._id, isDeleted: false })
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .select("-comments -reports")
            .populate(populateMainUser("author", "name photoUrl userId role"))
            .lean();

        const enriched = posts.map((p) =>
            enrichProfilePostDoc({
                ...p,
                isLiked: p.likes?.some((id) => id.toString() === currentUserId) || false,
                likeCount: p.likeCount || p.likes?.length || 0,
                likes: undefined,
                comments: undefined,
            })
        );

        res.json({ success: true, data: enriched, hasMore: posts.length >= limit });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not load posts." });
    }
};

// ======================================================
// 👥 FOLLOWERS / FOLLOWING / LIKED LISTS
// ======================================================

/**
 * GET /social/profile/:userId/followers
 * Returns paginated list of followers for a user.
 */
export const getFollowersList = async (req, res) => {
    try {
        const currentUserId = (req.user._id || req.user.id).toString();
        const { userId } = req.params;
        const page  = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(50, parseInt(req.query.limit) || 20);
        const skip  = (page - 1) * limit;

        const targetUser = await User.findOne({ $or: [{ _id: toObjectId(userId) }, { userId }] })
            .select("followers blockedUsers")
            .lean();

        if (!targetUser) return res.json({ success: true, data: [], total: 0, hasMore: false });

        const currentUser = await User.findById(currentUserId).select("blockedUsers").lean();
        const { iBlockedThem, theyBlockedMe } = resolveBlockRelation(
            currentUser?.blockedUsers,
            targetUser.blockedUsers,
            currentUserId,
            userId,
        );
        if (theyBlockedMe) return res.status(403).json(userBlockedYouPayload());
        if (iBlockedThem) return res.json({ success: true, data: [], total: 0, hasMore: false });

        const followerIds = (targetUser.followers || []).slice(skip, skip + limit).map(id => toObjectId(id)).filter(Boolean);

        const currentUserFollowing = await User.findById(currentUserId).select("following").lean();
        const myFollowing = new Set((currentUserFollowing?.following || []).map(id => id.toString()));

        const users = await User.find({ _id: { $in: followerIds }, accountDeletedAt: null })
            .select("name photoUrl userId bio role")
            .lean();

        const data = users.map(u => ({
            ...u,
            isFollowing: myFollowing.has(u._id.toString()),
            isMe: u._id.toString() === currentUserId
        }));

        const activeTotal = await User.countDocuments({
            _id: { $in: (targetUser.followers || []).map(id => toObjectId(id)).filter(Boolean) },
            accountDeletedAt: null,
        });

        res.json({ success: true, data, total: activeTotal, hasMore: skip + limit < activeTotal });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not load followers." });
    }
};

/**
 * GET /social/profile/:userId/following
 * Returns paginated list of users this user follows.
 */
export const getFollowingList = async (req, res) => {
    try {
        const currentUserId = (req.user._id || req.user.id).toString();
        const { userId } = req.params;
        const page  = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(50, parseInt(req.query.limit) || 20);
        const skip  = (page - 1) * limit;

        const targetUser = await User.findOne({ $or: [{ _id: toObjectId(userId) }, { userId }] })
            .select("following blockedUsers")
            .lean();

        if (!targetUser) return res.json({ success: true, data: [], total: 0, hasMore: false });

        const currentUser = await User.findById(currentUserId).select("blockedUsers following").lean();
        const { iBlockedThem, theyBlockedMe } = resolveBlockRelation(
            currentUser?.blockedUsers,
            targetUser.blockedUsers,
            currentUserId,
            userId,
        );
        if (theyBlockedMe) return res.status(403).json(userBlockedYouPayload());
        if (iBlockedThem) return res.json({ success: true, data: [], total: 0, hasMore: false });

        const followingIds = (targetUser.following || []).slice(skip, skip + limit).map(id => toObjectId(id)).filter(Boolean);

        const myFollowing = new Set((currentUser?.following || []).map(id => id.toString()));

        const users = await User.find({ _id: { $in: followingIds }, accountDeletedAt: null })
            .select("name photoUrl userId bio role")
            .lean();

        const data = users.map(u => ({
            ...u,
            isFollowing: myFollowing.has(u._id.toString()),
            isMe: u._id.toString() === currentUserId
        }));

        const activeTotal = await User.countDocuments({
            _id: { $in: (targetUser.following || []).map(id => toObjectId(id)).filter(Boolean) },
            accountDeletedAt: null,
        });

        res.json({ success: true, data, total: activeTotal, hasMore: skip + limit < activeTotal });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not load following." });
    }
};

/**
 * GET /social/profile/:userId/liked
 * Returns posts liked by this user (own profile only, or public).
 */
export const getLikedPosts = async (req, res) => {
    try {
        const currentUserId = (req.user._id || req.user.id).toString();
        const { userId } = req.params;
        const page  = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(20, parseInt(req.query.limit) || 12);
        const skip  = (page - 1) * limit;

        const targetUser = await User.findOne({ $or: [{ _id: toObjectId(userId) }, { userId }] })
            .select("_id blockedUsers")
            .lean();

        if (!targetUser) return res.status(404).json({ success: false, message: "User not found." });

        const currentUser = await User.findById(currentUserId).select("blockedUsers").lean();
        const { iBlockedThem, theyBlockedMe } = resolveBlockRelation(
            currentUser?.blockedUsers,
            targetUser.blockedUsers,
            currentUserId,
            targetUser._id,
        );
        if (theyBlockedMe) return res.status(403).json(userBlockedYouPayload());
        if (iBlockedThem) return res.json({ success: true, data: [], hasMore: false });

        const posts = await Post.find({ likes: targetUser._id, isDeleted: false })
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .select("-comments -reports")
            .populate(populateMainUser("author", "name photoUrl userId role"))
            .lean();

        const enriched = posts.map((p) =>
            enrichProfilePostDoc({
                ...p,
                isLiked: true,
                likeCount: p.likeCount || p.likes?.length || 0,
                commentCount: p.commentCount || p.comments?.length || 0,
                likes: undefined,
                comments: undefined,
            })
        );

        res.json({ success: true, data: enriched, hasMore: posts.length >= limit });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not load liked posts." });
    }
};

// ======================================================
// 📍 NEARBY FRIENDS (Snap Map style — opt-in, jittered coords)
// ======================================================

function nearbyGeoHash(str) {
    let h = 2166136261;
    const s = String(str);
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

function nearbyJitterCoords(seed, lat, lng) {
    const h = nearbyGeoHash(seed);
    const spread = 0.012; // ~1.3 km — never expose exact home GPS (DPDP / Play Store)
    const dLat = (((h & 1023) / 1023) - 0.5) * spread;
    const dLng = ((((h >>> 10) & 1023) / 1023) - 0.5) * spread;
    return [lat + dLat, lng + dLng];
}

const NEARBY_ONLINE_WINDOW_MS = 5 * 60 * 1000;
/** DPDP Act 2023 — retain map pins only for recently active opted-in users. */
const NEARBY_RETENTION_DAYS = 30;

function buildNearbyLocationLabel(u, fp) {
    const parts = [fp.placeName, fp.district, fp.city, fp.region, u.state, u.location]
        .map((x) => (typeof x === "string" ? x.trim() : ""))
        .filter(Boolean);
    const seen = new Set();
    const unique = [];
    for (const p of parts) {
        const key = p.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        unique.push(p);
    }
    return unique.slice(0, 2).join(", ") || fp.country || "India";
}

function buildNearbyLastSeenLabel(lastActive, fpUpdatedAt) {
    const ref = fpUpdatedAt || lastActive;
    if (!ref) return "Offline · last location unknown";
    const ts = new Date(ref).getTime();
    if (!Number.isFinite(ts)) return "Offline · last location unknown";
    const diffSec = Math.floor((Date.now() - ts) / 1000);
    if (diffSec < NEARBY_ONLINE_WINDOW_MS / 1000) return "Online now";
    if (diffSec < 3600) return `Offline · ${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `Offline · ${Math.floor(diffSec / 3600)}h ago`;
    if (diffSec < 604800) return `Offline · ${Math.floor(diffSec / 86400)}d ago`;
    return `Offline · ${new Date(ref).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}`;
}

function haversineKm(lat1, lng1, lat2, lng2) {
    const R = 6371;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function formatDistanceKm(km) {
    if (!Number.isFinite(km)) return "";
    if (km < 1) return `${Math.max(100, Math.round(km * 1000))} m`;
    if (km < 10) return `${km.toFixed(1)} km`;
    return `${Math.round(km)} km`;
}

/** Bounding box for Mongo pre-filter (avoids scanning all 20k users). */
function nearbyBoundingBox(lat, lng, radiusKm) {
    const latDelta = radiusKm / 111.0;
    const cosLat = Math.max(0.15, Math.cos((lat * Math.PI) / 180));
    const lngDelta = radiusKm / (111.0 * cosLat);
    return {
        minLat: lat - latDelta,
        maxLat: lat + latDelta,
        minLng: lng - lngDelta,
        maxLng: lng + lngDelta,
    };
}

import { invalidateNearbyCacheForUser, nearbyCacheKey } from "../utils/nearbyCache.js";

/**
 * GET /social/nearby?lat=&lng=&radiusKm=50&limit=40
 * Scales to 20k+ users: bbox Mongo filter + 45s Redis cache + returns `meta.me` for Snap-style self pin.
 */
export const getNearbyUsers = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const lat = parseFloat(req.query.lat);
        const lng = parseFloat(req.query.lng);
        const radiusKm = Math.min(800, Math.max(1, parseFloat(req.query.radiusKm) || 50));
        const limit = Math.min(80, Math.max(1, parseInt(req.query.limit, 10) || 30));

        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
            return res.status(400).json({
                success: false,
                message: "lat and lng query params are required.",
            });
        }

        const selfId = userId.toString();
        const cacheKey = nearbyCacheKey(selfId, lat, lng, radiusKm);

        try {
            const cached = await redis.get(cacheKey);
            if (cached) {
                const payload = JSON.parse(cached);
                const freshPrivacy = await User.findById(userId)
                    .select("privacy.nearbyVisible")
                    .lean();
                if (payload?.meta) {
                    payload.meta.nearbyVisible = Boolean(freshPrivacy?.privacy?.nearbyVisible);
                }
                return res.json(payload);
            }
        } catch { /* cache optional */ }

        const bbox = nearbyBoundingBox(lat, lng, radiusKm);
        const activeSince = new Date(Date.now() - NEARBY_RETENTION_DAYS * 24 * 60 * 60 * 1000);

        const [currentUser, meDoc] = await Promise.all([
            User.findById(userId)
                .select("following blockedUsers targetExams privacy")
                .lean(),
            User.findById(userId)
                .select("name photoUrl userId bio targetExams xp goldBalance followersCount location state")
                .lean(),
        ]);

        const followingSet = new Set((currentUser?.following || []).map((id) => id.toString()));
        const blockedSet = new Set((currentUser?.blockedUsers || []).map((id) => id.toString()));
        const myExams = currentUser?.targetExams || [];

        const candidates = await User.find({
            _id: { $ne: userId },
            accountDeletedAt: null,
            isBanned: { $ne: true },
            "privacy.nearbyVisible": true,
            lastActive: { $gte: activeSince },
            "deviceFingerprint.gpsLat": { $gte: bbox.minLat, $lte: bbox.maxLat },
            "deviceFingerprint.gpsLng": { $gte: bbox.minLng, $lte: bbox.maxLng },
            name: { $exists: true, $nin: [null, ""] },
            $or: [
                { isProfileComplete: true },
                { isProfileComplete: { $exists: false } },
            ],
        })
            .select(
                "name photoUrl userId bio targetExams location state lastActive followers " +
                "xp wealthLevel goldBalance followersCount " +
                "deviceFingerprint.gpsLat deviceFingerprint.gpsLng deviceFingerprint.city " +
                "deviceFingerprint.district deviceFingerprint.region deviceFingerprint.placeName " +
                "deviceFingerprint.country deviceFingerprint.updatedAt",
            )
            .sort({ lastActive: -1 })
            .limit(300)
            .lean();

        const onlineWindowMs = NEARBY_ONLINE_WINDOW_MS;
        const now = Date.now();
        const scored = [];

        for (const u of candidates) {
            const id = u._id.toString();
            if (blockedSet.has(id)) continue;

            const fp = u.deviceFingerprint || {};
            const uLat = fp.gpsLat;
            const uLng = fp.gpsLng;
            if (!Number.isFinite(uLat) || !Number.isFinite(uLng)) continue;

            const distanceKm = haversineKm(lat, lng, uLat, uLng);
            if (distanceKm > radiusKm) continue;

            const [mapLat, mapLng] = nearbyJitterCoords(id, uLat, uLng);
            const sharedExam = myExams.find((e) => (u.targetExams || []).includes(e)) || null;
            const lastActiveMs = u.lastActive ? new Date(u.lastActive).getTime() : 0;
            const fpUpdatedMs = fp.updatedAt ? new Date(fp.updatedAt).getTime() : 0;
            const isOnline = lastActiveMs > 0 && now - lastActiveMs <= onlineWindowMs;
            const locationLabel = buildNearbyLocationLabel(u, fp);
            const lastSeenAgo = isOnline
                ? "Online now"
                : buildNearbyLastSeenLabel(u.lastActive, fp.updatedAt);

            scored.push({
                _id: id,
                userId: u.userId,
                name: u.name || "Examinee",
                photoUrl: resolveUserPhotoUrl(u.photoUrl),
                bio: u.bio || "",
                targetExams: u.targetExams || [],
                sharedExam,
                city: fp.city || u.location || u.state || "",
                locationLabel,
                lastSeenAgo,
                lastLocationAt: fp.updatedAt || u.lastActive || null,
                distanceKm: Math.round(distanceKm * 10) / 10,
                distanceLabel: formatDistanceKm(distanceKm),
                mapLat,
                mapLng,
                isOnline,
                isOfflinePin: !isOnline,
                isFollowing: followingSet.has(id),
                followsYou: (u.followers || []).some((fid) => fid.toString() === selfId),
                xp: Number(u.xp) || 0,
                wealthLevel: Number(u.wealthLevel) || 1,
                goldBalance: Number(u.goldBalance) || 0,
                followersCount: u.followersCount || (u.followers || []).length || 0,
            });
        }

        scored.sort((a, b) => a.distanceKm - b.distanceKm);

        const heatCells = new Map();
        for (const u of scored) {
            const key = `${Math.round(u.mapLat * 20)}_${Math.round(u.mapLng * 20)}`;
            const prev = heatCells.get(key);
            if (!prev) {
                heatCells.set(key, {
                    lat: u.mapLat,
                    lng: u.mapLng,
                    count: 1,
                    online: u.isOnline ? 1 : 0,
                    sameExam: u.sharedExam ? 1 : 0,
                    city: u.city || "",
                });
                continue;
            }
            const count = prev.count + 1;
            heatCells.set(key, {
                lat: (prev.lat * prev.count + u.mapLat) / count,
                lng: (prev.lng * prev.count + u.mapLng) / count,
                count,
                online: prev.online + (u.isOnline ? 1 : 0),
                sameExam: prev.sameExam + (u.sharedExam ? 1 : 0),
                city: prev.city || u.city || "",
            });
        }

        const heatSpots = Array.from(heatCells.values()).map((cell) => {
            const level = cell.count >= 5 ? "hot" : cell.count >= 2 ? "medium" : "cold";
            const radius = level === "hot" ? 9000 : level === "medium" ? 6000 : 3500;
            return { ...cell, level, radius };
        }).sort((a, b) => b.count - a.count).slice(0, 48);

        const payload = {
            success: true,
            data: scored.slice(0, limit),
            meta: {
                radiusKm,
                count: Math.min(scored.length, limit),
                totalInRadius: scored.length,
                nearbyVisible: Boolean(currentUser?.privacy?.nearbyVisible),
                /** Approximate last-known pins — DPDP + Play Store: opt-in, jittered, foreground-only collection. */
                locationPolicy: "approximate_last_known_opt_in",
                retentionDays: NEARBY_RETENTION_DAYS,
                heatSpots,
                me: meDoc ? {
                    _id: selfId,
                    userId: meDoc.userId,
                    name: meDoc.name || "You",
                    photoUrl: resolveUserPhotoUrl(meDoc.photoUrl),
                    bio: meDoc.bio || "",
                    targetExams: meDoc.targetExams || [],
                    city: meDoc.location || meDoc.state || "",
                    mapLat: lat,
                    mapLng: lng,
                    xp: Number(meDoc.xp) || 0,
                    goldBalance: Number(meDoc.goldBalance) || 0,
                    followersCount: Number(meDoc.followersCount) || 0,
                    isMe: true,
                } : null,
            },
        };

        try {
            await redis.setex(cacheKey, 45, JSON.stringify(payload));
        } catch { /* cache optional */ }

        res.json(payload);
    } catch (err) {
        console.error("[SOCIAL/NEARBY]", err?.message || err);
        res.status(500).json({ success: false, message: "Could not load nearby users." });
    }
};

const SEARCH_TAG_POOL = [
    'Banking', 'SSC', 'Railway', 'IBPS', 'SBI',
    'CurrentAffairs', 'Maths', 'English', 'Reasoning', 'GK',
];

/**
 * GET /social/search?q=&page=&limit=
 * Unified search: people, posts, hashtags (LinkedIn-style feed search).
 */
export const globalSocialSearch = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const q = String(req.query.q || "").trim();
        const limit = Math.min(20, Math.max(1, parseInt(req.query.limit, 10) || 10));

        if (q.length < 1) {
            return res.json({ success: true, data: { users: [], posts: [], hashtags: [] } });
        }

        const needle = normalizeHashtagTag(q);
        const rx = new RegExp(escapeRegex(needle), "i");
        const hashInText = new RegExp(`#${escapeRegex(needle)}\\b`, "i");
        const selfOid = toObjectId(userId);

        const currentUser = await User.findById(userId).select("blockedUsers").lean();
        const blocked = (currentUser?.blockedUsers || [])
            .map((id) => toObjectId(id))
            .filter(Boolean);
        const excludeAuthorIds = [...blocked, selfOid].filter(Boolean);

        const hashtagClause = buildHashtagPostMatcher(needle);
        const postFilter = {
            isDeleted: false,
            isHidden: false,
            author: { $nin: excludeAuthorIds },
            ...(hashtagClause || {
                $or: [
                    { text: rx },
                    { keywords: rx },
                    { targetExams: rx },
                    { categoryTag: rx },
                    { text: hashInText },
                ],
            }),
        };

        const [users, posts, dynamicTags, keywordRows] = await Promise.all([
            User.find({
                _id: { $ne: selfOid },
                isBanned: { $ne: true },
                accountDeletedAt: null,
                name: { $exists: true, $nin: [null, ""] },
                $or: [
                    { name: rx },
                    { targetExams: rx },
                    { userId: rx },
                    { bio: rx },
                    { state: rx },
                    { location: rx },
                ],
            })
                .select("name photoUrl userId targetExams bio followersCount")
                .sort({ lastActive: -1 })
                .limit(limit)
                .lean(),
            Post.find(postFilter)
                .sort({ engagementScore: -1, createdAt: -1 })
                .limit(limit)
                .populate(populateMainUser("author", "name photoUrl userId accountDeletedAt"))
                .lean(),
            Post.distinct("targetExams", {
                isDeleted: false,
                isHidden: false,
                $or: [{ targetExams: rx }, { targetExams: needle }],
            }),
            Post.find({
                isDeleted: false,
                isHidden: false,
                $or: [{ keywords: rx }, { text: hashInText }],
            })
                .select("keywords text categoryTag targetExams")
                .sort({ createdAt: -1 })
                .limit(40)
                .lean(),
        ]);

        const cleanedPosts = filterPostsFromDeletedAuthors(posts).map((post) => {
            const auth = post.author;
            const resolvedAuthor =
                auth && typeof auth === "object" && auth._id
                    ? { ...auth, photoUrl: publicUserPhotoUrl(auth.photoUrl) }
                    : auth;
            return { ...post, author: resolvedAuthor };
        });

        const tagSet = new Set();
        const hashtags = [];
        const addTag = (raw) => {
            const tag = String(raw || "").trim();
            if (!tag || tagSet.has(tag.toLowerCase())) return;
            if (!tag.toLowerCase().includes(needle.toLowerCase())) return;
            tagSet.add(tag.toLowerCase());
            hashtags.push({ tag });
        };

        for (const tag of [...getTrendingHashtags(), ...SEARCH_TAG_POOL]) addTag(tag);
        for (const tag of dynamicTags || []) addTag(tag);
        for (const row of keywordRows || []) {
            for (const t of extractHashtagsFromText(row.text)) addTag(t);
            for (const t of row.targetExams || []) addTag(t);
            if (row.categoryTag) addTag(row.categoryTag);
            for (const part of String(row.keywords || "").split(/[,\s#]+/)) addTag(part);
        }

        const sortedUsers = users
            .map((u) => ({ u, score: competitorSearchScore(u, needle) }))
            .sort((a, b) => b.score - a.score)
            .slice(0, limit)
            .map(({ u }) => ({
                ...u,
                photoUrl: publicUserPhotoUrl(u.photoUrl),
            }));

        res.json({
            success: true,
            data: {
                users: sortedUsers,
                posts: cleanedPosts,
                hashtags: hashtags.slice(0, limit),
            },
        });
    } catch (err) {
        console.error("[SOCIAL/SEARCH]", err?.message || err);
        res.status(500).json({ success: false, message: "Search failed." });
    }
};

/**
 * GET /social/search/users?q=
 * Lightweight user autocomplete for mention/search bars.
 */
export const searchUsersQuick = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const q = String(req.query.q || "").trim();
        if (q.length < 1) {
            return res.json({ success: true, data: [] });
        }

        const rx = new RegExp(escapeRegex(q), "i");
        const users = await User.find({
            _id: { $ne: toObjectId(userId) },
            isBanned: { $ne: true },
            accountDeletedAt: null,
            $or: [{ name: rx }, { userId: rx }],
        })
            .select("name photoUrl userId")
            .sort({ lastActive: -1 })
            .limit(12)
            .lean();

        res.json({
            success: true,
            data: users.map((u) => ({
                ...u,
                photoUrl: publicUserPhotoUrl(u.photoUrl),
            })),
        });
    } catch (err) {
        res.status(500).json({ success: false, data: [] });
    }
};
