/**
 * ======================================================================================
 * 👑 AIPC Admin Controller
 * ======================================================================================
 * Endpoints:
 *   GET  /admin/dashboard                  — global stats
 *   GET  /admin/dashboard/analytics        — time-series engagement (preset or from/to)
 *   GET  /admin/users/new-today            — signups last 24h (same metric as Overview "New Today")
 *   POST /admin/users/new-today/push        — FCM broadcast to devices for those signups
 *   GET  /admin/users                      — paginated user list (MongoDB + Redis)
 *   GET  /admin/users/:id                  — single user details (wallet + activity)
 *   PUT  /admin/users/:id                  — edit user fields (multi-time update)
 *   POST /admin/users/:id/ban              — ban user
 *   POST /admin/users/:id/unban            — unban user
 *   POST /admin/users/:id/verify           — verify user account
 *   POST /admin/users/:id/reset-password   — admin reset user password
 *   PUT  /admin/users/:id/wallet           — add/deduct gold/silver
 *   GET  /admin/users/:id/activity         — activity log from Redis
 *   GET  /admin/users/:id/results          — exam / practice results
 *   GET  /admin/users/:id/audit            — MongoDB audit (exams, proctoring, rooms…)
 *   GET  /admin/users/:id/student-audit    — full student audit (device, logins, aggregates, events)
 *   GET  /admin/users/:id/psych-profile    — behavioral psych profile + decompressed detail
 *   DELETE /admin/users/:id/activity       — clear activity log
 *   DELETE /admin/users/:id                 — permanent delete (user + related data)
 *   POST /admin/users/:id/devices/block    — block a device id; revoke sessions; drop FCM for that device
 *   POST /admin/users/:id/devices/unblock  — unblock device id
 *   GET  /admin/activity                   — global recent activity feed
 *   GET  /admin/live-rooms                — proxied live-room radar (X-Admin-Key → live-server)
 *   POST /admin/moderate-room             — proxied force-close / kick / global mute
 *   POST /admin/wallet/adjust             — central bank + optional KBC daily gold reset
 *   GET  /admin/kbc/banks                 — QuestionBank metadata (KBC / R2)
 *   POST /admin/kbc/banks                 — update fileUrl/tags or AI preview
 *   POST /admin/kbc/clear-progress        — clear UserKbcProgress (global or user)
 *   GET  /admin/server-logs               — tail of Node/PM2 error log (main admin only)
 *   GET  /admin/question-banks/:id/questions — paginated questions (Mongo + R2)
 *   DELETE /admin/question-banks/:id/questions/:questionId — single question (same as /banks)
 */

import bcrypt from 'bcryptjs';
import crypto from 'crypto';
// geoip-lite lazy-loaded: admin world map only, no startup cost
import { createRequire as _crAdmin } from 'module';
const _cjsAdmin = _crAdmin(import.meta.url);
let _geoipAdmin = null;
const _getGeoipAdmin = () => {
    if (!_geoipAdmin) {
        try { _geoipAdmin = _cjsAdmin('geoip-lite'); } catch { _geoipAdmin = { lookup: () => null }; }
    }
    return _geoipAdmin;
};
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFile } from 'child_process';
import { promisify } from 'util';
import os from 'os';
import v8 from 'v8';
import mongoose from 'mongoose';
import User from '../models/userModel.js';
import AuditLog from '../models/AuditLog.js';
import { COUNTRY_APPROX_CENTER } from '../utils/countryApproxCentroids.js';
import QuestionBank from '../models/QuestionBank.js';
import Result from '../models/resultModel.js';
import UserActivity from '../models/UserActivity.js';
import {
    logActivity, getActivity, countActivity, clearActivity,
    cacheWallet, getCachedWallet, invalidateWallet,
    cacheUserMeta, getCachedMeta, getOnlineUsers, getGlobalStats, ACT,
} from '../services/activityTracker.js';
import { SecurityController, isStaffAdmin } from '../middleware/authMiddleware.js';
import { invalidateAuthUserCache } from '../utils/authUserCache.js';
import HybridCache from '../config/cacheConfig.js';
import { SystemDiagnostics } from '../services/hybridDb.js';
import { notifyUserDeleted, sendMulticastPush } from '../services/pushNotification.js';
import SocialNotification from '../models/SocialNotification.js';
import UserKbcProgress from '../models/UserKbcProgress.js';
import { getRedisClient } from '../config/redis.js';
import { adminGenerateKbcAiPreview } from '../services/kbcQuizService.js';
import { getAdminPsychProfile } from '../services/PsychProfilerService.js';
import { logAdminAction } from '../services/adminAuditLog.js';
import { detachUserFromSocialGraph } from '../utils/socialGraphCleanup.js';
import { purgeUserData } from '../utils/purgeUserData.js';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import zlib from 'zlib';

const execFileAsync = promisify(execFile);
const gunzipAsync = promisify(zlib.gunzip);

const R2_BUCKET_ADMIN = process.env.R2_BUCKET_NAME || 'aipc-results';
const isCloudEnabledAdmin = !!(process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY);
const r2Admin = isCloudEnabledAdmin
    ? new S3Client({
        region: 'auto',
        endpoint: process.env.R2_ENDPOINT,
        credentials: {
            accessKeyId: process.env.R2_ACCESS_KEY_ID,
            secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
        },
    })
    : null;

async function adminFetchQuestionsFromR2(fileUrl) {
    if (!r2Admin) throw new Error('R2 not configured');
    const keyMatch = fileUrl.match(/banks\/[^/?#]+\.json(\.gz)?/);
    if (!keyMatch) throw new Error(`Cannot extract R2 key from fileUrl: ${fileUrl}`);
    const fileKey = keyMatch[0];
    const response = await r2Admin.send(
        new GetObjectCommand({ Bucket: R2_BUCKET_ADMIN, Key: fileKey })
    );
    const chunks = [];
    for await (const chunk of response.Body) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBuffer = Buffer.concat(chunks);
    try {
        const decompressed = await gunzipAsync(rawBuffer);
        return JSON.parse(decompressed.toString('utf-8'));
    } catch {
        return JSON.parse(rawBuffer.toString('utf-8'));
    }
}
const __adminFilename = fileURLToPath(import.meta.url);
const __adminDirname = path.dirname(__adminFilename);
const BACKEND_ROOT_FOR_LOGS = path.resolve(__adminDirname, '..');

/** Mongo filter for /admin/users/:id — ObjectId or public `userId` (e.g. user_abc). */
function adminTargetUserFilter(param) {
    const raw = String(param ?? '').trim();
    if (!raw) return null;
    if (mongoose.isValidObjectId(raw)) return { _id: raw };
    return { userId: raw };
}

/** Absolute log paths allowed for GET /admin/server-logs (avoid arbitrary file read). */
function isAllowedServerLogPath(absPath) {
    const norm = path.resolve(absPath);
    const roots = [
        path.join(BACKEND_ROOT_FOR_LOGS, 'logs'),
        path.join(os.homedir(), '.pm2', 'logs'),
    ];
    if (process.env.ADMIN_TAIL_LOG_EXTRA_ROOT) {
        roots.push(path.resolve(process.env.ADMIN_TAIL_LOG_EXTRA_ROOT));
    }
    return roots.some((root) => {
        const r = path.resolve(root);
        return norm === r || norm.startsWith(r + path.sep);
    });
}

async function resolveServerLogFilePath() {
    const candidates = [];
    const explicit = process.env.ADMIN_SERVER_LOG_PATH || process.env.PM2_ERROR_LOG_PATH;
    if (explicit) candidates.push(path.resolve(explicit.trim()));
    candidates.push(path.join(BACKEND_ROOT_FOR_LOGS, 'logs', 'error.log'));
    const pm2Name = process.env.PM2_APP_NAME || process.env.name || 'aipc-backend';
    candidates.push(path.join(os.homedir(), '.pm2', 'logs', `${pm2Name}-error.log`));

    for (const p of candidates) {
        if (!p || !isAllowedServerLogPath(p)) continue;
        try {
            await fs.access(p);
            return p;
        } catch (_) {
            /* try next */
        }
    }
    return null;
}

async function readLastLinesFromFile(filePath, lineCount) {
    const n = Math.min(500, Math.max(1, parseInt(String(lineCount), 10) || 150));
    let abs = path.resolve(filePath);
    try {
        abs = await fs.realpath(abs);
    } catch (_) {
        /* use resolved path */
    }
    if (!isAllowedServerLogPath(abs)) {
        throw new Error('Invalid log path');
    }
    if (process.platform !== 'win32') {
        try {
            const { stdout } = await execFileAsync('tail', ['-n', String(n), '--', abs], {
                maxBuffer: 2 * 1024 * 1024,
                encoding: 'utf8',
            });
            return stdout;
        } catch (_) {
            /* fall through to JS read */
        }
    }
    const stat = await fs.stat(abs);
    const readSize = Math.min(stat.size, 1024 * 1024);
    const fh = await fs.open(abs, 'r');
    try {
        const buf = Buffer.alloc(readSize);
        await fh.read(buf, 0, readSize, Math.max(0, stat.size - readSize));
        const text = buf.toString('utf8');
        const lines = text.split(/\r?\n/);
        return lines.slice(-n).join('\n');
    } finally {
        await fh.close();
    }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
const PAGE_LIMIT  = 20;
const MAX_LIMIT   = 100;

function safeInt(val, def) {
    const n = parseInt(val);
    return isNaN(n) || n < 1 ? def : n;
}

function sanitizeAdminDeviceId(raw) {
    if (raw == null) return '';
    return String(raw).trim().replace(/[^a-zA-Z0-9_\-]/g, '').substring(0, 128);
}

/** Best-effort: app vs desktop website from stored device fingerprint (not 100% exact for WebViews). */
function inferClientChannel(deviceFingerprint) {
    const fp = deviceFingerprint || {};
    const dt = fp.deviceType || 'unknown';
    const browser = String(fp.browser || '').trim();
    const model = String(fp.model || '').trim();

    if (dt === 'mobile' || dt === 'tablet') {
        const ver = fp.appVersion ? ` · v${fp.appVersion}` : '';
        const brandModel = [fp.brand, model].filter(Boolean).join(' ').trim();
        const nativeLabel = /native app/i.test(browser);
        return {
            summary: nativeLabel
                ? `AIPC native app (mobile)${ver}`
                : `Phone or tablet — app or mobile browser${ver}`,
            deviceType: dt,
            likelySurface: brandModel
                ? `${brandModel} · ${browser || 'Client'}${ver}`
                : `${browser || 'Mobile client'}${ver}`,
        };
    }
    if (dt === 'desktop') {
        return {
            summary: 'Computer — usually website in a desktop browser',
            deviceType: 'desktop',
            likelySurface: browser ? `Browser: ${browser}` : 'Desktop browser',
        };
    }
    if (dt === 'tv') {
        return {
            summary: 'TV or large-screen client',
            deviceType: 'tv',
            likelySurface: browser || 'TV browser',
        };
    }
    return {
        summary: 'Unknown — user may not have logged in since fingerprinting, or telemetry missing',
        deviceType: dt,
        likelySurface: browser || '—',
    };
}

// ======================================================================================
// DASHBOARD
// ======================================================================================

/**
 * GET /admin/dashboard
 * Returns aggregate stats from MongoDB + Redis global counters.
 */
export const getDashboard = async (req, res) => {
    try {
        const activeOnly = { accountDeletedAt: null };
        const [
            totalUsers,
            premiumUsers,
            bannedUsers,
            todayUsers,
            redisStats,
        ] = await Promise.all([
            User.countDocuments(activeOnly),
            User.countDocuments({ ...activeOnly, isPremium: true }),
            User.countDocuments({ ...activeOnly, isBanned: true }),
            User.countDocuments({
                ...activeOnly,
                createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
            }),
            getGlobalStats(),
        ]);

        res.json({
            success: true,
            dashboard: {
                users: { total: totalUsers, premium: premiumUsers, banned: bannedUsers, newToday: todayUsers },
                activity: redisStats.counters,
                online:   redisStats.onlineNow,
                cachedAt: redisStats.cachedAt,
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/** Calendar window for dashboard analytics (Mongo timelines + retention proxies). */
function resolveDashboardAnalyticsWindow(req) {
    const now = new Date();
    const qPreset = String(req.query.preset || '30d').toLowerCase();
    const fromQ = req.query.from ? new Date(req.query.from) : null;
    const toQ = req.query.to ? new Date(req.query.to) : null;

    if (fromQ && toQ && !Number.isNaN(fromQ.getTime()) && !Number.isNaN(toQ.getTime())) {
        const from = fromQ;
        const to = toQ > now ? now : toQ;
        return { preset: 'custom', from: from > to ? to : from, to: to < from ? from : to };
    }

    const to = now;
    let from;
    switch (qPreset) {
        case '24h':
        case '1d':
            from = new Date(now.getTime() - 24 * 60 * 60 * 1000);
            break;
        case '30d':
        case '1m':
        case 'month':
            from = new Date(now.getTime());
            from.setUTCDate(from.getUTCDate() - 30);
            break;
        case '6m':
            from = new Date(now.getTime());
            from.setUTCMonth(from.getUTCMonth() - 6);
            break;
        case '1y':
        case '12m':
            from = new Date(now.getTime());
            from.setUTCFullYear(from.getUTCFullYear() - 1);
            break;
        case 'all':
            from = new Date(0);
            break;
        default:
            from = new Date(now.getTime());
            from.setUTCDate(from.getUTCDate() - 30);
    }

    return { preset: qPreset, from, to };
}

function bucketIdExpr(dateField, unit) {
    if (unit === 'week') {
        return {
            $concat: [
                { $dateToString: { format: '%G', date: dateField, timezone: 'UTC' } },
                '-W',
                { $dateToString: { format: '%V', date: dateField, timezone: 'UTC' } },
            ],
        };
    }
    return { $dateToString: { format: '%Y-%m-%d', date: dateField, timezone: 'UTC' } };
}

/**
 * GET /admin/dashboard/analytics
 * Time-bucketed signups, active users (telemetry), exam volume, logins, retention proxy, top event surfaces.
 */
export const getDashboardAnalytics = async (req, res) => {
    try {
        const { preset, from, to } = resolveDashboardAnalyticsWindow(req);
        const spanMs = to.getTime() - from.getTime();
        const bucketUnit = spanMs > 90 * 86400000 ? 'week' : 'day';

        const signupsMatch = {
            createdAt: { $gte: from, $lte: to },
            accountDeletedAt: null,
        };

        const nowMs = Date.now();
        const telemetryFrom = new Date(Math.max(from.getTime(), nowMs - 90 * 86400000));
        const auditFrom = new Date(Math.max(from.getTime(), nowMs - 180 * 86400000));
        const uaRange = { createdAt: { $gte: telemetryFrom, $lte: to } };

        const [
            signupsInRange,
            distinctActiveUsers,
            totalTelemetryEvents,
            signupsByBucket,
            dauByBucket,
            eventsByBucket,
            examsByBucket,
            loginsByBucket,
            topSurfaces,
            avgFocusRow,
        ] = await Promise.all([
            User.countDocuments(signupsMatch),
            UserActivity.distinct('userId', uaRange).then((a) => a.length),
            UserActivity.countDocuments(uaRange),
            User.aggregate([
                { $match: signupsMatch },
                { $group: { _id: bucketIdExpr('$createdAt', bucketUnit), count: { $sum: 1 } } },
                { $sort: { _id: 1 } },
            ]),
            UserActivity.aggregate([
                { $match: uaRange },
                { $group: { _id: { k: bucketIdExpr('$createdAt', bucketUnit), u: '$userId' } } },
                { $group: { _id: '$_id.k', count: { $sum: 1 } } },
                { $sort: { _id: 1 } },
            ]),
            UserActivity.aggregate([
                { $match: uaRange },
                { $group: { _id: bucketIdExpr('$createdAt', bucketUnit), count: { $sum: 1 } } },
                { $sort: { _id: 1 } },
            ]),
            Result.aggregate([
                { $match: { submittedAt: { $gte: from, $lte: to } } },
                { $group: { _id: bucketIdExpr('$submittedAt', bucketUnit), count: { $sum: 1 } } },
                { $sort: { _id: 1 } },
            ]),
            AuditLog.aggregate([
                {
                    $match: {
                        timestamp: { $gte: auditFrom, $lte: to },
                        action: 'LOGIN',
                        status: 'SUCCESS',
                    },
                },
                { $group: { _id: bucketIdExpr('$timestamp', bucketUnit), count: { $sum: 1 } } },
                { $sort: { _id: 1 } },
            ]),
            UserActivity.aggregate([
                { $match: uaRange },
                {
                    $group: {
                        _id: { type: '$type', action: '$action' },
                        count: { $sum: 1 },
                    },
                },
                { $sort: { count: -1 } },
                { $limit: 12 },
            ]),
            UserActivity.aggregate([
                { $match: uaRange },
                {
                    $group: {
                        _id: {
                            k: bucketIdExpr('$createdAt', 'day'),
                            u: '$userId',
                        },
                        mn: { $min: '$createdAt' },
                        mx: { $max: '$createdAt' },
                    },
                },
                {
                    $project: {
                        spanMs: {
                            $let: {
                                vars: { raw: { $subtract: ['$mx', '$mn'] } },
                                in: {
                                    $cond: [
                                        { $gt: ['$$raw', 4 * 60 * 60 * 1000] },
                                        4 * 60 * 60 * 1000,
                                        '$$raw',
                                    ],
                                },
                            },
                        },
                    },
                },
                { $match: { spanMs: { $gte: 60 * 1000 } } },
                { $group: { _id: null, avgMs: { $avg: '$spanMs' } } },
            ]),
        ]);

        let windowReturnRatePct = null;
        let stickinessPct = null;
        const telemSpanMs = to.getTime() - telemetryFrom.getTime();
        if (telemSpanMs >= 2 * 86400000) {
            const mid = new Date(telemetryFrom.getTime() + telemSpanMs / 2);
            const [firstHalf, secondHalf] = await Promise.all([
                UserActivity.distinct('userId', { createdAt: { $gte: telemetryFrom, $lt: mid } }),
                UserActivity.distinct('userId', { createdAt: { $gte: mid, $lte: to } }),
            ]);
            const secondSet = new Set(secondHalf.map((id) => String(id)));
            const returned = firstHalf.filter((id) => secondSet.has(String(id))).length;
            windowReturnRatePct = firstHalf.length
                ? Math.round((returned / firstHalf.length) * 1000) / 10
                : null;
        }

        const roll7Start = new Date(
            Math.max(telemetryFrom.getTime(), to.getTime() - 7 * 86400000),
        );
        const utcDayStart = new Date(Date.UTC(
            to.getUTCFullYear(),
            to.getUTCMonth(),
            to.getUTCDate(),
        ));
        const [wauRolling, dauLastUtcDay] = await Promise.all([
            UserActivity.distinct('userId', { createdAt: { $gte: roll7Start, $lte: to } }).then((a) => a.length),
            UserActivity.distinct('userId', { createdAt: { $gte: utcDayStart, $lte: to } }).then(
                (a) => a.length,
            ),
        ]);
        if (wauRolling > 0) {
            stickinessPct = Math.round((dauLastUtcDay / wauRolling) * 1000) / 10;
        }

        const avgFocusSessionMinutes = avgFocusRow[0]?.avgMs
            ? Math.round((avgFocusRow[0].avgMs / 60000) * 10) / 10
            : null;

        const mergeChart = () => {
            const map = new Map();
            const bump = (id, patch) => {
                if (id === null || id === undefined) return;
                const k = String(id);
                if (!map.has(k)) map.set(k, { period: k });
                Object.assign(map.get(k), patch);
            };
            for (const r of signupsByBucket) bump(r._id, { signups: r.count });
            for (const r of dauByBucket) bump(r._id, { activeUsers: r.count });
            for (const r of eventsByBucket) bump(r._id, { telemetryEvents: r.count });
            for (const r of examsByBucket) bump(r._id, { examSubmissions: r.count });
            for (const r of loginsByBucket) bump(r._id, { loginSuccesses: r.count });
            return [...map.values()].sort((a, b) => a.period.localeCompare(b.period));
        };

        res.json({
            success: true,
            window: {
                preset,
                from: from.toISOString(),
                to: to.toISOString(),
                bucket: bucketUnit,
                telemetryFrom: telemetryFrom.toISOString(),
                auditFrom: auditFrom.toISOString(),
            },
            notes: {
                userActivityRetentionDays: 90,
                auditLogRetentionDays: 180,
                redisCountersAreLifetime: true,
                telemetryClampedToRetention:
                    telemetryFrom.getTime() > from.getTime() || auditFrom.getTime() > from.getTime(),
            },
            summary: {
                signupsInRange,
                distinctActiveUsers,
                totalTelemetryEvents,
                avgEventsPerActiveUser: distinctActiveUsers
                    ? Math.round((totalTelemetryEvents / distinctActiveUsers) * 10) / 10
                    : null,
                avgFocusSessionMinutes,
                windowReturnRatePct,
                stickinessPct,
                wauRolling7d: wauRolling,
                dauLastUtcDay: dauLastUtcDay,
                totalExamSubmissions: examsByBucket.reduce((s, r) => s + r.count, 0),
            },
            chart: mergeChart(),
            topSurfaces: topSurfaces.map((r) => ({
                label: `${r._id.type} · ${r._id.action}`,
                type: r._id.type,
                action: r._id.action,
                count: r.count,
            })),
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/** Same rolling window as `dashboard.users.newToday` (registrations in the last 24 hours). */
function newUsersTodayWindowStart() {
    return new Date(Date.now() - 24 * 60 * 60 * 1000);
}

function collectFcmTokensFromLeanUser(u) {
    const out = new Set();
    const legacy = u?.fcmToken && String(u.fcmToken).trim();
    if (legacy) out.add(legacy);
    const ft = u?.fcmTokens;
    if (!ft || typeof ft !== 'object') return [...out];
    if (ft instanceof Map) {
        for (const v of ft.values()) {
            const x = v && String(v).trim();
            if (x) out.add(x);
        }
    } else {
        for (const v of Object.values(ft)) {
            const x = v && String(v).trim();
            if (x) out.add(x);
        }
    }
    return [...out];
}

function normalizeAdminBroadcastLink(link) {
    const s = String(link ?? '').trim();
    if (!s) return '/notifications';
    if (/^https?:\/\//i.test(s)) return s;
    if (s.startsWith('/')) return s;
    return `/${s.replace(/^\/+/, '')}`;
}

/**
 * GET /admin/users/new-today
 * Lists users registered in the last 24 hours (same metric as Overview "New Today") + window metadata.
 */
export const getNewUsersToday = async (req, res) => {
    try {
        const since = newUsersTodayWindowStart();
        const filterTime = { createdAt: { $gte: since } };

        const [dashboardNewTodayCount, users] = await Promise.all([
            User.countDocuments(filterTime),
            User.find({
                ...filterTime,
                accountDeletedAt: null,
            })
                .select(
                    'userId name email phone createdAt photoUrl isPremium isBanned ' +
                    'state location age gender targetExams isProfileComplete appLanguage preferredLanguage hasCompletedOnboardingDiagnostic',
                )
                .sort({ createdAt: -1 })
                .limit(500)
                .lean(),
        ]);

        res.json({
            success: true,
            window: {
                label: 'last_24_hours',
                since: since.toISOString(),
                dashboardNewTodayCount,
            },
            users,
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * POST /admin/users/new-today/push
 * Body: { title, body, link?, route?, imageUrl?, videoUrl? }
 * Sends FCM to all device tokens for non–soft-deleted users in the same 24h signup window.
 */
export const postPushToNewUsersToday = async (req, res) => {
    try {
        const title = String(req.body.title || '').trim().slice(0, 128);
        const bodyText = String(req.body.body || '').trim().slice(0, 2000);
        if (!title || !bodyText) {
            return res.status(400).json({ success: false, message: 'Title and body are required.' });
        }

        const since = newUsersTodayWindowStart();
        const users = await User.find({
            createdAt: { $gte: since },
            accountDeletedAt: null,
        })
            .select('+fcmToken +fcmTokens')
            .lean();

        const tokenSet = new Set();
        for (const u of users) {
            for (const t of collectFcmTokensFromLeanUser(u)) {
                tokenSet.add(t);
            }
        }
        const uniqueTokens = [...tokenSet];

        const link = normalizeAdminBroadcastLink(req.body.link);
        const route = String(req.body.route || '').trim().slice(0, 512) || undefined;

        let imageUrl = String(req.body.imageUrl || '').trim().slice(0, 2000);
        if (imageUrl && !/^https:\/\//i.test(imageUrl)) {
            return res.status(400).json({ success: false, message: 'imageUrl must be an https URL (for FCM rich image).' });
        }

        let videoUrl = String(req.body.videoUrl || '').trim().slice(0, 2000);
        if (videoUrl && !/^https:\/\//i.test(videoUrl)) {
            return res.status(400).json({ success: false, message: 'videoUrl must be an https URL (optional; open from app via data payload).' });
        }

        const payload = {
            title,
            body: bodyText,
            link,
            ...(route ? { route } : {}),
            ...(imageUrl ? { imageUrl } : {}),
            ...(videoUrl ? { videoUrl } : {}),
            type: 'admin_promo',
            channelId: 'aipc-promo',
            categoryId: 'aipc_promo',
        };

        const CHUNK = 500;
        let batches = 0;
        for (let i = 0; i < uniqueTokens.length; i += CHUNK) {
            await sendMulticastPush(uniqueTokens.slice(i, i + CHUNK), payload);
            batches += 1;
        }

        logAdminAction(req, 'PUSH_NEW_USERS_24H', {
            signupWindowHours: 24,
            userDocs: users.length,
            tokens: uniqueTokens.length,
            batches,
            titlePreview: title.slice(0, 48),
        });

        res.json({
            success: true,
            targetedUsers: users.length,
            targetedTokens: uniqueTokens.length,
            batches,
            message:
                uniqueTokens.length > 0
                    ? 'Push sent (FCM batches complete; check Firebase logs for failures).'
                    : 'No FCM tokens on file for these signups — users must open the app and allow notifications.',
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ======================================================================================
// USER LIST
// ======================================================================================

/**
 * GET /admin/users?page=1&limit=20&search=&plan=&banned=
 * Fast paginated list with projection (lean).
 */
export const getUsers = async (req, res) => {
    try {
        const page   = safeInt(req.query.page,  1);
        const limit  = Math.min(safeInt(req.query.limit, PAGE_LIMIT), MAX_LIMIT);
        const skip   = (page - 1) * limit;

        // Build filter (exclude soft-deleted accounts from the list)
        const filter = { accountDeletedAt: null };
        if (req.query.search) {
            const re = new RegExp(req.query.search.trim(), 'i');
            filter.$or = [{ name: re }, { email: re }, { phone: re }];
        }
        if (req.query.plan)   filter.subscriptionPlan = req.query.plan;
        if (req.query.banned === 'true')  filter.isBanned = true;
        if (req.query.banned === 'false') filter.isBanned = false;
        if (req.query.premium === 'true') filter.isPremium = true;

        const [users, total] = await Promise.all([
            User.find(filter)
                .select(
                    'userId name email phone role isPremium subscriptionPlan isBanned goldBalance silverBalance lastActive createdAt photoUrl ' +
                    'state location age gender targetExams isProfileComplete appLanguage preferredLanguage hasCompletedOnboardingDiagnostic',
                )
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            User.countDocuments(filter),
        ]);

        res.json({
            success: true,
            users,
            pagination: {
                page, limit, total,
                totalPages: Math.ceil(total / limit),
                hasNext: page * limit < total,
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ======================================================================================
// SINGLE USER DETAILS
// ======================================================================================

/**
 * GET /admin/users/:id
 * Full user profile + Redis wallet cache + activity count.
 */
export const getUserDetail = async (req, res) => {
    try {
        const filter = adminTargetUserFilter(req.params.id);
        if (!filter) return res.status(400).json({ success: false, message: 'Invalid user id.' });

        const selectBase =
            '-password -googleId -loginHistory -resetPasswordToken -resetPasswordExpire -__v';
        let user = await User.findOne(filter).select(selectBase).lean();

        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        // fcmTokens is select:false — fetch device ids in a separate projection (cannot mix + and - in one select).
        try {
            const tokDoc = await User.findOne(filter).select('+fcmTokens').lean();
            if (tokDoc?.fcmTokens != null) user.fcmTokens = tokDoc.fcmTokens;
        } catch (inner) {
            console.warn('[getUserDetail] fcmTokens lookup failed:', inner?.message);
        }

        if (user.accountDeletedAt) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        let registeredDeviceIds = [];
        try {
            const fcmTok = user.fcmTokens;
            if (fcmTok != null && typeof fcmTok === 'object') {
                registeredDeviceIds =
                    fcmTok instanceof Map
                        ? [...fcmTok.keys()]
                        : Object.keys(fcmTok);
            }
        } catch (_) {
            /* ignore corrupt token map */
        }
        delete user.fcmTokens;

        const uid = user._id.toString();

        // Fetch Redis data in parallel (never fail the whole request if Redis is down)
        let cachedWallet = null;
        let actCount = 0;
        let recentActivity = [];
        try {
            [cachedWallet, actCount, recentActivity] = await Promise.all([
                getCachedWallet(uid),
                countActivity(uid),
                getActivity(uid, 10),
            ]);
        } catch (redisErr) {
            console.warn('[getUserDetail] Redis activity/wallet:', redisErr?.message || redisErr);
        }

        // Cache user meta for future list lookups
        cacheUserMeta(user._id.toString(), user).catch(() => {});

        res.json({
            success: true,
            user: {
                ...user,
                registeredDeviceIds,
                wallet: cachedWallet || {
                    gold:     user.goldBalance   || 0,
                    silver:   user.silverBalance || 0,
                    adsToday: user.adsWatchedToday || 0,
                    fromCache: false,
                },
                activityCount:   actCount,
                recentActivity,
            },
        });
    } catch (err) {
        console.error('[getUserDetail]', err?.message || err);
        res.status(500).json({ success: false, message: err?.message || 'Server error.' });
    }
};

// ======================================================================================
// EDIT USER
// ======================================================================================

/**
 * PUT /admin/users/:id
 * Edit safe fields: name, phone, role, subscriptionPlan, isPremium, subscriptionExp.
 */
export const updateUser = async (req, res) => {
    const EDITABLE = [
        'name', 'phone', 'email', 'role', 'subscriptionPlan', 'isPremium', 'subscriptionExp',
        'isVerified', 'isProfileComplete', 'hasCompletedOnboardingDiagnostic', 'targetExams',
        'state', 'location', 'age', 'gender', 'bio', 'fcmToken',
        'appLanguage', 'preferredLanguage',
        'walletBalance', 'goldBalance', 'silverBalance',
    ];
    try {
        const updates = {};
        EDITABLE.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });

        if (!Object.keys(updates).length)
            return res.status(400).json({ success: false, message: 'No valid fields to update.' });

        const filter = adminTargetUserFilter(req.params.id);
        if (!filter) return res.status(400).json({ success: false, message: 'Invalid user id.' });

        const user = await User.findOneAndUpdate(
            filter,
            { $set: updates },
            { new: true, runValidators: true }
        ).select('-password -googleId -__v').lean();

        if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

        const mongoId = user._id.toString();
        // Log admin action
        logActivity(mongoId, ACT.PROFILE_UPDATE, {
            changedBy: req.user.id,
            fields: Object.keys(updates),
        }).catch(() => {});

        logAdminAction(req, 'USER_UPDATE', { targetUserId: mongoId, fields: Object.keys(updates) });

        // Invalidate meta cache
        cacheUserMeta(user._id.toString(), user).catch(() => {});

        res.json({ success: true, user });
    } catch (err) {
        console.error('[updateUser]', err?.message || err);
        const msg = err?.message || 'Server error.';
        const status = err?.name === 'ValidationError' ? 400 : 500;
        res.status(status).json({ success: false, message: msg });
    }
};

// ======================================================================================
// RESET USER PASSWORD (Admin)
// ======================================================================================

/**
 * POST /admin/users/:id/reset-password
 * Body: { newPassword: "..." }
 * Admin directly sets a new password for any user.
 */
export const resetUserPassword = async (req, res) => {
    try {
        const { newPassword } = req.body;

        if (!newPassword || newPassword.length < 6)
            return res.status(400).json({ success: false, message: 'Password must be at least 6 characters.' });

        const filter = adminTargetUserFilter(req.params.id);
        if (!filter) return res.status(400).json({ success: false, message: 'Invalid user id.' });

        const user = await User.findOne(filter).select('name email');
        if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

        const mongoId = user._id.toString();

        // Hash the new password directly
        const salt = await bcrypt.genSalt(12);
        const hashedPassword = await bcrypt.hash(newPassword, salt);

        await User.findOneAndUpdate(filter, {
            $set: {
                password: hashedPassword,
                resetPasswordToken: null,
                resetPasswordExpire: null,
                authSource: 'local',
            },
        });

        logActivity(mongoId, ACT.PROFILE_UPDATE, {
            action: 'ADMIN_PASSWORD_RESET',
            resetBy: req.user.id,
        }).catch(() => {});

        logAdminAction(req, 'USER_PASSWORD_RESET', { targetUserId: mongoId });

        res.json({ success: true, message: `Password reset successfully for ${user.name}.` });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ======================================================================================
// VERIFY / UNVERIFY USER (Admin)
// ======================================================================================

/**
 * POST /admin/users/:id/verify
 * Body: { verified: true | false }
 * Admin marks user as verified or unverified.
 */
export const setUserVerified = async (req, res) => {
    try {
        const verified = req.body.verified !== false; // default true

        const filter = adminTargetUserFilter(req.params.id);
        if (!filter) return res.status(400).json({ success: false, message: 'Invalid user id.' });

        const user = await User.findOneAndUpdate(
            filter,
            { $set: { isVerified: verified } },
            { new: true }
        ).select('name email isVerified').lean();

        if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

        const mongoId = user._id.toString();

        logActivity(mongoId, ACT.PROFILE_UPDATE, {
            action: verified ? 'ADMIN_VERIFIED' : 'ADMIN_UNVERIFIED',
            changedBy: req.user.id,
        }).catch(() => {});

        logAdminAction(req, verified ? 'USER_VERIFY' : 'USER_UNVERIFY', { targetUserId: mongoId });

        cacheUserMeta(user._id.toString(), user).catch(() => {});

        res.json({
            success: true,
            isVerified: user.isVerified,
            message: `${user.name} has been ${verified ? 'verified' : 'unverified'}.`,
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ======================================================================================
// BAN / UNBAN
// ======================================================================================

/**
 * POST /admin/users/:id/ban
 * Body: { reason: "..." }
 */
export const banUser = async (req, res) => {
    try {
        const filter = adminTargetUserFilter(req.params.id);
        if (!filter) return res.status(400).json({ success: false, message: 'Invalid user id.' });

        const cur = await User.findOne(filter).select('accountDeletedAt').lean();
        if (!cur) return res.status(404).json({ success: false, message: 'User not found.' });
        if (cur.accountDeletedAt) {
            return res.status(400).json({ success: false, message: 'This account was already removed.' });
        }

        const user = await User.findOneAndUpdate(
            filter,
            { $set: { isBanned: true, banReason: req.body.reason || 'Admin action' } },
            { new: true }
        ).lean();

        if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

        const mongoId = user._id.toString();

        // Sync to in-memory security store (instant effect on all active tokens)
        SecurityController.banUser(mongoId);
        invalidateAuthUserCache(mongoId);

        logActivity(mongoId, ACT.BAN, {
            reason:    req.body.reason || 'Admin action',
            bannedBy:  req.user.id,
        }).catch(() => {});

        logAdminAction(req, 'USER_BAN', { targetUserId: mongoId, reason: req.body.reason || 'Admin action' });

        cacheUserMeta(user._id.toString(), user).catch(() => {});

        // FCM push + in-app notification to the banned user
        const banReason = req.body.reason || 'Admin action';
        if (user.fcmToken) {
            notifyUserDeleted(user.fcmToken, { reason: `Account banned: ${banReason}` }).catch(() => {});
        }
        SocialNotification.create({
            recipient: user._id,
            sender:    req.user.id || user._id,
            type:      'user_deleted',
            message:   `Your account has been banned by admin. Reason: ${banReason}`,
            link:      '/auth',
        }).catch(() => {});

        res.json({ success: true, message: `User ${user.name} has been banned.` });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * POST /admin/users/:id/unban
 */
export const unbanUser = async (req, res) => {
    try {
        const filter = adminTargetUserFilter(req.params.id);
        if (!filter) return res.status(400).json({ success: false, message: 'Invalid user id.' });

        const existing = await User.findOne(filter).select('accountDeletedAt').lean();
        if (!existing) return res.status(404).json({ success: false, message: 'User not found.' });
        if (existing.accountDeletedAt) {
            return res.status(400).json({ success: false, message: 'This account was removed and cannot be unbanned.' });
        }

        const user = await User.findOneAndUpdate(
            filter,
            { $set: { isBanned: false, banReason: null } },
            { new: true }
        ).lean();

        if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

        const mongoId = user._id.toString();

        // Clears in-memory ban set, token revocation floor (e.g. after device block), and auth cache.
        SecurityController.unbanUser(mongoId);

        logActivity(mongoId, ACT.UNBAN, { unbannedBy: req.user.id }).catch(() => {});
        logAdminAction(req, 'USER_UNBAN', { targetUserId: mongoId });
        cacheUserMeta(user._id.toString(), user).catch(() => {});

        res.json({ success: true, message: `User ${user.name} has been unbanned.` });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * POST /admin/users/:id/devices/block
 * Body: { deviceId: string } — same id the app sends as x-device-id / FCM map key.
 */
export const blockUserDevice = async (req, res) => {
    try {
        const safe = sanitizeAdminDeviceId(req.body.deviceId);
        if (!safe) return res.status(400).json({ success: false, message: 'deviceId is required.' });

        const filter = adminTargetUserFilter(req.params.id);
        if (!filter) return res.status(400).json({ success: false, message: 'Invalid user id.' });

        const user = await User.findOne(filter).select('name').lean();
        if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

        const mongoId = user._id.toString();

        const updated = await User.findOneAndUpdate(
            filter,
            {
                $addToSet: { blockedDeviceIds: safe },
                $unset: { [`fcmTokens.${safe}`]: '' },
                $inc: { tokenVersion: 1 },
            },
            { new: true }
        ).select('tokenVersion').lean();

        const newVersion = Number(updated?.tokenVersion) || 1;
        SecurityController.revokeUserTokens(mongoId, newVersion);

        logActivity(mongoId, ACT.PROFILE_UPDATE, {
            action: 'ADMIN_DEVICE_BLOCKED',
            deviceId: safe,
            by: req.user.id,
        }).catch(() => {});

        logAdminAction(req, 'USER_DEVICE_BLOCK', { targetUserId: mongoId, deviceId: safe });

        const fresh = await User.findById(mongoId).select('blockedDeviceIds').lean();
        res.json({
            success: true,
            message: `Device blocked for ${user.name}.`,
            blockedDeviceIds: fresh?.blockedDeviceIds || [],
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * POST /admin/users/:id/devices/unblock
 * Body: { deviceId: string }
 */
export const unblockUserDevice = async (req, res) => {
    try {
        const safe = sanitizeAdminDeviceId(req.body.deviceId);
        if (!safe) return res.status(400).json({ success: false, message: 'deviceId is required.' });

        const filter = adminTargetUserFilter(req.params.id);
        if (!filter) return res.status(400).json({ success: false, message: 'Invalid user id.' });

        const user = await User.findOne(filter).select('name').lean();
        if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

        const mongoId = user._id.toString();

        await User.findOneAndUpdate(filter, { $pull: { blockedDeviceIds: safe } });

        SecurityController.clearTokenRevocation(mongoId);

        logActivity(mongoId, ACT.PROFILE_UPDATE, {
            action: 'ADMIN_DEVICE_UNBLOCKED',
            deviceId: safe,
            by: req.user.id,
        }).catch(() => {});

        logAdminAction(req, 'USER_DEVICE_UNBLOCK', { targetUserId: mongoId, deviceId: safe });

        const fresh = await User.findById(mongoId).select('blockedDeviceIds').lean();
        res.json({
            success: true,
            message: `Device unblocked for ${user.name}.`,
            blockedDeviceIds: fresh?.blockedDeviceIds || [],
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * DELETE /admin/users/:id
 * Permanent delete: removes User document and related data (results, posts, wallet, etc.).
 */
export const deleteUserAdmin = async (req, res) => {
    try {
        const actorId = (req.user._id || req.user.id).toString();

        const filter = adminTargetUserFilter(req.params.id);
        if (!filter) return res.status(400).json({ success: false, message: 'Invalid user id.' });

        const target = await User.findOne(filter).select('role name email userId accountDeletedAt').lean();
        if (!target) return res.status(404).json({ success: false, message: 'User not found.' });

        const targetMongoId = target._id.toString();
        if (actorId === targetMongoId) {
            return res.status(400).json({ success: false, message: 'Cannot delete your own account from here.' });
        }

        if (isStaffAdmin(target)) {
            return res.status(403).json({ success: false, message: 'Staff admin accounts cannot be deleted this way.' });
        }

        const purge = await purgeUserData(target);

        if (!purge.userDeleted) {
            return res.status(500).json({
                success: false,
                message: 'User data was partially removed but the account record could not be deleted. Try again.',
            });
        }

        logActivity(targetMongoId, ACT.PROFILE_UPDATE, {
            action: 'ADMIN_USER_DELETE_PERMANENT',
            by: req.user.id,
        }).catch(() => {});

        logAdminAction(req, 'USER_DELETE', {
            targetUserId: targetMongoId,
            permanent: true,
            name: target.name,
        });

        res.json({
            success: true,
            message: `User "${target.name}" and all associated data were permanently deleted.`,
            purgeSummary: purge.steps.filter((s) => s.ok).length,
        });
    } catch (err) {
        console.error('[deleteUserAdmin]', err?.message || err);
        res.status(500).json({ success: false, message: err.message });
    }
};

// ======================================================================================
// WALLET MANAGEMENT
// ======================================================================================

/** Parse wallet Δ from admin JSON; null/undefined/'' → 0. NaN / non-numeric → null. */
function parseWalletDelta(raw) {
    if (raw == null || raw === '') return 0;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
}

/**
 * PUT /admin/users/:id/wallet
 * Body: { gold?: number, silver?: number, note?: string }
 * Positive = add, Negative = deduct
 */
export const editWallet = async (req, res) => {
    try {
        const noteRaw = req.body?.note;
        const note =
            noteRaw != null && String(noteRaw).trim() !== '' ? String(noteRaw).trim() : 'Admin adjustment';
        const gold = parseWalletDelta(req.body?.gold);
        const silver = parseWalletDelta(req.body?.silver);
        if (gold === null || silver === null) {
            return res.status(400).json({ success: false, message: 'Invalid gold or silver amount.' });
        }

        if (gold === 0 && silver === 0)
            return res.status(400).json({ success: false, message: 'Specify gold or silver amount.' });

        const inc = {};
        if (gold !== 0) inc.goldBalance = gold;
        if (silver !== 0) inc.silverBalance = silver;

        const filter = adminTargetUserFilter(req.params.id);
        if (!filter) return res.status(400).json({ success: false, message: 'Invalid user id.' });

        const user = await User.findOneAndUpdate(
            filter,
            { $inc: inc },
            { new: true }
        ).select('name goldBalance silverBalance adsWatchedToday lastDailyCheckin').lean();

        if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

        const mongoId = user._id.toString();

        // Ensure balances don't go below 0
        const safeUpdates = {};
        if (user.goldBalance   < 0) safeUpdates.goldBalance   = 0;
        if (user.silverBalance < 0) safeUpdates.silverBalance = 0;
        if (Object.keys(safeUpdates).length) {
            await User.findByIdAndUpdate(mongoId, { $set: safeUpdates });
            Object.assign(user, safeUpdates);
        }

        // Update Redis wallet cache
        await cacheWallet(mongoId, user);

        // Log admin action
        logActivity(mongoId, ACT.WALLET_EDIT, {
            gold, silver, note, changedBy: req.user.id,
        }).catch(() => {});

        logAdminAction(req, 'USER_WALLET_EDIT', { targetUserId: mongoId, gold, silver, note });

        res.json({
            success: true,
            message: `Wallet updated for ${user.name}.`,
            wallet: {
                gold:   user.goldBalance,
                silver: user.silverBalance,
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ======================================================================================
// ACTIVITY LOG
// ======================================================================================

/**
 * GET /admin/users/:id/activity?limit=50&offset=0
 */
export const getUserActivity = async (req, res) => {
    try {
        const filter = adminTargetUserFilter(req.params.id);
        if (!filter) return res.status(400).json({ success: false, message: 'Invalid user id.' });
        const row = await User.findOne(filter).select('_id').lean();
        if (!row) return res.status(404).json({ success: false, message: 'User not found.' });
        const mongoId = row._id.toString();

        const limit  = Math.min(safeInt(req.query.limit,  50), 200);
        const offset = safeInt(req.query.offset, 0) - 1 < 0 ? 0 : safeInt(req.query.offset, 0);

        const [activities, total] = await Promise.all([
            getActivity(mongoId, limit, offset),
            countActivity(mongoId),
        ]);

        res.json({ success: true, activities, total, limit, offset });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * DELETE /admin/users/:id/activity
 */
export const deleteUserActivity = async (req, res) => {
    try {
        const filter = adminTargetUserFilter(req.params.id);
        if (!filter) return res.status(400).json({ success: false, message: 'Invalid user id.' });
        const row = await User.findOne(filter).select('_id').lean();
        if (!row) return res.status(404).json({ success: false, message: 'User not found.' });
        const mongoId = row._id.toString();

        await clearActivity(mongoId);
        logAdminAction(req, 'USER_ACTIVITY_CLEAR', { targetUserId: mongoId });
        res.json({ success: true, message: 'Activity log cleared.' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * GET /admin/users/:id/results?limit=40
 * Exam / practice submissions for this user (studentId matches User._id string).
 */
export const getUserResults = async (req, res) => {
    try {
        const filter = adminTargetUserFilter(req.params.id);
        if (!filter) return res.status(400).json({ success: false, message: 'Invalid user id.' });
        const row = await User.findOne(filter).select('_id').lean();
        if (!row) return res.status(404).json({ success: false, message: 'User not found.' });
        const mongoId = row._id.toString();

        const limit = Math.min(safeInt(req.query.limit, 40), 100);
        const results = await Result.find({
            $or: [{ studentId: mongoId }, { studentId: row._id }],
        })
            .select(
                'examTitle score.percentage score.total stats submittedAt bankId examId fullReportUrl integrity.status integrity.signals meta.totalQuestions timeTakenSeconds isHeavyDataOnCloud',
            )
            .sort({ submittedAt: -1 })
            .limit(limit)
            .lean();

        res.json({ success: true, results, count: results.length });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * GET /admin/users/:id/audit?page=1&limit=50
 * MongoDB audit trail (exams, proctoring, navigation, payments, etc.).
 */
export const getUserAudit = async (req, res) => {
    try {
        const filter = adminTargetUserFilter(req.params.id);
        if (!filter) return res.status(400).json({ success: false, message: 'Invalid user id.' });
        const row = await User.findOne(filter).select('_id').lean();
        if (!row) return res.status(404).json({ success: false, message: 'User not found.' });
        const oid = row._id;

        const page = safeInt(req.query.page, 1);
        const limit = Math.min(safeInt(req.query.limit, 50), 200);
        const skip = (page - 1) * limit;

        const activityFilter = { userId: oid };

        const full = req.query.full === '1' || req.query.full === 'true';
        const q = UserActivity.find(activityFilter).sort({ createdAt: -1 }).skip(skip).limit(limit);
        if (!full) {
            q.select(
                'type action severity riskScore security.ip security.sessionId device.type geo.country meta createdAt',
            );
        }

        const [activities, total] = await Promise.all([
            q.lean(),
            UserActivity.countDocuments(activityFilter),
        ]);

        res.json({
            success: true,
            activities,
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit),
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * GET /admin/users/:id/student-audit
 * Device fingerprint, login history, Redis + Mongo aggregates, recent full Mongo events.
 */
export const getStudentAudit = async (req, res) => {
    try {
        const filter = adminTargetUserFilter(req.params.id);
        if (!filter) return res.status(400).json({ success: false, message: 'Invalid user id.' });

        const user = await User.findOne(filter)
            .select(
                '+loginHistory -password -googleId -resetPasswordToken -resetPasswordExpire -__v',
            )
            .lean();

        if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

        if (user.accountDeletedAt) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        const oid = user._id;
        const mongoId = oid.toString();
        const thirtyAgo = new Date(Date.now() - 30 * 86400000);
        const sevenAgo = new Date(Date.now() - 7 * 86400000);

        const [
            mongoTotal,
            byTypeRows,
            days30Row,
            days7Row,
            firstLastRow,
            lastGeoDoc,
            recentFull,
            redisTotal,
            redisSample,
        ] = await Promise.all([
            UserActivity.countDocuments({ userId: oid }),
            UserActivity.aggregate([
                { $match: { userId: oid } },
                { $group: { _id: '$type', count: { $sum: 1 } } },
            ]),
            UserActivity.aggregate([
                { $match: { userId: oid, createdAt: { $gte: thirtyAgo } } },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
                    },
                },
                { $count: 'days' },
            ]),
            UserActivity.aggregate([
                { $match: { userId: oid, createdAt: { $gte: sevenAgo } } },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
                    },
                },
                { $count: 'days' },
            ]),
            UserActivity.aggregate([
                { $match: { userId: oid } },
                {
                    $group: {
                        _id: null,
                        firstEventAt: { $min: '$createdAt' },
                        lastEventAt: { $max: '$createdAt' },
                    },
                },
            ]),
            UserActivity.findOne({ userId: oid })
                .sort({ createdAt: -1 })
                .select('geo security.ip device type action createdAt')
                .lean(),
            UserActivity.find({ userId: oid })
                .sort({ createdAt: -1 })
                .limit(80)
                .lean(),
            countActivity(mongoId),
            getActivity(mongoId, 8, 0),
        ]);

        const byType = {};
        for (const row of byTypeRows) {
            if (row._id) byType[row._id] = row.count;
        }

        const activeDaysLast30 = days30Row[0]?.days ?? 0;
        const activeDaysLast7 = days7Row[0]?.days ?? 0;
        const firstEventAt = firstLastRow[0]?.firstEventAt || null;
        const lastEventAt = firstLastRow[0]?.lastEventAt || null;
        const mongoAvgPerDay =
            mongoTotal > 0 && firstEventAt
                ? mongoTotal /
                  Math.max(1, Math.ceil((Date.now() - new Date(firstEventAt).getTime()) / 86400000))
                : 0;

        res.json({
            success: true,
            user: {
                name: user.name,
                email: user.email,
                phone: user.phone,
                userId: user.userId,
                role: user.role,
                photoUrl: user.photoUrl,
                createdAt: user.createdAt,
                lastActive: user.lastActive,
                lastLogin: user.lastLogin,
                state: user.state,
                location: user.location,
                age: user.age ?? null,
                gender: user.gender || user.profile?.gender || '',
                targetExams: user.targetExams || [],
                isProfileComplete: user.isProfileComplete === true,
                appLanguage: user.appLanguage || 'en',
                preferredLanguage: user.preferredLanguage || '',
                hasCompletedOnboardingDiagnostic: user.hasCompletedOnboardingDiagnostic === true,
                onboardingDiagnosticBankId: user.onboardingDiagnosticBankId
                    ? String(user.onboardingDiagnosticBankId)
                    : null,
                onboardingDiagnosticResultId: user.onboardingDiagnosticResultId
                    ? String(user.onboardingDiagnosticResultId)
                    : null,
                deviceInfo: user.deviceInfo || null,
                bio: user.bio,
                deviceFingerprint: user.deviceFingerprint || null,
                profile: user.profile || null,
                isPremium: user.isPremium,
                isBanned: user.isBanned,
                authSource: user.authSource || null,
                authProvider: user.authProvider || null,
                clientChannel: inferClientChannel(user.deviceFingerprint),
                userPsychology: user.userPsychology || null,
                assistantName: user.assistantName || '',
                customAiName: user.customAiName || '',
                preferredTitle: user.preferredTitle || '',
            },
            loginHistory: [...(user.loginHistory || [])].reverse(),
            mongoAnalytics: {
                totalEvents: mongoTotal,
                byType,
                activeDaysLast30,
                activeDaysLast7,
                firstEventAt,
                lastEventAt,
                avgEventsPerDayRounded: Math.round(mongoAvgPerDay * 100) / 100,
                lastEventSnapshot: lastGeoDoc,
            },
            redisActivity: {
                totalEvents: redisTotal,
                recent: redisSample,
            },
            recentMongoEvents: recentFull,
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * GET /admin/users/:id/psych-profile
 * Behavioral profile (feed algorithm) + gzip-decompressed category/hourly/event aggregates.
 */
export const getUserPsychProfile = async (req, res) => {
    try {
        const filter = adminTargetUserFilter(req.params.id);
        if (!filter) return res.status(400).json({ success: false, message: 'Invalid user id.' });

        const u = await User.findOne(filter).select('accountDeletedAt').lean();
        if (!u) return res.status(404).json({ success: false, message: 'User not found.' });
        if (u.accountDeletedAt) return res.status(404).json({ success: false, message: 'User not found.' });

        const result = await getAdminPsychProfile(u._id.toString());

        res.json({
            success: true,
            ...result,
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ======================================================================================
// ONLINE USERS
// ======================================================================================

/**
 * GET /admin/online?minutes=5
 */
export const getOnline = async (req, res) => {
    try {
        const minutes = Math.min(safeInt(req.query.minutes, 5), 60);
        const result  = await getOnlineUsers(minutes);

        // Enrich each online user with cached meta (name, premium flag)
        const metaResults = await Promise.allSettled(
            (result.userIds || []).map((id) => getCachedMeta(id))
        );

        let premiumCount = 0;
        const usersBase = (result.userIds || []).map((userId, i) => {
            const meta = metaResults[i].status === 'fulfilled' ? metaResults[i].value : null;
            const isPremium = meta?.premium === 'true';
            if (isPremium) premiumCount++;
            return {
                userId,
                _id: meta?._id || null,
                name: meta?.name || null,
                email: meta?.email || null,
                isPremium,
            };
        });

        // Pull deviceFingerprint for each online user (city, network, GPS, model, brand)
        // so the admin "Live Users Right Now" card can display real device + location data.
        const mongoIds = usersBase
            .map(u => u._id)
            .filter(id => id && mongoose.isValidObjectId(id));

        let fpMap = {};
        if (mongoIds.length > 0) {
            const docs = await User.find({ _id: { $in: mongoIds }, accountDeletedAt: null })
                .select('_id deviceFingerprint')
                .lean();
            for (const doc of docs) {
                fpMap[doc._id.toString()] = doc.deviceFingerprint || {};
            }
        }

        const users = usersBase.map(u => ({
            ...u,
            deviceFingerprint: u._id ? (fpMap[u._id.toString()] || null) : null,
        }));

        res.json({ success: true, count: result.count, premiumCount, users, window_minutes: minutes });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/** FNV-1a-ish hash for stable micro-jitter when many users share one city/IP bin */
function geoMapHash(str) {
    let h = 2166136261;
    const s = String(str);
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

function jitterCoords(seed, lat, lng) {
    const h = geoMapHash(seed);
    const spread = 0.06;
    const dLat = (((h & 1023) / 1023) - 0.5) * spread;
    const dLng = ((((h >>> 10) & 1023) / 1023) - 0.5) * spread;
    return [lat + dLat, lng + dLng];
}

/**
 * GET /admin/users/geo-map?limit=5000
 * Last-known user locations for the admin world map (GPS → IP geoip-lite → country centroid).
 */
export const getUsersGeoMap = async (req, res) => {
    try {
        const limit = Math.min(Math.max(safeInt(req.query.limit, 3000), 1), 8000);
        const users = await User.find({ accountDeletedAt: null })
            .select(
                'userId name lastActive deviceFingerprint.gpsLat deviceFingerprint.gpsLng deviceFingerprint.lastIp deviceFingerprint.city deviceFingerprint.country deviceFingerprint.deviceType deviceFingerprint.os deviceFingerprint.browser',
            )
            .sort({ lastActive: -1 })
            .limit(limit)
            .lean();

        const markers = [];
        let skippedNoLocation = 0;

        for (const u of users) {
            const fp = u.deviceFingerprint || {};
            let lat = typeof fp.gpsLat === 'number' && Number.isFinite(fp.gpsLat) ? fp.gpsLat : null;
            let lng = typeof fp.gpsLng === 'number' && Number.isFinite(fp.gpsLng) ? fp.gpsLng : null;
            let source = 'gps';

            if (lat == null || lng == null) {
                const rawIp = (fp.lastIp || '').trim();
                const cleanIp = rawIp.replace(/^::ffff:/, '');
                if (cleanIp && cleanIp !== '127.0.0.1' && cleanIp !== '::1') {
                    try {
                        const g = _getGeoipAdmin().lookup(cleanIp);
                        if (g?.ll && g.ll.length >= 2) {
                            lat = g.ll[0];
                            lng = g.ll[1];
                            source = 'ip';
                        }
                    } catch { /* ignore */ }
                }
            }

            if ((lat == null || lng == null) && fp.country) {
                const cc = String(fp.country).toUpperCase();
                const centre = COUNTRY_APPROX_CENTER[cc];
                if (centre) {
                    lat = centre[0];
                    lng = centre[1];
                    source = 'country';
                }
            }

            if (lat == null || lng == null) {
                skippedNoLocation += 1;
                continue;
            }

            const [jLat, jLng] = jitterCoords(u._id.toString(), lat, lng);

            markers.push({
                id: u._id.toString(),
                publicUserId: u.userId,
                name: u.name || '',
                lat: jLat,
                lng: jLng,
                source,
                city: fp.city || '',
                country: fp.country || '',
                lastActive: u.lastActive || null,
                deviceType: fp.deviceType || 'unknown',
                os: fp.os || '',
                browser: fp.browser || '',
                lastIp: fp.lastIp || '',
            });
        }

        res.json({
            success: true,
            markers,
            scanned: users.length,
            skippedNoLocation,
            note: 'Locations are approximate (IP / country centre / optional GPS). Not real-time presence.',
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ======================================================================================
// QUESTION BANKS (ADMIN VIEW)
// ======================================================================================

/**
 * GET /admin/question-banks?page=1&limit=20&search=&category=&userId=
 * Optional userId param: filter banks by a specific user (for admin user-detail view)
 */
export const getQuestionBanks = async (req, res) => {
    try {
        const page  = safeInt(req.query.page,  1);
        const limit = Math.min(safeInt(req.query.limit, 20), 100);
        const skip  = (page - 1) * limit;

        const filter = { isActive: true };
        if (req.query.search) {
            const re = new RegExp(req.query.search.trim(), 'i');
            filter.$or = [{ title: re }, { subject: re }, { category: re }];
        }
        if (req.query.category) filter.category = req.query.category;
        if (req.query.published === 'true')  filter.isPublished = true;
        if (req.query.published === 'false') filter.isPublished = false;
        // 🔍 Filter by specific user — used in admin user-detail panel
        if (req.query.userId) filter.createdBy = req.query.userId;

        const [banks, total] = await Promise.all([
            QuestionBank.find(filter)
                .select('title subject category config totalMarks isPremium isPublished createdBy createdAt thumbnailUrl')
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .populate('createdBy', 'name email')
                .lean(),
            QuestionBank.countDocuments(filter),
        ]);

        res.json({
            success: true,
            banks,
            pagination: {
                page, limit, total,
                totalPages: Math.ceil(total / limit),
                hasNext: page * limit < total,
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * DELETE /admin/question-banks/:id
 */
export const deleteQuestionBank = async (req, res) => {
    try {
        const bank = await QuestionBank.findByIdAndUpdate(
            req.params.id,
            { $set: { isActive: false } },
            { new: true }
        );
        if (!bank) return res.status(404).json({ success: false, message: 'Bank not found.' });
        logAdminAction(req, 'QUESTION_BANK_DELETE', { bankId: req.params.id, title: bank.title });
        res.json({ success: true, message: `Question bank "${bank.title}" deleted.` });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * PATCH /admin/question-banks/:id/toggle-publish
 */
export const togglePublishBank = async (req, res) => {
    try {
        const bank = await QuestionBank.findById(req.params.id);
        if (!bank) return res.status(404).json({ success: false, message: 'Bank not found.' });
        bank.isPublished = !bank.isPublished;
        await bank.save();
        logAdminAction(req, 'QUESTION_BANK_PUBLISH_TOGGLE', { bankId: req.params.id, isPublished: bank.isPublished });
        res.json({ success: true, isPublished: bank.isPublished, message: `Bank ${bank.isPublished ? 'published' : 'unpublished'}.` });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * GET /admin/question-banks/:id/questions?page=1&limit=25&search=
 * Full question payloads for the admin “web style” table + view modal (Mongo + R2).
 */
export const getQuestionBankQuestions = async (req, res) => {
    try {
        const bankId = req.params.id;
        if (!mongoose.isValidObjectId(bankId)) {
            return res.status(400).json({ success: false, message: 'Invalid bank id.' });
        }

        const page = safeInt(req.query.page, 1);
        const limit = Math.min(safeInt(req.query.limit, 25), 100);
        const search = (req.query.search || '').trim().toLowerCase();

        const bank = await QuestionBank.findOne({ _id: bankId, isActive: true })
            .select('+questions +sections +fileUrl title subject category config totalMarks createdBy')
            .populate('createdBy', 'name email')
            .lean();

        if (!bank) {
            return res.status(404).json({ success: false, message: 'Bank not found.' });
        }

        let rootQs = bank.questions || [];
        let sections = bank.sections || [];

        if (bank.fileUrl) {
            if (isCloudEnabledAdmin && r2Admin) {
                try {
                    const r2Data = await adminFetchQuestionsFromR2(bank.fileUrl);
                    rootQs = r2Data.questions || [];
                    sections = r2Data.sections || [];
                } catch (e) {
                    return res.status(502).json({ success: false, message: 'Failed to load questions from cloud storage.' });
                }
            } else if (!rootQs.length && !sections.length) {
                return res.status(503).json({
                    success: false,
                    message: 'This bank is stored in cloud (R2); R2 is not configured on this server.',
                });
            }
        }

        const rows = [];
        rootQs.forEach((q) => rows.push({ ...q, sectionName: null }));
        (sections || []).forEach((sec) => {
            (sec.questions || []).forEach((q) =>
                rows.push({ ...q, sectionName: sec.name || 'Section' })
            );
        });

        const filtered = search
            ? rows.filter((q) => {
                  const t = (q.text || q.question || '').toLowerCase();
                  return t.includes(search);
              })
            : rows;

        const total = filtered.length;
        const skip = (page - 1) * limit;
        const slice = filtered.slice(skip, skip + limit);

        const questions = slice.map((q) => ({
            _id: q._id,
            text: q.text || q.question || '',
            type: q.type || 'MCQ',
            marks: q.marks ?? 4,
            difficulty: q.difficulty || '—',
            topic: q.topic || '—',
            sectionName: q.sectionName,
            options: (q.options || []).map((o) => ({
                id: o.id,
                text: o.text,
                isCorrect: !!o.isCorrect,
                image: o.image || '',
            })),
            solution: q.solution?.text ? { text: q.solution.text } : null,
            image: q.image || '',
        }));

        res.json({
            success: true,
            bank: {
                title: bank.title,
                subject: bank.subject,
                category: bank.category,
                totalQuestions: total,
                totalMarks: bank.totalMarks,
                createdBy: bank.createdBy,
            },
            questions,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit) || 1,
                hasNext: page * limit < total,
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ======================================================================================
// RESULT STATISTICS (ADMIN)
// ======================================================================================

/**
 * GET /admin/results/stats
 * Returns aggregate result statistics.
 */
export const getResultStats = async (req, res) => {
    try {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

        const [
            totalResults,
            todayResults,
            weekResults,
            topBanks,
            scoreDistribution,
        ] = await Promise.all([
            Result.countDocuments(),
            Result.countDocuments({ submittedAt: { $gte: today } }),
            Result.countDocuments({ submittedAt: { $gte: weekAgo } }),
            Result.aggregate([
                { $group: { _id: '$bankId', count: { $sum: 1 }, avgScore: { $avg: '$score.percentage' } } },
                { $sort: { count: -1 } },
                { $limit: 10 },
                { $lookup: { from: 'questionbanks', localField: '_id', foreignField: '_id', as: 'bank' } },
                { $unwind: { path: '$bank', preserveNullAndEmptyArrays: true } },
                { $project: { title: { $ifNull: ['$bank.title', 'Unknown'] }, count: 1, avgScore: { $round: ['$avgScore', 1] } } },
            ]),
            Result.aggregate([
                {
                    $bucket: {
                        groupBy: '$score.percentage',
                        boundaries: [0, 20, 40, 60, 80, 101],
                        default: 'Other',
                        output: { count: { $sum: 1 } },
                    },
                },
            ]),
        ]);

        res.json({
            success: true,
            stats: {
                totalResults,
                todayResults,
                weekResults,
                topBanks,
                scoreDistribution,
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * GET /admin/results?page=1&limit=20
 * Paginated list of all results.
 */
export const getResults = async (req, res) => {
    try {
        const page  = safeInt(req.query.page,  1);
        const limit = Math.min(safeInt(req.query.limit, 20), 100);
        const skip  = (page - 1) * limit;

        const [results, total] = await Promise.all([
            Result.find()
                .select(
                    'studentId examTitle score.percentage score.total stats submittedAt bankId isHeavyDataOnCloud fullReportUrl',
                )
                .sort({ submittedAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            Result.countDocuments(),
        ]);

        res.json({
            success: true,
            results,
            pagination: {
                page, limit, total,
                totalPages: Math.ceil(total / limit),
                hasNext: page * limit < total,
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ======================================================================================
// GLOBAL ACTIVITY FEED (ADMIN)
// ======================================================================================

/**
 * GET /admin/activity?severity=&type=&page=1&limit=50
 * Global activity feed from MongoDB (all users).
 */
export const getGlobalActivity = async (req, res) => {
    try {
        const page  = safeInt(req.query.page,  1);
        const limit = Math.min(safeInt(req.query.limit, 50), 200);
        const skip  = (page - 1) * limit;

        const filter = {};
        if (req.query.severity) filter.severity = req.query.severity;
        if (req.query.type)     filter.type     = req.query.type;

        const [activities, total] = await Promise.all([
            UserActivity.find(filter)
                .select('userId type action severity riskScore security.ip device.type geo.country meta.description createdAt')
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .populate('userId', 'name email photoUrl')
                .lean(),
            UserActivity.countDocuments(filter),
        ]);

        res.json({
            success: true,
            activities,
            pagination: {
                page, limit, total,
                totalPages: Math.ceil(total / limit),
                hasNext: page * limit < total,
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ======================================================================================
// SECURITY ALERTS (ADMIN)
// ======================================================================================

/**
 * GET /admin/alerts?resolved=false&page=1&limit=30
 * Returns HIGH and CRITICAL severity events — potential illegal activity.
 */
export const getSecurityAlerts = async (req, res) => {
    try {
        const page  = safeInt(req.query.page,  1);
        const limit = Math.min(safeInt(req.query.limit, 30), 100);
        const skip  = (page - 1) * limit;

        const filter = {
            severity: { $in: ['HIGH', 'CRITICAL'] },
        };
        if (req.query.type) filter.type = req.query.type;

        const [alerts, total, criticalCount, highCount] = await Promise.all([
            UserActivity.find(filter)
                .select('userId type action severity riskScore security geo device meta createdAt')
                .sort({ riskScore: -1, createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .populate('userId', 'name email photoUrl isBanned')
                .lean(),
            UserActivity.countDocuments(filter),
            UserActivity.countDocuments({ severity: 'CRITICAL' }),
            UserActivity.countDocuments({ severity: 'HIGH' }),
        ]);

        res.json({
            success: true,
            alerts,
            summary: { total, criticalCount, highCount },
            pagination: {
                page, limit, total,
                totalPages: Math.ceil(total / limit),
                hasNext: page * limit < total,
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ======================================================================================
// SERVER HEALTH
// ======================================================================================

function getCpuUsagePercent() {
    const cpus = os.cpus();
    let totalIdle = 0, totalTick = 0;
    for (const cpu of cpus) {
        for (const type in cpu.times) totalTick += cpu.times[type];
        totalIdle += cpu.times.idle;
    }
    const usedPercent = 100 - (100 * totalIdle) / totalTick;
    return Math.round(usedPercent * 10) / 10;
}

/**
 * GET /admin/server-health
 * Live server metrics: CPU, RAM, MongoDB, Redis, event loop, uptime.
 */
export const getServerHealth = async (req, res) => {
    try {
        const mem       = process.memoryUsage();
        const heapStats = v8.getHeapStatistics();
        const totalRam  = os.totalmem();
        const freeRam   = os.freemem();
        const usedRam   = totalRam - freeRam;
        const loadAvg   = os.loadavg();

        const mongoState = ['disconnected', 'connected', 'connecting', 'disconnecting'][mongoose.connection.readyState] || 'unknown';

        let cacheStats = { redis: { status: 'unknown' }, telemetry: {} };
        try { cacheStats = HybridCache.stats ? HybridCache.stats() : cacheStats; } catch (_) {}

        let dbHealth = { mongo: mongoState, version: 'unknown', oracleMode: 'unknown' };
        try {
            dbHealth = await Promise.race([
                SystemDiagnostics.getHealth(),
                new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 1500)),
            ]);
        } catch (_) {}

        const uptime = global.SERVER_HEALTH?.uptimeStart
            ? Math.floor((Date.now() - global.SERVER_HEALTH.uptimeStart) / 1000)
            : Math.floor(process.uptime());

        const tel = cacheStats.telemetry || {};
        const cacheHits   = (tel.hits_l1 || 0) + (tel.hits_l2 || 0);
        const cacheMisses = tel.misses || 0;
        const cacheTotal  = cacheHits + cacheMisses;
        const hitRate     = cacheTotal > 0 ? Math.round((cacheHits / cacheTotal) * 100) : 0;

        res.json({
            success: true,
            ts: Date.now(),
            server: {
                status:         global.SERVER_HEALTH?.status || 'ONLINE',
                uptime,
                uptimeFmt:      formatUptime(uptime),
                activeRequests: global.SERVER_HEALTH?.activeRequests || 0,
                totalRequests:  global.SERVER_HEALTH?.totalRequests  || 0,
                errorRate:      global.SERVER_HEALTH?.errorRate       || 0,
                eventLoopLag:   global.SERVER_HEALTH?.cachedLag       || 0,
                nodeVersion:    process.version,
                platform:       os.platform(),
                arch:           os.arch(),
                hostname:       os.hostname(),
            },
            cpu: {
                usagePercent: getCpuUsagePercent(),
                cores:        os.cpus().length,
                model:        os.cpus()[0]?.model || 'Unknown',
                loadAvg1m:    Math.round(loadAvg[0] * 100) / 100,
                loadAvg5m:    Math.round(loadAvg[1] * 100) / 100,
                loadAvg15m:   Math.round(loadAvg[2] * 100) / 100,
            },
            memory: {
                heapUsedMB:   Math.round(mem.heapUsed / 1024 / 1024),
                heapTotalMB:  Math.round(mem.heapTotal / 1024 / 1024),
                rssMB:        Math.round(mem.rss / 1024 / 1024),
                externalMB:   Math.round(mem.external / 1024 / 1024),
                heapLimitMB:  Math.round(heapStats.heap_size_limit / 1024 / 1024),
                osUsedMB:     Math.round(usedRam / 1024 / 1024),
                osTotalMB:    Math.round(totalRam / 1024 / 1024),
                osFreeMB:     Math.round(freeRam / 1024 / 1024),
                osUsedPercent:Math.round((usedRam / totalRam) * 100),
            },
            mongodb: {
                status:       mongoState,
                healthy:      mongoState === 'connected',
                host:         mongoose.connection.host || 'unknown',
                dbName:       mongoose.connection.name || 'unknown',
                collections:  mongoose.connection.db ? Object.keys(mongoose.connection.collections).length : 0,
                poolSize:     mongoose.connection.client?.options?.maxPoolSize || 'N/A',
                engine:       dbHealth.version || 'unknown',
            },
            redis: {
                status:         cacheStats.redis?.status || 'unknown',
                healthy:        cacheStats.redis?.status === 'ready',
                circuitBreaker: cacheStats.redis?.circuitBreaker || 'unknown',
                failureCount:   cacheStats.redis?.failureCount || 0,
                l1Size:         cacheStats.l1?.size || 0,
                l1MaxSize:      cacheStats.l1?.maxSize || 0,
                hitRate,
                hitsL1:         tel.hits_l1   || 0,
                hitsL2:         tel.hits_l2   || 0,
                misses:         cacheMisses,
                sets:           tel.sets       || 0,
                evictions:      tel.evictions  || 0,
                redisErrors:    tel.redis_errors || 0,
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * GET /admin/api-speed-bench?mode=low|high
 * Quick in-process API latency sample (health?quick=1 loopback).
 */
export const getAdminApiSpeedBench = async (req, res) => {
    try {
        const mode = String(req.query.mode || 'low').trim().toLowerCase() === 'high' ? 'high' : 'low';
        const samples = mode === 'high' ? 50 : 5;
        const port = Number(process.env.PORT) || 5000;
        const url = `http://127.0.0.1:${port}/health?quick=1`;
        const latencies = [];

        for (let i = 0; i < samples; i += 1) {
            const t0 = performance.now();
            try {
                const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
                await r.text();
                if (!r.ok) {
                    latencies.push(-1);
                } else {
                    latencies.push(performance.now() - t0);
                }
            } catch (_) {
                latencies.push(-1);
            }
        }

        const valid = latencies.filter((ms) => ms >= 0);
        const sum = valid.reduce((acc, ms) => acc + ms, 0);
        const avgMs = valid.length ? Math.round((sum / valid.length) * 100) / 100 : null;
        const minMs = valid.length ? Math.round(Math.min(...valid) * 100) / 100 : null;
        const maxMs = valid.length ? Math.round(Math.max(...valid) * 100) / 100 : null;
        const p95Ms = valid.length
            ? Math.round(valid.sort((a, b) => a - b)[Math.min(valid.length - 1, Math.floor(valid.length * 0.95))] * 100) / 100
            : null;

        let label = 'Unknown';
        if (avgMs != null) {
            label = avgMs <= 12 ? 'High speed' : avgMs <= 80 ? 'Normal' : 'Low speed';
        }

        res.json({
            success: true,
            mode,
            label,
            samples,
            okCount: valid.length,
            failCount: samples - valid.length,
            avgMs,
            minMs,
            maxMs,
            p95Ms,
            target: url,
            ts: Date.now(),
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * GET /admin/server-logs?lines=150
 * Tail of app error log (./logs/error.log) or PM2 error log (~/.pm2/logs/<name>-error.log).
 * Override path with ADMIN_SERVER_LOG_PATH; extend allowed roots with ADMIN_TAIL_LOG_EXTRA_ROOT.
 */
export const getAdminServerLogs = async (req, res) => {
    try {
        const raw = parseInt(String(req.query.lines ?? ''), 10);
        const lines = Math.min(500, Math.max(1, Number.isFinite(raw) ? raw : 150));
        const filePath = await resolveServerLogFilePath();
        if (!filePath) {
            return res.status(404).json({
                success: false,
                message:
                    'No readable log file found. Set ADMIN_SERVER_LOG_PATH or ensure logs/error.log or PM2 error log exists.',
            });
        }
        const log = await readLastLinesFromFile(filePath, lines);
        res.json({
            success: true,
            source: filePath,
            linesReturned: Math.min(500, Math.max(1, lines)),
            log,
        });
    } catch (err) {
        console.error('[getAdminServerLogs]', err);
        res.status(500).json({ success: false, message: err.message || 'Failed to read server logs' });
    }
};

// ======================================================================================
// KBC / LIVE GOD MODE (JWT: admin | superadmin only; live actions proxied with X-Admin-Key)
// ======================================================================================

async function redisScanDel(pattern, maxKeys = 8000) {
    const redis = getRedisClient('critical');
    if (!redis) return 0;
    let cursor = '0';
    let deleted = 0;
    try {
        do {
            const r = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 250);
            const next = String(r[0]);
            const keys = r[1] || [];
            cursor = next;
            if (keys.length) {
                const space = maxKeys - deleted;
                const batch = space > 0 ? keys.slice(0, space) : [];
                if (batch.length) {
                    await redis.del(...batch);
                    deleted += batch.length;
                }
                if (deleted >= maxKeys) break;
            }
        } while (cursor !== '0');
    } catch (e) {
        console.warn('[admin god-mode] redisScanDel', pattern, e?.message);
    }
    return deleted;
}

function escapeRegex(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function resolveUserIdFromBody(body) {
    if (!body) return null;
    const { userId, email, phone } = body;
    if (userId && mongoose.isValidObjectId(String(userId))) return String(userId);
    if (email && String(email).trim()) {
        const em = String(email).trim();
        const u = await User.findOne({ email: new RegExp(`^${escapeRegex(em)}$`, 'i') })
            .select('_id')
            .lean();
        return u?._id?.toString() || null;
    }
    if (phone && String(phone).trim()) {
        const p = String(phone).trim();
        const digits = p.replace(/\D/g, '');
        const u = await User.findOne({ $or: [{ phone: p }, { phone: digits }] }).select('_id').lean();
        return u?._id?.toString() || null;
    }
    return null;
}

/**
 * POST /admin/wallet/adjust
 * Body: { userId | email | phone, gold?, silver?, note?, resetKbcDailyGold?: boolean }
 * With no gold/silver change and resetKbcDailyGold false, returns balances (view).
 */
export const postAdminWalletAdjust = async (req, res) => {
    try {
        const { gold = 0, silver = 0, note = 'Central bank adjustment', resetKbcDailyGold = false } = req.body || {};
        const g = parseWalletDelta(gold);
        const s = parseWalletDelta(silver);
        if (g === null || s === null) {
            return res.status(400).json({ success: false, message: 'Invalid gold or silver amount.' });
        }

        const userIdStr = await resolveUserIdFromBody(req.body);
        if (!userIdStr) {
            return res.status(400).json({ success: false, message: 'Provide user MongoDB id, email, or phone.' });
        }

        if (g === 0 && s === 0 && !resetKbcDailyGold) {
            const user = await User.findById(userIdStr)
                .select('name email phone goldBalance silverBalance kbcGoldWonUtc kbcGoldCapUtcYmd')
                .lean();
            if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
            return res.json({
                success: true,
                viewOnly: true,
                user: {
                    id: userIdStr,
                    name: user.name,
                    email: user.email,
                    phone: user.phone,
                    gold: user.goldBalance ?? 0,
                    silver: user.silverBalance ?? 0,
                    kbcGoldWonUtc: user.kbcGoldWonUtc ?? 0,
                    kbcGoldCapUtcYmd: user.kbcGoldCapUtcYmd || '',
                },
            });
        }

        const inc = {};
        if (g !== 0) inc.goldBalance = g;
        if (s !== 0) inc.silverBalance = s;
        const set = {};
        if (resetKbcDailyGold) set.kbcGoldWonUtc = 0;

        const update = {};
        if (Object.keys(inc).length) update.$inc = inc;
        if (Object.keys(set).length) update.$set = set;

        await User.findByIdAndUpdate(userIdStr, update, { new: true });

        let user = await User.findById(userIdStr)
            .select('name goldBalance silverBalance kbcGoldWonUtc kbcGoldCapUtcYmd adsWatchedToday lastDailyCheckin')
            .lean();
        if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

        if (Object.keys(inc).length) {
            const safeUpdates = {};
            if ((user.goldBalance ?? 0) < 0) safeUpdates.goldBalance = 0;
            if ((user.silverBalance ?? 0) < 0) safeUpdates.silverBalance = 0;
            if (Object.keys(safeUpdates).length) {
                await User.findByIdAndUpdate(userIdStr, { $set: safeUpdates });
                user = await User.findById(userIdStr)
                    .select('name goldBalance silverBalance kbcGoldWonUtc kbcGoldCapUtcYmd adsWatchedToday lastDailyCheckin')
                    .lean();
            }
        }

        await cacheWallet(userIdStr, {
            goldBalance: user.goldBalance ?? 0,
            silverBalance: user.silverBalance ?? 0,
            adsWatchedToday: user.adsWatchedToday ?? 0,
            lastDailyCheckin: user.lastDailyCheckin,
        }).catch(() => {});

        logActivity(userIdStr, ACT.WALLET_EDIT, {
            gold: g,
            silver: s,
            note,
            changedBy: req.user.id,
            godMode: true,
        }).catch(() => {});
        logAdminAction(req, 'GOD_WALLET_ADJUST', {
            targetUserId: userIdStr,
            gold: g,
            silver: s,
            resetKbcDailyGold: !!resetKbcDailyGold,
            note,
        });

        res.json({
            success: true,
            message: 'Wallet updated.',
            user: {
                id: userIdStr,
                name: user.name,
                gold: user.goldBalance ?? 0,
                silver: user.silverBalance ?? 0,
                kbcGoldWonUtc: user.kbcGoldWonUtc ?? 0,
                kbcGoldCapUtcYmd: user.kbcGoldCapUtcYmd || '',
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * GET /admin/kbc/banks — QuestionBank metadata for KBC / R2 ops
 */
export const getAdminKbcBanks = async (req, res) => {
    try {
        const page = safeInt(req.query.page, 1);
        const limit = Math.min(safeInt(req.query.limit, 50), 100);
        const skip = (page - 1) * limit;
        const filter = {};
        if (req.query.search) {
            const re = new RegExp(req.query.search.trim(), 'i');
            filter.$or = [{ title: re }, { slug: re }, { tags: re }];
        }
        if (req.query.tag) filter.tags = String(req.query.tag).trim();

        const [banks, total] = await Promise.all([
            QuestionBank.find(filter)
                .select(
                    'title slug tags fileUrl config.totalQuestions isActive isPublished isPremium isGlobal category createdAt thumbnailUrl'
                )
                .sort({ updatedAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            QuestionBank.countDocuments(filter),
        ]);

        res.json({
            success: true,
            banks,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit) || 0,
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * POST /admin/kbc/banks
 * { action: "update_metadata", bankId, fileUrl?, tags? } | { action: "ai_preview", tags[], bankTitle?, count? }
 */
export const postAdminKbcBanks = async (req, res) => {
    try {
        const body = req.body || {};
        const action = String(body.action || 'update_metadata').toLowerCase();

        if (action === 'ai_preview') {
            const rawTags = body.tags;
            const tagList = Array.isArray(rawTags)
                ? rawTags
                : String(rawTags || '')
                      .split(/[,;]/)
                      .map((t) => t.trim())
                      .filter(Boolean);
            const bankTitle = typeof body.bankTitle === 'string' ? body.bankTitle : '';
            const count = body.count;
            const questions = await adminGenerateKbcAiPreview({ tags: tagList, bankTitle, count });
            logAdminAction(req, 'GOD_KBC_AI_PREVIEW', { tagCount: tagList.length, generated: questions.length });
            return res.json({ success: true, generated: questions.length, questions });
        }

        if (action === 'update_metadata') {
            const bankId = body.bankId;
            if (!bankId || !mongoose.isValidObjectId(String(bankId))) {
                return res.status(400).json({ success: false, message: 'bankId is required.' });
            }
            const patch = {};
            if (typeof body.fileUrl === 'string') patch.fileUrl = body.fileUrl.trim() || null;
            if (Array.isArray(body.tags)) {
                patch.tags = body.tags.map((t) => String(t).trim()).filter(Boolean);
            }
            if (Object.keys(patch).length === 0) {
                return res.status(400).json({ success: false, message: 'Provide fileUrl and/or tags to update.' });
            }
            const updated = await QuestionBank.findByIdAndUpdate(bankId, { $set: patch }, { new: true })
                .select('title slug tags fileUrl config.totalQuestions')
                .lean();
            if (!updated) return res.status(404).json({ success: false, message: 'Bank not found.' });
            logAdminAction(req, 'GOD_KBC_BANK_METADATA', { bankId: String(bankId), fields: Object.keys(patch) });
            return res.json({ success: true, bank: updated });
        }

        return res.status(400).json({ success: false, message: 'Unknown action. Use update_metadata or ai_preview.' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * POST /admin/kbc/clear-progress
 * Body: { scope: "all" | "user", userId?, email?, phone? }
 */
export const postAdminKbcClearProgress = async (req, res) => {
    try {
        const { scope } = req.body || {};
        const sc = String(scope || 'user').toLowerCase();

        if (sc === 'all') {
            const r = await UserKbcProgress.deleteMany({});
            const rk =
                (await redisScanDel('kbc:daybundle:*')) + (await redisScanDel('kbc:replay:*'));
            logAdminAction(req, 'GOD_KBC_PROGRESS_CLEAR_ALL', { mongoDeleted: r.deletedCount, redisKeysRemoved: rk });
            return res.json({
                success: true,
                scope: 'all',
                deletedProgressDocs: r.deletedCount,
                redisKeysRemoved: rk,
            });
        }

        const userIdStr = await resolveUserIdFromBody(req.body);
        if (!userIdStr) {
            return res.status(400).json({
                success: false,
                message: 'For user scope, provide userId, email, or phone.',
            });
        }
        const oid = new mongoose.Types.ObjectId(userIdStr);
        const r = await UserKbcProgress.deleteMany({ userId: oid });
        const rk =
            (await redisScanDel(`kbc:daybundle:${userIdStr}:*`)) +
            (await redisScanDel(`kbc:replay:${userIdStr}:*`));
        logAdminAction(req, 'GOD_KBC_PROGRESS_CLEAR_USER', {
            targetUserId: userIdStr,
            mongoDeleted: r.deletedCount,
            redisKeysRemoved: rk,
        });
        return res.json({
            success: true,
            scope: 'user',
            userId: userIdStr,
            deletedProgressDocs: r.deletedCount,
            redisKeysRemoved: rk,
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

function formatUptime(seconds) {
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    if (d > 0) return `${d}d ${h}h ${m}m`;
    if (h > 0) return `${h}h ${m}m ${s}s`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
}
