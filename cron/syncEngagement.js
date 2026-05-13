import cron from "node-cron";
import mongoose from "mongoose";
import FeedPost from "../models/FeedPost.js";
import Post from "../models/Post.js";
import { getRedisClient } from "../config/redis.js";
import {
    ENGAGEMENT_KEYS,
    readHashAsNumbers,
} from "../services/engagementService.js";

/** @type {import("node-cron").ScheduledTask | null} */
let engagementSyncTask = null;

const CHUNK = 500;

function unionKeys(...maps) {
    const s = new Set();
    for (const m of maps) {
        for (const k of m.keys()) s.add(k);
    }
    return [...s];
}

function toObjectId(id) {
    try {
        return new mongoose.Types.ObjectId(id);
    } catch {
        return null;
    }
}

/**
 * Flush Redis engagement hashes to MongoDB, then HDEL processed fields (1GB RAM friendly).
 * FeedPost: $set merged viewCount, likeCount, commentCount (per product spec).
 * Post: $set merged viewCount only — likes/comments remain authoritative on the document from social APIs.
 */
export async function runEngagementSync() {
    const r = getRedisClient("high_frequency");
    if (!r?.hgetall || !r?.hdel) {
        return { ok: false, reason: "redis_unavailable" };
    }

    const [viewsMap, likesMap, commentsMap] = await Promise.all([
        readHashAsNumbers(r, ENGAGEMENT_KEYS.VIEWS),
        readHashAsNumbers(r, ENGAGEMENT_KEYS.LIKES),
        readHashAsNumbers(r, ENGAGEMENT_KEYS.COMMENTS),
    ]);

    const ids = unionKeys(viewsMap, likesMap, commentsMap);
    if (ids.length === 0) return { ok: true, updated: 0 };

    const objectIds = ids.map(toObjectId).filter(Boolean);
    if (objectIds.length === 0) return { ok: true, updated: 0 };

    const [feedDocs, postDocs] = await Promise.all([
        FeedPost.find({ _id: { $in: objectIds } })
            .select("_id viewCount likeCount commentCount")
            .lean(),
        Post.find({ _id: { $in: objectIds } })
            .select("_id viewCount")
            .lean(),
    ]);

    const feedById = new Map(feedDocs.map((d) => [String(d._id), d]));
    const postById = new Map(postDocs.map((d) => [String(d._id), d]));

    const feedOps = [];
    const postOps = [];

    for (const id of ids) {
        const v = viewsMap.get(id) || 0;
        const l = likesMap.get(id) || 0;
        const c = commentsMap.get(id) || 0;
        const oid = toObjectId(id);
        if (!oid) continue;

        const fp = feedById.get(id);
        if (fp && (v !== 0 || l !== 0 || c !== 0)) {
            feedOps.push({
                updateOne: {
                    filter: { _id: oid },
                    update: {
                        $set: {
                            viewCount: Math.max(0, (Number(fp.viewCount) || 0) + v),
                            likeCount: Math.max(0, (Number(fp.likeCount) || 0) + l),
                            commentCount: Math.max(0, (Number(fp.commentCount) || 0) + c),
                        },
                    },
                },
            });
        }

        const po = postById.get(id);
        if (po && v !== 0) {
            postOps.push({
                updateOne: {
                    filter: { _id: oid },
                    update: {
                        $set: {
                            viewCount: Math.max(0, (Number(po.viewCount) || 0) + v),
                        },
                    },
                },
            });
        }
    }

    let feedModified = 0;
    let postModified = 0;

    if (feedOps.length > 0) {
        for (let i = 0; i < feedOps.length; i += CHUNK) {
            const slice = feedOps.slice(i, i + CHUNK);
            const res = await FeedPost.bulkWrite(slice, { ordered: false });
            feedModified += res.modifiedCount || 0;
        }
    }

    if (postOps.length > 0) {
        for (let i = 0; i < postOps.length; i += CHUNK) {
            const slice = postOps.slice(i, i + CHUNK);
            const res = await Post.bulkWrite(slice, { ordered: false });
            postModified += res.modifiedCount || 0;
        }
    }

    const p = r.pipeline();
    for (const id of ids) {
        p.hdel(ENGAGEMENT_KEYS.VIEWS, id);
        p.hdel(ENGAGEMENT_KEYS.LIKES, id);
        p.hdel(ENGAGEMENT_KEYS.COMMENTS, id);
    }
    await p.exec();

    if (feedModified || postModified) {
        console.log(
            `[cron/engagement-sync] Flushed ${ids.length} key(s) — FeedPost modified: ${feedModified}, Post viewCount modified: ${postModified}.`
        );
    }

    return { ok: true, keys: ids.length, feedModified, postModified };
}

export function startEngagementSyncCron() {
    if (engagementSyncTask) return;
    engagementSyncTask = cron.schedule(
        "*/5 * * * *",
        () => {
            runEngagementSync().catch((e) => {
                console.error("[cron/engagement-sync] Job error:", e?.message || e);
            });
        },
        { timezone: "UTC" }
    );
    console.log("⏰ [cron] Engagement Redis → Mongo sync scheduled (every 5 min, UTC).");
}

export function stopEngagementSyncCron() {
    engagementSyncTask?.stop();
    engagementSyncTask = null;
}
