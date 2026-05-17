import cron from "node-cron";
import Story from "../models/Story.js";
import FeedPost from "../models/FeedPost.js";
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

/**
 * Hourly: R2 delete (source file + `stories/hls/{id}/`) + Mongo remove for expired stories (`expiresAt` TTL).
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
    console.log("⏰ [cron] Story cleanup (hourly) + R2 orphan scan (daily 05:30 UTC) scheduled.");
}

export function stopStoryCleanupCron() {
    storyCleanupTask?.stop();
    storyCleanupTask = null;
    r2OrphanCleanupTask?.stop();
    r2OrphanCleanupTask = null;
}
