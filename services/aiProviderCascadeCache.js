/**
 * Active AI provider rows — L1 memory + Redis (avoids Mongo on every tutor/MCQ call).
 */

import AiProviderConfig from '../models/AiProviderConfig.js';
import redis, { REDIS_CONFIG, isRedisReady } from '../config/redis.js';
import { sortAiProvidersByDbOrder } from './aiProviderCascadeSort.js';

const REDIS_KEY = `${REDIS_CONFIG.KEY_PREFIX}cache:ai:active-providers:v1`;
const MEM_TTL_MS = Math.max(15_000, Number(process.env.AI_PROVIDER_CACHE_MEM_MS) || 30_000);
const REDIS_TTL_SEC = Math.max(60, Number(process.env.AI_PROVIDER_CACHE_REDIS_SEC) || 300);

/** @type {{ rows: object[], at: number } | null} */
let mem = null;
/** @type {Promise<object[]> | null} */
let inflight = null;

/**
 * @returns {Promise<object[]>}
 */
export async function getActiveAiProvidersCached() {
    const now = Date.now();
    if (mem && now - mem.at < MEM_TTL_MS) {
        return mem.rows;
    }

    if (isRedisReady()) {
        try {
            const raw = await redis.get(REDIS_KEY);
            if (raw) {
                const rows = JSON.parse(raw);
                if (Array.isArray(rows) && rows.length) {
                    mem = { rows, at: now };
                    return rows;
                }
            }
        } catch (_) {
            /* optional */
        }
    }

    if (!inflight) {
        inflight = AiProviderConfig.find({ isActive: true })
            .sort({ order: 1 })
            .lean()
            .then((rows) => sortAiProvidersByDbOrder(rows))
            .finally(() => {
                inflight = null;
            });
    }

    const rows = await inflight;
    mem = { rows, at: now };

    if (isRedisReady() && rows.length) {
        redis.setex(REDIS_KEY, REDIS_TTL_SEC, JSON.stringify(rows)).catch(() => {});
    }

    return rows;
}

export function bustActiveAiProvidersCache() {
    mem = null;
    if (isRedisReady()) {
        redis.del(REDIS_KEY).catch(() => {});
    }
}
