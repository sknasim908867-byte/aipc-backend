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
} from "../services/pushNotification.js";
import BankImport from "../models/BankImport.js";
import { trackEvent, getFeedProfile } from "../services/PsychProfilerService.js";
import redis from "../config/redis.js";
import { expandPostMcqForClient } from "../services/feedPostExpansion.js";
import { mergeViewBufferIntoPostDocs } from "../services/engagementService.js";
import { populateMainUser, mainUserModel } from "../utils/crossDbPopulate.js";
import { purgeTitanPostMediaFromR2 } from "../services/r2Storage.js";
import { resolveUserPhotoUrl } from "../utils/resolveUserPhotoUrl.js";

// ── WhatsApp Architecture: Redis-buffered notification writes ──────────────
import { bufferNotification } from "../services/notificationBuffer.js";
// ── WhatsApp Architecture: O(1) Redis Set block checks ────────────────────
import { addToBlockSet, removeFromBlockSet, invalidateBlockCache } from "../services/blockCacheService.js";

// ======================================================
// 🛠️ HELPERS
// ======================================================

const toObjectId = (id) => {
    try { return new mongoose.Types.ObjectId(id); } 
    catch { return null; }
};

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

        if (currentUserId.toString() === targetId) {
            return res.status(400).json({ success: false, message: "You cannot follow yourself." });
        }

        const [currentUser, targetUser] = await Promise.all([
            User.findById(currentUserId).select("name photoUrl following blockedUsers fcmToken"),
            User.findById(targetId).select("name followers blockedUsers fcmToken")
        ]);

        if (!targetUser) return res.status(404).json({ success: false, message: "User not found." });

        // Block check
        if (targetUser.blockedUsers?.some(id => id.toString() === currentUserId.toString())) {
            return res.status(403).json({ success: false, message: "Action not allowed." });
        }

        const alreadyFollowing = currentUser.following?.some(id => id.toString() === targetId);
        if (alreadyFollowing) {
            return res.status(400).json({ success: false, message: "Already following." });
        }

        // Atomic update — no race conditions
        await Promise.all([
            User.findByIdAndUpdate(currentUserId, { $addToSet: { following: targetId } }),
            User.findByIdAndUpdate(targetId, { $addToSet: { followers: currentUserId } })
        ]);

        // Buffer notification (WhatsApp architecture: insertMany every 30s, not per-event)
        await bufferNotification({
            recipient: targetId,
            sender: currentUserId,
            type: 'follow',
            message: `${currentUser.name} started following you`,
            link: `/profile/${currentUserId}`
        });

        // Firebase push notification (non-blocking)
        if (targetUser.fcmToken) {
            notifyFollow(targetUser.fcmToken, {
                senderName: currentUser.name,
                senderId: currentUserId.toString(),
                senderAvatar: resolveUserPhotoUrl(currentUser.photoUrl) || "",
            }).catch(() => {});
        }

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

        await Promise.all([
            User.findByIdAndUpdate(currentUserId, { $pull: { following: targetId } }),
            User.findByIdAndUpdate(targetId, { $pull: { followers: currentUserId } })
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
        const { targetId } = req.params;

        if (currentUserId.toString() === targetId) {
            return res.status(400).json({ success: false, message: "Cannot block yourself." });
        }

        await Promise.all([
            User.findByIdAndUpdate(currentUserId, { 
                $addToSet: { blockedUsers: targetId },
                $pull: { following: targetId, followers: targetId }
            }),
            User.findByIdAndUpdate(targetId, {
                $pull: { following: currentUserId, followers: currentUserId }
            })
        ]);

        // Sync block into Redis Set for O(1) socket checks + invalidate JSON list cache
        await Promise.all([
            addToBlockSet(currentUserId.toString(), targetId),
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
        const { targetId } = req.params;

        await User.findByIdAndUpdate(currentUserId, { $pull: { blockedUsers: targetId } });

        // Keep Redis in sync with DB
        await Promise.all([
            removeFromBlockSet(currentUserId.toString(), targetId),
            invalidateBlockCache(currentUserId.toString()),
        ]);

        res.json({ success: true, message: "User unblocked." });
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
                .populate(populateMainUser("author", "name photoUrl userId role targetExams bio"))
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
        let pagePosts = collected.slice(skip, skip + limit);

        // If we ran out of collected (page > 1), re-query with explicit skip
        if (pagePosts.length === 0 && page > 1) {
            const fallback = await fetchPosts({
                ...baseFilter,
                author: { $nin: excludeObjIds }
            }, limit, { createdAt: -1 });
            fallback.forEach(p => { pagePosts.push({ ...p, _feedTier: 4 }); });
        }

        // ── 5. Enrich with interaction flags ─────────────────────────────
        const enriched = await Promise.all(pagePosts.map(post => {
            const matchedCategory = interestCategories.find(cat =>
                (post.targetExams || []).some(e => e.toLowerCase().includes(cat.toLowerCase())) ||
                (post.keywords || '').toLowerCase().includes(cat.toLowerCase())
            );

            const auth = post.author;
            const resolvedAuthor =
                auth && typeof auth === "object" && auth._id
                    ? { ...auth, photoUrl: resolveUserPhotoUrl(auth.photoUrl) }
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

/**
 * GET /social/suggestions?limit=10
 * 
 * ALGORITHM PRIORITY:
 * 1. People who follow you but you don't follow back
 * 2. Friends of friends (mutual connections)
 * 3. Same target exam students
 * 4. Active recent users
 */
export const getFriendSuggestions = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const limit = Math.min(20, parseInt(req.query.limit) || 10);

        const currentUser = await User.findById(userId)
            .select("following followers blockedUsers targetExams")
            .lean();

        const following = (currentUser?.following || []).map(id => id.toString());
        const blockedUsers = (currentUser?.blockedUsers || []).map(id => id.toString());
        const targetExams = currentUser?.targetExams || [];

        // Exclude: self, already following, blocked
        const excludeIds = [userId.toString(), ...following, ...blockedUsers];

        const suggestions = new Map(); // userId -> score

        // --- TIER 1: People who follow you but you don't follow back ---
        const followers = (currentUser?.followers || [])
            .map(id => id.toString())
            .filter(id => !excludeIds.includes(id));

        for (const id of followers.slice(0, 50)) {
            suggestions.set(id, (suggestions.get(id) || 0) + 30);
        }

        // --- TIER 2: Friends of friends ---
        if (following.length > 0 && following.length <= 100) {
            const friendsOfFriends = await User.find({
                _id: { $in: following.map(id => toObjectId(id)).filter(Boolean) }
            }).select("following").lean();

            for (const friend of friendsOfFriends) {
                for (const fofId of (friend.following || [])) {
                    const fofStr = fofId.toString();
                    if (!excludeIds.includes(fofStr)) {
                        suggestions.set(fofStr, (suggestions.get(fofStr) || 0) + 15);
                    }
                }
            }
        }

        // --- TIER 3: Same target exam students ---
        if (targetExams.length > 0 && suggestions.size < limit * 3) {
            const examMatches = await User.find({
                _id: { $nin: excludeIds.map(id => toObjectId(id)).filter(Boolean) },
                targetExams: { $in: targetExams },
                isBanned: false,
                accountDeletedAt: null,
            })
            .select("_id")
            .limit(50)
            .lean();

            for (const u of examMatches) {
                const uStr = u._id.toString();
                suggestions.set(uStr, (suggestions.get(uStr) || 0) + 10);
            }
        }

        // --- TIER 4: Recent active users (fallback) ---
        if (suggestions.size < limit) {
            const recentUsers = await User.find({
                _id: { $nin: excludeIds.map(id => toObjectId(id)).filter(Boolean) },
                isBanned: false,
                accountDeletedAt: null,
                isProfileComplete: true
            })
            .select("_id")
            .sort({ lastActive: -1 })
            .limit(20)
            .lean();

            for (const u of recentUsers) {
                const uStr = u._id.toString();
                if (!suggestions.has(uStr)) {
                    suggestions.set(uStr, 1);
                }
            }
        }

        // Sort by score, then drop banned/deleted IDs (tier 1–2 may still cite stale follower edges).
        const rankedCandidates = [...suggestions.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([id]) => id);

        const rankedOids = rankedCandidates.map((id) => toObjectId(id)).filter(Boolean);
        let eligibleSorted = rankedCandidates;
        if (rankedOids.length) {
            const activeRows = await User.find({
                _id: { $in: rankedOids },
                isBanned: false,
                accountDeletedAt: null,
            })
                .select("_id")
                .lean();
            const active = new Set(activeRows.map((u) => u._id.toString()));
            eligibleSorted = rankedCandidates.filter((id) => active.has(id)).slice(0, limit * 2);
        } else {
            eligibleSorted = [];
        }

        if (eligibleSorted.length === 0) {
            return res.json({ success: true, data: [] });
        }

        const topIds = eligibleSorted.slice(0, limit);
        const topOids = topIds.map((id) => toObjectId(id)).filter(Boolean);
        const suggestedUsers = await User.find({
            _id: { $in: topOids },
            isBanned: false,
            accountDeletedAt: null,
        })
            .select("name photoUrl userId targetExams bio followers followersCount role")
            .lean();

        const rowsById = new Map(suggestedUsers.map((u) => [u._id.toString(), u]));
        const orderedUsers = topIds.map((id) => rowsById.get(id)).filter(Boolean);

        // Enrich with follow-back flag
        const enriched = orderedUsers.map(u => ({
            ...u,
            followersCount: u.followers?.length || 0,
            followers: undefined, // Don't send full array
            followsYou: followers.includes(u._id.toString()),
            mutualReason: followers.includes(u._id.toString()) ? "Follows you" :
                targetExams.some(e => (u.targetExams || []).includes(e)) ? `Studies ${targetExams[0]}` :
                "Suggested for you"
        }));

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
        const { text, imageUrl, visibility, targetExams } = req.body;

        if (!text?.trim()) {
            return res.status(400).json({ success: false, message: "Post text is required." });
        }

        const user = await User.findById(userId).select("targetExams name followers").lean();

        const post = await Post.create({
            author: userId,
            text: text.trim().substring(0, 1000),
            imageUrl: imageUrl || null,
            visibility: visibility || 'public',
            targetExams: targetExams || user?.targetExams || []
        });

        // Increment user post count
        await User.findByIdAndUpdate(userId, { $inc: { postCount: 1 } });

        // Notify followers (non-blocking; push layer logs failures)
        const followerIds = user?.followers || [];
        if (followerIds.length) {
            const authorName = (user?.name || "Someone").trim() || "Someone";
            const postIdStr = String(post._id);
            void (async () => {
                try {
                    const followerUsers = await User.find({ _id: { $in: followerIds } })
                        .select("+fcmToken")
                        .lean();
                    const uid = userId.toString();
                    const targets = followerUsers.filter(
                        (fu) =>
                            fu?._id &&
                            fu._id.toString() !== uid &&
                            fu.fcmToken &&
                            typeof fu.fcmToken === "string" &&
                            fu.fcmToken.trim()
                    );
                    await Promise.all(
                        targets.map((fu) =>
                            sendPushNotification(fu.fcmToken.trim(), {
                                title: "New post",
                                body: `${authorName} just posted a new update! Check it out.`,
                                link: "/feed",
                                type: "new_post",
                                route: "feed",
                                postId: postIdStr,
                                data: {
                                    type: "new_post",
                                    postId: postIdStr,
                                    route: "feed",
                                },
                            })
                        )
                    );
                } catch (notifyErr) {
                    console.error("[social/createPost] follower push notify:", notifyErr?.message || notifyErr);
                }
            })();
        }

        const populated = await Post.findById(post._id)
            .populate(populateMainUser("author", "name photoUrl userId role bio"))
            .lean();

        res.status(201).json({ success: true, data: { ...populated, isLiked: false } });

    } catch (err) {
        console.error("Create Post Error:", err);
        res.status(500).json({ success: false, message: "Could not create post." });
    }
};

/**
 * DELETE /social/posts/:postId
 * Delete own post.
 */
export const deletePost = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const { postId } = req.params;

        const post = await Post.findOne({ _id: postId, author: userId }).lean();
        if (!post) return res.status(404).json({ success: false, message: "Post not found." });

        try {
            await purgeTitanPostMediaFromR2(post);
        } catch (r2Err) {
            console.warn("[social/deletePost] R2 cleanup:", r2Err?.message || r2Err);
        }

        await Post.findByIdAndUpdate(postId, { isDeleted: true });
        await User.findByIdAndUpdate(userId, { $inc: { postCount: -1 } });

        res.json({ success: true, message: "Post deleted." });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not delete post." });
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

        const post = await Post.findById(postId).select("author likes likeCount targetExams type").lean();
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
                User.findById(userId).select("name").lean(),
                User.findById(post.author).select("fcmToken").select("+fcmToken").lean()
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
                if (recipient?.fcmToken && sender) {
                    notifyLike(recipient.fcmToken, sender.name).catch(() => {});
                }
            }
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
        const { postId } = req.params;
        const { text } = req.body;

        if (!text?.trim()) {
            return res.status(400).json({ success: false, message: "Comment text required." });
        }

        const post = await Post.findByIdAndUpdate(
            postId,
            {
                $push: { comments: { author: userId, text: text.trim().substring(0, 500) } },
                $inc: { commentCount: 1, engagementScore: 3 }
            },
            { new: true }
        ).select("author comments commentCount type targetExams");

        // Track comment for psychology profiling
        trackEvent(userId, 'COMMENT', {
            tags: post.targetExams || [],
            contentType: ['bank_share', 'bank_repost'].includes(post.type) ? 'bank' : 'post'
        });

        if (!post) return res.status(404).json({ success: false, message: "Post not found." });

        // Notify post author
        if (post.author.toString() !== userId.toString()) {
            const [sender, recipient] = await Promise.all([
                User.findById(userId).select("name photoUrl").lean(),
                User.findById(post.author).select("+fcmToken").lean()
            ]);

            await bufferNotification({
                recipient: post.author,
                sender: userId,
                type: 'comment',
                post: postId,
                message: `${sender?.name} commented on your post`,
                link: `/feed`
            });

            if (recipient?.fcmToken && sender) {
                notifyComment(recipient.fcmToken, {
                    senderName: sender.name,
                    postId: String(postId),
                    senderAvatar: resolveUserPhotoUrl(sender.photoUrl) || "",
                }).catch(() => {});
            }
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
        res.status(500).json({ success: false, message: "Could not add comment." });
    }
};

/**
 * GET /social/posts/:postId/comments?page=1
 */
export const getComments = async (req, res) => {
    try {
        const { postId } = req.params;
        const page = parseInt(req.query.page) || 1;
        const limit = 20;
        const skip = (page - 1) * limit;

        const post = await Post.findById(postId)
            .select("comments")
            .populate(populateMainUser("comments.author", "name photoUrl userId role"))
            .lean();

        if (!post) return res.status(404).json({ success: false, message: "Post not found." });

        const comments = post.comments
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

        res.json({ success: true, data: comments, hasMore: post.comments.length > skip + limit });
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
        const { postId } = req.params;
        const { reason } = req.body;

        const post = await Post.findById(postId).select("reports reportCount isHidden bankId type author");
        if (!post) return res.status(404).json({ success: false, message: "Post not found." });

        const alreadyReported = post.reports.some(r => r.user.toString() === userId.toString());
        if (alreadyReported) {
            return res.json({ success: true, message: "Already reported." });
        }

        const updatedPost = await Post.findByIdAndUpdate(postId, {
            $push: { reports: { user: userId, reason: reason || "inappropriate" } },
            $inc: { reportCount: 1 },
            ...(post.reportCount >= 4 && { isHidden: true })
        }, { new: true }).select("reportCount bankId type");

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
        const count = await SocialNotification.getUnreadCount(userId);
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

        const post = await Post.findOne({ _id: postId, isDeleted: false, isHidden: false })
            .populate(populateMainUser("author", "name photoUrl userId role bio targetExams"))
            .lean();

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
        const isBlocked =
            (currentUser?.blockedUsers || []).some(id => id.toString() === authorId?.toString()) ||
            (postAuthor?.blockedUsers  || []).some(id => id.toString() === userId.toString());
        if (isBlocked) {
            return res.status(403).json({ success: false, message: "Not allowed." });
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

        const enriched = await expandPostMcqForClient({
            ...post,
            isLiked: post.likes?.some(id => id.toString() === userId.toString()) || false,
            likeCount: post.likeCount || post.likes?.length || 0,
            commentCount: post.commentCount || post.comments?.length || 0,
            likes: undefined,
            comments: commentsPopulated,
            isOwnPost: post.author?._id?.toString() === userId.toString()
        });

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

        // deviceId is required for multi-device support and spoofing prevention
        if (!deviceId || typeof deviceId !== 'string' || !deviceId.trim()) {
            return res.status(400).json({ success: false, message: "deviceId is required." });
        }
        const safeDeviceId = deviceId.trim().replace(/[^a-zA-Z0-9_\-]/g, '').substring(0, 128);
        if (!safeDeviceId) {
            return res.status(400).json({ success: false, message: "Invalid deviceId format." });
        }

        await User.findByIdAndUpdate(userId, {
            $set: {
                [`fcmTokens.${safeDeviceId}`]: trimmed,
                fcmToken: trimmed, // Backward compatibility with retentionEngine.js
            }
        });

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
                    "name photoUrl userId bio role targetExams postCount following followers createdAt " +
                    "goldBalance silverBalance xp wealthLevel isPremium isVip location state profile.qualification profile.institute profile.passingYear profile.city"
                )
                .lean(),
            User.findById(currentUserId)
                .select("following blockedUsers")
                .lean()
        ]);

        if (!targetUser) return res.status(404).json({ success: false, message: "User not found." });

        const isBlocked = (currentUser?.blockedUsers || []).some(id => id.toString() === targetUser._id.toString());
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
                    isPremium: Boolean(targetUser.isPremium),
                    isVip: Boolean(targetUser.isVip),
                },
                followersCount: targetUser.followers?.length || 0,
                followingCount: targetUser.following?.length || 0,
                followers: undefined,
                following: undefined,
                isFollowing,
                isFollowingMe,
                isBlocked,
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

        // Check if blocked
        const isBlocked = (targetUser.blockedUsers || []).some(id => id.toString() === currentUserId);
        if (isBlocked) return res.status(403).json({ success: false, message: "Not allowed." });

        const posts = await Post.find({ author: targetUser._id, isDeleted: false })
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .select("-comments -reports")
            .populate(populateMainUser("author", "name photoUrl userId role"))
            .lean();

        const enriched = posts.map(p => ({
            ...p,
            isLiked: p.likes?.some(id => id.toString() === currentUserId) || false,
            likeCount: p.likeCount || p.likes?.length || 0,
            likes: undefined,
            comments: undefined
        }));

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

        const isBlocked = (targetUser.blockedUsers || []).some(id => id.toString() === currentUserId);
        if (isBlocked) return res.status(403).json({ success: false, message: "Not allowed." });

        const followerIds = (targetUser.followers || []).slice(skip, skip + limit).map(id => toObjectId(id)).filter(Boolean);

        const currentUser = await User.findById(currentUserId).select("following").lean();
        const myFollowing = new Set((currentUser?.following || []).map(id => id.toString()));

        const users = await User.find({ _id: { $in: followerIds } })
            .select("name photoUrl userId bio role")
            .lean();

        const data = users.map(u => ({
            ...u,
            isFollowing: myFollowing.has(u._id.toString()),
            isMe: u._id.toString() === currentUserId
        }));

        res.json({ success: true, data, total: targetUser.followers?.length || 0, hasMore: skip + limit < (targetUser.followers?.length || 0) });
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

        const isBlocked = (targetUser.blockedUsers || []).some(id => id.toString() === currentUserId);
        if (isBlocked) return res.status(403).json({ success: false, message: "Not allowed." });

        const followingIds = (targetUser.following || []).slice(skip, skip + limit).map(id => toObjectId(id)).filter(Boolean);

        const currentUser = await User.findById(currentUserId).select("following").lean();
        const myFollowing = new Set((currentUser?.following || []).map(id => id.toString()));

        const users = await User.find({ _id: { $in: followingIds } })
            .select("name photoUrl userId bio role")
            .lean();

        const data = users.map(u => ({
            ...u,
            isFollowing: myFollowing.has(u._id.toString()),
            isMe: u._id.toString() === currentUserId
        }));

        res.json({ success: true, data, total: targetUser.following?.length || 0, hasMore: skip + limit < (targetUser.following?.length || 0) });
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

        const isBlocked = (targetUser.blockedUsers || []).some(id => id.toString() === currentUserId);
        if (isBlocked) return res.status(403).json({ success: false, message: "Not allowed." });

        const posts = await Post.find({ likes: targetUser._id, isDeleted: false })
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .select("-comments -reports")
            .populate(populateMainUser("author", "name photoUrl userId role"))
            .lean();

        const enriched = posts.map(p => ({
            ...p,
            isLiked: true,
            likeCount: p.likeCount || p.likes?.length || 0,
            commentCount: p.commentCount || p.comments?.length || 0,
            likes: undefined,
            comments: undefined
        }));

        res.json({ success: true, data: enriched, hasMore: posts.length >= limit });
    } catch (err) {
        res.status(500).json({ success: false, message: "Could not load liked posts." });
    }
};
