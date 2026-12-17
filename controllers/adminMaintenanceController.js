import axios from "axios";
import { previewJunkCounts, runAdminJunkPurge } from "../services/adminMaintenanceService.js";
import { runAdminServerCleanup } from "../services/adminServerCleanupService.js";
import {
    previewFeedDemoPurge,
    runFeedDemoPurge,
} from "../services/purgeFeedDemoDataService.js";
import { logAdminAction } from "../services/adminAuditLog.js";

const liveBase = (process.env.AIPC_LIVE_SERVER_URL || "http://127.0.0.1:5001").replace(/\/$/, "");

function adminKey() {
    return process.env.ADMIN_SECRET || "";
}

async function purgeLiveServerRedis() {
    const key = adminKey();
    if (!key) {
        return { skipped: true, reason: "ADMIN_SECRET not set" };
    }
    try {
        const r = await axios({
            method: "POST",
            url: `${liveBase}/admin/cache/purge-junk`,
            headers: {
                "X-Admin-Key": key,
                Accept: "application/json",
            },
            timeout: 45000,
            validateStatus: () => true,
        });
        if (r.status >= 200 && r.status < 300) {
            return { ok: true, ...(r.data || {}) };
        }
        return { ok: false, status: r.status, message: r.data?.message || "Live purge failed" };
    } catch (err) {
        return {
            ok: false,
            message:
                err.code === "ECONNREFUSED"
                    ? `Live server unreachable at ${liveBase}`
                    : err.message || "Live server purge failed",
        };
    }
}

/**
 * GET /admin/maintenance/junk-preview
 */
export async function adminPreviewJunkData(req, res) {
    try {
        const preview = await previewJunkCounts();
        return res.json({ success: true, data: preview });
    } catch (e) {
        return res.status(500).json({ success: false, message: e?.message || "Preview failed" });
    }
}

/**
 * POST /admin/maintenance/purge-junk
 * Body: { mongo?, redis?, deletedUsers?, stories?, noiseCrashes?, liveServer? }
 */
export async function adminPurgeJunkData(req, res) {
    try {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const opts = {
            mongo: body.mongo !== false,
            redis: body.redis !== false,
            deletedUsers: body.deletedUsers !== false,
            stories: body.stories === true,
            noiseCrashes: body.noiseCrashes !== false,
        };

        const result = await runAdminJunkPurge(opts);

        if (body.liveServer !== false) {
            result.liveServer = await purgeLiveServerRedis();
        }

        logAdminAction(req, "JUNK_DATA_PURGE", {
            opts,
            summary: {
                mongo: result.mongo,
                redis: result.redis,
                deletedUsers: result.deletedUsers,
                liveServer: result.liveServer?.ok ?? result.liveServer?.skipped,
            },
        });

        return res.json({
            success: true,
            message: "Junk data purge complete.",
            data: result,
        });
    } catch (e) {
        return res.status(500).json({ success: false, message: e?.message || "Purge failed" });
    }
}

/**
 * POST /admin/maintenance/server-cleanup
 * Body: { scripts?, bak?, pm2?, nginx? } — all default true.
 */
export async function adminServerDeepCleanup(req, res) {
    try {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const result = await runAdminServerCleanup({
            scripts: body.scripts !== false,
            bak: body.bak !== false,
            pm2: body.pm2 !== false,
            nginx: body.nginx !== false,
        });

        logAdminAction(req, "SERVER_DEEP_CLEANUP", {
            scriptRunners: result.scriptRunners,
            bakRemoved: (result.bakFolders || []).filter((b) => !b.error).length,
        });

        return res.json({
            success: true,
            message: "Server cleanup complete.",
            data: result,
        });
    } catch (e) {
        return res.status(500).json({ success: false, message: e?.message || "Server cleanup failed" });
    }
}

/**
 * GET /admin/maintenance/feed-demo-preview?mode=demo|all
 */
export async function adminPreviewFeedDemoData(req, res) {
    try {
        const mode = String(req.query.mode || "demo").toLowerCase() === "all" ? "all" : "demo";
        const preview = await previewFeedDemoPurge(mode);
        return res.json({ success: true, data: preview });
    } catch (e) {
        return res.status(500).json({ success: false, message: e?.message || "Preview failed" });
    }
}

/**
 * POST /admin/maintenance/purge-feed-demo
 * Body: { mode?: 'demo'|'all', dryRun?: boolean, confirm?: string }
 */
export async function adminPurgeFeedDemoData(req, res) {
    try {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const mode = body.mode === "all" ? "all" : "demo";
        const dryRun = body.dryRun === true;
        const confirm = String(body.confirm || "").trim();

        const result = await runFeedDemoPurge({ mode, dryRun, confirm });

        if (!dryRun) {
            logAdminAction(req, "FEED_DEMO_PURGE", {
                mode,
                deleted: result.deleted,
            });
        }

        return res.json({
            success: true,
            message: dryRun ? "Dry run complete (nothing deleted)." : "Feed demo purge complete.",
            data: result,
        });
    } catch (e) {
        if (e?.code === "CONFIRM_REQUIRED") {
            return res.status(400).json({ success: false, message: e.message });
        }
        return res.status(500).json({ success: false, message: e?.message || "Purge failed" });
    }
}
