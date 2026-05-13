/**
 * YouTube-style engagement buffer: Redis hashes hold per-post deltas / staging counts,
 * flushed to MongoDB on a schedule (see cron/syncEngagement.js).
 */
import { getRedisClient } from "../config/redis.js";

export const ENGAGEMENT_KEYS = {
    VIEWS: "video_stats:views",
    LIKES: "video_stats:likes",
    COMMENTS: "video_stats:comments",
};

/** @param {string} postId */
export function videoLikesSetKey(postId) {
    return `video_likes:${postId}`;
}

function redis() {
    return getRedisClient("high_frequency");
}

function safeId(postId) {
    if (postId == null) return "";
    const s = String(postId).trim();
    if (!/^[a-fA-F0-9]{24}$/.test(s)) return "";
    return s;
}

function hasHashOps(r) {
    return r && typeof r.hincrby === "function" && typeof r.hgetall === "function";
}

/**
 * @param {import("ioredis").Redis} r
 * @param {string} key
 */
export async function readHashAsNumbers(r, key) {
    const raw = await r.hgetall(key);
    if (!raw || typeof raw !== "object") return new Map();
    const out = new Map();
    for (const [k, v] of Object.entries(raw)) {
        const n = parseInt(String(v), 10);
        if (Number.isFinite(n) && n !== 0) out.set(k, n);
    }
    return out;
}

/**
 * @returns {Promise<number|null>}
 */
export async function incrementView(postId) {
    const id = safeId(postId);
    if (!id) return null;
    const r = redis();
    if (!hasHashOps(r)) return null;
    try {
        return await r.hincrby(ENGAGEMENT_KEYS.VIEWS, id, 1);
    } catch {
        return null;
    }
}

/**
 * Redis Set enforces one like per user; hash `video_stats:likes` holds count deltas.
 * @returns {Promise<{ liked: boolean } | null>}
 */
export async function toggleLike(postId, userId) {
    const id = safeId(postId);
    const uid = safeId(userId);
    if (!id || !uid) return null;
    const r = redis();
    if (!hasHashOps(r) || typeof r.sadd !== "function") return null;
    const setKey = videoLikesSetKey(id);
    try {
        const added = await r.sadd(setKey, uid);
        if (added === 1) {
            await r.hincrby(ENGAGEMENT_KEYS.LIKES, id, 1);
            return { liked: true };
        }
        const removed = await r.srem(setKey, uid);
        if (removed) {
            await r.hincrby(ENGAGEMENT_KEYS.LIKES, id, -1);
            return { liked: false };
        }
        return { liked: false };
    } catch {
        return null;
    }
}

/**
 * @returns {Promise<number|null>}
 */
export async function incrementComment(postId) {
    const id = safeId(postId);
    if (!id) return null;
    const r = redis();
    if (!hasHashOps(r)) return null;
    try {
        return await r.hincrby(ENGAGEMENT_KEYS.COMMENTS, id, 1);
    } catch {
        return null;
    }
}

/**
 * @param {string[]} ids
 * @returns {Promise<{ views: Record<string, number>, likes: Record<string, number>, comments: Record<string, number> }>}
 */
export async function getBufferedTotalsForIds(ids) {
    const uniq = [...new Set(ids.map((x) => safeId(x)).filter(Boolean))];
    const out = {
        views: /** @type {Record<string, number>} */ ({}),
        likes: /** @type {Record<string, number>} */ ({}),
        comments: /** @type {Record<string, number>} */ ({}),
    };
    if (uniq.length === 0) return out;
    const r = redis();
    if (!r?.pipeline) return out;
    try {
        const p = r.pipeline();
        for (const id of uniq) {
            p.hget(ENGAGEMENT_KEYS.VIEWS, id);
            p.hget(ENGAGEMENT_KEYS.LIKES, id);
            p.hget(ENGAGEMENT_KEYS.COMMENTS, id);
        }
        const res = await p.exec();
        for (let i = 0; i < uniq.length; i++) {
            const id = uniq[i];
            const base = i * 3;
            const v = parseInt(String(res?.[base]?.[1] ?? 0), 10) || 0;
            const l = parseInt(String(res?.[base + 1]?.[1] ?? 0), 10) || 0;
            const c = parseInt(String(res?.[base + 2]?.[1] ?? 0), 10) || 0;
            if (v) out.views[id] = v;
            if (l) out.likes[id] = l;
            if (c) out.comments[id] = c;
        }
    } catch {
        /* ignore */
    }
    return out;
}

/**
 * Merge Redis buffer into plain feed objects (must have stringifiable `_id`).
 * @param {object[]} docs
 */
export async function mergeEngagementIntoFeedPostDocs(docs) {
    if (!Array.isArray(docs) || docs.length === 0) return;
    const ids = docs.map((d) => d?._id).filter(Boolean);
    const buf = await getBufferedTotalsForIds(ids.map(String));
    for (const d of docs) {
        const id = String(d._id);
        d.viewCount = Math.max(0, Number(d.viewCount) || 0) + (buf.views[id] || 0);
        d.likeCount = Math.max(0, Number(d.likeCount) || 0) + (buf.likes[id] || 0);
        d.commentCount = Math.max(0, Number(d.commentCount) || 0) + (buf.comments[id] || 0);
    }
}

/**
 * Social `Post` documents: merge **views** buffer only (likes/comments stay on the document from existing APIs).
 * @param {object[]} docs
 */
export async function mergeViewBufferIntoPostDocs(docs) {
    if (!Array.isArray(docs) || docs.length === 0) return;
    const ids = docs.map((d) => d?._id).filter(Boolean);
    const buf = await getBufferedTotalsForIds(ids.map(String));
    for (const d of docs) {
        const id = String(d._id);
        d.viewCount = Math.max(0, Number(d.viewCount) || 0) + (buf.views[id] || 0);
    }
}
