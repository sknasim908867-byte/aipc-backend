/**
 * Purge feed posts older than FEED_RETENTION_DAYS (default 120).
 * Keeps: youtube (class links), note_share (PDF/notes).
 * Deletes: photos, videos, reels, MCQ, banks, etc. + R2 media + related notifications.
 */
import mongoose from "mongoose";
import Post from "../models/Post.js";
import FeedPost from "../models/FeedPost.js";
import SocialNotification from "../models/SocialNotification.js";
import User from "../models/userModel.js";
import { purgeTitanPostMediaFromR2, purgePostAttachmentsFromR2 } from "./r2Storage.js";
import { clearSmartFeedLruCache } from "./cacheService.js";

const BATCH = 35;
const RETENTION_DAYS = Math.max(
    30,
    Number(process.env.FEED_RETENTION_DAYS || 120) || 120,
);

/** Post types kept in Mongo (links / PDF metadata). */
const KEEP_POST_TYPES = new Set(["youtube", "note_share"]);

function cutoffDate() {
    return new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
}

async function decrementAuthorPostCounts(countsByAuthor) {
    for (const [authorId, n] of countsByAuthor.entries()) {
        if (!n || !mongoose.isValidObjectId(authorId)) continue;
        await User.findByIdAndUpdate(authorId, { $inc: { postCount: -Math.abs(n) } }).catch(
            () => {},
        );
    }
}

/**
 * @param {{ dryRun?: boolean }} [opts]
 */
export async function runOldFeedRetentionPurge(opts = {}) {
    const dryRun = opts.dryRun === true;
    const cutoff = cutoffDate();
    const authorDec = new Map();
    let postsRemoved = 0;
    let feedRowsRemoved = 0;
    let notifsRemoved = 0;

    for (;;) {
        const batch = await Post.find({
            isDeleted: false,
            createdAt: { $lt: cutoff },
            type: { $nin: [...KEEP_POST_TYPES] },
        })
            .select(
                "_id author type text imageUrl r2MediaUrl videoUrl hlsMasterUrl noteMeta examCountdownMeta",
            )
            .sort({ _id: 1 })
            .limit(BATCH)
            .lean();

        if (!batch.length) break;

        for (const post of batch) {
            if (dryRun) {
                postsRemoved += 1;
                continue;
            }
            try {
                await purgeTitanPostMediaFromR2(post);
                await purgePostAttachmentsFromR2(post);
            } catch (r2Err) {
                console.warn("[retention/feed] R2:", r2Err?.message || r2Err);
            }

            const postId = post._id;
            await Promise.all([
                Post.findByIdAndDelete(postId),
                FeedPost.deleteMany({
                    $or: [{ postId }, { _id: postId }],
                }),
                SocialNotification.deleteMany({ post: postId }),
            ]);

            const aid = post.author ? String(post.author) : null;
            if (aid) authorDec.set(aid, (authorDec.get(aid) || 0) + 1);
            postsRemoved += 1;
        }
    }

    if (!dryRun) {
        const feedOrphans = await FeedPost.deleteMany({ createdAt: { $lt: cutoff } });
        feedRowsRemoved += feedOrphans.deletedCount || 0;

        const notifRes = await SocialNotification.deleteMany({
            createdAt: { $lt: cutoff },
            imageUrl: { $exists: true, $nin: [null, ""] },
        });
        notifsRemoved += notifRes.deletedCount || 0;

        await decrementAuthorPostCounts(authorDec);
        clearSmartFeedLruCache();
    }

    return {
        dryRun,
        retentionDays: RETENTION_DAYS,
        cutoff: cutoff.toISOString(),
        keptTypes: [...KEEP_POST_TYPES],
        deleted: {
            posts: postsRemoved,
            feedPosts: feedRowsRemoved,
            promoNotificationsWithImage: notifsRemoved,
        },
        authorsAdjusted: authorDec.size,
    };
}
