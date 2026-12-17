/**
 * Hard-delete expired feed content 1 day after expiry (IST-aware for KBC ranks).
 * - Challenge + challenge feed posts + notifications
 * - Expired exam countdown posts (hard delete, not soft)
 * - KbcDailyRank rows older than yesterday IST
 * - Stale KBC Redis rank keys for purged dates
 */
import mongoose from "mongoose";
import Challenge from "../models/Challenge.js";
import Post from "../models/Post.js";
import FeedPost from "../models/FeedPost.js";
import SocialNotification from "../models/SocialNotification.js";
import KbcDailyRank from "../models/kbcDailyRankModel.js";
import User from "../models/userModel.js";
import { getRedisClient } from "../config/redis.js";
import { getYesterdayIstYmd, getIstYmd } from "./kbcDailyCaService.js";
import { hardDeletePostById } from "./postHardDeleteService.js";
import { clearSmartFeedLruCache } from "./cacheService.js";

const BATCH = 40;
const GRACE_MS = Math.max(
    3600_000,
    Number(process.env.EXPIRED_FEED_GRACE_MS || 86400000) || 86400000,
);

function expiryCutoffDate(now = new Date()) {
    return new Date(now.getTime() - GRACE_MS);
}

function istYmdDaysAgo(days) {
    return getIstYmd(new Date(Date.now() - days * 86400000));
}

/** Rank rows kept for yesterday IST; older dates are hard-deleted. */
export function kbcRankPurgeCutoffYmd() {
    return getYesterdayIstYmd();
}

async function decrementAuthorPostCount(authorId, n = 1) {
    if (!authorId || !n || !mongoose.isValidObjectId(authorId)) return;
    await User.findByIdAndUpdate(authorId, { $inc: { postCount: -Math.abs(n) } }).catch(() => {});
}

async function hardDeleteChallengeBundle(challenge, stats) {
    const challengeId = challenge._id;
    const postIds = new Set();

    if (challenge.feedPostId) postIds.add(String(challenge.feedPostId));

    const relatedPosts = await Post.find({
        $or: [
            { challengeId },
            { type: "challenge", challengeId },
            { type: "challenge_activity", challengeId },
        ],
    })
        .select("_id author")
        .lean();

    for (const p of relatedPosts) {
        postIds.add(String(p._id));
    }

    for (const pid of postIds) {
        try {
            const r = await hardDeletePostById(pid, { decrementAuthor: false });
            if (r?.deleted) stats.posts += 1;
        } catch (e) {
            console.warn("[expiredHardDelete] post", pid, e?.message || e);
        }
    }

    const authorIds = new Set(
        relatedPosts.map((p) => (p.author ? String(p.author) : null)).filter(Boolean),
    );
    if (challenge.creator) authorIds.add(String(challenge.creator));

    for (const aid of authorIds) {
        const n = relatedPosts.filter((p) => String(p.author) === aid).length;
        if (n) await decrementAuthorPostCount(aid, n);
    }

    await Promise.all([
        Challenge.deleteOne({ _id: challengeId }),
        SocialNotification.deleteMany({ challengeId }),
        FeedPost.deleteMany({ postId: { $in: [...postIds].map((id) => new mongoose.Types.ObjectId(id)) } }),
    ]);

    stats.challenges += 1;
}

async function purgeExpiredChallenges(cutoff, stats, { dryRun = false } = {}) {
    if (dryRun) {
        stats.challenges = await Challenge.countDocuments({ expiresAt: { $lte: cutoff } });
        return;
    }

    for (;;) {
        const batch = await Challenge.find({
            expiresAt: { $lte: cutoff },
        })
            .select("_id feedPostId creator expiresAt")
            .sort({ expiresAt: 1 })
            .limit(BATCH)
            .lean();

        if (!batch.length) break;

        for (const ch of batch) {
            await hardDeleteChallengeBundle(ch, stats);
        }
    }
}

async function purgeOrphanExpiredChallengePosts(cutoff, stats, { dryRun = false } = {}) {
    const filter = {
        type: { $in: ["challenge", "challenge_activity"] },
        isDeleted: false,
        $or: [
            { "challengeMeta.expiresAt": { $lte: cutoff } },
            { expiresAt: { $lte: cutoff } },
        ],
    };

    if (dryRun) {
        stats.posts = await Post.countDocuments(filter);
        return;
    }

    for (;;) {
        const batch = await Post.find(filter)
            .select("_id author type")
            .sort({ _id: 1 })
            .limit(BATCH)
            .lean();

        if (!batch.length) break;

        for (const p of batch) {
            try {
                const r = await hardDeletePostById(p._id, { decrementAuthor: true });
                if (r?.deleted) stats.posts += 1;
            } catch (e) {
                console.warn("[expiredHardDelete] orphan challenge post", p._id, e?.message || e);
            }
        }
    }
}

async function purgeExpiredExamCountdownPosts(cutoff, stats, { dryRun = false } = {}) {
    const filter = {
        type: "exam_countdown",
        isDeleted: false,
        $or: [
            { expiresAt: { $lte: cutoff } },
            { "examCountdownMeta.examDate": { $lte: cutoff } },
        ],
    };

    if (dryRun) {
        stats.examCountdownPosts = await Post.countDocuments(filter);
        return;
    }

    for (;;) {
        const batch = await Post.find(filter)
            .select("_id author")
            .sort({ _id: 1 })
            .limit(BATCH)
            .lean();

        if (!batch.length) break;

        for (const p of batch) {
            try {
                const r = await hardDeletePostById(p._id, { decrementAuthor: true });
                if (r?.deleted) stats.examCountdownPosts += 1;
            } catch (e) {
                console.warn("[expiredHardDelete] exam countdown", p._id, e?.message || e);
            }
        }
    }
}

async function purgeFeedPostsPastExpiry(cutoff, stats, { dryRun = false } = {}) {
    const filter = { expiresAt: { $ne: null, $lte: cutoff } };
    if (dryRun) {
        const n = await FeedPost.countDocuments(filter);
        stats.feedPosts += n;
        return;
    }

    const res = await FeedPost.deleteMany(filter);
    stats.feedPosts += res.deletedCount || 0;
}

async function purgeOldKbcDailyRanks(cutoffYmd, stats, { dryRun = false } = {}) {
    const filter = { istYmd: { $lt: cutoffYmd } };
    if (dryRun) {
        stats.kbcRanks = await KbcDailyRank.countDocuments(filter);
        return;
    }
    const res = await KbcDailyRank.deleteMany(filter);
    stats.kbcRanks = res.deletedCount || 0;
}

const KBC_CATEGORIES = ['upsc', 'ssc', 'banking', 'railway', 'neet', 'jee', 'defence', 'gk', 'others'];

async function scanDeleteKeys(redis, pattern, stats, dryRun) {
    let cursor = "0";
    do {
        const [next, keys] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 100);
        cursor = next;
        if (!keys?.length) continue;
        if (dryRun) {
            stats.kbcRedisKeys += keys.length;
        } else {
            const n = await redis.del(...keys);
            stats.kbcRedisKeys += n || 0;
        }
    } while (cursor !== "0");
}

async function purgeOldKbcRedisKeys(cutoffYmd, stats, { dryRun = false } = {}) {
    const redis = getRedisClient("critical");
    if (!redis) return;

    const ymds = new Set();
    for (let i = 2; i <= 14; i += 1) {
        const ymd = istYmdDaysAgo(i);
        if (ymd >= cutoffYmd) break;
        ymds.add(ymd);
    }

    for (const ymd of ymds) {
        for (const mode of ["ca", "gk"]) {
            const cats = mode === "gk" ? ["gk"] : KBC_CATEGORIES;
            for (const cat of cats) {
                const zkey = `kbc:dailyrank:${mode}:${cat}:${ymd}`;
                if (dryRun) {
                    stats.kbcRedisKeys += 1;
                } else {
                    stats.kbcRedisKeys += await redis.del(zkey).catch(() => 0);
                }
                await scanDeleteKeys(redis, `kbc:dailyrank:slot:*:${mode}:${cat}:${ymd}`, stats, dryRun);
                await scanDeleteKeys(redis, `kbc:dailyrank:bundle:*:${mode}:${cat}:${ymd}`, stats, dryRun);
                await scanDeleteKeys(redis, `kbc:dailyrank:meta:${mode}:${cat}:${ymd}:*`, stats, dryRun);
            }
        }
    }
}

/**
 * @param {{ dryRun?: boolean, now?: Date }} [opts]
 */
export async function runExpiredFeedHardDelete(opts = {}) {
    const dryRun = opts.dryRun === true;
    const now = opts.now instanceof Date ? opts.now : new Date();
    const cutoff = expiryCutoffDate(now);
    const kbcCutoffYmd = kbcRankPurgeCutoffYmd();

    const stats = {
        dryRun,
        graceMs: GRACE_MS,
        expiryCutoff: cutoff.toISOString(),
        kbcRankCutoffYmd: kbcCutoffYmd,
        challenges: 0,
        posts: 0,
        examCountdownPosts: 0,
        feedPosts: 0,
        kbcRanks: 0,
        kbcRedisKeys: 0,
    };

    await purgeExpiredChallenges(cutoff, stats, { dryRun });
    await purgeOrphanExpiredChallengePosts(cutoff, stats, { dryRun });
    await purgeExpiredExamCountdownPosts(cutoff, stats, { dryRun });
    await purgeFeedPostsPastExpiry(cutoff, stats, { dryRun });
    await purgeOldKbcDailyRanks(kbcCutoffYmd, stats, { dryRun });
    await purgeOldKbcRedisKeys(kbcCutoffYmd, stats, { dryRun });

    if (!dryRun) clearSmartFeedLruCache();

    const total =
        stats.challenges
        + stats.posts
        + stats.examCountdownPosts
        + stats.feedPosts
        + stats.kbcRanks
        + stats.kbcRedisKeys;

    if (total > 0 || dryRun) {
        console.log(
            `[expiredHardDelete] ${dryRun ? "DRY RUN" : "done"} — ` +
            `challenges=${stats.challenges} posts=${stats.posts} examCountdown=${stats.examCountdownPosts} ` +
            `feedPosts=${stats.feedPosts} kbcRanks=${stats.kbcRanks} kbcRedis=${stats.kbcRedisKeys}`,
        );
    }

    return stats;
}
