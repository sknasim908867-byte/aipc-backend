import cron from "node-cron";
import Story from "../models/Story.js";
import FeedPost from "../models/FeedPost.js";
import StoryView from "../models/StoryView.js";
import Post from "../models/Post.js";
import UserBehavior from "../models/UserBehavior.js";
import User from "../models/userModel.js";
import DailyExamPushBatch from "../models/DailyExamPushBatch.js";
import PushEngagementEvent from "../models/PushEngagementEvent.js";
import { deleteFromR2 } from "../config/storage.js";
import {
    purgeStoryMediaFromR2,
    deleteFileFromR2,
    deleteFolderFromR2,
    listR2ObjectsWithPrefix,
    STORIES_PREFIX,
} from "../services/r2Storage.js";

/** @type {import("node-cron").ScheduledTask | null} */
let storyCleanupTask = null;
/** @type {import("node-cron").ScheduledTask | null} */
let r2OrphanCleanupTask = null;

/** Log R2 ListBucket permission failure at most once per process (avoid daily noise). */
let r2OrphanListDeniedLogged = false;

/** @type {import("node-cron").ScheduledTask | null} */
let pushBannerCleanupTask = null;
/** @type {import("node-cron").ScheduledTask | null} */
let feedDemoPurgeTask = null;
/** @type {import("node-cron").ScheduledTask | null} */
let oldFeedRetentionTask = null;
/** @type {import("node-cron").ScheduledTask | null} */
let expiredFeedHardDeleteTask = null;

const PUSH_BANNER_RETENTION_DAYS = Math.max(30, Number(process.env.PUSH_BANNER_RETENTION_DAYS || 90));

/** Delete push banner R2 files + Mongo batches/events older than 90 days. */
async function runPushBanner90DayCleanup() {
    const cutoff = new Date(Date.now() - PUSH_BANNER_RETENTION_DAYS * 86400000);
    let r2Deleted = 0;
    let batchDeleted = 0;

    const cursor = DailyExamPushBatch.find({ createdAt: { $lt: cutoff } })
        .select("imageUrl")
        .lean()
        .cursor();

    for await (const batch of cursor) {
        if (batch.imageUrl && String(batch.imageUrl).includes("push-banners/")) {
            const ok = await deleteFromR2(batch.imageUrl);
            if (ok) r2Deleted += 1;
        }
    }

    const batchRes = await DailyExamPushBatch.deleteMany({ createdAt: { $lt: cutoff } });
    batchDeleted = batchRes.deletedCount || 0;

    const eventRes = await PushEngagementEvent.deleteMany({ createdAt: { $lt: cutoff } });

    if (batchDeleted || r2Deleted || eventRes.deletedCount) {
        console.log(
            `[cron/push-banner] Purged ${batchDeleted} batch(es), ${r2Deleted} R2 file(s), ` +
            `${eventRes.deletedCount || 0} engagement event(s) older than ${PUSH_BANNER_RETENTION_DAYS} days.`,
        );
    }
    return { batchDeleted, r2Deleted, eventsDeleted: eventRes.deletedCount || 0 };
}

async function runExpiredStoryCleanup() {
    const now = new Date();
    const cursor = Story.find({ expiresAt: { $lt: now } })
        .select("_id mediaFilename hlsVideoId")
        .cursor({ batchSize: 25 });

    let processed = 0;
    try {
        for await (const story of cursor) {
            try {
                await purgeStoryMediaFromR2(story);
                // SCALE-FIX 2.3: Delete ghost FeedPost sidecar rows so storage doesn't bleed
                await FeedPost.deleteMany({ storyId: story._id });
                await Story.findByIdAndDelete(story._id);
                processed += 1;
            } catch (err) {
                console.error(
                    `[cron/story-cleanup] Failed story ${story._id} (${story.mediaFilename}):`,
                    err?.message || err
                );
            }
        }
    } finally {
        await cursor.close().catch(() => {});
    }

    if (processed) {
        console.log(`[cron/story-cleanup] Processed ${processed} expired stor(y/ies).`);
    }
}

/**
 * Daily: remove `stories/*` objects (excluding `stories/hls/`) that are not referenced by any
 * Story or FeedPost and are older than 72h — covers TTL Mongo deletions without prior R2 delete.
 */
async function runOrphanR2StoriesCleanup() {
    if (!process.env.FEED_R2_BUCKET) return;
    const orphanOff = process.env.FEED_R2_ORPHAN_CLEANUP;
    if (orphanOff === "0" || orphanOff === "false") return;

    const safeAgeMs = 72 * 60 * 60 * 1000;
    const cutoff = Date.now() - safeAgeMs;

    // Safety cap: loading the entire collection at once can cause a RAM spike on a
    // 1GB VPS. 10 000 documents × ~500 B (two tiny string fields) ≈ 5 MB — well
    // within budget. Orphans beyond 10 000 are caught on the next daily run, which
    // is acceptable given this is a best-effort background cleanup job.
    const [storyRows, feedRows] = await Promise.all([
        Story.find({}).select("mediaFilename hlsVideoId").limit(10000).lean().exec(),
        FeedPost.find({
            $or: [{ r2Url: { $exists: true, $nin: ["", null] } }, { r2MediaKey: { $exists: true, $nin: ["", null] } }],
        })
            .select("r2Url r2MediaKey")
            .limit(10000)
            .lean()
            .exec(),
    ]);

    const referenced = new Set();
    const referencedHlsIds = new Set();
    for (const s of storyRows) {
        const k = String(s.mediaFilename || "").trim();
        if (k) referenced.add(k);
        const hid = String(s.hlsVideoId || "").trim();
        if (hid) referencedHlsIds.add(hid);
    }
    for (const f of feedRows) {
        const a = String(f.r2Url || "").trim();
        const b = String(f.r2MediaKey || "").trim();
        if (a) referenced.add(a);
        if (b) referenced.add(b);
    }

    let objects;
    try {
        objects = await listR2ObjectsWithPrefix(STORIES_PREFIX);
    } catch (e) {
        const msg = e?.message || String(e);
        const code = e?.name || e?.Code || e?.code;
        const denied =
            code === "AccessDenied" ||
            /AccessDenied|Access Denied|not authorized|403/i.test(msg);
        if (denied) {
            if (!r2OrphanListDeniedLogged) {
                r2OrphanListDeniedLogged = true;
                console.warn(
                    "[cron/r2-orphan] R2 ListBucket denied — skipping orphan scan. " +
                        "Grant Objects: Read + List on the FEED bucket to this API token, " +
                        "or set FEED_R2_ORPHAN_CLEANUP=0 to disable this job."
                );
            }
            return;
        }
        console.error("[cron/r2-orphan] List failed:", msg);
        return;
    }

    let deleted = 0;
    for (const { key, lastModified } of objects) {
        if (!key.startsWith(STORIES_PREFIX)) continue;
        if (key.startsWith(`${STORIES_PREFIX}hls/`)) continue;
        const t = lastModified ? new Date(lastModified).getTime() : 0;
        if (!t || t > cutoff) continue;
        if (referenced.has(key)) continue;
        try {
            await deleteFileFromR2(key);
            deleted += 1;
        } catch (err) {
            console.error(`[cron/r2-orphan] delete ${key}:`, err?.message || err);
        }
    }

    if (deleted) {
        console.log(`[cron/r2-orphan] Removed ${deleted} unreferenced object(s) under stories/ (72h+).`);
    }

    /** HLS folders whose `hlsVideoId` is not referenced (e.g. after Mongo TTL removed the Story). */
    const hlsPrefix = `${STORIES_PREFIX}hls/`;
    const folderOldest = new Map();
    for (const { key, lastModified } of objects) {
        if (!key.startsWith(hlsPrefix)) continue;
        const rest = key.slice(hlsPrefix.length);
        const slash = rest.indexOf("/");
        if (slash <= 0) continue;
        const vid = rest.slice(0, slash);
        if (!/^[a-zA-Z0-9_-]{8,128}$/.test(vid)) continue;
        const t = lastModified ? new Date(lastModified).getTime() : 0;
        const prev = folderOldest.get(vid);
        if (!prev || t < prev) folderOldest.set(vid, t);
    }
    let hlsDeleted = 0;
    for (const [vid, oldest] of folderOldest) {
        if (referencedHlsIds.has(vid)) continue;
        if (!oldest || oldest > cutoff) continue;
        try {
            const { deleted: n } = await deleteFolderFromR2(`${hlsPrefix}${vid}/`);
            hlsDeleted += n;
        } catch (err) {
            console.error(`[cron/r2-orphan] HLS folder ${vid}:`, err?.message || err);
        }
    }
    if (hlsDeleted) {
        console.log(`[cron/r2-orphan] Removed ${hlsDeleted} object(s) from unreferenced HLS folders (72h+).`);
    }
}

/** @type {import("node-cron").ScheduledTask | null} */
let deletedUserFeedCleanupTask = null;
/** @type {import("node-cron").ScheduledTask | null} */
let oldBehaviorCleanupTask = null;
/** Study Journey — backup purge for data older than 90 days (TTL indexes are primary). */
export async function runStudyJourneyDataPurge() {
    try {
        const { default: StudyDailyLog } = await import("../models/StudyDailyLog.js");
        const { default: StudyDuel } = await import("../models/StudyDuel.js");
        const { default: StudyJourneyEvent } = await import("../models/StudyJourneyEvent.js");
        const cutoff = new Date(Date.now() - 90 * 86400000);
        const [logs, duels, events, squadBattles] = await Promise.all([
            StudyDailyLog.deleteMany({ createdAt: { $lt: cutoff } }),
            StudyDuel.deleteMany({ createdAt: { $lt: cutoff } }),
            StudyJourneyEvent.deleteMany({ createdAt: { $lt: cutoff } }),
            import("../models/StudySquadBattle.js").then((m) =>
                m.default.deleteMany({ createdAt: { $lt: cutoff } })
            ),
        ]);
        const total = (logs.deletedCount || 0) + (duels.deletedCount || 0) + (events.deletedCount || 0)
            + (squadBattles.deletedCount || 0);
        if (total > 0) {
            console.log(
                `[cron/study-journey] Purged ${logs.deletedCount} logs, ${duels.deletedCount} duels, ` +
                `${events.deletedCount} events, ${squadBattles.deletedCount || 0} squad battles (>90d).`
            );
        }
    } catch (e) {
        console.error("[cron/study-journey] Purge error:", e?.message || e);
    }
}

/** @type {import("node-cron").ScheduledTask | null} */
let studyJourneyPurgeTask = null;


/**
 * Daily 02:00 UTC: no-op — deleted users' posts/stories stay in DB.
 * Feed hides them via accountDeletedAt checks on the author at read time.
 */
async function runDeletedUserFeedCleanup() {
    /* intentionally empty */
}

/**
 * Daily 03:00 UTC: remove UserBehavior records older than 60 days.
 * Keeps the behavior collection lean so feed-ranking queries stay fast.
 */
async function runDemoFeedPurge() {
    try {
        const { runFeedDemoPurge } = await import("../services/purgeFeedDemoDataService.js");
        const result = await runFeedDemoPurge({ mode: "demo" });
        if (result.deleted?.posts || result.deleted?.feedPosts) {
            console.log(
                `[cron/demo-feed] Removed ${result.deleted.posts} post(s), ` +
                `${result.deleted.feedPosts} FeedPost row(s).`,
            );
        }
    } catch (e) {
        console.error("[cron/demo-feed] Purge error:", e?.message || e);
    }
}

async function runOldFeedRetentionCleanup() {
    try {
        const { runOldFeedRetentionPurge } = await import("../services/oldFeedRetentionService.js");
        const result = await runOldFeedRetentionPurge();
        if (result.deleted?.posts) {
            console.log(
                `[cron/feed-retention] Removed ${result.deleted.posts} post(s) older than ` +
                `${result.retentionDays}d (kept youtube + note_share).`,
            );
        }
    } catch (e) {
        console.error("[cron/feed-retention] Purge error:", e?.message || e);
    }
}

async function runExpiredFeedHardDeleteJob() {
    try {
        const { runExpiredFeedHardDelete } = await import("../services/expiredFeedHardDeleteService.js");
        await runExpiredFeedHardDelete();
    } catch (e) {
        console.error("[cron/expired-hard-delete] Purge error:", e?.message || e);
    }
}

async function runOldBehaviorCleanup() {
    const cutoff = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    try {
        const result = await UserBehavior.deleteMany({ createdAt: { $lt: cutoff } });
        if (result.deletedCount > 0) {
            console.log(`[cron/behavior-cleanup] Removed ${result.deletedCount} UserBehavior records older than 60 days.`);
        }
    } catch (e) {
        console.error("[cron/behavior-cleanup] Job error:", e?.message || e);
    }
}

/**
 * Daily 03:30 UTC: delete orphaned FeedPost documents — no matching Story AND no matching Post,
 * AND created more than 30 days ago (i.e. the Mongo TTL should have handled them but didn't).
 */
async function runOrphanFeedPostCleanup() {
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    try {
        const cursor = FeedPost.find({
            createdAt: { $lt: cutoff },
            storyId: null,
            postId: null,
        })
            .select("_id")
            .cursor({ batchSize: 100 });

        let removed = 0;
        for await (const doc of cursor) {
            await FeedPost.findByIdAndDelete(doc._id);
            removed += 1;
        }
        await cursor.close().catch(() => {});
        if (removed) console.log(`[cron/orphan-feedpost] Removed ${removed} orphaned FeedPost record(s).`);
    } catch (e) {
        console.error("[cron/orphan-feedpost] Job error:", e?.message || e);
    }
}

/**
 * Hourly: R2 delete (source file + `stories/hls/{id}/`) + Mongo remove for expired stories (`expiresAt` TTL).
 * Daily 02:00 UTC: ghost-data cleanup for deleted users.
 * Daily 03:00 UTC: old UserBehavior cleanup.
 * Daily 03:30 UTC: orphaned FeedPost cleanup.
 * Daily 05:30 UTC: orphan R2 cleanup after Mongo TTL removals.
 */
export function startStoryCleanupCron() {
    if (!storyCleanupTask) {
        storyCleanupTask = cron.schedule(
            "0 * * * *",
            () => {
                runExpiredStoryCleanup().catch((e) => {
                    console.error("[cron/story-cleanup] Job error:", e?.message || e);
                });
            },
            { timezone: "UTC" }
        );
    }
    if (!r2OrphanCleanupTask) {
        r2OrphanCleanupTask = cron.schedule(
            "30 5 * * *",
            () => {
                runOrphanR2StoriesCleanup().catch((e) => {
                    console.error("[cron/r2-orphan] Job error:", e?.message || e);
                });
            },
            { timezone: "UTC" }
        );
    }
    if (!deletedUserFeedCleanupTask) {
        deletedUserFeedCleanupTask = cron.schedule(
            "0 2 * * *",
            () => {
                runDeletedUserFeedCleanup().catch((e) => {
                    console.error("[cron/deleted-cleanup] Job error:", e?.message || e);
                });
            },
            { timezone: "UTC" }
        );
    }
    if (!oldBehaviorCleanupTask) {
        oldBehaviorCleanupTask = cron.schedule(
            "0 3 * * *",
            () => {
                runOldBehaviorCleanup().catch(() => {});
            },
            { timezone: "UTC" }
        );
        cron.schedule(
            "30 3 * * *",
            () => {
                runOrphanFeedPostCleanup().catch(() => {});
            },
            { timezone: "UTC" }
        );
    }
    if (!studyJourneyPurgeTask) {
        studyJourneyPurgeTask = cron.schedule(
            "0 4 * * *",
            () => {
                runStudyJourneyDataPurge().catch(() => {});
            },
            { timezone: "UTC" }
        );
    }
    if (!pushBannerCleanupTask) {
        pushBannerCleanupTask = cron.schedule(
            "30 4 * * *",
            () => {
                runPushBanner90DayCleanup().catch((e) => {
                    console.error("[cron/push-banner] Job error:", e?.message || e);
                });
            },
            { timezone: "UTC" }
        );
    }
    if (!feedDemoPurgeTask) {
        feedDemoPurgeTask = cron.schedule(
            "15 2 * * *",
            () => {
                runDemoFeedPurge().catch(() => {});
            },
            { timezone: "UTC" }
        );
    }
    if (!oldFeedRetentionTask) {
        oldFeedRetentionTask = cron.schedule(
            "45 3 * * *",
            () => {
                runOldFeedRetentionCleanup().catch(() => {});
            },
            { timezone: "UTC" }
        );
    }
    if (!expiredFeedHardDeleteTask) {
        expiredFeedHardDeleteTask = cron.schedule(
            "15 1 * * *",
            () => {
                runExpiredFeedHardDeleteJob().catch((e) => {
                    console.error("[cron/expired-hard-delete] Job error:", e?.message || e);
                });
            },
            { timezone: "Asia/Kolkata" }
        );
    }
    console.log(
        "⏰ [cron] Story cleanup (hourly) · Demo feed purge (02:15 UTC) · " +
        "Expired feed hard-delete (01:15 IST) · " +
        "Deleted-user feed cleanup (02:00 UTC) · Behavior cleanup (03:00 UTC) · " +
        "Feed 120d retention (03:45 UTC) · Orphan FeedPost cleanup (03:30 UTC) · " +
        "Study Journey purge (04:00 UTC) · Push banner 90d purge (04:30 UTC) · R2 orphan scan (05:30 UTC) scheduled."
    );
}

export function stopStoryCleanupCron() {
    storyCleanupTask?.stop();
    storyCleanupTask = null;
    r2OrphanCleanupTask?.stop();
    r2OrphanCleanupTask = null;
    deletedUserFeedCleanupTask?.stop();
    deletedUserFeedCleanupTask = null;
    oldBehaviorCleanupTask?.stop();
    oldBehaviorCleanupTask = null;
    studyJourneyPurgeTask?.stop();
    studyJourneyPurgeTask = null;
    pushBannerCleanupTask?.stop();
    pushBannerCleanupTask = null;
    feedDemoPurgeTask?.stop();
    feedDemoPurgeTask = null;
    oldFeedRetentionTask?.stop();
    oldFeedRetentionTask = null;
    expiredFeedHardDeleteTask?.stop();
    expiredFeedHardDeleteTask = null;
}

/** Admin-triggered runs — same logic as cron jobs (safe to call manually). */
export {
    runExpiredStoryCleanup,
    runDeletedUserFeedCleanup,
    runOldBehaviorCleanup,
    runOrphanFeedPostCleanup,
    runOrphanR2StoriesCleanup,
    runPushBanner90DayCleanup,
    runDemoFeedPurge,
    runOldFeedRetentionCleanup,
    runExpiredFeedHardDeleteJob,
};
