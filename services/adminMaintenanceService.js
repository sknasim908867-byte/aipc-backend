/**
 * Admin-safe junk data purge — Mongo stale rows, deleted-user leftovers, Redis cache.
 * Used by POST /api/v1/admin/maintenance/purge-junk (App Control Center button).
 */
import redis, { isRedisReady, REDIS_CONFIG } from "../config/redis.js";
import User from "../models/userModel.js";
import UserBehavior from "../models/UserBehavior.js";
import FeedPost from "../models/FeedPost.js";
import AppErrorLog from "../models/appErrorLog.model.js";
import { buildNoiseAppCrashMongoFilter } from "../controllers/appErrorLogController.js";
import { cleanupDeletedUserParticipation } from "../utils/softDeleteUserCleanup.js";
import { clearActivity, invalidateWallet, invalidateUserMeta } from "../services/activityTracker.js";
import { invalidateAuthUserCache } from "../utils/authUserCache.js";
import {
    runDeletedUserFeedCleanup,
    runOldBehaviorCleanup,
    runOrphanFeedPostCleanup,
    runStudyJourneyDataPurge,
    runExpiredStoryCleanup,
} from "../cron/cleanupCron.js";

const DELETED_USER_BATCH = Math.min(
    50,
    Math.max(1, Number(process.env.ADMIN_PURGE_DELETED_USER_BATCH) || 25)
);

const MONGO_PURGE_MAX_MS = Math.min(
    180000,
    Math.max(30000, Number(process.env.ADMIN_PURGE_MAX_TIME_MS) || 120000)
);

function purgeDeleteOpts() {
    return { maxTimeMS: MONGO_PURGE_MAX_MS };
}

const NOISE_CRASH_FILTER = buildNoiseAppCrashMongoFilter();

function cutoffDays(days) {
    return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

async function countSafe(fn) {
    try {
        return await fn();
    } catch {
        return null;
    }
}

/** Preview counts without deleting — for admin UI before confirm. */
export async function previewJunkCounts() {
    const cutoff60 = cutoffDays(60);
    const cutoff90 = cutoffDays(90);
    const cutoff30 = cutoffDays(30);

    const deletedUserCount = await countSafe(() =>
        User.countDocuments({ accountDeletedAt: { $ne: null } })
    );

    const [behavior, orphanFeed, oldCrashes, noiseCrashes, deletedFeedPosts] =
        await Promise.all([
            countSafe(() => UserBehavior.countDocuments({ createdAt: { $lt: cutoff60 } })),
            countSafe(() =>
                FeedPost.countDocuments({
                    createdAt: { $lt: cutoff30 },
                    storyId: null,
                    postId: null,
                })
            ),
            countSafe(() => AppErrorLog.countDocuments({ createdAt: { $lt: cutoff90 } })),
            countSafe(() => AppErrorLog.countDocuments(NOISE_CRASH_FILTER)),
            countSafe(async () => {
                const deleted = await User.find(
                    { accountDeletedAt: { $ne: null } },
                    { _id: 1 }
                )
                    .limit(1000)
                    .lean();
                if (!deleted.length) return 0;
                return FeedPost.countDocuments({
                    userId: { $in: deleted.map((u) => u._id) },
                });
            }),
        ]);

    return {
        mongo: {
            userBehaviorOlderThan60d: behavior ?? 0,
            orphanFeedPostsOlderThan30d: orphanFeed ?? 0,
            appErrorLogsOlderThan90d: oldCrashes ?? 0,
            noiseAppCrashLogs: noiseCrashes ?? 0,
            feedPostsFromDeletedUsers: deletedFeedPosts ?? 0,
            softDeletedAccountsPendingCleanup: deletedUserCount ?? 0,
        },
        redis: {
            ready: isRedisReady(),
            note: "Deleted-user Redis keys cleared per batch during purge.",
        },
    };
}

async function purgeRedisForDeletedUsers(userIds) {
    if (!isRedisReady() || !userIds.length) return 0;
    let cleared = 0;
    for (const uid of userIds) {
        const id = String(uid);
        try {
            await Promise.all([
                clearActivity(id),
                invalidateWallet(id),
                invalidateUserMeta(id),
            ]);
            invalidateAuthUserCache(id);
            cleared += 1;
        } catch {
            /* continue */
        }
    }
    return cleared;
}

async function trimStaleOnlinePresence() {
    if (!isRedisReady()) return 0;
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    try {
        const removed = await redis.zremrangebyscore("admin:online", 0, cutoff);
        return typeof removed === "number" ? removed : 0;
    } catch {
        return 0;
    }
}

/**
 * Run admin junk purge. Each section is optional (default: all true except stories).
 * @param {{ mongo?: boolean, redis?: boolean, deletedUsers?: boolean, stories?: boolean, noiseCrashes?: boolean }} opts
 */
export async function runAdminJunkPurge(opts = {}) {
    const doMongo = opts.mongo !== false;
    const doRedis = opts.redis !== false;
    const doDeletedUsers = opts.deletedUsers !== false;
    const doStories = opts.stories === true;
    const doNoise = opts.noiseCrashes !== false;

    const result = {
        mongo: {},
        redis: {},
        deletedUsers: {},
        startedAt: new Date().toISOString(),
    };

    if (doMongo) {
        const cutoff60 = cutoffDays(60);
        const cutoff90 = cutoffDays(90);
        const cutoff30 = cutoffDays(30);

        const delOpts = purgeDeleteOpts();
        const [behavior, orphanFeed, oldCrashes] = await Promise.all([
            UserBehavior.deleteMany({ createdAt: { $lt: cutoff60 } }, delOpts),
            FeedPost.deleteMany(
                {
                    createdAt: { $lt: cutoff30 },
                    storyId: null,
                    postId: null,
                },
                delOpts
            ),
            AppErrorLog.deleteMany({ createdAt: { $lt: cutoff90 } }, delOpts),
        ]);

        result.mongo.userBehavior = behavior.deletedCount || 0;
        result.mongo.orphanFeedPosts = orphanFeed.deletedCount || 0;
        result.mongo.appErrorLogs = oldCrashes.deletedCount || 0;

        if (doNoise) {
            const noise = await AppErrorLog.deleteMany(NOISE_CRASH_FILTER, delOpts);
            result.mongo.noiseAppCrashes = noise.deletedCount || 0;
        }

        await runDeletedUserFeedCleanup();
        result.mongo.deletedUserFeedCleanup = "ran";

        await runOldBehaviorCleanup();
        result.mongo.behaviorCleanup = "ran";

        await runOrphanFeedPostCleanup();
        result.mongo.orphanFeedPostCleanup = "ran";

        const { runExpiredFeedHardDelete } = await import("./expiredFeedHardDeleteService.js");
        result.mongo.expiredFeedHardDelete = await runExpiredFeedHardDelete();

        await runStudyJourneyDataPurge();
        result.mongo.studyJourneyPurge = "ran";

        if (doStories) {
            await runExpiredStoryCleanup();
            result.mongo.expiredStories = "ran";
        }
    }

    if (doDeletedUsers) {
        const batch = await User.find({ accountDeletedAt: { $ne: null } })
            .select("_id userId")
            .sort({ accountDeletedAt: 1 })
            .limit(DELETED_USER_BATCH)
            .lean();

        let cleaned = 0;
        let failed = 0;
        for (const u of batch) {
            try {
                await cleanupDeletedUserParticipation(u._id);
                cleaned += 1;
            } catch {
                failed += 1;
            }
        }

        result.deletedUsers.processed = cleaned;
        result.deletedUsers.failed = failed;
        result.deletedUsers.batchLimit = DELETED_USER_BATCH;

        if (doRedis && batch.length) {
            result.redis.deletedUserKeys = await purgeRedisForDeletedUsers(
                batch.map((u) => u._id)
            );
        }
    }

    if (doRedis) {
        result.redis.staleOnlineTrimmed = await trimStaleOnlinePresence();
    }

    result.finishedAt = new Date().toISOString();
    return result;
}
