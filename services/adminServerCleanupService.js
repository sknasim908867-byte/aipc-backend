/**
 * Safe VPS hygiene from admin panel — mirrors scripts/server-deep-cleanup.sh (backend role).
 * Does NOT restart PM2 apps; only flushes logs, trims caches, removes .bak deploy folders.
 */
import { execFile } from "child_process";
import fs from "fs/promises";
import path from "path";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

const HOME = process.env.HOME || "/home/ubuntu";
const BAK_DIRS = [
    path.join(HOME, "aipc-backend.bak"),
    path.join(HOME, "aipc-live-server.bak"),
];
const NGINX_CACHE_DIRS = [
    "/mnt/aipc-data/nginx-cache",
    "/mnt/aipc-backup/nginx-cache-warm",
    "/mnt/aipc-extra/nginx-cache",
    "/var/cache/nginx",
];
const PM2_LOG_ROOTS = [
    path.join(HOME, ".pm2/logs"),
    "/mnt/aipc-backup/pm2-logs",
];

async function pathExists(p) {
    try {
        await fs.access(p);
        return true;
    } catch {
        return false;
    }
}

async function dirSizeHuman(dir) {
    try {
        const { stdout } = await execFileAsync("du", ["-sh", dir], { timeout: 15000 });
        return String(stdout || "").trim().split(/\s+/)[0] || "?";
    } catch {
        return "?";
    }
}

async function countScriptRunners() {
    try {
        const { stdout } = await execFileAsync("bash", ["-lc", "pgrep -c -f 'node scripts/' 2>/dev/null || echo 0"], {
            timeout: 5000,
        });
        return Number(String(stdout).trim()) || 0;
    } catch {
        return 0;
    }
}

async function killOrphanScriptRunners() {
    const before = await countScriptRunners();
    if (before <= 0) {
        return { before: 0, after: 0, killed: false };
    }
    try {
        await execFileAsync("bash", ["-lc", "pkill -f 'node scripts/' 2>/dev/null || true; sleep 1; pkill -9 -f 'node scripts/' 2>/dev/null || true"], {
            timeout: 8000,
        });
    } catch {
        /* pkill returns non-zero when no match */
    }
    const after = await countScriptRunners();
    return { before, after, killed: before > after };
}

async function removeBakFolders() {
    const removed = [];
    for (const dir of BAK_DIRS) {
        if (!(await pathExists(dir))) continue;
        const size = await dirSizeHuman(dir);
        try {
            await fs.rm(dir, { recursive: true, force: true });
            removed.push({ path: dir, size });
        } catch (err) {
            removed.push({ path: dir, size, error: err?.message || "remove failed" });
        }
    }
    return removed;
}

async function pm2FlushAndTrimLogs() {
    const result = { flushed: false, logRoots: [] };
    try {
        await execFileAsync("pm2", ["flush"], { timeout: 10000 });
        result.flushed = true;
    } catch {
        result.flushed = false;
    }

    for (const root of PM2_LOG_ROOTS) {
        if (!(await pathExists(root))) continue;
        const entry = { root, oldLogsDeleted: 0, largeLogsTruncated: 0 };
        try {
            const { stdout: delOut } = await execFileAsync(
                "bash",
                ["-lc", `find '${root}' -type f -name '*.log' -mtime +7 -delete -print 2>/dev/null | wc -l`],
                { timeout: 20000 }
            );
            entry.oldLogsDeleted = Number(String(delOut).trim()) || 0;
        } catch {
            /* ignore */
        }
        try {
            const { stdout: truncOut } = await execFileAsync(
                "bash",
                ["-lc", `find '${root}' -type f -name '*-error*.log' -size +50M -exec truncate -s 5M {} \\; -print 2>/dev/null | wc -l`],
                { timeout: 20000 }
            );
            entry.largeLogsTruncated = Number(String(truncOut).trim()) || 0;
        } catch {
            /* ignore */
        }
        result.logRoots.push(entry);
    }
    return result;
}

async function trimNginxCaches() {
    const trimmed = [];
    for (const dir of NGINX_CACHE_DIRS) {
        if (!(await pathExists(dir))) continue;
        const entry = { dir, staleFilesRemoved: 0 };
        try {
            const { stdout } = await execFileAsync(
                "bash",
                ["-lc", `find '${dir}' -type f -mtime +3 -delete -print 2>/dev/null | wc -l`],
                { timeout: 30000 }
            );
            entry.staleFilesRemoved = Number(String(stdout).trim()) || 0;
        } catch (err) {
            entry.error = err?.message || "trim failed";
        }
        trimmed.push(entry);
    }
    return trimmed;
}

async function diskAndMemorySnapshot() {
    const snap = {};
    try {
        const { stdout } = await execFileAsync("bash", ["-lc", "free -h | head -2"], { timeout: 5000 });
        snap.memory = String(stdout || "").trim();
    } catch {
        /* ignore */
    }
    try {
        const { stdout } = await execFileAsync("bash", ["-lc", "df -h / /mnt/aipc-data /mnt/aipc-extra /mnt/aipc-backup 2>/dev/null || df -h /"], {
            timeout: 5000,
        });
        snap.disk = String(stdout || "").trim();
    } catch {
        /* ignore */
    }
    return snap;
}

/**
 * @param {{ scripts?: boolean, bak?: boolean, pm2?: boolean, nginx?: boolean }} opts
 */
export async function runAdminServerCleanup(opts = {}) {
    const doScripts = opts.scripts !== false;
    const doBak = opts.bak !== false;
    const doPm2 = opts.pm2 !== false;
    const doNginx = opts.nginx !== false;

    const result = {
        role: "backend",
        startedAt: new Date().toISOString(),
        before: await diskAndMemorySnapshot(),
    };

    if (doScripts) {
        result.scriptRunners = await killOrphanScriptRunners();
    }
    if (doBak) {
        result.bakFolders = await removeBakFolders();
    }
    if (doPm2) {
        result.pm2 = await pm2FlushAndTrimLogs();
    }
    if (doNginx) {
        result.nginxCache = await trimNginxCaches();
    }

    result.after = await diskAndMemorySnapshot();
    result.finishedAt = new Date().toISOString();
    return result;
}
