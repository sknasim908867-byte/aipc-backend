/**
 * Hard-delete feed posts: Mongo Post + all FeedPost sidecars + R2 + notifications.
 * Handles MCQ (FeedPost-only), bank_share, and mirrored Post/FeedPost id pairs.
 */
import mongoose from "mongoose";
import Post from "../models/Post.js";
import FeedPost from "../models/FeedPost.js";
import SocialNotification from "../models/SocialNotification.js";
import User from "../models/userModel.js";
import QuestionBank from "../models/QuestionBank.js";
import { purgeTitanPostMediaFromR2, purgePostAttachmentsFromR2 } from "./r2Storage.js";
import { clearSmartFeedLruCache } from "./cacheService.js";

const BANK_FEED_TYPES = new Set(["bank_share", "bank_repost"]);

const toObjectId = (id) => {
    try {
        return new mongoose.Types.ObjectId(String(id));
    } catch {
        return null;
    }
};

async function collectFeedSidecarIds(seedIds) {
    const idSet = new Set();
    for (const s of seedIds) {
        const o = toObjectId(s);
        if (o) idSet.add(String(o));
    }

    const oids = [...idSet].map((s) => toObjectId(s)).filter(Boolean);
    if (!oids.length) return [];

    const found = await FeedPost.find({
        $or: [{ _id: { $in: oids } }, { postId: { $in: oids } }],
    })
        .select("_id postId")
        .lean();

    for (const row of found) {
        if (row._id) idSet.add(String(row._id));
        if (row.postId) idSet.add(String(row.postId));
    }

    return [...idSet].map((s) => toObjectId(s)).filter(Boolean);
}

/**
 * Resolve client id (Post _id or FeedPost _id) → canonical Post _id if any.
 */
export async function resolveCanonicalPostId(rawId) {
    const oid = toObjectId(rawId);
    if (!oid) return null;

    const post = await Post.findById(oid).select("_id").lean();
    if (post?._id) return post._id;

    const feedRow = await FeedPost.findById(oid).select("postId").lean();
    if (feedRow?.postId) return feedRow.postId;

    return null;
}

async function purgePostMedia(post) {
    if (!post) return;
    try {
        await purgeTitanPostMediaFromR2(post);
        await purgePostAttachmentsFromR2(post);
    } catch (r2Err) {
        console.warn("[hardDeletePost] R2:", r2Err?.message || r2Err);
    }
}

async function hardDeleteOnePostDoc(post, { decrementAuthor = true, skipR2 = false } = {}) {
    const postId = post._id;
    const sidecarIds = await collectFeedSidecarIds([String(postId)]);

    if (!skipR2) await purgePostMedia(post);

    await Promise.all([
        Post.findByIdAndDelete(postId),
        sidecarIds.length
            ? FeedPost.deleteMany({ $or: [{ _id: { $in: sidecarIds } }, { postId }] })
            : FeedPost.deleteMany({ postId }),
        SocialNotification.deleteMany({ post: postId }),
    ]);

    if (decrementAuthor && post.author) {
        await User.findByIdAndUpdate(post.author, { $inc: { postCount: -1 } }).catch(() => {});
    }

    return String(postId);
}

/**
 * @param {string|import("mongoose").Types.ObjectId} rawId
 * @param {{ skipR2?: boolean, decrementAuthor?: boolean, removeBankFromFeed?: boolean }} [options]
 */
export async function hardDeletePostById(rawId, options = {}) {
    const skipR2 = options.skipR2 === true;
    const decrementAuthor = options.decrementAuthor !== false;
    const removeBankFromFeed = options.removeBankFromFeed !== false;
    const raw = String(rawId || "").trim();
    const rawOid = toObjectId(raw);

    if (!rawOid) {
        return { deleted: false, reason: "invalid_id" };
    }

    let canonicalId = await resolveCanonicalPostId(raw);
    const feedRow = await FeedPost.findById(rawOid).select("postId _id userId type").lean();

    if (!canonicalId && feedRow?.postId) {
        canonicalId = toObjectId(feedRow.postId);
    }

    if (!canonicalId) {
        const sidecarIds = await collectFeedSidecarIds([raw]);
        if (sidecarIds.length) {
            const del = await FeedPost.deleteMany({
                $or: [{ _id: rawOid }, { _id: { $in: sidecarIds } }],
            });
            clearSmartFeedLruCache();
            return {
                deleted: del.deletedCount > 0,
                kind: "feed_only",
                feedPostId: String(rawOid),
                deletedFeedRows: del.deletedCount,
            };
        }
        return { deleted: false, reason: "not_found" };
    }

    const post = await Post.findById(canonicalId)
        .select(
            "author type text imageUrl r2MediaUrl videoUrl hlsMasterUrl noteMeta examCountdownMeta youtubeMeta bankId isDeleted",
        )
        .lean();

    if (!post) {
        const sidecarIds = await collectFeedSidecarIds([raw, String(canonicalId)]);
        await FeedPost.deleteMany({
            $or: [{ _id: { $in: sidecarIds } }, { postId: canonicalId }, { _id: canonicalId }],
        });
        clearSmartFeedLruCache();
        return { deleted: true, kind: "orphan_sidecar", postId: String(canonicalId) };
    }

    const postsToDelete = [post];

    if (post.bankId && BANK_FEED_TYPES.has(String(post.type || ""))) {
        const siblings = await Post.find({
            bankId: post.bankId,
            author: post.author,
        })
            .select(
                "author type text imageUrl r2MediaUrl videoUrl hlsMasterUrl noteMeta examCountdownMeta youtubeMeta bankId",
            )
            .lean();
        const seen = new Set(postsToDelete.map((p) => String(p._id)));
        for (const s of siblings) {
            const id = String(s._id);
            if (!seen.has(id)) {
                seen.add(id);
                postsToDelete.push(s);
            }
        }

        if (removeBankFromFeed) {
            await QuestionBank.updateOne(
                { _id: post.bankId, createdBy: post.author },
                { $set: { "adminStatus.removedFromFeed": true } },
            ).catch(() => {});
        }
    }

    const deletedIds = [];
    for (const p of postsToDelete) {
        if (!skipR2) await purgePostMedia(p);
        const id = await hardDeleteOnePostDoc(p, {
            decrementAuthor: postsToDelete.length === 1 ? decrementAuthor : false,
            skipR2: true,
        });
        deletedIds.push(id);
    }

    if (postsToDelete.length > 1 && decrementAuthor && post.author) {
        await User.findByIdAndUpdate(post.author, {
            $inc: { postCount: -Math.abs(postsToDelete.length) },
        }).catch(() => {});
    }

    const extraSidecars = await collectFeedSidecarIds([raw, String(canonicalId), ...deletedIds]);
    if (extraSidecars.length) {
        await FeedPost.deleteMany({
            $or: [{ _id: { $in: extraSidecars } }, { postId: { $in: extraSidecars } }],
        });
    }

    clearSmartFeedLruCache();

    return {
        deleted: true,
        kind: "hard",
        postId: String(canonicalId),
        deletedPostIds: deletedIds,
        wasSoftDeleted: Boolean(post.isDeleted),
        bankFeedRemoved: Boolean(post.bankId && BANK_FEED_TYPES.has(post.type)),
    };
}
