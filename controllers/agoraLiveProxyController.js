/**
 * Proxies Agora admin settings to aipc-live-server (X-Admin-Key there).
 * Main admin panel uses JWT on /api/v1/admin; live-server uses X-Admin-Key only.
 *
 * Env:
 *   AIPC_LIVE_SERVER_URL — base URL, default http://127.0.0.1:5001
 *   ADMIN_SECRET — same value as live-server ADMIN_SECRET for X-Admin-Key
 */

import axios from 'axios';

const liveBase = (process.env.AIPC_LIVE_SERVER_URL || 'http://127.0.0.1:5001').replace(/\/$/, '');
const AGORA_PATH = '/api/v1/admin/agora/settings';

function adminKey() {
    return process.env.ADMIN_SECRET || '';
}

/** GET proxy to live-server /admin/* (X-Admin-Key). Query string forwarded. */
async function forwardAdminGet(req, res, pathSuffix) {
    const key = adminKey();
    if (!key) {
        return res.status(503).json({
            success: false,
            message: 'ADMIN_SECRET is not set; cannot call live-server admin API.',
        });
    }
    const qs = new URLSearchParams(req.query || {}).toString();
    const q = qs ? `?${qs}` : '';
    const url = `${liveBase}/admin${pathSuffix}${q}`;
    try {
        const r = await axios({
            method: 'GET',
            url,
            headers: {
                'X-Admin-Key': key,
                Accept: 'application/json',
            },
            timeout: 25000,
            validateStatus: () => true,
        });
        return res.status(r.status).json(r.data);
    } catch (err) {
        const msg =
            err.code === 'ECONNREFUSED'
                ? `Live server unreachable at ${liveBase}. Set AIPC_LIVE_SERVER_URL.`
                : err.message || 'Proxy request failed';
        return res.status(502).json({ success: false, message: msg });
    }
}

export const proxyGetAgoraUsage24h = (req, res) => forwardAdminGet(req, res, '/agora/usage-24h');

/** POST proxy to live-server /admin/* (X-Admin-Key). Body forwarded as JSON. */
async function forwardAdminPost(req, res, pathSuffix) {
    const key = adminKey();
    if (!key) {
        return res.status(503).json({
            success: false,
            message: 'ADMIN_SECRET is not set; cannot call live-server admin API.',
        });
    }
    const url = `${liveBase}/admin${pathSuffix}`;
    try {
        const r = await axios({
            method: 'POST',
            url,
            headers: {
                'X-Admin-Key': key,
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
            data: req.body ?? {},
            timeout: 30000,
            validateStatus: () => true,
        });
        return res.status(r.status).json(r.data);
    } catch (err) {
        const msg =
            err.code === 'ECONNREFUSED'
                ? `Live server unreachable at ${liveBase}. Set AIPC_LIVE_SERVER_URL.`
                : err.message || 'Proxy request failed';
        return res.status(502).json({ success: false, message: msg });
    }
}

/** PUT proxy to live-server /admin/* (X-Admin-Key). Body forwarded as JSON. */
async function forwardAdminPut(req, res, pathSuffix) {
    const key = adminKey();
    if (!key) {
        return res.status(503).json({
            success: false,
            message: 'ADMIN_SECRET is not set; cannot call live-server admin API.',
        });
    }
    const url = `${liveBase}/admin${pathSuffix}`;
    try {
        const r = await axios({
            method: 'PUT',
            url,
            headers: {
                'X-Admin-Key': key,
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
            data: req.body ?? {},
            timeout: 30000,
            validateStatus: () => true,
        });
        return res.status(r.status).json(r.data);
    } catch (err) {
        const msg =
            err.code === 'ECONNREFUSED'
                ? `Live server unreachable at ${liveBase}. Set AIPC_LIVE_SERVER_URL.`
                : err.message || 'Proxy request failed';
        return res.status(502).json({ success: false, message: msg });
    }
}

/** Same shape as aipc-live-server GET /admin/live-rooms when radar cannot be loaded. */
function degradedLiveRoomsPayload(reason) {
    return {
        success: true,
        count: 0,
        rooms: [],
        grouped: { liveAudio: 0, pkBattle: 0, kbc: 0, classroom: 0 },
        timestamp: new Date().toISOString(),
        degraded: true,
        ...(reason ? { degradedReason: String(reason).slice(0, 500) } : {}),
    };
}

/** God-mode radar: prefer live-server snapshot; never return HTTP 502 here — avoids CDN/nginx error pages without CORS. */
export async function proxyGetLiveRooms(req, res) {
    const key = adminKey();
    if (!key) {
        return res.status(200).json(
            degradedLiveRoomsPayload('ADMIN_SECRET is not set; cannot call live-server admin API.'),
        );
    }
    const qs = new URLSearchParams(req.query || {}).toString();
    const q = qs ? `?${qs}` : '';
    const url = `${liveBase}/admin/live-rooms${q}`;
    try {
        const r = await axios({
            method: 'GET',
            url,
            headers: {
                'X-Admin-Key': key,
                Accept: 'application/json',
            },
            timeout: 8000,
            validateStatus: () => true,
            responseType: 'json',
        });
        const data = r.data;
        const shapeOk =
            data &&
            typeof data === 'object' &&
            !Buffer.isBuffer(data) &&
            Array.isArray(data.rooms);
        if (r.status === 200 && shapeOk) {
            return res.status(200).json(data);
        }
        const upstreamMsg =
            typeof data?.message === 'string'
                ? data.message
                : `Live server HTTP ${r.status}`;
        return res.status(200).json(degradedLiveRoomsPayload(upstreamMsg));
    } catch (err) {
        const msg =
            err.code === 'ECONNREFUSED'
                ? `Live server unreachable (${liveBase}). Set AIPC_LIVE_SERVER_URL or start live-server.`
                : err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT'
                  ? 'Live server request timed out.'
                  : err.message || 'Proxy request failed';
        return res.status(200).json(degradedLiveRoomsPayload(msg));
    }
}

/** God-mode moderation: end room, kick, global mute (proxied to live-server sockets). */
export const proxyPostModerateRoom = (req, res) => forwardAdminPost(req, res, '/moderate-room');

/** Mobile app live overlay + PK/classroom/YOLO gates (proxied to live-server Mongo). */
export const proxyGetLiveAppPublicSettings = (req, res) => forwardAdminGet(req, res, '/app-live-settings');

export const proxyPutLiveAppPublicSettings = (req, res) => forwardAdminPut(req, res, '/app-live-settings');

/**
 * GET /admin/live-server-health
 * Proxies public GET {AIPC_LIVE_SERVER_URL}/health (no X-Admin-Key — same as UptimeRobot).
 * Admin JWT is still required on this route.
 */
export const proxyLiveServerHealth = async (req, res) => {
    const url = `${liveBase}/health`;
    try {
        const r = await axios({
            method: 'GET',
            url,
            headers: { Accept: 'application/json' },
            timeout: 15000,
            validateStatus: () => true,
        });
        if (r.status !== 200) {
            return res.status(502).json({
                success: false,
                message:
                    typeof r.data === 'object' && r.data?.message
                        ? r.data.message
                        : `Live server /health returned HTTP ${r.status}`,
            });
        }
        return res.json({
            success: true,
            proxiedFrom: liveBase,
            live: r.data,
        });
    } catch (err) {
        const msg =
            err.code === 'ECONNREFUSED'
                ? `Live server unreachable at ${liveBase}. Set AIPC_LIVE_SERVER_URL.`
                : err.message || 'Proxy request failed';
        return res.status(502).json({ success: false, message: msg });
    }
};

async function forward(req, res, method) {
    const key = adminKey();
    if (!key) {
        return res.status(503).json({
            success: false,
            message: 'ADMIN_SECRET is not set; cannot call live-server admin API.',
        });
    }
    const url = `${liveBase}${AGORA_PATH}`;
    try {
        const r = await axios({
            method,
            url,
            headers: {
                'X-Admin-Key': key,
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
            data: method === 'PUT' ? req.body : undefined,
            timeout: 25000,
            validateStatus: () => true,
        });
        return res.status(r.status).json(r.data);
    } catch (err) {
        const msg =
            err.code === 'ECONNREFUSED'
                ? `Live server unreachable at ${liveBase}. Set AIPC_LIVE_SERVER_URL.`
                : err.message || 'Proxy request failed';
        return res.status(502).json({ success: false, message: msg });
    }
}

export const proxyGetAgoraSettings = (req, res) => forward(req, res, 'GET');
export const proxyPutAgoraSettings = (req, res) => forward(req, res, 'PUT');
