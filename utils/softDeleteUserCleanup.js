/**
 * Soft-deleted account: detach from social graph only — no post/story/feed/message deletes.
 * Their content stays in DB; feed UIs filter via accountDeletedAt on the author.
 * Called on DELETE /auth/account after the User document is anonymized.
 */
import mongoose from "mongoose";
import moment from "moment-timezone";
import Challenge from "../models/Challenge.js";
import Post from "../models/Post.js";
import User from "../models/userModel.js";
import StudyGroup from "../models/StudyGroup.js";
import StudySquad from "../models/StudySquad.js";
import redis from "../config/redis.js";
import { detachUserFromSocialGraph } from "./socialGraphCleanup.js";
import { invalidateAuthUserCache } from "./authUserCache.js";
import { clearActivity, invalidateUserMeta } from "../services/activityTracker.js";
import { clearSmartFeedLruCache } from "../services/cacheService.js";

async function safeStep(label, fn) {
    try {
        const r = await fn();
        const count = r?.deletedCount ?? r?.modifiedCount ?? r?.matchedCount ?? r?.n ?? 0;
        return { label, ok: true, count };
    } catch (e) {
        console.warn(`[softDeleteCleanup] ${label} failed:`, e?.message || e);
        return { label, ok: false, error: e?.message || String(e) };
    }
}

function lbCacheKey(challengeId) {
    return `challenge:lb:v4:${challengeId}`;
}

async function invalidateChallengeLeaderboardCaches(challengeIds) {
    if (!challengeIds?.length) return;
    await Promise.all(
        challengeIds.map((id) => {
            const cid = String(id);
            return redis
                .del(`challenge:lb:${cid}`, `challenge:lb:v2:${cid}`, lbCacheKey(cid))
                .catch(() => {});
        }),
    );
}

async function removeUserCommentsFromPosts(oid, idStr) {
    const posts = await Post.find({ "comments.author": oid })
        .select("_id comments")
        .lean();
    if (!posts.length) return { modifiedCount: 0 };

    const ops = posts
        .map((p) => {
            const removed = (p.comments || []).filter(
                (c) => String(c.author) === idStr,
            ).length;
            if (!removed) return null;
            return {
                updateOne: {
                    filter: { _id: p._id },
                    update: {
                        $pull: { comments: { author: oid } },
                        $inc: {
                            commentCount: -removed,
                            engagementScore: -(removed * 3),
                        },
                    },
                },
            };
        })
        .filter(Boolean);

    if (!ops.length) return { modifiedCount: 0 };
    const r = await Post.bulkWrite(ops, { ordered: false });
    return { modifiedCount: r.modifiedCount ?? ops.length };
}

async function removeFromChallengeParticipants(oid) {
    const challengeIds = await Challenge.find({ "participants.userId": oid })
        .distinct("_id")
        .lean();

    if (!challengeIds.length) return { modifiedCount: 0 };

    const r = await Challenge.updateMany(
        { "participants.userId": oid },
        {
            $pull: { participants: { userId: oid } },
            $inc: { participantCount: -1 },
        },
    );

    await invalidateChallengeLeaderboardCaches(challengeIds);
    return r;
}

async function clearRedisPresence(userIdStr, slug) {
    const members = [userIdStr];
    if (slug && slug !== userIdStr) members.push(slug);

    const d = new Date();
    const utc = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    utc.setUTCDate(utc.getUTCDate() + 4 - (utc.getUTCDay() || 7));
    const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil((((utc - yearStart) / 86400000) + 1) / 7);

    await Promise.all([
        clearActivity(userIdStr),
        invalidateUserMeta(userIdStr),
        redis.zrem("admin:online", userIdStr).catch(() => {}),
        redis.zrem(`leaderboard_week_${weekNo}`, ...members).catch(() => {}),
        redis.zrem(`leaderboard_week_${moment().format("W_YYYY")}`, ...members).catch(() => {}),
    ]);
}

/**
 * @param {string|import("mongoose").Types.ObjectId} userId
 * @param {{ slug?: string }} [opts] — public userId slug (user_xxx) for Redis keys
 */
export async function cleanupDeletedUserParticipation(userId, opts = {}) {
    if (!mongoose.isValidObjectId(userId)) return { ok: false, steps: [] };
    const oid = new mongoose.Types.ObjectId(String(userId));
    const idStr = oid.toString();

    let slug = String(opts.slug || "").trim();
    if (!slug) {
        const u = await User.findById(oid).select("userId").lean();
        slug = String(u?.userId || "").trim();
    }

    const steps = await Promise.all([
        safeStep("socialGraph", () => detachUserFromSocialGraph(idStr)),
        safeStep("challengeParticipants", () => removeFromChallengeParticipants(oid)),
        safeStep("studyGroupMembership", () =>
            StudyGroup.updateMany(
                { memberIds: oid },
                { $pull: { memberIds: oid, memberSnapshots: { _id: oid } } },
            ),
        ),
        safeStep("studySquadMembers", () =>
            StudySquad.updateMany({ memberIds: oid }, { $pull: { memberIds: oid } }),
        ),
        safeStep("postLikes", () =>
            Post.updateMany(
                { likes: oid, author: { $ne: oid } },
                { $pull: { likes: oid }, $inc: { likeCount: -1 } },
            ),
        ),
        safeStep("postComments", () => removeUserCommentsFromPosts(oid, idStr)),
        safeStep("postMentions", () =>
            Post.updateMany({ mentions: oid }, { $pull: { mentions: oid } }),
        ),
        safeStep("postReports", () =>
            Post.updateMany({ "reports.user": oid }, { $pull: { reports: { user: oid } } }),
        ),
    ]);

    invalidateAuthUserCache(idStr);
    await clearRedisPresence(idStr, slug);
    clearSmartFeedLruCache();

    const failed = steps.filter((s) => !s.ok);
    if (failed.length) {
        console.warn(
            `[softDeleteCleanup] ${idStr}: ${failed.length} step(s) failed:`,
            failed.map((s) => s.label).join(", "),
        );
    }

    return { ok: failed.length === 0, userId: idStr, steps };
}
