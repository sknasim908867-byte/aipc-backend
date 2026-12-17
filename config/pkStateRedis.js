/**
 * PK room hash Redis — must match aipc-live-server/config/pkStateRedis.js node order exactly.
 *
 * Cloud-first (shared Upstash across VPS) — must match aipc-live-server/config/pkStateRedis.js.
 * Pin REDIS_PK_STATE_URL on BOTH servers for a single shared node (e.g. live-server IP).
 */

import Redis from "ioredis";

const CONNECT_TIMEOUT = 5000;
const RACE_CONDITION_RE = /Stream isn't writeable|enableOfflineQueue options is false/i;

const REDIS_QUOTA_LOG_COOLDOWN_MS = 120_000;
let _pkQuotaLogMs = Number.NEGATIVE_INFINITY;

function suppressPkQuotaLog(reason) {
    const msg = String(reason || "");
    if (!/max requests limit exceeded/i.test(msg)) return false;
    const now = Date.now();
    if (now - _pkQuotaLogMs < REDIS_QUOTA_LOG_COOLDOWN_MS) return true;
    _pkQuotaLogMs = now;
    return false;
}

function buildPkStateRedisNodes() {
    const explicit = String(process.env.REDIS_PK_STATE_URL || "").trim();
    if (explicit) {
        return [{ label: "PK state (REDIS_PK_STATE_URL)", url: explicit }];
    }
    const nodes = [
        { label: "Cloud ID 1 (pk/wallet waterfall)", url: process.env.REDIS_URL_1 },
        { label: "Cloud ID 2 (pk/wallet waterfall)", url: process.env.REDIS_URL_2 },
        { label: "Cloud ID 3 (pk/wallet waterfall)", url: process.env.REDIS_URL_3 },
        { label: "Local Redis (pk/wallet waterfall)", url: process.env.REDIS_LOCAL_URL },
    ].filter((n) => Boolean(n.url));
    return nodes;
}

const PK_STATE_REDIS_NODES = buildPkStateRedisNodes();

let _pkMainClient = null;
let _shutdownPkStateActive = false;

function tryPkNode(index) {
    if (_shutdownPkStateActive) return;
    if (index >= PK_STATE_REDIS_NODES.length) {
        console.error("[pkStateRedis] FATAL: All PK-state Redis nodes exhausted.");
        _pkMainClient = null;
        return;
    }

    const { label, url } = PK_STATE_REDIS_NODES[index];
    console.log(`[pkStateRedis] Trying ${label}...`);

    const isTls = url.startsWith("rediss://");
    const client = new Redis(url, {
        enableOfflineQueue: false,
        connectTimeout: CONNECT_TIMEOUT,
        commandTimeout: 3000,
        enableReadyCheck: false,
        maxRetriesPerRequest: null,
        retryStrategy: () => null,
        tls: isTls
            ? { rejectUnauthorized: process.env.REDIS_TLS_REJECT_UNAUTHORIZED !== "false" }
            : undefined,
        family: isTls ? 0 : 4,
    });

    let everReady = false;
    let didFailover = false;

    function failover(reason) {
        if (_shutdownPkStateActive || didFailover) return;
        didFailover = true;
        if (!suppressPkQuotaLog(reason)) {
            console.warn(`[pkStateRedis] ${label} failed — ${reason}`);
        }
        if (_pkMainClient === client) _pkMainClient = null;
        try {
            client.disconnect();
        } catch (_) {}
        tryPkNode(index + 1);
    }

    client.on("ready", () => {
        everReady = true;
        _pkMainClient = client;
        const safe = url.replace(/:[^:@]+@/, ":***@");
        console.log(`[pkStateRedis] Connected — ${label}: ${safe}`);
    });

    client.on("error", (err) => {
        if (!everReady && RACE_CONDITION_RE.test(String(err?.message || ""))) return;
        failover(err?.message || "error");
    });

    client.on("end", () => {
        if (_shutdownPkStateActive) return;
        if (everReady && !didFailover) {
            didFailover = true;
            if (_pkMainClient === client) _pkMainClient = null;
            try {
                client.disconnect();
            } catch (_) {}
            if (!suppressPkQuotaLog("idle disconnect — reconnecting")) {
                console.warn(`[pkStateRedis] ${label} idle disconnect — reconnecting…`);
            }
            setTimeout(() => tryPkNode(index), 600);
            return;
        }
        failover(everReady ? "connection ended unexpectedly" : "connection closed before ready");
    });
}

if (PK_STATE_REDIS_NODES.length > 0) {
    tryPkNode(0);
}

const _pkProxy = new Proxy({}, {
    get(_, prop) {
        if (!_pkMainClient) return undefined;
        const val = _pkMainClient[prop];
        return typeof val === "function" ? val.bind(_pkMainClient) : val;
    },
    set(_, prop, value) {
        if (_pkMainClient) _pkMainClient[prop] = value;
        return true;
    },
});

export const pkStateRedis = _pkProxy;

export function isPkStateRedisConfigured() {
    return PK_STATE_REDIS_NODES.length > 0;
}

export function getPkStateRedis() {
    return _pkProxy;
}

export function isPkStateRedisReady() {
    return _pkMainClient?.status === "ready";
}

export async function shutdownPkStateRedis() {
    _shutdownPkStateActive = true;
    const c = _pkMainClient;
    _pkMainClient = null;
    if (!c) return;
    try {
        await c.quit();
    } catch (_) {
        try {
            c.disconnect();
        } catch (_) {}
    }
}
