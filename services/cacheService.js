import { LRUCache } from "lru-cache";

const FIVE_MIN_MS = 5 * 60 * 1000;
const MAX_SIZE_BYTES = 30 * 1024 * 1024;

/**
 * Rough byte estimate without JSON.stringify: counts keys/values recursively
 * with O(keys) cost instead of O(serialized_length) from stringify.
 */
function estimateBytes(val) {
    if (val == null) return 8;
    const t = typeof val;
    if (t === "string") return val.length * 2 + 16;
    if (t === "number" || t === "boolean") return 16;
    if (Buffer.isBuffer(val)) return val.length + 16;
    if (Array.isArray(val)) {
        let s = 64;
        for (let i = 0; i < val.length; i++) s += estimateBytes(val[i]);
        return s;
    }
    if (t === "object") {
        let s = 64;
        for (const k in val) {
            s += k.length * 2 + 16 + estimateBytes(val[k]);
        }
        return s;
    }
    return 64;
}

/**
 * L1 feed cache: stores already-decompressed feed rows so hot keys avoid repeated gzip CPU.
 * Bounded by ~30MB total calculated size + 5m TTL for 1GB RAM hosts.
 */
const feedCache = new LRUCache({
    max: 20_000,
    maxSize: MAX_SIZE_BYTES,
    ttl: FIVE_MIN_MS,
    updateAgeOnGet: true,
    sizeCalculation: (value) => {
        try {
            return estimateBytes(value);
        } catch {
            return 2048;
        }
    },
});

/**
 * @param {string} key
 * @returns {unknown | undefined}
 */
export function getCachedFeed(key) {
    return feedCache.get(key);
}

/**
 * @param {string} key
 * @param {unknown} value — decompressed JSON-ready payload (not gzip buffers)
 */
export function setCachedFeed(key, value) {
    feedCache.set(key, value);
}

export function deleteCachedFeed(key) {
    feedCache.delete(key);
}

/** Drop all smart-feed LRU entries after a teacher publish (invalidation). */
export function clearSmartFeedLruCache() {
    feedCache.clear();
}

export { feedCache };
